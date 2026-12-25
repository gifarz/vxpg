package main

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
)

func TestRawBytesCodec(t *testing.T) {
	c := rawBytesCodec{}
	in := []byte{0x08, 0x01, 0x12, 0x03, 'a', 'b', 'c'}
	wire, err := c.Marshal(in)
	if err != nil {
		t.Fatalf("marshal failed: %v", err)
	}
	var out []byte
	if err := c.Unmarshal(wire, &out); err != nil {
		t.Fatalf("unmarshal failed: %v", err)
	}
	if string(out) != string(in) {
		t.Fatalf("round-trip mismatch: got %x want %x", out, in)
	}
}

func TestParseConfigureRequestWithUnknownFields(t *testing.T) {
	var raw []byte
	// Field 1: config JSON
	raw = appendStringField(raw, 1, `{"password":"secret","branchName":"dev"}`)
	// Unknown field 99, wireType 5 (fixed32) -> must be skipped cleanly
	raw = appendVarint(raw, (99<<3)|5)
	raw = append(raw, 0xde, 0xad, 0xbe, 0xef)
	// Field 2: machine ID
	raw = appendStringField(raw, 2, "mch_abc123")
	// Unknown field 100, wireType 1 (fixed64) -> must be skipped cleanly
	raw = appendVarint(raw, (100<<3)|1)
	var b8 [8]byte
	binary.LittleEndian.PutUint64(b8[:], 123456789)
	raw = append(raw, b8[:]...)
	// Field 3: why = WHY_CONFIG_CHANGED (1)
	raw = appendVarint(raw, (3<<3)|0)
	raw = appendVarint(raw, 1)

	got := parseConfigureRequest(raw)
	if got.Config != `{"password":"secret","branchName":"dev"}` {
		t.Fatalf("unexpected config: %s", got.Config)
	}
	if got.Machine != "mch_abc123" {
		t.Fatalf("unexpected machine: %s", got.Machine)
	}
	if got.Why != 1 {
		t.Fatalf("unexpected why: %d", got.Why)
	}
}

func TestParseHookRequestMoments(t *testing.T) {
	for _, moment := range []uint64{0, 1, 2} {
		var raw []byte
		raw = appendVarint(raw, (1<<3)|0)
		raw = appendVarint(raw, moment)
		if got := parseHookRequest(raw); got != moment {
			t.Fatalf("parseHookRequest(%d) = %d", moment, got)
		}
	}
}

func TestPayloadStringMultiByteVarint(t *testing.T) {
	// Exceed 128 bytes to exercise multi-byte protobuf length varint + UTF-8.
	want := strings.Repeat("SELECT 'virtax-⚡' AS tag; ", 16)
	encoded := encodePayloadString(want)
	got := parsePayloadString(encoded)
	if got != want {
		t.Fatalf("payload mismatch: len(got)=%d len(want)=%d", len(got), len(want))
	}
}

func TestBuildPGConfigSpecialPassword(t *testing.T) {
	wantPw := "p@ss:w/ord?%#1"
	wantDB := "analytics"
	cfg, err := buildPGConfig(wantPw, wantDB)
	if err != nil {
		t.Fatalf("buildPGConfig failed: %v", err)
	}
	if cfg.User != "postgres" {
		t.Fatalf("unexpected user: %q", cfg.User)
	}
	if cfg.Password != wantPw {
		t.Fatalf("unexpected password: got %q want %q", cfg.Password, wantPw)
	}
	if cfg.Database != wantDB {
		t.Fatalf("unexpected database: got %q want %q", cfg.Database, wantDB)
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
	if id != "mch_new" || name != "vxpg-dev" {
		t.Fatalf("unexpected identity: id=%q name=%q", id, name)
	}
	if got := attempts.Load(); got != 3 {
		t.Fatalf("expected 3 attempts, got %d", got)
	}
}

func TestQueryHostIdentityReturnsErrorWhenUnavailable(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	defer srv.Close()

	id, _, err := queryHostIdentity(context.Background(), srv.URL)
	if err == nil {
		t.Fatalf("expected error when host identity service is unavailable")
	}
	if id != "" {
		t.Fatalf("expected empty machineId on failure, got %q", id)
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
