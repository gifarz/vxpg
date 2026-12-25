package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/protobuf/encoding/protowire"
	"google.golang.org/protobuf/proto"

	"vxpg/host/pb/hostedpb"
	"vxpg/host/pb/vxpgpb"
)

type fakeHostedServer struct {
	hostedpb.UnimplementedHostedServer
	emptyChunkSeen int
}

func (f *fakeHostedServer) WhoIs(_ context.Context, req *hostedpb.WhoIsRequest) (*hostedpb.Placed, error) {
	return &hostedpb.Placed{
		Id:     "mch_verified_42",
		Worker: "worker-0",
		Phase:  1,
		Name:   "vxpg-branch-" + strings.ReplaceAll(req.GetIp(), ".", "-"),
	}, nil
}

func (f *fakeHostedServer) Call(stream hostedpb.Hosted_CallServer) error {
	first, err := stream.Recv()
	if err != nil {
		return err
	}
	if first.GetStart() == nil {
		return errors.New("expected HostedStart first")
	}
	second, err := stream.Recv()
	if err != nil {
		return err
	}
	if chunk := second.GetChunk(); chunk != nil && len(chunk.GetData()) == 0 {
		// Verify exact proto3 wire encoding matches Virtax worker's expected 0x12 0x00 frame.
		if wire, mErr := proto.Marshal(second); mErr == nil && bytes.Equal(wire, []byte{0x12, 0x00}) {
			f.emptyChunkSeen++
		}
	}
	if _, err := stream.Recv(); !errors.Is(err, io.EOF) {
		return errors.New("expected EOF after HostedChunk")
	}
	guestPayload, err := proto.Marshal(&vxpgpb.JsonPayload{
		Json: `{"machineId":"mch_verified_42","pgReady":true,"lsn":"0/1600000"}`,
	})
	if err != nil {
		return err
	}
	return stream.Send(&hostedpb.HostedChunk{Data: guestPayload})
}

func TestPlacedUnmarshalIgnoresUnknownFixedFields(t *testing.T) {
	var raw []byte
	raw = protowire.AppendTag(raw, 1, protowire.BytesType)
	raw = protowire.AppendString(raw, "mch_test99")
	raw = protowire.AppendTag(raw, 50, protowire.Fixed32Type)
	raw = protowire.AppendFixed32(raw, 0x04030201)
	raw = protowire.AppendTag(raw, 7, protowire.BytesType)
	raw = protowire.AppendString(raw, "worker-2")
	raw = protowire.AppendTag(raw, 8, protowire.VarintType)
	raw = protowire.AppendVarint(raw, 3)
	raw = protowire.AppendTag(raw, 10, protowire.BytesType)
	raw = protowire.AppendString(raw, "vxpg-main")

	var got hostedpb.Placed
	if err := proto.Unmarshal(raw, &got); err != nil {
		t.Fatalf("unmarshal Placed: %v", err)
	}
	if got.GetId() != "mch_test99" || got.GetWorker() != "worker-2" || got.GetPhase() != 3 || got.GetName() != "vxpg-main" {
		t.Fatalf("unexpected Placed: %+v", &got)
	}
}

func TestWhoIsAndHostedCallEmptyChunkFraming(t *testing.T) {
	lis, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	fake := &fakeHostedServer{}
	srv := grpc.NewServer()
	hostedpb.RegisterHostedServer(srv, fake)
	go func() { _ = srv.Serve(lis) }()
	defer srv.Stop()

	conn, err := grpc.NewClient(lis.Addr().String(), grpc.WithTransportCredentials(insecure.NewCredentials()))
	if err != nil {
		t.Fatalf("dial fake worker: %v", err)
	}
	defer conn.Close()

	st := &hostState{
		counts:  make(map[string]uint64),
		seen:    make(map[string]string),
		hosted:  hostedpb.NewHostedClient(conn),
		cfgJSON: json.RawMessage(`{"version":"test"}`),
	}

	who, err := st.whoIs(context.Background(), "10.64.0.9")
	if err != nil {
		t.Fatalf("whoIs error: %v", err)
	}
	if who.ID != "mch_verified_42" || who.Name != "vxpg-branch-10-64-0-9" {
		t.Fatalf("unexpected whoIs: %+v", who)
	}

	out, err := st.callGuest(context.Background(), "mch_verified_42", "vxpg-guest", "/vxpg.Guest/Status", nil)
	if err != nil {
		t.Fatalf("callGuest error: %v", err)
	}
	if fake.emptyChunkSeen != 1 {
		t.Fatalf("expected empty HostedChunk (0x12 0x00) to be sent once, got %d", fake.emptyChunkSeen)
	}
	jsonStr := decodeGuestJSONPayload(out)
	if !strings.Contains(jsonStr, `"pgReady":true`) {
		t.Fatalf("unexpected guest status payload: %s", jsonStr)
	}

	req := httptest.NewRequest(http.MethodGet, "/identity", nil)
	req.RemoteAddr = "[::ffff:10.64.0.9]:51234"
	if gotIP := callerIP(req); gotIP != "10.64.0.9" {
		t.Fatalf("callerIP = %q, want 10.64.0.9", gotIP)
	}
}

func TestVerifiedEventPreservesForkAudit(t *testing.T) {
	audit := json.RawMessage(`{"machineId":"mch_child","whoIsVerified":true,"terminatedBackends":1,"inRecovery":false,"writeProbeOk":true}`)
	ev := verifiedEvent{
		Seq:          7,
		VerifiedID:   "mch_child",
		VerifiedName: "vxpg-dev",
		Moment:       "after-start-from-point",
		ForkAudit:    audit,
	}
	b, err := json.Marshal(ev)
	if err != nil {
		t.Fatalf("marshal verifiedEvent: %v", err)
	}
	var out verifiedEvent
	if err := json.Unmarshal(b, &out); err != nil {
		t.Fatalf("unmarshal verifiedEvent: %v", err)
	}
	if !strings.Contains(string(out.ForkAudit), `"writeProbeOk":true`) {
		t.Fatalf("forkAudit lost during round-trip: %s", string(out.ForkAudit))
	}
}
