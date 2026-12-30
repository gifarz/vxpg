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

	PolicyFlagAllowOutboundPg    uint32 = 1 << 0
	PolicyFlagAllowArchiveEgress uint32 = 1 << 1

	MaxWakeBurstFrames = 16
)

// TapStats matches struct tap_stats_t in vxpg_tap.bpf.c (152 bytes, 8-byte aligned).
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
	LastGuestIPv6          [4]uint32
}

// TapPolicy matches struct tap_policy_t in vxpg_tap.bpf.c (44 bytes, 4-byte aligned).
type TapPolicy struct {
	Mode              uint32
	AllowedPort       uint32
	ExpectedGuestIPv4 uint32
	Flags             uint32
	ExpectedGuestIPv6 [4]uint32
	HasExpectedIPv6   uint32
	ArchiveIPv4       uint32
	ArchivePort       uint32
}

// HibConnKey matches struct hib_conn_key_t in vxpg_tap.bpf.c (16 bytes).
type HibConnKey struct {
	ClientIP   uint32
	ServerIP   uint32
	ClientPort uint16
	ServerPort uint16
	Pad        uint32
}

// HibConnKey6 matches struct hib_conn_key6_t in vxpg_tap.bpf.c (40 bytes).
type HibConnKey6 struct {
	ClientIP   [4]uint32
	ServerIP   [4]uint32
	ClientPort uint16
	ServerPort uint16
	Pad        uint32
}

// HibConnVal matches struct hib_conn_val_t in vxpg_tap.bpf.c (40 bytes).
type HibConnVal struct {
	RcvNxt                    uint32
	SndNxt                    uint32
	RcvWnd                    uint16
	WakeNotified              uint8
	Active                    uint8
	BranchHash                uint32
	KeepalivesAnswered        uint64
	WakePacketsSeen           uint64
	Rfc7323KeepalivesAnswered uint64
}

// HibServerKey matches struct hib_server_key_t in vxpg_tap.bpf.c (12 bytes).
type HibServerKey struct {
	ServerIP      uint32
	ClientIfIndex uint32
	ServerPort    uint16
	Pad           uint16
}

// HibServerVal matches struct hib_server_val_t in vxpg_tap.bpf.c (8 bytes).
type HibServerVal struct {
	Active     uint32
	BranchHash uint32
}

// HibWakeEvent matches struct hib_wake_event_t in vxpg_tap.bpf.c (1608 bytes).
type HibWakeEvent struct {
	KtimeNs    uint64
	ClientIP   uint32
	ServerIP   uint32
	ClientIP6  [4]uint32
	ServerIP6  [4]uint32
	ClientPort uint16
	ServerPort uint16
	PayloadLen uint32
	BranchHash uint32
	IfIndex    uint32
	PktLen     uint32
	AddrFamily uint8
	BurstSeq   uint8
	PadAlign   uint16
	PktData    [1536]byte
}

type HibWakeEventRecord struct {
	At            string `json:"at"`
	KtimeNs       uint64 `json:"ktimeNs"`
	Branch        string `json:"branch,omitempty"`
	AddrFamily    uint8  `json:"addrFamily,omitempty"`
	BurstSeq      uint8  `json:"burstSeq,omitempty"`
	ClientIP      string `json:"clientIp"`
	ServerIP      string `json:"serverIp"`
	ClientPort    uint16 `json:"clientPort"`
	ServerPort    uint16 `json:"serverPort"`
	PayloadLen    uint32 `json:"payloadLen"`
	BranchHash    uint32 `json:"branchHash"`
	IfIndex       uint32 `json:"ifindex"`
	CapturedBytes uint32 `json:"capturedBytes,omitempty"`
}

// FrameEtherType extracts the big-endian Ethernet EtherType (e.g. 0x0800 IPv4, 0x86DD IPv6).
func FrameEtherType(frame []byte) uint16 {
	if len(frame) < 14 {
		return 0
	}
	return binary.BigEndian.Uint16(frame[12:14])
}

// RewriteFrameForServerTap converts an L2+IPv4/IPv6+TCP frame captured on a client TAP
// (src=clientMAC, dst=routerMAC) into an egress frame injectable onto the woken
// PostgreSQL server's TAP (src=routerMAC, dst=serverMAC):
//   - IPv4 (0x0800): decrements TTL by 1 and recomputes the 20-byte RFC 793 header checksum.
//   - IPv6 (0x86DD): decrements Hop Limit by 1 (IPv6 has no L3 header checksum).
func RewriteFrameForServerTap(orig []byte, serverMAC [6]byte) ([]byte, bool) {
	if len(orig) < 54 {
		return nil, false
	}
	if (serverMAC[0] | serverMAC[1] | serverMAC[2] | serverMAC[3] | serverMAC[4] | serverMAC[5]) == 0 {
		return nil, false
	}
	ethType := binary.BigEndian.Uint16(orig[12:14])
	if ethType == 0x0800 {
		ihl := int(orig[14]&0x0f) * 4
		if ihl != 20 || len(orig) < 14+ihl+20 {
			return nil, false
		}
		out := make([]byte, len(orig))
		copy(out, orig)
		// dst MAC = woken PG VM's eth0 MAC; src MAC = virtax virtual router MAC (was orig dst MAC).
		copy(out[0:6], serverMAC[:])
		copy(out[6:12], orig[0:6])
		if out[22] > 1 {
			out[22]--
		}
		// Recompute RFC 793 IPv4 header checksum over bytes 14..34.
		out[24] = 0
		out[25] = 0
		var sum uint32
		for i := 14; i < 34; i += 2 {
			sum += uint32(binary.BigEndian.Uint16(out[i : i+2]))
		}
		for sum > 0xffff {
			sum = (sum & 0xffff) + (sum >> 16)
		}
		binary.BigEndian.PutUint16(out[24:26], ^uint16(sum))
		return out, true
	}
	if ethType == 0x86DD {
		if len(orig) < 14+40+20 || (orig[14]>>4) != 6 {
			return nil, false
		}
		out := make([]byte, len(orig))
		copy(out, orig)
		copy(out[0:6], serverMAC[:])
		copy(out[6:12], orig[0:6])
		if out[21] > 1 {
			out[21]--
		}
		return out, true
	}
	return nil, false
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
	GuestIPv6              string   `json:"guestIpv6,omitempty"`
	ExpectedGuestIPv6      string   `json:"expectedGuestIpv6,omitempty"`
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
	Ipv6AntiSpoofEnabled        bool               `json:"ipv6AntiSpoofEnabled"`
	NetlinkActive               bool               `json:"netlinkActive"`
	NetlinkEventsHandled        uint64             `json:"netlinkEventsHandled"`
	NetlinkAttachments          uint64             `json:"netlinkAttachments"`
	NetlinkLastAttachUs         uint64             `json:"netlinkLastAttachUs"`
	HibernateGateIfaces         int                `json:"hibernateGateIfaces,omitempty"`
	KernelKeepalivesAnswered    uint64             `json:"kernelKeepalivesAnswered,omitempty"`
	KernelWakeEventsEmitted     uint64             `json:"kernelWakeEventsEmitted,omitempty"`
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
// vmtap0, tap0) from shared virtax worker/ingress plumbing interfaces (virtax-net0,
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

// ParseIPv6ToBPF converts an IPv6 string into 4 native-endian uint32 words matching
// __u32 ip6->saddr[4] inside the kernel eBPF program. Returns (words, ok).
func ParseIPv6ToBPF(ipStr string) ([4]uint32, bool) {
	var out [4]uint32
	s := strings.TrimSpace(ipStr)
	if s == "" || !strings.Contains(s, ":") {
		return out, false
	}
	ip := net.ParseIP(s)
	if ip == nil || ip.To4() != nil {
		return out, false
	}
	v16 := ip.To16()
	if v16 == nil {
		return out, false
	}
	for i := 0; i < 4; i++ {
		out[i] = binary.NativeEndian.Uint32(v16[i*4 : i*4+4])
	}
	return out, true
}

// FormatIPv6FromBPF converts 4 raw BPF uint32 words back into canonical IPv6 notation.
func FormatIPv6FromBPF(raw [4]uint32) string {
	if (raw[0] | raw[1] | raw[2] | raw[3]) == 0 {
		return ""
	}
	var b [16]byte
	for i := 0; i < 4; i++ {
		binary.NativeEndian.PutUint32(b[i*4:i*4+4], raw[i])
	}
	return net.IP(b[:]).String()
}

// Htons16 converts a host-order TCP port into network byte order for BPF map keys.
func Htons16(port uint16) uint16 {
	var b [2]byte
	binary.BigEndian.PutUint16(b[:], port)
	return binary.NativeEndian.Uint16(b[:])
}

// ParseMACToBPF parses a standard colon-delimited MAC address ("02:aa:bb:cc:dd:ee") into 6 bytes.
func ParseMACToBPF(macStr string) ([6]byte, bool) {
	var out [6]byte
	s := strings.TrimSpace(macStr)
	if s == "" {
		return out, false
	}
	hw, err := net.ParseMAC(s)
	if err != nil || len(hw) != 6 {
		return out, false
	}
	copy(out[:], hw)
	return out, true
}

// FormatMACFromBPF formats a 6-byte MAC address (returning "" if all zeros).
func FormatMACFromBPF(mac [6]byte) string {
	if (mac[0] | mac[1] | mac[2] | mac[3] | mac[4] | mac[5]) == 0 {
		return ""
	}
	return net.HardwareAddr(mac[:]).String()
}

// Ntohs16 converts a network-byte-order uint16 from a BPF ringbuf/map entry into host port.
func Ntohs16(raw uint16) uint16 {
	var b [2]byte
	binary.NativeEndian.PutUint16(b[:], raw)
	return binary.BigEndian.Uint16(b[:])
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
		if (c.LastGuestIPv6[0]|c.LastGuestIPv6[1]|c.LastGuestIPv6[2]|c.LastGuestIPv6[3]) != 0 &&
			(out.LastGuestIPv6[0]|out.LastGuestIPv6[1]|out.LastGuestIPv6[2]|out.LastGuestIPv6[3]) == 0 {
			out.LastGuestIPv6 = c.LastGuestIPv6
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
		Ipv6AntiSpoofEnabled:        true,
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
// each virtax TAP interface name (from TUNSETIFF fdinfo "iff:") to its owning VMM/worker
// PID and virtax machineId (mch_...) whenever exposed in procfs.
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
