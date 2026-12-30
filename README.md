# `vxpg`

PostgreSQL 17 co-designed with unmodified stock `virtax 0.1.27` (`rules 15`, zero VMM or kernel patches).

When you fork, hibernate, fail over, or merge live PostgreSQL microVMs on stock `virtax`, four real systems problems appear: read-only hint-bit CoW copy-ups and cloned auth CSPRNG state, dropped TCP sessions during `machine.hibernate()`, multi-second write outages and lost commits on worker `kill -9`, and diverging branches that can only be swapped wholesale. `vxpg` solves all four directly inside PostgreSQL shared memory (`vxpg_cow.so`), Linux kernel eBPF (`vxpg_tap.bpf.c`), native Go host/guest services, and a transaction-multiplexed TLS wire proxy — proven live in a **3/3 green public GitHub Actions `virtax 0.1.27` (`rules 15`) KVM run** ([`52723810954`](https://github.com/gifarz/vxpg/actions/runs/52723810954) @ `b0203ca`, `9m 51s` wall time).

- **CoW RAM density & zero-ANALYZE C extension (`Exp N`, `Exp M v4`):** `50/50` live `512 MiB` branches (`25.6 GiB` virtual on `15 GiB` RAM) hold `1,820.96 MiB` in `/dev/virtax-control` RAM (`36.42 MiB/br`, **`14.06×` RAM dedup**, `92.9%` saved) with **`1,791.75 MiB` actively paged** via `0.1.27` `put_away`. `vxpg_cow.so` scrubs resident `shared_buffers` in `66.67 ms` (`0` disk reads, `-90.3%` `Private_Dirty`, `Index Only Scan` `Heap Fetches: 0` without `VACUUM` or `ANALYZE`), reseeds auth CSPRNG via `mmap` + `pthread_atfork()` (`10/10` SCRAM nonces, `0` collisions), and compacts depth `58 → 1 → 65` via VM-to-VM `pg_basebackup`.
- **Hibernated live-VM RFC 7323 eBPF keepalive + zero-RTO `AF_PACKET` replay (`Exp O`):** On a real hibernated `virtax` PG17 microVM (`326 ms` hibernate, zero proxy in the TCP data path), `vxpg_tcx_ingress` echoes **`5/5` RFC 7323 TCP Timestamp keepalive ACKs** in-kernel via `bpf_redirect()`, captures the `132 B` waking SQL frame into `BPF_MAP_TYPE_RINGBUF` (`9.37 ms` detect), and replays it via `AF_PACKET` onto the woken PG17 TAP (`478.77 ms` wake query on the exact same port `48086 → 48086`).
- **Sub-second autonomous mid-write `kill -9 virtax-vmm` RPO = 0 failover (`Exp L`):** Detects primary VMM `SIGKILL` autonomously in `10–32 ms` under 4 active TLS writers, promotes a pre-warmed hot standby in **`680 ms` median (`621–706 ms`**, `0 ms` dial, `1–7 ms` proxy overhead above `pg_promote(true, 30)` on `virtax 0.1.27` NVMe-oF TCP), preserves **`191/191` post-Point commits (`0` lost)** and `4/4` TLS sessions (`0` drops), and auto-rearms automatically (`12.9–13.1 s`).
- **Conflict-checked, fork-rehearsed, atomic `xmin`-CAS live branch merge (`vxpg merge`, `Exp P`):** Tracks deltas strictly inside a child-local `test_decoding` slot (`0` slots on `main`, Stage 4 consume pinned to `upto_lsn`), rejects `WRITE_WRITE_CONFLICT` + `INSERT_CONFLICT` with `0` target writes, rehearses every merge on an isolated CoW fork (`961 ms`, `pg_amcheck = 0 / 2 idx`), and commits atomically via `REPEATABLE READ` `xmin`-CAS (`316 ms`, SQLSTATE `40001` concurrent-race rollback, `0` leaked VMs).

![vxpg Live Stock virtax 0.1.27 Proof Summary](docs/vxpg-proof-summary.svg)

**Demo Video (1080p, `2:56`):** [`vxpg-demo.mp4`](https://vxpg.pages.dev/vxpg-demo.mp4) ([GitHub Release `v1.5.0`](https://github.com/gifarz/vxpg/releases/tag/v1.5.0), recorded on `0.1.26`; live receipts below upgraded to `0.1.27`) · **3/3 Green 0.1.27 CI:** [`52723810954`](https://github.com/gifarz/vxpg/actions/runs/52723810954) · **Docs & Tutorial:** [`vxpg.pages.dev`](https://vxpg.pages.dev) · **Proof Matrix:** [`docs/EXPERIMENTS.md`](docs/EXPERIMENTS.md) · **CLI:** [`docs/CLI.md`](docs/CLI.md) · **Reproduce:** [`docs/REPRODUCE.md`](docs/REPRODUCE.md) · **Upstream Issues (confirmed by `laurci`):** [`#3077`](https://github.com/boxd-sh/virtax/issues/3077) · [`#3078`](https://github.com/boxd-sh/virtax/issues/3078)

### Systems Core Breakdown

| Layer | Language | Primary Files | Role |
|---|---|---|---|
| **PostgreSQL 17 C extension** | **C** (`~1.6k` LOC) | [`extensions/vxpg_cow/vxpg_cow.c`](extensions/vxpg_cow/vxpg_cow.c) | Zero-TOCTOU `shared_buffers` hint-bit / Visibility Map / B-tree `LP_DEAD` scrubber + `mmap` `pthread_atfork()` auth CSPRNG repair |
| **CO-RE eBPF TCX dataplane** | **eBPF C** (`~1.2k` LOC) | [`services/ebpf/vxpg_tap.bpf.c`](services/ebpf/vxpg_tap.bpf.c) | Head-anchored stateful default-deny firewall + dual-stack RFC 7323 hibernated keepalive offload + `BPF_RINGBUF` 16-frame burst wake capture |
| **Worker / Guest / Host daemons** | **Go** (`~3.7k` LOC) | [`services/ebpf/`](services/ebpf/), [`services/guest/`](services/guest/), [`services/host/`](services/host/) | Netlink `0 ms` TAP attach, `AF_PACKET` (`0x0800`/`0x86DD`) zero-RTO replay, `/dev/virtax-control` ABI v2 ioctls, `protoc` gRPC guest/host (`Hosted/WhoIs`, `Hosted/Call`) |
| **Control plane & PG v3 wire proxy** | **TypeScript** (`src/`) | [`src/proxy.ts`](src/proxy.ts), [`src/virtax.ts`](src/virtax.ts), [`src/merge.ts`](src/merge.ts) | TLS/SCRAM Extended Query multiplexer, autonomous `kill -9` failover, `xmin`-CAS `vxpg merge`, SQLite WAL crash recovery, `O(log N)` Point bisection |

## Verify Offline in 60 Seconds (or Try Live in One Command)

```bash
npm ci && npm run build && npm test && npm run verify:evidence
```

Runs **`67` TypeScript tests** (including `vxpg merge` parser/coalescer/conflict/`xmin`-CAS + `upto_lsn` pinning tests, autonomous hot-standby failover + safe read-only replay classification, 63-byte `NAMEDATALEN` shadow statement isolation, 10-kill OS `SIGKILL` SQLite WAL chaos matrix, fail-closed drains, and 65-generation `pg_basebackup` compaction; plus **`26` Go/eBPF tests** including `AF_PACKET` L2/IPv4 frame rewriting and live PG 17.12 `vxpg_cow.so` + `/proc/self/pagemap` container tests in CI = **`93` unit/integration tests**) and recomputes every aggregate across all **10** committed JSON receipts and **9** byte-for-byte `docs/` ↔ `site/` mirrors offline. On any Ubuntu 24.04/26.04 KVM host, `./try` (`--prove` for the full suite) bootstraps stock `virtax`, builds `vxpg` + the eBPF probe, and runs the live demo end-to-end.

---

## 1. Native PostgreSQL 17 C Extension (`extensions/vxpg_cow/`)

`virtax` shares guest RAM across forks as write-protected 4 KiB CoW pages in `/dev/virtax-memory`. On an unfrozen Postgres fork, the first read-only `SELECT` mutates `HEAP_XMIN_COMMITTED` hint bits across every 8 KiB heap page in `shared_buffers` (`5,715/5,715` dirtied blocks, `+50.93–56.01 MiB` `Private_Dirty` per fork).

`extensions/vxpg_cow/vxpg_cow.c` (`shared_preload_libraries = 'vxpg_cow'`, pre-installed in `template1`) solves CoW amplification, Visibility Map planning, and cloned auth/session entropy directly inside Postgres memory:

- **Zero-TOCTOU in-memory scrubber (`vxpg_scrub_shared_buffers()`):** flushes commit WAL once, keys relations by full `RelFileLocator` with a post-open `rd_locator` rewrite guard, pins resident buffers atomically under `BufMappingPartitionLock` via `vxpg_pin_if_resident()` (`sharedBlksRead === 0`), sets heap hint bits, verifies `PageGetLSN(page)` across the share→exclusive lock upgrade before marking `PD_ALL_VISIBLE` + `VISIBILITYMAP_ALL_VISIBLE` (guarded by `!RecoveryInProgress()` with PG17 `visibilitymap_set(..., InvalidXLogRecPtr, ...)` internal `log_heap_visible()` WAL logging), updates **`pg_class.relallvisible` in-place** (`systable_inplace_update_begin/finish()`) so forked branches plan natural **`Index Only Scan` (`Heap Fetches: 0`) without `VACUUM` or `ANALYZE`**, and scrubs shared catalogs + B-tree `LP_DEAD` leaves across all non-template databases.
- **Auth-time post-fork CSPRNG repair (`/dev/shm/vxpg_fork_epoch`):** maps a lock-free 4 KiB epoch page (`MAP_SHARED`) and registers **`pthread_atfork(NULL, NULL, vxpg_atfork_child)`** + **`ClientAuthentication_hook`**. `vxpg-guest` bumps the mmap epoch as the very first line of `HOOK_AFTER_START_FROM_POINT` (`< 10 µs`), so even though `virtax 0.1.27` (`#2980`) fixes guest kernel RNG wake collisions, every forked Postgres backend also reseeds its cloned userspace `pg_global_prng_state` and OpenSSL DRBG (`SYS_getrandom -> RAND_add/RAND_poll`) **before** TLS `ServerHello.random` or SCRAM-SHA-256 nonces are generated (plus `ExecutorStart_hook`, `ProcessUtility_hook`, and `post_parse_analyze_hook`).
- **`/proc/self/pagemap` soft-dirty profiling (`vxpg_pagemap_breakdown()`):** Separately measures bit-55 soft-dirty 4 KiB pages on `BufferBlocks` vs `BufferDescriptors`. In PG 17.12 Linux 7.0 CI (Run [`52723314867`](https://github.com/gifarz/vxpg/actions/runs/52723314867)), post-scrub full scans dirty **`0.000 MiB` (`0/3,120` pages) in `BufferBlocks`** and only **`0.141 MiB` (`36/65` pages) in `BufferDescriptors`** (pin/clock-sweep counters).

### Live `Exp M v4` Results (`n = 5`, `data_checksums = on`, `80,000` rows, `virtax 0.1.27` CI Run [`52723810954`](https://github.com/gifarz/vxpg/actions/runs/52723810954))

| Mode (`data_checksums=on`) | Pre-Capture Scrub (`n=5` med) | `PrepareCapture` Total | Fork `SELECT` Dirtied | Fork VMM `Private_Dirty` | Fork `SELECT` Latency | `pg_amcheck` |
|---|---:|---:|---:|---:|---:|---:|
| Unfrozen baseline | `0 ms` | `0 ms` | `5,715` | `+56.01 MiB` | `3,215 ms` | — |
| `VACUUM (FREEZE, ANALYZE)` | `283.15 ms` | `340 ms` | `0` | `+2.28 MiB` | `361 ms` | — |
| **`vxpg_cow.so` in-memory scrub** | **`66.67 ms` (`4.25×` faster)** | **`141 ms`** | **`0`** | **`+5.43 MiB` (`-90.3%`)** | **`387 ms` (`8.30×` faster)** | **`0` corruptions** |

- **32MB pressure + multi-DB (`appdb`) + zero-ANALYZE IOS:** scanned `3,044/5,358` blocks, `buffersSkippedEvicted = 1`, `sharedBlksRead = 0`, `visibilityMapPagesSet = 2,659`, **`relallvisibleUpdates = 2` (`relallvisible = 1,072`)**, **`indexOnlyScanWithoutAnalyze = true` (`Heap Fetches = 0`)**, `sharedCatalogBuffersScanned = 6`, `indexPagesScanned = 253`, `opensslReseeds = 7`, `140` concurrent writer txns, `appdb` dirtied = `0`, `amcheck = 0`.
- **Auth-time CSPRNG:** `mmapEpochActive = true`, `atforkAuthReseeds = 24`, `clientAuthReseeds = 24`, **`scramNoncesTested = 10` (`scramNonceCollisions = 0`)**. *(On `data_checksums=off` in `0.1.21`, `vxpg_cow.so` ran in `13.46 ms` vs `1,643.5 ms` `VACUUM FREEZE` — `122.1×` faster.)*

---

## 2. Kernel eBPF TCX Firewall, RFC 7323 + Zero-RTO Replay Keepalive Gate & `/dev/virtax-control` (`services/ebpf/`, `services/host/`)

- **Locked `169.254.169.254:80` guest boundary (`services/host/main.go`):** Exposes strictly `/health`, sanitized `/identity`, and WhoIs-scoped `/event` on `169.254.169.254:80`. Admin routes (`/tap-policy`, `/hibernate-gate`, `/probe`, `/events`, `/cow-telemetry`, `/metrics`) return **`403`** to guests (`5/5` verified live) and bind exclusively to an authenticated host-only listener (`:9465` + constant-time Bearer token).
- **Netlink `0 ms` Stateful Default-Deny TCX Firewall (`services/ebpf/vxpg_tap.bpf.c`, `netlink_linux.go`):** Attaches at `Anchor: link.Head()` ahead of `virtax`'s `bpf_redirect` program via a `NETLINK_ROUTE` (`RTMGRP_LINK`) watcher (`777` events handled, `70` live attachments, zero 250 ms polling window). In `pg-only` mode: allows only ARP, ICMPv6 NDP (`133–136`), `169.254.169.254:80`, and replies matching an active 65,536-entry **`pg_conntrack`** LRU inbound `:5432` session (plus opt-in `allowOutboundPg` for standby streaming replication); drops UDP, ICMP, IPv4 fragments (`boxd-sh/virtax#2491` class), IPv6 extension headers, IPv4 + IPv6 source-IP spoofing (`expected_guest_ipv4` + `expected_guest_ipv6`), and covert `sport == 5432` packets (`+7` live kernel drops on single TAP `virtax-xe3c7efc`, sibling in `observe`, `0` PG TCP RSTs across `73` TAPs / `616` PG packets).
- **Live-VM RFC 7323 Keepalive Offload + `AF_PACKET` Zero-RTO Wake Replay (`vxpg_tcx_ingress`, `Exp O`):** Passively tracks `(snd_nxt, rcv_nxt, rcv_wnd)` per peer client TAP and caches the server VM's guest MAC (`tap_mac`) while awake (dual-stack IPv4 + IPv6 `hibernated_conns6`). When `hibernateBranch()` hibernates a real `virtax` PG17 microVM (`326 ms`), it arms `hibernated_servers` scoped strictly to peer client TAP `ifindex`es on that isolated `virtax` network. While the PG17 VM is genuinely **`hibernated`** (`0` CPU/RAM), `vxpg_tcx_ingress` echoes **`5/5` 66-byte RFC 7323 TCP Timestamp keepalive ACKs** (`[NOP, NOP, Kind=8, Len=10, reply_tsval, cli_tsval]`, zero `bpf_skb_adjust_room`) directly in-kernel via `bpf_redirect()`. When SQL arrives on the exact same TCP socket (`port 48086 → 48086`), eBPF captures the **`132 B` raw waking frame** via `bpf_skb_load_bytes` into `BPF_MAP_TYPE_RINGBUF` (`9.37 ms` detect), wakes the VM via `wakeBranch()`, and **`vxpg-tap-probe` rewrites L2 dst/src MAC + IPv4 TTL/checksum and injects the buffered frame directly onto the woken PG17 VM's TAP via `AF_PACKET`** (`wakePacketsReplayed = 1`, **`478.77 ms` end-to-end wake query**, zero proxy in TCP data path).
- **Exact `/dev/virtax-control` ABI v2 & Live `58→1→65` Binary Compaction:** Calls `HELD`, `REGIONS`, and `HOLDS` ioctls (`MOST_LAYERS = 64`), drives **50-branch** active `put_away` telemetry (**`1,820.96 MiB` RAM + `1,791.75 MiB` `put_away`**, **`14.06×` RAM dedup**, **`92.9%` RAM saved** on `0.1.27`), and compacts deep branches live via VM-to-VM binary `pg_basebackup -Fp -Xs` (**depth `58 → 1 → 65` in `4,495 ms`**, `65.3 MB`, layers `29 → 4`, preserving custom roles, GRANTs, user `postgresql.auto.conf` **`work_mem = 17MB`**, and `0` dropped TLS sessions).

---

## 3. Autonomous `kill -9` RPO = 0 Failover, Live Branch Merge & Architecture

```mermaid
flowchart LR
  C["psql / ORM Pool<br/>sslmode=require · Parse/Bind"] -->|"TLS + SCRAM-SHA-256<br/>PG v3 :5432"| P["vxpg Control Plane & Proxy<br/>auto-failover · merge · ringbuf-wake · shadow · UI :7543"]
  P <-->|"ACID WAL"| DB["SQLite WAL Ledger<br/>Detached virtax Disk / ~/.vxpg/state.db"]
  P -->|"tunnel(5432) · PrepareCapture<br/>Secret Store · eBPF Networks"| API["virtax 0.1.27 API :7400 (rules 15)"]
  API --> W0["Worker 0 (Primary)<br/>vxpg-tap-probe (Netlink TCX + RFC7323 Replay + ABI v2)<br/>vxpg-host (:80 guest / :9465 admin)"]
  API --> W1["Worker 1 (Hot Standby)<br/>PG17 hot_standby=on + vxpg_cow.so<br/>pre-warmed wire pg_promote (680ms) · auto-rearm"]
  W0 --> M1["main (PG17 + vxpg_cow.so)<br/>egress=off · vxpg-guest · sync_commit=on"]
  M1 -->|"synchronous streaming WAL (RPO=0)"| W1
  M1 -.->|"CoW fork + child-local test_decoding<br/>vxpg merge (rehearse + xmin-CAS)"| B1["agent branch (isolated)"]
```

- **Pre-warmed sub-second autonomous mid-write `kill -9` failover (`startProxy({ autoFailover: { enabled: true } })`):** Keeps an authenticated promoter socket warm against the hot standby (`0 ms` dial on kill) and recycles that socket straight into the primary idle pool after cutover. On real OS `kill -9 virtax-vmm` under 4 active writers on `virtax 0.1.27` NVMe-oF TCP, detection fires in **`10–32 ms`** and in-place `pg_promote(true, 30)` completes in **`680 ms` median (`621–706 ms`**, `1–7 ms` total control-plane overhead above PG17's own `590–699 ms` promotion), replaying strictly safe single-statement read-only turns (`isSafeReadRetry`) while preserving **`191/191` post-Point commits (`0` lost, `0` drops, automatic standby re-arming in `12.9–13.1 s`)**.
- **Conflict-checked, fork-rehearsed, atomic `xmin`-CAS live branch merge (`vxpg merge <source> --into <target>`, `src/merge.ts`):** When forked with `--track-delta` on a `--logical` template, `vxpg` records the parent's `pg_snapshot_xmax(pg_current_snapshot())` before capture and creates a child-local `test_decoding` logical slot (`vxpg_branch_delta` — **zero replication slots or WAL retention on `main`**). Merging runs 4 strict stages: (1) schema catalog diff + `test_decoding` delta coalescing recording `maxPeekedLsn`; (2) conflict detection against live target `xmin` + `pg_xact_commit_timestamp` (safely honoring PG17 `HEAP_XMIN_FROZEN` / `FrozenTransactionId = 2`), rejecting `WRITE_WRITE_CONFLICT`, `INSERT_CONFLICT`, and destructive `SCHEMA_CONFLICT` with `0` writes to target; (3) mandatory throwaway CoW fork rehearsal (`egress: false`, `verify_heapam` + `bt_index_check`, optional `--verify` SQL, guaranteed teardown in `finally`); and (4) single-transaction `REPEATABLE READ` apply with `WHERE <pk> AND xmin::text = '<expected>'` Compare-And-Swap guards raising SQLSTATE `40001` on any concurrent target mutation, followed by `upto_lsn`-pinned slot consumption so concurrent branch writes during rehearsal are never dropped.
- **Per-client isolated shadow prepared statements, O(1) diff & `/*+ vxpg_fork */` offload:** `ShadowSession` namespaces prepared statements per client (`__vxs_<clientId>_<name>`, hashing names past PostgreSQL's 63-byte `NAMEDATALEN` limit), `vxpg diff` uses O(1) `pg_class` + schema-hash + write-sig metadata, and `/*+ vxpg_fork */` transparently offloads analytical reads onto a memory-warm CoW fork (`1,139 ms` live).

---

## 4. Verified Proof Matrix (`Exp A–P`, Stock `virtax 0.1.21`–`0.1.27`)

All numbers come verbatim from runtime-recorded JSON receipts verified offline by `npm run verify:evidence` (**10** receipts, **9** byte-for-byte `docs/` ↔ `site/` mirrors). Full breakdown in [`docs/EXPERIMENTS.md`](docs/EXPERIMENTS.md).

| Proof / Metric | Unified 3/3 Green Public GHA CI (`0.1.27`, `rules 15`, `b0203ca`, Run [`52723810954`](https://github.com/gifarz/vxpg/actions/runs/52723810954)) | Additional Verified Receipts (`0.1.24` 100×/20×, `0.1.24` density, `0.1.21` 450k) |
|---|---|---|
| **Exp N: 50-Branch Density + Active `put_away`** | **`50/50` live `512 MiB` branches (`25.6 GiB` virtual on `15 GiB` RAM, `put_away=25GiB`, `keep=1850MiB`, `overcommit=2.0`, boot `18.88 s`):** `HELD RAM = 1,820.96 MiB` (`36.42 MiB/br`, **`14.06×` RAM dedup**, **`92.9%` saved**), **`heldPutAwayMiB = 1,791.75 MiB` actively paged** | `0.1.24` Run [`52197367008`](https://github.com/gifarz/vxpg/actions/runs/52197367008): `1,958.27 MiB` `HELD` (`39.17 MiB/br`, `13.07×`, `92.4%`); 12-br `0.1.21`: `80.2%` |
| **Exp L: 2-Worker `move()` + Mid-Write `kill -9` RPO = 0** | **`5× move` `667 ms` med (`547–1,314 ms`) + `3×` mid-write real `kill -9 virtax-vmm` (`pid=5767/6053/5875`, 4 active writers), `10–32 ms` autonomous detect, pre-warmed `0 ms` dial, `680 ms` med (`621–706 ms` — `28.7×` faster than cold PITR), `191/191` post-Point + `24` move txns (`0` lost/drops), `100%` auto-rearm (`12.9–13.1 s`), `8/8` eBPF persisted, `amcheck=0`, `2× ABI v2`** | `0.1.24` torture: **`100× move` `386 ms` + `20×` cold-PITR RPO=0 (`19,539 ms` med)**, `854` txns (`0` lost), `120/120` eBPF persisted |
| **Exp O: Live-VM RFC 7323 eBPF Keepalive + Zero-RTO Replay** | **Real hibernated `virtax` PG17 VM (`326 ms` hibernate, zero proxy in TCP path):** **`5/5` RFC 7323 TSval/TSecr keepalive ACKs** via `bpf_redirect()` (`phase=hibernated`), **`132 B` SQL captured in `BPF_MAP_TYPE_RINGBUF`** (`9.37 ms` detect), **`replayed=1` via `AF_PACKET` onto woken TAP**, **`478.77 ms` wake query** on **exact same port (`48086 → 48086`)** | — |
| **Exp P: Live Conflict-Checked, Fork-Rehearsed `vxpg merge`** | **`0` slots on `main` (`0→0`)**, PG17 `HEAP_XMIN_FROZEN` rows verified, **`WRITE_WRITE_CONFLICT` + `INSERT_CONFLICT`** aborted with `0` target writes, throwaway CoW rehearsal (**`961 ms`**, `apply 94 ms`, `amcheck=0 / 2 idx`), atomic **`xmin`-CAS apply (`316 ms`, `26` guarded ops, `+1` table, `+1` col, `50/50` concurrent main writes kept)**, live **`40001` race rollback**, `0` leaked VMs | 7 offline unit/integration tests in `test/merge.test.ts` (parser, coalescer, `FrozenTransactionId`, DDL conflict, `xmin`-CAS race abort, `upto_lsn` slot pin) |
| **Exp M v4: `vxpg_cow.so` + CSPRNG + Netlink eBPF + `58→1→65` Compact** | `n=5` `checksums=on`: **`66.67 ms`** vs `283.15 ms` (`4.25×`), **`-90.3%` `Private_Dirty`**, **`8.30×` scan**, `0` `amcheck`; `32MB/appdb`: `evicted=1`, `0` reads, `VM=2,659`, **`relallvisible=1,072` (no `ANALYZE`) → `IOS Heap Fetches=0`**, `ssl=7`; **`mmap` epoch + `24` atfork reseeds + `10/10` SCRAM nonces (`0` coll.)**; Netlink `777` ev / `70` attaches + IPv6 anti-spoof + `169.254` `403` `5/5` + `TCX_DROP +7` (`0` RST); **`pg_basebackup` `58→1→65` (`4.50 s`, `29→4` layers, `work_mem=17MB`, `/*+ vxpg_fork */` `1,139 ms`, `0` drops)** | `0.1.21` (`checksums=off`): `13.46 ms` vs `1,643.5 ms` (`122.1×`), `0` `amcheck` |
| **Bench (`n=3`): Capture / Idle Fork / Wake / WoC** | **`287 ms` / `333 ms` / `289 ms` / `466 ms`** (Warm **`374 ms`** vs Cold `2,218 ms` = `5.93×`) | `0.1.21` L3: `1,196 ms` / `3,309 ms` / `2,035 ms` / `1,457 ms` |
| **Exp A–K: Under-Load Fork, Warm Cache, `PrepareCapture`, TLS, `SIGKILL`, Shadow, Bisect, Isolation** | **`38/38` inv (`2.78×` med / `2.59×` ratio vs `pg_dump`, `99` txns / `0` fail)**; warm 1st query **`112.32 ms`** (`0` reads, **`3.20×`**; repeats `13.42` vs `9.29 ms`); hook **`13 ms` vs `3,236 ms` (`248.9×`, `99.6%`)**; `4/4` TLS + `Parse`/`Bind` `0` drops + `51 ms` cancel + promote `1,085 ms`; **`3/3` live `SIGKILL`** (`20–125 ms`); shadow safe `64q` PASS / broken `10× 42703` blocked; bisect **`#11/16` in `4` forks (`2.79 s`)**; Exp I `-95.8%` `Private_Dirty` (`23.9×`, `7.26×` scan); `13/13` Isolation + Secrets + Auth PASS | `0.1.21` 212.7 MiB / 8 writers: **`76/76` inv** (`1,166` txns, `0` fail, **`7.80×` med / `9.48×` ratio**); warm `2,489 ms` (`2.60×`) |

---

## 5. Quickstart

Requires `virtax 0.1.21+` (`0.1.27`, `rules 15` tested in CI), Node.js `>= 22.5` (`node:sqlite`), and `VIRTAX_API` / `VIRTAX_API_KEY`.

1. **Register native services** — append [`cluster/services.snippet.toml`](cluster/services.snippet.toml) (pinned to immutable `linux/amd64` GHCR tag `b0203ca632b29c64bf84c9025f28a54ffc59bb95` for `host`, `guest`, `controlplane`, and `pg17`) to `cluster.toml`:
   ```bash
   ./virtax-install up cluster.toml
   vx host-service list && vx guest-service list
   ```
2. **Verify offline or run live:**
   ```bash
   npm ci && npm run build && npm test && npm run verify:evidence
   ./try                                  # one-command Ubuntu KVM bootstrap + eBPF + live demo
   node dist/cli.js init --logical --force && node dist/cli.js doctor
   node dist/cli.js create main && node dist/cli.js branch main agent --track-delta
   node dist/cli.js merge agent --into main --verify "SELECT count(*) > 0 FROM accounts;"
   node dist/cli.js proxy --auto-failover --auto-rearm --fork-offload
   node dist/cli.js sync-wal enable main --mode hot-standby
   node dist/cli.js compact main
   node dist/cli.js deploy --image ghcr.io/gifarz/vxpg/controlplane:b0203ca632b29c64bf84c9025f28a54ffc59bb95 --wakes
   ```

Repository layout: control plane, merge engine & proxy in [`src/`](src/), proof & benchmark harness in [`bench/`](bench/), PG17 C extension in [`extensions/vxpg_cow/`](extensions/vxpg_cow/), CO-RE eBPF TCX + Netlink + `AF_PACKET` replay + `/dev/virtax-control` daemon in [`services/ebpf/`](services/ebpf/), `protoc` Go guest/host services in [`services/guest/`](services/guest/) and [`services/host/`](services/host/).

---

## 6. Upstream `virtax` Notes, Trade-Offs & Honest Limits

- **Upstream `virtax` issues (exact status, filed per `boxd-sh/virtax` `CONTRIBUTING.md` "Issues, not pull requests"):** Authored by `vxpg`: [`boxd-sh/virtax#3077`](https://github.com/boxd-sh/virtax/issues/3077) (**confirmed by `laurci`**, queued for the release after `0.1.27` — documenting bytes vs 4 KiB pages on `Held` and `Listed` in `abi.rs` & `abi.zig`), [`boxd-sh/virtax#3078`](https://github.com/boxd-sh/virtax/issues/3078) (**confirmed by `laurci`**, queued for the release after `0.1.27` — upfront `why` log in `away::prepared()`, `virtax-install up` waiting on active put-away zero-fill, and operator docs), [`boxd-sh/virtax#2706`](https://github.com/boxd-sh/virtax/issues/2706) (zero-chunk `Hosted.Call` framing — closed by `laurci` after updating docs), [`boxd-sh/virtax#2049`](https://github.com/boxd-sh/virtax/issues/2049) (missing `boxd` guest kernel configs — confirmed and closed `not_planned`). Also regression-guarded in `vxpg`: [`boxd-sh/virtax#2174`](https://github.com/boxd-sh/virtax/issues/2174) (reported by `@shiran-yu`; `FromPoint` egress inheritance — fixed upstream in `0.1.22`). Full 15 kernel/platform notes in [`docs/UPSTREAM_FINDINGS.md`](docs/UPSTREAM_FINDINGS.md) and reference diffs in [`docs/upstream-prs/`](docs/upstream-prs/01-virtax-control-regions-abi-docs.md).
- **RPO = 0 trade-offs & nested-KVM variance:** `hot-standby` mode (`synchronous_commit = on`) adds one inter-worker RTT per commit and requires a warm standby VM; `wal-disk` lowers standby RAM to 256 MiB with cold-PITR failover (`19.5 s` med). On `virtax 0.1.27` (`rules 15`, NVMe-oF `/dev/cpu_dma_latency`), our pre-warmed wire promoter completes autonomous mid-write `kill -9` failover in **`680 ms` median (`621–706 ms`)** with `1–7 ms` overhead above PostgreSQL 17's own `pg_promote(true, 30)` (`590–699 ms`). Single-VM branches without `sync-wal` keep stock `virtax`'s local write-ack window prior to remote pool flush.
- **`vxpg merge` & `vxpg_cow.so` scope:** `vxpg merge` requires `--logical` (`wal_level=logical`) on template init, primary keys on merged tables, and rejects `TRUNCATE` or destructive column drops as `SCHEMA_CONFLICT`; DDL + DML apply runs in one `REPEATABLE READ` `xmin`-CAS transaction (`40001` abort on concurrent modification) with Stage 4 slot consumption pinned to `upto_lsn`. `vxpg_cow.so` scrubs resident `shared_buffers` (`0` disk reads; cold pages untouched); `/proc/self/pagemap` soft-dirty breakdown runs on Linux 7.0 CI (`virtax`'s guest kernel leaves `CONFIG_MEM_SOFT_DIRTY` unset).
- **Proxy pooling & kernel boundaries:** Named `Parse`/`Bind` + common session `SET`s rehydrate across Hibernate/Wake, `move`, `failover`, `compact`, and `promote`. `CREATE TEMP`, `LISTEN`, `pg_advisory_lock`, `PREPARE`, or custom `SET` auto-pin until `DISCARD ALL` (or `--passthrough`). `acquireDrain()` fails closed unless `--force` is passed. `vxpg-tap-probe` requires `CAP_BPF`/`CAP_NET_ADMIN` + root `/dev/virtax-control` (degrades cleanly when absent; note per `laurci` on `#3077` that `/dev/virtax-control` is the worker's internal ABI-versioned interface and not a frozen public API, so `vxpg` checks ABI v2 explicitly and falls back cleanly). `Exp O` scopes `hibernated_servers` to peer VMs on the branch's isolated `virtax` network; IPv6 RFC 7323 keepalives are echoed in kernel while zero-RTO `AF_PACKET` wake replay is IPv4-only (`0x0800`, with client TCP retransmit as a lossless fallback). Localhost TLS uses a self-signed X.509v3 cert (`sslmode=require`), and GHCR images target `linux/amd64`.

---

## Built During the Hackathon & License

100% designed and built during the [Virtax Holiday Hackathon](https://virtax.dev/hackathon/) (21 Dec 2026 – 2 Jan 2027). Licensed under [MIT](LICENSE).
