package main

import (
	"encoding/binary"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"unsafe"

	"github.com/cilium/ebpf"
)

func TestAggregatePerCPUAndBuildSnapshot(t *testing.T) {
	ipRaw := binary.NativeEndian.Uint32([]byte{10, 64, 0, 17})
	if got := FormatIPv4FromBPF(ipRaw); got != "10.64.0.17" {
		t.Fatalf("FormatIPv4FromBPF = %q, want 10.64.0.17", got)
	}
	if parsed := ParseIPv4ToBPF("10.64.0.17"); parsed != ipRaw {
		t.Fatalf("ParseIPv4ToBPF = %#x, want %#x", parsed, ipRaw)
	}
	v6Words, okV6 := ParseIPv6ToBPF("fd00:db8::42")
	if !okV6 || FormatIPv6FromBPF(v6Words) != "fd00:db8::42" {
		t.Fatalf("IPv6 roundtrip failed: ok=%v got=%q", okV6, FormatIPv6FromBPF(v6Words))
	}
	if Ntohs16(Htons16(5432)) != 5432 {
		t.Fatalf("Htons16/Ntohs16 roundtrip failed for 5432")
	}
	macBytes, okMac := ParseMACToBPF("02:aa:bb:cc:dd:ee")
	if !okMac || FormatMACFromBPF(macBytes) != "02:aa:bb:cc:dd:ee" {
		t.Fatalf("MAC roundtrip failed: ok=%v got=%q", okMac, FormatMACFromBPF(macBytes))
	}
	perCPU := []TapStats{
		{
			PgRxBytes: 1200, PgTxBytes: 800, PgPackets: 10, PgTcpRstCount: 0,
			AllTcpPackets: 14, Ipv6TcpPackets: 2, PolicyDroppedPackets: 1, PolicyDroppedBytes: 74,
			PolicyDroppedNonTcp: 1, LastPgNs: 5_000_000_000,
		},
		{
			PgRxBytes: 3400, PgTxBytes: 2200, PgPackets: 25, PgTcpRstCount: 0,
			AllTcpPackets: 30, Ipv6TcpPackets: 5, PolicyDroppedPackets: 4, PolicyDroppedBytes: 296,
			PolicyDroppedFrag: 1, PolicyDroppedSpoof: 1, PolicyDroppedConntrack: 2,
			LastPgNs: 9_500_000_000, LastGuestIPv4: ipRaw,
		},
	}
	agg := AggregatePerCPU(perCPU)
	if agg.PgRxBytes != 4600 || agg.PgTxBytes != 3000 || agg.PgPackets != 35 || agg.PgTcpRstCount != 0 {
		t.Fatalf("unexpected aggregate: %+v", agg)
	}
	if agg.Ipv6TcpPackets != 7 || agg.PolicyDroppedPackets != 5 || agg.PolicyDroppedBytes != 370 {
		t.Fatalf("unexpected ipv6/policy aggregate: %+v", agg)
	}
	if agg.PolicyDroppedNonTcp != 1 || agg.PolicyDroppedFrag != 1 || agg.PolicyDroppedSpoof != 1 || agg.PolicyDroppedConntrack != 2 {
		t.Fatalf("unexpected granular firewall drop counters: %+v", agg)
	}
	if agg.LastPgNs != 9_500_000_000 || agg.LastGuestIPv4 != ipRaw {
		t.Fatalf("expected max LastPgNs=9500000000 and LastGuestIPv4=%#x, got %d / %#x", ipRaw, agg.LastPgNs, agg.LastGuestIPv4)
	}

	snap := BuildSnapshot("/sys/fs/bpf/vxpg_tap_stats", 12_000_000_000, []IfaceTapSnapshot{
		{
			IfIndex:                7,
			IfName:                 "virtax-tap0",
			VmmPID:                 4123,
			GuestIP:                "10.64.0.17",
			ExpectedGuestIP:        "10.64.0.17",
			MachineID:              "mch_abc999",
			PolicyMode:             "pg-only",
			PgRxBytes:              agg.PgRxBytes,
			PgTxBytes:              agg.PgTxBytes,
			PgPackets:              agg.PgPackets,
			PgTcpRstCount:          agg.PgTcpRstCount,
			AllTcpPackets:          agg.AllTcpPackets,
			Ipv6TcpPackets:         agg.Ipv6TcpPackets,
			PolicyDroppedPackets:   agg.PolicyDroppedPackets,
			PolicyDroppedBytes:     agg.PolicyDroppedBytes,
			PolicyDroppedNonTcp:    agg.PolicyDroppedNonTcp,
			PolicyDroppedFrag:      agg.PolicyDroppedFrag,
			PolicyDroppedSpoof:     agg.PolicyDroppedSpoof,
			PolicyDroppedConntrack: agg.PolicyDroppedConntrack,
			LastPgNs:               agg.LastPgNs,
		},
	})
	if !snap.Attached || !snap.StatefulFirewall || snap.ProbeKind != "tcx-ebpf" || snap.AttachedIfaces != 1 || snap.ActivePolicyIfaces != 1 || snap.TotalPgTcpRst != 0 {
		t.Fatalf("unexpected snapshot: %+v", snap)
	}
	if snap.TotalIpv6TcpPackets != 7 || snap.TotalPolicyDroppedPackets != 5 || snap.TotalPolicyDroppedBytes != 370 ||
		snap.TotalPolicyDroppedNonTcp != 1 || snap.TotalPolicyDroppedFrag != 1 || snap.TotalPolicyDroppedSpoof != 1 || snap.TotalPolicyDroppedConntrack != 2 {
		t.Fatalf("unexpected policy/ipv6 snapshot totals: %+v", snap)
	}
	if snap.Interfaces[0].IdleSeconds == nil || *snap.Interfaces[0].IdleSeconds != 2.5 {
		t.Fatalf("expected IdleSeconds=2.5, got %v", snap.Interfaces[0].IdleSeconds)
	}

	retired := TapStats{PgRxBytes: 1000, PgTxBytes: 500, PgPackets: 8, PgTcpRstCount: 0, AllTcpPackets: 20, PolicyDroppedPackets: 4, PolicyDroppedConntrack: 1}
	cum := BuildSnapshotWithRetired("/sys/fs/bpf/vxpg_tap_stats", 12_000_000_000, snap.Interfaces, retired, 12)
	if cum.TotalIfacesSeen != 12 || cum.TotalPgPackets != 43 || cum.TotalPgRxBytes != 5600 || cum.TotalPolicyDroppedPackets != 9 || cum.TotalPolicyDroppedConntrack != 3 {
		t.Fatalf("unexpected retired-merged snapshot: %+v", cum)
	}
}

func TestVirtaxControlABIStructSizesAndIoctlCodes(t *testing.T) {
	// Exact assertions matching boxd-sh/virtax worker/kernel/src/lib.rs ABI v2 tests.
	if sizeOfVirtaxHeldABI != 40 {
		t.Fatalf("virtaxHeldABI size = %d, want 40", sizeOfVirtaxHeldABI)
	}
	if sizeOfVirtaxListedABI != 224 {
		t.Fatalf("virtaxListedABI size = %d, want 224", sizeOfVirtaxListedABI)
	}
	if sizeOfVirtaxRegionsABI != 40 {
		t.Fatalf("virtaxRegionsABI size = %d, want 40", sizeOfVirtaxRegionsABI)
	}
	if sizeOfVirtaxPagesABI != 16 {
		t.Fatalf("virtaxPagesABI size = %d, want 16", sizeOfVirtaxPagesABI)
	}
	if sizeOfVirtaxHoldsABI != 96 {
		t.Fatalf("virtaxHoldsABI size = %d, want 96", sizeOfVirtaxHoldsABI)
	}
	if ioctlVirtaxHeld != 0xc028780c {
		t.Fatalf("ioctlVirtaxHeld = %#x, want 0xc028780c", ioctlVirtaxHeld)
	}
	if ioctlVirtaxRegions != 0xc0287810 {
		t.Fatalf("ioctlVirtaxRegions = %#x, want 0xc0287810", ioctlVirtaxRegions)
	}
	if ioctlVirtaxHolds != 0xc0607808 {
		t.Fatalf("ioctlVirtaxHolds = %#x, want 0xc0607808", ioctlVirtaxHolds)
	}
}

func TestDiscoverTapAttributionFromSyntheticProc(t *testing.T) {
	proc := t.TempDir()
	p := filepath.Join(proc, "5150")
	_ = os.MkdirAll(filepath.Join(p, "fdinfo"), 0o755)
	_ = os.WriteFile(filepath.Join(p, "comm"), []byte("virtax-vmm\n"), 0o644)
	_ = os.WriteFile(filepath.Join(p, "cmdline"), []byte("virtax-vmm\x00--machine\x00mch_attr42\x00"), 0o644)
	_ = os.WriteFile(filepath.Join(p, "fdinfo", "11"), []byte("pos:\t0\nflags:\t02000002\niff:\tvirtax-x7a\n"), 0o644)

	attr := DiscoverTapAttribution(proc)
	got, ok := attr["virtax-x7a"]
	if !ok || got.VmmPID != 5150 || got.MachineID != "mch_attr42" {
		t.Fatalf("unexpected tap attribution: %+v", attr)
	}
}

func TestDiscoverCandidateTapInterfaces(t *testing.T) {
	root := t.TempDir()
	for _, d := range []string{"lo", "ens3", "docker0", "br-123", "vx-abc1", "tap99", "customtap0"} {
		_ = os.MkdirAll(filepath.Join(root, d), 0o755)
	}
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

	if !IsVmTapInterface("virtax-x5eae555") || !IsVmTapInterface("tap0") {
		t.Fatalf("expected per-VM TAP names to be eligible for active TCX_DROP policy")
	}
	if IsVmTapInterface("virtax-net0") || IsVmTapInterface("virtax-net-tun") || IsVmTapInterface("vx-ing") {
		t.Fatalf("shared virtax infra interfaces must be excluded from all:true TCX_DROP policy")
	}
}

func TestWriteSnapshotAtomicRoundTrip(t *testing.T) {
	path := filepath.Join(t.TempDir(), "nested", "stats.json")
	in := BuildSnapshot("/sys/fs/bpf/vxpg_tap_stats", 1000, []IfaceTapSnapshot{
		{IfIndex: 4, IfName: "tap0", MachineID: "mch_1", PolicyMode: "pg-only", PgPackets: 42, PgRxBytes: 4096, PolicyDroppedPackets: 2},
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
	if !out.Attached || out.TotalPgPackets != 42 || out.TotalPolicyDroppedPackets != 2 {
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
	if spec.Programs["vxpg_tcx_ingress"] == nil || spec.Programs["vxpg_tcx_egress"] == nil || spec.Programs["vxpg_tcx_hibernate_gate"] == nil {
		t.Fatalf("expected vxpg_tcx_ingress, vxpg_tcx_egress, and vxpg_tcx_hibernate_gate programs, got %v", spec.Programs)
	}
	m := spec.Maps["tap_stats"]
	if m == nil || m.Type != ebpf.PerCPUHash || m.KeySize != 4 || m.ValueSize != 152 {
		t.Fatalf("unexpected tap_stats map spec: %+v", m)
	}
	pm := spec.Maps["tap_policy"]
	if pm == nil || pm.Type != ebpf.Hash || pm.KeySize != 4 || pm.ValueSize != 44 {
		t.Fatalf("unexpected tap_policy map spec: %+v", pm)
	}
	cm := spec.Maps["pg_conntrack"]
	if cm == nil || cm.Type != ebpf.LRUHash || cm.KeySize != 28 || cm.ValueSize != 16 {
		t.Fatalf("unexpected pg_conntrack map spec: %+v", cm)
	}
	hm := spec.Maps["hibernated_conns"]
	if hm == nil || hm.Type != ebpf.Hash || hm.KeySize != 16 || hm.ValueSize != 40 {
		t.Fatalf("unexpected hibernated_conns map spec: %+v", hm)
	}
	hm6 := spec.Maps["hibernated_conns6"]
	if hm6 == nil || hm6.Type != ebpf.Hash || hm6.KeySize != 40 || hm6.ValueSize != 40 {
		t.Fatalf("unexpected hibernated_conns6 map spec: %+v", hm6)
	}
	hs := spec.Maps["hibernated_servers"]
	if hs == nil || hs.Type != ebpf.Hash || hs.KeySize != 12 || hs.ValueSize != 8 {
		t.Fatalf("unexpected hibernated_servers map spec: %+v", hs)
	}
	tm := spec.Maps["tap_mac"]
	if tm == nil || tm.Type != ebpf.Hash || tm.KeySize != 4 || tm.ValueSize != 8 {
		t.Fatalf("unexpected tap_mac map spec: %+v", tm)
	}
	rm := spec.Maps["hib_wake_events"]
	if rm == nil || rm.Type != ebpf.RingBuf {
		t.Fatalf("unexpected hib_wake_events map spec: %+v", rm)
	}
}

func TestRewriteFrameForServerTap(t *testing.T) {
	orig := make([]byte, 66)
	// dst = router MAC, src = client MAC, ethertype = IPv4
	copy(orig[0:6], []byte{0x02, 0x00, 0x00, 0x00, 0x00, 0x01})
	copy(orig[6:12], []byte{0x02, 0xaa, 0xbb, 0xcc, 0xdd, 0x03})
	binary.BigEndian.PutUint16(orig[12:14], 0x0800)
	orig[14] = 0x45 // IPv4, IHL=5
	binary.BigEndian.PutUint16(orig[16:18], 52)
	orig[22] = 64 // TTL
	orig[23] = 6  // TCP
	copy(orig[26:30], []byte{10, 64, 0, 3})
	copy(orig[30:34], []byte{10, 64, 0, 2})

	srvMAC := [6]byte{0x02, 0xaa, 0xbb, 0xcc, 0xdd, 0x02}
	rewritten, ok := RewriteFrameForServerTap(orig, srvMAC)
	if !ok {
		t.Fatalf("expected RewriteFrameForServerTap to succeed")
	}
	if FormatMACFromBPF([6]byte(rewritten[0:6])) != "02:aa:bb:cc:dd:02" {
		t.Fatalf("dst MAC mismatch: %x", rewritten[0:6])
	}
	if FormatMACFromBPF([6]byte(rewritten[6:12])) != "02:00:00:00:00:01" {
		t.Fatalf("src MAC mismatch: %x", rewritten[6:12])
	}
	if rewritten[22] != 63 {
		t.Fatalf("expected TTL decremented to 63, got %d", rewritten[22])
	}
	// Verify valid RFC 793 IPv4 header checksum (ones-complement sum over 20-byte header == 0xffff).
	var sum uint32
	for i := 14; i < 34; i += 2 {
		sum += uint32(binary.BigEndian.Uint16(rewritten[i : i+2]))
	}
	for sum > 0xffff {
		sum = (sum & 0xffff) + (sum >> 16)
	}
	if uint16(sum) != 0xffff {
		t.Fatalf("invalid IPv4 header checksum after rewrite: sum=%#x", sum)
	}
	if FrameEtherType(rewritten) != 0x0800 {
		t.Fatalf("expected IPv4 EtherType 0x0800, got 0x%04x", FrameEtherType(rewritten))
	}

	// Verify dual-stack IPv6 (0x86DD) L2 rewrite + Hop Limit decrement.
	orig6 := make([]byte, 86)
	copy(orig6[0:6], []byte{0x02, 0x00, 0x00, 0x00, 0x00, 0x01})
	copy(orig6[6:12], []byte{0x02, 0xaa, 0xbb, 0xcc, 0xdd, 0x03})
	binary.BigEndian.PutUint16(orig6[12:14], 0x86DD)
	orig6[14] = 0x60 // IPv6 version 6
	orig6[20] = 6    // Next Header: TCP
	orig6[21] = 64   // Hop Limit
	rewritten6, ok6 := RewriteFrameForServerTap(orig6, srvMAC)
	if !ok6 {
		t.Fatalf("expected IPv6 RewriteFrameForServerTap to succeed")
	}
	if FrameEtherType(rewritten6) != 0x86DD {
		t.Fatalf("expected IPv6 EtherType 0x86DD, got 0x%04x", FrameEtherType(rewritten6))
	}
	if FormatMACFromBPF([6]byte(rewritten6[0:6])) != "02:aa:bb:cc:dd:02" || FormatMACFromBPF([6]byte(rewritten6[6:12])) != "02:00:00:00:00:01" {
		t.Fatalf("IPv6 MAC rewrite mismatch: dst=%x src=%x", rewritten6[0:6], rewritten6[6:12])
	}
	if rewritten6[21] != 63 {
		t.Fatalf("expected IPv6 HopLimit decremented to 63, got %d", rewritten6[21])
	}
	if unsafe.Sizeof(HibWakeEvent{}) != 1608 {
		t.Fatalf("HibWakeEvent size = %d, want 1608 (must match struct hib_wake_event_t)", unsafe.Sizeof(HibWakeEvent{}))
	}
	if unsafe.Sizeof(HibConnKey6{}) != 40 {
		t.Fatalf("HibConnKey6 size = %d, want 40 (must match struct hib_conn_key6_t)", unsafe.Sizeof(HibConnKey6{}))
	}
	if unsafe.Sizeof(TapPolicy{}) != 44 {
		t.Fatalf("TapPolicy size = %d, want 44 (must match struct tap_policy_t)", unsafe.Sizeof(TapPolicy{}))
	}
}

func TestIntersectPageRunsForGpaHoldsAttribution(t *testing.T) {
	// Unsorted/adjacent HOLDS dirty runs from virtax_host.ko vs guest BufferBlocks GPAs.
	holds := []VirtaxPageRun{
		{FromPage: 1000, Pages: 10}, // 1000..1010
		{FromPage: 1010, Pages: 5},  // merges -> 1000..1015
		{FromPage: 2000, Pages: 4},  // 2000..2004
		{FromPage: 500, Pages: 20},  // 500..520
	}
	guestRel := []VirtaxPageRun{
		{FromPage: 515, Pages: 10},  // overlaps 515..520 -> 5 pages
		{FromPage: 1005, Pages: 20}, // overlaps 1005..1015 -> 10 pages
		{FromPage: 2002, Pages: 2},  // overlaps 2002..2004 -> 2 pages
		{FromPage: 3000, Pages: 50}, // no overlap
	}
	got := IntersectPageRuns(holds, guestRel)
	if got != 17 {
		t.Fatalf("IntersectPageRuns = %d, want 17", got)
	}
	if empty := IntersectPageRuns(nil, guestRel); empty != 0 {
		t.Fatalf("expected 0 overlap on empty holds, got %d", empty)
	}
}
