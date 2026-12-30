//go:build linux

package main

import (
	"fmt"
	"math"
	"os"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"time"
	"unsafe"
)

func readVirtaxKernelABI() uint32 {
	b, err := os.ReadFile(VirtaxABIParamPath)
	if err != nil {
		if _, stErr := os.Stat("/sys/module/virtax_host"); stErr == nil {
			return 1
		}
		return 0
	}
	v, err := strconv.ParseUint(strings.TrimSpace(string(b)), 10, 32)
	if err != nil {
		return 0
	}
	return uint32(v)
}

func queryLayerHoldsRuns(fd uintptr, layerName string) (runs []VirtaxPageRun, totalPages uint64) {
	if layerName == "" {
		return nil, 0
	}
	capRuns := uint64(256)
	for attempt := 0; attempt < 4; attempt++ {
		buf := make([]virtaxPagesABI, capRuns)
		var arg virtaxHoldsABI
		arg.Layer = encodeFixedCString(layerName)
		arg.Runs = uint64(uintptr(unsafe.Pointer(&buf[0])))
		arg.Capacity = capRuns

		_, _, errno := syscall.Syscall(syscall.SYS_IOCTL, fd, ioctlVirtaxHolds, uintptr(unsafe.Pointer(&arg)))
		if errno == syscall.ENOSPC && arg.Count > capRuns && arg.Count <= 1<<20 {
			capRuns = arg.Count
			continue
		}
		if errno != 0 || arg.Failure != 0 {
			return nil, 0
		}
		n := arg.Count
		if n > capRuns {
			n = capRuns
		}
		out := make([]VirtaxPageRun, 0, n)
		for i := uint64(0); i < n; i++ {
			// virtax_host.ko HOLDS returns byte-aligned (from, size) runs (worker/kernel/src/pages.rs: Pages::decode).
			pages := buf[i].Size / VirtaxPageBytes
			if pages == 0 && buf[i].Size > 0 {
				pages = 1
			}
			if pages > 0 {
				out = append(out, VirtaxPageRun{
					FromPage: buf[i].From / VirtaxPageBytes,
					Pages:    pages,
				})
				totalPages += pages
			}
		}
		return out, totalPages
	}
	return nil, 0
}

func queryLayerHolds(fd uintptr, layerName string) (runsCount uint64, pagesCount uint64) {
	runs, pages := queryLayerHoldsRuns(fd, layerName)
	return uint64(len(runs)), pages
}

// AttributeMachineGpaDirtyPages queries /dev/virtax-control ABI v2 REGIONS + HOLDS
// for the specified virtax machine's own writable top memory layer and intersects its
// exact dirty 4 KiB GPA runs with guest-exported PostgreSQL BufferBlocks, BufferDescriptors,
// and per-relation GPA runs.
func AttributeMachineGpaDirtyPages(devPath string, req GpaAttributionRequest) GpaAttributionResult {
	res := GpaAttributionResult{
		OK:        false,
		MachineID: req.MachineID,
	}
	if devPath == "" {
		devPath = VirtaxControlDevice
	}
	if strings.TrimSpace(req.MachineID) == "" {
		res.Error = "machineId is required"
		return res
	}
	f, err := os.OpenFile(devPath, os.O_RDWR, 0)
	if err != nil {
		res.Error = err.Error()
		return res
	}
	defer f.Close()
	fd := f.Fd()

	const pageSize = 512
	entriesBuf := make([]virtaxListedABI, pageSize)
	var matched *VirtaxKernelRegion
	var seenCount uint64
	for {
		var regArg virtaxRegionsABI
		regArg.Entries = uint64(uintptr(unsafe.Pointer(&entriesBuf[0])))
		regArg.Capacity = pageSize
		regArg.From = seenCount
		_, _, errno := syscall.Syscall(syscall.SYS_IOCTL, fd, ioctlVirtaxRegions, uintptr(unsafe.Pointer(&regArg)))
		if errno != 0 {
			res.Error = fmt.Sprintf("ioctl REGIONS failed: %v", errno)
			return res
		}
		cnt := int(regArg.Count)
		if cnt > pageSize {
			cnt = pageSize
		}
		for i := 0; i < cnt; i++ {
			e := entriesBuf[i]
			r := VirtaxKernelRegion{
				Region:    decodeFixedCString(e.Region[:]),
				OwnLayer:  decodeFixedCString(e.Own[:]),
				Memory:    decodeFixedCString(e.Memory[:]),
				SizeBytes: e.Size,
				HeldBytes: e.Held * VirtaxPageBytes,
				AwayBytes: e.Away * VirtaxPageBytes,
				Taken:     e.Taken != 0,
				Mapped:    e.Mapped != 0,
			}
			if strings.Contains(r.Memory, req.MachineID) || strings.Contains(r.OwnLayer, req.MachineID) || strings.Contains(r.Region, req.MachineID) {
				cp := r
				matched = &cp
				break
			}
		}
		seenCount += uint64(cnt)
		if matched != nil || cnt == 0 || seenCount >= regArg.Total {
			break
		}
	}
	if matched == nil {
		res.Error = fmt.Sprintf("no /dev/virtax-control region matched machineId %q", req.MachineID)
		return res
	}

	rawRuns, totalDirtyPages := queryLayerHoldsRuns(fd, matched.OwnLayer)
	holdsRuns, normTotal := normalizePageRuns(rawRuns)
	if normTotal > 0 {
		totalDirtyPages = normTotal
	}
	_, blkTotal := normalizePageRuns(req.BufferBlocksRuns)
	_, descTotal := normalizePageRuns(req.BufferDescRuns)
	blkDirty := IntersectPageRuns(holdsRuns, req.BufferBlocksRuns)
	descDirty := IntersectPageRuns(holdsRuns, req.BufferDescRuns)

	toMiB := func(pages uint64) float64 {
		return math.Round((float64(pages*VirtaxPageBytes)/(1024.0*1024.0))*1000) / 1000
	}

	res.OK = true
	res.Region = matched.Region
	res.OwnLayer = matched.OwnLayer
	res.OwnLayerHoldsRuns = len(holdsRuns)
	res.OwnLayerDirtyPagesTotal = totalDirtyPages
	res.OwnLayerDirtyMiBTotal = toMiB(totalDirtyPages)
	res.BufferBlocksTotalPages = blkTotal
	res.BufferBlocksDirtyPages = blkDirty
	res.BufferBlocksDirtyMiB = toMiB(blkDirty)
	res.BufferDescTotalPages = descTotal
	res.BufferDescDirtyPages = descDirty
	res.BufferDescDirtyMiB = toMiB(descDirty)

	if len(req.Relations) > 0 {
		relOut := make([]GpaRelationDirtyAttribution, 0, len(req.Relations))
		for _, r := range req.Relations {
			_, rTotal := normalizePageRuns(r.GpaRuns)
			rDirty := IntersectPageRuns(holdsRuns, r.GpaRuns)
			relOut = append(relOut, GpaRelationDirtyAttribution{
				RelOID:          r.RelOID,
				RelName:         r.RelName,
				ResidentBuffers: r.ResidentBuffers,
				TotalGpaPages:   rTotal,
				DirtyPages:      rDirty,
				DirtyMiB:        toMiB(rDirty),
			})
		}
		res.Relations = relOut
	}
	return res
}

// CollectVirtaxControlSnapshot queries /dev/virtax-control directly via Linux ioctl
// (HELD, REGIONS, HOLDS — ABI v2) to obtain exact kernel-attributed CoW layer counts,
// physical RAM usage, and per-region own-layer residency from virtax_host.ko.
func CollectVirtaxControlSnapshot(devPath string) VirtaxControlSnapshot {
	if devPath == "" {
		devPath = VirtaxControlDevice
	}
	snap := VirtaxControlSnapshot{
		Available:  false,
		Device:     devPath,
		ABIVersion: readVirtaxKernelABI(),
		MostLayers: VirtaxMostLayers,
		Timestamp:  time.Now().UTC().Format(time.RFC3339Nano),
	}

	f, err := os.OpenFile(devPath, os.O_RDWR, 0)
	if err != nil {
		snap.Error = err.Error()
		return snap
	}
	defer f.Close()
	fd := f.Fd()

	// 1. HELD ioctl (_IOWR('x', 12, 40))
	var heldArg virtaxHeldABI
	if _, _, errno := syscall.Syscall(syscall.SYS_IOCTL, fd, ioctlVirtaxHeld, uintptr(unsafe.Pointer(&heldArg))); errno != 0 {
		snap.Error = fmt.Sprintf("ioctl HELD failed: %v", errno)
		return snap
	}
	snap.Available = true
	snap.Held = &VirtaxKernelHeld{
		InMemoryBytes: heldArg.InMemory,
		PutAwayBytes:  heldArg.PutAway,
		RoomBytes:     heldArg.Room,
		Layers:        heldArg.Layers,
		Regions:       heldArg.Regions,
	}

	// 2. REGIONS ioctl (_IOWR('x', 16, 40)) — available on ABI v2 (ENOTTY on ABI v1)
	const pageSize = 512
	entriesBuf := make([]virtaxListedABI, pageSize)
	regions := make([]VirtaxKernelRegion, 0, int(heldArg.Regions))

	for {
		var regArg virtaxRegionsABI
		regArg.Entries = uint64(uintptr(unsafe.Pointer(&entriesBuf[0])))
		regArg.Capacity = pageSize
		regArg.From = uint64(len(regions))

		_, _, errno := syscall.Syscall(syscall.SYS_IOCTL, fd, ioctlVirtaxRegions, uintptr(unsafe.Pointer(&regArg)))
		if errno == syscall.ENOTTY {
			break
		}
		if errno != 0 {
			snap.Error = fmt.Sprintf("ioctl REGIONS failed: %v", errno)
			break
		}
		cnt := int(regArg.Count)
		if cnt > pageSize {
			cnt = pageSize
		}
		for i := 0; i < cnt; i++ {
			e := entriesBuf[i]
			r := VirtaxKernelRegion{
				Region:    decodeFixedCString(e.Region[:]),
				OwnLayer:  decodeFixedCString(e.Own[:]),
				Memory:    decodeFixedCString(e.Memory[:]),
				SizeBytes: e.Size,
				HeldBytes: e.Held * VirtaxPageBytes,
				AwayBytes: e.Away * VirtaxPageBytes,
				Taken:     e.Taken != 0,
				Mapped:    e.Mapped != 0,
			}
			// 3. HOLDS ioctl (_IOWR('x', 8, 96)) on own layer for exact 4 KiB page runs
			if r.OwnLayer != "" && r.HeldBytes > 0 {
				runs, pages := queryLayerHolds(fd, r.OwnLayer)
				r.OwnLayerPageRuns = runs
				r.OwnLayerPages = pages
			}
			regions = append(regions, r)
		}
		if cnt == 0 || uint64(len(regions)) >= regArg.Total {
			break
		}
	}

	sort.Slice(regions, func(i, j int) bool { return regions[i].Region < regions[j].Region })
	snap.Regions = regions
	snap.RegionCount = len(regions)
	for _, r := range regions {
		snap.TotalVirtualBytes += r.SizeBytes
		snap.TotalOwnHeldBytes += r.HeldBytes
	}
	if snap.Held.InMemoryBytes > 0 && snap.TotalVirtualBytes > 0 {
		snap.DedupRatio = math.Round((float64(snap.TotalVirtualBytes)/float64(snap.Held.InMemoryBytes))*100) / 100
	}
	return snap
}
