package main

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials/insecure"
)

type rawBytesCodec struct{}

func (rawBytesCodec) Name() string { return "proto" }

func (rawBytesCodec) Marshal(v any) ([]byte, error) {
	b, ok := v.([]byte)
	if !ok {
		return nil, errors.New("rawBytesCodec: expected []byte")
	}
	return b, nil
}

func (rawBytesCodec) Unmarshal(data []byte, v any) error {
	out, ok := v.(*[]byte)
	if !ok {
		return errors.New("rawBytesCodec: expected *[]byte")
	}
	cp := make([]byte, len(data))
	copy(cp, data)
	*out = cp
	return nil
}

func appendVarint(dst []byte, v uint64) []byte {
	var buf [binary.MaxVarintLen64]byte
	n := binary.PutUvarint(buf[:], v)
	return append(dst, buf[:n]...)
}

func appendBytesField(dst []byte, fieldNum uint64, val []byte) []byte {
	if len(val) == 0 {
		return dst
	}
	dst = appendVarint(dst, (fieldNum<<3)|2)
	dst = appendVarint(dst, uint64(len(val)))
	return append(dst, val...)
}

func appendStringField(dst []byte, fieldNum uint64, val string) []byte {
	return appendBytesField(dst, fieldNum, []byte(val))
}

func parsePayloadString(data []byte) string {
	i := 0
	for i < len(data) {
		tag, n := binary.Uvarint(data[i:])
		if n <= 0 {
			break
		}
		i += n
		fieldNum := tag >> 3
		wireType := tag & 0x07
		if wireType == 2 {
			l, m := binary.Uvarint(data[i:])
			if m <= 0 || i+m+int(l) > len(data) {
				break
			}
			i += m
			val := data[i : i+int(l)]
			i += int(l)
			if fieldNum == 1 && utf8.Valid(val) {
				return string(val)
			}
		} else if wireType == 0 {
			_, m := binary.Uvarint(data[i:])
			if m <= 0 {
				break
			}
			i += m
		} else {
			break
		}
	}
	return ""
}

type placedIdentity struct {
	ID     string `json:"machineId"`
	Name   string `json:"machineName"`
	Worker string `json:"worker,omitempty"`
	Phase  uint64 `json:"phase"`
}

func parsePlaced(data []byte) placedIdentity {
	var p placedIdentity
	i := 0
	for i < len(data) {
		tag, n := binary.Uvarint(data[i:])
		if n <= 0 {
			break
		}
		i += n
		fieldNum := tag >> 3
		wireType := tag & 0x07
		switch wireType {
		case 0: // varint
			v, m := binary.Uvarint(data[i:])
			if m <= 0 {
				return p
			}
			i += m
			if fieldNum == 8 {
				p.Phase = v
			}
		case 1: // 64-bit
			if i+8 > len(data) {
				return p
			}
			i += 8
		case 2: // length-delimited
			l, m := binary.Uvarint(data[i:])
			if m <= 0 || i+m+int(l) > len(data) {
				return p
			}
			i += m
			val := data[i : i+int(l)]
			i += int(l)
			switch fieldNum {
			case 1:
				p.ID = string(val)
			case 7:
				p.Worker = string(val)
			case 10:
				p.Name = string(val)
			}
		case 5: // 32-bit
			if i+4 > len(data) {
				return p
			}
			i += 4
		default:
			return p
		}
	}
	return p
}

func decodeHostedChunk(data []byte) []byte {
	i := 0
	for i < len(data) {
		tag, n := binary.Uvarint(data[i:])
		if n <= 0 {
			break
		}
		i += n
		fieldNum := tag >> 3
		wireType := tag & 0x07
		if wireType == 2 {
			l, m := binary.Uvarint(data[i:])
			if m <= 0 || i+m+int(l) > len(data) {
				break
			}
			i += m
			val := data[i : i+int(l)]
			i += int(l)
			if fieldNum == 1 {
				cp := make([]byte, len(val))
				copy(cp, val)
				return cp
			}
		} else {
			break
		}
	}
	return nil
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

type hostState struct {
	mu      sync.Mutex
	seq     uint64
	events  []verifiedEvent
	counts  map[string]uint64
	seen    map[string]string
	worker  *grpc.ClientConn
	cfgJSON json.RawMessage
}

func (s *hostState) whoIs(ctx context.Context, ip string) (placedIdentity, error) {
	req := appendStringField(nil, 1, ip)
	var resp []byte
	err := s.worker.Invoke(ctx, "/virtax.cluster.Hosted/WhoIs", req, &resp)
	if err != nil {
		return placedIdentity{}, err
	}
	return parsePlaced(resp), nil
}

func (s *hostState) callGuest(ctx context.Context, machineID, service, method string, payload []byte) ([]byte, error) {
	desc := &grpc.StreamDesc{
		StreamName:    "Call",
		ClientStreams: true,
		ServerStreams: true,
	}
	stream, err := s.worker.NewStream(ctx, desc, "/virtax.cluster.Hosted/Call")
	if err != nil {
		return nil, err
	}

	var startMsg []byte
	startMsg = appendStringField(startMsg, 1, machineID)
	startMsg = appendStringField(startMsg, 2, service)
	startMsg = appendStringField(startMsg, 3, method)
	reqStart := appendBytesField(nil, 1, startMsg)
	if err := stream.SendMsg(reqStart); err != nil {
		return nil, err
	}

	if len(payload) > 0 {
		chunkMsg := appendBytesField(nil, 1, payload)
		reqChunk := appendBytesField(nil, 2, chunkMsg)
		if err := stream.SendMsg(reqChunk); err != nil {
			return nil, err
		}
	} else {
		// Always send an empty HostedChunk (field 2, length 0) so unary guest RPCs receive their request frame.
		if err := stream.SendMsg([]byte{0x12, 0x00}); err != nil {
			return nil, err
		}
	}
	if err := stream.CloseSend(); err != nil {
		return nil, err
	}

	var out []byte
	for {
		var frame []byte
		err := stream.RecvMsg(&frame)
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, err
		}
		out = append(out, decodeHostedChunk(frame)...)
	}
	return out, nil
}

func callerIP(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		host = r.RemoteAddr
	}
	return strings.TrimPrefix(host, "::ffff:")
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

func main() {
	listenAddr := flag.String("listen", "169.254.169.254", "IPv4 address to bind port 80")
	configPath := flag.String("config", "", "path to JSON config file")
	workerSock := flag.String("worker", "", "path to virtax-worker Hosted gRPC Unix socket")
	flag.Parse()

	cfgRaw := json.RawMessage(`null`)
	if *configPath != "" {
		if b, err := os.ReadFile(*configPath); err == nil && len(b) > 0 {
			cfgRaw = json.RawMessage(b)
		}
	}

	conn, err := grpc.NewClient(
		"unix://"+*workerSock,
		grpc.WithTransportCredentials(insecure.NewCredentials()),
		grpc.WithDefaultCallOptions(grpc.ForceCodec(rawBytesCodec{})),
	)
	if err != nil {
		log.Fatalf("dial worker socket %s: %v", *workerSock, err)
	}
	defer conn.Close()

	st := &hostState{
		counts:  make(map[string]uint64),
		seen:    make(map[string]string),
		worker:  conn,
		cfgJSON: cfgRaw,
	}

	mux := http.NewServeMux()

	mux.HandleFunc("GET /health", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "service": "vxpg-host"})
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
		st.mu.Lock()
		st.seen[who.ID] = who.Name
		st.mu.Unlock()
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

		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "seq": ev.Seq, "verifiedMachineId": who.ID})
	})

	mux.HandleFunc("GET /events", func(w http.ResponseWriter, _ *http.Request) {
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
	})

	mux.HandleFunc("GET /probe", func(w http.ResponseWriter, r *http.Request) {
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
		payload := parsePayloadString(raw)
		if payload == "" {
			writeJSON(w, http.StatusOK, map[string]any{"machineId": machineID, "rawBytes": len(raw)})
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(payload))
	})

	mux.HandleFunc("GET /metrics", func(w http.ResponseWriter, _ *http.Request) {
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
		w.Header().Set("Content-Type", "text/plain; version=0.0.4")
		_, _ = w.Write([]byte(b.String()))
	})

	addr := net.JoinHostPort(*listenAddr, "80")
	log.Printf("vxpg-host listening on %s (worker=%s)", addr, *workerSock)
	if err := http.ListenAndServe(addr, mux); err != nil {
		log.Fatalf("listen: %v", err)
	}
}
