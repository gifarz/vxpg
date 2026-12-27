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

func queryLayerHolds(fd uintptr, layerName string) (runsCount uint64, pagesCount uint64) {
	if layerName == "" {
		return 0, 0
	}
	capRuns := uint64(256)
	for attempt := 0; attempt < 3; attempt++ {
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
			return 0, 0
		}
		n := arg.Count
		if n > capRuns {
			n = capRuns
		}
		var totalPages uint64
		for i := uint64(0); i < n; i++ {
			totalPages += buf[i].Size
		}
		return n, totalPages
	}
	return 0, 0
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
