package main

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"
)

type ebpfTapIface struct {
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

type ebpfTapTelemetry struct {
	Attached                    bool           `json:"attached"`
	ProbeKind                   string         `json:"probeKind,omitempty"`
	Timestamp                   string         `json:"timestamp,omitempty"`
	PinnedMapPath               string         `json:"pinnedMapPath,omitempty"`
	AttachedIfaces              int            `json:"attachedIfaces"`
	TotalIfacesSeen             int            `json:"totalIfacesSeen,omitempty"`
	ActivePolicyIfaces          int            `json:"activePolicyIfaces,omitempty"`
	StatefulFirewall            bool           `json:"statefulFirewall,omitempty"`
	Ipv6AntiSpoofEnabled        bool           `json:"ipv6AntiSpoofEnabled,omitempty"`
	NetlinkActive               bool           `json:"netlinkActive,omitempty"`
	NetlinkEventsHandled        uint64         `json:"netlinkEventsHandled,omitempty"`
	NetlinkAttachments          uint64         `json:"netlinkAttachments,omitempty"`
	NetlinkLastAttachUs         uint64         `json:"netlinkLastAttachUs,omitempty"`
	HibernateGateIfaces         int            `json:"hibernateGateIfaces,omitempty"`
	KernelKeepalivesAnswered    uint64         `json:"kernelKeepalivesAnswered,omitempty"`
	KernelWakeEventsEmitted     uint64         `json:"kernelWakeEventsEmitted,omitempty"`
	TotalPgRxBytes              uint64         `json:"totalPgRxBytes"`
	TotalPgTxBytes              uint64         `json:"totalPgTxBytes"`
	TotalPgPackets              uint64         `json:"totalPgPackets"`
	TotalPgTcpRst               uint64         `json:"totalPgTcpRst"`
	TotalTcpPkts                uint64         `json:"totalAllTcpPackets"`
	TotalAllTcpRst              uint64         `json:"totalAllTcpRst"`
	TotalIpv6TcpPackets         uint64         `json:"totalIpv6TcpPackets,omitempty"`
	TotalPolicyDroppedPackets   uint64         `json:"totalPolicyDroppedPackets"`
	TotalPolicyDroppedBytes     uint64         `json:"totalPolicyDroppedBytes"`
	TotalPolicyDroppedNonTcp    uint64         `json:"totalPolicyDroppedNonTcp,omitempty"`
	TotalPolicyDroppedFrag      uint64         `json:"totalPolicyDroppedFrag,omitempty"`
	TotalPolicyDroppedSpoof     uint64         `json:"totalPolicyDroppedSpoof,omitempty"`
	TotalPolicyDroppedConntrack uint64         `json:"totalPolicyDroppedConntrack,omitempty"`
	Interfaces                  []ebpfTapIface `json:"interfaces,omitempty"`
}

type virtaxKernelHeld struct {
	InMemoryBytes uint64 `json:"inMemoryBytes"`
	PutAwayBytes  uint64 `json:"putAwayBytes"`
	RoomBytes     uint64 `json:"roomBytes"`
	Layers        uint64 `json:"layers"`
	Regions       uint64 `json:"regions"`
}

type virtaxKernelRegion struct {
	Region           string `json:"region"`
	OwnLayer         string `json:"ownLayer"`
	Memory           string `json:"memory,omitempty"`
	SizeBytes        uint64 `json:"sizeBytes"`
	HeldBytes        uint64 `json:"heldBytes"`
	AwayBytes        uint64 `json:"awayBytes"`
	Taken            bool   `json:"taken"`
	Mapped           bool   `json:"mapped"`
	OwnLayerPageRuns uint64 `json:"ownLayerPageRuns,omitempty"`
	OwnLayerPages    uint64 `json:"ownLayerPages,omitempty"`
}

type virtaxControlTelemetry struct {
	Available         bool                 `json:"available"`
	Device            string               `json:"device,omitempty"`
	ABIVersion        uint32               `json:"abiVersion,omitempty"`
	MostLayers        int                  `json:"mostLayers"`
	Timestamp         string               `json:"timestamp,omitempty"`
	Held              *virtaxKernelHeld    `json:"held,omitempty"`
	RegionCount       int                  `json:"regionCount"`
	TotalVirtualBytes uint64               `json:"totalVirtualBytes"`
	TotalOwnHeldBytes uint64               `json:"totalOwnHeldBytes"`
	DedupRatio        float64              `json:"dedupRatio,omitempty"`
	Regions           []virtaxKernelRegion `json:"regions,omitempty"`
	Error             string               `json:"error,omitempty"`
}

type vmmCowStat struct {
	PID             int    `json:"pid"`
	Minflt          uint64 `json:"minflt"`
	Majflt          uint64 `json:"majflt"`
	VmRssKB         uint64 `json:"vmRssKb"`
	RssAnonKB       uint64 `json:"rssAnonKb"`
	RssFileKB       uint64 `json:"rssFileKb"`
	RssShmemKB      uint64 `json:"rssShmemKb"`
	SmapsReadable   bool   `json:"smapsReadable"`
	PssKB           uint64 `json:"pssKb,omitempty"`
	SharedCleanKB   uint64 `json:"sharedCleanKb,omitempty"`
	SharedDirtyKB   uint64 `json:"sharedDirtyKb,omitempty"`
	PrivateCleanKB  uint64 `json:"privateCleanKb,omitempty"`
	PrivateDirtyKB  uint64 `json:"privateDirtyKb,omitempty"`
	AnonHugePagesKB uint64 `json:"anonHugePagesKb,omitempty"`
}

type workerCowTelemetry struct {
	Timestamp      string                  `json:"timestamp"`
	ProcRoot       string                  `json:"procRoot"`
	MemTotalKB     uint64                  `json:"memTotalKb"`
	MemAvailableKB uint64                  `json:"memAvailableKb"`
	MemUsedKB      uint64                  `json:"memUsedKb"`
	HostPgfault    uint64                  `json:"hostPgfault"`
	HostPgmajfault uint64                  `json:"hostPgmajfault"`
	VmmCount       int                     `json:"vmmCount"`
	TotalMinflt    uint64                  `json:"totalMinflt"`
	TotalMajflt    uint64                  `json:"totalMajflt"`
	TotalVmmRssKB  uint64                  `json:"totalVmmRssKb"`
	Vmms           []vmmCowStat            `json:"vmms"`
	EbpfTap        *ebpfTapTelemetry       `json:"ebpfTap,omitempty"`
	VirtaxControl  *virtaxControlTelemetry `json:"virtaxControl,omitempty"`
}

func collectEbpfTapTelemetry(probeURL, statsFile string) *ebpfTapTelemetry {
	if probeURL != "" {
		client := &http.Client{Timeout: 250 * time.Millisecond}
		if resp, err := client.Get(probeURL); err == nil {
			var snap ebpfTapTelemetry
			decErr := json.NewDecoder(resp.Body).Decode(&snap)
			_ = resp.Body.Close()
			if resp.StatusCode == http.StatusOK && decErr == nil && snap.Attached {
				return &snap
			}
		}
	}
	if statsFile != "" {
		if raw, err := os.ReadFile(statsFile); err == nil && len(raw) > 0 {
			var snap ebpfTapTelemetry
			if json.Unmarshal(raw, &snap) == nil && snap.Attached {
				return &snap
			}
		}
	}
	return &ebpfTapTelemetry{Attached: false}
}

func collectVirtaxControlTelemetry(ctrlURL, ctrlFile string) *virtaxControlTelemetry {
	if ctrlURL != "" {
		client := &http.Client{Timeout: 300 * time.Millisecond}
		if resp, err := client.Get(ctrlURL); err == nil {
			var snap virtaxControlTelemetry
			decErr := json.NewDecoder(resp.Body).Decode(&snap)
			_ = resp.Body.Close()
			if resp.StatusCode == http.StatusOK && decErr == nil && snap.Available {
				return &snap
			}
		}
	}
	if ctrlFile != "" {
		if raw, err := os.ReadFile(ctrlFile); err == nil && len(raw) > 0 {
			var snap virtaxControlTelemetry
			if json.Unmarshal(raw, &snap) == nil && snap.Available {
				return &snap
			}
		}
	}
	return &virtaxControlTelemetry{Available: false, Device: "/dev/virtax-control", MostLayers: 64}
}

func isVmTapName(name string) bool {
	if name == "" {
		return false
	}
	if name == "virtax-net0" || name == "virtax-net-tun" || name == "vx-ing" ||
		strings.HasPrefix(name, "virtax-net") || strings.HasPrefix(name, "vx-ing") || strings.HasPrefix(name, "vx-net") {
		return false
	}
	return true
}

func enrichTapWithBranches(tap *ebpfTapTelemetry, seen map[string]string, ipToMachine map[string]string) {
	if tap == nil {
		return
	}
	for i := range tap.Interfaces {
		if !isVmTapName(tap.Interfaces[i].IfName) {
			tap.Interfaces[i].MachineID = ""
			tap.Interfaces[i].BranchName = ""
			continue
		}
		if tap.Interfaces[i].MachineID == "" && tap.Interfaces[i].GuestIP != "" && len(ipToMachine) > 0 {
			if mid, ok := ipToMachine[tap.Interfaces[i].GuestIP]; ok && mid != "" {
				tap.Interfaces[i].MachineID = mid
			}
		}
		mid := tap.Interfaces[i].MachineID
		if mid == "" || len(seen) == 0 {
			continue
		}
		if name, ok := seen[mid]; ok && name != "" {
			tap.Interfaces[i].BranchName = strings.TrimPrefix(name, "vxpg-")
		}
	}
}

func collectCowTelemetryWithTap(procRoot, probeURL, statsFile string) workerCowTelemetry {
	tel := collectCowTelemetry(procRoot)
	tel.EbpfTap = collectEbpfTapTelemetry(probeURL, statsFile)
	return tel
}

func collectFullCowTelemetry(procRoot, probeURL, statsFile, ctrlURL, ctrlFile string, seen map[string]string, ipToMachine map[string]string) workerCowTelemetry {
	tel := collectCowTelemetry(procRoot)
	tel.EbpfTap = collectEbpfTapTelemetry(probeURL, statsFile)
	enrichTapWithBranches(tel.EbpfTap, seen, ipToMachine)
	tel.VirtaxControl = collectVirtaxControlTelemetry(ctrlURL, ctrlFile)
	return tel
}

func parseProcStat(raw string) (minflt, majflt uint64, ok bool) {
	idx := strings.LastIndex(raw, ")")
	if idx < 0 || idx+2 >= len(raw) {
		return 0, 0, false
	}
	fields := strings.Fields(raw[idx+2:])
	// After "(comm)", field index 0 is state (field 3 in proc(5)).
	// minflt is field 10 -> index 7; majflt is field 12 -> index 9.
	if len(fields) < 10 {
		return 0, 0, false
	}
	mi, err1 := strconv.ParseUint(fields[7], 10, 64)
	ma, err2 := strconv.ParseUint(fields[9], 10, 64)
	if err1 != nil || err2 != nil {
		return 0, 0, false
	}
	return mi, ma, true
}

func parseColonKB(raw string) map[string]uint64 {
	out := make(map[string]uint64)
	for _, line := range strings.Split(raw, "\n") {
		colon := strings.IndexByte(line, ':')
		if colon <= 0 {
			continue
		}
		key := strings.TrimSpace(line[:colon])
		rest := strings.Fields(line[colon+1:])
		if len(rest) == 0 {
			continue
		}
		if v, err := strconv.ParseUint(rest[0], 10, 64); err == nil {
			out[key] = v
		}
	}
	return out
}

func parseVmStat(raw string) (pgfault, pgmajfault uint64) {
	for _, line := range strings.Split(raw, "\n") {
		f := strings.Fields(line)
		if len(f) < 2 {
			continue
		}
		switch f[0] {
		case "pgfault":
			if v, err := strconv.ParseUint(f[1], 10, 64); err == nil {
				pgfault = v
			}
		case "pgmajfault":
			if v, err := strconv.ParseUint(f[1], 10, 64); err == nil {
				pgmajfault = v
			}
		}
	}
	return pgfault, pgmajfault
}

func collectCowTelemetry(procRoot string) workerCowTelemetry {
	if procRoot == "" {
		procRoot = "/proc"
	}
	res := workerCowTelemetry{
		Timestamp: time.Now().UTC().Format(time.RFC3339Nano),
		ProcRoot:  procRoot,
		Vmms:      make([]vmmCowStat, 0),
	}

	if b, err := os.ReadFile(filepath.Join(procRoot, "meminfo")); err == nil {
		kv := parseColonKB(string(b))
		res.MemTotalKB = kv["MemTotal"]
		res.MemAvailableKB = kv["MemAvailable"]
		if res.MemTotalKB >= res.MemAvailableKB {
			res.MemUsedKB = res.MemTotalKB - res.MemAvailableKB
		}
	}
	if b, err := os.ReadFile(filepath.Join(procRoot, "vmstat")); err == nil {
		res.HostPgfault, res.HostPgmajfault = parseVmStat(string(b))
	}

	entries, err := os.ReadDir(procRoot)
	if err != nil {
		return res
	}
	for _, ent := range entries {
		if !ent.IsDir() {
			continue
		}
		pid, err := strconv.Atoi(ent.Name())
		if err != nil || pid <= 0 {
			continue
		}
		pdir := filepath.Join(procRoot, ent.Name())
		commBytes, err := os.ReadFile(filepath.Join(pdir, "comm"))
		if err != nil || strings.TrimSpace(string(commBytes)) != "virtax-vmm" {
			continue
		}
		st := vmmCowStat{PID: pid}
		if b, err := os.ReadFile(filepath.Join(pdir, "stat")); err == nil {
			if mi, ma, ok := parseProcStat(string(b)); ok {
				st.Minflt = mi
				st.Majflt = ma
			}
		}
		if b, err := os.ReadFile(filepath.Join(pdir, "status")); err == nil {
			kv := parseColonKB(string(b))
			st.VmRssKB = kv["VmRSS"]
			st.RssAnonKB = kv["RssAnon"]
			st.RssFileKB = kv["RssFile"]
			st.RssShmemKB = kv["RssShmem"]
		}
		if b, err := os.ReadFile(filepath.Join(pdir, "smaps_rollup")); err == nil {
			kv := parseColonKB(string(b))
			st.SmapsReadable = true
			st.PssKB = kv["Pss"]
			st.SharedCleanKB = kv["Shared_Clean"]
			st.SharedDirtyKB = kv["Shared_Dirty"]
			st.PrivateCleanKB = kv["Private_Clean"]
			st.PrivateDirtyKB = kv["Private_Dirty"]
			st.AnonHugePagesKB = kv["AnonHugePages"]
			if st.VmRssKB == 0 {
				st.VmRssKB = kv["Rss"]
			}
		}
		res.Vmms = append(res.Vmms, st)
		res.TotalMinflt += st.Minflt
		res.TotalMajflt += st.Majflt
		res.TotalVmmRssKB += st.VmRssKB
	}

	sort.Slice(res.Vmms, func(i, j int) bool { return res.Vmms[i].PID < res.Vmms[j].PID })
	res.VmmCount = len(res.Vmms)
	return res
}
