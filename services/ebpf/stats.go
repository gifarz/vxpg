package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

// TapStats matches struct tap_stats_t in vxpg_tap.bpf.c (72 bytes, 8-byte aligned).
type TapStats struct {
	PgRxBytes      uint64
	PgTxBytes      uint64
	PgPackets      uint64
	PgTcpRstCount  uint64
	AllTcpRxBytes  uint64
	AllTcpTxBytes  uint64
	AllTcpPackets  uint64
	AllTcpRstCount uint64
	LastPgNs       uint64
}

type IfaceTapSnapshot struct {
	IfIndex        uint32   `json:"ifindex"`
	IfName         string   `json:"ifname"`
	PgRxBytes      uint64   `json:"pgRxBytes"`
	PgTxBytes      uint64   `json:"pgTxBytes"`
	PgPackets      uint64   `json:"pgPackets"`
	PgTcpRstCount  uint64   `json:"pgTcpRstCount"`
	AllTcpRxBytes  uint64   `json:"allTcpRxBytes"`
	AllTcpTxBytes  uint64   `json:"allTcpTxBytes"`
	AllTcpPackets  uint64   `json:"allTcpPackets"`
	AllTcpRstCount uint64   `json:"allTcpRstCount"`
	LastPgNs       uint64   `json:"lastPgNs,omitempty"`
	IdleSeconds    *float64 `json:"idleSeconds,omitempty"`
}

type TapProbeSnapshot struct {
	Attached        bool               `json:"attached"`
	ProbeKind       string             `json:"probeKind"`
	Timestamp       string             `json:"timestamp"`
	PinnedMapPath   string             `json:"pinnedMapPath,omitempty"`
	AttachedIfaces  int                `json:"attachedIfaces"`
	TotalIfacesSeen int                `json:"totalIfacesSeen"`
	TotalPgRxBytes  uint64             `json:"totalPgRxBytes"`
	TotalPgTxBytes  uint64             `json:"totalPgTxBytes"`
	TotalPgPackets  uint64             `json:"totalPgPackets"`
	TotalPgTcpRst   uint64             `json:"totalPgTcpRst"`
	TotalTcpPkts    uint64             `json:"totalAllTcpPackets"`
	TotalAllTcpRst  uint64             `json:"totalAllTcpRst"`
	Interfaces      []IfaceTapSnapshot `json:"interfaces"`
}

// AggregatePerCPU sums per-CPU BPF_MAP_TYPE_PERCPU_HASH entries into a single TapStats
// while preserving the latest non-zero monotonic ktime_ns timestamp across CPUs.
func AggregatePerCPU(perCPU []TapStats) TapStats {
	var out TapStats
	for _, c := range perCPU {
		out.PgRxBytes += c.PgRxBytes
		out.PgTxBytes += c.PgTxBytes
		out.PgPackets += c.PgPackets
		out.PgTcpRstCount += c.PgTcpRstCount
		out.AllTcpRxBytes += c.AllTcpRxBytes
		out.AllTcpTxBytes += c.AllTcpTxBytes
		out.AllTcpPackets += c.AllTcpPackets
		out.AllTcpRstCount += c.AllTcpRstCount
		if c.LastPgNs > out.LastPgNs {
			out.LastPgNs = c.LastPgNs
		}
	}
	return out
}

// BuildSnapshot constructs a deterministic JSON-serializable telemetry snapshot,
// combining currently attached TAPs with cumulative counters retired from stopped VMs.
func BuildSnapshot(pinnedPath string, nowKtimeNs uint64, entries []IfaceTapSnapshot) TapProbeSnapshot {
	return BuildSnapshotWithRetired(pinnedPath, nowKtimeNs, entries, TapStats{}, len(entries))
}

func BuildSnapshotWithRetired(pinnedPath string, nowKtimeNs uint64, entries []IfaceTapSnapshot, retired TapStats, totalIfacesSeen int) TapProbeSnapshot {
	sort.Slice(entries, func(i, j int) bool {
		if entries[i].IfName != entries[j].IfName {
			return entries[i].IfName < entries[j].IfName
		}
		return entries[i].IfIndex < entries[j].IfIndex
	})
	if totalIfacesSeen < len(entries) {
		totalIfacesSeen = len(entries)
	}
	snap := TapProbeSnapshot{
		Attached:        true,
		ProbeKind:       "tcx-ebpf",
		Timestamp:       time.Now().UTC().Format(time.RFC3339Nano),
		PinnedMapPath:   pinnedPath,
		AttachedIfaces:  len(entries),
		TotalIfacesSeen: totalIfacesSeen,
		TotalPgRxBytes:  retired.PgRxBytes,
		TotalPgTxBytes:  retired.PgTxBytes,
		TotalPgPackets:  retired.PgPackets,
		TotalPgTcpRst:   retired.PgTcpRstCount,
		TotalTcpPkts:    retired.AllTcpPackets,
		TotalAllTcpRst:  retired.AllTcpRstCount,
		Interfaces:      entries,
	}
	for i := range snap.Interfaces {
		e := &snap.Interfaces[i]
		if e.LastPgNs > 0 && nowKtimeNs >= e.LastPgNs {
			idle := float64(nowKtimeNs-e.LastPgNs) / 1e9
			e.IdleSeconds = &idle
		}
		snap.TotalPgRxBytes += e.PgRxBytes
		snap.TotalPgTxBytes += e.PgTxBytes
		snap.TotalPgPackets += e.PgPackets
		snap.TotalPgTcpRst += e.PgTcpRstCount
		snap.TotalTcpPkts += e.AllTcpPackets
		snap.TotalAllTcpRst += e.AllTcpRstCount
	}
	return snap
}

var excludedPrefixes = []string{
	"lo", "eth", "ens", "enp", "eno", "em", "wlan", "wlp",
	"docker", "br-", "cni", "flannel", "cali", "virbr", "wg", "tailscale",
}

// DiscoverCandidateTapInterfaces inspects sysfs (/sys/class/net) to find Virtax microVM TAP
// interfaces (anything exposing tun_flags, or matching configured prefixes) while excluding
// host uplinks and container bridges.
func DiscoverCandidateTapInterfaces(sysNetRoot string, prefixes []string, explicit []string) []string {
	if sysNetRoot == "" {
		sysNetRoot = "/sys/class/net"
	}
	explicitSet := make(map[string]bool, len(explicit))
	for _, name := range explicit {
		name = strings.TrimSpace(name)
		if name != "" {
			explicitSet[name] = true
		}
	}

	ents, err := os.ReadDir(sysNetRoot)
	if err != nil {
		return nil
	}
	var out []string
	for _, ent := range ents {
		name := ent.Name()
		if explicitSet[name] {
			out = append(out, name)
			continue
		}
		excluded := false
		for _, bad := range excludedPrefixes {
			if name == bad || strings.HasPrefix(name, bad) {
				excluded = true
				break
			}
		}
		if excluded {
			continue
		}
		// Match any TAP/TUN device created by virtax-vmm (/sys/class/net/<if>/tun_flags).
		if _, err := os.Stat(filepath.Join(sysNetRoot, name, "tun_flags")); err == nil {
			out = append(out, name)
			continue
		}
		for _, p := range prefixes {
			p = strings.TrimSpace(p)
			if p != "" && strings.HasPrefix(name, p) {
				out = append(out, name)
				break
			}
		}
	}
	sort.Strings(out)
	return out
}

// WriteSnapshotAtomic persists snap to path via temp+rename with mode 0644 so unprivileged
// host services can read it without partial-write races.
func WriteSnapshotAtomic(path string, snap TapProbeSnapshot) error {
	if path == "" {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	data, err := json.Marshal(snap)
	if err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, 0o644); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}
