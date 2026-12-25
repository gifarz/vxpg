package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"google.golang.org/grpc"
)

type guestConfig struct {
	Password       string `json:"password"`
	HostServiceURL string `json:"hostServiceUrl"`
	BranchName     string `json:"branchName"`
}

type hookEvent struct {
	Moment     string     `json:"moment"`
	At         string     `json:"at"`
	DurationMs float64    `json:"durationMs"`
	LSN        string     `json:"lsn,omitempty"`
	Detail     string     `json:"detail,omitempty"`
	Error      string     `json:"error,omitempty"`
	ForkAudit  *forkAudit `json:"forkAudit,omitempty"`
}

type state struct {
	mu            sync.Mutex
	machineID     string
	config        guestConfig
	hooks         []hookEvent
	lastForkAudit *forkAudit
}

func (s *state) record(ev hookEvent) {
	s.mu.Lock()
	s.hooks = append(s.hooks, ev)
	if len(s.hooks) > 100 {
		s.hooks = s.hooks[len(s.hooks)-100:]
	}
	machineID := s.machineID
	hostURL := s.config.HostServiceURL
	s.mu.Unlock()

	if b, err := json.Marshal(ev); err == nil {
		f, ferr := os.OpenFile("/tmp/vxpg-hooks.jsonl", os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644)
		if ferr == nil {
			_, _ = f.Write(append(b, '\n'))
			_ = f.Close()
		}
	}

	if hostURL == "" {
		hostURL = "http://169.254.169.254"
	}
	body := map[string]any{
		"machineId":  machineID,
		"moment":     ev.Moment,
		"at":         ev.At,
		"durationMs": ev.DurationMs,
		"lsn":        ev.LSN,
		"detail":     ev.Detail,
		"error":      ev.Error,
	}
	if ev.ForkAudit != nil {
		body["forkAudit"] = ev.ForkAudit
	}
	go postHostEvent(hostURL+"/event", body)
}

func postHostEvent(url string, body map[string]any) {
	data, err := json.Marshal(body)
	if err != nil {
		return
	}
	client := &http.Client{Timeout: 1200 * time.Millisecond}
	resp, err := client.Post(url, "application/json", bytes.NewReader(data))
	if err == nil {
		_ = resp.Body.Close()
	}
}

// queryHostIdentity calls vxpg-host (169.254.169.254/identity -> Hosted/WhoIs)
// so a VM forked from a Point discovers its true new machineId immediately on thaw,
// instead of keeping the parent's machineId from CoW-cloned memory.
// It retries up to 3 times with short backoff inside the caller's hook budget.
func queryHostIdentity(ctx context.Context, hostURL string) (machineID, machineName string, err error) {
	if hostURL == "" {
		hostURL = "http://169.254.169.254"
	}
	var lastErr error
	for attempt := 0; attempt < 3; attempt++ {
		if attempt > 0 {
			delay := time.Duration(attempt) * 150 * time.Millisecond
			timer := time.NewTimer(delay)
			select {
			case <-ctx.Done():
				timer.Stop()
				return "", "", ctx.Err()
			case <-timer.C:
			}
		}

		reqCtx, cancel := context.WithTimeout(ctx, 600*time.Millisecond)
		req, reqErr := http.NewRequestWithContext(reqCtx, http.MethodGet, hostURL+"/identity", nil)
		if reqErr != nil {
			cancel()
			return "", "", reqErr
		}
		resp, doErr := http.DefaultClient.Do(req)
		if doErr != nil {
			cancel()
			lastErr = doErr
			continue
		}
		var out struct {
			MachineID   string `json:"machineId"`
			MachineName string `json:"machineName"`
		}
		status := resp.StatusCode
		decodeErr := json.NewDecoder(resp.Body).Decode(&out)
		_ = resp.Body.Close()
		cancel()

		if status != http.StatusOK {
			lastErr = fmt.Errorf("unexpected status %d from %s/identity", status, hostURL)
			continue
		}
		if decodeErr != nil {
			lastErr = decodeErr
			continue
		}
		if out.MachineID == "" {
			lastErr = fmt.Errorf("empty machineId from %s/identity", hostURL)
			continue
		}
		return out.MachineID, out.MachineName, nil
	}
	if lastErr == nil {
		lastErr = fmt.Errorf("failed to resolve identity from %s/identity", hostURL)
	}
	return "", "", lastErr
}

func (s *state) snapshotConfig() (string, guestConfig, []hookEvent, *forkAudit) {
	s.mu.Lock()
	defer s.mu.Unlock()
	cp := make([]hookEvent, len(s.hooks))
	copy(cp, s.hooks)
	var auditCopy *forkAudit
	if s.lastForkAudit != nil {
		a := *s.lastForkAudit
		auditCopy = &a
	}
	return s.machineID, s.config, cp, auditCopy
}

type guestHandler struct {
	st *state
}

func (h *guestHandler) handleConfigure(ctx context.Context, raw []byte) ([]byte, error) {
	req := parseConfigureRequest(raw)
	cfg := guestConfig{
		Password:       "vxpg",
		HostServiceURL: "http://169.254.169.254",
	}
	if req.Config != "" {
		_ = json.Unmarshal([]byte(req.Config), &cfg)
		if cfg.Password == "" {
			cfg.Password = "vxpg"
		}
		if cfg.HostServiceURL == "" {
			cfg.HostServiceURL = "http://169.254.169.254"
		}
	}
	// On WHY_CONFIG_CHANGED after a fork, init's in-memory req.Machine still carries the parent Point's ID.
	// Prefer WhoIs from vxpg-host whenever reachable so machineID is always the true running VM's ID.
	verifiedID, _, _ := queryHostIdentity(ctx, cfg.HostServiceURL)
	h.st.mu.Lock()
	if verifiedID != "" {
		h.st.machineID = verifiedID
	} else if h.st.machineID == "" && req.Machine != "" {
		h.st.machineID = req.Machine
	}
	h.st.config = cfg
	curID := h.st.machineID
	h.st.mu.Unlock()
	log.Printf("vxpg-guest configured machine=%s why=%d branch=%s", curID, req.Why, cfg.BranchName)
	return encodeBoolTrue(), nil
}

func (h *guestHandler) handleHook(ctx context.Context, raw []byte) ([]byte, error) {
	start := time.Now()
	moment := parseHookRequest(raw)
	machineID, cfg, _, _ := h.st.snapshotConfig()

	// Always stay well under Virtax init's 5s per-hook deadline.
	hctx, cancel := context.WithTimeout(ctx, 3500*time.Millisecond)
	defer cancel()

	var ev hookEvent
	ev.At = time.Now().UTC().Format(time.RFC3339Nano)

	switch moment {
	case 0: // HOOK_BEFORE_CAPTURE
		ev.Moment = "before-capture"
		lsn, err := runCheckpoint(hctx, cfg.Password)
		ev.LSN = lsn
		if err != nil {
			ev.Error = err.Error()
			ev.Detail = "checkpoint failed (pg may not be ready yet)"
		} else {
			ev.Detail = "CHECKPOINT flushed WAL"
		}
	case 1: // HOOK_AFTER_START_FROM_POINT
		ev.Moment = "after-start-from-point"
		// Refresh our true post-fork machine identity via vxpg-host WhoIs before stamping lineage.
		newID, newName, whoIsErr := queryHostIdentity(hctx, cfg.HostServiceURL)
		whoIsVerified := whoIsErr == nil && newID != ""
		if whoIsVerified {
			machineID = newID
			h.st.mu.Lock()
			h.st.machineID = newID
			if newName != "" && (h.st.config.BranchName == "" || h.st.config.BranchName == "__template__") {
				if len(newName) > 5 && newName[:5] == "vxpg-" {
					h.st.config.BranchName = newName[5:]
				} else {
					h.st.config.BranchName = newName
				}
			}
			h.st.mu.Unlock()
		}
		audit, err := handleForkHookPG(hctx, cfg.Password, machineID, whoIsVerified)
		ev.LSN = audit.LSN
		ev.ForkAudit = &audit
		h.st.mu.Lock()
		a := audit
		h.st.lastForkAudit = &a
		h.st.mu.Unlock()
		if err != nil {
			ev.Error = err.Error()
			ev.Detail = "post-fork hook error"
		} else if whoIsErr != nil {
			ev.Error = fmt.Sprintf("WhoIs identity refresh failed: %v", whoIsErr)
			ev.Detail = fmt.Sprintf("WhoIs=unavailable (kept %s), terminated=%d, slotsDropped=%d, subsDisabled=%d, inRecovery=%t, writeProbe=%t", machineID, audit.TerminatedBackends, audit.DroppedReplSlots, audit.DisabledSubscriptions, audit.InRecovery, audit.WriteProbeOK)
		} else if len(audit.AuditErrors) > 0 {
			ev.Error = "forkAudit errors: " + strings.Join(audit.AuditErrors, "; ")
			ev.Detail = fmt.Sprintf("WhoIs=%s, terminated=%d, slotsDropped=%d, subsDisabled=%d, inRecovery=%t, writeProbe=%t, errors=%d", machineID, audit.TerminatedBackends, audit.DroppedReplSlots, audit.DisabledSubscriptions, audit.InRecovery, audit.WriteProbeOK, len(audit.AuditErrors))
		} else {
			ev.Detail = fmt.Sprintf("WhoIs=%s, terminated=%d, slotsDropped=%d, subsDisabled=%d, inRecovery=%t, writeProbe=%t", machineID, audit.TerminatedBackends, audit.DroppedReplSlots, audit.DisabledSubscriptions, audit.InRecovery, audit.WriteProbeOK)
		}
	case 2: // HOOK_AFTER_WAKE
		ev.Moment = "after-wake"
		if machineID == "" {
			if newID, _, err := queryHostIdentity(hctx, cfg.HostServiceURL); err == nil && newID != "" {
				machineID = newID
				h.st.mu.Lock()
				h.st.machineID = newID
				h.st.mu.Unlock()
			}
		}
		lsn, err := handleWakeHookPG(hctx, cfg.Password, machineID)
		ev.LSN = lsn
		if err != nil {
			ev.Error = err.Error()
			ev.Detail = "post-wake hook error"
		} else {
			ev.Detail = "verified PG ready and stamped _vxpg_lineage"
		}
	default:
		ev.Moment = fmt.Sprintf("unknown-%d", moment)
	}

	ev.DurationMs = float64(time.Since(start).Microseconds()) / 1000.0
	h.st.record(ev)
	log.Printf("vxpg-guest hook=%s lsn=%s duration=%.2fms err=%s", ev.Moment, ev.LSN, ev.DurationMs, ev.Error)
	return encodeBoolTrue(), nil
}

func (h *guestHandler) handleStatus(ctx context.Context, _ []byte) ([]byte, error) {
	machineID, cfg, hooks, lastAudit := h.st.snapshotConfig()
	qctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()

	ready, lsn, postmasterStart, inRecovery, active, dbSize, lineage := pgStatusSnapshot(qctx, cfg.Password)
	payload, _ := json.Marshal(map[string]any{
		"machineId":           machineID,
		"branchName":          cfg.BranchName,
		"configured":          machineID != "",
		"pgReady":             ready,
		"lsn":                 lsn,
		"postmasterStartTime": postmasterStart,
		"inRecovery":          inRecovery,
		"activeBackends":      active,
		"dbSizeBytes":         dbSize,
		"hookHistory":         hooks,
		"lineageRows":         lineage,
		"lastForkAudit":       lastAudit,
	})
	return encodePayloadString(string(payload)), nil
}

func (h *guestHandler) handleQuery(ctx context.Context, raw []byte) ([]byte, error) {
	_, cfg, _, _ := h.st.snapshotConfig()
	reqJSON := parsePayloadString(raw)
	var req struct {
		SQL      string `json:"sql"`
		Database string `json:"database"`
	}
	if err := json.Unmarshal([]byte(reqJSON), &req); err != nil {
		out, _ := json.Marshal(queryResult{Error: "invalid request json: " + err.Error()})
		return encodePayloadString(string(out)), nil
	}
	qctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()

	res := runSQLQuery(qctx, cfg.Password, req.Database, req.SQL)
	out, _ := json.Marshal(res)
	return encodePayloadString(string(out)), nil
}

func (h *guestHandler) handleMetrics(ctx context.Context, _ []byte) ([]byte, error) {
	machineID, cfg, _, _ := h.st.snapshotConfig()
	qctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()

	dbSize, active, lsn, tables, err := pgMetricsSnapshot(qctx, cfg.Password)
	m := map[string]any{
		"machineId":      machineID,
		"dbSizeBytes":    dbSize,
		"activeBackends": active,
		"lsn":            lsn,
		"tables":         tables,
	}
	if err != nil {
		m["error"] = err.Error()
	}
	out, _ := json.Marshal(m)
	return encodePayloadString(string(out)), nil
}

func main() {
	if len(os.Args) < 2 {
		log.Fatalf("usage: %s <unix-socket-path>", os.Args[0])
	}
	sockPath := os.Args[len(os.Args)-1]
	_ = os.MkdirAll(filepath.Dir(sockPath), 0o755)
	_ = os.Remove(sockPath)

	lis, err := net.Listen("unix", sockPath)
	if err != nil {
		log.Fatalf("listen unix %s: %v", sockPath, err)
	}
	_ = os.Chmod(sockPath, 0o660)

	h := &guestHandler{st: &state{}}
	srv := grpc.NewServer(grpc.ForceServerCodec(rawBytesCodec{}))

	srv.RegisterService(&grpc.ServiceDesc{
		ServiceName: "virtax.init.Guest",
		HandlerType: (*any)(nil),
		Methods: []grpc.MethodDesc{
			{
				MethodName: "Configure",
				Handler: func(_ any, ctx context.Context, dec func(any) error, _ grpc.UnaryServerInterceptor) (any, error) {
					var raw []byte
					if err := dec(&raw); err != nil {
						return nil, err
					}
					return h.handleConfigure(ctx, raw)
				},
			},
			{
				MethodName: "Hook",
				Handler: func(_ any, ctx context.Context, dec func(any) error, _ grpc.UnaryServerInterceptor) (any, error) {
					var raw []byte
					if err := dec(&raw); err != nil {
						return nil, err
					}
					return h.handleHook(ctx, raw)
				},
			},
		},
	}, struct{}{})

	srv.RegisterService(&grpc.ServiceDesc{
		ServiceName: "vxpg.Guest",
		HandlerType: (*any)(nil),
		Methods: []grpc.MethodDesc{
			{
				MethodName: "Status",
				Handler: func(_ any, ctx context.Context, dec func(any) error, _ grpc.UnaryServerInterceptor) (any, error) {
					var raw []byte
					if err := dec(&raw); err != nil {
						return nil, err
					}
					return h.handleStatus(ctx, raw)
				},
			},
			{
				MethodName: "Query",
				Handler: func(_ any, ctx context.Context, dec func(any) error, _ grpc.UnaryServerInterceptor) (any, error) {
					var raw []byte
					if err := dec(&raw); err != nil {
						return nil, err
					}
					return h.handleQuery(ctx, raw)
				},
			},
			{
				MethodName: "Metrics",
				Handler: func(_ any, ctx context.Context, dec func(any) error, _ grpc.UnaryServerInterceptor) (any, error) {
					var raw []byte
					if err := dec(&raw); err != nil {
						return nil, err
					}
					return h.handleMetrics(ctx, raw)
				},
			},
		},
	}, struct{}{})

	log.Printf("vxpg-guest listening on %s", sockPath)
	if err := srv.Serve(lis); err != nil {
		log.Fatalf("serve: %v", err)
	}
}
