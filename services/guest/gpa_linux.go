//go:build linux

package main

import (
	"encoding/binary"
	"fmt"
	"os"
	"sort"
	"strconv"
	"strings"
)

const (
	pagemapPresentMask uint64 = 1 << 63
	pagemapPfnMask     uint64 = (uint64(1) << 55) - 1
)

func pidMapsContainVA(pid int, va uint64) bool {
	if pid <= 0 {
		return false
	}
	raw, err := os.ReadFile(fmt.Sprintf("/proc/%d/maps", pid))
	if err != nil {
		return false
	}
	for _, line := range strings.Split(string(raw), "\n") {
		fields := strings.Fields(line)
		if len(fields) == 0 {
			continue
		}
		parts := strings.SplitN(fields[0], "-", 2)
		if len(parts) != 2 {
			continue
		}
		lo, err1 := strconv.ParseUint(parts[0], 16, 64)
		hi, err2 := strconv.ParseUint(parts[1], 16, 64)
		if err1 == nil && err2 == nil && va >= lo && va < hi {
			return true
		}
	}
	return false
}

func pidStatusMatchesInnerPID(rootPID, targetInnerPID int) bool {
	if rootPID <= 0 || targetInnerPID <= 0 {
		return false
	}
	raw, err := os.ReadFile(fmt.Sprintf("/proc/%d/status", rootPID))
	if err != nil {
		return false
	}
	nsPids := parseNSpidsFromStatus(string(raw))
	return len(nsPids) > 0 && nsPids[len(nsPids)-1] == targetInnerPID
}

// candidatePostgresPIDs returns root-namespace postgres PIDs whose /proc/<pid>/maps contain va,
// prioritizing exact matches for backendPID (including across container PID namespaces via NSpid),
// followed by other postgres processes sorted descending by PID so active backends/bgwriter are
// probed ahead of a clean-restarted postmaster whose BufferBlocks PTEs may never have been faulted.
func candidatePostgresPIDs(backendPID, postmasterPID int, va uint64) (exactBackend []int, others []int) {
	seen := make(map[int]bool)
	entries, err := os.ReadDir("/proc")
	if err == nil {
		for _, e := range entries {
			if !e.IsDir() {
				continue
			}
			pid, err := strconv.Atoi(e.Name())
			if err != nil || pid <= 1 {
				continue
			}
			comm, err := os.ReadFile(fmt.Sprintf("/proc/%d/comm", pid))
			if err != nil {
				continue
			}
			if !strings.HasPrefix(strings.TrimSpace(string(comm)), "postgres") {
				continue
			}
			if !pidMapsContainVA(pid, va) {
				continue
			}
			seen[pid] = true
			if backendPID > 0 && (pid == backendPID || pidStatusMatchesInnerPID(pid, backendPID)) {
				exactBackend = append(exactBackend, pid)
			} else {
				others = append(others, pid)
			}
		}
	}
	sort.Slice(exactBackend, func(i, j int) bool { return exactBackend[i] > exactBackend[j] })
	sort.Slice(others, func(i, j int) bool { return others[i] > others[j] })
	if backendPID > 0 && !seen[backendPID] && pidMapsContainVA(backendPID, va) {
		exactBackend = append([]int{backendPID}, exactBackend...)
		seen[backendPID] = true
	}
	if postmasterPID > 0 && !seen[postmasterPID] && pidMapsContainVA(postmasterPID, va) {
		others = append(others, postmasterPID)
	}
	return exactBackend, others
}

func readPagemapRangePFNs(f *os.File, vaStart, lengthBytes, pageBytes uint64) ([]uint64, error) {
	if lengthBytes == 0 || pageBytes == 0 {
		return nil, nil
	}
	alignedStart := vaStart &^ (pageBytes - 1)
	alignedEnd := (vaStart + lengthBytes + pageBytes - 1) &^ (pageBytes - 1)
	totalPages := (alignedEnd - alignedStart) / pageBytes
	startVPN := alignedStart / pageBytes

	const chunkPages = 1024
	rawBuf := make([]byte, chunkPages*8)
	pfns := make([]uint64, 0, totalPages)

	var done uint64
	for done < totalPages {
		n := totalPages - done
		if n > chunkPages {
			n = chunkPages
		}
		off := int64((startVPN + done) * 8)
		wantBytes := int(n * 8)
		got, err := f.ReadAt(rawBuf[:wantBytes], off)
		if got <= 0 && err != nil {
			return pfns, err
		}
		entries := got / 8
		for i := 0; i < entries; i++ {
			v := binary.LittleEndian.Uint64(rawBuf[i*8 : i*8+8])
			if (v & pagemapPresentMask) != 0 {
				pfn := v & pagemapPfnMask
				if pfn != 0 {
					pfns = append(pfns, pfn)
				}
			}
		}
		done += uint64(entries)
		if entries == 0 {
			break
		}
	}
	return pfns, nil
}

func resolveSharedBufferGPAsOS(va *pgSharedBufferVaddrs, blkStart, descStart uint64) *SharedBufferGpaReport {
	rep := &SharedBufferGpaReport{
		Supported:     false,
		PostmasterPID: va.PostmasterPID,
		PageBytes:     va.PageBytes,
		BlockBytes:    va.BlockBytes,
		NBuffers:      va.NBuffers,
	}
	pagesPerBuf := va.BlockBytes / va.PageBytes
	if pagesPerBuf == 0 {
		pagesPerBuf = 2
	}
	var expectedRelPages uint64
	for _, r := range va.Relations {
		if r.ResidentBuffers > 0 {
			expectedRelPages += uint64(r.ResidentBuffers) * pagesPerBuf
		}
	}

	// Prefer the still-open backend PID (matched directly or across container PID namespaces via
	// /proc/<pid>/status NSpid), which just faulted clean read-only PTEs for every resident shared
	// buffer in vxpg_shared_buffer_vaddrs(). If needed, probe remaining postgres processes sorted
	// descending by PID so we never get stuck on a clean-restarted postmaster with 0 faulted PTEs.
	exact, others := candidatePostgresPIDs(va.BackendPID, va.PostmasterPID, blkStart)
	ordered := make([]int, 0, len(exact)+len(others))
	ordered = append(ordered, exact...)
	ordered = append(ordered, others...)
	if len(ordered) == 0 {
		fallback := va.BackendPID
		if fallback <= 0 {
			fallback = va.PostmasterPID
		}
		if fallback > 0 {
			ordered = append(ordered, fallback)
		}
	}

	var bestPID int
	var bestFile *os.File
	var bestBlkPFNs []uint64
	var bestDescPFNs []uint64
	var lastPID int
	var lastErr error

	defer func() {
		if bestFile != nil {
			_ = bestFile.Close()
		}
	}()

	for idx, candPID := range ordered {
		lastPID = candPID
		f, err := os.Open(fmt.Sprintf("/proc/%d/pagemap", candPID))
		if err != nil {
			lastErr = err
			continue
		}
		blkPFNs, err := readPagemapRangePFNs(f, blkStart, va.BufferBlocks.Bytes, va.PageBytes)
		if err != nil {
			lastErr = err
			_ = f.Close()
			continue
		}
		descPFNs, err := readPagemapRangePFNs(f, descStart, va.BufferDescriptors.Bytes, va.PageBytes)
		if err != nil {
			lastErr = err
			_ = f.Close()
			continue
		}
		if len(blkPFNs) > len(bestBlkPFNs) {
			if bestFile != nil {
				_ = bestFile.Close()
			}
			bestPID = candPID
			bestFile = f
			bestBlkPFNs = blkPFNs
			bestDescPFNs = descPFNs
		} else {
			_ = f.Close()
		}
		// Exact backend match with present PFNs already faulted every resident BufferBlock PTE.
		if idx < len(exact) && len(bestBlkPFNs) > 0 {
			break
		}
		if expectedRelPages > 0 && uint64(len(bestBlkPFNs)) >= expectedRelPages {
			break
		}
	}

	if bestPID == 0 {
		bestPID = lastPID
	}
	rep.ResolvedPID = bestPID
	if bestFile == nil || len(bestBlkPFNs) == 0 {
		if lastErr != nil {
			rep.Error = fmt.Sprintf("read pagemap across %d candidates (backend=%d postmaster=%d last=%d): %v", len(ordered), va.BackendPID, va.PostmasterPID, lastPID, lastErr)
		} else {
			rep.Error = fmt.Sprintf("pagemap returned 0 non-zero PFNs across %d candidates (backend=%d postmaster=%d exact=%v last=%d; CAP_SYS_ADMIN required)", len(ordered), va.BackendPID, va.PostmasterPID, exact, lastPID)
		}
		return rep
	}

	rep.Supported = true
	rep.BufferBlocksRuns, rep.BufferBlocksPages = mergePagePFNs(bestBlkPFNs)
	rep.BufferDescRuns, rep.BufferDescPages = mergePagePFNs(bestDescPFNs)

	// Resolve per-relation resident shared_buffers VAs directly to guest PFNs.
	rels := make([]RelationGpaSummary, 0, len(va.Relations))
	for _, r := range va.Relations {
		relPFNs := make([]uint64, 0, uint64(r.ResidentBuffers)*pagesPerBuf)
		for _, run := range r.BufferRuns {
			if run[0] < 0 || run[1] <= 0 {
				continue
			}
			vaOff := blkStart + uint64(run[0])*va.BlockBytes
			byteLen := uint64(run[1]) * va.BlockBytes
			p, rErr := readPagemapRangePFNs(bestFile, vaOff, byteLen, va.PageBytes)
			if rErr == nil && len(p) > 0 {
				relPFNs = append(relPFNs, p...)
			}
		}
		gpaRuns, gpaPages := mergePagePFNs(relPFNs)
		rels = append(rels, RelationGpaSummary{
			RelOID:          r.RelOID,
			RelName:         r.RelName,
			ResidentBuffers: r.ResidentBuffers,
			GpaPages:        gpaPages,
			GpaRuns:         gpaRuns,
		})
	}
	rep.Relations = rels
	return rep
}
