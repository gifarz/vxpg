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

type probeDaemon struct {
	mu              sync.Mutex
	coll            *ebpf.Collection
	tapMap          *ebpf.Map
	ingressProg     *ebpf.Program
	egressProg      *ebpf.Program
	attached        map[uint32]*attachedIface
	retired         TapStats
	totalIfacesSeen int
	pinnedPath      string
	statsFile       string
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

	// Detach interfaces that disappeared (e.g., stopped/moved VMs), retiring their final
	// BPF map counters into cumulative daemon totals before deleting their map key.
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
				if agg.LastPgNs > d.retired.LastPgNs {
					d.retired.LastPgNs = agg.LastPgNs
				}
			}
			_ = d.tapMap.Delete(idx)
			_ = att.ingress.Close()
			_ = att.egress.Close()
			delete(d.attached, idx)
			log.Printf("vxpg-tap-probe: detached disappeared interface %s (ifindex=%d)", att.ifname, idx)
		}
	}

	// Attach TCX ingress + egress (Order::First / passive TCX_NEXT) to newly discovered TAPs.
	for idx, name := range seen {
		if _, exists := d.attached[idx]; exists {
			continue
		}
		inLink, err := link.AttachTCX(link.TCXOptions{
			Interface: int(idx),
			Program:   d.ingressProg,
			Attach:    ebpf.AttachTCXIngress,
		})
		if err != nil {
			log.Printf("vxpg-tap-probe: attach tcx/ingress on %s (ifindex=%d): %v", name, idx, err)
			continue
		}
		egLink, err := link.AttachTCX(link.TCXOptions{
			Interface: int(idx),
			Program:   d.egressProg,
			Attach:    ebpf.AttachTCXEgress,
		})
		if err != nil {
			_ = inLink.Close()
			log.Printf("vxpg-tap-probe: attach tcx/egress on %s (ifindex=%d): %v", name, idx, err)
			continue
		}
		// Pre-populate per-CPU map key so newly attached TAPs appear immediately in telemetry.
		zeros := make([]TapStats, numCPU)
		_ = d.tapMap.Update(idx, zeros, ebpf.UpdateNoExist)
		d.attached[idx] = &attachedIface{
			ifindex: idx,
			ifname:  name,
			ingress: inLink,
			egress:  egLink,
		}
		d.totalIfacesSeen++
		log.Printf("vxpg-tap-probe: attached TCX ingress+egress on %s (ifindex=%d)", name, idx)
	}
}

func (d *probeDaemon) collectSnapshot() TapProbeSnapshot {
	d.mu.Lock()
	ifaces := make([]*attachedIface, 0, len(d.attached))
	for _, att := range d.attached {
		ifaces = append(ifaces, att)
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
		entries = append(entries, IfaceTapSnapshot{
			IfIndex:        att.ifindex,
			IfName:         att.ifname,
			PgRxBytes:      agg.PgRxBytes,
			PgTxBytes:      agg.PgTxBytes,
			PgPackets:      agg.PgPackets,
			PgTcpRstCount:  agg.PgTcpRstCount,
			AllTcpRxBytes:  agg.AllTcpRxBytes,
			AllTcpTxBytes:  agg.AllTcpTxBytes,
			AllTcpPackets:  agg.AllTcpPackets,
			AllTcpRstCount: agg.AllTcpRstCount,
			LastPgNs:       agg.LastPgNs,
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
	listen := flag.String("listen", "127.0.0.1:9464", "HTTP listen address for /tap-stats")
	pinPath := flag.String("pin", "/sys/fs/bpf/vxpg_tap_stats", "bpffs path to pin tap_stats map (empty to disable)")
	statsFile := flag.String("stats-file", "/run/vxpg-tap-stats.json", "atomic JSON snapshot file path")
	prefixes := flag.String("iface-prefixes", "virtax,vx,tap,vmtap,vm", "comma-separated TAP interface prefixes")
	explicit := flag.String("ifaces", "", "optional comma-separated explicit interfaces (e.g. lo for tests)")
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
	if inProg == nil || egProg == nil || tapMap == nil {
		coll.Close()
		log.Fatalf("missing expected BPF symbols (vxpg_tcx_ingress, vxpg_tcx_egress, tap_stats) in %s", *bpfObj)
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

	daemon := &probeDaemon{
		coll:        coll,
		tapMap:      tapMap,
		ingressProg: inProg,
		egressProg:  egProg,
		attached:    make(map[uint32]*attachedIface),
		pinnedPath:  pinned,
		statsFile:   *statsFile,
		prefixes:    prefList,
		explicitIfs: expList,
	}
	defer daemon.close()

	daemon.syncAttachments()
	daemon.collectSnapshot()

	mux := http.NewServeMux()
	mux.HandleFunc("GET /health", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true,"service":"vxpg-tap-probe","probeKind":"tcx-ebpf"}`))
	})
	mux.HandleFunc("GET /tap-stats", func(w http.ResponseWriter, _ *http.Request) {
		daemon.syncAttachments()
		snap := daemon.collectSnapshot()
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(snap)
	})

	srv := &http.Server{Addr: *listen, Handler: mux}
	go func() {
		log.Printf("vxpg-tap-probe serving TCX eBPF stats on http://%s/tap-stats (bpf=%s, pin=%s)", *listen, *bpfObj, pinned)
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
		}
	}
}
