# `vxpg`

Branchable, scale-to-zero PostgreSQL 17 co-designed with stock VirtaX (`0.1.21`–`0.1.23`) — combining a native PostgreSQL 17 C extension (`vxpg_cow.so`), an active CO-RE eBPF TCX dataplane (`vxpg_tap.bpf.c`), exact `/dev/virtax-control` ABI v2 ioctl telemetry + 64-layer lineage compaction, `protoc`-generated Go guest/host services, a hardened Extended Query TLS + SCRAM-SHA-256 wire proxy, and crash-atomic SQLite WAL reconciliation.

[![CI & GHCR](https://github.com/gifarz/vxpg/actions/workflows/ci-publish.yml/badge.svg)](https://github.com/gifarz/vxpg/actions/workflows/ci-publish.yml)
[![Live VirtaX KVM CI](https://github.com/gifarz/vxpg/actions/workflows/live-virtax.yml/badge.svg)](https://github.com/gifarz/vxpg/actions/workflows/live-virtax.yml)
[![Demo Video](https://img.shields.io/badge/Demo_Video-1080p_MP4-10b981)](https://vxpg.pages.dev/vxpg-demo.mp4)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

- **Public Live L1 KVM CI (VirtaX `0.1.23`, Linux `7.0`):** [`actions/runs/52091376010`](https://github.com/gifarz/vxpg/actions/runs/52091376010) (`7m33s`, 100% green — bootstraps stock VirtaX `0.1.23`, loads `vxpg_tap.bpf.o`, runs `bench (n=3)` + `Exp A–K` + `Exp M v2` with `vxpg_cow.so` `n=5`, `data_checksums=on`, active `TCX_DROP`, `/dev/virtax-control` ABI v2, and live multi-DB compaction).
- **Demo Video (1080p):** [`vxpg-demo.mp4`](https://vxpg.pages.dev/vxpg-demo.mp4) ([GitHub Release](https://github.com/gifarz/vxpg/releases/tag/v1.0.0)) · **Docs & Tutorial Site:** [`vxpg.pages.dev`](https://vxpg.pages.dev) · **Full 13-Experiment Matrix:** [`docs/EXPERIMENTS.md`](docs/EXPERIMENTS.md) · **Upstream VirtaX Findings:** [`docs/UPSTREAM_FINDINGS.md`](docs/UPSTREAM_FINDINGS.md) · **CLI Reference:** [`docs/CLI.md`](docs/CLI.md) · **Reproduce:** [`docs/REPRODUCE.md`](docs/REPRODUCE.md).

## Verify Offline in 60 Seconds

```bash
npm ci && npm run build && npm test && npm run verify:evidence
```

Runs `49` TypeScript tests (including an adversarial 10-kill OS `SIGKILL` chaos matrix and 65-generation CoW compaction test; plus `24` Go/eBPF tests and live PG 17.12 `vxpg_cow.so` container tests in CI = **`73/73`**) and recomputes every median, ratio, invariant, `/dev/virtax-control` ABI v2 check, active `TCX_DROP` assertion, 2-worker `5× move + 3× failover` stress metric, and all 5 byte-for-byte `docs/` ↔ `site/` mirrors offline.

---

## 1. Native PostgreSQL 17 C Extension (`extensions/vxpg_cow/`)

Profiling `/dev/virtax-memory` via `/proc/<vmm_pid>/smaps_rollup`, `minflt`, `/dev/virtax-control`, and `EXPLAIN (ANALYZE, BUFFERS)` showed why CoW-forked Postgres VMs lose memory sharing on read-only queries: VirtaX shares guest RAM as 4 KiB CoW pages, so unset MVCC `HEAP_XMIN_COMMITTED` hint bits cause the first read-only `SELECT` on every fork to mutate `5,715/5,715` heap pages in place (`+50–52 MiB` `Private_Dirty` per fork).

`extensions/vxpg_cow/vxpg_cow.c` (preloaded via `shared_preload_libraries = 'vxpg_cow'`, auto-installed in `template1`) solves both hint-bit CoW copy-ups and post-fork userspace PRNG cloning inside Postgres memory:

- **Zero-disk-read, rewrite-safe multi-DB scrubber (`vxpg_scrub_shared_buffers()`):** flushes commit WAL once, keys heap relations by full `RelFileLocator` (`spcOid`, `dbOid`, `relNumber`) with a post-`try_relation_open()` `rd_locator` rewrite guard, re-verifies buffer residency via `BufTableLookup` under `BufMappingPartitionLock` immediately before reading, and settles hint bits under `BUFFER_LOCK_SHARE` via PostgreSQL's own `HeapTupleSatisfiesVisibility()`. `vxpg-guest` automatically loops over every non-template database (`datallowconn AND NOT datistemplate`, e.g. `postgres` + `appdb`).
- **Full PRNG reseed coverage (`vxpg_bump_fork_epoch()` + `ExecutorStart_hook` + `ProcessUtility_hook`):** bumps an atomic shmem `fork_epoch` inside `HOOK_AFTER_START_FROM_POINT`; every existing or new backend detects the delta on both query execution and pure utility blocks (`DO $$ ... $$`) and reseeds `pg_global_prng_state` + SQL `random()` via `pg_strong_random()`.

### Live `Exp M v2` Results (`n = 5`, `data_checksums = on`, `80,000` rows, `ghcr.io/gifarz/vxpg/pg17:36fa749`, L1 KVM CI)

| Mode (Clean Pre-Capture VM, `data_checksums=on`) | Pre-Capture Scrub (`n=5` med) | `PrepareCapture` Total | Fork `SELECT` Dirtied | Fork VMM `Private_Dirty` | Fork `SELECT` Latency | `pg_amcheck` (`verify_heapam` + `bt_index_check`) |
|---|---:|---:|---:|---:|---:|---:|
| Unfrozen baseline | `0 ms` | `0 ms` | `5,715` | `+57.70 MiB` | `3,106.5 ms` | — |
| `VACUUM (FREEZE, ANALYZE)` | `298.52 ms` | `365 ms` | `0` | `+2.41 MiB` | `302.4 ms` | — |
| **`vxpg_cow.so` in-memory scrub** | **`45.60 ms` (`6.55×` faster)** | **`123 ms`** | **`0`** | **`+7.16 MiB` (`-87.6%`)** | **`347.2 ms` (`8.95×` faster)** | **`0` corruptions** |

- **Memory-pressure & multi-DB sub-proof (`32MB` `shared_buffers` < `44 MiB` table, `data_checksums=on`, 4 concurrent writers committing `140` txns during scrub, `CREATE DATABASE appdb`):** scanned `2,831 / 5,358` resident heap blocks (partial residency verified), **`sharedBlksRead = 0`**, scrubbed `["postgres", "appdb"]`, `appdb` post-scrub dirtied blocks = **`0`**, `verify_heapam = 0`, `bt_index_check = ok`, and `ProcessUtility_hook` reseeded PRNG on `DO $$` in `appdb`. *(On stock `data_checksums=off` in our 2-worker `0.1.21` run, `vxpg_cow.so` ran in `13.46 ms` vs `1,643.5 ms` `VACUUM FREEZE` — `122.1×` faster; with `data_checksums=on`, Postgres emits `FPI_FOR_HINT` WAL records safely.)*

---

## 2. Active CO-RE eBPF TCX Dataplane & `/dev/virtax-control` ABI v2 (`services/ebpf/`)

Because VirtaX runs `vxpg-host` unprivileged (`virtax-vxpg-host`), kernel dataplane control and `/dev/virtax-control` (`0600 root:root`) are privilege-separated into `services/ebpf/vxpg-tap-probe`:

- **Active CO-RE eBPF TCX (`services/ebpf/vxpg_tap.bpf.c`):** attaches at **`Anchor: link.Head()`** on `tcx/ingress` + `tcx/egress` (running ahead of VirtaX's own `bpf_redirect` program on `virtax-x<hex>` TAPs; see [`docs/UPSTREAM_FINDINGS.md`](docs/UPSTREAM_FINDINGS.md#10-virtax-tap-tcx-ingress-bpf_redirect-short-circuiting-tail-attached-programs)). Supports IPv4 + IPv6, tracks per-CPU RX/TX bytes, PG `:5432` RSTs, and monotonic `last_pg_ns` (`idleSeconds` wired directly into `src/proxy.ts`'s auto-hibernate reaper so active direct/tunnel clients are never hibernated mid-query), and enforces a per-TAP `tap_policy` BPF map (`pg-only` permits `:5432` + `169.254.169.254:80` and executes **`TCX_DROP`** on unauthorized outbound TCP ports).
  - **Live negative-control proof (L1 KVM CI Run `52091376010`):** baseline `forkA → forkB:4444` reachable → `POST /tap-policy {"mode":"pg-only"}` dropped `:4444` in kernel (**`+2` `TCX_DROP` packets / `148` B**) while `:5432` and `169.254.169.254:80` stayed reachable; `73` TAPs observed, `334` PG wire packets (`RX` + `TX` metered), **`0` PG TCP RSTs** (`deltaPgTcpRstDuringMoveOrWake = 0`).
- **Exact `/dev/virtax-control` ABI v2 ioctls (`services/ebpf/virtax_control_linux.go`):** calls VirtaX's `HELD` (`0xc028780c`), `REGIONS` (`0xc0287810`), and `HOLDS` (`0xc0607808`) ioctls directly against `virtax_host.ko` (`MOST_LAYERS = 64`), verified live on L1 KVM (`ABI v2`, `3` layers, `dedupRatio = 1.98×`) and on **both** workers during 2-worker `Exp L` (`dedupRatio = 1.53×`).
- **64-Layer CoW Ceiling Guard & Zero-Downtime Compaction (`vxpg compact`):** tracks `cowDepth` per branch/Point in SQLite WAL, blocks/auto-compacts before VirtaX's 64-layer ceiling, and rebases multi-DB branches onto a fresh depth-1 base disk while keeping open TLS Extended Query clients alive. **Mock vs. live scope:** the full **65-generation** auto-compaction ceiling test runs against the depth-enforcing fake control plane in [`test/compact.test.ts`](test/compact.test.ts), while **live VirtaX `0.1.23`** proves a real multi-DB depth **`4 → 1`** compaction (`4,568 ms`, `["postgres", "appdb"]`, `0` dropped TLS sessions) in Exp M v2.

---

## 3. Architecture & Comparison

```mermaid
flowchart LR
  C["psql / ORM Pool<br/>sslmode=require · Parse/Bind"] -->|"TLS + SCRAM-SHA-256<br/>PG v3 :5432"| P["vxpg Control Plane & Proxy<br/>auto-pinning · shadow gate · Bearer UI :7543"]
  P <-->|"ACID WAL"| DB["SQLite WAL Ledger<br/>Detached VirtaX Disk / ~/.vxpg/state.db"]
  P -->|"tunnel(5432) · PrepareCapture<br/>Secret Store · eBPF Networks"| API["VirtaX 0.1.23 API :7400"]
  API --> W["virtax-worker"]
  W --> E["vxpg-tap-probe (CAP_BPF)<br/>TCX Head (TCX_DROP) + /dev/virtax-control ABI v2"]
  W --> H["vxpg-host (protoc gRPC)<br/>169.254.169.254:80 · WhoIs · /cow-telemetry"]
  E -->|"127.0.0.1:9464"| H
  W --> M1["main (PG17 + vxpg_cow.so)<br/>isolated eBPF net · egress=off · vxpg-guest"]
  W --> M2["dev (CoW fork + vxpg_cow.so)<br/>isolated eBPF net · egress=off · forkAudit"]
  M1 -->|"POST /event · GET /identity"| H
  M2 -->|"POST /event · GET /identity"| H
```

### How `vxpg` on VirtaX Compares

| Capability | **`vxpg` on Stock VirtaX** | Neon (Custom Page Server) | ZFS / Btrfs Disk-Only Snapshot | `pg_dump` / `pg_restore` |
|---|---|---|---|---|
| Warm `shared_buffers` on fork | **Yes (`0` reads, `3.58×` 1st query)** | Cold compute RAM on wake | Cold (crash-recovery boot) | Cold |
| Read-only CoW hint-bit copy-up fix | **`vxpg_cow.so` (`45.6 ms`, `0` disk reads, `0` dirtied)** | Custom storage engine | Full disk CoW on hint-bit write | N/A |
| Post-fork safety (`WhoIs`, slots, subs, PRNG) | **Native guest/host services + audit telemetry** | Control-plane managed | Manual scripting | New cluster |
| Zero-drop TLS sessions across sleep / move / promote | **Yes (`Parse`/`Bind` + `SET` + auto-pin + `CancelRequest`)** | Connection pooler reconnects | Drops connections | Drops connections |
| Live cross-worker VM migration | **Yes (`360 ms` median under 8 active TLS writers)** | Compute restart | Storage replication + restart | Offline / slow |
| Hard CoW depth governance | **`/dev/virtax-control` ABI v2 + `vxpg compact` (`<64`)** | Compaction daemon | Snapshot chain retention | N/A |

---

## 4. Verified Proof Matrix & Benchmarks (`Exp A–M v2`)

All numbers come verbatim from runtime-recorded JSON receipts verified by `npm run verify:evidence` (`docs/` ↔ `site/` byte-for-byte). Full breakdown in [`docs/EXPERIMENTS.md`](docs/EXPERIMENTS.md).

| Proof / Metric | Public L1 KVM CI (`0.1.23`, `36fa749`, Run [`52091376010`](https://github.com/gifarz/vxpg/actions/runs/52091376010)) | 2-Worker NVMe-oF TCP (`0.1.23` `Exp L` at `36fa749` + `0.1.21` 450k-row `8a15d08`) |
|---|---|---|
| Idle fork / Point capture / Wake (`n=3`) | **`314 ms` / `263 ms` / `282 ms`** | `3,309 ms` / `1,196 ms` / `2,035 ms` |
| Warm template vs Cold OCI boot (`n=3`) | **`318 ms` vs `2,230 ms` (`7.01×`)** | `2,638 ms` vs `20,118 ms` (`7.63×`) |
| TLS Wake-on-Connect (`psql SELECT 1`, `n=3`) | **`456 ms`** | `1,457 ms` |
| **Exp L: Active-load 2-worker `move` & `failover`** | N/A (1 worker) | **`5× move` `360 ms` med (`298–763 ms`) + `3× failover` `2,762 ms` med (`RPO 2.2–3.1 s`), `8/8` active TLS writers, `52` txns, `0` failed, `0` lost, `0` drops, `sum=100000`, `pg_amcheck=0`, `2× /dev/virtax-control` ABI v2** |
| **Exp M v2: `vxpg_cow.so` + eBPF `TCX_DROP` + `virtax-control` + `compact`** | **`n=5` `data_checksums=on`: `45.60 ms` vs `298.52 ms` (`6.55×`), `8.95×` scan, `-87.6%` `Private_Dirty`, `0` `amcheck`, `32MB/appdb` `sharedBlksRead=0`, `TCX_DROP=+2` (`0` RST), `ABI v2` `1.98×`, live compact `4→1` (`0` drops)** | `13.46 ms` vs `1,643.5 ms` (`122.1×`, `checksums=off`), `0` `amcheck`, `68+25` TAPs / `290` PG pkts / `0` RST |
| **Exp A: Under-load concurrent-writer fork** | **`38/38` inv**, `2,423 ms` vs `9,391 ms` (**`4.01×`**), `0` failed | **`76/76` inv** (`212.7 MiB`, `8` writers, `1,166` txns, `0` failed), `9,622 ms` vs `91,208 ms` (**`7.80×`** med / `9.48×` ratio) |
| **Exp B + C: Warm cache & CoW RAM density** | First query **`109.5 ms`** (`0` reads, **`3.58×`**); **`98.8%` post-scan RAM saved** (`4` br) | First query **`2,489 ms`** (**`2.60×`**); **`80.2%` post-scan RAM saved** (`12` br) |
| **Exp D: LSN-aware two-phase `PrepareCapture`** | Hook **`13 ms`** vs `536 ms` (**`41.2×`**; e2e `3.33 s` vs `3.44 s`) | Hook **`35 ms`** vs `3,504 ms` aborted (**`100×`**; e2e `23.0 s` vs `12.1 s`) |
| **Exp E + K: TLS + `Parse`/`Bind` + `CancelRequest`** | `4/4` + `Parse`/`Bind` `0` drops, cancel **`48 ms`** | `4/4` + `Parse`/`Bind` `0` drops, cancel **`80 ms`** |
| **Exp F: Live OS `SIGKILL` WAL recovery** | **`3/3` clean** (`27 / 135 / 142 ms`, incl. Secret Store rotation, `0` leaks) | `2/2` clean (`116 / 442 ms`, `0` leaks) |
| **Exp G + H + J: Shadow gate, Bisect, Isolation** | Safe `64q` PASS / broken `10× 42703` blocked; bisect **`#11/16` in `4` forks (`2.43 s`)**; **`13/13`** eBPF + Secret Store + Auth PASS | Safe `64q` PASS / broken blocked; bisect **`#11/16` in `4` forks (`8.37 s`)**; **`13/13`** PASS |

---

## 5. Quickstart

Requires VirtaX `0.1.21+`, Node.js `>= 22.5` (`node:sqlite`), and `VIRTAX_API` / `VIRTAX_API_KEY`.

1. **Register native services** — append [`cluster/services.snippet.toml`](cluster/services.snippet.toml) (pinned to immutable `linux/amd64` GHCR tag `36fa749a6138737df529ba37d9003611b09450b8` for `host`, `guest`, `controlplane`, and `pg17`) to `cluster.toml`:
   ```bash
   ./virtax-install up cluster.toml
   vx host-service list && vx guest-service list
   ```
2. **Build, test, and verify preflight:**
   ```bash
   npm ci && npm run build && npm test && npm run verify:evidence
   node dist/cli.js init --force && node dist/cli.js doctor
   ```
3. **Run the demo, compact a deep lineage, or deploy cluster-native:**
   ```bash
   node dist/cli.js demo
   node dist/cli.js compact main
   node dist/cli.js deploy --image ghcr.io/gifarz/vxpg/controlplane:36fa749a6138737df529ba37d9003611b09450b8 --wakes
   ```

Repository layout: production control plane & proxy in [`src/`](src/), proof & benchmark harness in [`bench/`](bench/), PG17 C extension in [`extensions/vxpg_cow/`](extensions/vxpg_cow/), CO-RE eBPF TCX + `/dev/virtax-control` daemon in [`services/ebpf/`](services/ebpf/), `protoc` Go guest/host services in [`services/guest/`](services/guest/) and [`services/host/`](services/host/).

---

## 6. Consistency Model, Trade-Offs & Honest Limits

- **`vxpg_cow.so` vs `VACUUM (FREEZE)`:** `vxpg_scrub_shared_buffers()` scrubs only pages already resident in `shared_buffers` (`0` disk reads, verified at `32MB` `shared_buffers` < `44 MiB` table). Cold non-resident pages remain untouched; `VACUUM (FREEZE)` also updates the visibility map and `pg_statistic` at `6.55×` (`checksums=on`) to `122×` (`checksums=off`) higher scrub cost.
- **Two-phase `PrepareCapture` end-to-end trade-off:** Prevents VirtaX's 5 s `HOOK_BEFORE_CAPTURE` cap from aborting heavy `CHECKPOINT`s. On L1 KVM CI it lowered both in-hook (`13 ms` vs `536 ms`) and end-to-end (`3.33 s` vs `3.44 s`); under heavy L3 nested I/O it trades longer end-to-end time (`23.0 s` vs `12.1 s` aborted) to keep in-hook time at `35 ms`.
- **Proxy session pinning & pipelining:** Idle clients park at `ReadyForQuery('I')` only when `!hasUnsyncedExtended` and `!sessionPinnedReason`. Named `Parse`/`Bind` statements + common session `SET` GUCs rehydrate automatically across Hibernate/Wake, `move`, `failover`, and `promote`. Sessions using `CREATE TEMP`, `LISTEN`, `pg_advisory_lock`, `PREPARE`, or custom `SET` auto-pin to a dedicated backend until `DISCARD ALL` (use `--passthrough` if you need raw wire passthrough across all commands).
- **Kernel & CI boundaries:** `vxpg-tap-probe` requires `CAP_BPF`/`CAP_NET_ADMIN` + root `/dev/virtax-control` on worker hosts (`vxpg-host` degrades cleanly when absent). Azure GitHub Actions `ubuntu-26.04` runs VirtaX L1 KVM CI automatically (`7m33s` green); nested 2-worker QEMU inside Azure L1 Hyper-V (`kvm_amd avic=N`) is opt-in via `workflow_dispatch` (`run_2worker_nested=true`), while live 2-worker NVMe-oF TCP VirtaX `0.1.23` proofs are committed in `docs/proof-exp-l-2worker-0.1.23.json`. See [`docs/UPSTREAM_FINDINGS.md`](docs/UPSTREAM_FINDINGS.md) for all 11 upstream findings.
- **Security & architecture:** Per-branch isolated eBPF networks (`egress: false`), Secret Store rotation + `SIGKILL` secret cleanup, Bearer API auth, and `/api/sql` `403` lockdown are live-verified. Localhost TLS uses an auto-generated self-signed X.509v3 cert (`sslmode=require`; supply a CA cert for `verify-full`), and GHCR images target `linux/amd64`.

---

## Built During the Hackathon & License

100% designed and built during the [Virtax Holiday Hackathon](https://virtax.dev/hackathon/) (21 Dec 2026 – 2 Jan 2027). Licensed under [MIT](LICENSE).
