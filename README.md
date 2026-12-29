# `vxpg`

`vxpg` turns unmodified stock `virtax` (`0.1.26`, rules `14`) into a CoW-branchable, RPO = 0 PostgreSQL 17 platform with zero VMM or kernel patches. It survives mid-write OS `kill -9 virtax-vmm` via autonomous hot-standby failover (`8–32 ms` detection, `130/130` post-Point commits survived, zero dropped TLS sessions), answers TCP keepalives for **live hibernated `virtax` PG17 microVMs** directly inside Linux kernel eBPF (`vxpg_tcx_ingress` + `bpf_redirect` + `BPF_MAP_TYPE_RINGBUF`, zero proxy in TCP data path), eliminates 90–95% of read-only CoW memory amplification inside PostgreSQL `shared_buffers` via a native PG17 C extension (`vxpg_cow.so`), reseeds post-fork CSPRNG state before TLS/SCRAM handshakes via `mmap` + `pthread_atfork`, and runs 50 live 512 MiB branches on a 15 GiB host at **`14.02×` kernel RAM dedup** (`36.52 MiB/branch`, `1,879 MiB` actively paged through `virtax 0.1.26`'s `put_away`).

[![CI & GHCR](https://github.com/gifarz/vxpg/actions/workflows/ci-publish.yml/badge.svg)](https://github.com/gifarz/vxpg/actions/workflows/ci-publish.yml)
[![Live virtax 0.1.26 KVM CI](https://github.com/gifarz/vxpg/actions/workflows/live-virtax.yml/badge.svg)](https://github.com/gifarz/vxpg/actions/workflows/live-virtax.yml)
[![Demo Video](https://img.shields.io/badge/Demo_Video-1080p_MP4-10b981)](https://vxpg.pages.dev/vxpg-demo.mp4)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

## Live Public Stock `virtax 0.1.26` CI Receipts (Run [`52521926403`](https://github.com/gifarz/vxpg/actions/runs/52521926403) @ `55b801a`)

All three live KVM jobs ran on unmodified stock `virtax 0.1.26` (`build 8879778c328afbbf`, rules `14`) on free GitHub Actions `ubuntu-26.04` runners and passed 3/3 green:

1. **L1 KVM Full Proof (`Exp A–K`, `Exp M v4`, Live-VM `Exp O` + `bench n=3`, `10m0s` GREEN):**
   - `249 ms` live capture, `348 ms` idle fork, `325 ms` wake, `477 ms` Wake-on-Connect, `38/38` under-load fork invariants (`2.79×` median vs `pg_dump`, `97` txns / `0` failed), `4.06×` warm-cache first query, `3/3` live `SIGKILL` SQLite WAL recoveries (`21–153 ms`), `O(log N)` bisect `#11/16` in `4` forks (`2.87 s`).
   - **Live Real-VM eBPF Hibernated TCP Keepalive + Ringbuf Wake Gate (`Exp O`):** A real `virtax` `psql` client microVM (`10.64.0.3:54146`) connects directly to a real `virtax` PG17 microVM (`10.64.0.2:5432`) with **zero proxy in the TCP data path**. After `client.machine.hibernate()` (`337 ms`), the PG17 VM stays **`hibernated`** for `5 s` (past `keepalives_idle=1 + 3×1 = 4 s`) while `vxpg_tcx_ingress` answers **`5` RFC 1122 TCP keepalive probes** directly in-kernel via `bpf_redirect()`. Sending SQL over the **exact same TCP socket (`port 54146 → 54146`)** triggers a `BPF_MAP_TYPE_RINGBUF` wake (`14.49 ms` detect, `proxyRingbufWakes = 1`) → `wakeBranch()` → query delivered on TCP retransmit in **`502.71 ms`** (`"54146|WOKE_VIA_EBPF_RINGBUF"`).
   - **`vxpg_cow.so` (`n=5`, `data_checksums=on`):** `73.73 ms` scrub vs `333.82 ms` `VACUUM FREEZE` (`4.53×` faster), dirtied `5,715 → 0`, `-89.5%` `Private_Dirty`, `8.66×` faster scan, `pg_amcheck = 0`. Under `32MB` `shared_buffers` pressure + `appdb` + `140` concurrent writer txns: `buffersSkippedEvicted = 1`, `sharedBlksRead = 0`, `visibilityMapPagesSet = 2,659`, **`relallvisibleUpdates = 2` (`relallvisible = 1,072` without `ANALYZE`) → natural `Index Only Scan` (`Heap Fetches: 0`) without `VACUUM` or `ANALYZE`**, `opensslReseeds = 7`.
   - **Auth-time post-fork CSPRNG fix:** `/dev/shm/vxpg_fork_epoch` (`mmapEpochActive = true`), **`24` `pthread_atfork()` auth reseeds**, **`24` `ClientAuthentication_hook` reseeds**, **`10/10` cross-fork SCRAM-SHA-256 `AuthenticationSASLContinue` server nonces with `0` collisions**.
   - **Kernel eBPF Netlink Stateful Firewall (`vxpg_tap.bpf.c`):** `NETLINK_ROUTE` `0 ms` attach (`779` events, `70` attachments), IPv4 + IPv6 anti-spoofing, `169.254.169.254` `403` admin lockdown (`5/5`), single-TAP stateful `TCX_DROP +7` (`nonTcp=+2`, `frag=+1`, `spoof=+1`, `conntrack=+1`, `0` PG TCP RSTs across `73` TAPs / `602` PG pkts).
   - **Live binary compaction & fork offload:** VM-to-VM `pg_basebackup -Fp -Xs` `58 → 1 → 65` in `4,508 ms` (`65.3 MB`, `/dev/virtax-control` layers `29 → 4`), preserving custom roles/GRANTs, user `postgresql.auto.conf` **`work_mem = 17MB`**, and `0` dropped TLS sessions — plus live **`/*+ vxpg_fork */`** analytical offload onto a warm CoW fork (`1,184 ms`).
2. **50-Branch Warm CoW Density with Active `virtax 0.1.26` `put_away` (`9m26s` GREEN):**
   - `50/50` live `512 MiB` PG17 branches (**`25.6 GiB` virtual RAM** on a **`15 GiB` RAM** L1 KVM runner, `put_away = 25GiB`, `keep = 1850MiB`, `overcommit = 2.0`) booted in `16.22 s`, all `50/50` 200k-row (`116 MiB`) full scans verified.
   - `/dev/virtax-control` ABI v2: **`heldInMemoryMiB = 1,825.83 MiB`** (`36.52 MiB/branch`, **`14.02×` kernel RAM dedup**, **`92.9%` RAM saved**) with **`heldPutAwayMiB = 1,879.21 MiB` genuinely paged out to `/var/lib/virtax/put-away` and faulted back in cleanly** (`3,705.04 MiB` total CoW across RAM + disk = `6.91×` total compression).
3. **2-Worker NVMe-oF TCP Mid-Write Concurrent OS `kill -9 virtax-vmm` + Autonomous RPO = 0 Failover (`12m30s` GREEN):**
   - **`5×` live `machine.move()`** (`750 ms` median, `468–1,125 ms`, `21` live txns) + **`3×` real OS `kill -9 virtax-vmm`** (`pid=5774`, `5994`, `5890`) fired **mid-write while 4 concurrent TLS writers continuously commit across the exact kill window** (`commitsBeforeKill = 8/9/8`, `inFlightInterruptedDuringKill = 1/0/1`, `commitsAfterKill = 11/12/11`).
   - Detected **autonomously** by `startProxy()` in **`8–32 ms`** (`killToDetectMs = 1,376–1,468 ms`, zero manual `failoverBranch()` calls), promoted in-place via single-tunnel `pg_promote(true, 30)` (`9,670 ms` median, `8,488–9,965 ms`), **`130/130` post-Point commits + `21` move commits = `0` lost (`RPO = 0`)**, `4/4` TLS Extended Query writers `0` drops, **`3/3` automatic standby re-arms**, **`8/8` stateful eBPF policy handoffs**, `sum = 100000`, `pg_amcheck = 0`, `2× /dev/virtax-control` ABI v2.
   - *(High-N torture on `0.1.24`, `a1b6b75`: **`100×` live moves** `386 ms` med + **`20×` consecutive RPO = 0 failovers** across timelines `1→21`, `240/240` post-Point + `614` move commits = `0` lost, `120/120` eBPF policies persisted.)*

**Demo Video (1080p):** [`vxpg-demo.mp4`](https://vxpg.pages.dev/vxpg-demo.mp4) ([GitHub Release `v1.4.0`](https://github.com/gifarz/vxpg/releases/tag/v1.4.0)) · **Docs & Tutorial:** [`vxpg.pages.dev`](https://vxpg.pages.dev) · **Full Proof Matrix:** [`docs/EXPERIMENTS.md`](docs/EXPERIMENTS.md) · **CLI:** [`docs/CLI.md`](docs/CLI.md) · **Reproduce:** [`docs/REPRODUCE.md`](docs/REPRODUCE.md) · **Upstream Findings:** [`docs/UPSTREAM_FINDINGS.md`](docs/UPSTREAM_FINDINGS.md).

## Verify Offline in 60 Seconds (or Try Live in One Command)

```bash
npm ci && npm run build && npm test && npm run verify:evidence
```

Runs **`58` TypeScript tests** (autonomous failover with `< 2 s` detection check, concurrent multi-client `lrupsc_1_0` shadow statement isolation, cross-turn shadow prepared statements, O(1) schema/write-sig diff, 10-kill OS `SIGKILL` chaos matrix, fail-closed drains, 65-generation `pg_basebackup` compaction; plus **`25` Go/eBPF tests** and live PG 17.12 `vxpg_cow.so` + `/proc/self/pagemap` container tests in CI = **`83` unit/integration tests**) and recomputes every aggregate across all **9** committed JSON receipts and **8** byte-for-byte `docs/` ↔ `site/` mirrors offline. On any Ubuntu 24.04/26.04 KVM host, `./try` (`--prove` for the full suite) bootstraps stock `virtax`, builds `vxpg` + the eBPF probe, and runs the live demo end-to-end.

---

## 1. Native PostgreSQL 17 C Extension (`extensions/vxpg_cow/`)

`virtax` shares guest RAM across forks as write-protected 4 KiB CoW pages in `/dev/virtax-memory`. On an unfrozen Postgres fork, the first read-only `SELECT` mutates `HEAP_XMIN_COMMITTED` hint bits across every 8 KiB heap page in `shared_buffers` (`5,715/5,715` dirtied blocks, `+48.45–52.02 MiB` `Private_Dirty` per fork).

`extensions/vxpg_cow/vxpg_cow.c` (`shared_preload_libraries = 'vxpg_cow'`, pre-installed in `template1`) solves CoW amplification, Visibility Map planning, and cloned auth/session entropy directly inside Postgres memory:

- **Zero-TOCTOU in-memory scrubber (`vxpg_scrub_shared_buffers()`):** flushes commit WAL once, keys relations by full `RelFileLocator` with a post-open `rd_locator` rewrite guard, pins resident buffers atomically under `BufMappingPartitionLock` via `vxpg_pin_if_resident()` (`sharedBlksRead === 0`, zero TOCTOU race), sets heap hint bits, sets `PD_ALL_VISIBLE` + `VISIBILITYMAP_ALL_VISIBLE` (guarded by `!RecoveryInProgress()` with PG17 `visibilitymap_set(..., InvalidXLogRecPtr, ...)` internal `log_heap_visible()` WAL logging), updates **`pg_class.relallvisible` in-place** (`systable_inplace_update_begin/finish()`) so forked branches plan natural **`Index Only Scan` (`Heap Fetches: 0`) without `VACUUM` or `ANALYZE`**, and scrubs shared catalogs + B-tree `LP_DEAD` leaves across all non-template databases.
- **Auth-time post-fork CSPRNG repair (`/dev/shm/vxpg_fork_epoch`):** maps a lock-free 4 KiB epoch page (`MAP_SHARED`) and registers **`pthread_atfork(NULL, NULL, vxpg_atfork_child)`** + **`ClientAuthentication_hook`**. `vxpg-guest` bumps the mmap epoch as the very first line of `HOOK_AFTER_START_FROM_POINT` (`< 10 µs`), so every forked Postgres backend reseeds `pg_global_prng_state` and OpenSSL's DRBG (`SYS_getrandom -> RAND_add/RAND_poll`) **before** TLS `ServerHello.random` or SCRAM-SHA-256 nonces are generated (plus `ExecutorStart_hook`, `ProcessUtility_hook`, and `post_parse_analyze_hook`).
- **`/proc/self/pagemap` soft-dirty profiling (`vxpg_pagemap_breakdown()`):** Separately measures bit-55 soft-dirty 4 KiB pages on `BufferBlocks` vs `BufferDescriptors`. In PG 17.12 Linux 7.0 CI (Run [`52521335419`](https://github.com/gifarz/vxpg/actions/runs/52521335419)), post-scrub full scans dirty **`0.000 MiB` (`0/3,120` pages) in `BufferBlocks`** and only **`0.141 MiB` (`36/65` pages) in `BufferDescriptors`** (pin/clock-sweep counters).

### Live `Exp M v4` Results (`n = 5`, `data_checksums = on`, `80,000` rows, `virtax 0.1.26` CI Run [`52521926403`](https://github.com/gifarz/vxpg/actions/runs/52521926403))

| Mode (`data_checksums=on`) | Pre-Capture Scrub (`n=5` med) | `PrepareCapture` Total | Fork `SELECT` Dirtied | Fork VMM `Private_Dirty` | Fork `SELECT` Latency | `pg_amcheck` |
|---|---:|---:|---:|---:|---:|---:|
| Unfrozen baseline | `0 ms` | `0 ms` | `5,715` | `+52.02 MiB` | `3,401 ms` | — |
| `VACUUM (FREEZE, ANALYZE)` | `333.82 ms` | `397 ms` | `0` | `+2.23 MiB` | `355 ms` | — |
| **`vxpg_cow.so` in-memory scrub** | **`73.73 ms` (`4.53×` faster)** | **`150 ms`** | **`0`** | **`+5.47 MiB` (`-89.5%`)** | **`393 ms` (`8.66×` faster)** | **`0` corruptions** |

- **32MB pressure + multi-DB (`appdb`) + zero-ANALYZE IOS:** scanned `3,043/5,358` blocks, `buffersSkippedEvicted = 1`, `sharedBlksRead = 0`, `visibilityMapPagesSet = 2,659`, **`relallvisibleUpdates = 2` (`relallvisible = 1,072`)**, **`indexOnlyScanWithoutAnalyze = true` (`Heap Fetches = 0`)**, `sharedCatalogBuffersScanned = 6`, `indexPagesScanned = 253`, `opensslReseeds = 7`, `140` concurrent writer txns, `appdb` dirtied = `0`, `amcheck = 0`.
- **Auth-time CSPRNG:** `mmapEpochActive = true`, `atforkAuthReseeds = 24`, `clientAuthReseeds = 24`, **`scramNoncesTested = 10` (`scramNonceCollisions = 0`)**. *(On `data_checksums=off` in `0.1.21`, `vxpg_cow.so` ran in `13.46 ms` vs `1,643.5 ms` `VACUUM FREEZE` — `122.1×` faster.)*

---

## 2. Kernel eBPF TCX Firewall, Live-VM Hibernated Keepalive Gate & `/dev/virtax-control` (`services/ebpf/`, `services/host/`)

- **Locked `169.254.169.254:80` guest boundary (`services/host/main.go`):** Exposes strictly `/health`, sanitized `/identity`, and WhoIs-scoped `/event` on `169.254.169.254:80`. Admin routes (`/tap-policy`, `/hibernate-gate`, `/probe`, `/events`, `/cow-telemetry`, `/metrics`) return **`403`** to guests (`5/5` verified live) and bind exclusively to an authenticated host-only listener (`:9465` + constant-time Bearer token).
- **Netlink `0 ms` Stateful Default-Deny TCX Firewall (`services/ebpf/vxpg_tap.bpf.c`, `netlink_linux.go`):** Attaches at `Anchor: link.Head()` ahead of `virtax`'s `bpf_redirect` program via a `NETLINK_ROUTE` (`RTMGRP_LINK`) watcher (`779` events handled, `70` live attachments, zero 250 ms polling window). In `pg-only` mode: allows only ARP, ICMPv6 NDP (`133–136`), `169.254.169.254:80`, and replies matching an active 65,536-entry **`pg_conntrack`** LRU inbound `:5432` session (plus opt-in `allowOutboundPg` for standby streaming replication); drops UDP, ICMP, IPv4 fragments (`boxd-sh/virtax#2491` class), IPv6 extension headers, IPv4 + IPv6 source-IP spoofing (`expected_guest_ipv4` + `expected_guest_ipv6`), and covert `sport == 5432` packets (`+7` live kernel drops on single TAP `virtax-xd67401b`, sibling in `observe`, `0` PG TCP RSTs across `73` TAPs).
- **Live-VM In-Kernel Hibernated TCP Keepalive Offload + Ringbuf Wake Gate (`vxpg_tcx_ingress` + `hibernated_servers`, `Exp O`):** Passively tracks `(snd_nxt, rcv_nxt, rcv_wnd)` per peer client TAP while awake. When `hibernateBranch()` hibernates a real `virtax` PG17 microVM, it arms `hibernated_servers` scoped strictly to peer client TAP `ifindex`es on that isolated `virtax` network (preventing cross-network `10.64.0.2` collisions). While the PG17 VM is genuinely **`hibernated`** (`0` CPU/RAM), `vxpg_tcx_ingress` answers peer `SO_KEEPALIVE` probes in-kernel via `bpf_redirect()` (**`5` keepalives answered** across `5 s`, exceeding `TCP_KEEPCNT=3 × 1s`), and on SQL query arrival emits a `BPF_MAP_TYPE_RINGBUF` wake event streamed over SSE to `startProxy()` (`14.49 ms` detect) which calls `wakeBranch()` so TCP retransmit delivers the query on the **exact same TCP socket (`port 54146 → 54146`)** in **`502.71 ms`** with zero proxy in the TCP data path.
- **Exact `/dev/virtax-control` ABI v2 & Live `58→1→65` Binary Compaction:** Calls `HELD`, `REGIONS`, and `HOLDS` ioctls (`MOST_LAYERS = 64`), drives **50-branch** active `put_away` telemetry (**`1,825.83 MiB` RAM + `1,879.21 MiB` `put_away`**, **`14.02×` RAM dedup**, **`92.9%` RAM saved** on `0.1.26`), and compacts deep branches live via VM-to-VM binary `pg_basebackup -Fp -Xs` (**depth `58 → 1 → 65` in `4,508 ms`**, `65.3 MB`, layers `29 → 4`, preserving custom roles, GRANTs, `["postgres", "appdb"]`, user `postgresql.auto.conf` **`work_mem = 17MB`**, and `0` dropped TLS sessions — zero mock fallback).

---

## 3. Autonomous Mid-Write `kill -9` RPO = 0 Failover, Wire Proxy & Architecture

```mermaid
flowchart LR
  C["psql / ORM Pool<br/>sslmode=require · Parse/Bind"] -->|"TLS + SCRAM-SHA-256<br/>PG v3 :5432"| P["vxpg Control Plane & Proxy<br/>auto-failover · ringbuf-wake · fork-offload · shadow · UI :7543"]
  P <-->|"ACID WAL"| DB["SQLite WAL Ledger<br/>Detached virtax Disk / ~/.vxpg/state.db"]
  P -->|"tunnel(5432) · PrepareCapture<br/>Secret Store · eBPF Networks"| API["virtax 0.1.26 API :7400"]
  API --> W0["Worker 0 (Primary)<br/>vxpg-tap-probe (Netlink TCX + Keepalive Gate + ABI v2)<br/>vxpg-host (:80 guest / :9465 admin)"]
  API --> W1["Worker 1 (Hot Standby)<br/>PG17 hot_standby=on + vxpg_cow.so<br/>pg_promote(true, 30) · auto-rearm"]
  W0 --> M1["main (PG17 + vxpg_cow.so)<br/>egress=off · vxpg-guest · sync_commit=on"]
  M1 -->|"synchronous streaming WAL (RPO=0)"| W1
```

- **Autonomous mid-write OS `kill -9` survival (`startProxy({ autoFailover: { enabled: true } })`):** Probes primary machine phase, worker health, and a live 8-byte PG `SSLRequest` check over `machine.tunnel(..., 5432)`. When primary `virtax-vmm` is hit by OS `kill -9` mid-write under concurrent TLS writers, the proxy detects death in **`8–32 ms`**, autonomously promotes the synchronous `hot_standby = on` VM in-place via single-tunnel `SELECT pg_promote(true, 30)` (`wal_retrieve_retry_interval = 50ms`, `connect_timeout=1`, zero extra `ALTER SYSTEM` `fsync()`s on the critical path), tightens its stateful eBPF policy, swaps routing while keeping all open TLS `Parse`/`Bind` clients alive (`0` drops, `130/130` post-Point commits survived), and automatically re-arms a fresh standby onto any surviving worker. Hibernate and wake coordinate primary + hot standby in lockstep.
- **Per-client isolated shadow prepared statements, O(1) diff & `/*+ vxpg_fork */` offload:** `ShadowSession` prefixes prepared statement names per client (`__vxs_<clientId>_<name>`, hashing names that would exceed PostgreSQL's 63-byte `NAMEDATALEN` limit) and tracks them across transaction boundaries (`0` `26000`/`42P05` collisions even when concurrent drivers share `lrupsc_1_0`); `vxpg diff` uses O(1) `pg_class` + schema-hash + write-signature metadata instead of `SELECT count(*)`; and `/*+ vxpg_fork */` (or read queries contending with `AccessExclusiveLock` DDL) transparently offload onto a memory-warm CoW fork (`1,184 ms` live in CI) without stalling writers.

---

## 4. Verified Proof Matrix (`Exp A–O`, Stock `virtax 0.1.21`–`0.1.26`)

All numbers come verbatim from runtime-recorded JSON receipts verified offline by `npm run verify:evidence` (**9** receipts, **8** byte-for-byte `docs/` ↔ `site/` mirrors). Full breakdown in [`docs/EXPERIMENTS.md`](docs/EXPERIMENTS.md).

| Proof / Metric | Unified 3/3 Green Public GHA CI (`0.1.26`, `55b801a`, Run [`52521926403`](https://github.com/gifarz/vxpg/actions/runs/52521926403)) | High-N 2-Worker Torture (`0.1.24`, `a1b6b75`) & `0.1.24` 50-Br / `0.1.21` 450k |
|---|---|---|
| **Exp N: 50-Branch Density + Active `put_away`** | **`50/50` live `512 MiB` branches (`25.6 GiB` virtual on `15 GiB` RAM, `put_away=25GiB`, `keep=1850MiB`, `overcommit=2.0`):** boot `16.22 s`, 50/50 scans OK, `HELD RAM = 1,825.83 MiB` (`36.52 MiB/br`, **`14.02×` RAM dedup**, **`92.9%` saved**), **`heldPutAwayMiB = 1,879.21 MiB` actively paged** | `0.1.24` Run [`52197367008`](https://github.com/gifarz/vxpg/actions/runs/52197367008): `1,958.27 MiB` `HELD` (`39.17 MiB/br`, `13.07×`, `92.4%` saved); 12-branch `0.1.21`: `80.2%` saved |
| **Exp L: 2-Worker `move()` + Mid-Write `kill -9` RPO = 0** | **`5× move` `750 ms` med (`468–1,125 ms`) + `3×` mid-write real `kill -9 virtax-vmm` (`pid=5774/5994/5890`, 4 active writers during kill), `3/3` `autonomousFailover=true` (`8–32 ms` detect), `9,670 ms` med (`8,488–9,965 ms`), `3/3` `autoRearm=true`, `4/4` TLS writers, `21` move + `130/130` post-Point txns (`0` lost/drops), `8/8` eBPF persisted, `amcheck=0`, `2× ABI v2`** | **`100× move` `386 ms` med (`257–854 ms`) + `20×` cold-PITR RPO=0 failovers (`19.54 s` med, timelines `1→21`), `8/8` TLS writers, `614` move + `240/240` post-Point txns (`0` lost/failed/drops), `120/120` eBPF persisted, `amcheck=0`, `2× ABI v2`** |
| **Exp O: Live Real-VM eBPF Hibernated Keepalive Gate** | **Real hibernated `virtax` PG17 VM (`10.64.0.2`) + real `psql` VM (`10.64.0.3`, zero proxy in TCP path):** `337 ms` hibernate, **`5` kernel keepalive ACKs via `bpf_redirect()`** across `5 s` (`phase=hibernated`), **`14.49 ms` `BPF_MAP_TYPE_RINGBUF` wake**, query delivered on retransmit in **`502.71 ms`** on **exact same port (`54146 → 54146`)** | — |
| **Exp M v4: `vxpg_cow.so` + CSPRNG + Netlink eBPF + `58→1→65` Compact** | `n=5` `checksums=on`: **`73.73 ms`** vs `333.82 ms` (`4.53×`), `-89.5%` `Private_Dirty`, `8.66×` scan, `0` `amcheck`; `32MB/appdb`: `evicted=1`, `0` reads, `VM=2,659`, **`relallvisible=1,072` (no `ANALYZE`) → `IOS Heap Fetches=0`**, `ssl=7`; **`mmap` epoch + `24` atfork reseeds + `10/10` SCRAM nonces (`0` collisions)**; Netlink `70` attaches + IPv6 anti-spoof + `169.254` `403` `5/5` + `TCX_DROP +7` (`0` RST); **`pg_basebackup` `58→1→65` (`4.51 s`, `29→4` layers, `work_mem=17MB` preserved, `/*+ vxpg_fork */` `1,184 ms`, `0` drops)** | `0.1.21` (`checksums=off`): `13.46 ms` vs `1,643.5 ms` (`122.1×`), `0` `amcheck`, `68+25` TAPs / `0` PG RST |
| **Bench (`n=3`): Idle Fork / Capture / Wake / WoC** | **`348 ms` / `249 ms` / `325 ms` / `477 ms`** (Warm `390 ms` vs Cold `2,527 ms` = `6.48×`) | `0.1.21` L3: `3,309 ms` / `1,196 ms` / `2,035 ms` / `1,457 ms` |
| **Exp A + B + C: Under-Load Fork, Warm Cache & Density** | `38/38` inv (`2.79×` med / `2.59×` ratio vs `pg_dump`, `97` txns / `0` fail); warm 1st query **`108.36 ms`** (`0` reads, **`4.06×`**; repeats `14.81` vs `10.06 ms`); 4-br CoW `4/4` verified (authoritative kernel RAM density in Exp N above) | `0.1.21` 212.7 MiB / 8 writers: **`76/76` inv** (`1,166` txns, `0` fail, **`7.80×` med / `9.48×` ratio**); warm `2,489 ms` (`2.60×`) |
| **Exp D + E + K: `PrepareCapture`, TLS + `Parse`/`Bind` + `Cancel`** | Hook **`71 ms`** vs `3,204 ms` (**`45.13×`**, e2e `9.06 s` vs `4.98 s`); `4/4` TLS + `Parse`/`Bind` `0` drops; promote `1,143 ms` (`28 ms` query); cancel **`49 ms`** | Hook `35 ms` vs `3,504 ms` aborted (`100×`); `4/4` + `Parse`/`Bind` `0` drops; cancel `80 ms` |
| **Exp F + G + H + I + J: `SIGKILL`, Shadow, Bisect, Hint A/B, Isolation** | **`3/3` live `SIGKILL`** (`21–153 ms`); safe `64q` PASS / broken `10× 42703` blocked; bisect **`#11/16` in `4` forks (`2.87 s`)**; Exp I `-95.6%` `Private_Dirty` (`7.49×`); `13/13` Isolation + Secret Store + Auth PASS | `2/2` live `SIGKILL`; shadow gate PASS/blocked; bisect `#11/16` in `4` forks (`8.37 s`); Exp I `-85.6%`; `13/13` PASS |

---

## 5. Quickstart

Requires `virtax 0.1.21+` (`0.1.26` tested in CI), Node.js `>= 22.5` (`node:sqlite`), and `VIRTAX_API` / `VIRTAX_API_KEY`.

1. **Register native services** — append [`cluster/services.snippet.toml`](cluster/services.snippet.toml) (pinned to immutable `linux/amd64` GHCR tag `55b801a9cc38d0abf6fb71feb2ba17efe6195a0a` for `host`, `guest`, `controlplane`, and `pg17`) to `cluster.toml`:
   ```bash
   ./virtax-install up cluster.toml
   vx host-service list && vx guest-service list
   ```
2. **Verify offline or run live:**
   ```bash
   npm ci && npm run build && npm test && npm run verify:evidence
   ./try                      # one-command Ubuntu KVM bootstrap + stateful eBPF + live demo
   node dist/cli.js init --force && node dist/cli.js doctor
   node dist/cli.js proxy --auto-failover --auto-rearm --fork-offload
   node dist/cli.js sync-wal enable main --mode hot-standby
   node dist/cli.js compact main
   node dist/cli.js deploy --image ghcr.io/gifarz/vxpg/controlplane:55b801a9cc38d0abf6fb71feb2ba17efe6195a0a --wakes
   ```

Repository layout: control plane & proxy in [`src/`](src/), proof & benchmark harness in [`bench/`](bench/), PG17 C extension in [`extensions/vxpg_cow/`](extensions/vxpg_cow/), CO-RE eBPF TCX + Netlink + `/dev/virtax-control` daemon in [`services/ebpf/`](services/ebpf/), `protoc` Go guest/host services in [`services/guest/`](services/guest/) and [`services/host/`](services/host/).

---

## 6. Upstream `virtax` Notes, Trade-Offs & Honest Limits

- **Upstream `virtax` issues (exact status):** [`boxd-sh/virtax#2706`](https://github.com/boxd-sh/virtax/issues/2706) (zero-chunk `Hosted.Call` framing — closed by `laurci` as an upstream documentation clarification), [`boxd-sh/virtax#2049`](https://github.com/boxd-sh/virtax/issues/2049) (missing `boxd` guest kernel configs — confirmed and closed `not_planned`), plus [`boxd-sh/virtax#2174`](https://github.com/boxd-sh/virtax/issues/2174) (`FromPoint` egress inheritance — fixed upstream in `0.1.22`, rules `11`). All 15 documented kernel/platform mechanics live in [`docs/UPSTREAM_FINDINGS.md`](docs/UPSTREAM_FINDINGS.md).
- **RPO = 0 trade-offs & durability:** `hot-standby` mode (`synchronous_commit = on`) adds one inter-worker RTT per commit and requires a warm standby VM on a second worker; `wal-disk` mode (`pg_receivewal --synchronous`) lowers standby memory to 256 MiB with cold-PITR failover (`19.5 s` med). On nested 2-worker GHA NVMe-oF TCP, `pg_promote(true, 30)` end-of-recovery WAL sync takes ~`6–9 s` (detection itself is `8–32 ms` / `killToDetect` `1.4 s`). Single-VM branches without `sync-wal` remain subject to stock `virtax`'s local write-ack window prior to remote pool flush.
- **`vxpg_cow.so` scope & `pagemap` note:** `vxpg_scrub_shared_buffers()` scrubs resident `shared_buffers` pages (`0` disk reads); cold non-resident pages remain untouched. `/proc/self/pagemap` bit-55 soft-dirty breakdown (`0` `BufferBlocks` vs `36` `BufferDescriptors` pages) is verified on Linux 7.0 in PG 17.12 CI (`52521335419`), while `virtax`'s minimal guest kernel leaves `CONFIG_MEM_SOFT_DIRTY` unset (so bit 55 reads `0` inside microVMs).
- **Proxy pooling & kernel boundaries:** Named `Parse`/`Bind` + common session `SET`s rehydrate across Hibernate/Wake, `move`, `failover`, `compact`, and `promote`. `CREATE TEMP`, `LISTEN`, `pg_advisory_lock`, `PREPARE`, or custom `SET` auto-pin to a dedicated backend until `DISCARD ALL` (use `--passthrough` for raw wire passthrough). `acquireDrain()` fails closed unless `--force` is passed. `vxpg-tap-probe` requires `CAP_BPF`/`CAP_NET_ADMIN` + root `/dev/virtax-control` on worker hosts (`vxpg-host` degrades cleanly when absent). `Exp O` arms `hibernated_servers` strictly for peer client VMs sharing the branch's isolated `virtax` network (`client_ifindex > 0`), localhost TLS uses a self-signed X.509v3 cert (`sslmode=require`), and GHCR images target `linux/amd64`.

---

## Built During the Hackathon & License

100% designed and built during the [Virtax Holiday Hackathon](https://virtax.dev/hackathon/) (21 Dec 2026 – 2 Jan 2027). Licensed under [MIT](LICENSE).
