# `vxpg`

Branchable, scale-to-zero PostgreSQL 17 co-designed with unmodified stock VirtaX (`0.1.21`–`0.1.25`) — zero VMM or kernel patches. Combines a zero-TOCTOU PostgreSQL 17 C extension (`vxpg_cow.so`), a stateful default-deny CO-RE eBPF TCX firewall (`vxpg_tap.bpf.c`), exact `/dev/virtax-control` ABI v2 ioctl telemetry + live VM-to-VM binary `pg_basebackup` compaction (`58→1→65`), RPO = 0 synchronous WAL-disk cross-worker failover, `protoc`-generated Go guest/host services with a locked-down `169.254.169.254` guest boundary, and a hardened Extended Query TLS + SCRAM-SHA-256 wire proxy with fail-closed drains and SQLite WAL crash reconciliation.

[![CI & GHCR](https://github.com/gifarz/vxpg/actions/workflows/ci-publish.yml/badge.svg)](https://github.com/gifarz/vxpg/actions/workflows/ci-publish.yml)
[![Live VirtaX KVM CI](https://github.com/gifarz/vxpg/actions/workflows/live-virtax.yml/badge.svg)](https://github.com/gifarz/vxpg/actions/workflows/live-virtax.yml)
[![Demo Video](https://img.shields.io/badge/Demo_Video-1080p_MP4-10b981)](https://vxpg.pages.dev/vxpg-demo.mp4)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

- **Public Live GitHub Actions KVM CI (Stock VirtaX `0.1.25`, commit `a1b6b75`, `8m07s` GREEN):** [`actions/runs/52314427994`](https://github.com/gifarz/vxpg/actions/runs/52314427994) — `bench (n=3)` (`328 ms` idle fork) + `Exp A–K` + `Exp M v3` (`vxpg_cow.so` `n=5` `data_checksums=on` `61.88 ms`, `buffersSkippedEvicted = 827` / `sharedBlksRead = 0`, Visibility Map settling → natural `Index Only Scan` `Heap Fetches: 0` without `VACUUM`, OpenSSL `RAND_add`, `169.254.169.254` `403` admin lockdown, stateful per-VM `TCX_DROP` `+7` across UDP/ICMP/frag/spoof/conntrack, live binary `pg_basebackup` compaction `58→1→65` in `4,159 ms`).
- **Public 50-Branch Warm CoW Density Proof (Stock VirtaX `0.1.24`, `3m43s` GREEN job):** [`actions/runs/52197367008`](https://github.com/gifarz/vxpg/actions/runs/52197367008) — **50/50** live `512 MiB` PG17 branches (**`25.6 GiB` virtual RAM** on a **`15 GiB` RAM** L1 KVM runner, `200,000` rows / `116 MiB` table) booted in `16.6 s`, all 50 full table scans verified, exact `/dev/virtax-control` ABI v2 physical `HELD` RAM = **`1,958.27 MiB`** (`39.17 MiB/branch`, **`13.07×` kernel dedup**, **`92.4%` RAM saved**).
- **2-Worker NVMe-oF TCP RPO = 0 Torture Proof (`0.1.24`, `a1b6b75`):** **`100×` live `machine.move()`** (`386 ms` median, `257–854 ms`) + **`20×` consecutive hard-kill RPO = 0 failovers** (`pg_receivewal --synchronous` onto standalone VirtaX Disk, timelines `1→21`, **`240/240` post-Point commits + `614` move commits = `0` lost**, `8/8` active TLS Extended Query writers `0` drops, **`120/120` stateful eBPF policy handoffs persisted**, `pg_amcheck = 0`, `2× /dev/virtax-control` ABI v2) — alongside public GHA 2-worker Run [`52129371585`](https://github.com/gifarz/vxpg/actions/runs/52129371585) (`4m50s` GREEN).
- **Upstream VirtaX Issues Filed:** [`boxd-sh/virtax#2049`](https://github.com/boxd-sh/virtax/issues/2049) (confirmed missing `boxd` kernel module configs) & [`boxd-sh/virtax#2706`](https://github.com/boxd-sh/virtax/issues/2706) (zero-chunk `Hosted.Call` / `Inside.Call` framing + `NoSuchCaller` diagnostics) — plus 13 documented kernel/platform mechanics in [`docs/UPSTREAM_FINDINGS.md`](docs/UPSTREAM_FINDINGS.md).
- **Demo Video (1080p):** [`vxpg-demo.mp4`](https://vxpg.pages.dev/vxpg-demo.mp4) ([GitHub Release `v1.1.0`](https://github.com/gifarz/vxpg/releases/tag/v1.1.0)) · **Docs & Tutorial:** [`vxpg.pages.dev`](https://vxpg.pages.dev) · **Full Proof Matrix:** [`docs/EXPERIMENTS.md`](docs/EXPERIMENTS.md) · **CLI:** [`docs/CLI.md`](docs/CLI.md) · **Reproduce:** [`docs/REPRODUCE.md`](docs/REPRODUCE.md).

## Verify Offline in 60 Seconds (or Try Live in One Command)

```bash
npm ci && npm run build && npm test && npm run verify:evidence
```

Runs `50` TypeScript tests (including an adversarial 10-kill OS `SIGKILL` chaos matrix, fail-closed `acquireDrain()`, and 65-generation CoW compaction; plus `24` Go/eBPF tests and live PG 17.12 `vxpg_cow.so` container tests in CI = **`74/74`**) and recomputes every median, ratio, invariant, `buffersSkippedEvicted`, Visibility Map / `Index Only Scan Heap Fetches === 0`, `169.254` `403` lockdown, stateful `TCX_DROP` counters, live `58→1→65` binary compaction, 50-branch `/dev/virtax-control` `13.07×` dedup, `100×` live moves + `20×` RPO = 0 failovers, and all **7** byte-for-byte `docs/` ↔ `site/` mirrors offline. On any Ubuntu 24.04/26.04 KVM host, `./try` (`--prove` for the full suite) bootstraps stock VirtaX, builds `vxpg` + the stateful eBPF TCX probe, and runs the live demo end-to-end.

---

## 1. Zero-TOCTOU PostgreSQL 17 C Extension (`extensions/vxpg_cow/`)

Profiling `/dev/virtax-memory` via `/proc/<vmm_pid>/smaps_rollup`, `minflt`, `/dev/virtax-control`, and `EXPLAIN (ANALYZE, BUFFERS)` showed why CoW-forked Postgres VMs lose memory sharing on read-only queries: VirtaX shares guest RAM as 4 KiB CoW pages, so unset MVCC `HEAP_XMIN_COMMITTED` hint bits cause the first read-only `SELECT` on every fork to mutate `5,715/5,715` heap pages in place (`+50–52 MiB` `Private_Dirty` per fork).

`extensions/vxpg_cow/vxpg_cow.c` (preloaded via `shared_preload_libraries = 'vxpg_cow'`, auto-installed in `template1`) fixes CoW amplification, Visibility Map Index-Only Scans, and cloned userspace/OpenSSL entropy directly inside PostgreSQL shared memory:

- **Zero-TOCTOU in-memory scrubber (`vxpg_scrub_shared_buffers()`):** flushes commit WAL once, keys heap relations by full `RelFileLocator` (`spcOid`, `dbOid`, `relNumber`) with a post-`try_relation_open()` `rd_locator` rewrite guard, pins resident buffers atomically under `BufMappingPartitionLock` via `vxpg_pin_if_resident()` (`sharedBlksRead === 0`, zero TOCTOU eviction race), settles heap hint bits via `HeapTupleSatisfiesVisibility()`, sets `PD_ALL_VISIBLE` + `VISIBILITYMAP_ALL_VISIBLE` so forked branches get natural **`Index Only Scan` (`Heap Fetches: 0`) without running `VACUUM`**, scrubs shared system catalogs (`RelationMapOidToFilenumber`), and scrubs B-tree leaf `LP_DEAD` tuples. `vxpg-guest` loops over all non-template databases (`postgres` + `appdb`) and runs `syscall.Sync()` after `CHECKPOINT` so cold disk-only PITR boots never hit un-fsynced ext4 delayed-allocation NULs.
- **Complete post-fork entropy repair (`vxpg_bump_fork_epoch()`):** atomic shmem `fork_epoch` bumped inside `HOOK_AFTER_START_FROM_POINT`, checked across `ExecutorStart_hook`, `ProcessUtility_hook` (`DO $$`), and `post_parse_analyze_hook` (`PREPARE`/`Bind`), reseeding `pg_global_prng_state`, SQL `random()`, and OpenSSL's userspace DRBG via Linux `SYS_getrandom -> RAND_add/RAND_poll`.

### Live `Exp M v3` Results (`n = 5`, `data_checksums = on`, `80,000` rows, `ghcr.io/gifarz/vxpg/pg17:a1b6b75`, Public L1 KVM CI Run [`52314427994`](https://github.com/gifarz/vxpg/actions/runs/52314427994))

| Mode (Clean Pre-Capture VM, `data_checksums=on`) | Pre-Capture Scrub (`n=5` med) | `PrepareCapture` Total | Fork `SELECT` Dirtied | Fork VMM `Private_Dirty` | Fork `SELECT` Latency | `pg_amcheck` (`verify_heapam` + `bt_index_check`) |
|---|---:|---:|---:|---:|---:|---:|
| Unfrozen baseline | `0 ms` | `0 ms` | `5,715` | `+51.68 MiB` | `4,242 ms` | — |
| `VACUUM (FREEZE, ANALYZE)` | `307.79 ms` | `356 ms` | `0` | `+2.35 MiB` | `401 ms` | — |
| **`vxpg_cow.so` in-memory scrub** | **`61.88 ms` (`4.97×` faster)** | **`136 ms`** | **`0`** | **`+5.12 MiB` (`-90.1%`)** | **`432 ms` (`9.81×` faster)** | **`0` corruptions** |

- **Memory-pressure, VM settling, shared catalogs & multi-DB sub-proof (`32MB` `shared_buffers` < `44 MiB` table, `data_checksums=on`, 4 writers committing `140` txns + 3 concurrent Index Scan eviction churners, `CREATE DATABASE appdb`):** scanned `3,043 / 5,358` resident heap blocks (partial residency), **`buffersSkippedEvicted = 827`**, **`sharedBlksRead = 0`**, **`visibilityMapPagesSet = 2,657`**, natural **`Index Only Scan Heap Fetches = 0`** without `VACUUM`, **`sharedCatalogBuffersScanned = 6`**, **`indexPagesScanned = 253`**, **`opensslReseeds = 4`**, scrubbed `["postgres", "appdb"]` (`appdb` dirtied = `0`, `verify_heapam = 0`, `bt_index_check = ok`, `DO $$` PRNG reseeded). *(On `data_checksums=off` in our `0.1.21` run, `vxpg_cow.so` ran in `13.46 ms` vs `1,643.5 ms` `VACUUM FREEZE` — `122.1×` faster.)*

---

## 2. Stateful Default-Deny eBPF TCX Firewall, Locked Host Boundary & Compaction (`services/ebpf/`, `services/host/`)

- **Hardened `169.254.169.254:80` guest boundary (`services/host/main.go`):** Exposes strictly `/health`, `/identity` (sanitized), and `/event` (WhoIs-scoped to caller's verified `mch_...` ID) on `169.254.169.254:80`. Admin routes (`/tap-policy`, `/probe`, `/events`, `/cow-telemetry`, `/metrics`) return **`403`** to guests and bind exclusively to an authenticated host-only admin listener (`:9465` + Bearer token).
- **Stateful default-deny CO-RE eBPF TCX firewall (`services/ebpf/vxpg_tap.bpf.c`):** Attaches at **`Anchor: link.Head()`** ahead of VirtaX's `bpf_redirect` program on `virtax-x<hex>` TAPs. In `pg-only` mode:
  - Allows only L2 ARP, ICMPv6 Neighbor Discovery (`133–136`), verified `169.254.169.254:80`, and replies matching an active **`pg_conntrack` (`BPF_MAP_TYPE_LRU_HASH`, 65,536 entries)** inbound `:5432` session (plus opt-in `VXPG_POLICY_FLAG_ALLOW_OUTBOUND_PG` for standby `pg_receivewal` / `pg_basebackup`).
  - Drops all non-TCP protocols (UDP/DNS/QUIC, ICMP), IPv4 fragments (`IP_MF` / non-zero offset, closing `boxd-sh/virtax#2491` class) and IPv6 extension headers, IPv4 source-IP spoofing (`saddr != expected_guest_ipv4` from `Hosted/WhoIs`), and unsolicited covert `sport == 5432` packets.
  - **Live adversarial negative-control proof (Run [`52314427994`](https://github.com/gifarz/vxpg/actions/runs/52314427994)):** Guest `169.254` `403` lockdown **5/5 PASS**; single-TAP targeted `virtax-x35669b6` (`attr=2`, sibling observed unrestricted in `observe` mode), **`+7` kernel `TCX_DROP` packets** (`nonTcp=+2` UDP+ICMP, `frag=+1`, `spoof=+1`, `conntrack=+1`), tracked inbound `psql :5432` passed (`inboundPgConntrackPassed=true`), **`0` PG TCP RSTs** across `73` TAPs (`356` PG wire pkts). Policy persists across `move()` and `failover()` (`120/120` transitions in `Exp L`), clearing departed workers so reused per-network IPs never inherit stale rules.
- **Exact `/dev/virtax-control` ABI v2 & Live `58→1→65` Binary `pg_basebackup` Compaction:** Calls VirtaX's `HELD`, `REGIONS`, and `HOLDS` ioctls (`MOST_LAYERS = 64`), drives **50-branch** density telemetry (**`1,958.27 MiB` physical `HELD` / `13.07×` kernel dedup / `92.4%` RAM saved**), and compacts deep branches live via VM-to-VM binary `pg_basebackup -Fp -Xs` with zero Node.js buffering — proven live from **depth `58 → 1` (continued live to generation `65`)** in **`4,159 ms`** (`65.3 MB`), dropping `/dev/virtax-control` kernel layers **`29 → 2`** while preserving custom role `vxpg_app_ro`, `GRANT`s, `["postgres", "appdb"]`, and open TLS Extended Query clients (`0` drops).

---

## 3. RPO = 0 Synchronous WAL Failover & Architecture

```mermaid
flowchart LR
  C["psql / ORM Pool<br/>sslmode=require · Parse/Bind"] -->|"TLS + SCRAM-SHA-256<br/>PG v3 :5432"| P["vxpg Control Plane & Proxy<br/>fail-closed drain · shadow gate · Bearer UI :7543"]
  P <-->|"ACID WAL"| DB["SQLite WAL Ledger<br/>Detached VirtaX Disk / ~/.vxpg/state.db"]
  P -->|"tunnel(5432) · PrepareCapture<br/>Secret Store · eBPF Networks"| API["VirtaX 0.1.25 API :7400"]
  API --> W0["Worker 0 (Primary)<br/>vxpg-tap-probe (TCX Head + ABI v2)<br/>vxpg-host (:80 guest / :9465 admin)"]
  API --> W1["Worker 1 (Standby)<br/>pg_receivewal --synchronous<br/>Standalone VirtaX WAL Disk"]
  W0 --> M1["main (PG17 + vxpg_cow.so)<br/>egress=off · vxpg-guest · sync_commit=on"]
  M1 -->|"synchronous WAL stream (RPO=0)"| W1
```

- **RPO = 0 cross-worker failover (`enableSyncWal()` + `failoverBranch()`):** Runs `pg_receivewal --synchronous` on the surviving worker writing onto a standalone VirtaX Disk (`synchronous_commit = on`, `synchronous_standby_names = 'vxpg_wal_sync'`, under `pg-only` + `allowOutboundPg: true` eBPF policy). When the primary VM/worker is hard-killed mid-load, `failoverBranch()` boots the replacement PG17 VM on the surviving worker from the recovery Point's boot disk, mounts the WAL Disk, replays every byte through the final `.partial` segment via `recovery.signal`, and promotes with **zero lost committed transactions** and **zero dropped TLS sessions** (`20/20` consecutive failovers across timelines `1→21`, `240/240` post-Point commits verified).
- **Fail-closed `acquireDrain()` (`src/proxy.ts`):** Planned transitions (`hibernate`, `move`, `compact`, `promote`) never sever active in-flight transactions on timeout unless `--force` is explicitly passed.

---

## 4. Verified Proof Matrix (`Exp A–N`, Stock VirtaX `0.1.21`–`0.1.25`)

All numbers come verbatim from runtime-recorded JSON receipts verified offline by `npm run verify:evidence` (**7** byte-for-byte `docs/` ↔ `site/` mirrors). Full 14-experiment breakdown in [`docs/EXPERIMENTS.md`](docs/EXPERIMENTS.md).

| Proof / Metric | Public L1 KVM CI (`0.1.25`, `a1b6b75`, Run [`52314427994`](https://github.com/gifarz/vxpg/actions/runs/52314427994)) & 50-Branch Density (`0.1.24`, Run [`52197367008`](https://github.com/gifarz/vxpg/actions/runs/52197367008)) | 2-Worker NVMe-oF TCP RPO = 0 Torture (`0.1.24`, `a1b6b75`) & Public GHA 2-Worker (`0.1.23`, Run [`52129371585`](https://github.com/gifarz/vxpg/actions/runs/52129371585)) |
|---|---|---|
| **Exp N: 50-Branch Warm CoW Density** | **`50/50` live `512 MiB` branches (`25.6 GiB` virtual on `15 GiB` RAM):** boot `16.6 s`, 50/50 scans verified, `/dev/virtax-control` `HELD` = **`1,958.27 MiB`** (`39.17 MiB/branch`, **`13.07×` dedup**, **`92.4%` RAM saved**) | 12-branch 450k-row `0.1.21`: **`80.2%` post-scan RAM saved** (`40.25` vs `203.54 MiB/branch`, `12/12` verified) |
| **Exp L: Active-Load 2-Worker Move + RPO = 0 Failover** | Public GHA 2-worker (`4m50s` GREEN): `2× move` `669 ms` med + `1× failover` `3,801 ms`, `4/4` TLS writers, `0` drops/lost, `amcheck=0`, `2× ABI v2` (`2.09×`) | **`100× live move` `386 ms` med (`257–854 ms`) + `20× RPO=0 failovers` (`19.54 s` med, `walReplay 13.89 s`, `RPO = 0 s`), `8/8` TLS writers, `614` move + `240/240` post-Point txns (`0` lost/failed/drops), `120/120` eBPF policy persisted, `amcheck=0`, `2× ABI v2`** |
| **Exp M v3: `vxpg_cow.so` + Stateful eBPF + `58→1→65` Compact** | `n=5` `checksums=on`: **`61.88 ms`** vs `307.79 ms` (`4.97×`), `-90.1%` `Private_Dirty`, `9.81×` scan, `0` `amcheck`; `32MB/appdb`: **`827` evicted skipped, `0` reads, `VM=2,657`, `IOS Heap Fetches=0`, `sharedCat=6`, `sslReseed=4`**; `169.254` `403` 5/5 + per-VM stateful `TCX_DROP` `+7` (`0` RST); live **`pg_basebackup` `58→1→65` (`4.16 s`, `29→2` layers, roles/GRANTs OK, `0` drops)** | `0.1.21` (`checksums=off`): `13.46 ms` vs `1,643.5 ms` (`122.1×`), `0` `amcheck`, `68+25` TAPs / `0` PG RST |
| **Bench (`n=3`): Idle Fork / Capture / Wake / WoC** | **`328 ms` / `279 ms` / `271 ms` / `508 ms`** (Warm `360 ms` vs Cold `2,288 ms` = `6.36×`) | `0.1.21` L3: `3,309 ms` / `1,196 ms` / `2,035 ms` / `1,457 ms` |
| **Exp A + B + C: Under-Load Fork, Warm Cache & Density** | `38/38` inv (`2,372 ms` vs `9,551 ms` `pg_dump`, **`4.14×`**); warm 1st query **`114.5 ms`** (`0` reads, **`3.47×`**); 4-br **`90.8%` post-scan RAM saved** | `0.1.21` 212.7 MiB / 8 writers: **`76/76` inv** (`1,166` txns, `0` failed, **`7.80×` med / `9.48×` ratio**); warm `2,489 ms` (`2.60×`) |
| **Exp D + E + K: `PrepareCapture`, TLS + `Parse`/`Bind` + `Cancel`** | Hook **`24 ms`** vs `1,320 ms` (**`55×`**; faster e2e `3.45 s` vs `3.53 s`); `4/4` TLS + `Parse`/`Bind` `0` drops; promote `850 ms` (`26 ms` query); cancel **`47 ms`** | Hook `35 ms` vs `3,504 ms` aborted (`100×`); `4/4` + `Parse`/`Bind` `0` drops; cancel `80 ms` |
| **Exp F + G + H + I + J: `SIGKILL`, Shadow, Bisect, Hint A/B, Isolation** | **`3/3` live `SIGKILL`** (`27–154 ms`); safe `64q` PASS / broken `10× 42703` blocked; bisect **`#11/16` in `4` forks (`2.51 s`)**; Exp I `-95.5%` `Private_Dirty` (`8.51×`, `hostObs=true`); `13/13` eBPF + Secret Store + Auth PASS | `2/2` live `SIGKILL`; shadow gate PASS/blocked; bisect `#11/16` in `4` forks (`8.37 s`); Exp I `-85.6%`; `13/13` PASS |

---

## 5. Quickstart

Requires VirtaX `0.1.21+`, Node.js `>= 22.5` (`node:sqlite`), and `VIRTAX_API` / `VIRTAX_API_KEY`.

1. **Register native services** — append [`cluster/services.snippet.toml`](cluster/services.snippet.toml) (pinned to immutable `linux/amd64` GHCR tag `a1b6b7583840530dabfb115e0ed38832e5e34fbc` for `host`, `guest`, `controlplane`, and `pg17`) to `cluster.toml`:
   ```bash
   ./virtax-install up cluster.toml
   vx host-service list && vx guest-service list
   ```
2. **Verify offline or run live:**
   ```bash
   npm ci && npm run build && npm test && npm run verify:evidence
   ./try                      # one-command Ubuntu KVM bootstrap + stateful eBPF + live demo
   node dist/cli.js init --force && node dist/cli.js doctor
   node dist/cli.js demo
   node dist/cli.js compact main
   node dist/cli.js deploy --image ghcr.io/gifarz/vxpg/controlplane:a1b6b7583840530dabfb115e0ed38832e5e34fbc --wakes
   ```

Repository layout: production control plane & proxy in [`src/`](src/), proof & benchmark harness in [`bench/`](bench/), PG17 C extension in [`extensions/vxpg_cow/`](extensions/vxpg_cow/), stateful CO-RE eBPF TCX + `/dev/virtax-control` daemon in [`services/ebpf/`](services/ebpf/), `protoc` Go guest/host services in [`services/guest/`](services/guest/) and [`services/host/`](services/host/).

---

## 6. Consistency Model, Trade-Offs & Honest Limits

- **RPO = 0 synchronous WAL failover trade-off:** Enabling `enableSyncWal()` runs a `256 MiB` standby `pg_receivewal --synchronous` VM on the surviving worker and incurs network RTT on commit (`synchronous_commit = on`) plus a cold PITR boot (`16.9–22.8 s` on nested 2-worker KVM) to replay `.partial` WAL segments with `0` lost commits. Branches that prefer sub-3 s warm Point recovery over RPO = 0 can omit sync WAL (`point-only` mode).
- **`vxpg_cow.so` vs `VACUUM (FREEZE)`:** `vxpg_scrub_shared_buffers()` scrubs only pages already resident in `shared_buffers` (`0` disk reads, verified at `32MB` `shared_buffers` < `44 MiB` table). Cold non-resident pages remain untouched; `VACUUM (FREEZE)` scans all disk blocks and updates `pg_statistic` at `4.97×` (`checksums=on`) to `122×` (`checksums=off`) higher scrub cost.
- **Proxy session pinning & fail-closed drain:** Idle clients park at `ReadyForQuery('I')` only when `!hasUnsyncedExtended` and `!sessionPinnedReason`. Named `Parse`/`Bind` statements + common session `SET` GUCs rehydrate automatically across Hibernate/Wake, `move`, `failover`, and `promote`. Sessions using `CREATE TEMP`, `LISTEN`, `pg_advisory_lock`, `PREPARE`, or custom `SET` auto-pin to a dedicated backend until `DISCARD ALL` (use `--passthrough` for raw wire passthrough). `acquireDrain()` fails closed if transactions remain open at timeout unless `--force` is passed.
- **Kernel & CI boundaries:** `vxpg-tap-probe` requires `CAP_BPF`/`CAP_NET_ADMIN` + root `/dev/virtax-control` on worker hosts (`vxpg-host` degrades cleanly when absent). VirtaX `0.1.25` tightened placement admission checks on oversubscribed `50 × 512 MiB` VMs on a `15 GiB` runner; the 50-branch warm density receipt (`92.4%` RAM saved / `13.07×` kernel dedup) was recorded live on VirtaX `0.1.24` (Run [`52197367008`](https://github.com/gifarz/vxpg/actions/runs/52197367008)). Localhost TLS uses a self-signed X.509v3 cert (`sslmode=require`), and GHCR images target `linux/amd64`. See [`docs/UPSTREAM_FINDINGS.md`](docs/UPSTREAM_FINDINGS.md) for all 13 findings.

---

## Built During the Hackathon & License

100% designed and built during the [Virtax Holiday Hackathon](https://virtax.dev/hackathon/) (21 Dec 2026 – 2 Jan 2027). Licensed under [MIT](LICENSE).
