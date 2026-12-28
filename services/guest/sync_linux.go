//go:build linux

package main

import "syscall"

// syncFilesystem flushes kernel ext4 delayed-allocation page cache buffers
// (postgresql.conf, pg_hba.conf, postgresql.auto.conf) before VirtaX Point capture
// so cold disk-only PITR boots never read un-fsynced NUL bytes.
func syncFilesystem() {
	syscall.Sync()
}
