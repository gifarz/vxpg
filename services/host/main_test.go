package main

import (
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
)

func startFakeWorkerHostedServer(t *testing.T) (*grpc.ClientConn, *int, func()) {
	t.Helper()
	lis, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen tcp: %v", err)
	}

	emptyChunkSeen := 0
	srv := grpc.NewServer(grpc.ForceServerCodec(rawBytesCodec{}))
	srv.RegisterService(&grpc.ServiceDesc{
		ServiceName: "virtax.cluster.Hosted",
		HandlerType: (*any)(nil),
		Methods: []grpc.MethodDesc{
			{
				MethodName: "WhoIs",
				Handler: func(_ any, _ context.Context, dec func(any) error, _ grpc.UnaryServerInterceptor) (any, error) {
					var raw []byte
					if err := dec(&raw); err != nil {
						return nil, err
					}
					ip := parsePayloadString(raw)
					var placed []byte
					placed = appendStringField(placed, 1, "mch_verified_42")
					placed = appendStringField(placed, 7, "worker-0")
					placed = appendVarint(placed, (8<<3)|0)
					placed = appendVarint(placed, 1) // running
					placed = appendStringField(placed, 10, "vxpg-branch-"+strings.ReplaceAll(ip, ".", "-"))
					return placed, nil
				},
			},
		},
		Streams: []grpc.StreamDesc{
			{
				StreamName:    "Call",
				ClientStreams: true,
				ServerStreams: true,
				Handler: func(_ any, stream grpc.ServerStream) error {
					var first []byte
					if err := stream.RecvMsg(&first); err != nil {
						return err
					}
					// Receive the HostedChunk frame (must be sent even when payload is empty: 0x12 0x00).
					var second []byte
					if err := stream.RecvMsg(&second); err != nil {
						return err
					}
					if len(second) == 2 && second[0] == 0x12 && second[1] == 0x00 {
						emptyChunkSeen++
					}
					var eofCheck []byte
					if err := stream.RecvMsg(&eofCheck); !errors.Is(err, io.EOF) {
						return errors.New("expected EOF after HostedChunk")
					}
					guestPayload := appendStringField(nil, 1, `{"machineId":"mch_verified_42","pgReady":true,"lsn":"0/1600000"}`)
					hostedChunk := appendBytesField(nil, 1, guestPayload)
					return stream.SendMsg(hostedChunk)
				},
			},
		},
	}, struct{}{})

	go func() { _ = srv.Serve(lis) }()

	conn, err := grpc.NewClient(
		lis.Addr().String(),
		grpc.WithTransportCredentials(insecure.NewCredentials()),
		grpc.WithDefaultCallOptions(grpc.ForceCodec(rawBytesCodec{})),
	)
	if err != nil {
		srv.Stop()
		t.Fatalf("dial fake worker: %v", err)
	}
	cleanup := func() {
		_ = conn.Close()
		srv.Stop()
	}
	return conn, &emptyChunkSeen, cleanup
}

func TestParsePlacedWithFixedFields(t *testing.T) {
	var raw []byte
	raw = appendStringField(raw, 1, "mch_test99")
	// Unknown fixed32 field
	raw = appendVarint(raw, (50<<3)|5)
	raw = append(raw, 1, 2, 3, 4)
	raw = appendStringField(raw, 7, "worker-2")
	raw = appendVarint(raw, (8<<3)|0)
	raw = appendVarint(raw, 3)
	raw = appendStringField(raw, 10, "vxpg-main")

	got := parsePlaced(raw)
	if got.ID != "mch_test99" || got.Worker != "worker-2" || got.Phase != 3 || got.Name != "vxpg-main" {
		t.Fatalf("unexpected parsePlaced result: %+v", got)
	}
}

func TestWhoIsAndHostedCallEmptyChunkFraming(t *testing.T) {
	conn, emptyChunkSeen, cleanup := startFakeWorkerHostedServer(t)
	defer cleanup()

	st := &hostState{
		counts:  make(map[string]uint64),
		seen:    make(map[string]string),
		worker:  conn,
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
	if *emptyChunkSeen != 1 {
		t.Fatalf("expected empty HostedChunk (0x12 0x00) to be sent once, got %d", *emptyChunkSeen)
	}
	jsonStr := parsePayloadString(out)
	if !strings.Contains(jsonStr, `"pgReady":true`) {
		t.Fatalf("unexpected guest status payload: %s", jsonStr)
	}

	// Verify callerIP strips IPv6-mapped IPv4 prefix cleanly.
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
