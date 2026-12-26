<div align="center">

# `vxpg`

**Cluster-native, branchable PostgreSQL 17 on stock VirtaX `0.1.21`: `virtax_host.ko` CoW hint-bit optimization (`95.1%` less `Private_Dirty` RAM, `87.4%` 12-branch post-scan RAM savings), per-branch eBPF isolation & Secret Stores, zero-disconnect TLS + Extended Query `Parse`/`Bind` rehydration, wire-level traffic shadowing (`--shadow-gate`), and `O(log N)` Point bisection.**

`virtax_host.ko` CoW-freeze `PrepareCapture` · Per-branch VirtaX eBPF + Secret Stores · Extended Query `Parse`/`Bind` + `SET` rehydration · Wire-level TLS shadowing & `vxpg migrate` · `O(log N)` CoW Point bisector · Cluster-native `vxpg deploy` · Multi-worker `move`/`failover` · `protoc` Go guest/host services · Crash-atomic SQLite WAL

[![CI & GHCR Publish](https://github.com/gifarz/vxpg/actions/workflows/ci-publish.yml/badge.svg)](https://github.com/gifarz/vxpg/actions/workflows/ci-publish.yml)
[![Demo Video (2:57)](https://img.shields.io/badge/Demo_Video-2%3A57_MP4-10b981)](https://vxpg.pages.dev/vxpg-demo.mp4)
[![Website & Docs](https://img.shields.io/badge/Docs-vxpg.pages.dev-10b981)](https://vxpg.pages.dev)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
![Virtax 0.1.21](https://img.shields.io/badge/Virtax-0.1.21-10b981)
![PostgreSQL 17](https://img.shields.io/badge/PostgreSQL-17--alpine-336791)
![Node 22.5+](https://img.shields.io/badge/Node-22.5%2B-339933)
![Go 1.24](https://img.shields.io/badge/Go-1.24-00ADD8)

[**Watch 2:57 Live Demo Video**](https://vxpg.pages.dev/vxpg-demo.mp4) ·
[Verify in 60s](#-verify-in-60-seconds-no-cluster-required) ·
[CoW Breakthrough](#-the-virtax_hostko-postgresql-hint-bit-cow-breakthrough) ·
[Live Site](https://vxpg.pages.dev) ·
[Tutorial](https://vxpg.pages.dev/tutorial) ·
[Architecture](#-architecture) ·
[11-Exp Proof v7](#-workload-correctness-security--cow-proof-proof-v7--11-live-experiments-on-virtax-0121) ·
[Benchmarks](#-benchmarks) ·
[Quickstart](#-quickstart) ·
[CLI Reference](#-cli-reference) ·
[Security & Limits](#-consistency-model-security-boundaries--limitations)

</div>

---

<table>
  <tr>
    <td align="center" width="25%"><b>95.1% CoW Fix · 87.4% RAM</b><br/><sub><code>virtax_host.ko</code> hint-bit fix: <b>5,715 → 0</b> dirtied blocks (<b>20.3×</b> less <code>Private_Dirty</code>), <b>87.4%</b> 12-branch post-scan RAM, <b>3.66×</b> warm 1st query</sub></td>
    <td align="center" width="25%"><b>0 Drops · Parse/Bind + Shadow</b><br/><sub>4/4 TLS sessions + PG17 named prepared statements &amp; <code>SET</code> survive Hibernate &amp; Promote (67 ms cancel) + live TLS <code>--shadow-gate</code></sub></td>
    <td align="center" width="25%"><b>eBPF + Secrets · 4-Fork Bisect</b><br/><sub>Per-branch <code>egress=false</code> networks, Secret Store rotated passwords, Bearer API auth (<code>/api/sql 403</code>) &amp; Point #11/16 bisect in 4 forks</sub></td>
    <td align="center" width="25%"><b>58 / 58 CI · 11 Live Proofs</b><br/><sub>43 TS · 15 Go tests · <b>76/76</b> load invariants (3.01×) · <b>28 ms</b> <code>PrepareCapture</code> hook · 2/2 live <code>SIGKILL</code> WAL · cluster-native <code>vxpg deploy</code></sub></td>
  </tr>
</table>

> **Demo video (2:57, 1080p narrated):** [Watch `vxpg-demo.mp4` on `vxpg.pages.dev`](https://vxpg.pages.dev/vxpg-demo.mp4) — live **VirtaX `0.1.21`** walkthrough (`doctor` → CoW fork + `WhoIs` + `forkAudit` → `DROP TABLE`/`diff`/safety-Point `rollback` → `test-migration`/zero-DSN `promote` → multiplexed TLS + `Parse`/`Bind` Wake-on-Connect → all **11 live Proof v7 experiments `Exp A–K`** & `verify:evidence` → honest boundaries & cluster-native `vxpg deploy`).  
> Built for the [Virtax Holiday Hackathon](https://virtax.dev/hackathon/) (21 Dec 2026 – 2 Jan 2027).

### ⚡ Verify in 60 Seconds (No Cluster Required)

```bash
npm ci && npm run build && npm test && npm run verify:evidence
```

Expected output:
```text
Test Files  8 passed (8) | Tests  43 passed (43)   # + 15 Go tests (58/58 total in CI)
[OK]   docs/bench-results-virtax-0.1.21-l3.json (7 metrics, n>=3, commit=4873acf, sha256=ab6ed584ac29411a)
[OK]   docs/proof-virtax-0.1.21.json (76/76 invariants, 3.01x median / 1.9x ratio vs pg_dump/restore, 3.66x warm first query, repeat 36.54ms warm vs 30.14ms cold, 85.8% idle / 87.4% post-query RAM saved, PrepareCapture hook 28ms vs 3506ms (125.21x in-hook, e2e 18615ms vs 8813ms), TLS 4/4 survived + CancelRequest 67ms, live SIGKILL 2/2 clean, TLS shadow 64q safe / 10 err + 10 hash blocked, Point bisect #11/16 in 4 forks, CoW freeze 95.1% less Private_Dirty (2.05x), eBPF+Secrets+Auth OK, Parse/Bind+SET (2 rehydrated, 0 drops), sha256=323d1fd517533c31)
[OK]   mirror site/bench-results.json === docs/bench-results-virtax-0.1.21-l3.json (byte-for-byte)
[OK]   mirror site/proof-results.json === docs/proof-virtax-0.1.21.json (byte-for-byte)
Evidence verification PASSED.
```

---

## 🔬 The `virtax_host.ko` PostgreSQL Hint-Bit CoW Breakthrough

Earlier 12-branch CoW density runs showed a puzzling regression: idle CoW forks saved **85.6%** of host RAM, yet running a **read-only** `SELECT count(*), sum(length(payload)) FROM d_rows` across all 12 branches collapsed RAM savings to **42.5%** — and warm repeat queries ran **2× slower** than cold boots (`62.69 ms` vs `31.44 ms`).

Profiling `/dev/virtax-memory` directly on the worker via `/proc/<vmm_pid>/smaps_rollup`, `/proc/<vmm_pid>/stat` (`minflt`), and PostgreSQL `EXPLAIN (ANALYZE, BUFFERS)` revealed the exact kernel/database interaction:

1. VirtaX maps guest RAM as 4 KiB CoW pages over `/dev/virtax-memory` (`AnonHugePages: 0`).
2. When rows are loaded without freezing visibility metadata, PostgreSQL leaves tuple visibility hint bits (`HEAP_XMIN_COMMITTED`) unset.
3. On every CoW fork, even a **read-only `SELECT`** lazily sets hint bits directly inside `shared_buffers`, dirtying **100% of scanned heap pages (`5,715 / 5,715`)** and forcing `virtax_host.ko` to copy-up **`+49.82 MiB` of `Private_Dirty` RAM per fork** (`+25,631` `minflt`)!

**The fix:** We added CoW-freeze support (`freeze: true` → `VACUUM (FREEZE, ANALYZE)`) directly inside `vxpg-guest`'s `/vxpg.Guest/PrepareCapture` RPC (exposed via `vxpg capture --freeze` and `vxpg branch --freeze`), plus live worker CoW telemetry in `vxpg-host` (`/cow-telemetry` + Prometheus `vxpg_worker_mem_used_bytes`, `vxpg_vmm_count`, `vxpg_vmm_minflt_total`, `vxpg_vmm_rss_bytes`):

| Measurement (VirtaX `0.1.21`, Live Exp I / C / B) | Unfrozen CoW Fork | CoW-Freeze `PrepareCapture` | Improvement |
|---|---:|---:|---:|
| Read-only `SELECT` Shared Dirtied Blocks (80k rows, Exp I) | `5,715` blocks | **`0` blocks** | **100% eliminated** |
| VMM `Private_Dirty` CoW copy-up delta per fork (Exp I) | `+49.82 MiB` | **`+2.45 MiB`** | **95.1% / 20.3× less CoW RAM** |
| VMM minor page faults (`minflt`, Exp I) | `+25,631` | **`+13,354`** | **47.9% fewer faults** |
| Read-only `SELECT` execution latency (Exp I) | `4,254.89 ms` | **`2,072.16 ms`** | **2.05× faster** |
| 12-branch **post-identical-scan** worker RAM savings (Exp C) | `42.5%` (`+1,390 MiB`) | **`87.4%` (`+335.7 MiB` = `27.98 MiB/br`)** | **4.1× lower post-scan RAM** |
| Warm vs Cold repeat-query latency (Exp B) | `62.69 ms` vs `31.44 ms` | **`36.54 ms` vs `30.14 ms`** | **2× regression eliminated** |

---

## ✨ Why `vxpg` Stands Out

Instead of wrapping plain VMs, `vxpg` exercises VirtaX's full native surface — **Machine, Disk, Network (eBPF), Point + `point.pin`, Secret Stores, Ingress, `machine.move` / `moving`, Hibernate/Wake, Tunnel, Cluster/Events, and `protoc` Go `guest_services` + `host_services` (`Hosted/WhoIs`, `Hosted/Call`)** — to solve real database-protocol, kernel-CoW, security, and crash-recovery problems:

| System Layer | How `vxpg` Solves It |
|---|---|
| **`virtax_host.ko` CoW-Freeze & Live Telemetry (`services/guest`, `services/host/cow.go`)** | Eliminates read-only PostgreSQL hint-bit CoW copy-ups (`5,715 → 0` dirtied blocks, `95.1%` less `Private_Dirty`, `87.4%` 12-branch post-scan RAM savings) via `PrepareCapture({ freeze: true })`, while `vxpg-host` exposes live `/cow-telemetry` and Prometheus metrics from `/proc/meminfo`, `/proc/vmstat`, and per-VMM `/proc/<pid>/{comm,stat,status}`. |
| **Per-Branch VirtaX eBPF Isolation, Secret Stores & API Lockdown (`src/virtax.ts`, `src/proxy.ts`)** | Every branch boots on its own isolated VirtaX eBPF network with `egress: false` repeated on every `FromPoint` (verified live in Exp J: lateral branch TCP & internet egress blocked while `127.0.0.1:5432` positive control succeeds). Supports per-branch password rotation stored in VirtaX Secret Stores (`client.secret`), Bearer API auth (`--api-token` / `VXPG_API_TOKEN`, `401`/`200`), and `/api/sql` disabled by default (`403` unless `--enable-sql-console`). |
| **Extended Query `Parse`/`Bind` + `SET` Rehydration & Multiplexed TLS Proxy (`src/proxy.ts`, `src/pg-backend.ts`, `src/pg-scram.ts`)** | Terminates real **TLS (`SSLRequest → 'S'`)** + **RFC 7677 SCRAM-SHA-256**, forwards PostgreSQL **`CancelRequest (80877102)`** (`67 ms` live), parks idle sessions at `ReadyForQuery('I')`, runs `DISCARD ALL` across client reuse, and tracks/rehydrates named **Extended Query `Parse`/`Bind`/`Close` prepared statements and session `SET` GUCs** across both **Hibernate→Wake** and **zero-DSN Promote** (`0` dropped sessions in Exp E & K). |
| **Wire-Level TLS+SCRAM Traffic Shadowing, `--shadow-gate` & `vxpg migrate` (`src/shadow.ts`, `src/migrate.ts`)** | Tees decrypted Simple & Extended Query transactions at `ReadyForQuery('I')` onto a live CoW fork via a zero-stall bounded queue, compares **SQLSTATE errors**, streaming **`DataRow` SHA-256** checksums, and **p50/p95 latency ratios**, and gates `vxpg promote --shadow-gate` and `vxpg migrate` (including `lock_timeout` / `ACCESS EXCLUSIVE` guards). |
| **Automated `O(log N)` VirtaX CoW Point Bisector (`src/bisect.ts`)** | `vxpg bisect <branch> --check "<SQL>"` runs `git bisect`-style binary search directly over chronological VirtaX CoW Points, booting ephemeral CoW microVMs (`⌈log₂(N-1)⌉` forks), checking SQL invariants or latency SLAs (`--max-ms`), and cleaning up every VM + disk in `finally` (`#11/16` isolated in `4` forks, `0` leaks). |
| **LSN-Aware Two-Phase Pre-Checkpoint (`/vxpg.Guest/PrepareCapture`)** | Flushes bulk dirty buffers *outside* VirtaX's 5 s `before-capture` hook cap and records `(preparedLSN, preparedAt)`; `HOOK_BEFORE_CAPTURE` checks `pg_wal_lsn_diff` and skips redundant second flushes when `walDelta == 0`. Cuts median in-hook time from `3,506 ms` (aborted) → **`28 ms`** (**`125.2×` / `99.2%` lower**, `3/3` < 200 ms; honest end-to-end trade-off: `18.6 s` vs `8.8 s` so heavy `CHECKPOINT`s finish cleanly). |
| **Cluster-Native `vxpg deploy` & Multi-Worker `move`/`failover` (`src/deploy.ts`, `Dockerfile.controlplane`)** | Deploys `vxpg` itself as a VirtaX microVM (`ghcr.io/gifarz/vxpg/controlplane:5b819f2`) with a detached VirtaX WAL `Disk` mounted at `/var/lib/vxpg`, VirtaX Secret Store `SecretRef` env vars, Bearer auth, and optional Ingress `--wakes` (live-verified on VirtaX `0.1.21`). Also implements `vxpg move` (`machine.move()` + `moving()` stream) and `vxpg failover` with drain-gated TLS continuity. |
| **Official `protoc` Go Services & Crash-Atomic SQLite WAL (`proto/`, `src/store.ts`, `src/reconcile.ts`)** | Zero hand-rolled protobuf wire bytes (`initpb`, `hostedpb`, `vxpgpb`). Post-fork `forkAudit` repairs cloned RAM identity via `Hosted/WhoIs`, terminates stale backends, drops replication slots, disables logical subscriptions, and stamps `_vxpg_lineage`. All routes and `pending_ops` persist in `node:sqlite` WAL (`synchronous=FULL`), cleaning orphaned **Machines, Disks, Points, and Networks** (live OS `SIGKILL` Exp F: `2/2` clean, `0` leaks). |

---

## 🏗 Architecture

```mermaid
flowchart LR
  C["psql / ORM Pool<br/>(sslmode=require · Parse/Bind)"] -->|"TLS + SCRAM-SHA-256<br/>PG v3 :5432"| P["vxpg Control Plane & Proxy<br/>(cluster-native or local · Bearer UI :7543)"]
  P <-->|"ACID WAL"| DB["SQLite WAL Ledger<br/>(Detached VirtaX Disk / ~/.vxpg/state.db)"]
  P -->|"tunnel(5432) · PrepareCapture(freeze)<br/>Secret Store · eBPF Networks"| API["VirtaX 0.1.21 Control API<br/>:7400"]
  API --> W["virtax-worker"]
  W --> H["vxpg-host (protoc gRPC)<br/>169.254.169.254:80<br/>(WhoIs · Hosted/Call · /cow-telemetry)"]
  W --> M1["main (PG17 microVM)<br/>isolated eBPF net · egress=off<br/>+ vxpg-guest hooks"]
  W --> M2["dev (CoW-frozen fork)<br/>isolated eBPF net · egress=off<br/>+ vxpg-guest forkAudit"]
  M1 -->|"POST /event · GET /identity"| H
  M2 -->|"POST /event · GET /identity"| H
```

---

## 🧪 Workload, Correctness, Security & CoW Proof (Proof v7 — 11 Live Experiments on VirtaX `0.1.21`)

Measured with **`vxpg prove`** on **VirtaX `0.1.21`** (build `8c7846ee18fee6db`, rules `10`, runtime-recorded commit `4873acf`, live-queried pinned GHCR services `5b819f2`) inside **L3 nested KVM** (`6 vCPU / 22 GiB` QEMU/KVM Ubuntu 24.04 guest on an `8 vCPU / 32 GiB` boxd machine).  
Raw unedited artifact emitted directly by `vxpg prove` at [`docs/proof-virtax-0.1.21.json`](docs/proof-virtax-0.1.21.json) — see [`docs/REPRODUCE.md`](docs/REPRODUCE.md) for exact commands, or verify offline:

```bash
npm run verify:evidence
```

| Experiment | Metric | Result | Notes |
|---|---|---:|---|
| **I. `virtax_host.ko` Hint-Bit CoW A/B** (`80,000` rows, `384 MiB` VM, read-only `SELECT`) | Dirtied blocks & `Private_Dirty` CoW RAM | **5,715 → 0 blocks · 95.1% less RAM** | Unfrozen read-only scan dirtied `5,715` blocks (`+49.82 MiB` `Private_Dirty`, `+25,631` `minflt`, `4,254.89 ms`); CoW-freeze `PrepareCapture` dropped to **`0` dirtied blocks**, **`+2.45 MiB` `Private_Dirty` (`20.3×` less)**, **`-47.9%` `minflt`**, **`2.05×` faster** (`2,072.16 ms`), plus live `vxpg-host /cow-telemetry` (`3` VMMs, `52,330` `minflt`) |
| **C. CoW RAM Density** (**12 running branches**, `384 MiB` each, **symmetric scan 12/12 both sides**, with `VACUUM FREEZE`) | Idle & post-identical-scan worker RAM delta | **85.8% idle · 87.4% post-scan saved** | Idle: `+303.86` vs `+2,135.54 MiB` (`25.32` vs `177.96 MiB/br`). After all `12/12` branches on both groups ran `SELECT count(*), sum(length(payload)) FROM d_rows;`: **`+335.70` vs `+2,674.48 MiB` (`27.98` vs `222.87 MiB/br` — up from `42.5%` before the hint-bit fix!)** |
| **B. Warm `shared_buffers`** (6 alternating pairs, 5,000-key lookup, with `VACUUM FREEZE`) | First query, disk reads & repeats | **3.66× faster · 0 reads · repeats fixed** | First query: `1,889.12 ms` (`0` reads, `20,000` hits) vs `6,854.86 ms` (`6,235` reads) — **3.66× median / 3.63× ratio** (`3.23×–4.29×`). Repeat-query regression eliminated (`36.54 ms` warm vs `30.14 ms` cold; honest note: cold stays ~6 ms faster, `3.66×` is **first-query only**) |
| **A. Live Under-Load Fork** (`212.7 MiB`, 450k accounts, **8 persistent pooled writers**, live logical publisher VM, 4 trials) | Invariants, writer stalls & fork vs `pg_dump` | **76 / 76 PASS · 3.01× faster** | `1,173` committed txns, **`0` failed**, max writer gap **`2,483 ms`** (down from `8,986 ms`), all 4 trials beat `pg_dump -Fc`/`pg_restore -j 2`: `15,296 ms` vs `29,117 ms` (**3.01× median / 1.90× ratio**, range `1.35×–3.77×`; Trial 4 forked in `7,089 ms` with `676 ms` capture); proves `terminatedBackends >= 1`, `droppedReplicationSlots: 1`, `disabledSubscriptions: 1`, & uncommitted parent txn lock-free isolation every trial |
| **D. LSN-Aware Two-Phase `PrepareCapture` A/B** (**150,000 dirty rows**, 3 alternating pairs) | `HOOK_BEFORE_CAPTURE` vs honest end-to-end | **28 ms vs 3,506 ms in-hook (125.2×)** | **Timeout fix, not a free speedup:** single-phase aborted at 3.5 s cap all 3 pairs (`3,503–3,520 ms`); two-phase flushed outside cap and cut in-hook time to **`28 ms` median** (`196.3`, `19.8`, `28.4 ms`, **`99.2%` lower**, `3/3` < 200 ms) at honest end-to-end median `18,615 ms` vs `8,813 ms` |
| **E. Multiplexed TLS Continuity + `CancelRequest`** (**4 persistent `sslmode=require` sessions**) | Hibernate→Wake, Promote & Ctrl+C cancel | **4 / 4 survived · 0 drops · 67 ms cancel** | All 4 open TLS + SCRAM-SHA-256 sessions survived Hibernate (`39.0 s`, `hibernated`) → Wake (`6.0 s`) AND Promote (`6,356 ms`, `mch_6fdf… → mch_8bde…`, `124 ms` next query) with **`0` drops** + **`67 ms`** `CancelRequest (80877102)` |
| **K. Real PG17 Extended Query `Parse`/`Bind` + `SET` Rehydration** (`sslmode=require`) | Named prepared stmt & GUC across transitions | **2+2 rehydrated · 0 drops** | Client defined named statement `vxpg_live_stmt` + `SET TimeZone = 'Asia/Jakarta'` (`3\|Asia/Jakarta`), survived **Hibernate→Wake** (`3\|Asia/Jakarta`) AND **Promote** (`mch_80a2… → mch_ee6f…`, `5\|Asia/Jakarta`) with **`0` drops** |
| **J. Per-Branch VirtaX eBPF Isolation, Secret Stores & API Auth** | Network firewall, rotated passwords & API | **All 13 assertions PASS** | Distinct isolated networks (`net_fef24e08` / `net_84f41fa1`), `egress: false` on both, positive `127.0.0.1:5432` probe control PASS, cross-branch TCP & internet egress **blocked**, Secret Store rotated passwords (cross-branch rejected, own accepted), API Bearer **`401` / `200`**, `/api/sql` **`403`** |
| **F. Live-Cluster OS `SIGKILL` Recovery** (real `kill -9` on live VirtaX `0.1.21`, 2 crash points) | SQLite WAL integrity & cluster cleanup | **2 / 2 clean · 0 leaks** | Hard-killed real `forkBranch` after `disk.copy` (`114 ms` reconcile) and after `machine.create` (`348 ms` reconcile): `PRAGMA integrity_check = ok`, `journal_mode = wal`, orphaned machine/disk/point verified deleted on live cluster |
| **G. Live TLS+SCRAM Wire Traffic Shadowing & `--shadow-gate`** (**4 concurrent `sslmode=require` clients**) | Safe replay & broken migration blocking | **64q safe (0 div) · bad BLOCKED** | Safe indexed candidate: `64` decrypted TLS queries replayed (`0` error/checksum div, shadow p95 `22.50 ms` vs primary `68.80 ms`, gate PASS). Broken candidate: caught **`10` `SQLSTATE 42703`** + **`10` `DataRow` SHA-256** div, **`--shadow-gate` blocked promote**, primary untouched |
| **H. Automated `O(log N)` CoW Point Bisection** (**16 VirtaX Points**, corruption at `#11`) | Exact culprit isolation & cleanup | **Point `#11` in 4 forks · 0 leaks** | Tested indices `7 (GOOD) → 11 (BAD) → 9 (GOOD) → 10 (GOOD)` in strictly **`4` CoW forks** (`1.57–2.05 s` each, **`8,542 ms` total**), pinpointing `pnt_fb4cc257855ab4989134` with **`0` leaked VMs** |
| **L. Multi-Worker `move` & `failover`** *(code + unit-tested; live auto-runs on ≥2 workers)* | Live worker migration & failover | **Unit-tested · skipped on 1-worker L3** | `vxpg move` (`machine.move()` + `moving()` stream) & `vxpg failover` verified in `test/proxy.test.ts`; gracefully skipped on single-worker `tame-lark` (`workerCount: 1`) |

---

## ⚡ Benchmarks

Measured with `vxpg bench --runs 3` (`n=3` on every metric) on **VirtaX `0.1.21`** (build `8c7846ee18fee6db`, rules `10`, runtime-recorded commit `4873acf`, pinned GHCR tag `5b819f2`), `docker.io/library/postgres:17-alpine` (1 vCPU, 512 MiB RAM).  
Raw unedited output committed at [`docs/bench-results-virtax-0.1.21-l3.json`](docs/bench-results-virtax-0.1.21-l3.json) (same commit & cluster build as Proof v7 above).

> **Environment & methodology note:** Recorded on a single-node cluster inside **3rd-level nested KVM (L3)** (`6 vCPU / 22 GiB` nested Ubuntu 24.04 QEMU/KVM VM on an `8 vCPU / 32 GiB` boxd machine) — bare-metal hosts will be substantially faster. `client.image.oci(...)` is prefetched before timing, so cold boot measures a **cached OCI image boot** (`initdb` + WAL startup, excluding registry pull). Note that the `1,585 ms` micro-benchmark fork measures an **idle template branch**; under-load fork latencies on a `212.7 MiB` database with 8 writers are reported in Experiment A above.

| Operation | Median | Min | Max | Notes |
|---|---:|---:|---:|---|
| Cold OCI Postgres boot → ready | **11,930 ms** | 11,807 ms | 12,223 ms | cached OCI image + `initdb` + WAL startup |
| Warm pinned template → ready | **1,684 ms** | 1,634 ms | 1,721 ms | **7.1× faster** — CoW disk copy + memory resume |
| Live Point capture (`PrepareCapture` + hook) | **440 ms** | 281 ms | 887 ms | LSN-aware `PrepareCapture` + `HOOK_BEFORE_CAPTURE` |
| Idle template branch fork → ready | **1,585 ms** | 1,568 ms | 1,634 ms | idle CoW fork + `HOOK_AFTER_START_FROM_POINT` + `forkAudit` |
| Hibernate (`CHECKPOINT` hook) | **1,154 ms** | 1,151 ms | 1,430 ms | includes `HOOK_BEFORE_CAPTURE` |
| Wake (API → running) | **1,420 ms** | 1,224 ms | 1,482 ms | includes `HOOK_AFTER_WAKE` |
| Wake-on-Connect (`psql SELECT 1`) | **1,643 ms** | 1,585 ms | 1,650 ms | hibernated → TLS+SCRAM multiplexed proxy → query result |

<details>
<summary><b>Verified live VirtaX 0.1.21 output (Proof v7 Exp I CoW hint-bit A/B, Exp J eBPF+Secrets, Exp K Parse/Bind, live <code>vxpg deploy</code>, Exp D–H)</b></summary>

From the synchronized VirtaX `0.1.21` run (`4873acf` / `5b819f2` GHCR services, `rules 10`):

```text
[prove] Experiment I · virtax_host.ko PostgreSQL hint-bit CoW A/B (80,000 rows, read-only SELECT)
  unfrozen: 4254.89 ms | sharedHit=5715 dirtied=5715 | minflt=+25631 | Private_Dirty=+49.82 MiB (28.93 -> 78.75 MiB)
  frozen:   2072.16 ms | sharedHit=5715 dirtied=0    | minflt=+13354 | Private_Dirty=+2.45 MiB  (34.31 -> 36.76 MiB)
  => 95.1% (20.3x) less Private_Dirty CoW RAM | -47.9% minflt | 2.05x faster | vxpg-host /cow-telemetry observed (3 VMMs)

[prove] Experiment C · 12-branch CoW RAM density (symmetric full-table scan 12/12 both sides, with VACUUM FREEZE)
  idle:       CoW +303.86 MiB (25.32 MiB/br) vs Independent +2135.54 MiB (177.96 MiB/br) => 85.8% saved
  post-query: CoW +335.70 MiB (27.98 MiB/br) vs Independent +2674.48 MiB (222.87 MiB/br) => 87.4% saved (up from 42.5%!)

[prove] Experiment J · Per-branch VirtaX eBPF isolation + Secret Stores + API Bearer Auth
  networks: net_fef24e08d68dd918235b vs net_84f41fa1747d991f0681 (distinct=true, egress=false on both)
  positive control 127.0.0.1:5432=true | crossBranchTcpBlocked=true | internetEgressBlocked=true
  secretStoreUsed=true | distinctPasswords=true | crossBranchPasswordRejected=true | ownRotatedPasswordAccepted=true
  apiUnauthRejected401=true | apiBearerAccepted200=true | apiSqlDisabled403=true

[prove] Experiment K · Real PG17 Extended Query Parse/Bind + SET TimeZone rehydration (sslmode=require)
  initial="3|Asia/Jakarta" -> afterHibernateWake="3|Asia/Jakarta" -> afterPromote("5|Asia/Jakarta", mch_80a2… -> mch_ee6f…)
  statementsRehydrated=2, setsRehydrated=2, droppedConnections=0 => allPassed=true

[deploy] Cluster-native vxpg deploy live check on VirtaX 0.1.21
  machine=mch_9e5e2aee4db52ad2e2d5 (ghcr.io/gifarz/vxpg/controlplane:5b819f2)
  walDisk=/dev/vdb -> /var/lib/vxpg/state.db (1 GiB detached VirtaX Disk) | secretStore=sto_1ab4be8daa5e5b68c29c
  GET /api/state (no auth) -> HTTP 401 | GET /api/state (Bearer) -> HTTP 200 (sqlConsoleEnabled=false)

[prove] Experiment D · LSN-aware Two-phase PrepareCapture A/B (150,000 dirty rows)
  single-phase hook median=3506ms (aborted at 3.5s cap all 3 pairs) vs two-phase hook median=28ms (196.3 / 19.8 / 28.4ms -> 125.21x lower)
  honest e2e median: two-phase 18615ms vs single-phase 8813ms

[prove] Experiment E, F, G, H · TLS Continuity, Live SIGKILL, TLS Shadow Gate & O(log N) Point Bisect
  Exp E: 4/4 TLS sessions survived Hibernate->Wake & Promote (0 drops) + CancelRequest 67ms
  Exp F: live kill -9 after disk.copy (114ms) & machine.create (348ms) -> WAL ok/wal, 0 leaks
  Exp G: safe 64q (0 div, p95 22.5 vs 68.8ms, PASS); broken 10x 42703 + 10x SHA-256 -> promote BLOCKED
  Exp H: Point #11/16 (pnt_fb4cc257855ab4989134) isolated in 4 CoW forks (8542ms, 0 leaked VMs)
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

Three pre-built **`linux/amd64`** images (compiled from official `protoc`-generated Go stubs and pinned with `go.sum`) are published automatically by [CI](.github/workflows/ci-publish.yml) to GitHub Container Registry under immutable commit tags and `:latest`:

- `ghcr.io/gifarz/vxpg/host:5b819f237fff2d2c9cc577742fc3334bb30e1bea` (`sha256:87def9a9220f9ae0121b4083b60df3cc78dbf21dbd2c9112708dd645176de8d7`)
- `ghcr.io/gifarz/vxpg/guest:5b819f237fff2d2c9cc577742fc3334bb30e1bea` (`sha256:578fc70149ae6cd2c8727e07ee56b6fc42dd67ffe98ecc446fcf619cf262c0bd`)
- `ghcr.io/gifarz/vxpg/controlplane:5b819f237fff2d2c9cc577742fc3334bb30e1bea` (`sha256:11ae9e9a7b2b7ab03ec3fe4670019b6e3452d5e8f21e20b26059a84d5937feec`) *(for cluster-native `vxpg deploy`)*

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
npm run verify:evidence
```

### 3. Run Pre-Flight Check & Full 7-Stage Live Demo (or Deploy Cluster-Native)

```bash
export VIRTAX_API=127.0.0.1
export VIRTAX_API_KEY="<your-api-key>"

node dist/cli.js doctor   # checks API, workers, host/guest services, template, psql
node dist/cli.js demo     # runs the full 7-stage showcase end-to-end (~35s)

# Or deploy the vxpg control plane itself inside VirtaX (detached WAL Disk + Secret Store + Bearer auth):
node dist/cli.js deploy --image ghcr.io/gifarz/vxpg/controlplane:5b819f237fff2d2c9cc577742fc3334bb30e1bea --wakes
```

<details>
<summary><b>Interactive step-by-step flow (CoW-freeze fork + isolated eBPF + TLS proxy + CoW telemetry)</b></summary>

```bash
# 1. Initialize and pin warm PG17 template
node dist/cli.js init --memory 512 --cpus 1

# 2. Create main branch on its own isolated VirtaX eBPF network (egress=false by default)
node dist/cli.js create main --idle 120 --rotate-password

# 3. Start Extended Query TLS + SCRAM-SHA-256 proxy (:5432) + Bearer-protected UI (:7543)
node dist/cli.js proxy --port 5432 --ui-port 7543 --api-token dev-secret &

# 4. Connect with standard psql over TLS (sslmode=require) and write data
psql "postgres://postgres:<rotated-pw>@127.0.0.1:5432/main?sslmode=require" \
  -c "CREATE TABLE users (id serial primary key, name text);" \
  -c "INSERT INTO users (name) VALUES ('alice'), ('bob'), ('carol');"

# 5. CoW-frozen copy-on-write fork (VACUUM FREEZE + PrepareCapture + WhoIs forkAudit)
node dist/cli.js branch main dev --freeze --rotate-password

# 6. Shadow-gated migration workflow or destructive diff + reversible rollback
node dist/cli.js migrate main --file ./migration.sql --shadow-seconds 15 --max-p95-ratio 1.25 --promote
node dist/cli.js diff main dev
node dist/cli.js rollback dev

# 7. Hibernate + transparent Wake-on-Connect (open TLS Parse/Bind sessions survive!)
node dist/cli.js hibernate main
psql "postgres://postgres:<rotated-pw>@127.0.0.1:5432/main?sslmode=require" -tAc "SELECT count(*) FROM users;"

# 8. Inspect native guest hooks, host WhoIs audit log, live CoW telemetry, and lineage tree
node dist/cli.js status main
node dist/cli.js host-events main
node dist/cli.js host-probe main
node dist/cli.js cow-telemetry main
node dist/cli.js tree
```

</details>

---

## 💻 CLI Reference

| Command | Description |
|---|---|
| `vxpg doctor [--json]` | Verify API connectivity, worker health, registered services, template & `psql` |
| `vxpg reconcile [--apply] [--json]` | Detect & clean orphan `vxpg` VMs, Disks, Points, isolated eBPF Networks, and interrupted SQLite WAL pending ops |
| `vxpg demo [--keep]` | Run the full 7-stage narrated showcase end-to-end |
| `vxpg init [--memory 512] [--cpus 1] [--force]` | Build & pin the warm PostgreSQL 17 template Point |
| `vxpg create <name> [--idle 120] [--rotate-password] [--shared-network] [--allow-egress]` | Start a branch from the pinned template on an isolated VirtaX eBPF network (`egress: false` default) |
| `vxpg branch <parent> <child> [--freeze] [--rotate-password] [--idle 120]` | Two-phase `PrepareCapture` (optional `--freeze` `VACUUM FREEZE`) + isolated CoW fork + optional Secret Store password rotation |
| `vxpg capture <name> [--freeze] [--note "..."]` | Capture a named checkpoint-coordinated Point (with optional CoW hint-bit freeze) |
| `vxpg list` / `vxpg tree` | Show branch phase & parent/child lineage DAG |
| `vxpg status <name>` | Query `/vxpg.Guest/Status` directly via VirtaX Control API |
| `vxpg sql <name> "<SQL>" [--db postgres]` | Run SQL via `/vxpg.Guest/Query` |
| `vxpg diff <branchA> <branchB>` | Compare table row counts, byte sizes, and WAL LSN |
| `vxpg rollback <name> [pointId] [--no-safety-point]` | Replace branch from target Point (captures pre-rollback safety Point by default) |
| `vxpg promote <source> [target] [--shadow-gate] [--max-p95-ratio 2.5] [--no-safety-point] [--destroy-old]` | Zero-DSN, zero-disconnect promotion on `:5432` (preflight check + optional `--shadow-gate` + safety Point + ACID SQLite swap + hibernated archive) |
| `vxpg migrate <branch> --file <sql> [--shadow-seconds 15] [--max-p95-ratio 1.25] [--max-lock-wait-ms 500] [--promote]` | End-to-end shadow-gated migration workflow (CoW-frozen fork, `lock_timeout` guard, live TLS shadowing, optional auto-promote) |
| `vxpg move <branch> [--to <worker>] [--held-still-ms 50]` / `vxpg failover <branch> [--to <worker>]` | Zero-disconnect live multi-worker migration (`machine.move()` + `moving()` stream) and cross-worker failover |
| `vxpg deploy [--image ...] [--hostname <dns>] [--wakes]` | Deploy `vxpg` itself as a VirtaX microVM with detached WAL `Disk`, VirtaX Secret Store, Bearer auth, and optional Ingress `--wakes` |
| `vxpg shadow <source> <candidate> [--port 5432] [--ui-port 7543] [--duration 60] [--max-queue 256] [--json]` | Live wire-level TLS+SCRAM-SHA-256 traffic shadowing with SQLSTATE, `DataRow` SHA-256, and p50/p95 latency telemetry |
| `vxpg bisect <branch> --check "<SQL>" [--good <pt>] [--bad <pt>] [--expect t] [--max-ms <N>] [--json]` | Automated `O(log N)` binary search over VirtaX CoW Points to pinpoint SQL invariant or latency SLA regressions |
| `vxpg test-migration <parent> <sql> [--verify "<SQL>"] [--freeze] [--keep]` | Ephemeral CoW fork → run migration → optional verify query → `vxpg diff` → cleanup |
| `vxpg hibernate <name>` / `vxpg wake <name>` | Manual suspend / resume |
| `vxpg host-events [name]` / `vxpg host-probe <name>` | View `WhoIs`-verified hook events or exercise `Hosted/Call` (`vxpg-host` → `vxpg-guest`) |
| `vxpg cow-telemetry [name]` | Query live worker `vxpg-host /cow-telemetry` (`/proc/meminfo`, `/proc/vmstat`, per-VMM `minflt`/RSS) |
| `vxpg proxy [--port 5432] [--ui-port 7543] [--api-token <tok>] [--enable-sql-console] [--no-tls] [--passthrough]` | Extended Query TLS + SCRAM-SHA-256 proxy + wire shadowing + Bearer-protected Live Lineage UI |
| `vxpg bench [--runs 3] [--out bench-results.json]` | Run reproducible micro-benchmarks (`n=3`) |
| `vxpg prove [--rows 450000] [--writers 8] [--trials 4] [--cache-pairs 6] [--density-count 12]` | Run all **11 live Proof v7 experiments (`Exp A–K`)** plus optional multi-worker `Exp L` — see [`docs/REPRODUCE.md`](docs/REPRODUCE.md) |
| `npm run verify:evidence` | Offline strict verifier checking all 11 Proof v7 experiments, bench medians & byte-for-byte mirrors |
| `vxpg destroy <name>` | Cleanly remove branch machine, disks, points, and isolated eBPF network |

---

## 📁 Repository Structure

```text
.github/workflows/ci-publish.yml   CI (43 TS + 15 Go tests, go vet, verify:evidence) + 3 GHCR images
Dockerfile.controlplane            Container image for cluster-native `vxpg deploy`
cluster/services.snippet.toml      cluster.toml snippet pinned to verified 5b819f2 GHCR SHA tags + digests
proto/                             Protobuf definitions (virtax_init.proto, virtax_hosted.proto, vxpg_guest.proto)
scripts/gen-proto.sh               Reproducible protoc Go gRPC stub generator
scripts/verify-evidence.mjs        Strict offline evidence verifier (all 11 Proof v7 experiments + bench + mirrors)
docs/                              Raw Proof v7 & benchmark artifacts (VirtaX 0.1.21, commit 4873acf) + REPRODUCE.md
services/
  guest/                           Static Go Guest Service (protoc stubs, PrepareCapture + VACUUM FREEZE, forkAudit, role rotation)
  host/                            Static Go Host Service (protoc stubs, WhoIs, Hosted/Call, /cow-telemetry, Prometheus /metrics)
src/
  pg-wire.ts / pg-scram.ts / tls-cert.ts   Pure-TS PG v3 wire codec (SSL/Cancel/Extended Query), RFC 7677 SCRAM, X.509v3 TLS
  pg-backend.ts                    Reusable PG v3 tunnel client with DISCARD ALL + named Parse/Bind & SET GUC rehydration
  shadow.ts / migrate.ts           Wire-level TLS+SCRAM traffic shadowing, DataRow SHA-256 diff, lock-timeout & shadow-gated migrate
  bisect.ts                        Automated O(log N) binary search over VirtaX CoW Points for SQL invariant / SLA regressions
  proxy.ts                         Extended Query TLS multiplexer + drain gate + Bearer auth + /api/sql 403 lockdown + SSE API
  store.ts                         Crash-atomic node:sqlite WAL ledger (PRAGMA journal_mode=WAL; synchronous=FULL;)
  virtax.ts                        Per-branch eBPF networks, Secret Stores, CoW-freeze capture, fork, rollback, ACID promote, move/failover
  deploy.ts                        Cluster-native `vxpg deploy` (detached WAL Disk, SecretRef env, Ingress --wakes)
  reconcile.ts                     Crash-safe orphan VM/Disk/Point/Network & SQLite WAL pending-op reconciler
  prove.ts / prove-v7.ts / bench.ts  11-experiment Proof v7 harness (Exp A–K + multi-worker Exp L) & micro-benchmarks
  doctor.ts / demo.ts / ui.ts / cli.ts  Doctor, 7-stage demo, Live Lineage + Shadow UI, and CLI entrypoint
test/                              43 TS + 15 Go unit, TLS/Extended Query, shadow gate, bisect, deploy, fake control plane & SIGKILL tests
```

---

## 🛡 Consistency Model, Security Boundaries & Limitations

- **Two-phase checkpointing & the 5s hook window:** On heavy dirty buffers, running a full `CHECKPOINT` inside VirtaX's 5 s `HOOK_BEFORE_CAPTURE` timeout hits our 3.5 s internal hook budget and gets cancelled (Experiment D: `3,503–3,520 ms` single-phase on 150k dirty rows). By default, `captureBranchPoint()` invokes `/vxpg.Guest/PrepareCapture` *outside* the 5 s cap (with optional `--freeze` `VACUUM (FREEZE, ANALYZE)`) and records `(preparedLSN, preparedAt)`; `HOOK_BEFORE_CAPTURE` skips redundant flushes when `walDelta == 0`. That cuts median in-hook time from `3,506 ms` → **`28 ms`** (`125.2×` / `99.2%` lower, `3/3` < 200 ms) at an honest end-to-end trade-off of `18.6 s` vs `8.8 s` median so heavy `CHECKPOINT`s finish instead of aborting.
- **Extended Query multiplexing & drain timeout:** Idle clients park at `ReadyForQuery('I')`, backends run `DISCARD ALL` across client reuse, and named `Parse`/`Bind`/`Close` prepared statements plus session `SET` GUCs rehydrate automatically across Hibernate/Wake and Promote (verified live in Exp K). `acquireDrain()` waits up to `15 s` for in-flight transactions; session-scoped temp tables, `LISTEN`/`NOTIFY`, and advisory locks still require `--passthrough`.
- **Multi-worker `move` & `failover` (Exp L):** `vxpg move` (`machine.move()` + `machine.moving()` stream) and `vxpg failover` are fully implemented and unit-tested (`test/proxy.test.ts`, `58/58` CI tests). Because our free nested-KVM testbed (`tame-lark`) has 1 worker, Exp L gracefully records `skippedReason` in the L3 proof artifact and executes live automatically on any `>= 2`-worker cluster.
- **Security model & remaining dev edges:** Branches default to per-branch isolated VirtaX eBPF networks (`egress: false` repeated on every `FromPoint`), support per-branch password rotation persisted in VirtaX Secret Stores (`--rotate-password`), protect the dashboard API with Bearer tokens (`--api-token` / `VXPG_API_TOKEN`, auto-provisioned by `vxpg deploy`), and disable `/api/sql` by default (`403` unless `--enable-sql-console`). Remaining dev boundaries: localhost TLS uses an auto-generated self-signed X.509v3 certificate (`sslmode=require`; supply a CA-signed cert for `verify-full`), and `vxpg-host` (`169.254.169.254`) authenticates `POST /event` via `Hosted/WhoIs` while trusting cluster-local callers on read endpoints.
- **Runtime, host permissions & image architecture:** Requires **Node.js `>= 22.5`** for built-in `node:sqlite`. `vxpg-host` runs unprivileged in the host PID namespace (reads `/proc/meminfo`, `/proc/vmstat`, and per-VMM `stat`/`status`; `/proc/<pid>/smaps_rollup` requires root) and stores the last 500 `/events` in memory. Published GHCR images (`guest`, `host`, `controlplane`) target **`linux/amd64`**; arm64 clusters should rebuild from source.

---

## Built During the Hackathon

**100% of this repository was designed and built during the Virtax Holiday Hackathon (21 Dec 2026 – 2 Jan 2027)**, including:
- `virtax_host.ko` CoW hint-bit diagnosis, CoW-freeze `PrepareCapture({ freeze: true })`, and `vxpg-host /cow-telemetry` + Prometheus CoW metrics
- `proto/` definitions + official `protoc`-generated Go gRPC stubs (`initpb`, `hostedpb`, `vxpgpb`) for `vxpg-guest` and `vxpg-host`
- Per-branch VirtaX eBPF network isolation (`egress: false`), VirtaX Secret Store password rotation, Bearer API auth (`/api/sql 403`), and cluster-native `vxpg deploy` (`Dockerfile.controlplane` + detached WAL `Disk` + Ingress `--wakes`)
- Extended Query multiplexed TLS + SCRAM-SHA-256 proxy with named `Parse`/`Bind` + `SET` GUC rehydration, live `CancelRequest (80877102)`, wire-level TLS traffic shadowing (`--shadow-gate`), `vxpg migrate`, and `O(log N)` CoW Point bisection (`src/bisect.ts`)
- Multi-worker `vxpg move` / `vxpg failover`, crash-atomic `node:sqlite` WAL intent ledger (`src/store.ts`), `vxpg reconcile`, and OS `SIGKILL` crash tests
- 11-experiment live Proof v7 harness (`src/prove.ts`, `src/prove-v7.ts`), micro-benchmarks, strict offline verifier (`scripts/verify-evidence.mjs`), Live Lineage UI, docs/tutorial site (`vxpg.pages.dev`), and CI + 3-image GHCR publishing

Third-party dependencies (`virtax`, `vitest`, `typescript`, `tsx`, `google.golang.org/grpc`, `google.golang.org/protobuf`, `github.com/jackc/pgx/v5`, `postgres:17-alpine`) are used under their respective open-source licenses.

## License

[MIT](LICENSE)
