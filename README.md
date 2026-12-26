<div align="center">

# `vxpg`

**Safe PostgreSQL 17 branching and promotion natively on VirtaX `0.1.21`: audited CoW forks, zero-disconnect TLS sessions across Hibernate and Promote, wire-level TLS traffic shadowing (`--shadow-gate`), and `O(log N)` Point bisection.**

PgBouncer-style multiplexed TLS + SCRAM-SHA-256 proxy · Wire-level TLS shadowing & promote gate · `O(log N)` CoW Point bisector · LSN-aware two-phase `PrepareCapture` · `protoc` Go guest/host services (`WhoIs` + `forkAudit`) · Crash-atomic SQLite WAL

[![CI & GHCR Publish](https://github.com/gifarz/vxpg/actions/workflows/ci-publish.yml/badge.svg)](https://github.com/gifarz/vxpg/actions/workflows/ci-publish.yml)
[![Demo Video (2:56)](https://img.shields.io/badge/Demo_Video-2%3A56_MP4-10b981)](https://vxpg.pages.dev/vxpg-demo.mp4)
[![Website & Docs](https://img.shields.io/badge/Docs-vxpg.pages.dev-10b981)](https://vxpg.pages.dev)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
![Virtax 0.1.21](https://img.shields.io/badge/Virtax-0.1.21-10b981)
![PostgreSQL 17](https://img.shields.io/badge/PostgreSQL-17--alpine-336791)
![Node 22.5+](https://img.shields.io/badge/Node-22.5%2B-339933)
![Go 1.24](https://img.shields.io/badge/Go-1.24-00ADD8)

[**Watch 2:56 Live Demo Video**](https://vxpg.pages.dev/vxpg-demo.mp4) ·
[Verify in 60s](#-verify-in-60-seconds-no-cluster-required) ·
[Live Site](https://vxpg.pages.dev) ·
[Tutorial](https://vxpg.pages.dev/tutorial) ·
[Architecture](#-architecture) ·
[Workload Proof](#-workload-correctness--density-proof) ·
[Benchmarks](#-benchmarks) ·
[Quickstart](#-quickstart) ·
[CLI Reference](#-cli-reference) ·
[Consistency & Limits](#-consistency-model-security-boundaries--limitations)

</div>

---

<table>
  <tr>
    <td align="center" width="25%"><b>0 Drops · TLS Shadow</b><br/><sub>4/4 open TLS sessions survive Hibernate→Wake &amp; Promote (68 ms cancel) + live TLS+SCRAM shadow gate</sub></td>
    <td align="center" width="25%"><b>O(log N) Point Bisect</b><br/><sub>pinpointed corruption at Point #11/16 in strictly <b>4 CoW forks</b> (8.1 s, 0 leaks)</sub></td>
    <td align="center" width="25%"><b>76 / 76 · 4.11× · 85.6%</b><br/><sub>under-load invariants (3.85× fork), warm first query (0 reads), &amp; 12-branch CoW RAM saved</sub></td>
    <td align="center" width="25%"><b>52 / 52 · VirtaX 0.1.21</b><br/><sub>CI tests (40 TS · 12 Go) + <b>50 ms</b> in-hook <code>PrepareCapture</code> + 2/2 live <code>SIGKILL</code> WAL</sub></td>
  </tr>
</table>

> **Demo video (2:56, 1080p narrated):** [Watch `vxpg-demo.mp4` on `vxpg.pages.dev`](https://vxpg.pages.dev/vxpg-demo.mp4) — live **VirtaX `0.1.21`** walkthrough (`doctor` → CoW fork + `WhoIs` + `forkAudit` → `DROP TABLE`/`diff`/safety-Point `rollback` → zero-disconnect multiplexed TLS (`SSLRequest → 'S'`) across `hibernate`/`wake` & `promote` → live TLS+SCRAM shadowing & `--shadow-gate` → `O(log N)` CoW Point bisection → Proof v6 Exp A–H & `verify:evidence`).  
> Built for the [Virtax Holiday Hackathon](https://virtax.dev/hackathon/) (21 Dec 2026 – 2 Jan 2027).

### ⚡ Verify in 60 Seconds (No Cluster Required)

```bash
npm ci && npm run build && npm test && npm run verify:evidence
```

Expected output:
```text
Test Files  8 passed (8) | Tests  40 passed (40)   # + 12 Go tests (52/52 total in CI)
[OK]   docs/bench-results-virtax-0.1.21-l3.json (7 metrics, n>=3, commit=73b9d78, ...)
[OK]   docs/proof-virtax-0.1.21.json (76/76 invariants, 3.85x median / 2.86x ratio vs pg_dump/restore, 4.11x warm first query, repeat 62.69ms warm vs 31.44ms cold, 85.6% idle / 42.5% post-query RAM saved, PrepareCapture hook 50ms vs 3504ms (70.08x in-hook, e2e 24869ms vs 20555ms), TLS 4/4 survived + CancelRequest 68ms, live SIGKILL 2/2 clean, TLS shadow 64q safe / 10 err + 10 hash blocked, Point bisect #11/16 in 4 forks, ...)
[OK]   mirror site/bench-results.json === docs/bench-results-virtax-0.1.21-l3.json (byte-for-byte)
[OK]   mirror site/proof-results.json === docs/proof-virtax-0.1.21.json (byte-for-byte)
Evidence verification PASSED.
```

---

## ✨ Why `vxpg` Stands Out

Instead of treating Virtax like a plain VM wrapper, `vxpg` solves the hard database-protocol, hypervisor-hook, and crash-atomicity problems directly on Virtax's native primitives:

| System Layer | How `vxpg` Solves It |
|---|---|
| **Wire-Level TLS+SCRAM Traffic Shadowing & `--shadow-gate` (`src/shadow.ts`, `src/proxy.ts`)** | Raw TCP/eBPF mirroring cannot shadow TLS 1.3 + SCRAM-SHA-256 PostgreSQL connections because every backend negotiates unique TLS keys and SCRAM nonces. `vxpg shadow` tees decrypted Simple & Extended Query transactions at `ReadyForQuery('I')` onto a live CoW fork via a zero-stall bounded queue, compares **SQLSTATE errors**, streaming **`DataRow` SHA-256** checksums, and **p50/p95 latency ratios**, and gates `vxpg promote --shadow-gate` automatically. |
| **Automated `O(log N)` VirtaX CoW Point Bisector (`src/bisect.ts`)** | `vxpg bisect <branch> --check "<SQL>"` performs `git bisect`-style binary search directly over chronological VirtaX CoW Points, booting ephemeral CoW microVMs (`⌈log₂(N-1)⌉` forks), checking SQL invariants or query-latency SLAs (`--max-ms`), tearing down every VM + disk in `finally`, and pinpointing the exact culprit Point with **0 leaked VMs**. |
| **PgBouncer-Style Multiplexed TLS Proxy (`src/proxy.ts`, `src/pg-backend.ts`, `src/pg-scram.ts`, `src/tls-cert.ts`)** | Terminates real **TLS (`SSLRequest → 'S'`)** with an auto-generated X.509v3 cert, authenticates clients with **RFC 7677 SCRAM-SHA-256**, forwards PostgreSQL **`CancelRequest (80877102)`** (Ctrl+C) to active pinned backends, parks idle sessions at SQL transaction boundaries (`ReadyForQuery 'I'`), enforces `DISCARD ALL` across client reuse, and drain-gates **Hibernate/Wake** and **zero-DSN Promote** so open `psql "sslmode=require"` sessions survive with **0 dropped connections**. |
| **LSN-Aware Two-Phase Pre-Checkpoint (`/vxpg.Guest/PrepareCapture`)** | Heavy dirty `shared_buffers` get **cancelled at 3.5 s** inside VirtaX's 5 s `before-capture` hook budget. `vxpg` flushes bulk dirty pages via `/vxpg.Guest/PrepareCapture` *outside* the 5 s cap and records `(preparedLSN, preparedAt)`; `HOOK_BEFORE_CAPTURE` checks `pg_wal_lsn_diff` and skips the redundant second `CHECKPOINT` when `walDelta == 0` (always running a delta `CHECKPOINT` if new WAL arrived). Keeps heavy `CHECKPOINT`s from being aborted (**`50 ms`** vs `3,504 ms` median in-hook time, **`70.08×` / `98.6%` lower**, `3/3` inside 5 s cap; honest end-to-end trade-off: `24.9 s` vs `20.6 s` median to finish the full flush cleanly). |
| **Official `protoc`-Generated Go Guest & Host Services (`proto/`, `services/`)** | Zero hand-rolled protobuf wire bytes. Both static `FROM scratch` Go binaries (`vxpg-guest` + `vxpg-host`) compile against real `protoc`-generated gRPC stubs (`initpb`, `hostedpb`, `vxpgpb`). Runs full post-fork **`forkAudit`** (`WhoIs` identity refresh with retries, stale backend termination, inactive replication slot drop, enabled logical subscription disable, `pg_is_in_recovery()` + `pg_postmaster_start_time()`, atomic write-and-rollback probe, `_vxpg_lineage` stamp) and host-verified telemetry via `Hosted/WhoIs` + `Hosted/Call`. |
| **Crash-Atomic `node:sqlite` WAL Intent Ledger (`src/store.ts`, `src/reconcile.ts`, `test/crash-wal.test.ts`)** | Persists all branch routes, Points, and `pending_ops` (covering `fork`, `promote`, and `rollback`) in **`PRAGMA journal_mode=WAL; synchronous=FULL;`**, cleans orphaned VirtaX **Machines, Disks, and Points**, executes `promote` cutover in **one ACID transaction**, and is proven under both CI multi-process OS **`SIGKILL`** tests AND live-cluster VirtaX `0.1.21` **`SIGKILL`** recovery (Exp F, `2/2` clean, `0` leaks). |
| **Pinned Warm Points, `test-migration` & Reversible `rollback`** | `vxpg init` pins a warm PG17 Point (`7.2×` faster boot). `vxpg test-migration` forks, applies SQL, diffs, and cleans up automatically. `vxpg rollback` captures a pre-rollback safety Point by default. |
| **Live Lineage Dashboard (`http://127.0.0.1:7543`)** | Self-contained web UI with SSE live events, SVG lineage DAG, one-click fork/hibernate/wake/promote (with confirmation)/rollback, SQL runner, and verified `WhoIs` + `forkAudit` timeline. |

### The CoW Memory-Fork Identity Fix & `forkAudit`

When a Virtax Point clones guest RAM copy-on-write, any in-guest daemon wakes up inside the forked VM still holding its *parent's* `mch_...` ID in memory. `vxpg-guest` solves this at the hypervisor boundary: on `HOOK_AFTER_START_FROM_POINT`, it queries `GET http://169.254.169.254/identity` (`vxpg-host` → `virtax.cluster.Hosted/WhoIs`) with short bounded retries to obtain the **true post-fork `mch_...` ID** before running `forkAudit` and stamping `_vxpg_lineage`.

---

## 🏗 Architecture

```mermaid
flowchart LR
  C["psql / App Pool<br/>(sslmode=require)"] -->|"TLS + SCRAM-SHA-256<br/>PG v3 :5432"| P["vxpg Multiplexed Proxy<br/>(txn-boundary pool + drain gate)"]
  UI["Web Lineage UI<br/>:7543"] <-->|"REST + SSE"| P
  P <-->|"ACID WAL"| DB["SQLite WAL Ledger<br/>(~/.vxpg/state.db)"]
  P -->|"tunnel(5432) &<br/>PrepareCapture RPC"| API["Virtax Control API<br/>:7400"]
  API --> W["virtax-worker"]
  W --> H["vxpg-host (protoc gRPC)<br/>169.254.169.254:80<br/>(WhoIs + Hosted/Call)"]
  W --> M1["main (PG17 microVM)<br/>+ vxpg-guest hooks"]
  W --> M2["dev (CoW fork)<br/>+ vxpg-guest hooks"]
  M1 -->|"POST /event · GET /identity"| H
  M2 -->|"POST /event · GET /identity"| H
```

---

## 🧪 Workload, Correctness & Resilience Proof (Proof v6 — 8 Live Experiments on VirtaX `0.1.21`)

Measured with **`vxpg prove`** on **VirtaX `0.1.21`** (build `8c7846ee18fee6db`, rules `9`, runtime-recorded commit `73b9d78`, live-queried pinned GHCR services `73b9d78`) inside **L3 nested KVM** (`6 vCPU / 22 GiB` QEMU/KVM Ubuntu 24.04 guest on an `8 vCPU / 32 GiB` boxd machine).  
Raw unedited artifact emitted directly by `vxpg prove` at [`docs/proof-virtax-0.1.21.json`](docs/proof-virtax-0.1.21.json) — see [`docs/REPRODUCE.md`](docs/REPRODUCE.md) for exact commands, or verify offline:

```bash
npm run verify:evidence
```

| Experiment | Metric | Result | Notes |
|---|---|---:|---|
| **A. Live Under-Load Fork** (`212.7 MiB`, 450k accounts, **8 persistent pooled writers**, live logical publisher VM, 4 trials) | Correctness invariants | **76 / 76 PASS** | 19/19 per trial: `pg_postmaster_start_time()` continuity, distinct `WhoIs` ID, `forkAudit` zero errors, **`terminatedBackends >= 1`**, **`droppedReplicationSlots: 1`**, **`disabledSubscriptions: 1`** (post-fork publisher writes reach parent only), **uncommitted parent txn invisible + `FOR UPDATE NOWAIT` lock-free**, ledger `SUM = 450,000,000`, 1:1 `transfers`↔`transfer_audit`, witness markers, write isolation |
| **A. Live Under-Load Fork** | Writer transactions & stall | **1,112 committed · 0 failed** | deadlock-free `ORDER BY id FOR UPDATE` transfers across capture/fork; per-trial max writer gap `1,092–8,986 ms` (trials 3–4 `1,092–1,356 ms`; trial 2 hit an `8,986 ms` L3 I/O spike) |
| **A. Live Under-Load Fork** | Fork ready vs `pg_dump -Fc` + `pg_restore -j 2` | **21,724 ms vs 62,125 ms** | **every trial faster**: median of per-trial ratios **3.85×**, ratio of medians **2.86×**, per-trial range **2.53×–4.49×** (trials 3–4 forked in `6.9–7.4 s`); includes two-phase `PrepareCapture` + `CHECKPOINT` hook + full `forkAudit` |
| **B. Warm `shared_buffers`** (6 alternating pairs, 5,000-key lookup) | First query execution time | **1,910.39 ms vs 7,748.80 ms** | median of per-pair ratios **4.11×**, ratio of medians **4.06×** (warm-first & cold-first alternated, range `3.32×–4.90×`) |
| **B. Warm `shared_buffers`** | PostgreSQL shared block reads | **0 vs 6,242 reads** | warm fork served all `20,014` blocks from inherited RAM cache (`hit=20,014, read=0`) |
| **B. Warm `shared_buffers`** | Repeat query (honest note) | **62.69 ms vs 31.44 ms** | warm repeat `40.43–77.45 ms` vs cold `27.31–64.92 ms`; cold wins repeats once warmed — the `4.11×` gain is **first-query only** |
| **C. CoW RAM Density** (**12 running branches**, 384 MiB RAM each, **symmetric full-table scan**) | Idle (post-boot) worker RAM delta | **+276.34 MiB vs +1,923.80 MiB** | `23.03 MiB/branch` vs `160.32 MiB/branch` — **85.6% lower RAM** |
| **C. CoW RAM Density** (identical `SELECT count(*), sum(length(payload)) FROM d_rows;` on all 12/12 both sides) | Post-query worker RAM delta | **+1,390.21 MiB vs +2,419.57 MiB** | `115.85 MiB/branch` vs `201.63 MiB/branch` — **42.5% lower RAM** (12/12 verified on both groups) |
| **D. LSN-Aware Two-Phase `PrepareCapture` A/B** (**150,000 dirty rows updated** right before capture, 3 alternating pairs) | `HOOK_BEFORE_CAPTURE` vs end-to-end cost | **50 ms vs 3,504 ms in-hook** (`24.9 s` vs `20.6 s` e2e) | **Timeout fix, not a free speedup:** single-phase hit the 3.5 s hook cap on all 3 pairs (`3,501–3,519 ms`, aborting `CHECKPOINT`); LSN-aware two-phase flushed outside the 5 s cap and skipped redundant hook flushes (**`50 ms` median**, `31.9 ms` / `49.7 ms` / `1,163 ms`, **`70.08×` / `98.6%` lower in-hook time**, `3/3` inside budget) for ~4.3 s extra median end-to-end time (`24,869 ms` vs `20,555 ms`) |
| **E. Multiplexed TLS Proxy Continuity + `CancelRequest`** (**4 persistent `psql "sslmode=require"` sessions**) | Hibernate→Wake, Promote & Ctrl+C cancel | **4 / 4 survived · 0 drops · 68 ms cancel** | All 4 open TLS + SCRAM-SHA-256 sessions survived **Hibernate (`41.3 s`, `hibernated`) → Wake (`7.1 s`)** AND **Promote (`5,171 ms`, `mch_e0b8… → mch_8d0c…`, `106 ms` query on new primary)** with **0 drops**; real `libpq` `SIGINT` → 16-byte **`CancelRequest (80877102)`** cancelled `pg_sleep(30)` in **`68 ms`** |
| **F. Live-Cluster OS `SIGKILL` Recovery** (real `kill -9` on live VirtaX `0.1.21`, 2 crash points) | SQLite WAL integrity & cluster cleanup | **2 / 2 clean · 0 leaks** | Hard-killed real `forkBranch` worker after `disk.copy` (`creating-machine`, reconciled in **`131 ms`**) and after `machine.create` (`waiting-ready`, reconciled in **`424 ms`**): `PRAGMA integrity_check = ok`, `journal_mode = wal`, real orphaned VirtaX machine, disk, and point verified deleted on live cluster |
| **G. Live TLS+SCRAM Wire Traffic Shadowing & `--shadow-gate`** (**4 concurrent `sslmode=require` clients**, safe + broken candidate) | Safe replay & broken migration blocking | **64q safe (0 div) · broken blocked** | **Safe candidate** (covering index): `64` decrypted TLS queries replayed (`4` `now()` filtered), **`0` error / `0` checksum divergences**, shadow p95 `53.75 ms` vs primary `244.38 ms`, gate **PASS**. **Broken candidate** (silent row mutation + `DROP COLUMN sku`): caught **`10` `SQLSTATE 42703`** + **`10` `DataRow` SHA-256** divergences while `main` stayed healthy — **`--shadow-gate` blocked promote**, `main` untouched |
| **H. Automated `O(log N)` CoW Point Bisection** (**16 VirtaX Points**, hidden `-500` ledger corruption at Point `#11`) | Exact culprit isolation, diff & cleanup | **Point `#11` in 4 forks · 0 leaks** | Binary search over `16` chronological Points tested indices `7 (GOOD) → 11 (BAD) → 9 (GOOD) → 10 (GOOD)` in strictly **`4` CoW forks** (`1.61–1.88 s` each, **`8,130 ms` total**), pinpointing `pnt_ff2f0783f12a812fa2d0` (`#11`, LSN `0/1570D68 → 0/15720A8`) with **`0` leaked VMs** |

---

## ⚡ Benchmarks

Measured with `vxpg bench --runs 3` (`n=3` on every metric) on **VirtaX `0.1.21`** (build `8c7846ee18fee6db`, rules `9`, runtime-recorded commit `73b9d78`, pinned GHCR tag `73b9d78`), `docker.io/library/postgres:17-alpine` (1 vCPU, 512 MiB RAM).  
Raw unedited output committed at [`docs/bench-results-virtax-0.1.21-l3.json`](docs/bench-results-virtax-0.1.21-l3.json) (same commit & cluster build as Proof v6 above).

> **Environment & methodology note:** Recorded on a single-node cluster running inside **3rd-level nested KVM (L3)** (`6 vCPU / 22 GiB` nested Ubuntu 24.04 QEMU/KVM VM on an `8 vCPU / 32 GiB` boxd machine) — bare-metal hosts will be substantially faster. `client.image.oci(...)` is prefetched before timing, so cold boot measures a **cached OCI image boot** (`initdb` + WAL startup, excluding registry pull). Note that the `1,749 ms` micro-benchmark fork below measures an **idle template branch**; under-load fork latencies on a `212.7 MiB` database with 8 writers are reported separately in Experiment A above.

| Operation | Median | Min | Max | Notes |
|---|---:|---:|---:|---|
| Cold OCI Postgres boot → ready | **13,123 ms** | 12,930 ms | 13,369 ms | cached OCI image + `initdb` + WAL startup |
| Warm pinned template → ready | **1,777 ms** | 1,757 ms | 1,942 ms | **7.4× faster** — CoW disk copy + memory resume |
| Live Point capture (`PrepareCapture` + hook) | **529 ms** | 496 ms | 534 ms | LSN-aware `PrepareCapture` + `HOOK_BEFORE_CAPTURE` |
| Idle template branch fork → ready | **1,749 ms** | 1,458 ms | 1,857 ms | idle CoW fork + `HOOK_AFTER_START_FROM_POINT` + `forkAudit` |
| Hibernate (`CHECKPOINT` hook) | **1,024 ms** | 856 ms | 1,238 ms | includes `HOOK_BEFORE_CAPTURE` |
| Wake (API → running) | **1,413 ms** | 1,310 ms | 1,510 ms | includes `HOOK_AFTER_WAKE` |
| Wake-on-Connect (`psql SELECT 1`) | **1,590 ms** | 1,575 ms | 1,717 ms | hibernated → TLS+SCRAM multiplexed proxy → query result |

<details>
<summary><b>Verified live VirtaX 0.1.21 output (<code>doctor</code>, TLS <code>demo</code>, <code>PrepareCapture</code>, live <code>SIGKILL</code>, TLS Shadow Gate, <code>O(log N)</code> Point Bisect)</b></summary>

From the synchronized VirtaX `0.1.21` run (`73b9d78` / `73b9d78` GHCR services):

```text
[OK]   virtax-api      Connected (build 8c7846ee18fee6db, rules 9)
[OK]   workers         1/1 worker(s) alive
[OK]   host-service    vxpg-host registered at 169.254.169.254 (ghcr.io/gifarz/vxpg/host:73b9d78301ffc487f25120f6ef68b10bf911d339)
[OK]   guest-service   vxpg-guest registered (ghcr.io/gifarz/vxpg/guest:73b9d78301ffc487f25120f6ef68b10bf911d339) hooks=[before-capture, after-start-from-point, after-wake]
[OK]   template        Template pnt_c97829514b75f8c31d85 ready=true pinned=true (docker.io/library/postgres:17-alpine)
[OK]   psql-client     psql (PostgreSQL) 17.12 (Ubuntu 17.12-1.pgdg24.04+1)

[demo] Live TLS+SCRAM Wake-on-Connect & LSN-aware PrepareCapture hook
  TLS+SCRAM psql Wake-on-Connect (sslmode=require, SSLRequest -> 'S') succeeded in 1400 ms -> count=3 (tlsSessions=3)
  [WhoIs] vxpg-demo-fork-l4hi · prepare-capture · 154.5 ms · LSN 0/156FEC8
  [WhoIs] vxpg-demo-fork-l4hi · before-capture  ·  12.7 ms · LSN 0/156FEC8  (0 WAL delta bytes -> skipped redundant CHECKPOINT)

[prove] Experiment D · LSN-aware Two-phase PrepareCapture A/B (150,000 dirty rows)
  pair 1 (single-first):    single hook=3518.6ms (cap=20555ms) vs two-phase hook=1163.0ms (prep=5806ms,  cap=13799ms, total=19605ms) =>   3.03x lower in-hook
  pair 2 (two-phase-first): single hook=3500.8ms (cap=15617ms) vs two-phase hook=  49.7ms (prep=16154ms, cap= 8715ms, total=24869ms) =>  70.48x lower in-hook
  pair 3 (single-first):    single hook=3504.2ms (cap=25460ms) vs two-phase hook=  31.9ms (prep=17157ms, cap=16350ms, total=33507ms) => 109.90x lower in-hook

[prove] Experiment F · Live-cluster OS SIGKILL SQLite WAL recovery
  sigkill-after-disk-copy      @ creating-machine: WAL=ok/wal, disk=dsk_ec3c… removed=true, point=pnt_a9ce… removed=true, reconcile=131ms, clean=true
  sigkill-after-machine-create @ waiting-ready:    WAL=ok/wal, machine=mch_e5f2… removed=true, disk=dsk_f586… removed=true, point=pnt_d048… removed=true, reconcile=424ms, clean=true

[prove] Experiment G · Live TLS+SCRAM wire-level traffic shadowing (4 concurrent sslmode=require clients)
  safe replayed=64 errDiv=0 hashDiv=0 gate=true (p95 shadow=53.75ms vs primary=244.38ms)
  broken errDiv=10 (42703) hashDiv=10 promoteBlocked=true primaryUntouched=true => allPassed=true

[prove] Experiment E · 4 persistent sslmode=require psql sessions + PG CancelRequest (80877102)
  hibernate=41305ms (hibernated) -> wakeQuery=7091ms -> promote=5171ms (mch_e0b8… -> mch_8d0c…) -> promoteQuery=106ms | cancelRequest=true (68ms) | dropped=0 survived=true

[prove] Experiment H · O(log N) CoW Point regression bisection (16 Points, hidden corruption at Point #11)
  step 1: point[7]  pnt_6112… -> GOOD (fork=1754ms, check=85.47ms, val=true)
  step 2: point[11] pnt_ff2f… -> BAD  (fork=1677ms, check=38.68ms, val=false)
  step 3: point[9]  pnt_c1b0… -> GOOD (fork=1881ms, check=47.41ms, val=true)
  step 4: point[10] pnt_0a57… -> GOOD (fork=1611ms, check=44.26ms, val=true)
  pinpointed Point #11 (pnt_ff2f0783f12a812fa2d0, LSN 0/1570D68 -> 0/15720A8) in 4 CoW forks (8130ms), leaked=0, exactMatch=true
```

</details>

---

## 🚀 Quickstart

### Prerequisites
- A running **VirtaX `0.1.21+`** cluster (single-node or multi-node)
- **Node.js 22.5+** (uses built-in `node:sqlite`; `psql` optional for connecting via the wire proxy)
- `VIRTAX_API` and `VIRTAX_API_KEY` set in your environment
- *(Optional)* **Go 1.24+**, **`protoc`**, & **Docker** if modifying `.proto` schemas or building custom service images

### 1. Register the Native Virtax Services

Pre-built static `FROM scratch` **`linux/amd64`** images (compiled from official `protoc`-generated Go stubs and pinned with `go.sum`) are published automatically by [CI](.github/workflows/ci-publish.yml) to GitHub Container Registry under immutable commit tags and `:latest`:

- `ghcr.io/gifarz/vxpg/host:73b9d78301ffc487f25120f6ef68b10bf911d339` (`sha256:b87780bb8bd2f5d9c4d4a7401928c1939d22da75a3f69cb86d0819245cd89362`)
- `ghcr.io/gifarz/vxpg/guest:73b9d78301ffc487f25120f6ef68b10bf911d339` (`sha256:6a5d41fff6c046988b6363ae4308d7bc9e6e62f02d83bb47391873ce10c6e12c`)

Copy [`cluster/services.snippet.toml`](cluster/services.snippet.toml) into your `cluster.toml`, then apply and verify:

```bash
./virtax-install up cluster.toml
vx host-service list
vx guest-service list
```

### 2. Install & Verify

```bash
npm ci
npm run build
npm test
```

### 3. Run Pre-Flight Check & Full 7-Stage Live Demo

```bash
export VIRTAX_API=127.0.0.1
export VIRTAX_API_KEY="<your-api-key>"

node dist/cli.js doctor   # checks API, workers, host/guest services, template, psql
node dist/cli.js demo     # runs the full 7-stage showcase end-to-end (~35s)
```

<details>
<summary><b>Interactive step-by-step flow (TLS multiplexed proxy + <code>psql</code> + Live UI)</b></summary>

```bash
# 1. Initialize and pin warm PG17 template
node dist/cli.js init --memory 512 --cpus 1

# 2. Create main branch from pinned template
node dist/cli.js create main --idle 120

# 3. Start multiplexed TLS + SCRAM-SHA-256 proxy (:5432) + Live Lineage UI (:7543)
node dist/cli.js proxy --port 5432 --ui-port 7543 &

# 4. Connect with standard psql over TLS (sslmode=require) and write data
psql "postgres://postgres:vxpg@127.0.0.1:5432/main?sslmode=require" \
  -c "CREATE TABLE users (id serial primary key, name text);" \
  -c "INSERT INTO users (name) VALUES ('alice'), ('bob'), ('carol');"

# 5. Instant copy-on-write fork (two-phase PrepareCapture + after-start-from-point forkAudit)
node dist/cli.js branch main dev

# 6. Destructive change on dev, diff, and reversible rollback (captures safety Point first)
psql "postgres://postgres:vxpg@127.0.0.1:5432/dev?sslmode=require" -c "DROP TABLE users;"
node dist/cli.js diff main dev
node dist/cli.js rollback dev
psql "postgres://postgres:vxpg@127.0.0.1:5432/dev?sslmode=require" -c "SELECT count(*) FROM users;"

# 7. Scale to zero + transparent Wake-on-Connect (even existing open TLS psql sessions survive!)
node dist/cli.js hibernate main
psql "postgres://postgres:vxpg@127.0.0.1:5432/main?sslmode=require" -c "SELECT count(*) FROM users;"

# 8. Inspect native guest hooks, host WhoIs audit log, and lineage tree
node dist/cli.js status main
node dist/cli.js host-events main
node dist/cli.js host-probe main
node dist/cli.js tree
```

</details>

---

## 💻 CLI Reference

| Command | Description |
|---|---|
| `vxpg doctor [--json]` | Verify API connectivity, worker health, registered services, template & `psql` |
| `vxpg reconcile [--apply] [--json]` | Detect & clean orphan `vxpg` VMs/Points, stale state records, and interrupted SQLite WAL pending ops |
| `vxpg demo [--keep]` | Run the full 7-stage narrated showcase end-to-end |
| `vxpg init [--memory 512] [--cpus 1] [--force]` | Build & pin the warm PostgreSQL 17 template Point |
| `vxpg create <name> [--idle 120]` | Start a branch from the pinned template |
| `vxpg branch <parent> <child> [--idle 120]` | Two-phase `PrepareCapture` + parent Point capture + instant CoW fork |
| `vxpg capture <name> [--note "..."]` | Capture a named two-phase checkpoint-coordinated Point |
| `vxpg list` / `vxpg tree` | Show branch phase & parent/child lineage DAG |
| `vxpg status <name>` | Query `/vxpg.Guest/Status` directly via Virtax Control API |
| `vxpg sql <name> "<SQL>" [--db postgres]` | Run SQL via `/vxpg.Guest/Query` |
| `vxpg diff <branchA> <branchB>` | Compare table row counts, byte sizes, and WAL LSN |
| `vxpg rollback <name> [pointId] [--no-safety-point]` | Replace branch from target Point (captures pre-rollback safety Point by default) |
| `vxpg promote <source> [target] [--shadow-gate] [--max-p95-ratio 2.5] [--no-safety-point] [--destroy-old]` | Zero-DSN, zero-disconnect promotion on `:5432` (preflight check + optional live `--shadow-gate` verification + safety Point + ACID SQLite swap + hibernated archive) |
| `vxpg shadow <source> <candidate> [--port 5432] [--ui-port 7543] [--duration 60] [--max-queue 256] [--json]` | Live wire-level TLS+SCRAM-SHA-256 traffic shadowing with SQLSTATE, `DataRow` SHA-256, and p50/p95 latency regression telemetry |
| `vxpg bisect <branch> --check "<SQL>" [--good <pt>] [--bad <pt>] [--expect t] [--max-ms <N>] [--json]` | Automated `O(log N)` binary search over VirtaX CoW Points to pinpoint the exact Point where a SQL invariant or query latency SLA regressed |
| `vxpg test-migration <parent> <sql-file-or-sql> [--verify "<SQL>"] [--keep]` | Ephemeral CoW fork → run migration → optional verify query → `vxpg diff` → cleanup |
| `vxpg hibernate <name>` / `vxpg wake <name>` | Manual suspend / resume |
| `vxpg host-events [name]` | View `WhoIs`-verified hook events (incl. `forkAudit`) from `vxpg-host` |
| `vxpg host-probe <name>` | Exercise `virtax.cluster.Hosted/Call` (`vxpg-host` → `vxpg-guest`) |
| `vxpg proxy [--port 5432] [--ui-port 7543] [--no-tls] [--passthrough]` | PgBouncer-style multiplexed TLS + SCRAM-SHA-256 proxy + wire shadowing + Live Web Lineage UI |
| `vxpg bench [--runs 3] [--out bench-results.json]` | Run reproducible micro-benchmarks |
| `vxpg prove [--rows 450000] [--writers 8] [--trials 4] [--cache-pairs 6] [--density-count 12] [--memory 1024] [--shared-buffers 320MB] [--worker-mem-cmd "..."]` | Run Proof v5 suite: Exp A (concurrent writers + logical sub + uncommitted txn), Exp B (warm buffers), Exp C (symmetric CoW density), Exp D (`PrepareCapture` A/B), Exp E (TLS continuity + `CancelRequest`), Exp F (live OS `SIGKILL` recovery), Exp G (TLS+SCRAM traffic shadowing & promote gate), Exp H (`O(log N)` CoW Point bisection) — see [`docs/REPRODUCE.md`](docs/REPRODUCE.md) |
| `npm run verify:evidence` | Offline verifier checking all 8 Proof v5 experiments, bench medians & byte-for-byte mirrors |
| `vxpg destroy <name>` | Cleanly remove branch machine, disks, and points |

---

## 📁 Repository Structure

```text
.github/workflows/ci-publish.yml   CI (npm test, go vet, go test, verify:evidence) + GHCR publish
cluster/services.snippet.toml      cluster.toml snippet pinned to verified GHCR SHA tags + digests
proto/                             Protobuf definitions (virtax_init.proto, virtax_hosted.proto, vxpg_guest.proto)
scripts/gen-proto.sh               Reproducible protoc Go gRPC stub generator
scripts/verify-evidence.mjs        Offline evidence verifier (recomputes all Exp A–H & bench stats + mirror diff)
docs/                              Raw Proof v6 & benchmark artifacts (Virtax 0.1.21, L3 nested KVM) + REPRODUCE.md
services/
  guest/                           Static Go Virtax Guest Service (protoc stubs, PrepareCapture, forkAudit, Status/Query/Metrics)
  host/                            Static Go Virtax Host Service (protoc stubs, WhoIs, Hosted/Call, /events, /metrics)
src/
  pg-wire.ts                       Pure-TS PostgreSQL v3 SSL / GSSENC / Startup / CancelRequest / SASL / frame codec
  pg-scram.ts                      Pure-Node RFC 7677 SCRAM-SHA-256 server & client authentication
  tls-cert.ts                      Pure-Node DER/ASN.1 self-signed X.509v3 localhost TLS certificate generator
  pg-backend.ts                    Reusable authenticated PostgreSQL v3 Virtax tunnel client (incl. DISCARD ALL)
  shadow.ts                        Wire-level decrypted TLS+SCRAM transaction shadow engine, DataRow SHA-256 diff & promote gate
  bisect.ts                        Automated O(log N) binary search over VirtaX CoW Points for SQL invariant / SLA regressions
  proxy.ts                         PgBouncer-style transaction-boundary TLS multiplexer + shadow tee + drain gate + SSE API
  store.ts                         Crash-atomic node:sqlite WAL ledger (PRAGMA journal_mode=WAL; synchronous=FULL;)
  virtax.ts                        Template, two-phase capture, fork, rollback, ACID promote, hibernate/wake orchestrator
  guest-rpc.ts                     Client helpers for client.machine.service("/vxpg.Guest/*")
  reconcile.ts                     Crash-safe orphan VM/Disk/Point & SQLite WAL pending-op reconciler
  diff.ts / bench.ts / prove.ts    Diff engine, micro-benchmarks, and 8-experiment Proof v5 harness
  doctor.ts / demo.ts / ui.ts      Pre-flight doctor, 7-stage live demo, Live Lineage DAG + Shadow UI
  cli.ts                           vxpg CLI entrypoint
test/                              Unit, TLS proxy, shadow gate, O(log N) bisect, fake control plane, and OS SIGKILL WAL tests
```

---

## 🛡 Consistency Model, Security Boundaries & Limitations

- **Two-phase checkpointing & the 5s hook window:** On heavy dirty buffers, running a full `CHECKPOINT` inside VirtaX's 5 s `HOOK_BEFORE_CAPTURE` timeout hits our 3.5 s internal hook deadline and gets cancelled (measured in Experiment D: `3,501–3,519 ms` single-phase on 150k dirty rows). By default, `captureBranchPoint()` invokes `/vxpg.Guest/PrepareCapture` *outside* the 5 s cap to flush bulk dirty pages and records `(preparedLSN, preparedAt)`; `HOOK_BEFORE_CAPTURE` checks `pg_wal_lsn_diff` and skips the redundant second `CHECKPOINT` when `walDelta == 0` (always running a delta flush whenever new WAL arrived). That cuts median in-hook time from `3,504 ms` → `50 ms` (`70.08×` / `98.6%` lower, `3/3` cleanly inside budget) at an honest end-to-end trade-off of `24.9 s` vs `20.6 s` median so the full `CHECKPOINT` actually completes instead of aborting. If `PrepareCapture` is unavailable, `HOOK_BEFORE_CAPTURE` still runs as a fallback.
- **Transaction-boundary multiplexing & drain timeout:** In default `multiplex` mode, client TLS/TCP sessions are parked at `ReadyForQuery('I')`, pinned for the full duration of any `BEGIN ... COMMIT` transaction or `COPY IN` stream, and sanitized with `DISCARD ALL` when a pooled backend is handed to a different client. `acquireDrain()` waits up to **`15 s`** for in-flight transactions before proceeding with hibernate/promote, so long-running queries or `idle in transaction` sessions exceeding `15 s` can still be interrupted. Session-scoped objects outside a transaction (`CREATE TEMP TABLE`, `LISTEN/NOTIFY`, session advisory locks) do not persist across hibernate/wake or promote boundaries (pass `--passthrough` if session-level pinning is needed).
- **Wire shadowing heuristics & `--shadow-gate` scope:** `vxpg shadow` filters common non-deterministic SQL (`now()`, `random()`, `pg_backend_pid()`, etc.) from `DataRow` SHA-256 comparison, but unordered `SELECT`s without `ORDER BY`, plan-order changes, or custom volatile functions (`nextval()`, triggers) can still produce checksum differences. `--min-queries` defaults to `1` — pass an explicit `--min-queries N` for meaningful promotion gates; after a shadow session stops, `promote --shadow-gate` can evaluate the most recent stopped report for the same `(target, candidate)` pair.
- **Point bisector assumptions:** `vxpg bisect` assumes a monotonic `good -> bad` predicate over the Point range and reads branch Points from the local SQLite ledger (pass `--verify-endpoints` to probe `[0]` and `[N-1]` before binary search).
- **Runtime, rollback, host ring & image architecture:** Requires **Node.js `>= 22.5`** for built-in `node:sqlite`. `vxpg rollback` replaces the branch from the target Point (capturing a pre-rollback **safety Point** by default; `--no-safety-point` disables). `vxpg-host` keeps the last 500 `/events` entries and `/metrics` counters in memory (live telemetry, cleared on restart). Published GHCR images target **`linux/amd64`**; arm64 clusters should rebuild from `services/guest` and `services/host`.
- **Prototype security boundaries:** Built for single-tenant developer/hackathon evaluation — branches default to password `vxpg`, the proxy terminates TLS on `127.0.0.1:5432` using an auto-generated self-signed X.509v3 certificate (valid for `sslmode=require`; supply a CA-signed cert for `verify-full`), the local dashboard (`127.0.0.1:7543`, including `/api/sql`) is unauthenticated (API responses strip branch passwords and escape rendered HTML), and `vxpg-host` (`169.254.169.254`) authenticates `POST /event` callers via `Hosted/WhoIs` while allowing cluster-local VMs to read `/events` and `/probe`. Production deployments should inject per-branch passwords via Virtax Secret Stores (`client.secret`), authenticate dashboard APIs, and restrict machine network egress.

---

## Built During the Hackathon

**100% of this repository was designed and built during the Virtax Holiday Hackathon (21 Dec 2026 – 2 Jan 2027)**, including:
- `proto/` definitions + official `protoc`-generated Go gRPC stubs (`initpb`, `hostedpb`, `vxpgpb`) for both `vxpg-guest` and `vxpg-host`
- `vxpg-guest` static Go Virtax Guest Service (`PrepareCapture`, `CHECKPOINT` + full `forkAudit` hooks, `WhoIs` identity refresh, `Status`/`Query`/`Metrics`) and `vxpg-host` (`Hosted/WhoIs`, `Hosted/Call`, Prometheus metrics)
- PgBouncer-style multiplexed TLS + SCRAM-SHA-256 PostgreSQL v3 proxy (`src/proxy.ts`, `src/pg-backend.ts`, `src/pg-scram.ts`, `src/tls-cert.ts`) keeping open TLS sessions alive across Hibernate/Wake and Promote with live `CancelRequest (80877102)` forwarding
- Wire-level decrypted TLS+SCRAM live traffic shadowing & `--shadow-gate` promote protection (`src/shadow.ts`) plus automated `O(log N)` VirtaX CoW Point regression bisection (`src/bisect.ts`)
- Crash-atomic `node:sqlite` WAL intent ledger (`src/store.ts`), `vxpg reconcile`, and multi-process OS `SIGKILL` crash-injection test suite (`test/crash-wal.test.ts`)
- 8-experiment live Proof v5 harness (`src/prove.ts`), micro-benchmarks (`src/bench.ts`), strict offline verifier (`scripts/verify-evidence.mjs`), Live Lineage + Shadow UI, docs/tutorial site (`vxpg.pages.dev`), and CI + GHCR publishing

Third-party dependencies (`virtax`, `vitest`, `typescript`, `tsx`, `google.golang.org/grpc`, `google.golang.org/protobuf`, `github.com/jackc/pgx/v5`, `postgres:17-alpine`) are used under their respective open-source licenses.

## License

[MIT](LICENSE)
