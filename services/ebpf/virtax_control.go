package main

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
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
