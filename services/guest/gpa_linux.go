//go:build linux

package main

import (
	"encoding/binary"
	"fmt"
	"os"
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

func resolvePostgresPID(hintPID int, va uint64) int {
	if pidMapsContainVA(hintPID, va) {
		return hintPID
	}
	entries, err := os.ReadDir("/proc")
	if err != nil {
		return hintPID
	}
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
		if pidMapsContainVA(pid, va) {
			return pid
		}
	}
	return hintPID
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
	// Prefer the still-open backend PID (which just faulted clean read-only PTEs for every
	// resident shared buffer in vxpg_shared_buffer_vaddrs) over postmaster, falling back to
	// PostmasterPID if the backend PID is unavailable.
	hintPID := va.BackendPID
	if hintPID <= 0 || !pidMapsContainVA(hintPID, blkStart) {
		hintPID = va.PostmasterPID
	}
	pid := resolvePostgresPID(hintPID, blkStart)
	rep.ResolvedPID = pid
	f, err := os.Open(fmt.Sprintf("/proc/%d/pagemap", pid))
	if err != nil {
		rep.Error = fmt.Sprintf("open /proc/%d/pagemap: %v", pid, err)
		return rep
	}
	defer f.Close()

	blkPFNs, err := readPagemapRangePFNs(f, blkStart, va.BufferBlocks.Bytes, va.PageBytes)
	if err != nil {
		rep.Error = fmt.Sprintf("read BufferBlocks pagemap: %v", err)
		return rep
	}
	descPFNs, err := readPagemapRangePFNs(f, descStart, va.BufferDescriptors.Bytes, va.PageBytes)
	if err != nil {
		rep.Error = fmt.Sprintf("read BufferDescriptors pagemap: %v", err)
		return rep
	}
	if len(blkPFNs) == 0 {
		rep.Error = "pagemap returned 0 non-zero PFNs (CAP_SYS_ADMIN required)"
		return rep
	}

	rep.Supported = true
	rep.BufferBlocksRuns, rep.BufferBlocksPages = mergePagePFNs(blkPFNs)
	rep.BufferDescRuns, rep.BufferDescPages = mergePagePFNs(descPFNs)

	// Resolve per-relation resident shared_buffers VAs directly to guest PFNs.
	pagesPerBuf := va.BlockBytes / va.PageBytes
	if pagesPerBuf == 0 {
		pagesPerBuf = 2
	}
	rels := make([]RelationGpaSummary, 0, len(va.Relations))
	for _, r := range va.Relations {
		relPFNs := make([]uint64, 0, uint64(r.ResidentBuffers)*pagesPerBuf)
		for _, run := range r.BufferRuns {
			if run[0] < 0 || run[1] <= 0 {
				continue
			}
			vaOff := blkStart + uint64(run[0])*va.BlockBytes
			byteLen := uint64(run[1]) * va.BlockBytes
			p, rErr := readPagemapRangePFNs(f, vaOff, byteLen, va.PageBytes)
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
