package main

import (
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"
)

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
	Timestamp      string       `json:"timestamp"`
	ProcRoot       string       `json:"procRoot"`
	MemTotalKB     uint64       `json:"memTotalKb"`
	MemAvailableKB uint64       `json:"memAvailableKb"`
	MemUsedKB      uint64       `json:"memUsedKb"`
	HostPgfault    uint64       `json:"hostPgfault"`
	HostPgmajfault uint64       `json:"hostPgmajfault"`
	VmmCount       int          `json:"vmmCount"`
	TotalMinflt    uint64       `json:"totalMinflt"`
	TotalMajflt    uint64       `json:"totalMajflt"`
	TotalVmmRssKB  uint64       `json:"totalVmmRssKb"`
	Vmms           []vmmCowStat `json:"vmms"`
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
