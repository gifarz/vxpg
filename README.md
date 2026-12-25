<div align="center">

# `vxpg`

**Branchable, scale-to-zero PostgreSQL 17 built natively on [Virtax](https://virtax.dev).**

Copy-on-write database forks · Checkpoint-coordinated Points · Reversible rollbacks · Wake-on-Connect `psql` proxy · Native Guest & Host services

[![CI & GHCR Publish](https://github.com/gifarz/vxpg/actions/workflows/ci-publish.yml/badge.svg)](https://github.com/gifarz/vxpg/actions/workflows/ci-publish.yml)
[![Website & Docs](https://img.shields.io/badge/Docs-vxpg.pages.dev-10b981)](https://vxpg.pages.dev)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
![Virtax 0.1.20](https://img.shields.io/badge/Virtax-0.1.20-10b981)
![PostgreSQL 17](https://img.shields.io/badge/PostgreSQL-17--alpine-336791)
![Node 22+](https://img.shields.io/badge/Node-22%2B-339933)
![Go 1.24](https://img.shields.io/badge/Go-1.24-00ADD8)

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
    <td align="center" width="25%"><b>48 / 48</b><br/><sub>under-load invariants passed<br/>(3,383 txns · 0 failed)</sub></td>
    <td align="center" width="25%"><b>89.2%</b><br/><sub>lower worker RAM<br/>(12 CoW forks vs independent)</sub></td>
    <td align="center" width="25%"><b>2.78×</b><br/><sub>faster warm first query<br/>(0 vs 5,825 shared reads)</sub></td>
    <td align="center" width="25%"><b>29 / 29</b><br/><sub>tests passing in CI<br/>(18 TS · 11 Go + <code>verify:evidence</code>)</sub></td>
  </tr>
</table>

> Built for the [Virtax Holiday Hackathon](https://virtax.dev/hackathon/) (21 Dec 2026 – 2 Jan 2027).

---

## ✨ Why `vxpg` Stands Out

Instead of treating Virtax like a plain VM wrapper, `vxpg` wires PostgreSQL directly into Virtax's lowest-level primitives:

| Virtax Primitive | How `vxpg` Uses It |
|---|---|
| **Guest Service (`vxpg-guest`)** | Runs inside every Postgres microVM (`[[cluster.guest_services]]`). Executes `CHECKPOINT` on `before-capture`; runs a full post-fork **`forkAudit`** on `after-start-from-point` (`WhoIs` identity refresh with retries, stale backend termination, inactive replication slot drop, enabled subscription disable, `pg_is_in_recovery()` + `pg_postmaster_start_time()` check, atomic write-and-rollback probe, and `_vxpg_lineage` stamp); logs readiness on `after-wake`. |
| **Custom Guest gRPC RPCs** | Exposes `/vxpg.Guest/Status`, `/vxpg.Guest/Query`, and `/vxpg.Guest/Metrics` over Virtax's Unix socket via `client.machine.service` — zero extra open ports inside the VM. |
| **Host Service (`vxpg-host`)** | Runs on every worker at `169.254.169.254` (`[[cluster.host_services]]`). Authenticates lifecycle events with unspoofable `virtax.cluster.Hosted/WhoIs`, exposes Prometheus `/metrics`, and probes guest services directly via `virtax.cluster.Hosted/Call` (`GET /probe?machine=<id>`). |
| **Pinned Warm Points** | `vxpg init` initializes PostgreSQL 17 once, captures a Point, and pins it (`client.point.pin`) so new branches boot **7.1× faster** than cold OCI boot. |
| **Hibernate / Wake + Tunnel** | Pure-TS PostgreSQL v3 wire proxy routes `psql .../branch` over `client.machine.tunnel(id, 5432)`, handles `GSSENCRequest` & `SSLRequest`, coalesces concurrent wakes (single-flight), and auto-hibernates idle branches. |
| **Wire-Level `promote` & `test-migration`** | Because `vxpg` owns a single-port `:5432/branch` proxy, `vxpg promote <branch>` switches `main` with zero DSN change (preflight check + safety Point + archived fallback) and `vxpg test-migration` forks, runs SQL, diffs, and cleans up in one command. |

| **Live Lineage Dashboard** | Self-contained web UI (`http://127.0.0.1:7543`) with SSE live events, SVG lineage DAG, one-click fork/hibernate/wake/promote/rollback, SQL runner, and verified `WhoIs` + `forkAudit` timeline. |

### The CoW Memory-Fork Identity Fix & `forkAudit`

When a Virtax Point clones guest RAM copy-on-write, any in-guest daemon wakes up inside the forked VM still holding its *parent's* `mch_...` ID in memory. `vxpg-guest` solves this at the hypervisor boundary: on `HOOK_AFTER_START_FROM_POINT`, it queries `GET http://169.254.169.254/identity` (`vxpg-host` → `virtax.cluster.Hosted/WhoIs`) with short bounded retries to obtain the **true post-fork `mch_...` ID** before stamping `_vxpg_lineage` (and surfaces any `WhoIs` lookup failure in the hook event if unreachable).

---

## 🏗 Architecture

```mermaid
flowchart LR
  C["psql / App Client"] -->|"PG v3 wire<br/>:5432"| P["vxpg Proxy<br/>(single-flight wake + reaper)"]
  UI["Web Lineage UI<br/>:7543"] <-->|"REST + SSE"| P
  P -->|"tunnel(5432) &<br/>machine.service"| API["Virtax Control API<br/>:7400"]
  API --> W["virtax-worker"]
  W --> H["vxpg-host<br/>169.254.169.254:80<br/>(WhoIs + Hosted/Call)"]
  W --> M1["main (PG17 microVM)<br/>+ vxpg-guest hooks"]
  W --> M2["dev (CoW fork)<br/>+ vxpg-guest hooks"]
  M1 -->|"POST /event · GET /identity"| H
  M2 -->|"POST /event · GET /identity"| H
```

---

## 🧪 Workload, Correctness & Density Proof

Measured with **`vxpg prove`** on **Virtax `0.1.20`** (build `d9ad17fef3331ffd`, rules `9`, commit `27ef190`, pinned GHCR services `82df208`) inside **L3 nested KVM** (`6 vCPU / 22 GiB` QEMU/KVM Ubuntu 24.04 guest on an `8 vCPU / 32 GiB` boxd machine).  
Raw artifact committed at [`docs/proof-virtax-0.1.20.json`](docs/proof-virtax-0.1.20.json) — verify offline with zero cluster required:

```bash
npm run verify:evidence
```

| Experiment | Metric | Result | Notes |
|---|---|---:|---|
| **A. Live Under-Load Fork** (`144.5 MiB`, 300k accounts, **8 persistent pooled writers**, 4 trials) | Correctness invariants | **48 / 48 PASS** | 12/12 per trial: `pg_postmaster_start_time()` continuity, distinct `WhoIs` ID, `forkAudit` healthy, double-entry ledger `SUM = 300,000,000`, 1:1 `transfers`↔`transfer_audit`, pre/post witness markers, write isolation |
| **A. Live Under-Load Fork** | Writer transactions | **3,383 committed · 0 failed** | deadlock-free `ORDER BY id FOR UPDATE` ledger transfers across capture/fork |
| **A. Live Under-Load Fork** | Fork ready vs `pg_dump -Fc` + `pg_restore -j 2` | **11,819 ms vs 16,985 ms (1.52×)** | up to **2.38×** (trial 1); includes full `CHECKPOINT` hook + `forkAudit` on busy L3 host |
| **B. Warm `shared_buffers`** (6 alternating pairs, 5,000-key lookup) | First query execution time | **2,153.79 ms vs 5,939.18 ms (2.78×)** | warm-first & cold-first alternated (2.04×–3.30×) |
| **B. Warm `shared_buffers`** | PostgreSQL shared block reads | **0 vs 5,825 reads** | warm fork served all 20,014 blocks from inherited RAM cache (`hit=20,014, read=0`) |
| **B. Warm `shared_buffers`** | Repeat query (honest note) | 37.7 ms vs 32.8 ms (cold slightly faster) | matches expected CoW page-table fault overhead after cache is warmed |
| **C. CoW RAM Density** (**12 concurrent running branches**, 384 MiB RAM each) | Worker `MemTotal − MemAvailable` delta | **+282.42 MiB vs +2,620.60 MiB** | **23.54 MiB/branch** vs 218.38 MiB/branch — **89.2% lower RAM** |

---

## ⚡ Benchmarks

Measured with `vxpg bench --runs 3` (`n=3` on every metric) on **Virtax `0.1.20`** (build `d9ad17fef3331ffd`, rules `9`, commit `27ef190`, GHCR tag `82df208`), `docker.io/library/postgres:17-alpine` (1 vCPU, 512 MiB RAM).  
Raw output committed at [`docs/bench-results-virtax-0.1.20-l3.json`](docs/bench-results-virtax-0.1.20-l3.json).

> **Environment & methodology note:** Recorded on a single-node cluster running inside **3rd-level nested KVM (L3)** (`6 vCPU / 22 GiB` nested Ubuntu 24.04 QEMU/KVM VM on an `8 vCPU / 32 GiB` boxd machine) — bare-metal hosts will be substantially faster. `client.image.oci(...)` is prefetched before timing, so cold boot measures a **cached OCI image boot** (`initdb` + WAL startup, excluding registry pull).

| Operation | Median | Min | Max | Notes |
|---|---:|---:|---:|---|
| Cold OCI Postgres boot → ready | **12,576 ms** | 11,984 ms | 13,296 ms | cached OCI image + `initdb` + WAL startup |
| Warm pinned template → ready | **1,765 ms** | 1,707 ms | 1,878 ms | **7.1× faster** — CoW disk copy + memory resume |
| Live Point capture (`CHECKPOINT` hook) | **427 ms** | 423 ms | 600 ms | includes `HOOK_BEFORE_CAPTURE` |
| Instant live branch fork → ready | **2,005 ms** | 1,713 ms | 2,368 ms | CoW fork + `HOOK_AFTER_START_FROM_POINT` + `forkAudit` |
| Hibernate (`CHECKPOINT` hook) | **897 ms** | 863 ms | 968 ms | includes `HOOK_BEFORE_CAPTURE` |
| Wake (API → running) | **1,410 ms** | 1,191 ms | 1,620 ms | includes `HOOK_AFTER_WAKE` |
| Wake-on-Connect (`psql SELECT 1`) | **1,631 ms** | 1,390 ms | 2,036 ms | hibernated → TCP proxy → query result |

<details>
<summary><b>Verified live <code>vxpg-host</code> <code>WhoIs</code>, <code>forkAudit</code>, <code>test-migration</code> & <code>promote</code> output</b></summary>

From `vxpg demo` + smoke tests on Virtax `0.1.20` (`82df208` services):

```text
━━━ 3/7 · Instant Copy-on-Write Fork: "demo-main-pww7" -> "demo-fork-pww7" ━━━
Captured Point pnt_f7a84d73a940f6c2ec53 in 544 ms (CHECKPOINT hook) -> Forked "demo-fork-pww7" (mch_5adf7c7fae259aa6ff6e) in 1186 ms
Post-fork guest identity verified via WhoIs: guest.machineId=mch_5adf7c7fae259aa6ff6e (distinct from parent mch_eb2028cdf1c2b8ba846c)
forkAudit: whoIsVerified=true, terminated=0, slotsDropped=0, subsDisabled=0, inRecovery=false, writeProbeOk=true, postmasterStart=2026-12-25 01:12:22.950842+00
Latest _vxpg_lineage rows inside fork:
  #5 machine=mch_5adf7c7fae259aa6ff6e event=forked-from-point lsn=0/1564F90
  #3 machine=mch_eb2028cdf1c2b8ba846c event=forked-from-point lsn=0/153A968
  #1 machine=mch_0d89f6a50a61072765c6 event=template-initialized lsn=0/153A5E0

━━━ 5/7 · Instant Point-in-Time Rollback of "demo-fork-pww7" ━━━
Rolled back "demo-fork-pww7" to pnt_f7a84d73a940f6c2ec53 in 1455 ms -> restored_customers=3

━━━ 6/7 · Scale-to-Zero Hibernate & Transparent Wake-on-Connect ━━━
Hibernated "demo-main-pww7" in 611 ms (0 worker CPU/RAM held)
psql Wake-on-Connect succeeded in 1447 ms -> count=3 (zero dropped connections)

━━━ 7/7 · Host Service Verification (WhoIs Events + Hosted/Call Guest Probe) ━━━
Hosted/Call /probe(mch_eb2028cdf1c2b8ba846c) -> pgReady=true, machineId=mch_eb2028cdf1c2b8ba846c, lsn=0/15672F8
  [WhoIs] vxpg-demo-fork-pww7 (mch_5adf7c7fae259aa6ff6e) · after-start-from-point · 499.3 ms · LSN 0/1564F90
  [WhoIs] vxpg-demo-fork-pww7 (mch_5adf7c7fae259aa6ff6e) · before-capture · 133.7 ms · LSN 0/156FE90
  [WhoIs] vxpg-demo-fork-pww7-rb-my2aq1xa (mch_2d4117919fc946a4da03) · after-start-from-point · 678.2 ms · LSN 0/1564F90
  [WhoIs] vxpg-demo-main-pww7 (mch_eb2028cdf1c2b8ba846c) · before-capture · 183.9 ms · LSN 0/1566FD8
  [WhoIs] vxpg-demo-main-pww7 (mch_eb2028cdf1c2b8ba846c) · after-wake · 500.1 ms · LSN 0/1566FD8

[PASS] migration on ephemeral branch "mig-aqate" (forked from "smk-main" in 549ms capture + 1365ms fork, sql 111ms, kept=false)
Promoted "smk-release" -> "smk-main" (mch_21e71976d3f69ffbda89) in 1244 ms | safety point pnt_f4cf50ef99f443fa2d05
```

</details>

---

## 🚀 Quickstart

### Prerequisites
- A running **Virtax `0.1.17+`** cluster (single-node or multi-node)
- **Node.js 22+** (`psql` optional for connecting via the wire proxy)
- `VIRTAX_API` and `VIRTAX_API_KEY` set in your environment
- *(Optional)* **Go 1.24+** & **Docker** if building custom service images instead of using GHCR

### 1. Register the Native Virtax Services

Pre-built static `FROM scratch` **`linux/amd64`** images (pinned with `go.sum`) are published automatically by [CI](.github/workflows/ci-publish.yml) to GitHub Container Registry under immutable commit tags and `:latest`:

- `ghcr.io/gifarz/vxpg/host:82df2083014b957d062dd177b6637ceed83059b1`
- `ghcr.io/gifarz/vxpg/guest:82df2083014b957d062dd177b6637ceed83059b1`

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
<summary><b>Interactive step-by-step flow (proxy + <code>psql</code> + Live UI)</b></summary>

```bash
# 1. Initialize and pin warm PG17 template
node dist/cli.js init --memory 512 --cpus 1

# 2. Create main branch from pinned template
node dist/cli.js create main --idle 120

# 3. Start PG wake-on-connect proxy (:5432) + Live Lineage UI (:7543)
node dist/cli.js proxy --port 5432 --ui-port 7543 &

# 4. Connect with standard psql and write data
psql "postgres://postgres:vxpg@127.0.0.1:5432/main" \
  -c "CREATE TABLE users (id serial primary key, name text);" \
  -c "INSERT INTO users (name) VALUES ('alice'), ('bob'), ('carol');"

# 5. Instant copy-on-write fork (triggers before-capture + after-start-from-point)
node dist/cli.js branch main dev

# 6. Destructive change on dev, diff, and reversible rollback (captures safety Point first)
psql "postgres://postgres:vxpg@127.0.0.1:5432/dev" -c "DROP TABLE users;"
node dist/cli.js diff main dev
node dist/cli.js rollback dev
psql "postgres://postgres:vxpg@127.0.0.1:5432/dev" -c "SELECT count(*) FROM users;"

# 7. Scale to zero + transparent Wake-on-Connect
node dist/cli.js hibernate main
psql "postgres://postgres:vxpg@127.0.0.1:5432/main" -c "SELECT count(*) FROM users;"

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
| `vxpg demo [--keep]` | Run the full 7-stage narrated showcase end-to-end |
| `vxpg init [--memory 512] [--cpus 1] [--force]` | Build & pin the warm PostgreSQL 17 template Point |
| `vxpg create <name> [--idle 120]` | Start a branch from the pinned template |
| `vxpg branch <parent> <child> [--idle 120]` | Capture parent Point + instant CoW fork |
| `vxpg capture <name> [--note "..."]` | Capture a named checkpoint-coordinated Point |
| `vxpg list` / `vxpg tree` | Show branch phase & parent/child lineage DAG |
| `vxpg status <name>` | Query `/vxpg.Guest/Status` directly via Virtax Control API |
| `vxpg sql <name> "<SQL>" [--db postgres]` | Run SQL via `/vxpg.Guest/Query` |
| `vxpg diff <branchA> <branchB>` | Compare table row counts, byte sizes, and WAL LSN |
| `vxpg rollback <name> [pointId] [--no-safety-point]` | Replace branch from target Point (captures pre-rollback safety Point by default) |
| `vxpg promote <source> [target] [--no-safety-point] [--destroy-old]` | Zero-DSN-change promotion on `:5432` (preflight check + safety Point + hibernated archive) |
| `vxpg test-migration <parent> <sql-file-or-sql> [--verify "<SQL>"] [--keep]` | Ephemeral CoW fork → run migration → optional verify query → `vxpg diff` → cleanup |
| `vxpg hibernate <name>` / `vxpg wake <name>` | Manual suspend / resume |
| `vxpg host-events [name]` | View `WhoIs`-verified hook events (incl. `forkAudit`) from `vxpg-host` |
| `vxpg host-probe <name>` | Exercise `virtax.cluster.Hosted/Call` (`vxpg-host` → `vxpg-guest`) |
| `vxpg proxy [--port 5432] [--ui-port 7543]` | PG v3 Wake-on-Connect proxy + Live Web Lineage UI |
| `vxpg bench [--runs 3] [--out bench-results.json]` | Run reproducible micro-benchmarks |
| `vxpg prove [--rows 300000] [--writers 8] [--trials 4] [--cache-pairs 6] [--density-count 12]` | Run under-load fork correctness, warm `shared_buffers`, and CoW density proof suite |
| `npm run verify:evidence` | Offline verifier checking committed benchmark + proof JSON invariants & medians |
| `vxpg destroy <name>` | Cleanly remove branch machine, disks, and points |

---

## 📁 Repository Structure

```text
.github/workflows/ci-publish.yml   CI (npm test, go vet, go test) + GHCR image publishing
cluster/services.snippet.toml      cluster.toml snippet pinned to verified GHCR SHA tags
docs/                              Raw benchmark artifact (Virtax 0.1.17, L3 nested KVM)
scripts/build-services.sh          Local Docker build & push helper for custom tags
services/
  guest/                           Static Go Virtax Guest Service (Configure, Hook, Status, Query, Metrics)
  host/                            Static Go Virtax Host Service (WhoIs, Hosted/Call, /events, /metrics)
src/
  pg-wire.ts                       Pure-TS PostgreSQL v3 GSSENC / SSL / Startup / Error codec
  proxy.ts                         Single-flight Wake-on-Connect TCP proxy + idle reaper + SSE API
  virtax.ts                        Template, fork, rollback (+ safety Point), hibernate/wake orchestrator
  guest-rpc.ts                     Protobuf wire helpers for client.machine.service("/vxpg.Guest/*")
  diff.ts                          Cross-branch table row / byte-size / LSN diff engine
  bench.ts                         End-to-end benchmark harness (incl. real psql Wake-on-Connect)
  doctor.ts                        Cluster pre-flight checker
  demo.ts                          7-stage live showcase runner
  store.ts                         Atomic JSON state store & lineage tree builder
  ui.ts                            Built-in Live Lineage DAG & Hook Timeline dashboard
  cli.ts                           vxpg CLI entrypoint
test/                              Unit, TCP wake-proxy, and virtax/testing fake control plane tests
```

---

## 🛡 Consistency Model, Security Boundaries & Limitations

- **Checkpoint-coordinated snapshots & the 5s hook window:** `HOOK_BEFORE_CAPTURE` runs `CHECKPOINT` inside a **3.5s context budget** so it finishes within Virtax init's **5s per-hook timeout** (10s worker cap). On write-heavy workloads with large dirty `shared_buffers`, `CHECKPOINT` can exceed 3.5s; Virtax still proceeds with the capture. Because a Virtax Point snapshots *both* VM RAM and disks at the same instant, a machine resumed or forked from that Point continues with its buffer pool intact, while a cold boot from disk alone relies on standard PostgreSQL WAL crash recovery.
- **Rollback semantics:** `vxpg rollback` replaces the branch's machine with a fresh copy booted from the target Point, discarding writes made on that branch *after* the target Point. By default, `rollbackBranch()` captures a pre-rollback **safety Point** before tearing down the old VM (`--no-safety-point` disables this) so an unintended rollback can itself be undone.
- **Host telemetry ring & image architecture:** `vxpg-host` keeps the last 500 `/events` entries and Prometheus `/metrics` counters in memory (cleared if the host service restarts — live telemetry, not durable audit storage). Published GHCR service images are built for **`linux/amd64`**; arm64 clusters should rebuild from `services/guest` and `services/host`.
- **Manual protobuf wire codec in Go services:** Virtax currently ships official SDKs for TypeScript and Rust (`virtax`), not Go. To keep `vxpg-guest` and `vxpg-host` as tiny zero-dependency `FROM scratch` binaries without requiring `protoc`, they use a focused protobuf wire codec (`services/guest/proto_wire.go`, `services/host/main.go`, covered by `go test` in CI) matching `guest.proto`, `init.proto`, `hosted.proto`, and `cluster.proto` in Virtax `0.1.17`. Breaking changes to those internal protos in future Virtax releases would require updating the wire helpers.
- **Prototype security boundaries:** Built for single-tenant developer/hackathon evaluation — branches default to password `vxpg`, the local wire proxy (`127.0.0.1:5432`) declines `GSSENCRequest`/`SSLRequest` with `'N'` (plaintext on localhost), the local dashboard (`127.0.0.1:7543`, including `/api/sql`) is unauthenticated (API responses omit branch passwords and escape rendered HTML), and `vxpg-host` (`169.254.169.254`) authenticates `POST /event` callers via `Hosted/WhoIs` while allowing cluster-local VMs to read `/events` and `/probe`. Production deployments should terminate TLS at the proxy, inject per-branch passwords via Virtax Secret Stores (`client.secret`), authenticate dashboard APIs, and restrict machine network egress.

---

## Built During the Hackathon

**100% of this repository was designed and built during the Virtax Holiday Hackathon (21 Dec 2026 – 2 Jan 2027)**, including:
- `vxpg-guest` static Go Virtax Guest Service (`virtax.init.Guest` + `vxpg.Guest`, `pgx/v5` SCRAM-SHA-256 client with `QueryExecModeSimpleProtocol`, `WhoIs` post-fork identity refresh with retries)
- `vxpg-host` static Go Virtax Host Service (`virtax.cluster.Hosted` `WhoIs` & `Call` client, Prometheus metrics, event ring buffer)
- TypeScript `vxpg` control plane, PostgreSQL v3 Wake-on-Connect TCP proxy, idle reaper, diff engine, `doctor`, `demo`, benchmark harness, live SVG lineage dashboard, and CLI
- TypeScript (`vitest` + `virtax/testing`), TCP wake-proxy socket tests, Go wire/gRPC unit tests, and GitHub Actions CI + GHCR publishing
- Full live end-to-end verification and committed benchmarks + proof suite on Virtax `0.1.17`, `0.1.19` & `0.1.20`

Third-party dependencies (`virtax`, `vitest`, `typescript`, `tsx`, `google.golang.org/grpc`, `github.com/jackc/pgx/v5`, `postgres:17-alpine`) are used under their respective open-source licenses.

## License

[MIT](LICENSE)
