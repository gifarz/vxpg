package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"

	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/protobuf/encoding/protowire"
	"google.golang.org/protobuf/proto"

	"vxpg/guest/pb/initpb"
	"vxpg/guest/pb/vxpgpb"
)

func TestInitProtoWireCompatibilityWithUnknownFields(t *testing.T) {
	// Simulate Virtax init sending ConfigureRequest with extra unknown fixed32/fixed64 fields.
	var raw []byte
	raw = protowire.AppendTag(raw, 1, protowire.BytesType)
	raw = protowire.AppendString(raw, `{"password":"secret","branchName":"dev"}`)
	raw = protowire.AppendTag(raw, 99, protowire.Fixed32Type)
	raw = protowire.AppendFixed32(raw, 0xdeadbeef)
	raw = protowire.AppendTag(raw, 2, protowire.BytesType)
	raw = protowire.AppendString(raw, "mch_abc123")
	raw = protowire.AppendTag(raw, 100, protowire.Fixed64Type)
	raw = protowire.AppendFixed64(raw, 123456789)
	raw = protowire.AppendTag(raw, 3, protowire.VarintType)
	raw = protowire.AppendVarint(raw, 1)

	var req initpb.ConfigureRequest
	if err := proto.Unmarshal(raw, &req); err != nil {
		t.Fatalf("unmarshal ConfigureRequest: %v", err)
	}
	if req.GetConfig() != `{"password":"secret","branchName":"dev"}` {
		t.Fatalf("unexpected config: %s", req.GetConfig())
	}
	if req.GetMachine() != "mch_abc123" || req.GetWhy() != 1 {
		t.Fatalf("unexpected machine/why: %+v", &req)
	}

	// Verify ConfigureResponse{Ok: true} and HookResponse{Ok: true} produce Virtax's exact 0x08 0x01 bytes.
	b, err := proto.Marshal(&initpb.ConfigureResponse{Ok: true})
	if err != nil || !bytes.Equal(b, []byte{0x08, 0x01}) {
		t.Fatalf("ConfigureResponse wire mismatch: got %x err=%v", b, err)
	}
	hb, err := proto.Marshal(&initpb.HookResponse{Ok: true})
	if err != nil || !bytes.Equal(hb, []byte{0x08, 0x01}) {
		t.Fatalf("HookResponse wire mismatch: got %x err=%v", hb, err)
	}
}

func TestJsonPayloadMultiByteVarintRoundTrip(t *testing.T) {
	want := strings.Repeat("SELECT 'virtax-⚡' AS tag; ", 16)
	raw, err := proto.Marshal(&vxpgpb.JsonPayload{Json: want})
	if err != nil {
		t.Fatalf("marshal JsonPayload: %v", err)
	}
	var got vxpgpb.JsonPayload
	if err := proto.Unmarshal(raw, &got); err != nil {
		t.Fatalf("unmarshal JsonPayload: %v", err)
	}
	if got.GetJson() != want {
		t.Fatalf("payload mismatch: len(got)=%d len(want)=%d", len(got.GetJson()), len(want))
	}
}

func TestGRPCConfigureAndPrepareCaptureRegistration(t *testing.T) {
	lis, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	st := &state{}
	srv := grpc.NewServer()
	initpb.RegisterGuestServer(srv, &initGuestServer{st: st})
	vxpgpb.RegisterGuestServer(srv, &vxpgGuestServer{st: st})
	go func() { _ = srv.Serve(lis) }()
	defer srv.Stop()

	conn, err := grpc.NewClient(lis.Addr().String(), grpc.WithTransportCredentials(insecure.NewCredentials()))
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer conn.Close()

	initClient := initpb.NewGuestClient(conn)
	resp, err := initClient.Configure(context.Background(), &initpb.ConfigureRequest{
		Config:  `{"password":"vxpg","branchName":"main","hostServiceUrl":"http://127.0.0.1:1"}`,
		Machine: "mch_unit_1",
		Why:     0,
	})
	if err != nil || !resp.GetOk() {
		t.Fatalf("Configure RPC failed: resp=%v err=%v", resp, err)
	}

	vxClient := vxpgpb.NewGuestClient(conn)
	// PrepareCapture will fail to connect to local PG in unit test env, returning structured JSON with ok=false.
	prepResp, err := vxClient.PrepareCapture(context.Background(), &vxpgpb.JsonPayload{})
	if err != nil {
		t.Fatalf("PrepareCapture RPC transport error: %v", err)
	}
	var parsed map[string]any
	if err := json.Unmarshal([]byte(prepResp.GetJson()), &parsed); err != nil {
		t.Fatalf("invalid PrepareCapture JSON: %s (%v)", prepResp.GetJson(), err)
	}
	if parsed["machineId"] != "mch_unit_1" {
		t.Fatalf("expected machineId=mch_unit_1, got %+v", parsed)
	}
}

func TestBuildPGConfigSpecialPassword(t *testing.T) {
	wantPw := "p@ss:w/ord?%#1"
	wantDB := "analytics"
	cfg, err := buildPGConfig(wantPw, wantDB)
	if err != nil {
		t.Fatalf("buildPGConfig failed: %v", err)
	}
	if cfg.User != "postgres" || cfg.Password != wantPw || cfg.Database != wantDB {
		t.Fatalf("unexpected pgx config: user=%q pw=%q db=%q", cfg.User, cfg.Password, cfg.Database)
	}
}

func TestQueryHostIdentityRetriesTransientFailure(t *testing.T) {
	var attempts atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := attempts.Add(1)
		if n < 3 {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"machineId":"mch_new","machineName":"vxpg-dev"}`))
	}))
	defer srv.Close()

	id, name, err := queryHostIdentity(context.Background(), srv.URL)
	if err != nil {
		t.Fatalf("expected retry success, got error: %v", err)
	}
	if id != "mch_new" || name != "vxpg-dev" || attempts.Load() != 3 {
		t.Fatalf("unexpected identity/attempts: id=%q name=%q attempts=%d", id, name, attempts.Load())
	}
}

func TestQueryHostIdentityReturnsErrorWhenUnavailable(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	defer srv.Close()

	id, _, err := queryHostIdentity(context.Background(), srv.URL)
	if err == nil || id != "" {
		t.Fatalf("expected error and empty machineId, got id=%q err=%v", id, err)
	}
}

func TestForkAuditJSONSerialization(t *testing.T) {
	in := forkAudit{
		MachineID:             "mch_child",
		WhoIsVerified:         true,
		TerminatedBackends:    2,
		DroppedReplSlots:      1,
		DisabledSubscriptions: 1,
		InRecovery:            false,
		PostmasterStartTime:   "2026-12-25 01:00:00+00",
		WriteProbeOK:          true,
		LSN:                   "0/1A2B3C4",
		AuditErrors:           []string{"drop_slot(s1): busy"},
	}
	b, err := json.Marshal(in)
	if err != nil {
		t.Fatalf("marshal forkAudit: %v", err)
	}
	var out forkAudit
	if err := json.Unmarshal(b, &out); err != nil {
		t.Fatalf("unmarshal forkAudit: %v", err)
	}
	if !reflect.DeepEqual(out, in) {
		t.Fatalf("round-trip mismatch: got %+v want %+v", out, in)
	}
}
