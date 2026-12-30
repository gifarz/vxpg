//go:build linux

package main

import (
	"bytes"
	"context"
	"crypto/subtle"
	"encoding/binary"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/cilium/ebpf"
	"github.com/cilium/ebpf/link"
	"github.com/cilium/ebpf/ringbuf"
	"github.com/cilium/ebpf/rlimit"
	"golang.org/x/sys/unix"
)

type attachedIface struct {
	ifindex uint32
	ifname  string
	ingress link.Link
	egress  link.Link
}

type whoIsBinding struct {
	MachineID   string
	MachineName string
	UpdatedAt   time.Time
}

type armedServerInfo struct {
	Branch          string
	ServerMachineID string
	ServerIP        uint32
	ServerPort      uint16
	ServerMAC       [6]byte
}

type probeDaemon struct {
	mu                   sync.Mutex
	coll                 *ebpf.Collection
	tapMap               *ebpf.Map
	tapMacMap            *ebpf.Map
	policyMap            *ebpf.Map
	conntrackMap         *ebpf.Map
	hibConnsMap          *ebpf.Map
	hibConns6Map         *ebpf.Map
	hibServersMap        *ebpf.Map
	hibWakeRing          *ebpf.Map
	ingressProg          *ebpf.Program
	egressProg           *ebpf.Program
	hibGateProg          *ebpf.Program
	hibGateLinks         map[uint32]link.Link
	hibRingReader        *ringbuf.Reader
	hibWakeEvents        []HibWakeEventRecord
	hibWakeEventsTotal   uint64
	hibWakeSubs          map[chan HibWakeEventRecord]struct{}
	armedServers         map[HibServerKey]string      // HibServerKey -> branchName
	armedServerMeta      map[string]armedServerInfo   // branchName -> server TAP/MAC metadata for zero-RTO replay
	wakePacketBuffer     map[string][][]byte          // branchName -> captured raw waking L2 frames
	wakePacketsCaptured  uint64
	wakeCapturedBytes    uint64
	wakePacketsReplayed  uint64
	branchHashToName     map[uint32]string            // branchHash -> branchName
	attached             map[uint32]*attachedIface
	policies             map[uint32]TapPolicy
	pendingPolicies      map[string]TapPolicy // machineId -> desired policy (persists across live move / arrival!)
	ipBindings           map[string]whoIsBinding
	machineToIP          map[string]string
	defaultPolicy        uint32
	retired              TapStats
	totalIfacesSeen      int
	netlinkActive        bool
	netlinkEventsHandled uint64
	netlinkAttachments   uint64
	netlinkLastAttachUs  uint64
	pinnedPath           string
	statsFile            string
	ctrlFile             string
	prefixes             []string
	explicitIfs          []string
	lastSnapshot         TapProbeSnapshot
}

func monotonicNowNs() uint64 {
	var ts unix.Timespec
	if err := unix.ClockGettime(unix.CLOCK_MONOTONIC, &ts); err != nil {
		return 0
	}
	return uint64(ts.Sec)*1e9 + uint64(ts.Nsec)
}

func (d *probeDaemon) applyPolicyLocked(ifindex uint32, pol TapPolicy) error {
	if d.policyMap == nil {
		return errors.New("tap_policy map not loaded")
	}
	if pol.Mode == PolicyModeObserve {
		_ = d.policyMap.Delete(ifindex)
		delete(d.policies, ifindex)
		return nil
	}
	if pol.AllowedPort == 0 {
		pol.AllowedPort = 5432
	}
	if err := d.policyMap.Put(ifindex, pol); err != nil {
		return err
	}
	d.policies[ifindex] = pol
	return nil
}

func (d *probeDaemon) isCandidateInterfaceName(name string) bool {
	if name == "" {
		return false
	}
	for _, exp := range d.explicitIfs {
		if strings.TrimSpace(exp) == name {
			return true
		}
	}
	for _, bad := range excludedPrefixes {
		if name == bad || strings.HasPrefix(name, bad) {
			return false
		}
	}
	if _, err := os.Stat(filepath.Join("/sys/class/net", name, "tun_flags")); err == nil {
		return true
	}
	for _, p := range d.prefixes {
		p = strings.TrimSpace(p)
		if p != "" && strings.HasPrefix(name, p) {
			return true
		}
	}
	return false
}

func (d *probeDaemon) attachInterfaceByIndex(idx uint32, name string) bool {
	numCPU, err := ebpf.PossibleCPU()
	if err != nil || numCPU <= 0 {
		numCPU = 1
	}

	d.mu.Lock()
	defer d.mu.Unlock()

	if _, exists := d.attached[idx]; exists {
		return false
	}
	inLink, err := link.AttachTCX(link.TCXOptions{
		Interface: int(idx),
		Program:   d.ingressProg,
		Attach:    ebpf.AttachTCXIngress,
		Anchor:    link.Head(),
	})
	if err != nil {
		log.Printf("vxpg-tap-probe: attach tcx/ingress on %s (ifindex=%d): %v", name, idx, err)
		return false
	}
	egLink, err := link.AttachTCX(link.TCXOptions{
		Interface: int(idx),
		Program:   d.egressProg,
		Attach:    ebpf.AttachTCXEgress,
		Anchor:    link.Head(),
	})
	if err != nil {
		_ = inLink.Close()
		log.Printf("vxpg-tap-probe: attach tcx/egress on %s (ifindex=%d): %v", name, idx, err)
		return false
	}
	zeros := make([]TapStats, numCPU)
	_ = d.tapMap.Update(idx, zeros, ebpf.UpdateNoExist)
	if d.defaultPolicy == PolicyModePgOnlyEgress && IsVmTapInterface(name) {
		_ = d.applyPolicyLocked(idx, TapPolicy{Mode: PolicyModePgOnlyEgress, AllowedPort: 5432})
	}
	d.attached[idx] = &attachedIface{
		ifindex: idx,
		ifname:  name,
		ingress: inLink,
		egress:  egLink,
	}
	d.totalIfacesSeen++
	log.Printf("vxpg-tap-probe: attached TCX ingress+egress on %s (ifindex=%d, policy=%s)", name, idx, PolicyModeName(d.defaultPolicy))
	return true
}

func (d *probeDaemon) detachInterfaceByIndex(idx uint32) {
	numCPU, err := ebpf.PossibleCPU()
	if err != nil || numCPU <= 0 {
		numCPU = 1
	}

	d.mu.Lock()
	defer d.mu.Unlock()
	d.detachInterfaceLocked(idx, numCPU)
}

func (d *probeDaemon) detachInterfaceLocked(idx uint32, numCPU int) {
	att, ok := d.attached[idx]
	if !ok {
		return
	}
	perCPU := make([]TapStats, numCPU)
	if err := d.tapMap.Lookup(idx, &perCPU); err == nil {
		agg := AggregatePerCPU(perCPU)
		d.retired.PgRxBytes += agg.PgRxBytes
		d.retired.PgTxBytes += agg.PgTxBytes
		d.retired.PgPackets += agg.PgPackets
		d.retired.PgTcpRstCount += agg.PgTcpRstCount
		d.retired.AllTcpRxBytes += agg.AllTcpRxBytes
		d.retired.AllTcpTxBytes += agg.AllTcpTxBytes
		d.retired.AllTcpPackets += agg.AllTcpPackets
		d.retired.AllTcpRstCount += agg.AllTcpRstCount
		d.retired.Ipv6TcpPackets += agg.Ipv6TcpPackets
		d.retired.PolicyDroppedPackets += agg.PolicyDroppedPackets
		d.retired.PolicyDroppedBytes += agg.PolicyDroppedBytes
		d.retired.PolicyDroppedNonTcp += agg.PolicyDroppedNonTcp
		d.retired.PolicyDroppedFrag += agg.PolicyDroppedFrag
		d.retired.PolicyDroppedSpoof += agg.PolicyDroppedSpoof
		d.retired.PolicyDroppedConntrack += agg.PolicyDroppedConntrack
		if agg.LastPgNs > d.retired.LastPgNs {
			d.retired.LastPgNs = agg.LastPgNs
		}
	}
	_ = d.tapMap.Delete(idx)
	if d.policyMap != nil {
		_ = d.policyMap.Delete(idx)
	}
	delete(d.policies, idx)
	_ = att.ingress.Close()
	_ = att.egress.Close()
	delete(d.attached, idx)
	log.Printf("vxpg-tap-probe: detached disappeared interface %s (ifindex=%d)", att.ifname, idx)
}

func (d *probeDaemon) runHibernateWakeRingReader(ctx context.Context) {
	if d.hibWakeRing == nil {
		return
	}
	rd, err := ringbuf.NewReader(d.hibWakeRing)
	if err != nil {
		log.Printf("vxpg-tap-probe: ringbuf reader init failed: %v", err)
		return
	}
	d.mu.Lock()
	d.hibRingReader = rd
	d.mu.Unlock()
	defer rd.Close()

	go func() {
		<-ctx.Done()
		_ = rd.Close()
	}()

	for {
		rec, err := rd.Read()
		if err != nil {
			if errors.Is(err, ringbuf.ErrClosed) {
				return
			}
			continue
		}
		var ev HibWakeEvent
		if err := binary.Read(bytes.NewReader(rec.RawSample), binary.NativeEndian, &ev); err != nil {
			continue
		}
		d.mu.Lock()
		branchName := d.branchHashToName[ev.BranchHash]
		if branchName == "" && ev.AddrFamily != 6 {
			for sk, bn := range d.armedServers {
				if sk.ServerIP == ev.ServerIP && sk.ServerPort == ev.ServerPort {
					branchName = bn
					break
				}
			}
		}
		af := ev.AddrFamily
		if af == 0 {
			af = 4
		}
		clientIPStr := FormatIPv4FromBPF(ev.ClientIP)
		serverIPStr := FormatIPv4FromBPF(ev.ServerIP)
		if af == 6 {
			clientIPStr = FormatIPv6FromBPF(ev.ClientIP6)
			serverIPStr = FormatIPv6FromBPF(ev.ServerIP6)
		}
		entry := HibWakeEventRecord{
			At:            time.Now().UTC().Format(time.RFC3339Nano),
			KtimeNs:       ev.KtimeNs,
			Branch:        branchName,
			AddrFamily:    af,
			BurstSeq:      ev.BurstSeq,
			ClientIP:      clientIPStr,
			ServerIP:      serverIPStr,
			ClientPort:    Ntohs16(ev.ClientPort),
			ServerPort:    Ntohs16(ev.ServerPort),
			PayloadLen:    ev.PayloadLen,
			BranchHash:    ev.BranchHash,
			IfIndex:       ev.IfIndex,
			CapturedBytes: ev.PktLen,
		}
		minLen := uint32(54)
		if af == 6 {
			minLen = 74
		}
		if ev.PktLen >= minLen && ev.PktLen <= 1514 && branchName != "" {
			rawCopy := make([]byte, ev.PktLen)
			copy(rawCopy, ev.PktData[:ev.PktLen])
			buf := d.wakePacketBuffer[branchName]
			if len(buf) < MaxWakeBurstFrames {
				d.wakePacketBuffer[branchName] = append(buf, rawCopy)
			}
			d.wakePacketsCaptured++
			d.wakeCapturedBytes += uint64(ev.PktLen)
		}
		d.hibWakeEventsTotal++
		d.hibWakeEvents = append(d.hibWakeEvents, entry)
		if len(d.hibWakeEvents) > 100 {
			d.hibWakeEvents = d.hibWakeEvents[len(d.hibWakeEvents)-100:]
		}
		for ch := range d.hibWakeSubs {
			select {
			case ch <- entry:
			default:
			}
		}
		d.mu.Unlock()
		log.Printf("vxpg-tap-probe: ringbuf wake_event af=ipv%d seq=%d branch=%q %s:%d -> %s:%d payload=%dB captured=%dB branchHash=%#x",
			entry.AddrFamily, entry.BurstSeq, entry.Branch, entry.ClientIP, entry.ClientPort, entry.ServerIP, entry.ServerPort, entry.PayloadLen, entry.CapturedBytes, entry.BranchHash)
	}
}

func (d *probeDaemon) lookupServerMACLocked(machineID, guestIP string) [6]byte {
	var zero [6]byte
	if d.tapMacMap == nil {
		return zero
	}
	for _, ifc := range d.lastSnapshot.Interfaces {
		if (machineID != "" && ifc.MachineID == machineID) || (guestIP != "" && ifc.GuestIP == guestIP) {
			var mac64 uint64
			if err := d.tapMacMap.Lookup(ifc.IfIndex, &mac64); err == nil && mac64 != 0 {
				var buf [8]byte
				binary.NativeEndian.PutUint64(buf[:], mac64)
				var mac [6]byte
				copy(mac[:], buf[:6])
				return mac
			}
		}
	}
	return zero
}

func injectRawL2Frame(ifindex uint32, frame []byte) error {
	proto := FrameEtherType(frame)
	if proto != 0x0800 && proto != 0x86DD {
		return fmt.Errorf("unsupported EtherType 0x%04x for AF_PACKET wake replay", proto)
	}
	fd, err := unix.Socket(unix.AF_PACKET, unix.SOCK_RAW, int(Htons16(proto)))
	if err != nil {
		return err
	}
	defer unix.Close(fd)
	addr := &unix.SockaddrLinklayer{
		Protocol: Htons16(proto),
		Ifindex:  int(ifindex),
	}
	return unix.Sendto(fd, frame, 0, addr)
}

func fnv32aBranchHash(s string) uint32 {
	var h uint32 = 2166136261
	for i := 0; i < len(s); i++ {
		h ^= uint32(s[i])
		h *= 16777619
	}
	if h == 0 {
		return 1
	}
	return h
}

func (d *probeDaemon) readHibernateGateTotals() (ifaces int, keepalives uint64, rfc7323Keepalives uint64, wakePkts uint64, wakeEvents uint64, activeConns int) {
	d.mu.Lock()
	ifaces = len(d.hibGateLinks)
	wakeEvents = d.hibWakeEventsTotal
	d.mu.Unlock()

	if d.hibConnsMap != nil {
		var k HibConnKey
		var v HibConnVal
		iter := d.hibConnsMap.Iterate()
		for iter.Next(&k, &v) {
			if v.Active != 0 {
				activeConns++
			}
			keepalives += v.KeepalivesAnswered
			rfc7323Keepalives += v.Rfc7323KeepalivesAnswered
			wakePkts += v.WakePacketsSeen
		}
	}
	if d.hibConns6Map != nil {
		var k6 HibConnKey6
		var v6 HibConnVal
		iter6 := d.hibConns6Map.Iterate()
		for iter6.Next(&k6, &v6) {
			if v6.Active != 0 {
				activeConns++
			}
			keepalives += v6.KeepalivesAnswered
			rfc7323Keepalives += v6.Rfc7323KeepalivesAnswered
			wakePkts += v6.WakePacketsSeen
		}
	}
	return ifaces, keepalives, rfc7323Keepalives, wakePkts, wakeEvents, activeConns
}

func (d *probeDaemon) syncAttachments() {
	candidates := DiscoverCandidateTapInterfaces("/sys/class/net", d.prefixes, d.explicitIfs)
	seen := make(map[uint32]string, len(candidates))
	for _, name := range candidates {
		ifi, err := net.InterfaceByName(name)
		if err != nil || ifi.Index <= 0 {
			continue
		}
		seen[uint32(ifi.Index)] = name
	}

	numCPU, err := ebpf.PossibleCPU()
	if err != nil || numCPU <= 0 {
		numCPU = 1
	}

	d.mu.Lock()
	var toDetach []uint32
	for idx := range d.attached {
		if _, ok := seen[idx]; !ok {
			toDetach = append(toDetach, idx)
		}
	}
	for _, idx := range toDetach {
		d.detachInterfaceLocked(idx, numCPU)
	}
	d.mu.Unlock()

	for idx, name := range seen {
		d.attachInterfaceByIndex(idx, name)
	}
}

func (d *probeDaemon) registerIPBinding(ip, machineID, machineName string) {
	ip = strings.TrimSpace(strings.TrimPrefix(ip, "::ffff:"))
	machineID = strings.TrimSpace(machineID)
	machineName = strings.TrimSpace(machineName)
	if ip == "" || machineID == "" {
		return
	}
	d.mu.Lock()
	if prevIP, ok := d.machineToIP[machineID]; ok && prevIP != ip {
		if prev, ok2 := d.ipBindings[prevIP]; ok2 && prev.MachineID == machineID {
			delete(d.ipBindings, prevIP)
		}
	}
	d.ipBindings[ip] = whoIsBinding{
		MachineID:   machineID,
		MachineName: machineName,
		UpdatedAt:   time.Now().UTC(),
	}
	d.machineToIP[machineID] = ip
	if pend, ok := d.pendingPolicies[machineID]; ok {
		if pend.ExpectedGuestIPv4 == 0 {
			pend.ExpectedGuestIPv4 = ParseIPv4ToBPF(ip)
			d.pendingPolicies[machineID] = pend
		}
	}
	d.mu.Unlock()
}

func (d *probeDaemon) collectSnapshot() TapProbeSnapshot {
	attr := DiscoverTapAttribution("/proc")

	d.mu.Lock()
	ifaces := make([]*attachedIface, 0, len(d.attached))
	for _, att := range d.attached {
		ifaces = append(ifaces, att)
	}
	policiesCopy := make(map[uint32]TapPolicy, len(d.policies))
	for k, v := range d.policies {
		policiesCopy[k] = v
	}
	pendingCopy := make(map[string]TapPolicy, len(d.pendingPolicies))
	for k, v := range d.pendingPolicies {
		pendingCopy[k] = v
	}
	ipBindingsCopy := make(map[string]whoIsBinding, len(d.ipBindings))
	for k, v := range d.ipBindings {
		ipBindingsCopy[k] = v
	}
	retired := d.retired
	totalSeen := d.totalIfacesSeen
	d.mu.Unlock()

	numCPU, err := ebpf.PossibleCPU()
	if err != nil || numCPU <= 0 {
		numCPU = 1
	}

	// Track any newly attributed VM TAPs that have pending policies (e.g., right after live move()).
	type autoApply struct {
		ifindex uint32
		pol     TapPolicy
	}
	var toApply []autoApply

	entries := make([]IfaceTapSnapshot, 0, len(ifaces))
	for _, att := range ifaces {
		perCPU := make([]TapStats, numCPU)
		var agg TapStats
		if err := d.tapMap.Lookup(att.ifindex, &perCPU); err == nil {
			agg = AggregatePerCPU(perCPU)
		} else if !errors.Is(err, ebpf.ErrKeyNotExist) {
			log.Printf("vxpg-tap-probe: map lookup ifindex=%d: %v", att.ifindex, err)
		}
		a := attr[att.ifname]
		var guestIP, machineID, branchName string
		if IsVmTapInterface(att.ifname) {
			guestIP = FormatIPv4FromBPF(agg.LastGuestIPv4)
			machineID = a.MachineID
			if guestIP != "" {
				if bind, ok := ipBindingsCopy[guestIP]; ok {
					if machineID == "" {
						machineID = bind.MachineID
					}
					if bind.MachineName != "" {
						branchName = strings.TrimPrefix(bind.MachineName, "vxpg-")
					}
				}
			}
		}
		pol := policiesCopy[att.ifindex]
		// Auto-apply pending machine policy (e.g. pre-registered before machine.move() cutover)
		// or upgrade ExpectedGuestIPv4 once WhoIs IP attribution arrives.
		// Supports multi-NIC VMs (e.g. primary eth0 + ephemeral replication/compact NIC) by binding
		// each TAP to its own WhoIs-verified guest IP when multiple IPs belong to the same machine.
		if machineID != "" && IsVmTapInterface(att.ifname) {
			if pend, ok := pendingCopy[machineID]; ok {
				wantPol := pend
				if guestIP != "" {
					if bind, ok2 := ipBindingsCopy[guestIP]; ok2 && bind.MachineID == machineID {
						wantPol.ExpectedGuestIPv4 = ParseIPv4ToBPF(guestIP)
					} else if wantPol.ExpectedGuestIPv4 == 0 {
						wantPol.ExpectedGuestIPv4 = ParseIPv4ToBPF(guestIP)
					}
				}
				if pol != wantPol {
					toApply = append(toApply, autoApply{ifindex: att.ifindex, pol: wantPol})
					pol = wantPol
				}
			} else if pol.Mode == PolicyModePgOnlyEgress && pol.ExpectedGuestIPv4 == 0 && guestIP != "" {
				wantPol := pol
				wantPol.ExpectedGuestIPv4 = ParseIPv4ToBPF(guestIP)
				toApply = append(toApply, autoApply{ifindex: att.ifindex, pol: wantPol})
				pol = wantPol
			}
		}

		entries = append(entries, IfaceTapSnapshot{
			IfIndex:                att.ifindex,
			IfName:                 att.ifname,
			VmmPID:                 a.VmmPID,
			GuestIP:                guestIP,
			ExpectedGuestIP:        FormatIPv4FromBPF(pol.ExpectedGuestIPv4),
			GuestIPv6:              FormatIPv6FromBPF(agg.LastGuestIPv6),
			ExpectedGuestIPv6:      FormatIPv6FromBPF(pol.ExpectedGuestIPv6),
			MachineID:              machineID,
			BranchName:             branchName,
			PolicyMode:             PolicyModeName(pol.Mode),
			AllowOutboundPg:        (pol.Flags & PolicyFlagAllowOutboundPg) != 0,
			PgRxBytes:              agg.PgRxBytes,
			PgTxBytes:              agg.PgTxBytes,
			PgPackets:              agg.PgPackets,
			PgTcpRstCount:          agg.PgTcpRstCount,
			AllTcpRxBytes:          agg.AllTcpRxBytes,
			AllTcpTxBytes:          agg.AllTcpTxBytes,
			AllTcpPackets:          agg.AllTcpPackets,
			AllTcpRstCount:         agg.AllTcpRstCount,
			Ipv6TcpPackets:         agg.Ipv6TcpPackets,
			PolicyDroppedPackets:   agg.PolicyDroppedPackets,
			PolicyDroppedBytes:     agg.PolicyDroppedBytes,
			PolicyDroppedNonTcp:    agg.PolicyDroppedNonTcp,
			PolicyDroppedFrag:      agg.PolicyDroppedFrag,
			PolicyDroppedSpoof:     agg.PolicyDroppedSpoof,
			PolicyDroppedConntrack: agg.PolicyDroppedConntrack,
			LastPgNs:               agg.LastPgNs,
		})
	}

	if len(toApply) > 0 {
		d.mu.Lock()
		for _, item := range toApply {
			if _, ok := d.attached[item.ifindex]; ok {
				if err := d.applyPolicyLocked(item.ifindex, item.pol); err == nil {
					log.Printf("vxpg-tap-probe: enforced persisted policy mode=%s expectedIp=%s on ifindex=%d",
						PolicyModeName(item.pol.Mode), FormatIPv4FromBPF(item.pol.ExpectedGuestIPv4), item.ifindex)
				}
			}
		}
		d.mu.Unlock()
	}

	snap := BuildSnapshotWithRetired(d.pinnedPath, monotonicNowNs(), entries, retired, totalSeen)
	hibIfaces, hibKeepalives, _, _, hibWakeEvs, _ := d.readHibernateGateTotals()
	d.mu.Lock()
	snap.NetlinkActive = d.netlinkActive
	snap.NetlinkEventsHandled = d.netlinkEventsHandled
	snap.NetlinkAttachments = d.netlinkAttachments
	snap.NetlinkLastAttachUs = d.netlinkLastAttachUs
	snap.HibernateGateIfaces = hibIfaces
	snap.KernelKeepalivesAnswered = hibKeepalives
	snap.KernelWakeEventsEmitted = hibWakeEvs
	d.lastSnapshot = snap
	d.mu.Unlock()
	if d.statsFile != "" {
		_ = WriteSnapshotAtomic(d.statsFile, snap)
	}
	return snap
}

func (d *probeDaemon) collectVirtaxControl() VirtaxControlSnapshot {
	snap := CollectVirtaxControlSnapshot(VirtaxControlDevice)
	if d.ctrlFile != "" && snap.Available {
		_ = writeVirtaxControlAtomic(d.ctrlFile, snap)
	}
	return snap
}

func (d *probeDaemon) close() {
	d.mu.Lock()
	for idx, att := range d.attached {
		_ = att.ingress.Close()
		_ = att.egress.Close()
		delete(d.attached, idx)
	}
	for idx, l := range d.hibGateLinks {
		_ = l.Close()
		delete(d.hibGateLinks, idx)
	}
	if d.hibRingReader != nil {
		_ = d.hibRingReader.Close()
	}
	d.mu.Unlock()
	if d.pinnedPath != "" {
		_ = os.Remove(d.pinnedPath)
	}
	if d.coll != nil {
		d.coll.Close()
	}
}

func requireProbeAuth(token string, next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if token != "" {
			got := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
			if subtle.ConstantTimeCompare([]byte(got), []byte(token)) != 1 {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusUnauthorized)
				_, _ = w.Write([]byte(`{"ok":false,"error":"unauthorized: missing or invalid bearer token"}`))
				return
			}
		}
		next(w, r)
	}
}

func main() {
	bpfObj := flag.String("bpf-obj", "vxpg_tap.bpf.o", "path to compiled vxpg_tap.bpf.o CO-RE eBPF object")
	listen := flag.String("listen", "127.0.0.1:9464", "HTTP listen address for /tap-stats, /policy, and /virtax-control")
	pinPath := flag.String("pin", "/sys/fs/bpf/vxpg_tap_stats", "bpffs path to pin tap_stats map (empty to disable)")
	statsFile := flag.String("stats-file", "/run/vxpg-tap-stats.json", "atomic JSON snapshot file path")
	ctrlFile := flag.String("virtax-control-file", "/run/vxpg-virtax-control.json", "atomic JSON snapshot path for /dev/virtax-control ABI v2 telemetry")
	prefixes := flag.String("iface-prefixes", "virtax,vx,tap,vmtap,vm", "comma-separated TAP interface prefixes")
	explicit := flag.String("ifaces", "", "optional comma-separated explicit interfaces (e.g. lo for tests)")
	defaultPol := flag.String("default-policy", "observe", "default TCX policy for newly attached TAPs: observe | pg-only")
	adminToken := flag.String("admin-token", os.Getenv("VXPG_TAP_ADMIN_TOKEN"), "optional Bearer token required for mutating /policy and /attribute requests")
	pollMs := flag.Int("poll-ms", 250, "interface discovery and stats refresh interval in ms")
	flag.Parse()

	if err := rlimit.RemoveMemlock(); err != nil {
		log.Fatalf("remove memlock rlimit: %v", err)
	}

	spec, err := ebpf.LoadCollectionSpec(*bpfObj)
	if err != nil {
		log.Fatalf("load eBPF collection spec %s: %v", *bpfObj, err)
	}
	coll, err := ebpf.NewCollection(spec)
	if err != nil {
		var ve *ebpf.VerifierError
		if errors.As(err, &ve) {
			log.Fatalf("kernel BPF verifier rejected %s:\n%+v", *bpfObj, ve)
		}
		log.Fatalf("create eBPF collection: %v", err)
	}

	inProg := coll.Programs["vxpg_tcx_ingress"]
	egProg := coll.Programs["vxpg_tcx_egress"]
	hibGateProg := coll.Programs["vxpg_tcx_hibernate_gate"]
	tapMap := coll.Maps["tap_stats"]
	tapMacMap := coll.Maps["tap_mac"]
	policyMap := coll.Maps["tap_policy"]
	conntrackMap := coll.Maps["pg_conntrack"]
	hibConnsMap := coll.Maps["hibernated_conns"]
	hibConns6Map := coll.Maps["hibernated_conns6"]
	hibServersMap := coll.Maps["hibernated_servers"]
	hibWakeRing := coll.Maps["hib_wake_events"]
	if inProg == nil || egProg == nil || tapMap == nil || policyMap == nil || conntrackMap == nil {
		coll.Close()
		log.Fatalf("missing expected BPF symbols (vxpg_tcx_ingress, vxpg_tcx_egress, tap_stats, tap_policy, pg_conntrack) in %s", *bpfObj)
	}

	pinned := ""
	if *pinPath != "" {
		_ = os.Remove(*pinPath)
		if err := os.MkdirAll(filepath.Dir(*pinPath), 0o755); err == nil {
			if err := tapMap.Pin(*pinPath); err == nil {
				_ = os.Chmod(*pinPath, 0o444)
				pinned = *pinPath
			} else {
				log.Printf("vxpg-tap-probe: warning: pin %s failed (%v); continuing with HTTP + JSON export", *pinPath, err)
			}
		}
	}

	var prefList, expList []string
	if *prefixes != "" {
		prefList = strings.Split(*prefixes, ",")
	}
	if *explicit != "" {
		expList = strings.Split(*explicit, ",")
	}
	defMode := PolicyModeObserve
	if strings.EqualFold(strings.TrimSpace(*defaultPol), "pg-only") {
		defMode = PolicyModePgOnlyEgress
	}

	daemon := &probeDaemon{
		coll:             coll,
		tapMap:           tapMap,
		tapMacMap:        tapMacMap,
		policyMap:        policyMap,
		conntrackMap:     conntrackMap,
		hibConnsMap:      hibConnsMap,
		hibConns6Map:     hibConns6Map,
		hibServersMap:    hibServersMap,
		hibWakeRing:      hibWakeRing,
		ingressProg:      inProg,
		egressProg:       egProg,
		hibGateProg:      hibGateProg,
		hibGateLinks:     make(map[uint32]link.Link),
		hibWakeSubs:      make(map[chan HibWakeEventRecord]struct{}),
		armedServers:     make(map[HibServerKey]string),
		armedServerMeta:  make(map[string]armedServerInfo),
		wakePacketBuffer: make(map[string][][]byte),
		branchHashToName: make(map[uint32]string),
		attached:         make(map[uint32]*attachedIface),
		policies:        make(map[uint32]TapPolicy),
		pendingPolicies: make(map[string]TapPolicy),
		ipBindings:      make(map[string]whoIsBinding),
		machineToIP:     make(map[string]string),
		defaultPolicy:   defMode,
		pinnedPath:      pinned,
		statsFile:       *statsFile,
		ctrlFile:        *ctrlFile,
		prefixes:        prefList,
		explicitIfs:     expList,
	}
	defer daemon.close()

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	go daemon.runNetlinkLinkWatcher(ctx)
	go daemon.runHibernateWakeRingReader(ctx)

	daemon.syncAttachments()
	daemon.collectSnapshot()
	daemon.collectVirtaxControl()

	tok := strings.TrimSpace(*adminToken)

	mux := http.NewServeMux()
	mux.HandleFunc("GET /health", func(w http.ResponseWriter, _ *http.Request) {
		daemon.mu.Lock()
		nlActive := daemon.netlinkActive
		nlEvents := daemon.netlinkEventsHandled
		nlAttached := daemon.netlinkAttachments
		daemon.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"ok":                   true,
			"service":              "vxpg-tap-probe",
			"probeKind":            "tcx-ebpf",
			"statefulFirewall":     true,
			"ipv6AntiSpoofEnabled": true,
			"netlinkActive":        nlActive,
			"netlinkEventsHandled": nlEvents,
			"netlinkAttachments":   nlAttached,
			"hibernateGate":        daemon.hibGateProg != nil,
			"virtaxControl":        true,
		})
	})
	mux.HandleFunc("GET /hibernate-gate", func(w http.ResponseWriter, _ *http.Request) {
		ifaces, keepalives, rfc7323Keepalives, wakePkts, wakeTotal, activeConns := daemon.readHibernateGateTotals()
		daemon.mu.Lock()
		evs := make([]HibWakeEventRecord, len(daemon.hibWakeEvents))
		copy(evs, daemon.hibWakeEvents)
		wakeCaptured := daemon.wakePacketsCaptured
		wakeCapturedBytes := daemon.wakeCapturedBytes
		wakeReplayed := daemon.wakePacketsReplayed
		armedList := make([]map[string]any, 0, len(daemon.armedServers))
		for sk, bn := range daemon.armedServers {
			armedList = append(armedList, map[string]any{
				"branch":        bn,
				"serverIp":      FormatIPv4FromBPF(sk.ServerIP),
				"clientIfindex": sk.ClientIfIndex,
				"serverPort":    Ntohs16(sk.ServerPort),
			})
		}
		daemon.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"ok":                        true,
			"attachedIfaces":            ifaces,
			"armedServers":              armedList,
			"activeConns":               activeConns,
			"kernelKeepalivesAnswered":  keepalives,
			"rfc7323KeepalivesAnswered": rfc7323Keepalives,
			"wakePacketsSeen":           wakePkts,
			"wakeEventsTotal":           wakeTotal,
			"wakePacketsCaptured":       wakeCaptured,
			"wakeCapturedBytes":         wakeCapturedBytes,
			"wakePacketsReplayed":       wakeReplayed,
			"wakeEvents":                evs,
		})
	})
	mux.HandleFunc("GET /hibernate-gate/stream", func(w http.ResponseWriter, r *http.Request) {
		flusher, ok := w.(http.Flusher)
		if !ok {
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		w.Header().Set("Cache-Control", "no-cache")
		w.Header().Set("Connection", "keep-alive")
		ch := make(chan HibWakeEventRecord, 32)
		daemon.mu.Lock()
		daemon.hibWakeSubs[ch] = struct{}{}
		daemon.mu.Unlock()
		defer func() {
			daemon.mu.Lock()
			delete(daemon.hibWakeSubs, ch)
			daemon.mu.Unlock()
		}()
		_, _ = fmt.Fprintf(w, ": connected\n\n")
		flusher.Flush()
		ka := time.NewTicker(15 * time.Second)
		defer ka.Stop()
		for {
			select {
			case <-r.Context().Done():
				return
			case ev := <-ch:
				raw, _ := json.Marshal(ev)
				_, _ = fmt.Fprintf(w, "event: wake\ndata: %s\n\n", raw)
				flusher.Flush()
			case <-ka.C:
				_, _ = fmt.Fprintf(w, ": keepalive\n\n")
				flusher.Flush()
			}
		}
	})
	mux.HandleFunc("POST /hibernate-gate", requireProbeAuth(tok, func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Action         string   `json:"action"` // "attach" | "detach" | "register" | "unregister" | "arm-server" | "disarm-server"
			IfName         string   `json:"ifname"`
			Branch         string   `json:"branch"`
			MachineID      string   `json:"machineId"`
			PeerMachineIDs []string `json:"peerMachineIds"`
			ClientIP       string   `json:"clientIp"`
			ServerIP       string   `json:"serverIp"`
			ServerMAC      string   `json:"serverMac"`
			ClientPort     uint16   `json:"clientPort"`
			ServerPort     uint16   `json:"serverPort"`
			RcvNxt         uint32   `json:"rcvNxt"`
			SndNxt         uint32   `json:"sndNxt"`
			RcvWnd         uint16   `json:"rcvWnd"`
			BranchHash     uint32   `json:"branchHash"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": err.Error()})
			return
		}
		if daemon.hibGateProg == nil || daemon.hibConnsMap == nil {
			w.WriteHeader(http.StatusNotImplemented)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": "hibernate gate program not loaded"})
			return
		}
		switch strings.ToLower(strings.TrimSpace(req.Action)) {
		case "attach":
			ifi, err := net.InterfaceByName(req.IfName)
			if err != nil {
				w.WriteHeader(http.StatusBadRequest)
				_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": err.Error()})
				return
			}
			idx := uint32(ifi.Index)
			daemon.mu.Lock()
			if _, exists := daemon.hibGateLinks[idx]; !exists {
				l, err := link.AttachTCX(link.TCXOptions{
					Interface: ifi.Index,
					Program:   daemon.hibGateProg,
					Attach:    ebpf.AttachTCXIngress,
					Anchor:    link.Head(),
				})
				if err != nil {
					daemon.mu.Unlock()
					w.WriteHeader(http.StatusInternalServerError)
					_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": err.Error()})
					return
				}
				daemon.hibGateLinks[idx] = l
			}
			daemon.mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "action": "attach", "ifname": req.IfName, "ifindex": idx})
		case "detach":
			ifi, err := net.InterfaceByName(req.IfName)
			if err == nil {
				idx := uint32(ifi.Index)
				daemon.mu.Lock()
				if l, ok := daemon.hibGateLinks[idx]; ok {
					_ = l.Close()
					delete(daemon.hibGateLinks, idx)
				}
				daemon.mu.Unlock()
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "action": "detach", "ifname": req.IfName})
		case "register":
			wnd := req.RcvWnd
			if wnd == 0 {
				wnd = 65535
			}
			bHash := req.BranchHash
			if bHash == 0 && req.Branch != "" {
				bHash = fnv32aBranchHash(req.Branch)
			}
			val := HibConnVal{
				RcvNxt:     req.RcvNxt,
				SndNxt:     req.SndNxt,
				RcvWnd:     wnd,
				Active:     1,
				BranchHash: bHash,
			}
			if c6, okC := ParseIPv6ToBPF(req.ClientIP); okC {
				s6, okS := ParseIPv6ToBPF(req.ServerIP)
				if !okS || daemon.hibConns6Map == nil {
					w.WriteHeader(http.StatusBadRequest)
					_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": "valid IPv6 clientIp/serverIp and hibernated_conns6 map required"})
					return
				}
				key6 := HibConnKey6{
					ClientIP:   c6,
					ServerIP:   s6,
					ClientPort: Htons16(req.ClientPort),
					ServerPort: Htons16(req.ServerPort),
				}
				if err := daemon.hibConns6Map.Put(key6, val); err != nil {
					w.WriteHeader(http.StatusInternalServerError)
					_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": err.Error()})
					return
				}
				if req.Branch != "" && bHash != 0 {
					daemon.mu.Lock()
					daemon.branchHashToName[bHash] = req.Branch
					delete(daemon.wakePacketBuffer, req.Branch)
					daemon.mu.Unlock()
				}
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "action": "register", "family": "ipv6", "client": req.ClientIP, "server": req.ServerIP, "branchHash": bHash})
				return
			}
			key := HibConnKey{
				ClientIP:   ParseIPv4ToBPF(req.ClientIP),
				ServerIP:   ParseIPv4ToBPF(req.ServerIP),
				ClientPort: Htons16(req.ClientPort),
				ServerPort: Htons16(req.ServerPort),
			}
			if err := daemon.hibConnsMap.Put(key, val); err != nil {
				w.WriteHeader(http.StatusInternalServerError)
				_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": err.Error()})
				return
			}
			if req.Branch != "" && bHash != 0 {
				daemon.mu.Lock()
				daemon.branchHashToName[bHash] = req.Branch
				delete(daemon.wakePacketBuffer, req.Branch)
				daemon.mu.Unlock()
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "action": "register", "family": "ipv4", "client": req.ClientIP, "server": req.ServerIP, "branchHash": bHash})
		case "unregister":
			if c6, okC := ParseIPv6ToBPF(req.ClientIP); okC {
				if s6, okS := ParseIPv6ToBPF(req.ServerIP); okS && daemon.hibConns6Map != nil {
					_ = daemon.hibConns6Map.Delete(HibConnKey6{
						ClientIP:   c6,
						ServerIP:   s6,
						ClientPort: Htons16(req.ClientPort),
						ServerPort: Htons16(req.ServerPort),
					})
				}
			} else {
				key := HibConnKey{
					ClientIP:   ParseIPv4ToBPF(req.ClientIP),
					ServerIP:   ParseIPv4ToBPF(req.ServerIP),
					ClientPort: Htons16(req.ClientPort),
					ServerPort: Htons16(req.ServerPort),
				}
				_ = daemon.hibConnsMap.Delete(key)
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "action": "unregister"})
		case "arm-server":
			if daemon.hibServersMap == nil {
				w.WriteHeader(http.StatusNotImplemented)
				_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": "hibernated_servers map not loaded"})
				return
			}
			srvIP := ParseIPv4ToBPF(req.ServerIP)
			if srvIP == 0 {
				w.WriteHeader(http.StatusBadRequest)
				_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": "valid serverIp required"})
				return
			}
			port := req.ServerPort
			if port == 0 {
				port = 5432
			}
			bHash := req.BranchHash
			if bHash == 0 && req.Branch != "" {
				bHash = fnv32aBranchHash(req.Branch)
			}
			// Scope hibernated_servers strictly to resolved peer client TAP ifindices on this
			// virtax network so isolated branches sharing 10.64.0.2 never collide.
			// Only fall back to wildcard clientIfindex=0 when explicitly requested.
			var targetIfindices []uint32
			if len(req.PeerMachineIDs) > 0 {
				daemon.syncAttachments()
				daemon.collectSnapshot()
				peerSet := make(map[string]struct{}, len(req.PeerMachineIDs))
				for _, pid := range req.PeerMachineIDs {
					if pid != "" && pid != req.MachineID {
						peerSet[pid] = struct{}{}
					}
				}
				daemon.mu.Lock()
				for _, ifc := range daemon.lastSnapshot.Interfaces {
					if _, ok := peerSet[ifc.MachineID]; ok && ifc.IfIndex > 0 {
						targetIfindices = append(targetIfindices, ifc.IfIndex)
					}
				}
				daemon.mu.Unlock()
			}
			if len(targetIfindices) == 0 {
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(map[string]any{
					"ok":              true,
					"action":          "arm-server",
					"branch":          req.Branch,
					"serverIp":        req.ServerIP,
					"clientIfindices": []uint32{},
					"skipped":         "no peer client TAPs resolved on this network",
				})
				return
			}
			sval := HibServerVal{Active: 1, BranchHash: bHash}
			for _, cliIdx := range targetIfindices {
				skey := HibServerKey{
					ServerIP:      srvIP,
					ClientIfIndex: cliIdx,
					ServerPort:    Htons16(port),
				}
				if err := daemon.hibServersMap.Put(skey, sval); err != nil {
					w.WriteHeader(http.StatusInternalServerError)
					_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": err.Error()})
					return
				}
				daemon.mu.Lock()
				daemon.armedServers[skey] = req.Branch
				daemon.mu.Unlock()
			}
			// Reset wake_notified on existing tracked conns to this server so next SQL triggers a fresh ringbuf wake.
			if daemon.hibConnsMap != nil {
				var ck HibConnKey
				var cv HibConnVal
				iter := daemon.hibConnsMap.Iterate()
				for iter.Next(&ck, &cv) {
					if ck.ServerIP == srvIP && ck.ServerPort == Htons16(port) && cv.WakeNotified != 0 {
						cv.WakeNotified = 0
						_ = daemon.hibConnsMap.Put(ck, cv)
					}
				}
			}
			daemon.mu.Lock()
			if req.Branch != "" && bHash != 0 {
				daemon.branchHashToName[bHash] = req.Branch
			}
			srvMAC := daemon.lookupServerMACLocked(req.MachineID, req.ServerIP)
			if parsedMAC, ok := ParseMACToBPF(req.ServerMAC); ok {
				srvMAC = parsedMAC
			}
			if req.Branch != "" {
				daemon.armedServerMeta[req.Branch] = armedServerInfo{
					Branch:          req.Branch,
					ServerMachineID: req.MachineID,
					ServerIP:        srvIP,
					ServerPort:      port,
					ServerMAC:       srvMAC,
				}
				delete(daemon.wakePacketBuffer, req.Branch)
			}
			daemon.mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"ok":              true,
				"action":          "arm-server",
				"branch":          req.Branch,
				"serverIp":        req.ServerIP,
				"serverMac":       FormatMACFromBPF(srvMAC),
				"clientIfindices": targetIfindices,
				"serverPort":      port,
				"branchHash":      bHash,
			})
		case "disarm-server":
			var bufferedFrames [][]byte
			var meta armedServerInfo
			hasMeta := false
			if daemon.hibServersMap != nil {
				srvIP := ParseIPv4ToBPF(req.ServerIP)
				port := req.ServerPort
				if port == 0 {
					port = 5432
				}
				portBE := Htons16(port)
				daemon.mu.Lock()
				for sk, bn := range daemon.armedServers {
					matchIP := srvIP != 0 && sk.ServerIP == srvIP && sk.ServerPort == portBE
					matchBranch := req.Branch != "" && bn == req.Branch
					if matchIP || matchBranch {
						_ = daemon.hibServersMap.Delete(sk)
						delete(daemon.armedServers, sk)
						if m, ok := daemon.armedServerMeta[bn]; ok && !hasMeta {
							meta = m
							hasMeta = true
						}
						if frames := daemon.wakePacketBuffer[bn]; len(frames) > 0 && len(bufferedFrames) == 0 {
							bufferedFrames = frames
						}
						delete(daemon.armedServerMeta, bn)
						delete(daemon.wakePacketBuffer, bn)
					}
				}
				if req.Branch != "" {
					if m, ok := daemon.armedServerMeta[req.Branch]; ok && !hasMeta {
						meta = m
						hasMeta = true
					}
					if frames := daemon.wakePacketBuffer[req.Branch]; len(frames) > 0 && len(bufferedFrames) == 0 {
						bufferedFrames = frames
					}
					delete(daemon.armedServerMeta, req.Branch)
					delete(daemon.wakePacketBuffer, req.Branch)
				}
				daemon.mu.Unlock()
				if srvIP != 0 {
					_ = daemon.hibServersMap.Delete(HibServerKey{ServerIP: srvIP, ClientIfIndex: 0, ServerPort: portBE})
				}
			}
			// Zero-RTO post-wake replay: inject captured waking SQL frame(s) straight onto the
			// woken PG17 VM's TAP interface so SQL executes immediately without waiting for client TCP RTO.
			replayed := 0
			if len(bufferedFrames) > 0 {
				targetMachineID := req.MachineID
				if targetMachineID == "" && hasMeta {
					targetMachineID = meta.ServerMachineID
				}
				daemon.syncAttachments()
				snap := daemon.collectSnapshot()
				var pgTapIfindex uint32
				if req.IfName != "" {
					if ifi, err := net.InterfaceByName(req.IfName); err == nil && ifi.Index > 0 {
						pgTapIfindex = uint32(ifi.Index)
					}
				}
				if pgTapIfindex == 0 {
					for _, ifc := range snap.Interfaces {
						if !IsVmTapInterface(ifc.IfName) {
							continue
						}
						if (targetMachineID != "" && ifc.MachineID == targetMachineID) || (req.ServerIP != "" && ifc.GuestIP == req.ServerIP) {
							pgTapIfindex = ifc.IfIndex
							break
						}
					}
				}
				srvMAC := meta.ServerMAC
				if parsedMAC, ok := ParseMACToBPF(req.ServerMAC); ok {
					srvMAC = parsedMAC
				}
				if (srvMAC[0]|srvMAC[1]|srvMAC[2]|srvMAC[3]|srvMAC[4]|srvMAC[5]) == 0 && pgTapIfindex > 0 {
					daemon.mu.Lock()
					srvMAC = daemon.lookupServerMACLocked(targetMachineID, req.ServerIP)
					daemon.mu.Unlock()
				}
				if pgTapIfindex > 0 && (srvMAC[0]|srvMAC[1]|srvMAC[2]|srvMAC[3]|srvMAC[4]|srvMAC[5]) != 0 {
					for _, raw := range bufferedFrames {
						if frame, ok := RewriteFrameForServerTap(raw, srvMAC); ok {
							if err := injectRawL2Frame(pgTapIfindex, frame); err == nil {
								replayed++
								daemon.mu.Lock()
								daemon.wakePacketsReplayed++
								daemon.mu.Unlock()
								log.Printf("vxpg-tap-probe: zero-RTO AF_PACKET replayed %dB ethType=0x%04x wake frame -> branch=%q ifindex=%d dstMAC=%s",
									len(frame), FrameEtherType(frame), req.Branch, pgTapIfindex, FormatMACFromBPF(srvMAC))
							}
						}
					}
				}
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"ok":       true,
				"action":   "disarm-server",
				"branch":   req.Branch,
				"serverIp": req.ServerIP,
				"replayed": replayed,
			})
		default:
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": "unknown action (use attach|detach|register|unregister|arm-server|disarm-server)"})
		}
	}))
	mux.HandleFunc("GET /tap-stats", func(w http.ResponseWriter, _ *http.Request) {
		daemon.syncAttachments()
		snap := daemon.collectSnapshot()
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(snap)
	})
	mux.HandleFunc("GET /virtax-control", func(w http.ResponseWriter, _ *http.Request) {
		snap := daemon.collectVirtaxControl()
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(snap)
	})
	mux.HandleFunc("POST /virtax-control/attribute-gpa", requireProbeAuth(tok, func(w http.ResponseWriter, r *http.Request) {
		var req GpaAttributionRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": err.Error()})
			return
		}
		res := AttributeMachineGpaDirtyPages(VirtaxControlDevice, req)
		w.Header().Set("Content-Type", "application/json")
		if !res.OK {
			w.WriteHeader(http.StatusNotFound)
		}
		_ = json.NewEncoder(w).Encode(res)
	}))
	mux.HandleFunc("POST /attribute", requireProbeAuth(tok, func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			IP          string `json:"ip"`
			MachineID   string `json:"machineId"`
			MachineName string `json:"machineName"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": err.Error()})
			return
		}
		daemon.registerIPBinding(req.IP, req.MachineID, req.MachineName)
		daemon.collectSnapshot()
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "ip": req.IP, "machineId": req.MachineID})
	}))
	mux.HandleFunc("POST /policy", requireProbeAuth(tok, func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			IfIndex            uint32 `json:"ifindex"`
			IfName             string `json:"ifname"`
			MachineID          string `json:"machineId"`
			GuestIP            string `json:"guestIp"`
			GuestIPv6          string `json:"guestIpv6"`
			All                bool   `json:"all"`
			Mode               string `json:"mode"` // "pg-only" | "observe"
			AllowedPort        uint32 `json:"allowedPort"`
			AllowOutboundPg    bool   `json:"allowOutboundPg"`
			AllowArchiveEgress bool   `json:"allowArchiveEgress"`
			ArchiveIP          string `json:"archiveIp"`
			ArchivePort        uint32 `json:"archivePort"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": err.Error()})
			return
		}
		if req.GuestIP != "" && req.MachineID != "" {
			daemon.registerIPBinding(req.GuestIP, req.MachineID, "")
		}
		mode := PolicyModeObserve
		if strings.EqualFold(strings.TrimSpace(req.Mode), "pg-only") {
			mode = PolicyModePgOnlyEgress
		}
		var flags uint32
		if req.AllowOutboundPg {
			flags |= PolicyFlagAllowOutboundPg
		}
		if req.AllowArchiveEgress {
			flags |= PolicyFlagAllowArchiveEgress
		}
		v6Words, hasV6 := ParseIPv6ToBPF(req.GuestIPv6)
		var hasV6Flag uint32
		if hasV6 {
			hasV6Flag = 1
		}
		pol := TapPolicy{
			Mode:              mode,
			AllowedPort:       req.AllowedPort,
			ExpectedGuestIPv4: ParseIPv4ToBPF(req.GuestIP),
			Flags:             flags,
			ExpectedGuestIPv6: v6Words,
			HasExpectedIPv6:   hasV6Flag,
			ArchiveIPv4:       ParseIPv4ToBPF(req.ArchiveIP),
			ArchivePort:       req.ArchivePort,
		}

		daemon.syncAttachments()
		snap := daemon.collectSnapshot()

		daemon.mu.Lock()
		if req.MachineID != "" {
			if pol.ExpectedGuestIPv4 == 0 {
				if knownIP := daemon.machineToIP[req.MachineID]; knownIP != "" {
					pol.ExpectedGuestIPv4 = ParseIPv4ToBPF(knownIP)
				}
			}
			if mode == PolicyModeObserve {
				delete(daemon.pendingPolicies, req.MachineID)
			} else {
				daemon.pendingPolicies[req.MachineID] = pol
			}
		}

		type applyTarget struct {
			ifindex uint32
			ifname  string
			guestIP string
		}
		var targets []applyTarget
		matchedBy := ""
		if req.All {
			matchedBy = "all"
			for _, ifc := range snap.Interfaces {
				if mode == PolicyModeObserve || IsVmTapInterface(ifc.IfName) {
					targets = append(targets, applyTarget{ifindex: ifc.IfIndex, ifname: ifc.IfName, guestIP: ifc.GuestIP})
				}
			}
		} else if req.IfIndex > 0 {
			matchedBy = "ifindex"
			name := ""
			gip := req.GuestIP
			for _, ifc := range snap.Interfaces {
				if ifc.IfIndex == req.IfIndex {
					name = ifc.IfName
					if gip == "" {
						gip = ifc.GuestIP
					}
					break
				}
			}
			targets = append(targets, applyTarget{ifindex: req.IfIndex, ifname: name, guestIP: gip})
		} else {
			wantIP := strings.TrimSpace(req.GuestIP)
			if wantIP == "" && req.MachineID != "" {
				wantIP = daemon.machineToIP[req.MachineID]
			}
			for _, ifc := range snap.Interfaces {
				if req.IfName != "" && ifc.IfName == req.IfName {
					matchedBy = "ifname"
					targets = append(targets, applyTarget{ifindex: ifc.IfIndex, ifname: ifc.IfName, guestIP: ifc.GuestIP})
				} else if req.MachineID != "" && ifc.MachineID == req.MachineID && IsVmTapInterface(ifc.IfName) {
					matchedBy = "machineId"
					targets = append(targets, applyTarget{ifindex: ifc.IfIndex, ifname: ifc.IfName, guestIP: ifc.GuestIP})
				} else if wantIP != "" && ifc.GuestIP == wantIP && IsVmTapInterface(ifc.IfName) {
					matchedBy = "guestIp"
					targets = append(targets, applyTarget{ifindex: ifc.IfIndex, ifname: ifc.IfName, guestIP: ifc.GuestIP})
				}
			}
		}
		applied := make([]uint32, 0, len(targets))
		appliedNames := make([]string, 0, len(targets))
		var lastErr error
		for _, tgt := range targets {
			perTapPol := pol
			if perTapPol.ExpectedGuestIPv4 == 0 && tgt.guestIP != "" {
				perTapPol.ExpectedGuestIPv4 = ParseIPv4ToBPF(tgt.guestIP)
			}
			if err := daemon.applyPolicyLocked(tgt.ifindex, perTapPol); err != nil {
				lastErr = err
			} else {
				applied = append(applied, tgt.ifindex)
				appliedNames = append(appliedNames, tgt.ifname)
			}
		}
		pending := req.MachineID != "" && len(applied) == 0 && mode == PolicyModePgOnlyEgress
		if pending && matchedBy == "" {
			matchedBy = "pending-machineId"
		}
		daemon.mu.Unlock()

		w.Header().Set("Content-Type", "application/json")
		if lastErr != nil {
			w.WriteHeader(http.StatusInternalServerError)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": lastErr.Error(), "appliedIfindexes": applied, "appliedIfnames": appliedNames})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"ok":               true,
			"mode":             PolicyModeName(mode),
			"matchedBy":        matchedBy,
			"pending":          pending,
			"expectedGuestIp":  FormatIPv4FromBPF(pol.ExpectedGuestIPv4),
			"appliedIfindexes": applied,
			"appliedIfnames":   appliedNames,
		})
	}))

	srv := &http.Server{Addr: *listen, Handler: mux}
	go func() {
		log.Printf("vxpg-tap-probe serving Netlink+TCX eBPF firewall + hibernate gate + /dev/virtax-control on http://%s (bpf=%s, pin=%s, auth=%v)",
			*listen, *bpfObj, pinned, tok != "")
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Fatalf("http listen %s: %v", *listen, err)
		}
	}()

	interval := time.Duration(*pollMs) * time.Millisecond
	if interval < 100*time.Millisecond {
		interval = 100 * time.Millisecond
	}
	ticker := time.NewTicker(interval)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			log.Printf("vxpg-tap-probe shutting down cleanly...")
			shutCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			_ = srv.Shutdown(shutCtx)
			cancel()
			fmt.Println("vxpg-tap-probe exited")
			return
		case <-ticker.C:
			daemon.syncAttachments()
			daemon.collectSnapshot()
			daemon.collectVirtaxControl()
		}
	}
}
