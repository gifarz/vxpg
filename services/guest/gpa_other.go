//go:build !linux

package main

func resolveSharedBufferGPAsOS(va *pgSharedBufferVaddrs, _ uint64, _ uint64) *SharedBufferGpaReport {
	return &SharedBufferGpaReport{
		Supported:     false,
		Error:         "pagemap GPA resolution requires Linux",
		PostmasterPID: va.PostmasterPID,
		PageBytes:     va.PageBytes,
		BlockBytes:    va.BlockBytes,
		NBuffers:      va.NBuffers,
	}
}
