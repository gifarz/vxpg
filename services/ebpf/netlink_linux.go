//go:build linux

package main

import (
	"context"
	"encoding/binary"
	"log"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/unix"
)

// runNetlinkLinkWatcher subscribes directly to Linux NETLINK_ROUTE (RTMGRP_LINK)
// so newly created virtax microVM TAP interfaces are attached with vxpg_tcx_ingress
// + vxpg_tcx_egress at link.Head() in <1 ms (eliminating the 250 ms sysfs polling race).
func (d *probeDaemon) runNetlinkLinkWatcher(ctx context.Context) {
	fd, err := unix.Socket(unix.AF_NETLINK, unix.SOCK_RAW|unix.SOCK_CLOEXEC, unix.NETLINK_ROUTE)
	if err != nil {
		log.Printf("vxpg-tap-probe: netlink socket failed (%v); falling back to periodic sync", err)
		return
	}
	defer unix.Close(fd)

	sa := &unix.SockaddrNetlink{
		Family: unix.AF_NETLINK,
		Groups: unix.RTMGRP_LINK,
	}
	if err := unix.Bind(fd, sa); err != nil {
		log.Printf("vxpg-tap-probe: netlink bind failed (%v); falling back to periodic sync", err)
		return
	}

	// Ensure Recvfrom unblocks cleanly on ctx cancellation.
	tv := unix.Timeval{Sec: 0, Usec: 250_000}
	_ = unix.SetsockoptTimeval(fd, unix.SOL_SOCKET, unix.SO_RCVTIMEO, &tv)

	d.mu.Lock()
	d.netlinkActive = true
	d.mu.Unlock()
	log.Printf("vxpg-tap-probe: Netlink RTM_NEWLINK/RTM_DELLINK watcher active (0 ms attach race)")

	buf := make([]byte, 64*1024)
	for {
		select {
		case <-ctx.Done():
			return
		default:
		}

		n, _, err := unix.Recvfrom(fd, buf, 0)
		if err != nil {
			if err == unix.EAGAIN || err == unix.EWOULDBLOCK || err == unix.EINTR {
				continue
			}
			log.Printf("vxpg-tap-probe: netlink recv error: %v", err)
			time.Sleep(100 * time.Millisecond)
			continue
		}
		if n <= 0 {
			continue
		}

		msgs, err := syscall.ParseNetlinkMessage(buf[:n])
		if err != nil {
			continue
		}
		for _, m := range msgs {
			if m.Header.Type != unix.RTM_NEWLINK && m.Header.Type != unix.RTM_DELLINK {
				continue
			}
			if len(m.Data) < unix.SizeofIfInfomsg {
				continue
			}
			t0 := time.Now()
			ifi := (*unix.IfInfomsg)(unsafe.Pointer(&m.Data[0]))
			ifindex := uint32(ifi.Index)
			ifname := parseIflaIfname(m.Data[unix.SizeofIfInfomsg:])
			if ifindex == 0 {
				continue
			}

			d.mu.Lock()
			d.netlinkEventsHandled++
			d.mu.Unlock()

			if m.Header.Type == unix.RTM_DELLINK {
				d.detachInterfaceByIndex(ifindex)
			} else if ifname != "" && d.isCandidateInterfaceName(ifname) {
				if attached := d.attachInterfaceByIndex(ifindex, ifname); attached {
					us := uint64(time.Since(t0).Microseconds())
					d.mu.Lock()
					d.netlinkAttachments++
					d.netlinkLastAttachUs = us
					d.mu.Unlock()
				}
			}
		}
	}
}

func parseIflaIfname(attrBytes []byte) string {
	for len(attrBytes) >= 4 {
		rtaLen := int(binary.NativeEndian.Uint16(attrBytes[0:2]))
		rtaType := binary.NativeEndian.Uint16(attrBytes[2:4])
		if rtaLen < 4 || rtaLen > len(attrBytes) {
			break
		}
		if rtaType == unix.IFLA_IFNAME {
			raw := attrBytes[4:rtaLen]
			for len(raw) > 0 && raw[len(raw)-1] == 0 {
				raw = raw[:len(raw)-1]
			}
			return string(raw)
		}
		aligned := (rtaLen + 3) &^ 3
		if aligned >= len(attrBytes) {
			break
		}
		attrBytes = attrBytes[aligned:]
	}
	return ""
}
