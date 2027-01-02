package main

import (
	"context"
	"encoding/json"
	"fmt"
	"sort"
	"strconv"
	"strings"
)

// GpaPageRun is a contiguous sorted run of guest physical 4 KiB page frame numbers (PFNs).
type GpaPageRun struct {
	FromPage uint64 `json:"fromPage"`
	Pages    uint64 `json:"pages"`
}

type RelationGpaSummary struct {
	RelOID          uint32       `json:"reloid"`
	RelName         string       `json:"relname"`
	ResidentBuffers int          `json:"residentBuffers"`
	GpaPages        uint64       `json:"gpaPages"`
	GpaRuns         []GpaPageRun `json:"gpaRuns"`
}

type SharedBufferGpaReport struct {
	Supported         bool                 `json:"supported"`
	Error             string               `json:"error,omitempty"`
	PostmasterPID     int                  `json:"postmasterPid,omitempty"`
	ResolvedPID       int                  `json:"resolvedPid,omitempty"`
	PageBytes         uint64               `json:"pageBytes,omitempty"`
	BlockBytes        uint64               `json:"blockBytes,omitempty"`
	NBuffers          int                  `json:"nBuffers,omitempty"`
	BufferBlocksPages uint64               `json:"bufferBlocksPages,omitempty"`
	BufferBlocksRuns  []GpaPageRun         `json:"bufferBlocksRuns,omitempty"`
	BufferDescPages   uint64               `json:"bufferDescPages,omitempty"`
	BufferDescRuns    []GpaPageRun         `json:"bufferDescRuns,omitempty"`
	Relations         []RelationGpaSummary `json:"relations,omitempty"`
}

type pgVaddrRange struct {
	VaStartHex string `json:"vaStartHex"`
	Bytes      uint64 `json:"bytes"`
}

type pgRelationVaddrs struct {
	RelOID          uint32   `json:"reloid"`
	RelName         string   `json:"relname"`
	ResidentBuffers int      `json:"residentBuffers"`
	BufferRuns      [][2]int `json:"bufferRuns"`
}

type pgSharedBufferVaddrs struct {
	PostmasterPID     int                `json:"postmasterPid"`
	BackendPID        int                `json:"backendPid"`
	PageBytes         uint64             `json:"pageBytes"`
	BlockBytes        uint64             `json:"blockBytes"`
	NBuffers          int                `json:"nBuffers"`
	BufferBlocks      pgVaddrRange       `json:"bufferBlocks"`
	BufferDescriptors pgVaddrRange       `json:"bufferDescriptors"`
	Relations         []pgRelationVaddrs `json:"relations"`
}

func parseHexUint64(s string) (uint64, error) {
	trimmed := strings.TrimSpace(strings.TrimPrefix(strings.TrimPrefix(strings.TrimSpace(s), "0x"), "0X"))
	return strconv.ParseUint(trimmed, 16, 64)
}

// parseNSpidsFromStatus parses the Linux /proc/<pid>/status "NSpid:" line, returning
// the process's PID from outermost (root) namespace to innermost (container) namespace.
func parseNSpidsFromStatus(statusText string) []int {
	for _, line := range strings.Split(statusText, "\n") {
		if !strings.HasPrefix(line, "NSpid:") {
			continue
		}
		fields := strings.Fields(strings.TrimPrefix(line, "NSpid:"))
		out := make([]int, 0, len(fields))
		for _, f := range fields {
			if v, err := strconv.Atoi(f); err == nil && v > 0 {
				out = append(out, v)
			}
		}
		return out
	}
	return nil
}

// mergePagePFNs deduplicates, sorts, and merges contiguous 4 KiB PFNs into compact runs.
func mergePagePFNs(pfns []uint64) ([]GpaPageRun, uint64) {
	if len(pfns) == 0 {
		return nil, 0
	}
	cp := make([]uint64, 0, len(pfns))
	for _, p := range pfns {
		if p != 0 {
			cp = append(cp, p)
		}
	}
	if len(cp) == 0 {
		return nil, 0
	}
	sort.Slice(cp, func(i, j int) bool { return cp[i] < cp[j] })
	runs := make([]GpaPageRun, 0, 64)
	curStart := cp[0]
	curLen := uint64(1)
	var uniqueTotal uint64 = 1
	for i := 1; i < len(cp); i++ {
		p := cp[i]
		if p == curStart+curLen-1 {
			continue // duplicate PFN
		}
		uniqueTotal++
		if p == curStart+curLen {
			curLen++
		} else {
			runs = append(runs, GpaPageRun{FromPage: curStart, Pages: curLen})
			curStart = p
			curLen = 1
		}
	}
	runs = append(runs, GpaPageRun{FromPage: curStart, Pages: curLen})
	return runs, uniqueTotal
}

// readSharedBufferGPAs queries vxpg_shared_buffer_vaddrs() and resolves virtual addresses
// to guest physical 4 KiB PFNs via root /proc/<pid>/pagemap inside the guest microVM.
func readSharedBufferGPAs(ctx context.Context, password, database string) *SharedBufferGpaReport {
	if database == "" {
		database = "postgres"
	}
	rep := &SharedBufferGpaReport{Supported: false}
	conn, err := connectPG(ctx, password, database)
	if err != nil {
		rep.Error = fmt.Sprintf("connect pg: %v", err)
		return rep
	}
	defer conn.Close(ctx)

	var installed bool
	if err := conn.QueryRow(ctx, "SELECT to_regproc('vxpg_shared_buffer_vaddrs') IS NOT NULL").Scan(&installed); err != nil || !installed {
		rep.Error = "vxpg_shared_buffer_vaddrs not installed"
		return rep
	}
	var raw string
	if err := conn.QueryRow(ctx, "SELECT vxpg_shared_buffer_vaddrs()::text").Scan(&raw); err != nil {
		rep.Error = fmt.Sprintf("vxpg_shared_buffer_vaddrs: %v", err)
		return rep
	}
	var va pgSharedBufferVaddrs
	if err := json.Unmarshal([]byte(raw), &va); err != nil {
		rep.Error = fmt.Sprintf("decode vaddrs: %v", err)
		return rep
	}
	if va.PageBytes == 0 {
		va.PageBytes = 4096
	}
	if va.BlockBytes == 0 {
		va.BlockBytes = 8192
	}
	blkStart, err1 := parseHexUint64(va.BufferBlocks.VaStartHex)
	descStart, err2 := parseHexUint64(va.BufferDescriptors.VaStartHex)
	if err1 != nil || err2 != nil || blkStart == 0 || descStart == 0 {
		rep.Error = "invalid shared buffer virtual addresses"
		return rep
	}
	return resolveSharedBufferGPAsOS(&va, blkStart, descStart)
}
