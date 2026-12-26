//go:build !linux

package main

import (
	"fmt"
	"os"
)

func main() {
	fmt.Fprintln(os.Stderr, "vxpg-tap-probe requires Linux (kernel >= 6.6 with TCX eBPF support)")
	os.Exit(1)
}
