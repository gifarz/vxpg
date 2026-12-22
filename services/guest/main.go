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
	Moment     string  `json:"moment"`
	At         string  `json:"at"`
	DurationMs float64 `json:"durationMs"`
	LSN        string  `json:"lsn,omitempty"`
	Detail     string  `json:"detail,omitempty"`
	Error      string  `json:"error,omitempty"`
}

type state struct {
	mu        sync.Mutex
	machineID string
	config    guestConfig
	hooks     []hookEvent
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
	go postHostEvent(hostURL+"/event", map[string]any{
		"machineId":  machineID,
		"moment":     ev.Moment,
		"at":         ev.At,
		"durationMs": ev.DurationMs,
		"lsn":        ev.LSN,
		"detail":     ev.Detail,
		"error":      ev.Error,
	})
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

func (s *state) snapshotConfig() (string, guestConfig, []hookEvent) {
	s.mu.Lock()
	defer s.mu.Unlock()
	cp := make([]hookEvent, len(s.hooks))
	copy(cp, s.hooks)
	return s.machineID, s.config, cp
}

type guestHandler struct {
	st *state
}

func (h *guestHandler) handleConfigure(_ context.Context, raw []byte) ([]byte, error) {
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
	h.st.mu.Lock()
	h.st.machineID = req.Machine
	h.st.config = cfg
	h.st.mu.Unlock()
	log.Printf("vxpg-guest configured machine=%s why=%d branch=%s", req.Machine, req.Why, cfg.BranchName)
	return encodeBoolTrue(), nil
}

func (h *guestHandler) handleHook(ctx context.Context, raw []byte) ([]byte, error) {
	start := time.Now()
	moment := parseHookRequest(raw)
	machineID, cfg, _ := h.st.snapshotConfig()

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
		terminated, lsn, err := handleForkHookPG(hctx, cfg.Password, machineID)
		ev.LSN = lsn
		if err != nil {
			ev.Error = err.Error()
			ev.Detail = "post-fork hook error"
		} else {
			ev.Detail = fmt.Sprintf("terminated %d stale backend(s), stamped _vxpg_lineage", terminated)
		}
	case 2: // HOOK_AFTER_WAKE
		ev.Moment = "after-wake"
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
	machineID, cfg, hooks := h.st.snapshotConfig()
	qctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()

	ready, lsn, active, dbSize, lineage := pgStatusSnapshot(qctx, cfg.Password)
	payload, _ := json.Marshal(map[string]any{
		"machineId":      machineID,
		"branchName":     cfg.BranchName,
		"configured":     machineID != "",
		"pgReady":        ready,
		"lsn":            lsn,
		"activeBackends": active,
		"dbSizeBytes":    dbSize,
		"hookHistory":    hooks,
		"lineageRows":    lineage,
	})
	return encodePayloadString(string(payload)), nil
}

func (h *guestHandler) handleQuery(ctx context.Context, raw []byte) ([]byte, error) {
	_, cfg, _ := h.st.snapshotConfig()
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
	machineID, cfg, _ := h.st.snapshotConfig()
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
