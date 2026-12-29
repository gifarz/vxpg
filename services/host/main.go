package main

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/protobuf/proto"

	"vxpg/host/pb/hostedpb"
	"vxpg/host/pb/vxpgpb"
)

type placedIdentity struct {
	ID     string `json:"machineId"`
	Name   string `json:"machineName"`
	Worker string `json:"worker,omitempty"`
	Phase  uint64 `json:"phase"`
}

type verifiedEvent struct {
	Seq          uint64          `json:"seq"`
	ReceivedAt   string          `json:"receivedAt"`
	CallerIP     string          `json:"callerIp"`
	VerifiedID   string          `json:"verifiedMachineId"`
	VerifiedName string          `json:"verifiedMachineName"`
	Moment       string          `json:"moment"`
	At           string          `json:"at,omitempty"`
	DurationMs   float64         `json:"durationMs,omitempty"`
	LSN          string          `json:"lsn,omitempty"`
	Detail       string          `json:"detail,omitempty"`
	Error        string          `json:"error,omitempty"`
	ForkAudit    json.RawMessage `json:"forkAudit,omitempty"`
}

type hostConfigFile struct {
	Service        string `json:"service,omitempty"`
	Version        string `json:"version,omitempty"`
	AdminListen    string `json:"adminListen,omitempty"`
	AdminSocket    string `json:"adminSocket,omitempty"`
	AdminToken     string `json:"adminToken,omitempty"`
	AdminTokenFile string `json:"adminTokenFile,omitempty"`
	TapAdminToken  string `json:"tapAdminToken,omitempty"`
}

type adminEndpoints struct {
	ProcRoot       string
	TapProbeURL    string
	TapPolicyURL   string
	TapStatsFile   string
	TapAdminToken  string
	VirtaxCtrlURL  string
	VirtaxCtrlFile string
	AdminToken     string
}

type hostState struct {
	mu            sync.Mutex
	seq           uint64
	events        []verifiedEvent
	counts        map[string]uint64
	seen          map[string]string
	ipToMachine   map[string]string
	machineToIP   map[string]string
	tapAttrURL    string
	tapAdminToken string
	hosted        hostedpb.HostedClient
	cfgJSON       json.RawMessage // sanitized public config (never contains admin tokens)
}

func sanitizePublicConfig(raw []byte) json.RawMessage {
	if len(raw) == 0 {
		return json.RawMessage(`null`)
	}
	var obj map[string]any
	if err := json.Unmarshal(raw, &obj); err != nil {
		return json.RawMessage(`null`)
	}
	for _, secretKey := range []string{
		"adminToken", "admin_token", "adminTokenFile", "admin_token_file",
		"tapAdminToken", "tap_admin_token", "token", "secret",
		"adminListen", "adminSocket",
	} {
		delete(obj, secretKey)
	}
	b, err := json.Marshal(obj)
	if err != nil {
		return json.RawMessage(`null`)
	}
	return json.RawMessage(b)
}

func (s *hostState) recordWhoIsBinding(ip string, who placedIdentity, syncPush bool) {
	if ip == "" || who.ID == "" {
		return
	}
	s.mu.Lock()
	s.seen[who.ID] = who.Name
	if prevIP, ok := s.machineToIP[who.ID]; ok && prevIP != ip && s.ipToMachine[prevIP] == who.ID {
		delete(s.ipToMachine, prevIP)
	}
	s.ipToMachine[ip] = who.ID
	s.machineToIP[who.ID] = ip
	attrURL := s.tapAttrURL
	tapTok := s.tapAdminToken
	s.mu.Unlock()

	if attrURL == "" {
		return
	}
	push := func() {
		payload, err := json.Marshal(map[string]string{
			"ip":          ip,
			"machineId":   who.ID,
			"machineName": who.Name,
		})
		if err != nil {
			return
		}
		req, err := http.NewRequest(http.MethodPost, attrURL, strings.NewReader(string(payload)))
		if err != nil {
			return
		}
		req.Header.Set("Content-Type", "application/json")
		if tapTok != "" {
			req.Header.Set("Authorization", "Bearer "+tapTok)
		}
		client := &http.Client{Timeout: 300 * time.Millisecond}
		resp, err := client.Do(req)
		if err == nil {
			_ = resp.Body.Close()
		}
	}
	if syncPush {
		push()
	} else {
		go push()
	}
}

func (s *hostState) whoIs(ctx context.Context, ip string) (placedIdentity, error) {
	placed, err := s.hosted.WhoIs(ctx, &hostedpb.WhoIsRequest{Ip: ip})
	if err != nil {
		return placedIdentity{}, err
	}
	return placedIdentity{
		ID:     placed.GetId(),
		Name:   placed.GetName(),
		Worker: placed.GetWorker(),
		Phase:  placed.GetPhase(),
	}, nil
}

func (s *hostState) callGuest(ctx context.Context, machineID, service, method string, payload []byte) ([]byte, error) {
	stream, err := s.hosted.Call(ctx)
	if err != nil {
		return nil, err
	}
	if err := stream.Send(&hostedpb.HostedCall{
		Body: &hostedpb.HostedCall_Start{
			Start: &hostedpb.HostedStart{
				Machine: machineID,
				Service: service,
				Method:  method,
			},
		},
	}); err != nil {
		return nil, err
	}
	// Always send a HostedChunk (even when payload is empty, proto3 oneof marshals field 2 as 0x12 0x00)
	// so unary guest RPCs receive their request frame before half-close.
	if err := stream.Send(&hostedpb.HostedCall{
		Body: &hostedpb.HostedCall_Chunk{
			Chunk: &hostedpb.HostedChunk{Data: payload},
		},
	}); err != nil {
		return nil, err
	}
	if err := stream.CloseSend(); err != nil {
		return nil, err
	}

	var out []byte
	for {
		chunk, err := stream.Recv()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, err
		}
		out = append(out, chunk.GetData()...)
	}
	return out, nil
}

func decodeGuestJSONPayload(raw []byte) string {
	var msg vxpgpb.JsonPayload
	if err := proto.Unmarshal(raw, &msg); err != nil {
		return ""
	}
	return msg.GetJson()
}

func callerIP(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		host = r.RemoteAddr
	}
	return strings.TrimPrefix(host, "::ffff:")
}

func isLoopbackOrUnixCaller(r *http.Request) bool {
	if r.RemoteAddr == "" || r.RemoteAddr == "@" {
		return true
	}
	ip := net.ParseIP(callerIP(r))
	return ip != nil && ip.IsLoopback()
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

func (s *hostState) snapshotSeen() (map[string]string, map[string]string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	cp := make(map[string]string, len(s.seen))
	for k, v := range s.seen {
		cp[k] = v
	}
	ipCp := make(map[string]string, len(s.ipToMachine))
	for k, v := range s.ipToMachine {
		ipCp[k] = v
	}
	return cp, ipCp
}

// buildGuestMux serves ONLY the guest-scoped virtax metadata surface on 169.254.169.254:80:
// GET /health, GET /identity (caller's own WhoIs), and POST /event (stamped with caller's
// WhoIs identity). All control/admin endpoints (/tap-policy, /probe, /events, /cow-telemetry,
// /metrics, /attribute) are strictly rejected with 403 Forbidden so no compromised guest VM or
// SQL superuser can disable eBPF TCX_DROP or inspect sibling branches.
func buildGuestMux(st *hostState) *http.ServeMux {
	mux := http.NewServeMux()

	mux.HandleFunc("GET /health", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "service": "vxpg-host", "surface": "guest-scoped"})
	})

	mux.HandleFunc("GET /identity", func(w http.ResponseWriter, r *http.Request) {
		ip := callerIP(r)
		ctx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
		defer cancel()
		who, err := st.whoIs(ctx, ip)
		if err != nil {
			writeJSON(w, http.StatusNotFound, map[string]any{
				"callerIp": ip,
				"error":    err.Error(),
			})
			return
		}
		st.recordWhoIsBinding(ip, who, false)
		writeJSON(w, http.StatusOK, map[string]any{
			"callerIp":    ip,
			"machineId":   who.ID,
			"machineName": who.Name,
			"worker":      who.Worker,
			"phase":       who.Phase,
			"config":      st.cfgJSON,
		})
	})

	mux.HandleFunc("POST /event", func(w http.ResponseWriter, r *http.Request) {
		ip := callerIP(r)
		ctx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
		defer cancel()
		who, err := st.whoIs(ctx, ip)
		if err != nil {
			writeJSON(w, http.StatusForbidden, map[string]any{"error": "WhoIs failed: " + err.Error(), "callerIp": ip})
			return
		}
		var body struct {
			Moment     string          `json:"moment"`
			At         string          `json:"at"`
			DurationMs float64         `json:"durationMs"`
			LSN        string          `json:"lsn"`
			Detail     string          `json:"detail"`
			Error      string          `json:"error"`
			ForkAudit  json.RawMessage `json:"forkAudit"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 1<<16)).Decode(&body); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}

		st.mu.Lock()
		st.seq++
		ev := verifiedEvent{
			Seq:          st.seq,
			ReceivedAt:   time.Now().UTC().Format(time.RFC3339Nano),
			CallerIP:     ip,
			VerifiedID:   who.ID,
			VerifiedName: who.Name,
			Moment:       body.Moment,
			At:           body.At,
			DurationMs:   body.DurationMs,
			LSN:          body.LSN,
			Detail:       body.Detail,
			Error:        body.Error,
			ForkAudit:    body.ForkAudit,
		}
		st.events = append(st.events, ev)
		if len(st.events) > 500 {
			st.events = st.events[len(st.events)-500:]
		}
		st.seen[who.ID] = who.Name
		key := fmt.Sprintf("%s|%s", who.ID, body.Moment)
		st.counts[key]++
		st.mu.Unlock()
		st.recordWhoIsBinding(ip, who, false)

		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "seq": ev.Seq, "verifiedMachineId": who.ID})
	})

	denyGuestAdmin := func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusForbidden, map[string]any{
			"ok":    false,
			"error": fmt.Sprintf("endpoint %s %s is disabled on guest metadata listener 169.254.169.254:80; use the authenticated host-only admin listener", r.Method, r.URL.Path),
		})
	}
	for _, p := range []string{"/tap-policy", "/hibernate-gate", "/hibernate-gate/stream", "/probe", "/events", "/cow-telemetry", "/metrics", "/attribute"} {
		mux.HandleFunc(p, denyGuestAdmin)
	}

	return mux
}

func requireAdminAuth(token string, next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if token != "" {
			hdr := r.Header.Get("Authorization")
			if !strings.HasPrefix(hdr, "Bearer ") {
				writeJSON(w, http.StatusUnauthorized, map[string]any{"ok": false, "error": "missing Bearer admin token"})
				return
			}
			got := strings.TrimPrefix(hdr, "Bearer ")
			if subtle.ConstantTimeCompare([]byte(got), []byte(token)) != 1 {
				writeJSON(w, http.StatusUnauthorized, map[string]any{"ok": false, "error": "invalid Bearer admin token"})
				return
			}
		} else if !isLoopbackOrUnixCaller(r) {
			writeJSON(w, http.StatusForbidden, map[string]any{"ok": false, "error": "host admin listener without VXPG_HOST_ADMIN_TOKEN accepts loopback/unix callers only"})
			return
		}
		next(w, r)
	}
}

// buildAdminMux serves the privileged worker-host admin surface (events, guest probe,
// kernel CoW/eBPF telemetry, active eBPF tap-policy enforcement, and Prometheus metrics)
// strictly on the host-only admin listener / Unix socket with constant-time Bearer auth.
func buildAdminMux(st *hostState, ep adminEndpoints) *http.ServeMux {
	mux := http.NewServeMux()
	procRoot := ep.ProcRoot
	if procRoot == "" {
		procRoot = "/proc"
	}

	mux.HandleFunc("GET /health", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":          true,
			"service":     "vxpg-host",
			"surface":     "host-admin",
			"authEnabled": ep.AdminToken != "",
		})
	})

	mux.HandleFunc("GET /events", requireAdminAuth(ep.AdminToken, func(w http.ResponseWriter, _ *http.Request) {
		st.mu.Lock()
		events := make([]verifiedEvent, len(st.events))
		copy(events, st.events)
		machines := make(map[string]string, len(st.seen))
		for k, v := range st.seen {
			machines[k] = v
		}
		st.mu.Unlock()
		writeJSON(w, http.StatusOK, map[string]any{
			"service":  "vxpg-host",
			"machines": machines,
			"events":   events,
		})
	}))

	mux.HandleFunc("GET /probe", requireAdminAuth(ep.AdminToken, func(w http.ResponseWriter, r *http.Request) {
		machineID := r.URL.Query().Get("machine")
		if machineID == "" {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "missing ?machine=<id>"})
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
		defer cancel()
		raw, err := st.callGuest(ctx, machineID, "vxpg-guest", "/vxpg.Guest/Status", nil)
		if err != nil {
			writeJSON(w, http.StatusBadGateway, map[string]any{"error": err.Error(), "machineId": machineID})
			return
		}
		payload := decodeGuestJSONPayload(raw)
		if payload == "" {
			writeJSON(w, http.StatusOK, map[string]any{"machineId": machineID, "rawBytes": len(raw)})
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(payload))
	}))

	mux.HandleFunc("POST /attribute", requireAdminAuth(ep.AdminToken, func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			IP          string `json:"ip"`
			MachineID   string `json:"machineId"`
			MachineName string `json:"machineName"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 1<<16)).Decode(&req); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		st.recordWhoIsBinding(req.IP, placedIdentity{ID: req.MachineID, Name: req.MachineName}, true)
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "ip": req.IP, "machineId": req.MachineID})
	}))

	mux.HandleFunc("GET /cow-telemetry", requireAdminAuth(ep.AdminToken, func(w http.ResponseWriter, _ *http.Request) {
		seen, ipMap := st.snapshotSeen()
		writeJSON(w, http.StatusOK, collectFullCowTelemetry(procRoot, ep.TapProbeURL, ep.TapStatsFile, ep.VirtaxCtrlURL, ep.VirtaxCtrlFile, seen, ipMap))
	}))

	mux.HandleFunc("POST /tap-policy", requireAdminAuth(ep.AdminToken, func(w http.ResponseWriter, r *http.Request) {
		body, err := io.ReadAll(io.LimitReader(r.Body, 1<<16))
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		var payloadMap map[string]any
		if json.Unmarshal(body, &payloadMap) == nil {
			if mid, ok := payloadMap["machineId"].(string); ok && mid != "" {
				if _, hasIP := payloadMap["guestIp"]; !hasIP {
					st.mu.Lock()
					knownIP := st.machineToIP[mid]
					st.mu.Unlock()
					if knownIP != "" {
						payloadMap["guestIp"] = knownIP
						if enriched, mErr := json.Marshal(payloadMap); mErr == nil {
							body = enriched
						}
					}
				}
			}
		}
		req, err := http.NewRequestWithContext(r.Context(), http.MethodPost, ep.TapPolicyURL, strings.NewReader(string(body)))
		if err != nil {
			writeJSON(w, http.StatusBadGateway, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		req.Header.Set("Content-Type", "application/json")
		if ep.TapAdminToken != "" {
			req.Header.Set("Authorization", "Bearer "+ep.TapAdminToken)
		}
		client := &http.Client{Timeout: 2 * time.Second}
		resp, err := client.Do(req)
		if err != nil {
			writeJSON(w, http.StatusBadGateway, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		defer resp.Body.Close()
		respBytes, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<16))
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(resp.StatusCode)
		_, _ = w.Write(respBytes)
	}))

	hibGateBaseURL := strings.TrimSuffix(strings.TrimSuffix(ep.TapPolicyURL, "/policy"), "/tap-policy") + "/hibernate-gate"
	mux.HandleFunc("GET /hibernate-gate", requireAdminAuth(ep.AdminToken, func(w http.ResponseWriter, r *http.Request) {
		req, err := http.NewRequestWithContext(r.Context(), http.MethodGet, hibGateBaseURL, nil)
		if err != nil {
			writeJSON(w, http.StatusBadGateway, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		client := &http.Client{Timeout: 2 * time.Second}
		resp, err := client.Do(req)
		if err != nil {
			writeJSON(w, http.StatusBadGateway, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		defer resp.Body.Close()
		respBytes, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<18))
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(resp.StatusCode)
		_, _ = w.Write(respBytes)
	}))
	mux.HandleFunc("POST /hibernate-gate", requireAdminAuth(ep.AdminToken, func(w http.ResponseWriter, r *http.Request) {
		body, err := io.ReadAll(io.LimitReader(r.Body, 1<<16))
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		req, err := http.NewRequestWithContext(r.Context(), http.MethodPost, hibGateBaseURL, strings.NewReader(string(body)))
		if err != nil {
			writeJSON(w, http.StatusBadGateway, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		req.Header.Set("Content-Type", "application/json")
		if ep.TapAdminToken != "" {
			req.Header.Set("Authorization", "Bearer "+ep.TapAdminToken)
		}
		client := &http.Client{Timeout: 2 * time.Second}
		resp, err := client.Do(req)
		if err != nil {
			writeJSON(w, http.StatusBadGateway, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		defer resp.Body.Close()
		respBytes, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<16))
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(resp.StatusCode)
		_, _ = w.Write(respBytes)
	}))

	mux.HandleFunc("GET /metrics", requireAdminAuth(ep.AdminToken, func(w http.ResponseWriter, _ *http.Request) {
		st.mu.Lock()
		keys := make([]string, 0, len(st.counts))
		for k := range st.counts {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		var b strings.Builder
		b.WriteString("# HELP vxpg_hook_events_total Verified Virtax guest hook events recorded by vxpg-host via WhoIs.\n")
		b.WriteString("# TYPE vxpg_hook_events_total counter\n")
		for _, k := range keys {
			parts := strings.SplitN(k, "|", 2)
			machine, event := parts[0], parts[1]
			fmt.Fprintf(&b, "vxpg_hook_events_total{machine=%q,event=%q} %d\n", machine, event, st.counts[k])
		}
		b.WriteString("# HELP vxpg_machines_seen Number of distinct microVMs verified via WhoIs.\n")
		b.WriteString("# TYPE vxpg_machines_seen gauge\n")
		fmt.Fprintf(&b, "vxpg_machines_seen %d\n", len(st.seen))
		st.mu.Unlock()

		seen, ipMap := st.snapshotSeen()
		cow := collectFullCowTelemetry(procRoot, ep.TapProbeURL, ep.TapStatsFile, ep.VirtaxCtrlURL, ep.VirtaxCtrlFile, seen, ipMap)
		b.WriteString("# HELP vxpg_worker_mem_used_bytes Worker host memory currently in use (MemTotal - MemAvailable).\n")
		b.WriteString("# TYPE vxpg_worker_mem_used_bytes gauge\n")
		fmt.Fprintf(&b, "vxpg_worker_mem_used_bytes %d\n", cow.MemUsedKB*1024)
		b.WriteString("# HELP vxpg_vmm_count Running virtax-vmm processes observed on this worker.\n")
		b.WriteString("# TYPE vxpg_vmm_count gauge\n")
		fmt.Fprintf(&b, "vxpg_vmm_count %d\n", cow.VmmCount)
		b.WriteString("# HELP vxpg_vmm_minflt_total Cumulative minor page faults (CoW demand/copy-up faults) per virtax-vmm process.\n")
		b.WriteString("# TYPE vxpg_vmm_minflt_total counter\n")
		for _, v := range cow.Vmms {
			fmt.Fprintf(&b, "vxpg_vmm_minflt_total{pid=%q} %d\n", fmt.Sprintf("%d", v.PID), v.Minflt)
		}
		b.WriteString("# HELP vxpg_vmm_rss_bytes Resident set size per virtax-vmm process.\n")
		b.WriteString("# TYPE vxpg_vmm_rss_bytes gauge\n")
		for _, v := range cow.Vmms {
			fmt.Fprintf(&b, "vxpg_vmm_rss_bytes{pid=%q} %d\n", fmt.Sprintf("%d", v.PID), v.VmRssKB*1024)
		}
		attachedVal := 0
		if cow.EbpfTap != nil && cow.EbpfTap.Attached {
			attachedVal = 1
		}
		b.WriteString("# HELP vxpg_tap_attached Whether CO-RE eBPF TCX tap probe stats are available on this worker.\n")
		b.WriteString("# TYPE vxpg_tap_attached gauge\n")
		fmt.Fprintf(&b, "vxpg_tap_attached %d\n", attachedVal)
		if cow.EbpfTap != nil && cow.EbpfTap.Attached {
			b.WriteString("# HELP vxpg_tap_pg_rx_bytes_total PostgreSQL port-5432 RX bytes counted by eBPF TCX.\n")
			b.WriteString("# TYPE vxpg_tap_pg_rx_bytes_total counter\n")
			fmt.Fprintf(&b, "vxpg_tap_pg_rx_bytes_total %d\n", cow.EbpfTap.TotalPgRxBytes)
			b.WriteString("# HELP vxpg_tap_pg_tx_bytes_total PostgreSQL port-5432 TX bytes counted by eBPF TCX.\n")
			b.WriteString("# TYPE vxpg_tap_pg_tx_bytes_total counter\n")
			fmt.Fprintf(&b, "vxpg_tap_pg_tx_bytes_total %d\n", cow.EbpfTap.TotalPgTxBytes)
			b.WriteString("# HELP vxpg_tap_pg_tcp_rst_total PostgreSQL port-5432 TCP RST packets counted by eBPF TCX.\n")
			b.WriteString("# TYPE vxpg_tap_pg_tcp_rst_total counter\n")
			fmt.Fprintf(&b, "vxpg_tap_pg_tcp_rst_total %d\n", cow.EbpfTap.TotalPgTcpRst)
			b.WriteString("# HELP vxpg_tap_all_tcp_rst_total Total TCP RST packets across attached Virtax TAPs.\n")
			b.WriteString("# TYPE vxpg_tap_all_tcp_rst_total counter\n")
			fmt.Fprintf(&b, "vxpg_tap_all_tcp_rst_total %d\n", cow.EbpfTap.TotalAllTcpRst)
			b.WriteString("# HELP vxpg_tap_ipv6_tcp_packets_total IPv6 TCP packets counted by eBPF TCX.\n")
			b.WriteString("# TYPE vxpg_tap_ipv6_tcp_packets_total counter\n")
			fmt.Fprintf(&b, "vxpg_tap_ipv6_tcp_packets_total %d\n", cow.EbpfTap.TotalIpv6TcpPackets)
			b.WriteString("# HELP vxpg_tap_policy_dropped_packets_total Outbound packets dropped in-kernel by active stateful TCX_DROP firewall.\n")
			b.WriteString("# TYPE vxpg_tap_policy_dropped_packets_total counter\n")
			fmt.Fprintf(&b, "vxpg_tap_policy_dropped_packets_total %d\n", cow.EbpfTap.TotalPolicyDroppedPackets)
			b.WriteString("# HELP vxpg_tap_policy_dropped_non_tcp_total Non-TCP/L2 packets dropped by default-deny TCX firewall.\n")
			b.WriteString("# TYPE vxpg_tap_policy_dropped_non_tcp_total counter\n")
			fmt.Fprintf(&b, "vxpg_tap_policy_dropped_non_tcp_total %d\n", cow.EbpfTap.TotalPolicyDroppedNonTcp)
			b.WriteString("# HELP vxpg_tap_policy_dropped_frag_total IPv4 fragments / IPv6 extension-header packets dropped by TCX firewall.\n")
			b.WriteString("# TYPE vxpg_tap_policy_dropped_frag_total counter\n")
			fmt.Fprintf(&b, "vxpg_tap_policy_dropped_frag_total %d\n", cow.EbpfTap.TotalPolicyDroppedFrag)
			b.WriteString("# HELP vxpg_tap_policy_dropped_spoof_total Source-IP spoofed packets dropped by WhoIs anti-spoof TCX check.\n")
			b.WriteString("# TYPE vxpg_tap_policy_dropped_spoof_total counter\n")
			fmt.Fprintf(&b, "vxpg_tap_policy_dropped_spoof_total %d\n", cow.EbpfTap.TotalPolicyDroppedSpoof)
			b.WriteString("# HELP vxpg_tap_policy_dropped_conntrack_total Unsolicited outbound port-5432 packets dropped by stateful pg_conntrack.\n")
			b.WriteString("# TYPE vxpg_tap_policy_dropped_conntrack_total counter\n")
			fmt.Fprintf(&b, "vxpg_tap_policy_dropped_conntrack_total %d\n", cow.EbpfTap.TotalPolicyDroppedConntrack)
			for _, ifc := range cow.EbpfTap.Interfaces {
				if ifc.IdleSeconds != nil {
					fmt.Fprintf(&b, "vxpg_tap_idle_seconds{iface=%q,machine=%q,branch=%q} %.3f\n", ifc.IfName, ifc.MachineID, ifc.BranchName, *ifc.IdleSeconds)
				}
			}
		}
		if cow.VirtaxControl != nil && cow.VirtaxControl.Available && cow.VirtaxControl.Held != nil {
			b.WriteString("# HELP vxpg_kernel_held_in_memory_bytes Physical CoW memory bytes held by virtax_host.ko (/dev/virtax-control HELD).\n")
			b.WriteString("# TYPE vxpg_kernel_held_in_memory_bytes gauge\n")
			fmt.Fprintf(&b, "vxpg_kernel_held_in_memory_bytes %d\n", cow.VirtaxControl.Held.InMemoryBytes)
			b.WriteString("# HELP vxpg_kernel_layers_total Active CoW memory layers held in virtax_host.ko.\n")
			b.WriteString("# TYPE vxpg_kernel_layers_total gauge\n")
			fmt.Fprintf(&b, "vxpg_kernel_layers_total %d\n", cow.VirtaxControl.Held.Layers)
			b.WriteString("# HELP vxpg_kernel_regions_total Active VM memory regions held in virtax_host.ko.\n")
			b.WriteString("# TYPE vxpg_kernel_regions_total gauge\n")
			fmt.Fprintf(&b, "vxpg_kernel_regions_total %d\n", cow.VirtaxControl.Held.Regions)
			b.WriteString("# HELP vxpg_kernel_most_layers Maximum CoW chain depth enforced by virtax_host.ko (MOST_LAYERS).\n")
			b.WriteString("# TYPE vxpg_kernel_most_layers gauge\n")
			fmt.Fprintf(&b, "vxpg_kernel_most_layers %d\n", cow.VirtaxControl.MostLayers)
			b.WriteString("# HELP vxpg_kernel_dedup_ratio Virtual region bytes divided by physical kernel CoW RAM held.\n")
			b.WriteString("# TYPE vxpg_kernel_dedup_ratio gauge\n")
			fmt.Fprintf(&b, "vxpg_kernel_dedup_ratio %.2f\n", cow.VirtaxControl.DedupRatio)
		}

		w.Header().Set("Content-Type", "text/plain; version=0.0.4")
		_, _ = w.Write([]byte(b.String()))
	}))

	return mux
}

func loadTokenFromFile(path string) string {
	if path == "" {
		return ""
	}
	b, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(b))
}

func main() {
	listenAddr := flag.String("listen", "169.254.169.254", "Guest-scoped IPv4 metadata address to bind port 80 (/health, /identity, /event ONLY)")
	adminListen := flag.String("admin-listen", os.Getenv("VXPG_HOST_ADMIN_LISTEN"), "Host-only authenticated admin TCP listen address (default 127.0.0.1:9465)")
	adminSocket := flag.String("admin-socket", os.Getenv("VXPG_HOST_ADMIN_SOCKET"), "Optional host-only admin Unix domain socket path")
	adminTokenFlag := flag.String("admin-token", os.Getenv("VXPG_HOST_ADMIN_TOKEN"), "Bearer token required on host-only admin endpoints")
	adminTokenFile := flag.String("admin-token-file", os.Getenv("VXPG_HOST_ADMIN_TOKEN_FILE"), "Path to file containing host-only admin Bearer token")
	configPath := flag.String("config", "", "path to JSON config file")
	workerSock := flag.String("worker", "", "path to virtax-worker Hosted gRPC Unix socket")
	flag.Parse()

	var parsedCfg hostConfigFile
	var publicCfg json.RawMessage = json.RawMessage(`null`)
	if *configPath != "" {
		if b, err := os.ReadFile(*configPath); err == nil && len(b) > 0 {
			_ = json.Unmarshal(b, &parsedCfg)
			publicCfg = sanitizePublicConfig(b)
		}
	}

	resolvedAdminListen := strings.TrimSpace(*adminListen)
	if resolvedAdminListen == "" {
		resolvedAdminListen = strings.TrimSpace(parsedCfg.AdminListen)
	}
	if resolvedAdminListen == "" {
		resolvedAdminListen = "127.0.0.1:9465"
	}

	resolvedAdminSocket := strings.TrimSpace(*adminSocket)
	if resolvedAdminSocket == "" {
		resolvedAdminSocket = strings.TrimSpace(parsedCfg.AdminSocket)
	}

	resolvedAdminToken := strings.TrimSpace(*adminTokenFlag)
	if resolvedAdminToken == "" {
		resolvedAdminToken = loadTokenFromFile(strings.TrimSpace(*adminTokenFile))
	}
	if resolvedAdminToken == "" {
		resolvedAdminToken = loadTokenFromFile(strings.TrimSpace(parsedCfg.AdminTokenFile))
	}
	if resolvedAdminToken == "" {
		resolvedAdminToken = strings.TrimSpace(parsedCfg.AdminToken)
	}
	if resolvedAdminToken == "" {
		// Check conventional host-only token file placed by vxpg bootstrap / ./try
		resolvedAdminToken = loadTokenFromFile("/run/vxpg-host-admin.token")
	}

	resolvedTapToken := strings.TrimSpace(os.Getenv("VXPG_TAP_ADMIN_TOKEN"))
	if resolvedTapToken == "" {
		resolvedTapToken = strings.TrimSpace(parsedCfg.TapAdminToken)
	}
	if resolvedTapToken == "" {
		resolvedTapToken = resolvedAdminToken
	}

	conn, err := grpc.NewClient(
		"unix://"+*workerSock,
		grpc.WithTransportCredentials(insecure.NewCredentials()),
	)
	if err != nil {
		log.Fatalf("dial worker socket %s: %v", *workerSock, err)
	}
	defer conn.Close()

	tapAttrURL := os.Getenv("VXPG_TAP_ATTR_URL")
	if tapAttrURL == "" {
		tapAttrURL = "http://127.0.0.1:9464/attribute"
	}

	st := &hostState{
		counts:        make(map[string]uint64),
		seen:          make(map[string]string),
		ipToMachine:   make(map[string]string),
		machineToIP:   make(map[string]string),
		tapAttrURL:    tapAttrURL,
		tapAdminToken: resolvedTapToken,
		hosted:        hostedpb.NewHostedClient(conn),
		cfgJSON:       publicCfg,
	}

	tapProbeURL := os.Getenv("VXPG_TAP_PROBE_URL")
	if tapProbeURL == "" {
		tapProbeURL = "http://127.0.0.1:9464/tap-stats"
	}
	tapPolicyURL := os.Getenv("VXPG_TAP_POLICY_URL")
	if tapPolicyURL == "" {
		tapPolicyURL = "http://127.0.0.1:9464/policy"
	}
	tapStatsFile := os.Getenv("VXPG_TAP_STATS_FILE")
	if tapStatsFile == "" {
		tapStatsFile = "/run/vxpg-tap-stats.json"
	}
	virtaxCtrlURL := os.Getenv("VXPG_VIRTAX_CONTROL_URL")
	if virtaxCtrlURL == "" {
		virtaxCtrlURL = "http://127.0.0.1:9464/virtax-control"
	}
	virtaxCtrlFile := os.Getenv("VXPG_VIRTAX_CONTROL_FILE")
	if virtaxCtrlFile == "" {
		virtaxCtrlFile = "/run/vxpg-virtax-control.json"
	}

	guestMux := buildGuestMux(st)
	adminMux := buildAdminMux(st, adminEndpoints{
		ProcRoot:       "/proc",
		TapProbeURL:    tapProbeURL,
		TapPolicyURL:   tapPolicyURL,
		TapStatsFile:   tapStatsFile,
		TapAdminToken:  resolvedTapToken,
		VirtaxCtrlURL:  virtaxCtrlURL,
		VirtaxCtrlFile: virtaxCtrlFile,
		AdminToken:     resolvedAdminToken,
	})

	if resolvedAdminSocket != "" {
		_ = os.Remove(resolvedAdminSocket)
		if err := os.MkdirAll(filepath.Dir(resolvedAdminSocket), 0o755); err == nil {
			if ulis, err := net.Listen("unix", resolvedAdminSocket); err == nil {
				_ = os.Chmod(resolvedAdminSocket, 0o660)
				go func() {
					log.Printf("vxpg-host admin unix socket listening on %s (auth=%v)", resolvedAdminSocket, resolvedAdminToken != "")
					if sErr := http.Serve(ulis, adminMux); sErr != nil && !errors.Is(sErr, http.ErrServerClosed) {
						log.Printf("vxpg-host admin unix socket error: %v", sErr)
					}
				}()
			} else {
				log.Printf("vxpg-host: warning: admin unix socket %s failed: %v", resolvedAdminSocket, err)
			}
		}
	}

	if resolvedAdminListen != "" && !strings.EqualFold(resolvedAdminListen, "none") {
		go func() {
			log.Printf("vxpg-host admin TCP listening on %s (auth=%v)", resolvedAdminListen, resolvedAdminToken != "")
			if sErr := http.ListenAndServe(resolvedAdminListen, adminMux); sErr != nil && !errors.Is(sErr, http.ErrServerClosed) {
				log.Printf("vxpg-host admin TCP error on %s: %v", resolvedAdminListen, sErr)
			}
		}()
	}

	addr := net.JoinHostPort(*listenAddr, "80")
	log.Printf("vxpg-host guest-scoped metadata listening on %s (worker=%s, admin=%s, protoc gRPC stubs)", addr, *workerSock, resolvedAdminListen)
	if err := http.ListenAndServe(addr, guestMux); err != nil {
		log.Fatalf("listen: %v", err)
	}
}
