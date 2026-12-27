package main

import (
	"encoding/binary"
	"encoding/json"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

const (
	PolicyModeObserve      uint32 = 0
	PolicyModePgOnlyEgress uint32 = 1

	PolicyFlagAllowOutboundPg uint32 = 1 << 0
)

// TapStats matches struct tap_stats_t in vxpg_tap.bpf.c (136 bytes, 8-byte aligned).
type TapStats struct {
	PgRxBytes              uint64
	PgTxBytes              uint64
	PgPackets              uint64
	PgTcpRstCount          uint64
	AllTcpRxBytes          uint64
	AllTcpTxBytes          uint64
	AllTcpPackets          uint64
	AllTcpRstCount         uint64
	LastPgNs               uint64
	Ipv6TcpPackets         uint64
	PolicyDroppedPackets   uint64
	PolicyDroppedBytes     uint64
	PolicyDroppedNonTcp    uint64
	PolicyDroppedFrag      uint64
	PolicyDroppedSpoof     uint64
	PolicyDroppedConntrack uint64
	LastGuestIPv4          uint32
	ReservedPad            uint32
}

// TapPolicy matches struct tap_policy_t in vxpg_tap.bpf.c (16 bytes).
type TapPolicy struct {
	Mode              uint32
	AllowedPort       uint32
	ExpectedGuestIPv4 uint32
	Flags             uint32
}

type TapAttribution struct {
	VmmPID      int    `json:"vmmPid,omitempty"`
	MachineID   string `json:"machineId,omitempty"`
	MachineName string `json:"machineName,omitempty"`
	GuestIP     string `json:"guestIp,omitempty"`
}

type IfaceTapSnapshot struct {
	IfIndex                uint32   `json:"ifindex"`
	IfName                 string   `json:"ifname"`
	VmmPID                 int      `json:"vmmPid,omitempty"`
	GuestIP                string   `json:"guestIp,omitempty"`
	ExpectedGuestIP        string   `json:"expectedGuestIp,omitempty"`
	MachineID              string   `json:"machineId,omitempty"`
	BranchName             string   `json:"branchName,omitempty"`
	PolicyMode             string   `json:"policyMode,omitempty"`
	AllowOutboundPg        bool     `json:"allowOutboundPg,omitempty"`
	PgRxBytes              uint64   `json:"pgRxBytes"`
	PgTxBytes              uint64   `json:"pgTxBytes"`
	PgPackets              uint64   `json:"pgPackets"`
	PgTcpRstCount          uint64   `json:"pgTcpRstCount"`
	AllTcpRxBytes          uint64   `json:"allTcpRxBytes"`
	AllTcpTxBytes          uint64   `json:"allTcpTxBytes"`
	AllTcpPackets          uint64   `json:"allTcpPackets"`
	AllTcpRstCount         uint64   `json:"allTcpRstCount"`
	Ipv6TcpPackets         uint64   `json:"ipv6TcpPackets,omitempty"`
	PolicyDroppedPackets   uint64   `json:"policyDroppedPackets"`
	PolicyDroppedBytes     uint64   `json:"policyDroppedBytes"`
	PolicyDroppedNonTcp    uint64   `json:"policyDroppedNonTcp,omitempty"`
	PolicyDroppedFrag      uint64   `json:"policyDroppedFrag,omitempty"`
	PolicyDroppedSpoof     uint64   `json:"policyDroppedSpoof,omitempty"`
	PolicyDroppedConntrack uint64   `json:"policyDroppedConntrack,omitempty"`
	LastPgNs               uint64   `json:"lastPgNs,omitempty"`
	IdleSeconds            *float64 `json:"idleSeconds,omitempty"`
}

type TapProbeSnapshot struct {
	Attached                    bool               `json:"attached"`
	ProbeKind                   string             `json:"probeKind"`
	Timestamp                   string             `json:"timestamp"`
	PinnedMapPath               string             `json:"pinnedMapPath,omitempty"`
	AttachedIfaces              int                `json:"attachedIfaces"`
	TotalIfacesSeen             int                `json:"totalIfacesSeen"`
	ActivePolicyIfaces          int                `json:"activePolicyIfaces"`
	StatefulFirewall            bool               `json:"statefulFirewall"`
	TotalPgRxBytes              uint64             `json:"totalPgRxBytes"`
	TotalPgTxBytes              uint64             `json:"totalPgTxBytes"`
	TotalPgPackets              uint64             `json:"totalPgPackets"`
	TotalPgTcpRst               uint64             `json:"totalPgTcpRst"`
	TotalTcpPkts                uint64             `json:"totalAllTcpPackets"`
	TotalAllTcpRst              uint64             `json:"totalAllTcpRst"`
	TotalIpv6TcpPackets         uint64             `json:"totalIpv6TcpPackets"`
	TotalPolicyDroppedPackets   uint64             `json:"totalPolicyDroppedPackets"`
	TotalPolicyDroppedBytes     uint64             `json:"totalPolicyDroppedBytes"`
	TotalPolicyDroppedNonTcp    uint64             `json:"totalPolicyDroppedNonTcp"`
	TotalPolicyDroppedFrag      uint64             `json:"totalPolicyDroppedFrag"`
	TotalPolicyDroppedSpoof     uint64             `json:"totalPolicyDroppedSpoof"`
	TotalPolicyDroppedConntrack uint64             `json:"totalPolicyDroppedConntrack"`
	Interfaces                  []IfaceTapSnapshot `json:"interfaces"`
}

func PolicyModeName(mode uint32) string {
	if mode == PolicyModePgOnlyEgress {
		return "pg-only"
	}
	return "observe"
}

// IsVmTapInterface distinguishes per-VM microVM TAP interfaces (e.g. virtax-x5eae555,
// vmtap0, tap0) from shared VirtaX worker/ingress plumbing interfaces (virtax-net0,
// virtax-net-tun, vx-ing) so active TCX_DROP egress policies only restrict guest VMs.
func IsVmTapInterface(name string) bool {
	if name == "" {
		return false
	}
	if name == "virtax-net0" || name == "virtax-net-tun" || name == "vx-ing" ||
		strings.HasPrefix(name, "virtax-net") || strings.HasPrefix(name, "vx-ing") || strings.HasPrefix(name, "vx-net") {
		return false
	}
	return true
}

// FormatIPv4FromBPF converts a raw network-byte-order IPv4 address stored in a BPF
// map (__u32 ip->saddr read into host endianness) into dotted-quad notation.
func FormatIPv4FromBPF(raw uint32) string {
	if raw == 0 {
		return ""
	}
	var b [4]byte
	binary.NativeEndian.PutUint32(b[:], raw)
	return net.IPv4(b[0], b[1], b[2], b[3]).String()
}

// ParseIPv4ToBPF converts dotted-quad IPv4 into the exact __u32 representation
// matching ip->saddr inside the kernel eBPF program.
func ParseIPv4ToBPF(ipStr string) uint32 {
	ip := net.ParseIP(strings.TrimSpace(strings.TrimPrefix(ipStr, "::ffff:")))
	if ip == nil {
		return 0
	}
	v4 := ip.To4()
	if v4 == nil {
		return 0
	}
	return binary.NativeEndian.Uint32(v4)
}

// AggregatePerCPU sums per-CPU BPF_MAP_TYPE_PERCPU_HASH entries into a single TapStats
// while preserving the latest non-zero monotonic ktime_ns timestamp and observed guest IPv4.
func AggregatePerCPU(perCPU []TapStats) TapStats {
	var out TapStats
	var bestIPPackets uint64
	for _, c := range perCPU {
		out.PgRxBytes += c.PgRxBytes
		out.PgTxBytes += c.PgTxBytes
		out.PgPackets += c.PgPackets
		out.PgTcpRstCount += c.PgTcpRstCount
		out.AllTcpRxBytes += c.AllTcpRxBytes
		out.AllTcpTxBytes += c.AllTcpTxBytes
		out.AllTcpPackets += c.AllTcpPackets
		out.AllTcpRstCount += c.AllTcpRstCount
		out.Ipv6TcpPackets += c.Ipv6TcpPackets
		out.PolicyDroppedPackets += c.PolicyDroppedPackets
		out.PolicyDroppedBytes += c.PolicyDroppedBytes
		out.PolicyDroppedNonTcp += c.PolicyDroppedNonTcp
		out.PolicyDroppedFrag += c.PolicyDroppedFrag
		out.PolicyDroppedSpoof += c.PolicyDroppedSpoof
		out.PolicyDroppedConntrack += c.PolicyDroppedConntrack
		if c.LastPgNs > out.LastPgNs {
			out.LastPgNs = c.LastPgNs
		}
		if c.LastGuestIPv4 != 0 && (out.LastGuestIPv4 == 0 || c.AllTcpPackets >= bestIPPackets) {
			out.LastGuestIPv4 = c.LastGuestIPv4
			bestIPPackets = c.AllTcpPackets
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
		Attached:                    true,
		ProbeKind:                   "tcx-ebpf",
		Timestamp:                   time.Now().UTC().Format(time.RFC3339Nano),
		PinnedMapPath:               pinnedPath,
		AttachedIfaces:              len(entries),
		TotalIfacesSeen:             totalIfacesSeen,
		StatefulFirewall:            true,
		TotalPgRxBytes:              retired.PgRxBytes,
		TotalPgTxBytes:              retired.PgTxBytes,
		TotalPgPackets:              retired.PgPackets,
		TotalPgTcpRst:               retired.PgTcpRstCount,
		TotalTcpPkts:                retired.AllTcpPackets,
		TotalAllTcpRst:              retired.AllTcpRstCount,
		TotalIpv6TcpPackets:         retired.Ipv6TcpPackets,
		TotalPolicyDroppedPackets:   retired.PolicyDroppedPackets,
		TotalPolicyDroppedBytes:     retired.PolicyDroppedBytes,
		TotalPolicyDroppedNonTcp:    retired.PolicyDroppedNonTcp,
		TotalPolicyDroppedFrag:      retired.PolicyDroppedFrag,
		TotalPolicyDroppedSpoof:     retired.PolicyDroppedSpoof,
		TotalPolicyDroppedConntrack: retired.PolicyDroppedConntrack,
		Interfaces:                  entries,
	}
	for i := range snap.Interfaces {
		e := &snap.Interfaces[i]
		if e.LastPgNs > 0 && nowKtimeNs >= e.LastPgNs {
			idle := float64(nowKtimeNs-e.LastPgNs) / 1e9
			e.IdleSeconds = &idle
		}
		if e.PolicyMode == "pg-only" {
			snap.ActivePolicyIfaces++
		}
		snap.TotalPgRxBytes += e.PgRxBytes
		snap.TotalPgTxBytes += e.PgTxBytes
		snap.TotalPgPackets += e.PgPackets
		snap.TotalPgTcpRst += e.PgTcpRstCount
		snap.TotalTcpPkts += e.AllTcpPackets
		snap.TotalAllTcpRst += e.AllTcpRstCount
		snap.TotalIpv6TcpPackets += e.Ipv6TcpPackets
		snap.TotalPolicyDroppedPackets += e.PolicyDroppedPackets
		snap.TotalPolicyDroppedBytes += e.PolicyDroppedBytes
		snap.TotalPolicyDroppedNonTcp += e.PolicyDroppedNonTcp
		snap.TotalPolicyDroppedFrag += e.PolicyDroppedFrag
		snap.TotalPolicyDroppedSpoof += e.PolicyDroppedSpoof
		snap.TotalPolicyDroppedConntrack += e.PolicyDroppedConntrack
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

var machineIDRegex = regexp.MustCompile(`mch_[a-zA-Z0-9]+`)

// DiscoverTapAttribution scans procfs (/proc/<pid>/{comm,cmdline,fdinfo,fd,maps}) to map
// each VirtaX TAP interface name (from TUNSETIFF fdinfo "iff:") to its owning VMM/worker
// PID and VirtaX machineId (mch_...) whenever exposed in procfs.
func DiscoverTapAttribution(procRoot string) map[string]TapAttribution {
	if procRoot == "" {
		procRoot = "/proc"
	}
	out := make(map[string]TapAttribution)
	ents, err := os.ReadDir(procRoot)
	if err != nil {
		return out
	}
	for _, ent := range ents {
		if !ent.IsDir() {
			continue
		}
		pid, err := strconv.Atoi(ent.Name())
		if err != nil || pid <= 0 {
			continue
		}
		pdir := filepath.Join(procRoot, ent.Name())
		commB, err := os.ReadFile(filepath.Join(pdir, "comm"))
		if err != nil {
			continue
		}
		comm := strings.TrimSpace(string(commB))
		isVmm := comm == "virtax-vmm" || strings.HasPrefix(comm, "virtax-")
		if !isVmm {
			continue
		}

		// Extract TAP interface name(s) from /proc/<pid>/fdinfo/* ("iff:\t<ifname>")
		var ifnames []string
		if infos, err := os.ReadDir(filepath.Join(pdir, "fdinfo")); err == nil {
			for _, info := range infos {
				raw, err := os.ReadFile(filepath.Join(pdir, "fdinfo", info.Name()))
				if err != nil {
					continue
				}
				for _, line := range strings.Split(string(raw), "\n") {
					if strings.HasPrefix(line, "iff:") {
						ifname := strings.TrimSpace(strings.TrimPrefix(line, "iff:"))
						if ifname != "" {
							ifnames = append(ifnames, ifname)
						}
					}
				}
			}
		}
		if len(ifnames) == 0 {
			continue
		}

		// Extract machineId from cmdline, environ, cgroup, cwd, fd symlinks, or maps
		var machineID string
		for _, fname := range []string{"cmdline", "environ", "cgroup", "maps"} {
			if raw, err := os.ReadFile(filepath.Join(pdir, fname)); err == nil {
				if m := machineIDRegex.FindString(strings.ReplaceAll(string(raw), "\x00", " ")); m != "" {
					machineID = m
					break
				}
			}
		}
		if machineID == "" {
			if cwd, err := os.Readlink(filepath.Join(pdir, "cwd")); err == nil {
				if m := machineIDRegex.FindString(cwd); m != "" {
					machineID = m
				}
			}
		}
		if machineID == "" {
			if fds, err := os.ReadDir(filepath.Join(pdir, "fd")); err == nil {
				for _, fd := range fds {
					if target, err := os.Readlink(filepath.Join(pdir, "fd", fd.Name())); err == nil {
						if m := machineIDRegex.FindString(target); m != "" {
							machineID = m
							break
						}
					}
				}
			}
		}

		for _, ifname := range ifnames {
			prev, exists := out[ifname]
			if !exists || (comm == "virtax-vmm" && prev.MachineID == "") || (prev.MachineID == "" && machineID != "") {
				out[ifname] = TapAttribution{
					VmmPID:    pid,
					MachineID: machineID,
				}
			}
		}
	}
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
