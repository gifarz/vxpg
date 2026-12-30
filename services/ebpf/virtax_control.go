package main

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"unsafe"
)

// Exact virtax kernel module ABI v2 constants from boxd-sh/virtax (worker/kernel/src/abi.rs).
const (
	VirtaxControlDevice = "/dev/virtax-control"
	VirtaxABIParamPath  = "/sys/module/virtax_host/parameters/abi"
	VirtaxNameSize      = 64
	VirtaxMostLayers    = 64
	VirtaxPageBytes     = 4096
	VirtaxIoctlKind     = 'x'
	VirtaxABIVersion    = 2
)

// Kernel struct layouts verified against worker/kernel/src/lib.rs size assertions.
type virtaxHeldABI struct {
	InMemory uint64
	PutAway  uint64
	Room     uint64
	Layers   uint64
	Regions  uint64
}

type virtaxListedABI struct {
	Region [VirtaxNameSize]byte
	Own    [VirtaxNameSize]byte
	Memory [VirtaxNameSize]byte
	Size   uint64
	Held   uint64 // in 4 KiB pages (worker/kernel/src/control.rs: entry.held * PAGE)
	Away   uint64 // in 4 KiB pages (worker/kernel/src/control.rs: entry.away * PAGE)
	Taken  uint32
	Mapped uint32
}

type virtaxRegionsABI struct {
	Entries  uint64
	Capacity uint64
	From     uint64
	Count    uint64
	Total    uint64
}

type virtaxPagesABI struct {
	From uint64
	Size uint64
}

type virtaxHoldsABI struct {
	Layer    [VirtaxNameSize]byte
	Runs     uint64
	Capacity uint64
	Count    uint64
	Failure  uint32
	Reserved uint32
}

// Compile-time / test-time exact ABI size constants.
const (
	sizeOfVirtaxHeldABI    = unsafe.Sizeof(virtaxHeldABI{})    // must be 40
	sizeOfVirtaxListedABI  = unsafe.Sizeof(virtaxListedABI{})  // must be 224
	sizeOfVirtaxRegionsABI = unsafe.Sizeof(virtaxRegionsABI{}) // must be 40
	sizeOfVirtaxPagesABI   = unsafe.Sizeof(virtaxPagesABI{})   // must be 16
	sizeOfVirtaxHoldsABI   = unsafe.Sizeof(virtaxHoldsABI{})   // must be 96
)

// Linux _IOWR(type, nr, size) ioctl request code (asm-generic/ioctl.h).
func linuxIOWR(typ byte, nr, size uintptr) uintptr {
	return (3 << 30) | (size << 16) | (uintptr(typ) << 8) | nr
}

var (
	ioctlVirtaxHolds   = linuxIOWR(VirtaxIoctlKind, 8, sizeOfVirtaxHoldsABI)
	ioctlVirtaxHeld    = linuxIOWR(VirtaxIoctlKind, 12, sizeOfVirtaxHeldABI)
	ioctlVirtaxRegions = linuxIOWR(VirtaxIoctlKind, 16, sizeOfVirtaxRegionsABI)
)

type VirtaxKernelHeld struct {
	InMemoryBytes uint64 `json:"inMemoryBytes"`
	PutAwayBytes  uint64 `json:"putAwayBytes"`
	RoomBytes     uint64 `json:"roomBytes"`
	Layers        uint64 `json:"layers"`
	Regions       uint64 `json:"regions"`
}

type VirtaxKernelRegion struct {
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

type VirtaxControlSnapshot struct {
	Available         bool                 `json:"available"`
	Device            string               `json:"device"`
	ABIVersion        uint32               `json:"abiVersion,omitempty"`
	MostLayers        int                  `json:"mostLayers"`
	Timestamp         string               `json:"timestamp"`
	Held              *VirtaxKernelHeld    `json:"held,omitempty"`
	RegionCount       int                  `json:"regionCount"`
	TotalVirtualBytes uint64               `json:"totalVirtualBytes"`
	TotalOwnHeldBytes uint64               `json:"totalOwnHeldBytes"`
	DedupRatio        float64              `json:"dedupRatio,omitempty"`
	Regions           []VirtaxKernelRegion `json:"regions,omitempty"`
	Error             string               `json:"error,omitempty"`
}

type VirtaxPageRun struct {
	FromPage uint64 `json:"fromPage"`
	Pages    uint64 `json:"pages"`
}

type GpaRelationInput struct {
	RelOID          uint32          `json:"reloid,omitempty"`
	RelName         string          `json:"relname"`
	ResidentBuffers int             `json:"residentBuffers,omitempty"`
	GpaPages        uint64          `json:"gpaPages,omitempty"`
	GpaRuns         []VirtaxPageRun `json:"gpaRuns"`
}

type GpaAttributionRequest struct {
	MachineID        string             `json:"machineId"`
	BufferBlocksRuns []VirtaxPageRun    `json:"bufferBlocksRuns"`
	BufferDescRuns   []VirtaxPageRun    `json:"bufferDescRuns"`
	Relations        []GpaRelationInput `json:"relations,omitempty"`
}

type GpaRelationDirtyAttribution struct {
	RelOID          uint32  `json:"reloid,omitempty"`
	RelName         string  `json:"relname"`
	ResidentBuffers int     `json:"residentBuffers,omitempty"`
	TotalGpaPages   uint64  `json:"totalGpaPages"`
	DirtyPages      uint64  `json:"dirtyPages"`
	DirtyMiB        float64 `json:"dirtyMiB"`
}

type GpaAttributionResult struct {
	OK                       bool                          `json:"ok"`
	Error                    string                        `json:"error,omitempty"`
	MachineID                string                        `json:"machineId"`
	Region                   string                        `json:"region,omitempty"`
	OwnLayer                 string                        `json:"ownLayer,omitempty"`
	OwnLayerHoldsRuns        int                           `json:"ownLayerHoldsRuns"`
	OwnLayerDirtyPagesTotal  uint64                        `json:"ownLayerDirtyPagesTotal"`
	OwnLayerDirtyMiBTotal    float64                       `json:"ownLayerDirtyMiBTotal"`
	BufferBlocksTotalPages   uint64                        `json:"bufferBlocksTotalPages"`
	BufferBlocksDirtyPages   uint64                        `json:"bufferBlocksDirtyPages"`
	BufferBlocksDirtyMiB     float64                       `json:"bufferBlocksDirtyMiB"`
	BufferDescTotalPages     uint64                        `json:"bufferDescTotalPages"`
	BufferDescDirtyPages     uint64                        `json:"bufferDescDirtyPages"`
	BufferDescDirtyMiB       float64                       `json:"bufferDescDirtyMiB"`
	Relations                []GpaRelationDirtyAttribution `json:"relations,omitempty"`
}

// normalizePageRuns sorts and merges overlapping or adjacent 4 KiB page runs.
func normalizePageRuns(in []VirtaxPageRun) ([]VirtaxPageRun, uint64) {
	if len(in) == 0 {
		return nil, 0
	}
	cp := make([]VirtaxPageRun, 0, len(in))
	for _, r := range in {
		if r.Pages > 0 {
			cp = append(cp, r)
		}
	}
	if len(cp) == 0 {
		return nil, 0
	}
	sort.Slice(cp, func(i, j int) bool {
		if cp[i].FromPage != cp[j].FromPage {
			return cp[i].FromPage < cp[j].FromPage
		}
		return cp[i].Pages < cp[j].Pages
	})
	out := make([]VirtaxPageRun, 0, len(cp))
	cur := cp[0]
	for i := 1; i < len(cp); i++ {
		nxt := cp[i]
		curEnd := cur.FromPage + cur.Pages
		if nxt.FromPage <= curEnd {
			nxtEnd := nxt.FromPage + nxt.Pages
			if nxtEnd > curEnd {
				cur.Pages = nxtEnd - cur.FromPage
			}
		} else {
			out = append(out, cur)
			cur = nxt
		}
	}
	out = append(out, cur)
	var total uint64
	for _, r := range out {
		total += r.Pages
	}
	return out, total
}

// IntersectPageRuns computes the exact number of overlapping 4 KiB pages between
// two sets of half-open page intervals [FromPage, FromPage+Pages). Used to intersect
// guest PostgreSQL BufferBlocks/relation GPAs with virtax_host.ko HOLDS dirty runs.
func IntersectPageRuns(a, b []VirtaxPageRun) uint64 {
	na, _ := normalizePageRuns(a)
	nb, _ := normalizePageRuns(b)
	i, j := 0, 0
	var overlap uint64
	for i < len(na) && j < len(nb) {
		aStart, aEnd := na[i].FromPage, na[i].FromPage+na[i].Pages
		bStart, bEnd := nb[j].FromPage, nb[j].FromPage+nb[j].Pages
		lo := aStart
		if bStart > lo {
			lo = bStart
		}
		hi := aEnd
		if bEnd < hi {
			hi = bEnd
		}
		if hi > lo {
			overlap += hi - lo
		}
		if aEnd <= bEnd {
			i++
		} else {
			j++
		}
	}
	return overlap
}

func decodeFixedCString(b []byte) string {
	if idx := bytes.IndexByte(b, 0); idx >= 0 {
		return string(b[:idx])
	}
	return string(b)
}

func encodeFixedCString(s string) [VirtaxNameSize]byte {
	var out [VirtaxNameSize]byte
	n := len(s)
	if n >= VirtaxNameSize {
		n = VirtaxNameSize - 1
	}
	copy(out[:n], s[:n])
	return out
}

func writeVirtaxControlAtomic(path string, snap VirtaxControlSnapshot) error {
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
