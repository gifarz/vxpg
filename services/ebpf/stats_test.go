package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/cilium/ebpf"
)

func TestAggregatePerCPUAndBuildSnapshot(t *testing.T) {
	perCPU := []TapStats{
		{PgRxBytes: 1200, PgTxBytes: 800, PgPackets: 10, PgTcpRstCount: 0, AllTcpPackets: 14, LastPgNs: 5_000_000_000},
		{PgRxBytes: 3400, PgTxBytes: 2200, PgPackets: 25, PgTcpRstCount: 0, AllTcpPackets: 30, LastPgNs: 9_500_000_000},
	}
	agg := AggregatePerCPU(perCPU)
	if agg.PgRxBytes != 4600 || agg.PgTxBytes != 3000 || agg.PgPackets != 35 || agg.PgTcpRstCount != 0 {
		t.Fatalf("unexpected aggregate: %+v", agg)
	}
	if agg.LastPgNs != 9_500_000_000 {
		t.Fatalf("expected max LastPgNs=9500000000, got %d", agg.LastPgNs)
	}

	snap := BuildSnapshot("/sys/fs/bpf/vxpg_tap_stats", 12_000_000_000, []IfaceTapSnapshot{
		{
			IfIndex:       7,
			IfName:        "virtax-tap0",
			PgRxBytes:     agg.PgRxBytes,
			PgTxBytes:     agg.PgTxBytes,
			PgPackets:     agg.PgPackets,
			PgTcpRstCount: agg.PgTcpRstCount,
			AllTcpPackets: agg.AllTcpPackets,
			LastPgNs:      agg.LastPgNs,
		},
	})
	if !snap.Attached || snap.ProbeKind != "tcx-ebpf" || snap.AttachedIfaces != 1 || snap.TotalPgTcpRst != 0 {
		t.Fatalf("unexpected snapshot: %+v", snap)
	}
	if snap.Interfaces[0].IdleSeconds == nil || *snap.Interfaces[0].IdleSeconds != 2.5 {
		t.Fatalf("expected IdleSeconds=2.5, got %v", snap.Interfaces[0].IdleSeconds)
	}

	// Verify retired TAP counters accumulate with active interfaces
	retired := TapStats{PgRxBytes: 1000, PgTxBytes: 500, PgPackets: 8, PgTcpRstCount: 0, AllTcpPackets: 20}
	cum := BuildSnapshotWithRetired("/sys/fs/bpf/vxpg_tap_stats", 12_000_000_000, snap.Interfaces, retired, 12)
	if cum.TotalIfacesSeen != 12 || cum.TotalPgPackets != 43 || cum.TotalPgRxBytes != 5600 || cum.TotalPgTcpRst != 0 {
		t.Fatalf("unexpected retired-merged snapshot: %+v", cum)
	}
}

func TestDiscoverCandidateTapInterfaces(t *testing.T) {
	root := t.TempDir()
	for _, d := range []string{"lo", "ens3", "docker0", "br-123", "vx-abc1", "tap99", "customtap0"} {
		_ = os.MkdirAll(filepath.Join(root, d), 0o755)
	}
	// Mark customtap0 with tun_flags to prove sysfs TAP discovery works regardless of name prefix.
	_ = os.WriteFile(filepath.Join(root, "customtap0", "tun_flags"), []byte("0x1002\n"), 0o644)

	got := DiscoverCandidateTapInterfaces(root, []string{"virtax", "vx", "tap"}, nil)
	want := []string{"customtap0", "tap99", "vx-abc1"}
	if len(got) != len(want) {
		t.Fatalf("DiscoverCandidateTapInterfaces = %v, want %v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("DiscoverCandidateTapInterfaces[%d] = %q, want %q", i, got[i], want[i])
		}
	}
}

func TestWriteSnapshotAtomicRoundTrip(t *testing.T) {
	path := filepath.Join(t.TempDir(), "nested", "stats.json")
	in := BuildSnapshot("/sys/fs/bpf/vxpg_tap_stats", 1000, []IfaceTapSnapshot{
		{IfIndex: 4, IfName: "tap0", PgPackets: 42, PgRxBytes: 4096},
	})
	if err := WriteSnapshotAtomic(path, in); err != nil {
		t.Fatalf("WriteSnapshotAtomic: %v", err)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read back: %v", err)
	}
	var out TapProbeSnapshot
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if !out.Attached || out.TotalPgPackets != 42 || out.TotalPgRxBytes != 4096 {
		t.Fatalf("round-trip mismatch: %+v", out)
	}
}

func TestCompiledBpfObjectSpecWhenPresent(t *testing.T) {
	if _, err := os.Stat("vxpg_tap.bpf.o"); os.IsNotExist(err) {
		t.Skip("vxpg_tap.bpf.o not compiled in this environment (compiled & verified in Linux CI)")
	}
	spec, err := ebpf.LoadCollectionSpec("vxpg_tap.bpf.o")
	if err != nil {
		t.Fatalf("LoadCollectionSpec(vxpg_tap.bpf.o): %v", err)
	}
	if spec.Programs["vxpg_tcx_ingress"] == nil || spec.Programs["vxpg_tcx_egress"] == nil {
		t.Fatalf("expected vxpg_tcx_ingress and vxpg_tcx_egress programs, got %v", spec.Programs)
	}
	m := spec.Maps["tap_stats"]
	if m == nil || m.Type != ebpf.PerCPUHash || m.KeySize != 4 || m.ValueSize != 72 {
		t.Fatalf("unexpected tap_stats map spec: %+v", m)
	}
}
