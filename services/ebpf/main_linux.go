//go:build linux

package main

import (
	"context"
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

type probeDaemon struct {
	mu              sync.Mutex
	coll            *ebpf.Collection
	tapMap          *ebpf.Map
	policyMap       *ebpf.Map
	ingressProg     *ebpf.Program
	egressProg      *ebpf.Program
	attached        map[uint32]*attachedIface
	policies        map[uint32]TapPolicy
	ipBindings      map[string]whoIsBinding
	machineToIP     map[string]string
	defaultPolicy   uint32
	retired         TapStats
	totalIfacesSeen int
	pinnedPath      string
	statsFile       string
	ctrlFile        string
	prefixes        []string
	explicitIfs     []string
	lastSnapshot    TapProbeSnapshot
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

	d.mu.Lock()
	defer d.mu.Unlock()

	numCPU, err := ebpf.PossibleCPU()
	if err != nil || numCPU <= 0 {
		numCPU = 1
	}
	for idx, att := range d.attached {
		if _, ok := seen[idx]; !ok {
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
	}

	for idx, name := range seen {
		if _, exists := d.attached[idx]; exists {
			continue
		}
		inLink, err := link.AttachTCX(link.TCXOptions{
			Interface: int(idx),
			Program:   d.ingressProg,
			Attach:    ebpf.AttachTCXIngress,
			Anchor:    link.Head(),
		})
		if err != nil {
			log.Printf("vxpg-tap-probe: attach tcx/ingress on %s (ifindex=%d): %v", name, idx, err)
			continue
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
			continue
		}
		zeros := make([]TapStats, numCPU)
		_ = d.tapMap.Update(idx, zeros, ebpf.UpdateNoExist)
		if d.defaultPolicy == PolicyModePgOnlyEgress {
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
		entries = append(entries, IfaceTapSnapshot{
			IfIndex:              att.ifindex,
			IfName:               att.ifname,
			VmmPID:               a.VmmPID,
			GuestIP:              guestIP,
			MachineID:            machineID,
			BranchName:           branchName,
			PolicyMode:           PolicyModeName(pol.Mode),
			PgRxBytes:            agg.PgRxBytes,
			PgTxBytes:            agg.PgTxBytes,
			PgPackets:            agg.PgPackets,
			PgTcpRstCount:        agg.PgTcpRstCount,
			AllTcpRxBytes:        agg.AllTcpRxBytes,
			AllTcpTxBytes:        agg.AllTcpTxBytes,
			AllTcpPackets:        agg.AllTcpPackets,
			AllTcpRstCount:       agg.AllTcpRstCount,
			Ipv6TcpPackets:       agg.Ipv6TcpPackets,
			PolicyDroppedPackets: agg.PolicyDroppedPackets,
			PolicyDroppedBytes:   agg.PolicyDroppedBytes,
			LastPgNs:             agg.LastPgNs,
		})
	}

	snap := BuildSnapshotWithRetired(d.pinnedPath, monotonicNowNs(), entries, retired, totalSeen)
	d.mu.Lock()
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
	d.mu.Unlock()
	if d.pinnedPath != "" {
		_ = os.Remove(d.pinnedPath)
	}
	if d.coll != nil {
		d.coll.Close()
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
	tapMap := coll.Maps["tap_stats"]
	policyMap := coll.Maps["tap_policy"]
	if inProg == nil || egProg == nil || tapMap == nil || policyMap == nil {
		coll.Close()
		log.Fatalf("missing expected BPF symbols (vxpg_tcx_ingress, vxpg_tcx_egress, tap_stats, tap_policy) in %s", *bpfObj)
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
		coll:          coll,
		tapMap:        tapMap,
		policyMap:     policyMap,
		ingressProg:   inProg,
		egressProg:    egProg,
		attached:      make(map[uint32]*attachedIface),
		policies:      make(map[uint32]TapPolicy),
		ipBindings:    make(map[string]whoIsBinding),
		machineToIP:   make(map[string]string),
		defaultPolicy: defMode,
		pinnedPath:    pinned,
		statsFile:     *statsFile,
		ctrlFile:      *ctrlFile,
		prefixes:      prefList,
		explicitIfs:   expList,
	}
	defer daemon.close()

	daemon.syncAttachments()
	daemon.collectSnapshot()
	daemon.collectVirtaxControl()

	mux := http.NewServeMux()
	mux.HandleFunc("GET /health", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true,"service":"vxpg-tap-probe","probeKind":"tcx-ebpf","virtaxControl":true}`))
	})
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
	mux.HandleFunc("POST /attribute", func(w http.ResponseWriter, r *http.Request) {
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
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "ip": req.IP, "machineId": req.MachineID})
	})
	mux.HandleFunc("POST /policy", func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			IfIndex     uint32 `json:"ifindex"`
			IfName      string `json:"ifname"`
			MachineID   string `json:"machineId"`
			GuestIP     string `json:"guestIp"`
			All         bool   `json:"all"`
			Mode        string `json:"mode"` // "pg-only" | "observe"
			AllowedPort uint32 `json:"allowedPort"`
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
		pol := TapPolicy{Mode: mode, AllowedPort: req.AllowedPort}

		daemon.syncAttachments()
		snap := daemon.collectSnapshot()

		daemon.mu.Lock()
		var targets []uint32
		var targetNames []string
		matchedBy := ""
		if req.All {
			matchedBy = "all"
			for idx, att := range daemon.attached {
				if mode == PolicyModeObserve || IsVmTapInterface(att.ifname) {
					targets = append(targets, idx)
					targetNames = append(targetNames, att.ifname)
				}
			}
		} else if req.IfIndex > 0 {
			matchedBy = "ifindex"
			targets = append(targets, req.IfIndex)
			if att, ok := daemon.attached[req.IfIndex]; ok {
				targetNames = append(targetNames, att.ifname)
			}
		} else {
			wantIP := strings.TrimSpace(req.GuestIP)
			if wantIP == "" && req.MachineID != "" {
				wantIP = daemon.machineToIP[req.MachineID]
			}
			for _, ifc := range snap.Interfaces {
				if req.IfName != "" && ifc.IfName == req.IfName {
					matchedBy = "ifname"
					targets = append(targets, ifc.IfIndex)
					targetNames = append(targetNames, ifc.IfName)
				} else if req.MachineID != "" && ifc.MachineID == req.MachineID && IsVmTapInterface(ifc.IfName) {
					matchedBy = "machineId"
					targets = append(targets, ifc.IfIndex)
					targetNames = append(targetNames, ifc.IfName)
				} else if wantIP != "" && ifc.GuestIP == wantIP && IsVmTapInterface(ifc.IfName) {
					matchedBy = "guestIp"
					targets = append(targets, ifc.IfIndex)
					targetNames = append(targetNames, ifc.IfName)
				}
			}
		}
		applied := make([]uint32, 0, len(targets))
		appliedNames := make([]string, 0, len(targets))
		var lastErr error
		for i, idx := range targets {
			if err := daemon.applyPolicyLocked(idx, pol); err != nil {
				lastErr = err
			} else {
				applied = append(applied, idx)
				if i < len(targetNames) {
					appliedNames = append(appliedNames, targetNames[i])
				}
			}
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
			"appliedIfindexes": applied,
			"appliedIfnames":   appliedNames,
		})
	})

	srv := &http.Server{Addr: *listen, Handler: mux}
	go func() {
		log.Printf("vxpg-tap-probe serving TCX eBPF + /dev/virtax-control on http://%s (bpf=%s, pin=%s)", *listen, *bpfObj, pinned)
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Fatalf("http listen %s: %v", *listen, err)
		}
	}()

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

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
