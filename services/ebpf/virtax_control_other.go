//go:build !linux

package main

import "time"

func CollectVirtaxControlSnapshot(devPath string) VirtaxControlSnapshot {
	if devPath == "" {
		devPath = VirtaxControlDevice
	}
	return VirtaxControlSnapshot{
		Available:  false,
		Device:     devPath,
		MostLayers: VirtaxMostLayers,
		Timestamp:  time.Now().UTC().Format(time.RFC3339Nano),
		Error:      "unsupported OS (requires Linux /dev/virtax-control)",
	}
}
