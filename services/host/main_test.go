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
	"os"
	"path/filepath"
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

func TestCollectCowTelemetryFromSyntheticProc(t *testing.T) {
	proc := t.TempDir()
	_ = os.WriteFile(filepath.Join(proc, "meminfo"), []byte("MemTotal:       16384000 kB\nMemAvailable:   12288000 kB\n"), 0o644)
	_ = os.WriteFile(filepath.Join(proc, "vmstat"), []byte("pgfault 998877\npgmajfault 42\n"), 0o644)

	// One virtax-vmm process with readable smaps_rollup
	p1 := filepath.Join(proc, "4100")
	_ = os.MkdirAll(p1, 0o755)
	_ = os.WriteFile(filepath.Join(p1, "comm"), []byte("virtax-vmm\n"), 0o644)
	_ = os.WriteFile(filepath.Join(p1, "stat"), []byte("4100 (virtax-vmm) S 1 4100 4100 0 -1 4194304 13071 0 3 0 10 20\n"), 0o644)
	_ = os.WriteFile(filepath.Join(p1, "status"), []byte("Name:\tvirtax-vmm\nVmRSS:\t   89088 kB\nRssAnon:\t   18841 kB\nRssFile:\t   70247 kB\nRssShmem:\t       0 kB\n"), 0o644)
	_ = os.WriteFile(filepath.Join(p1, "smaps_rollup"), []byte("Rss:               89088 kB\nPss:               84582 kB\nShared_Clean:       5836 kB\nPrivate_Dirty:     18841 kB\nAnonHugePages:         0 kB\n"), 0o644)

	// One unrelated process that must be ignored
	p2 := filepath.Join(proc, "4200")
	_ = os.MkdirAll(p2, 0o755)
	_ = os.WriteFile(filepath.Join(p2, "comm"), []byte("sshd\n"), 0o644)

	tel := collectCowTelemetry(proc)
	if tel.MemUsedKB != 4096000 || tel.HostPgfault != 998877 || tel.HostPgmajfault != 42 {
		t.Fatalf("unexpected host stats: %+v", tel)
	}
	if tel.VmmCount != 1 || tel.TotalMinflt != 13071 || tel.TotalMajflt != 3 || tel.TotalVmmRssKB != 89088 {
		t.Fatalf("unexpected vmm aggregate: %+v", tel)
	}
	v := tel.Vmms[0]
	if v.PID != 4100 || !v.SmapsReadable || v.PrivateDirtyKB != 18841 || v.PssKB != 84582 {
		t.Fatalf("unexpected vmm entry: %+v", v)
	}
}

func TestCollectEbpfTapTelemetryHTTPFileAndDegrade(t *testing.T) {
	// 1. Live HTTP tap probe path
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"attached":true,"probeKind":"tcx-ebpf","attachedIfaces":2,"totalPgRxBytes":8192,"totalPgTxBytes":4096,"totalPgPackets":48,"totalPgTcpRst":0,"totalAllTcpPackets":96,"totalAllTcpRst":0}`))
	}))
	defer srv.Close()

	gotHTTP := collectEbpfTapTelemetry(srv.URL, "")
	if !gotHTTP.Attached || gotHTTP.ProbeKind != "tcx-ebpf" || gotHTTP.AttachedIfaces != 2 || gotHTTP.TotalPgPackets != 48 || gotHTTP.TotalPgTcpRst != 0 {
		t.Fatalf("unexpected HTTP tap telemetry: %+v", gotHTTP)
	}

	// 2. Atomic JSON file fallback path
	tmp := filepath.Join(t.TempDir(), "vxpg-tap-stats.json")
	_ = os.WriteFile(tmp, []byte(`{"attached":true,"probeKind":"tcx-ebpf","attachedIfaces":1,"totalPgPackets":12,"totalPgTcpRst":0}`), 0o644)
	gotFile := collectEbpfTapTelemetry("http://127.0.0.1:1", tmp)
	if !gotFile.Attached || gotFile.TotalPgPackets != 12 || gotFile.TotalPgTcpRst != 0 {
		t.Fatalf("unexpected file tap telemetry: %+v", gotFile)
	}

	// 3. Graceful degradation when probe is absent (unprivileged host)
	gotAbsent := collectEbpfTapTelemetry("http://127.0.0.1:1", filepath.Join(t.TempDir(), "missing.json"))
	if gotAbsent == nil || gotAbsent.Attached {
		t.Fatalf("expected attached=false when probe absent, got %+v", gotAbsent)
	}
}

func TestCollectVirtaxControlAndBranchEnrichment(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path == "/virtax-control" {
			_, _ = w.Write([]byte(`{"available":true,"device":"/dev/virtax-control","abiVersion":2,"mostLayers":64,"held":{"inMemoryBytes":268435456,"putAwayBytes":0,"roomBytes":1073741824,"layers":9,"regions":4},"regionCount":4,"totalVirtualBytes":2147483648,"totalOwnHeldBytes":67108864,"dedupRatio":8.0}`))
			return
		}
		_, _ = w.Write([]byte(`{"attached":true,"probeKind":"tcx-ebpf","attachedIfaces":2,"activePolicyIfaces":1,"totalPgPackets":12,"totalPgTcpRst":0,"totalPolicyDroppedPackets":3,"interfaces":[{"ifindex":9,"ifname":"virtax-x1","machineId":"mch_main_1","policyMode":"pg-only","pgPackets":12,"policyDroppedPackets":3},{"ifindex":10,"ifname":"virtax-x2","guestIp":"10.64.0.12","policyMode":"observe","pgPackets":4,"policyDroppedPackets":0}]}`))
	}))
	defer srv.Close()

	full := collectFullCowTelemetry(
		t.TempDir(),
		srv.URL+"/tap-stats",
		"",
		srv.URL+"/virtax-control",
		"",
		map[string]string{"mch_main_1": "vxpg-main", "mch_dev_2": "vxpg-dev"},
		map[string]string{"10.64.0.12": "mch_dev_2"},
	)
	if full.VirtaxControl == nil || !full.VirtaxControl.Available || full.VirtaxControl.ABIVersion != 2 || full.VirtaxControl.MostLayers != 64 || full.VirtaxControl.DedupRatio != 8.0 {
		t.Fatalf("unexpected virtaxControl telemetry: %+v", full.VirtaxControl)
	}
	if full.EbpfTap == nil || !full.EbpfTap.Attached || full.EbpfTap.TotalPolicyDroppedPackets != 3 || len(full.EbpfTap.Interfaces) != 2 || full.EbpfTap.Interfaces[0].BranchName != "main" {
		t.Fatalf("unexpected enriched ebpfTap telemetry: %+v", full.EbpfTap)
	}
	if full.EbpfTap.Interfaces[1].MachineID != "mch_dev_2" || full.EbpfTap.Interfaces[1].BranchName != "dev" {
		t.Fatalf("expected guestIp WhoIs fallback attribution, got %+v", full.EbpfTap.Interfaces[1])
	}
}

func TestGuestMetadataSurfaceBlocksAdminAndScrubsTokens(t *testing.T) {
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

	rawCfg := []byte(`{"service":"vxpg-host","version":"0.8.0","adminToken":"super-secret-token","tapAdminToken":"tap-secret","adminListen":"127.0.0.1:9465"}`)
	st := &hostState{
		counts:      make(map[string]uint64),
		seen:        make(map[string]string),
		ipToMachine: make(map[string]string),
		machineToIP: make(map[string]string),
		hosted:      hostedpb.NewHostedClient(conn),
		cfgJSON:     sanitizePublicConfig(rawCfg),
	}

	guestMux := buildGuestMux(st)

	// 1. Guest GET /identity succeeds and NEVER leaks adminToken/tapAdminToken/adminListen
	idRec := httptest.NewRecorder()
	idReq := httptest.NewRequest(http.MethodGet, "/identity", nil)
	idReq.RemoteAddr = "10.64.0.9:51234"
	guestMux.ServeHTTP(idRec, idReq)
	if idRec.Code != http.StatusOK {
		t.Fatalf("guest GET /identity = %d, want 200: %s", idRec.Code, idRec.Body.String())
	}
	if strings.Contains(idRec.Body.String(), "super-secret-token") || strings.Contains(idRec.Body.String(), "tap-secret") {
		t.Fatalf("guest /identity leaked secret config: %s", idRec.Body.String())
	}

	// 2. Guest POST /event succeeds and is stamped with WhoIs identity
	evRec := httptest.NewRecorder()
	evReq := httptest.NewRequest(http.MethodPost, "/event", strings.NewReader(`{"moment":"after-start-from-point","lsn":"0/1600000"}`))
	evReq.RemoteAddr = "10.64.0.9:51235"
	guestMux.ServeHTTP(evRec, evReq)
	if evRec.Code != http.StatusOK {
		t.Fatalf("guest POST /event = %d, want 200: %s", evRec.Code, evRec.Body.String())
	}

	// 3. Every privileged admin endpoint MUST return 403 Forbidden on guest metadata address 169.254.169.254:80
	blockedCalls := []struct {
		method string
		path   string
		body   string
	}{
		{http.MethodPost, "/tap-policy", `{"all":true,"mode":"observe"}`},
		{http.MethodGet, "/probe?machine=mch_verified_42", ""},
		{http.MethodGet, "/events", ""},
		{http.MethodGet, "/cow-telemetry", ""},
		{http.MethodGet, "/metrics", ""},
		{http.MethodPost, "/attribute", `{"ip":"10.64.0.9","machineId":"mch_fake"}`},
	}
	for _, tc := range blockedCalls {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(tc.method, tc.path, strings.NewReader(tc.body))
		req.RemoteAddr = "10.64.0.9:54321"
		guestMux.ServeHTTP(rec, req)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("guest %s %s = %d, want 403 Forbidden (body=%s)", tc.method, tc.path, rec.Code, rec.Body.String())
		}
	}

	// 4. Host-only admin mux enforces constant-time Bearer token auth
	adminMux := buildAdminMux(st, adminEndpoints{
		ProcRoot:   t.TempDir(),
		AdminToken: "super-secret-token",
	})
	unauthRec := httptest.NewRecorder()
	adminMux.ServeHTTP(unauthRec, httptest.NewRequest(http.MethodGet, "/events", nil))
	if unauthRec.Code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated admin GET /events = %d, want 401", unauthRec.Code)
	}
	wrongTokRec := httptest.NewRecorder()
	wrongReq := httptest.NewRequest(http.MethodGet, "/events", nil)
	wrongReq.Header.Set("Authorization", "Bearer wrong-token")
	adminMux.ServeHTTP(wrongTokRec, wrongReq)
	if wrongTokRec.Code != http.StatusUnauthorized {
		t.Fatalf("wrong-token admin GET /events = %d, want 401", wrongTokRec.Code)
	}
	okRec := httptest.NewRecorder()
	okReq := httptest.NewRequest(http.MethodGet, "/events", nil)
	okReq.Header.Set("Authorization", "Bearer super-secret-token")
	adminMux.ServeHTTP(okRec, okReq)
	if okRec.Code != http.StatusOK || !strings.Contains(okRec.Body.String(), "mch_verified_42") {
		t.Fatalf("authorized admin GET /events = %d, body=%s", okRec.Code, okRec.Body.String())
	}
}
