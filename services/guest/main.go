package main

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/base64"
	"encoding/binary"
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

	"vxpg/guest/pb/initpb"
	"vxpg/guest/pb/vxpgpb"
)

type guestConfig struct {
	Password         string `json:"password"`
	PreviousPassword string `json:"previousPassword,omitempty"`
	RotatePassword   bool   `json:"rotatePassword,omitempty"`
	HostServiceURL   string `json:"hostServiceUrl"`
	BranchName       string `json:"branchName"`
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
	mu              sync.Mutex
	machineID       string
	config          guestConfig
	hooks           []hookEvent
	lastForkAudit   *forkAudit
	lastPreparedLSN string
	lastPreparedAt  time.Time
}

// bumpMmapForkEpoch atomically advances the shared mmap'd fork-epoch page read by
// vxpg_cow.so's pthread_atfork() and ClientAuthentication_hook BEFORE any SQL connection
// or SCRAM/TLS handshake happens on a freshly thawed CoW fork.
func bumpMmapForkEpoch() uint64 {
	var maxEpoch uint64
	for _, p := range []string{"/dev/shm/vxpg_fork_epoch", "/tmp/vxpg_fork_epoch"} {
		f, err := os.OpenFile(p, os.O_RDWR, 0)
		if err != nil {
			continue
		}
		var buf [8]byte
		_, _ = f.ReadAt(buf[:], 0)
		next := binary.LittleEndian.Uint64(buf[:]) + 1
		binary.LittleEndian.PutUint64(buf[:], next)
		_, _ = f.WriteAt(buf[:], 0)
		_ = f.Close()
		if next > maxEpoch {
			maxEpoch = next
		}
	}
	return maxEpoch
}

func (s *state) setPrepared(lsn string, at time.Time) {
	s.mu.Lock()
	s.lastPreparedLSN = lsn
	s.lastPreparedAt = at
	s.mu.Unlock()
}

func (s *state) takePrepared() (string, time.Time) {
	s.mu.Lock()
	lsn := s.lastPreparedLSN
	at := s.lastPreparedAt
	s.lastPreparedLSN = ""
	s.lastPreparedAt = time.Time{}
	s.mu.Unlock()
	return lsn, at
}

func (s *state) clearPrepared() {
	s.mu.Lock()
	s.lastPreparedLSN = ""
	s.lastPreparedAt = time.Time{}
	s.mu.Unlock()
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

type initGuestServer struct {
	initpb.UnimplementedGuestServer
	st *state
}

func (s *initGuestServer) Configure(ctx context.Context, req *initpb.ConfigureRequest) (*initpb.ConfigureResponse, error) {
	cfg := guestConfig{
		Password:       "vxpg",
		HostServiceURL: "http://169.254.169.254",
	}
	if req.GetConfig() != "" {
		_ = json.Unmarshal([]byte(req.GetConfig()), &cfg)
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

	// Per-branch credential rotation: if control plane pushed a new Virtax Secret Store password,
	// rotate ALTER ROLE postgres inside the guest VM before switching the active guest password.
	s.st.mu.Lock()
	oldActivePw := s.st.config.Password
	s.st.mu.Unlock()
	if cfg.RotatePassword && cfg.Password != "" {
		prevPw := cfg.PreviousPassword
		if prevPw == "" {
			prevPw = oldActivePw
		}
		if prevPw != "" && prevPw != cfg.Password {
			rctx, rcancel := context.WithTimeout(ctx, 5*time.Second)
			rStart := time.Now()
			rErr := rotateRolePassword(rctx, prevPw, cfg.Password)
			rcancel()
			ev := hookEvent{
				Moment:     "rotate-password",
				At:         time.Now().UTC().Format(time.RFC3339Nano),
				DurationMs: float64(time.Since(rStart).Microseconds()) / 1000.0,
			}
			if rErr != nil {
				ev.Error = rErr.Error()
				ev.Detail = "ALTER ROLE postgres password rotation failed (keeping previous password)"
				cfg.Password = prevPw
			} else {
				ev.Detail = "rotated per-branch postgres role password from Virtax Secret Store"
			}
			s.st.record(ev)
		}
	}
	cfg.PreviousPassword = ""
	cfg.RotatePassword = false

	s.st.mu.Lock()
	if verifiedID != "" {
		s.st.machineID = verifiedID
	} else if s.st.machineID == "" && req.GetMachine() != "" {
		s.st.machineID = req.GetMachine()
	}
	s.st.config = cfg
	curID := s.st.machineID
	s.st.mu.Unlock()
	log.Printf("vxpg-guest configured machine=%s why=%d branch=%s", curID, req.GetWhy(), cfg.BranchName)
	return &initpb.ConfigureResponse{Ok: true}, nil
}

func (s *initGuestServer) Hook(ctx context.Context, req *initpb.HookRequest) (*initpb.HookResponse, error) {
	start := time.Now()
	moment := req.GetMoment()
	machineID, cfg, _, _ := s.st.snapshotConfig()

	// Always stay well under Virtax init's 5s per-hook deadline.
	hctx, cancel := context.WithTimeout(ctx, 3500*time.Millisecond)
	defer cancel()

	var ev hookEvent
	ev.At = time.Now().UTC().Format(time.RFC3339Nano)

	switch moment {
	case 0: // HOOK_BEFORE_CAPTURE
		ev.Moment = "before-capture"
		prepLSN, prepAt := s.st.takePrepared()
		lsn, skipped, err := runCheckpointIfDirty(hctx, cfg.Password, prepLSN, prepAt, 15*time.Second)
		ev.LSN = lsn
		if err != nil {
			ev.Error = err.Error()
			ev.Detail = "checkpoint failed (pg may not be ready yet)"
		} else if skipped {
			syncFilesystem()
			ev.Detail = "skipped redundant CHECKPOINT (0 WAL bytes since PrepareCapture)"
		} else {
			syncFilesystem()
			ev.Detail = "CHECKPOINT flushed delta WAL"
		}
	case 1: // HOOK_AFTER_START_FROM_POINT
		ev.Moment = "after-start-from-point"
		s.st.clearPrepared()
		// Immediately advance the mmap'd fork-epoch page so any backend forked for
		// SCRAM/TLS authentication reseeds OpenSSL + pg_global_prng_state before ServerHello/nonce.
		_ = bumpMmapForkEpoch()
		// Refresh our true post-fork machine identity via vxpg-host WhoIs before stamping lineage.
		newID, newName, whoIsErr := queryHostIdentity(hctx, cfg.HostServiceURL)
		whoIsVerified := whoIsErr == nil && newID != ""
		if whoIsVerified {
			machineID = newID
			s.st.mu.Lock()
			s.st.machineID = newID
			if newName != "" && (s.st.config.BranchName == "" || s.st.config.BranchName == "__template__") {
				if len(newName) > 5 && newName[:5] == "vxpg-" {
					s.st.config.BranchName = newName[5:]
				} else {
					s.st.config.BranchName = newName
				}
			}
			s.st.mu.Unlock()
		}
		audit, err := handleForkHookPG(hctx, cfg.Password, machineID, whoIsVerified)
		ev.LSN = audit.LSN
		ev.ForkAudit = &audit
		s.st.mu.Lock()
		a := audit
		s.st.lastForkAudit = &a
		s.st.mu.Unlock()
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
		s.st.clearPrepared()
		if machineID == "" {
			if newID, _, err := queryHostIdentity(hctx, cfg.HostServiceURL); err == nil && newID != "" {
				machineID = newID
				s.st.mu.Lock()
				s.st.machineID = newID
				s.st.mu.Unlock()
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
	s.st.record(ev)
	log.Printf("vxpg-guest hook=%s lsn=%s duration=%.2fms err=%s", ev.Moment, ev.LSN, ev.DurationMs, ev.Error)
	return &initpb.HookResponse{Ok: true}, nil
}

type vxpgGuestServer struct {
	vxpgpb.UnimplementedGuestServer
	st *state
}

func (s *vxpgGuestServer) Status(ctx context.Context, _ *vxpgpb.JsonPayload) (*vxpgpb.JsonPayload, error) {
	machineID, cfg, hooks, lastAudit := s.st.snapshotConfig()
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
	return &vxpgpb.JsonPayload{Json: string(payload)}, nil
}

func (s *vxpgGuestServer) Query(ctx context.Context, req *vxpgpb.JsonPayload) (*vxpgpb.JsonPayload, error) {
	_, cfg, _, _ := s.st.snapshotConfig()
	var body struct {
		SQL      string `json:"sql"`
		Database string `json:"database"`
	}
	if err := json.Unmarshal([]byte(req.GetJson()), &body); err != nil {
		out, _ := json.Marshal(queryResult{Error: "invalid request json: " + err.Error()})
		return &vxpgpb.JsonPayload{Json: string(out)}, nil
	}
	qctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()

	res := runSQLQuery(qctx, cfg.Password, body.Database, body.SQL)
	out, _ := json.Marshal(res)
	return &vxpgpb.JsonPayload{Json: string(out)}, nil
}

func (s *vxpgGuestServer) Metrics(ctx context.Context, req *vxpgpb.JsonPayload) (*vxpgpb.JsonPayload, error) {
	machineID, cfg, _, _ := s.st.snapshotConfig()
	var opts struct {
		IncludeGpa bool   `json:"includeGpa"`
		Database   string `json:"database"`
	}
	if req != nil && strings.TrimSpace(req.GetJson()) != "" {
		_ = json.Unmarshal([]byte(req.GetJson()), &opts)
	}
	timeout := 5 * time.Second
	if opts.IncludeGpa {
		timeout = 45 * time.Second
	}
	qctx, cancel := context.WithTimeout(ctx, timeout)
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
	if opts.IncludeGpa {
		gpa := readSharedBufferGPAs(qctx, cfg.Password, opts.Database)
		gpaJSON, jErr := json.Marshal(gpa)
		if jErr == nil && len(gpaJSON) > 256*1024 {
			var gzBuf bytes.Buffer
			if zw, zErr := gzip.NewWriterLevel(&gzBuf, gzip.DefaultCompression); zErr == nil {
				_, wErr := zw.Write(gpaJSON)
				cErr := zw.Close()
				if wErr == nil && cErr == nil {
					m["sharedBufferGpaGz"] = base64.StdEncoding.EncodeToString(gzBuf.Bytes())
				} else {
					m["sharedBufferGpa"] = gpa
				}
			} else {
				m["sharedBufferGpa"] = gpa
			}
		} else {
			m["sharedBufferGpa"] = gpa
		}
	}
	out, _ := json.Marshal(m)
	return &vxpgpb.JsonPayload{Json: string(out)}, nil
}

type prepareCaptureReq struct {
	Freeze     bool     `json:"freeze"`
	ScrubMode  string   `json:"scrubMode,omitempty"` // "", "auto", "extension", "vacuum", "none"
	Tables     []string `json:"tables"`
	TimeoutSec int      `json:"timeoutSec"`
}

func parsePrepareCaptureReq(raw string) prepareCaptureReq {
	var out prepareCaptureReq
	if strings.TrimSpace(raw) != "" {
		_ = json.Unmarshal([]byte(raw), &out)
	}
	return out
}

// PrepareCapture implements phase 1 of two-phase checkpointing: it optionally settles tuple
// visibility hint bits via the native vxpg_cow.so C extension (in-memory shared_buffers scrub,
// zero disk reads) or falls back to VACUUM (FREEZE, ANALYZE), then flushes bulk dirty
// shared_buffers outside Virtax's 5s before-capture hook cap.
func (s *vxpgGuestServer) PrepareCapture(ctx context.Context, req *vxpgpb.JsonPayload) (*vxpgpb.JsonPayload, error) {
	start := time.Now()
	machineID, cfg, _, _ := s.st.snapshotConfig()
	opts := parsePrepareCaptureReq(req.GetJson())
	mode := strings.ToLower(strings.TrimSpace(opts.ScrubMode))
	if mode == "none" {
		opts.Freeze = false
	} else if mode == "" && opts.Freeze {
		mode = "auto"
	}

	timeout := 30 * time.Second
	if mode != "none" && (opts.Freeze || mode == "vacuum" || mode == "auto" || mode == "extension") {
		timeout = 120 * time.Second
	}
	if opts.TimeoutSec > 0 {
		if opts.TimeoutSec > 180 {
			opts.TimeoutSec = 180
		}
		timeout = time.Duration(opts.TimeoutSec) * time.Second
	}
	pctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	var frozenTables []string
	var cowScrub *cowScrubResult
	var usedMode string
	var freezeMs float64
	var freezeErr error

	switch mode {
	case "none":
		usedMode = "none"
	case "extension":
		fStart := time.Now()
		cowScrub, freezeErr = runCowExtensionScrub(pctx, cfg.Password)
		freezeMs = float64(time.Since(fStart).Microseconds()) / 1000.0
		if freezeErr == nil && cowScrub == nil {
			freezeErr = fmt.Errorf("vxpg_cow extension not installed in database")
		} else if cowScrub != nil {
			usedMode = "extension"
		}
	case "auto":
		fStart := time.Now()
		cowScrub, freezeErr = runCowExtensionScrub(pctx, cfg.Password)
		if freezeErr == nil && cowScrub != nil {
			freezeMs = float64(time.Since(fStart).Microseconds()) / 1000.0
			usedMode = "extension"
		} else {
			// Fallback to VACUUM (FREEZE, ANALYZE) when running stock postgres:17-alpine.
			cowScrub = nil
			fStart = time.Now()
			frozenTables, freezeErr = runVacuumFreeze(pctx, cfg.Password, opts.Tables)
			freezeMs = float64(time.Since(fStart).Microseconds()) / 1000.0
			usedMode = "vacuum"
		}
	case "vacuum":
		fStart := time.Now()
		frozenTables, freezeErr = runVacuumFreeze(pctx, cfg.Password, opts.Tables)
		freezeMs = float64(time.Since(fStart).Microseconds()) / 1000.0
		usedMode = "vacuum"
	}

	cStart := time.Now()
	lsn, err := runCheckpoint(pctx, cfg.Password)
	if err == nil {
		syncFilesystem()
	}
	ckptMs := float64(time.Since(cStart).Microseconds()) / 1000.0
	durMs := float64(time.Since(start).Microseconds()) / 1000.0

	if err == nil && freezeErr != nil {
		err = freezeErr
	}
	ev := hookEvent{
		Moment:     "prepare-capture",
		At:         time.Now().UTC().Format(time.RFC3339Nano),
		DurationMs: durMs,
		LSN:        lsn,
	}
	resp := map[string]any{
		"ok":                   err == nil,
		"machineId":            machineID,
		"lsn":                  lsn,
		"durationMs":           durMs,
		"freeze":               usedMode != "" && usedMode != "none",
		"scrubMode":            usedMode,
		"frozenTables":         frozenTables,
		"freezeDurationMs":     freezeMs,
		"checkpointDurationMs": ckptMs,
	}
	if cowScrub != nil {
		resp["cowScrub"] = cowScrub
	}
	if err != nil {
		ev.Error = err.Error()
		ev.Detail = "pre-capture CHECKPOINT/SCRUB failed"
		resp["error"] = err.Error()
	} else {
		s.st.setPrepared(lsn, time.Now())
		switch usedMode {
		case "extension":
			ev.Detail = fmt.Sprintf("vxpg_cow.so scrubbed %d db(s), %d heap buffers (%d dirtied, %d evicted-skipped, %d disk-reads, %d tuples hinted, %.1fms) + CHECKPOINT (%.1fms)",
				len(cowScrub.DatabasesScrubbed), cowScrub.HeapBuffersScanned, cowScrub.BuffersDirtied, cowScrub.BuffersSkippedEvicted, cowScrub.SharedBlksRead, cowScrub.TuplesHinted, freezeMs, ckptMs)
		case "vacuum":
			ev.Detail = fmt.Sprintf("CoW-freeze VACUUM FREEZE (%d tables, %.1fms) + CHECKPOINT (%.1fms)", len(frozenTables), freezeMs, ckptMs)
		default:
			ev.Detail = "phase-1 pre-capture CHECKPOINT flushed bulk dirty buffers"
		}
	}
	s.st.record(ev)
	log.Printf("vxpg-guest prepare-capture mode=%s lsn=%s duration=%.2fms err=%s", usedMode, lsn, durMs, ev.Error)
	out, _ := json.Marshal(resp)
	return &vxpgpb.JsonPayload{Json: string(out)}, nil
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

	st := &state{}
	srv := grpc.NewServer(grpc.MaxSendMsgSize(32<<20), grpc.MaxRecvMsgSize(32<<20))
	initpb.RegisterGuestServer(srv, &initGuestServer{st: st})
	vxpgpb.RegisterGuestServer(srv, &vxpgGuestServer{st: st})

	log.Printf("vxpg-guest listening on %s (protoc gRPC stubs)", sockPath)
	if err := srv.Serve(lis); err != nil {
		log.Fatalf("serve: %v", err)
	}
}
