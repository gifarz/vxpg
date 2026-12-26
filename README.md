# `vxpg`

Branchable, scale-to-zero PostgreSQL 17 built on stock VirtaX `0.1.21` — combining a native PostgreSQL 17 C extension (`vxpg_cow.so`), a passive CO-RE eBPF TCX tap probe (`vxpg_tap.bpf.c`), `protoc`-generated Go guest/host services, an Extended Query TLS + SCRAM-SHA-256 wire proxy, and crash-atomic SQLite WAL state reconciliation.

[![CI & GHCR](https://github.com/gifarz/vxpg/actions/workflows/ci-publish.yml/badge.svg)](https://github.com/gifarz/vxpg/actions/workflows/ci-publish.yml)
[![Live VirtaX KVM CI](https://github.com/gifarz/vxpg/actions/workflows/live-virtax.yml/badge.svg)](https://github.com/gifarz/vxpg/actions/workflows/live-virtax.yml)
[![Demo Video 2:54](https://img.shields.io/badge/Demo_Video-2%3A54_MP4-10b981)](https://vxpg.pages.dev/vxpg-demo.mp4)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

- **Public Live KVM CI Run:** [`actions/runs/51956258679`](https://github.com/gifarz/vxpg/actions/runs/51956258679) (`ubuntu-26.04`, Linux `7.0.0-1024-azure` KVM — bootstraps stock VirtaX `0.1.21`, loads `vxpg_tap.bpf.o`, runs `bench` + `Exp A–K, M` with `vxpg_cow.so`, uploads raw JSON receipts).
- **Demo Video (2:54, 1080p):** [`vxpg-demo.mp4`](https://vxpg.pages.dev/vxpg-demo.mp4) · **Docs & Tutorial Site:** [`vxpg.pages.dev`](https://vxpg.pages.dev) · **Full Proof Tables:** [`docs/EXPERIMENTS.md`](docs/EXPERIMENTS.md) · **CLI Reference:** [`docs/CLI.md`](docs/CLI.md) · **Reproduce:** [`docs/REPRODUCE.md`](docs/REPRODUCE.md).

## Verify Offline in 60 Seconds

```bash
npm ci && npm run build && npm test && npm run verify:evidence
```

Runs `43` TypeScript tests (plus `21` Go/eBPF tests and live `vxpg_cow.so` + `verify_heapam` container tests in CI = `64/64`) and verifies every recomputed median, invariant, 3-way CoW comparison, eBPF TCX counter, and byte-for-byte `docs/` ↔ `site/` mirror across both the 2-worker NVMe-oF TCP and L1 KVM CI artifacts.

---

## 1. Native PostgreSQL 17 C Extension (`extensions/vxpg_cow/`)

Profiling `/dev/virtax-memory` via `/proc/<vmm_pid>/smaps_rollup`, `/proc/<vmm_pid>/stat` (`minflt`), and PostgreSQL `EXPLAIN (ANALYZE, BUFFERS)` showed why CoW-forked Postgres VMs lose RAM sharing on read-only queries: VirtaX maps guest RAM as 4 KiB CoW pages, so when recently committed tuples lack `HEAP_XMIN_COMMITTED` hint bits, the first read-only `SELECT` on every fork mutates `shared_buffers` in place, dirtying `5,715/5,715` heap pages and faulting `+50–52 MiB` of `Private_Dirty` RAM per fork.

Running SQL `VACUUM (FREEZE, ANALYZE)` fixes the CoW faults but scans disk, rewrites freeze WAL, and inflates pre-capture latency. `extensions/vxpg_cow/vxpg_cow.c` (~515 LOC C, preloaded via `shared_preload_libraries = 'vxpg_cow'`) solves both hint-bit CoW copy-ups and post-fork userspace PRNG cloning directly inside PostgreSQL memory:

- **`vxpg_scrub_shared_buffers()`:** calls `XLogFlush(GetXLogInsertRecPtr())` once, indexes `MyDatabaseId` heap relations (`RELKIND_RELATION`/`TOASTVALUE`/`MATVIEW` with `HEAP_TABLE_AM_OID`, excluding indexes/sequences/temp tables), scans `BufferDescriptors` (`0..NBuffers-1`) in RAM with **zero disk reads**, and runs PostgreSQL's own `HeapTupleSatisfiesVisibility()` under `BUFFER_LOCK_SHARE` so `SetHintBits()` + `XLogNeedsFlush()` + `MarkBufferDirtyHint()` settle hint bits safely in memory.
- **`vxpg_bump_fork_epoch()` + `ExecutorStart_hook`:** allocates an atomic `fork_epoch` in PostgreSQL shared memory (`shmem_request_hook` / `shmem_startup_hook`). `vxpg-guest` invokes `vxpg_bump_fork_epoch()` inside `HOOK_AFTER_START_FROM_POINT`; on the next query in every existing or newly spawned backend, `ExecutorStart_hook` detects the epoch delta and reseeds both `pg_global_prng_state` and PostgreSQL 17's `pseudorandomfuncs.c` SQL `random()` state via `pg_strong_random()`.

### Live 3-Way CoW Comparison (`Exp M`, 80,000 rows / 45.7 MiB in `128MB` `shared_buffers`, `ghcr.io/gifarz/vxpg/pg17:8a15d08`)

| Mode (Clean Pre-Capture Source VM) | Pre-Capture Scrub | `PrepareCapture` Total | Fork `SELECT` Dirtied Blocks | Fork VMM `Private_Dirty` Delta | Fork `SELECT` Latency | `pg_amcheck` (`verify_heapam`) |
|---|---:|---:|---:|---:|---:|---:|
| **L1 KVM CI (`ubuntu-26.04`, kernel `7.0`)** | | | | | | |
| Unfrozen baseline | `0 ms` | `0 ms` | `5,715` | `+51.73 MiB` | `2,684.01 ms` | — |
| `VACUUM (FREEZE, ANALYZE)` | `343.06 ms` | `388 ms` | `0` | `+3.09 MiB` (`-94.0%`) | `373.84 ms` (`7.18×`) | — |
| **`vxpg_cow.so` in-memory scrub** | **`7.77 ms` (`44.15×` faster)** | **`57 ms`** | **`0`** | **`+6.58 MiB` (`-87.3%`)** | **`402.65 ms` (`6.67×`)** | **`0` corruptions** |
| **2-Worker NVMe-oF TCP (L3 KVM, kernel `6.17`)** | | | | | | |
| Unfrozen baseline | `0 ms` | `0 ms` | `5,715` | `+50.31 MiB` | `4,256.68 ms` | — |
| `VACUUM (FREEZE, ANALYZE)` | `1,643.50 ms` | `1,811 ms` | `0` | `+2.64 MiB` (`-94.8%`) | `1,988.66 ms` (`2.14×`) | — |
| **`vxpg_cow.so` in-memory scrub** | **`13.46 ms` (`122.1×` faster)** | **`115 ms`** | **`0`** | **`+5.10 MiB` (`-89.9%`)** | **`1,752.09 ms` (`2.43×`)** | **`0` corruptions** |

In both runs, `vxpg_scrub_shared_buffers()` scanned `16,384` buffers (`5,745` resident heap blocks, `80,015` tuples hinted, `0` disk reads), `verify_heapam('m_rows', true, false)` returned `0` corruptions on both parent and forked VMs, and sibling forks bumped `forkEpoch` (`1/1`), reseeded `5/5` backends via `ExecutorStart_hook`, and emitted distinct `random()` sequences.

---

## 2. CO-RE eBPF TCX Dataplane Verification (`services/ebpf/`)

Because VirtaX runs `vxpg-host` unprivileged (`virtax-vxpg-host`, no `CAP_BPF`), dataplane observation is cleanly privilege-separated:

- **`services/ebpf/vxpg_tap.bpf.c`:** passive, fail-open `SEC("tcx/ingress")` + `SEC("tcx/egress")` CO-RE eBPF program (always returns `TCX_NEXT`, never drops or mutates packets) counting port-5432 RX/TX bytes, packet counts, TCP RSTs, all-TCP counters, and `bpf_ktime_get_ns()` idle timestamps in `BPF_MAP_TYPE_PERCPU_HASH` (`tap_stats`).
- **`vxpg-tap-probe` (`services/ebpf/main_linux.go`):** runs with `CAP_BPF`/`CAP_NET_ADMIN` on workers, auto-discovers VirtaX TAP devices via `/sys/class/net/*/tun_flags` and interface prefixes, attaches `link.AttachTCX` (`AttachTCXIngress` + `AttachTCXEgress`), retires counters cleanly when VMs stop, pins `/sys/fs/bpf/vxpg_tap_stats`, and serves `127.0.0.1:9464/tap-stats` + atomic `/run/vxpg-tap-stats.json`.
- **`vxpg-host` (`services/host/cow.go`):** reads `ebpfTap` gracefully (degrading to `attached: false` when absent) and exposes it on `GET /cow-telemetry` and Prometheus `GET /metrics` (`vxpg_tap_pg_rx_bytes_total`, `vxpg_tap_pg_tcp_rst_total`, `vxpg_tap_idle_seconds`).

Live verified counts:
- **L1 KVM CI (`ubuntu-26.04`, Linux `7.0`):** `63` VirtaX microVM TAPs attached, `21,333` TCP packets, `158` PostgreSQL port-5432 wire packets (`19,271` B), **`0` port-5432 TCP RSTs** (`deltaPgTcpRstDuringMoveOrWake = 0`).
- **2-Worker NVMe-oF TCP (`kernel 6.17`):** `68` TAPs on `worker-0` (`290` PostgreSQL port-5432 packets / `30,071` B, `1,999` TCP packets) + `25` TAPs on `worker-1`, **`0` port-5432 TCP RSTs**.

---

## 3. Architecture

```mermaid
flowchart LR
  C["psql / ORM Pool<br/>sslmode=require · Parse/Bind"] -->|"TLS + SCRAM-SHA-256<br/>PG v3 :5432"| P["vxpg Control Plane & Proxy<br/>cluster-native or local · Bearer UI :7543"]
  P <-->|"ACID WAL"| DB["SQLite WAL Ledger<br/>Detached VirtaX Disk / ~/.vxpg/state.db"]
  P -->|"tunnel(5432) · PrepareCapture<br/>Secret Store · eBPF Networks"| API["VirtaX 0.1.21 API :7400"]
  API --> W["virtax-worker"]
  W --> E["vxpg-tap-probe (CAP_BPF)<br/>CO-RE eBPF TCX on virtax-* TAPs"]
  W --> H["vxpg-host (protoc gRPC)<br/>169.254.169.254:80 · WhoIs · /cow-telemetry"]
  E -->|"127.0.0.1:9464/tap-stats"| H
  W --> M1["main (PG17 + vxpg_cow.so)<br/>isolated eBPF net · egress=off · vxpg-guest"]
  W --> M2["dev (CoW fork + vxpg_cow.so)<br/>isolated eBPF net · egress=off · forkAudit"]
  M1 -->|"POST /event · GET /identity"| H
  M2 -->|"POST /event · GET /identity"| H
```

Core engineering components across VirtaX's native surface (`Machine`, `Disk`, `Network`, `Point` + `point.pin`, `Secret Store`, `Ingress`, `machine.move`/`moving`, `Hibernate`/`Wake`, `Tunnel`, `guest_services`, `host_services`):

| Component | Path | Responsibility |
|---|---|---|
| PG17 C extension | `extensions/vxpg_cow/` | Zero-disk-read `shared_buffers` hint-bit scrubber (`vxpg_scrub_shared_buffers`) + shmem `fork_epoch` `ExecutorStart_hook` PRNG reseed (`ghcr.io/gifarz/vxpg/pg17`). |
| CO-RE eBPF TCX probe | `services/ebpf/` | Passive `TCX_NEXT` ingress/egress probe (`vxpg_tap.bpf.c`) + `cilium/ebpf` daemon (`vxpg-tap-probe`) tracking port-5432 bytes, RSTs, and idle ns. |
| Native Guest/Host services | `services/guest/`, `services/host/`, `proto/` | Static Go `FROM scratch` binaries using `protoc` gRPC stubs (`initpb`, `hostedpb`, `vxpgpb`): LSN-aware `PrepareCapture` (`vxpg_cow` → `VACUUM FREEZE` fallback), `forkAudit` (`WhoIs` identity repair, stale backend termination, slot drop, subscription disable, `fork_epoch` bump, write probe), role password rotation, and `/cow-telemetry` + Prometheus `/metrics`. |
| Multiplexed PG v3 TLS Proxy | `src/proxy.ts`, `src/pg-backend.ts`, `src/pg-wire.ts`, `src/pg-scram.ts` | Terminates TLS (`SSLRequest → 'S'`) + RFC 7677 SCRAM-SHA-256, forwards `CancelRequest (80877102)`, runs `DISCARD ALL` on reuse, rehydrates named Extended Query `Parse`/`Bind` prepared statements & session `SET` GUCs across Hibernate→Wake, `move`, `failover`, and zero-DSN `promote`. |
| Shadow Gate, Bisect & WAL | `src/shadow.ts`, `src/migrate.ts`, `src/bisect.ts`, `src/store.ts`, `src/reconcile.ts`, `src/deploy.ts` | Decrypted wire-level TLS shadowing (SQLSTATE + streaming `DataRow` SHA-256 + p95 ratio), `vxpg migrate` lock-wait guard, `O(log N)` CoW Point regression bisector, crash-atomic `node:sqlite` WAL (`synchronous=FULL`) + orphan VM/Disk/Point/Network reconciler, and cluster-native `vxpg deploy`. |

---

## 4. Benchmarks & 13-Experiment Live Proof Summary

All numbers below come directly from runtime-recorded JSON receipts at commit `8a15d08` (GHCR tag `8a15d08`, VirtaX `0.1.21` build `8c7846ee18fee6db`, rules `10`). See [`docs/EXPERIMENTS.md`](docs/EXPERIMENTS.md) for all 13 experiments (`Exp A–M`) and full tables.

| Metric | L1 KVM CI (`ubuntu-26.04`, 1w) | 2-Worker NVMe-oF TCP (L3 KVM, 2w) |
|---|---:|---:|
| Idle template fork / Point capture / Wake (`n=3`) | **`328 ms` / `325 ms` / `320 ms`** | `3,309 ms` / `1,196 ms` / `2,035 ms` |
| Warm template vs Cold OCI boot (`n=3`, cached image) | **`483 ms` vs `2,535 ms` (`5.25×`)** | `2,638 ms` vs `20,118 ms` (`7.63×`) |
| TLS Wake-on-Connect (`psql SELECT 1`, `n=3`) | **`522 ms`** | `1,457 ms` |
| Under-load concurrent-writer fork vs `pg_dump` (Exp A) | **`2,702 ms`** vs `12,308 ms` (**`4.57×`**, `38/38` inv, `0` failed) | **`9,622 ms`** vs `91,208 ms` (**`7.80×`** med / `9.48×` ratio, **`76/76` inv**, `1,166` txns, `0` failed) |
| Warm `shared_buffers` first query (Exp B, `0` reads) | **`124.0 ms` vs `435.7 ms` (`3.51×`)** | **`2,489 ms` vs `6,412 ms` (`2.60×`)** |
| Post-identical-scan CoW RAM savings (Exp C) | **`96.8%`** (`4` br: `6.19` vs `194.25 MiB/br`) | **`80.2%`** (`12` br: `40.25` vs `203.54 MiB/br`) |
| `PrepareCapture` in-hook time vs single-phase (Exp D) | **`22 ms` vs `3,103 ms` (`141×`)** (e2e `4.25s` vs `5.62s`) | **`35 ms` vs `3,504 ms` (`100×`)** (e2e `23.0s` vs `12.1s`) |
| TLS + `Parse`/`Bind` + `SET` continuity & `CancelRequest` (Exp E, K) | `4/4` + `Parse/Bind` `0` drops, cancel **`53 ms`** | `4/4` + `Parse/Bind` `0` drops, cancel **`80 ms`** |
| Live OS `SIGKILL` SQLite WAL recovery (Exp F) | `2/2` clean (`70 ms` / `454 ms`, `0` leaks) | `2/2` clean (`116 ms` / `442 ms`, `0` leaks) |
| TLS wire shadowing & `--shadow-gate` (Exp G) | `64q` safe PASS; `10× 42703` + `10×` SHA-256 BLOCKED | `64q` safe PASS; `10× 42703` + `10×` SHA-256 BLOCKED |
| `O(log N)` CoW Point bisect `#11/16` (Exp H) | **`4` forks** (`3,156 ms`, `0` leaks) | **`4` forks** (`8,369 ms`, `0` leaks) |
| Per-branch eBPF isolation + Secret Stores + Auth (Exp J) | `13/13` PASS | `13/13` PASS |
| 2-worker live `machine.move()` & failover (Exp L) | N/A (1 worker) | **`387 ms` move (`rounds=2`) + `3,038 ms` failover (`RPO 2.9 s`), `0` drops** |
| `vxpg_cow.so` scrub + `pg_amcheck` + PRNG + eBPF TCX (Exp M) | **`7.77 ms`** (`44.15×`), `0` corrupt, `158` pg pkts / **`0` RST** | **`13.46 ms`** (`122.1×`), `0` corrupt, `290` pg pkts / **`0` RST** |

---

## 5. Quickstart

Requires VirtaX `0.1.21+`, Node.js `>= 22.5` (`node:sqlite`), and `VIRTAX_API` / `VIRTAX_API_KEY`.

1. **Register native services** — append [`cluster/services.snippet.toml`](cluster/services.snippet.toml) (pinned to immutable `linux/amd64` GHCR tag `8a15d086cbb7043962470775a77f66722868aa2d` for `host`, `guest`, `controlplane`, and `pg17`) to `cluster.toml`:
   ```bash
   ./virtax-install up cluster.toml
   vx host-service list && vx guest-service list
   ```
2. **Build, verify, and run preflight:**
   ```bash
   npm ci && npm run build && npm test && npm run verify:evidence
   node dist/cli.js init --force && node dist/cli.js doctor
   ```
3. **Run the demo or deploy cluster-native:**
   ```bash
   node dist/cli.js demo
   # Or run vxpg itself inside VirtaX (detached WAL Disk + Secret Store + Bearer auth):
   node dist/cli.js deploy --image ghcr.io/gifarz/vxpg/controlplane:8a15d086cbb7043962470775a77f66722868aa2d --wakes
   ```

See [`docs/CLI.md`](docs/CLI.md) for every command and flag.

---

## 6. Consistency Model, Trade-Offs & Honest Limits

- **`vxpg_cow.so` vs `VACUUM (FREEZE)`:** `vxpg_scrub_shared_buffers()` touches only pages already resident in `shared_buffers` (`0` disk reads, `7.77–13.46 ms` vs `343–1,644 ms` `VACUUM FREEZE`). Cold pages not resident in `shared_buffers` are untouched; `VACUUM (FREEZE)` also updates the visibility map and `pg_statistic`, yielding slightly lower post-scan `Private_Dirty` (`+2.64–3.09 MiB` vs `+5.10–6.58 MiB`) at `44×–122×` higher scrub latency. `PrepareCapture` defaults to `vxpg_cow` when installed and falls back automatically to `VACUUM (FREEZE)` on stock `postgres:17-alpine`.
- **Two-phase `PrepareCapture` end-to-end cost:** Exists to prevent VirtaX's 5 s `HOOK_BEFORE_CAPTURE` timeout from cancelling heavy `CHECKPOINT`s (all single-phase pairs aborted at our 3.5 s internal cap on 150k dirty rows). On L1 KVM CI it reduced both in-hook (`22 ms` vs `3,103 ms`) and end-to-end (`4.25 s` vs `5.62 s`); under L3 nested KVM I/O contention, full flushing costs more end-to-end (`23.0 s` vs `12.1 s` aborted) while holding in-hook time to `35 ms`.
- **Multiplexed Extended Query proxy scope:** Idle clients park at `ReadyForQuery('I')`, backends run `DISCARD ALL` on reuse, and named `Parse`/`Bind` statements + session `SET` GUCs rehydrate across Hibernate/Wake, `move`, `failover`, and `promote` (`acquireDrain()` waits up to `15 s`). Session-scoped temp tables, `LISTEN`/`NOTIFY`, and advisory locks require `--passthrough`.
- **eBPF TCX privilege separation:** Because VirtaX runs `vxpg-host` unprivileged without `CAP_BPF`, `vxpg-tap-probe` must run with `CAP_BPF`/`CAP_NET_ADMIN` on worker hosts to populate `/tap-stats` and `/sys/fs/bpf/vxpg_tap_stats`; without it, `vxpg-host` degrades cleanly (`ebpfTap.attached = false`).
- **Security & packaging edges:** Per-branch isolated eBPF networks (`egress: false` repeated on `FromPoint`), VirtaX Secret Store password rotation, Bearer API auth, and `/api/sql` `403` lockdown are verified live (Exp J). Localhost TLS uses an auto-generated self-signed X.509v3 cert (`sslmode=require`; supply a CA cert for `verify-full`), `vxpg-host` trusts cluster-local callers on read endpoints and keeps 500 `/events` in memory, and published GHCR images target `linux/amd64`.

---

## Built During the Hackathon & License

100% designed and built during the [Virtax Holiday Hackathon](https://virtax.dev/hackathon/) (21 Dec 2026 – 2 Jan 2027). Licensed under [MIT](LICENSE).
