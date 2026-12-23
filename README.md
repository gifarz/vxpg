<div align="center">

# `vxpg`

**Branchable, scale-to-zero PostgreSQL 17 built natively on [Virtax](https://virtax.dev).**

Copy-on-write database forks · Checkpoint-coordinated Points · Reversible rollbacks · Wake-on-Connect `psql` proxy · Native Guest & Host services

[![CI & GHCR Publish](https://github.com/gifarz/vxpg/actions/workflows/ci-publish.yml/badge.svg)](https://github.com/gifarz/vxpg/actions/workflows/ci-publish.yml)
[![Website & Docs](https://img.shields.io/badge/Docs-vxpg.pages.dev-10b981)](https://vxpg.pages.dev)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
![Virtax 0.1.17](https://img.shields.io/badge/Virtax-0.1.17-10b981)
![PostgreSQL 17](https://img.shields.io/badge/PostgreSQL-17--alpine-336791)
![Node 22+](https://img.shields.io/badge/Node-22%2B-339933)
![Go 1.24](https://img.shields.io/badge/Go-1.24-00ADD8)

[Live Site](https://vxpg.pages.dev) ·
[Tutorial](https://vxpg.pages.dev/tutorial) ·
[Architecture](#-architecture) ·
[Benchmarks](#-benchmarks) ·
[Quickstart](#-quickstart) ·
[CLI Reference](#-cli-reference) ·
[Consistency & Limits](#-consistency-model-security-boundaries--limitations)

</div>

---

<table>
  <tr>
    <td align="center" width="25%"><b>6.5×</b><br/><sub>faster than cold OCI boot<br/>(pinned warm template)</sub></td>
    <td align="center" width="25%"><b>620 ms</b><br/><sub>median live Point capture<br/>(with <code>CHECKPOINT</code> hook)</sub></td>
    <td align="center" width="25%"><b>1.80 s</b><br/><sub>median Wake-on-Connect<br/>(<code>psql SELECT 1</code>, L3 nested)</sub></td>
    <td align="center" width="25%"><b>25 / 25</b><br/><sub>tests passing in CI<br/>(16 TS · 9 Go + <code>go vet</code>)</sub></td>
  </tr>
</table>

> Built for the [Virtax Holiday Hackathon](https://virtax.dev/hackathon/) (21 Dec 2026 – 2 Jan 2027).

---

## ✨ Why `vxpg` Stands Out

Instead of treating Virtax like a plain VM wrapper, `vxpg` wires PostgreSQL directly into Virtax's lowest-level primitives:

| Virtax Primitive | How `vxpg` Uses It |
|---|---|
| **Guest Service (`vxpg-guest`)** | Runs inside every Postgres microVM (`[[cluster.guest_services]]`). Executes `CHECKPOINT` on `before-capture`; self-discovers post-fork `mch_...` ID via `WhoIs` (with retry and error surfacing), terminates stale parent backends (`pg_terminate_backend`), and stamps `_vxpg_lineage` on `after-start-from-point`; logs readiness on `after-wake`. |
| **Custom Guest gRPC RPCs** | Exposes `/vxpg.Guest/Status`, `/vxpg.Guest/Query`, and `/vxpg.Guest/Metrics` over Virtax's Unix socket via `client.machine.service` — zero extra open ports inside the VM. |
| **Host Service (`vxpg-host`)** | Runs on every worker at `169.254.169.254` (`[[cluster.host_services]]`). Authenticates lifecycle events with unspoofable `virtax.cluster.Hosted/WhoIs`, exposes Prometheus `/metrics`, and probes guest services directly via `virtax.cluster.Hosted/Call` (`GET /probe?machine=<id>`). |
| **Pinned Warm Points** | `vxpg init` initializes PostgreSQL 17 once, captures a Point, and pins it (`client.point.pin`) so new branches boot **6.5× faster** than cold OCI boot. |
| **Hibernate / Wake + Tunnel** | Pure-TS PostgreSQL v3 wire proxy routes `psql .../branch` over `client.machine.tunnel(id, 5432)`, handles `GSSENCRequest` & `SSLRequest`, coalesces concurrent wakes (single-flight), and auto-hibernates idle branches. |
| **Live Lineage Dashboard** | Self-contained web UI (`http://127.0.0.1:7543`) with SSE live events, SVG lineage DAG, one-click fork/hibernate/wake/rollback, SQL runner, and verified `WhoIs` timeline. |

### The CoW Memory-Fork Identity Fix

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

## ⚡ Benchmarks

Measured with `vxpg bench --runs 3` on **Virtax `0.1.17`** (build `9765f1adf02b3a3f`, rules `9`), `docker.io/library/postgres:17-alpine` (1 vCPU, 512 MiB RAM).  
Raw output committed at [`docs/bench-results-virtax-0.1.17-l3.json`](docs/bench-results-virtax-0.1.17-l3.json).

> **Environment & methodology note:** Recorded on a single-node cluster running inside **3rd-level nested KVM (L3)** — bare-metal hosts will be substantially faster. `client.image.oci(...)` is prefetched before timing, so cold boot measures a **cached OCI image boot** (`initdb` + WAL startup, excluding registry pull). In the committed artifact above, cold boot had `n=2` while all other operations had `n=3`; `vxpg bench --runs 3` now runs all 3 iterations for cold boot as well.

| Operation | Median | Min | Max | Notes |
|---|---:|---:|---:|---|
| Cold OCI Postgres boot → ready (`n=2`) | **12,305 ms** | 12,289 ms | 12,321 ms | cached OCI image + `initdb` + WAL startup |
| Warm pinned template → ready | **1,889 ms** | 1,834 ms | 2,035 ms | **6.5× faster** — CoW disk copy + memory resume |
| Live Point capture (`CHECKPOINT` hook) | **620 ms** | 477 ms | 683 ms | includes `HOOK_BEFORE_CAPTURE` |
| Instant live branch fork → ready | **1,877 ms** | 1,651 ms | 1,986 ms | CoW fork + `HOOK_AFTER_START_FROM_POINT` |
| Hibernate (`CHECKPOINT` hook) | **1,051 ms** | 934 ms | 1,238 ms | includes `HOOK_BEFORE_CAPTURE` |
| Wake (API → running) | **1,521 ms** | 1,504 ms | 1,595 ms | includes `HOOK_AFTER_WAKE` |
| Wake-on-Connect (`psql SELECT 1`) | **1,795 ms** | 1,600 ms | 1,934 ms | hibernated → TCP proxy → query result |

<details>
<summary><b>Verified live <code>vxpg-host</code> <code>WhoIs</code> & <code>Hosted/Call</code> output</b></summary>

From `vxpg demo` on Virtax `0.1.17`:

```text
━━━ 3/7 · Instant Copy-on-Write Fork ━━━
Captured Point pnt_75bb5574b3acbc3bbf12 in 691 ms (CHECKPOINT hook) -> Forked "demo-fork-4oe1" (mch_75625507e04e356ca78e) in 1661 ms
Post-fork guest identity verified via WhoIs: guest.machineId=mch_75625507e04e356ca78e (distinct from parent mch_10ba756cf789de1c2b52)
Latest _vxpg_lineage rows inside fork:
  #3 machine=mch_75625507e04e356ca78e event=forked-from-point lsn=0/1564EA8
  #2 machine=mch_10ba756cf789de1c2b52 event=forked-from-point lsn=0/153A968
  #1 machine=mch_4f8502e327c8dd5116a4 event=template-initialized lsn=0/153A5E0

━━━ 7/7 · Host Service Verification (WhoIs Events + Hosted/Call Guest Probe) ━━━
Hosted/Call /probe(mch_10ba756cf789de1c2b52) -> pgReady=true, machineId=mch_10ba756cf789de1c2b52, lsn=0/15671A0
  [WhoIs] vxpg-demo-main-4oe1 (mch_10ba756cf789de1c2b52) · before-capture · 341.3 ms · LSN 0/1564EA8
  [WhoIs] vxpg-demo-fork-4oe1 (mch_75625507e04e356ca78e) · after-start-from-point · 481.1 ms · LSN 0/1564EA8
  [WhoIs] vxpg-demo-fork-4oe1-rb-mxyb54jr (mch_b82339e006c7ebb42d89) · after-start-from-point · 462.6 ms · LSN 0/1564EA8
  [WhoIs] vxpg-demo-main-4oe1 (mch_10ba756cf789de1c2b52) · before-capture · 148.3 ms · LSN 0/1566EF0
  [WhoIs] vxpg-demo-main-4oe1 (mch_10ba756cf789de1c2b52) · after-wake · 605.6 ms · LSN 0/1566EF0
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

- `ghcr.io/gifarz/vxpg/host:9a72281f26eafcf2aa057fb7ffc59f311749c690`
- `ghcr.io/gifarz/vxpg/guest:9a72281f26eafcf2aa057fb7ffc59f311749c690`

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
| `vxpg hibernate <name>` / `vxpg wake <name>` | Manual suspend / resume |
| `vxpg host-events [name]` | View `WhoIs`-verified hook events from `vxpg-host` |
| `vxpg host-probe <name>` | Exercise `virtax.cluster.Hosted/Call` (`vxpg-host` → `vxpg-guest`) |
| `vxpg proxy [--port 5432] [--ui-port 7543]` | PG v3 Wake-on-Connect proxy + Live Web Lineage UI |
| `vxpg bench [--runs 3] [--out bench-results.json]` | Run reproducible benchmarks |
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
- Full live end-to-end verification and committed benchmarks on Virtax `0.1.17`

Third-party dependencies (`virtax`, `vitest`, `typescript`, `tsx`, `google.golang.org/grpc`, `github.com/jackc/pgx/v5`, `postgres:17-alpine`) are used under their respective open-source licenses.

## License

[MIT](LICENSE)
