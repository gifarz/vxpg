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
	"time"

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

	// Verify scrubMode="none" explicitly disables scrubbing even if freeze=true is passed.
	noneResp, err := vxClient.PrepareCapture(context.Background(), &vxpgpb.JsonPayload{
		Json: `{"freeze":true,"scrubMode":"none","timeoutSec":1}`,
	})
	if err != nil {
		t.Fatalf("PrepareCapture(none) RPC transport error: %v", err)
	}
	var parsedNone map[string]any
	if err := json.Unmarshal([]byte(noneResp.GetJson()), &parsedNone); err != nil {
		t.Fatalf("invalid PrepareCapture(none) JSON: %s (%v)", noneResp.GetJson(), err)
	}
	if parsedNone["scrubMode"] != "none" || parsedNone["freeze"] != false {
		t.Fatalf("expected scrubMode=none and freeze=false, got %+v", parsedNone)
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

func TestShouldSkipCheckpointLSNLogic(t *testing.T) {
	now := time.Now()
	maxAge := 15 * time.Second

	if !shouldSkipCheckpoint("0/1A00000", now.Add(-2*time.Second), now, maxAge, 0) {
		t.Fatalf("expected skip when walDelta==0 within maxAge")
	}
	if shouldSkipCheckpoint("0/1A00000", now.Add(-2*time.Second), now, maxAge, 64) {
		t.Fatalf("must NOT skip when new WAL bytes were written (walDelta > 0)")
	}
	if shouldSkipCheckpoint("0/1A00000", now.Add(-20*time.Second), now, maxAge, 0) {
		t.Fatalf("must NOT skip when PrepareCapture timestamp is stale")
	}
	if shouldSkipCheckpoint("", now.Add(-1*time.Second), now, maxAge, 0) {
		t.Fatalf("must NOT skip when no PrepareCapture LSN is recorded")
	}
}

func TestPreparedStateTakeAndClear(t *testing.T) {
	st := &state{}
	ts := time.Now()
	st.setPrepared("0/2B00000", ts)

	lsn, gotAt := st.takePrepared()
	if lsn != "0/2B00000" || !gotAt.Equal(ts) {
		t.Fatalf("unexpected takePrepared result: lsn=%q at=%v", lsn, gotAt)
	}
	// Second take must be empty (one-shot token per PrepareCapture)
	if lsn2, _ := st.takePrepared(); lsn2 != "" {
		t.Fatalf("expected empty LSN on second takePrepared, got %q", lsn2)
	}

	// Fork/wake clearPrepared must wipe any pending prepared LSN
	st.setPrepared("0/3C00000", ts)
	st.clearPrepared()
	if lsn3, _ := st.takePrepared(); lsn3 != "" {
		t.Fatalf("expected empty LSN after clearPrepared, got %q", lsn3)
	}
}

func TestQuotePGLiteralEscapesQuotes(t *testing.T) {
	got := quotePGLiteral("a'b''c; DROP TABLE x;--")
	want := "'a''b''''c; DROP TABLE x;--'"
	if got != want {
		t.Fatalf("quotePGLiteral = %s, want %s", got, want)
	}
}

func TestParsePrepareCaptureReq(t *testing.T) {
	empty := parsePrepareCaptureReq("")
	if empty.Freeze || empty.ScrubMode != "" || len(empty.Tables) != 0 || empty.TimeoutSec != 0 {
		t.Fatalf("unexpected empty parse: %+v", empty)
	}
	parsed := parsePrepareCaptureReq(`{"freeze":true,"scrubMode":"extension","tables":["public.accounts","d_rows"],"timeoutSec":90}`)
	if !parsed.Freeze || parsed.ScrubMode != "extension" || len(parsed.Tables) != 2 || parsed.Tables[0] != "public.accounts" || parsed.TimeoutSec != 90 {
		t.Fatalf("unexpected parsed req: %+v", parsed)
	}
}

func TestCowScrubResultAndForkEpochJSON(t *testing.T) {
	in := cowScrubResult{
		Mode:                  "extension",
		DatabasesScrubbed:     []string{"postgres", "appdb"},
		BuffersScanned:        16384,
		HeapBuffersScanned:    5715,
		BuffersDirtied:        5715,
		BuffersSkippedEvicted: 3,
		BuffersSkippedRewrite: 1,
		SharedBlksRead:        0,
		TuplesHinted:          80000,
		RelationsVisited:      2,
		ElapsedMs:             18.42,
		ShmemActive:           true,
	}
	raw, err := json.Marshal(in)
	if err != nil {
		t.Fatalf("marshal cowScrubResult: %v", err)
	}
	var out cowScrubResult
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatalf("unmarshal cowScrubResult: %v", err)
	}
	if !reflect.DeepEqual(out, in) {
		t.Fatalf("cowScrubResult mismatch: got %+v want %+v", out, in)
	}
	if !strings.Contains(string(raw), `"sharedBlksRead":0`) || !strings.Contains(string(raw), `"appdb"`) {
		t.Fatalf("missing multi-db or sharedBlksRead fields in cowScrubResult JSON: %s", string(raw))
	}

	fa := forkAudit{
		MachineID:       "mch_fork_9",
		WhoIsVerified:   true,
		PrngEpochBumped: true,
		ForkEpoch:       2,
		WriteProbeOK:    true,
		LSN:             "0/2200000",
	}
	b, err := json.Marshal(fa)
	if err != nil {
		t.Fatalf("marshal forkAudit: %v", err)
	}
	if !strings.Contains(string(b), `"prngEpochBumped":true`) || !strings.Contains(string(b), `"forkEpoch":2`) {
		t.Fatalf("missing PRNG epoch fields in forkAudit JSON: %s", string(b))
	}
}

func TestParseNSpidsFromStatus(t *testing.T) {
	status := "Name:\tpostgres\nUmask:\t0077\nState:\tS (sleeping)\nPid:\t148\nNSpid:\t148\t37\nNSpgid:\t148\t37\n"
	got := parseNSpidsFromStatus(status)
	want := []int{148, 37}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("parseNSpidsFromStatus = %v, want %v", got, want)
	}
	if got[len(got)-1] != 37 {
		t.Fatalf("expected innermost container PID 37, got %d", got[len(got)-1])
	}
	if none := parseNSpidsFromStatus("Name:\tpostgres\nPid:\t12\n"); len(none) != 0 {
		t.Fatalf("expected empty slice when NSpid absent, got %v", none)
	}
}
