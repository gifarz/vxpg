# `vxpg`

**CoW-native managed PostgreSQL 17 on unmodified stock `virtax 0.1.30` (`rules 16`) — fork a running database VM and copy 0 table pages on first read.**

**Demo Video (1080p, `2:41`, Stock `virtax 0.1.30`):** [`vxpg-demo.mp4`](https://vxpg.pages.dev/vxpg-demo.mp4) ([GitHub Release `v1.8.0`](https://github.com/gifarz/vxpg/releases/tag/v1.8.0)) · **5/5 Green `0.1.30` CI:** [`53253909112`](https://github.com/gifarz/vxpg/actions/runs/53253909112) · **Unit + PG17 `pg_regress` CI:** [`53253554897`](https://github.com/gifarz/vxpg/actions/runs/53253554897) · **Full Ledger:** [`docs/EVIDENCE.md`](docs/EVIDENCE.md) · **Live Docs:** [`vxpg.pages.dev`](https://vxpg.pages.dev) · **CLI:** [`docs/CLI.md`](docs/CLI.md)

---

## 1. The Four Physical Walls of Forking Running PostgreSQL 17 VMs

Naive `vx point create` snapshots a running PostgreSQL microVM cleanly at the hypervisor layer, then fails in four concrete ways inside PostgreSQL and Linux networking. `vxpg` solves all four on **unmodified stock `virtax 0.1.30` (zero VMM or kernel patches)**:

1. **Wall 1 — MVCC Hint-Bit & Opportunistic-Pruning CoW Amplification (`extensions/vxpg_cow/vxpg_cow.c`, `2,204` LOC C, `-Wall -Wextra -Werror`):**
   `virtax` shares guest RAM across forks as write-protected 4 KiB pages in `/dev/virtax-memory`. On an unfrozen PostgreSQL 17 fork, the first read-only `SELECT` writes `HEAP_XMIN_COMMITTED` hint bits across resident heap pages (`11,430` GPAs / `44.65 MiB` at `128 MB`; `142,858` GPAs / `558.04 MiB` at `2 GiB`) and triggers `heap_page_prune_opt()` on recently updated pages, stalling the query `10.6×–11.2×`. `vxpg_cow.so` runs **by default on `vxpg branch` and `vxpg capture`** (`--no-freeze` opts out), walking resident `BufferDescriptors` with a lockless pre-filter (`0` heap disk reads), skipping already-`PageIsAllVisible` pages in `O(1)`, settling hint bits, Visibility Map bits, `pg_class.relallvisible`/`reltuples`, B-tree posting-list `LP_DEAD` flags, and pre-capture `heap_page_prune_opt()`. That drives table copy-ups to **`0` GPAs** — reaching the **exact `0.78125%` (`sizeof(BufferDescPadded) / BLCKSZ = 64 / 8192`) theoretical lower bound** for unpatched PostgreSQL (`PinBuffer()`'s atomic `LOCK CMPXCHG` on `BufferDesc.state`: `257/257` GPAs = `1.00 MiB` at `128 MB`; `4,097/4,097` GPAs = `16.004 MiB` at `2 GiB`).
2. **Wall 2 — Clone CSPRNG Collision & S3 WAL Split-Brain (`vxpg_cow.c` + `services/guest/` + `services/ebpf/`):**
   Forked Linux guests inherit identical `last_pid`, `pg_global_prng_state`, OpenSSL DRBG state, and active S3 `archive_command` credentials. `vxpg-guest` bumps a `MAP_SHARED` counter at `/dev/shm/vxpg_fork_epoch` inside `HOOK_AFTER_START_FROM_POINT` so `pthread_atfork()` and `ClientAuthentication_hook` reseed PG + OpenSSL before TLS/SCRAM nonces (`10/10` cross-fork SCRAM nonces, `0` collisions), while L1 guest fencing + L2 CO-RE TCX eBPF `TCX_DROP` block cloned VMs from poisoning production S3 WAL vaults (`0` poison objects).
3. **Wall 3 — Scale-to-Zero TCP Connection Drops (`services/ebpf/vxpg_tap.bpf.c`, `1,190` LOC eBPF C):**
   Hibernating an idle Postgres VM kills open client TCP sockets. `vxpg_tcx_ingress` echoes RFC 7323 TCP Timestamp keepalive ACKs in-kernel via `bpf_redirect()` while the VM sleeps (`5/5` keepalives), captures multi-frame waking SQL bursts (`4,133 B`, `2` frames) into `BPF_MAP_TYPE_RINGBUF`, wakes the VM, and replays the exact frames via `AF_PACKET` (`0x0800`/`0x86DD`) on the same client port (`33120 → 33120`, zero proxy in the TCP data path).
4. **Wall 4 — Multi-Worker Failures, Long `COPY`s & Branch Merges (`src/proxy.ts`, `src/merge.ts`, `src/virtax.ts`):**
   Autonomous 2-worker NVMe-oF hot-standby failover survives real `kill -9 virtax-vmm` with `RPO = 0` (`155/155` post-Point commits, `0` lost, `0` dropped TLS `Parse`/`Bind` sessions, `100%` auto-rearm); in-flight `COPY ... TO STDOUT` rescue unblocks `ALTER TABLE` (`40,000/40,000` rows spliced via row-`N` SHA-256 on the same TLS socket); and `vxpg merge` applies child-local `test_decoding` deltas (`0` slots on `main`) via throwaway CoW rehearsal (`pg_amcheck`) + atomic `REPEATABLE READ` `xmin`-CAS.

---

## 2. Verified Live Stock `virtax 0.1.30` Benchmarks (4 Regimes — Run [`53253909112`](https://github.com/gifarz/vxpg/actions/runs/53253909112) @ `86f9221`)

Every number below is measured live on GitHub Actions `ubuntu-26.04` L1 KVM (`Linux 7.0.0-1024-azure`, 4 vCPU, 15 GiB RAM, `PostgreSQL 17.12`, `data_checksums = on`, stock `virtax 0.1.30` `rules 16`, **5/5 jobs GREEN**, zero outliers removed, raw receipts in `docs/`):

| Regime (`data_checksums = on`, Run `53253909112`) | Unfrozen 1st `SELECT` / `HOLDS` `m_rows` | `VACUUM (FREEZE, ANALYZE)` Scrub / Heap Reads | **`vxpg_cow.so` Scrub (med `[p5–p95]`) / Heap Reads** | **`vxpg_cow.so` 1st `SELECT` / `HOLDS` `m_rows`** | VMM `Private_Dirty` (Unf → `vxpg_cow` vs `VACUUM`) | `pg_amcheck` |
|---|---:|---:|---:|---:|---:|---:|
| **Cold Resident `128 MB`** (`80k` rows, `n = 10`, [JSON](docs/proof-headline-0.1.30-ci.json)) | `4,112.2 ms` / `11,430 pg` (`44.65 MiB`) | `308.4 ms` / — | **`65.5 ms`** `[60–150]` (**`4.71×`**, `0` reads) | **`387.2 ms`** (**`10.62×`**) / **`0 pg`** (10/10) | `+55.88 → +2.42 MiB` (`-95.7%`, beats `VACUUM` `+2.49`) | **`0` (10/10)** |
| **Cold Resident `2 GiB`** (`1M` rows / `558 MiB`, `n = 3`, [JSON](docs/proof-headline-scale2g-0.1.30-ci.json)) | `30,757.6 ms` / `142,858 pg` (`558.04 MiB`) | `563.3 ms` / — | **`467.2 ms`** `[433–473]` (**`1.21×`**, `0` reads) | **`2,745.6 ms`** (**`11.20×`**) / **`0 pg`** (3/3) | `+651.47 → +30.58 MiB` (`-95.3%`, beats `VACUUM` `+30.62`) | **`0` (3/3)** |
| **Partial-Resident `1.2 GiB / 256 MB`** (`2.1M` rows, `260k` hot, `n = 3`, [JSON](docs/proof-partial-resident-0.1.30-ci.json)) | `5,527.8 ms` / `37,143 pg` (`145.09 MiB`) | `12,348.3 ms` / `157,697` reads | **`92.0 ms`** `[90–92]` (**`134.23×`**, `0` reads, `100%` hot cache kept) | **`965.9 ms`** (**`5.72×`**) / **`0 pg`** (3/3) | `+190.45 → +34.28 MiB` (`-82.0%`; `VACUUM` `+12.66`) | **`0` (3/3)** |
| **Incremental `1%` Delta** (`1M` base + `5k UPD` + `5k INS`, `n = 5`, [JSON](docs/proof-incremental-0.1.30-ci.json)) | `2,319.3 ms` / `2,145 pg` (`8.38 MiB`) | `23,239.9 ms` / — | **`286.7 ms`** `[277–291]` (**`81.05×`**, `71,171` all-vis skipped, `0` reads) | **`2,046.6 ms`** (ties `VACUUM` `2,044.9`) / **`0 pg`** (5/5) | `+50.00 → +30.88 MiB` (matches `VACUUM` `+30.48`) | **`0` (5/5)** |

![vxpg Stock virtax 0.1.30 4-Regime Zero-Copy-Up Proof Summary](docs/vxpg-proof-summary.svg)

- **6 External Oracles (not `vxpg` code):** PostgreSQL `pageinspect` (`80,000/80,000` & `1,000,000/1,000,000` `HEAP_XMIN_COMMITTED`, multi-TID `bt_page_items()`), `pg_buffercache` (`5,715 → 0` dirty), `pg_amcheck` (`0` errors across all forks), Linux `/proc/<vmm>/smaps_rollup`, guest `/proc/<pid>/pagemap` (`NSpid` container-ns matched) ∩ host `/dev/virtax-control` `HOLDS`, and **official upstream PG17 `pg_regress` (`15/15` core MVCC/heap/vacuum tests) + 8-client `pgbench` (`2,883 TPS`, `37` concurrent scrubs, `amcheck = 0`)** in Run [`53253554897`](https://github.com/gifarz/vxpg/actions/runs/53253554897).
- **5/5 Deliberate Fault-Injection Negative Controls Caught Live** (Job [`164922525190`](https://github.com/gifarz/vxpg/actions/runs/53253909112/job/164922525190)): disabling `skip_hint_scrub` (`pageinspect 80k→0`, `HOLDS 0→11,430` GPAs), `skip_vm_update` (`relallvisible 556→0`, loses `Index Only Scan`), `skip_posting_lists` (`bt_page_items` dead tuples `5→0`), `skip_lsn_recheck` (`77` raced pages stamped vs skipped), or `skip_atfork_reseed` (`random()` collides `0.7429==0.7429`, `localCryptoEpoch=0 < 8`) is caught 5/5 times.
- **Full Platform Suite (`Exp A–R`) in the Same Run [`53253909112`](https://github.com/gifarz/vxpg/actions/runs/53253909112):** `50/50` live `512 MiB` branches (`25.6 GiB` virtual on `15 GiB` RAM → `2,160.4 MiB` RAM = `11.85×` dedup + `1,550.5 MiB` `put_away`), `5× move` (`779 ms` med) + `3×` real `kill -9 virtax-vmm` (`4,263 ms` med, `0–1 ms` proxy overhead, `155/155` commits, `0` drops, `100%` auto-rearm), `40k` `COPY` rescue (`1,446 ms` DDL), S3 DR (`+5 TCX_DROP`, `2,906 ms` PITR), `4,133 B` hibernated eBPF burst (`13.4 ms` detect, port `33120→33120`), `133 ms` `xmin`-CAS merge (`0` main slots), `58→1→65` binary `pg_basebackup` compact (`4,180 ms`), and `252 ms` capture / `410 ms` fork / `291 ms` wake / `496 ms` WoC. Full tables in [`docs/EVIDENCE.md`](docs/EVIDENCE.md).

---

## 3. Privilege Boundary: Tier 1 (Stock `virtax` Core) vs. Tier 2 (Optional Worker Sidecar)

Per `laurci`'s guidance on [`boxd-sh/virtax#3077`](https://github.com/boxd-sh/virtax/issues/3077), `/dev/virtax-control` is an internal ABI-versioned worker interface not promised to external tools. `vxpg` decouples core operation cleanly, and `vxpg doctor` reports both tiers explicitly (`tier1StockVirtax` vs `tier2EbpfSidecar`):

| Tier | Components | Privileges Required | What It Delivers |
|---|---|---|---|
| **Tier 1: Stock `virtax` Core** ([`cluster/services.snippet.toml`](cluster/services.snippet.toml)) | `vxpg_cow.so` + `vxpg-guest` + `vxpg-host` + `vxpg` CLI/Proxy | **Zero host root / zero internal kernel ABIs** (standard `host_service` & `guest_service`; guest `169.254:80` returns `403` on admin paths) | Default CoW-settled PG17 branching, auth-time CSPRNG reseed, SCRAM/TLS `COPY`-rescuing proxy, `xmin`-CAS `vxpg merge`, S3 PITR + L1 fence, 2-worker NVMe-oF failover, `smaps_rollup` telemetry. |
| **Tier 2: Optional Worker Sidecar** (`services/ebpf/`) | `vxpg-tap-probe` (optional; graceful degrade when absent) | `CAP_BPF` + `CAP_NET_ADMIN` (+ optional read on `/dev/virtax-control` ABI v2) | Netlink CO-RE TCX firewall + L2 S3 WAL `TCX_DROP` fence, RFC 7323 hibernated TCP keepalive synthesis + `RINGBUF` wake + `AF_PACKET` replay, and `/dev/virtax-control` `HOLDS` GPA verification. |

---

## 4. Verify It Yourself in 3 Commands

1. **Live end-to-end on any Ubuntu 24.04/26.04 KVM host** (bootstraps stock `virtax 0.1.30`, runs the `n = 10` headline study + 6 external oracles + 5 negative controls, exits `PASS`/`FAIL`):
   ```bash
   ./try --judge
   ```
2. **Offline in 60 seconds** (runs `73` TypeScript unit/integration tests and recomputes every distribution across `19` committed JSON receipts and `15` byte-for-byte `docs/` ↔ `site/` mirrors):
   ```bash
   npm ci && npm run build && npm test && npm run verify:evidence
   ```
3. **Inspect all 5 public GitHub Actions KVM jobs & downloadable artifacts** (Run [`53253909112`](https://github.com/gifarz/vxpg/actions/runs/53253909112) @ `86f9221`, GHCR pinned tag `86f9221125b7b398bf18541420ea3f6771099c2f`):
   - **Headline `n = 10` + 5 NCs + `2 GiB / 1M` Scale:** Job [`164922525190`](https://github.com/gifarz/vxpg/actions/runs/53253909112/job/164922525190) · **Killer Regimes (`134×` Partial-Resident + `81×` Incremental):** Job [`164922525005`](https://github.com/gifarz/vxpg/actions/runs/53253909112/job/164922525005)
   - **Full `Exp A–R` L1 KVM:** Job [`164922474848`](https://github.com/gifarz/vxpg/actions/runs/53253909112/job/164922474848) · **50-Branch `put_away`:** Job [`164922473168`](https://github.com/gifarz/vxpg/actions/runs/53253909112/job/164922473168) · **2-Worker `Exp L`:** Job [`164922474320`](https://github.com/gifarz/vxpg/actions/runs/53253909112/job/164922474320) · **102 Unit Tests + PG17 `pg_regress`:** Run [`53253554897`](https://github.com/gifarz/vxpg/actions/runs/53253554897)

Quick CLI workflow on a running `virtax 0.1.30` cluster (append [`cluster/services.snippet.toml`](cluster/services.snippet.toml), run `./virtax-install up cluster.toml`):
```bash
node dist/cli.js init --logical --force && node dist/cli.js doctor
node dist/cli.js create main && node dist/cli.js branch main dev --track-delta   # vxpg_cow.so runs by default
node dist/cli.js merge dev --into main --verify "SELECT count(*) > 0 FROM accounts;"
node dist/cli.js proxy --auto-failover --auto-rearm --fork-offload
```

---

## 5. Prior Art, Honest Costs & Limits, and Hackathon Provenance

- **Prior art:** Builds on the same stock `virtax` ecosystem as [`warmbranch`](https://github.com/itsolaph/warmbranch) (native guest/host services + `CHECKPOINT` hook), [`pgfork`](https://github.com/Timidan/pgfork) (host daemon + session survival + DDL offload), [`offshoot`](https://github.com/beyond-vibe/offshoot) (CLI + UI), [`branchdb`](https://github.com/sajadxdp0/branchdb) (isolated networks + secrets), and storage-layer CoW systems (Neon/ZFS, where branches still cold-boot `shared_buffers`). `vxpg` uniquely resolves PostgreSQL 17's in-RAM MVCC hint-bit + `heap_page_prune_opt()` CoW copy-up hazards inside `shared_buffers` down to the `0.78125%` `BufferDesc` floor while keeping 100% stock `virtax` boundaries.
- **Honest costs & limits:**
  - `vxpg_cow.so` intentionally scrubs only resident `shared_buffers` (`0` heap disk reads; `vm_shared_blks_read` for `_vm` fork is reported separately, e.g., `2–5` blocks). Cold non-resident disk pages remain untouched and fault normally if read later. In the `1.2 GiB / 256 MB` partial-resident test, `VACUUM FREEZE` scans the hot range faster (`587` vs `966 ms`) and uses less `Private_Dirty` (`12.66` vs `34.28 MiB`) because it freezes the entire `1.2 GiB` table and re-analyzes catalogs — at the cost of `12.35 s` pre-capture and `157,697` disk reads (`134×` slower scrub).
  - Guest kernel `6.18` lacks `CONFIG_MEM_SOFT_DIRTY`; `vxpg_pagemap_breakdown()` probes this dynamically and reports `softDirtySupported: false` with `null` values rather than misleading `0`s (host `/dev/virtax-control` `HOLDS` provides exact GPA attribution).
  - Warm-cache speedup (`Exp B`, `3.17×`) is first-query only (`11.26 ms` warm vs `10.26 ms` cold on repeat queries). `hot-standby` RPO=0 adds one inter-worker RTT per commit; `COPY` rescue falls back cleanly to primary on row-`N` SHA-256 mismatch; `vxpg merge` requires `init --logical` + primary keys; live `Exp O` exercises IPv4 bursts (IPv6 `0x86DD` replay is unit-tested in `services/ebpf/stats_test.go`).
- **Built during the Virtax Holiday Hackathon (21 Dec 2026 – 2 Jan 2027):** 100% of this repository (`2,204` LOC C in `extensions/vxpg_cow/`, `1,190` LOC eBPF C + `6,915` LOC Go in `services/`, `15,326` LOC TypeScript in `src/`, MIT licensed) was written during the hackathon window.
- **Upstream `virtax` contributions** (filed per `boxd-sh/virtax` `CONTRIBUTING.md` "Issues, not pull requests"): authored [`#3077`](https://github.com/boxd-sh/virtax/issues/3077) (**fixed in `virtax 0.1.28`**: `abi.rs`/`abi.zig` `Listed` 4 KiB page units), [`#3078`](https://github.com/boxd-sh/virtax/issues/3078) (**fixed in `virtax 0.1.28`**: `put_away` FIEMAP log, `virtax-install up` wait, operator docs), [`#2706`](https://github.com/boxd-sh/virtax/issues/2706) (docs clarification on `Hosted.Call` framing), and [`#2049`](https://github.com/boxd-sh/virtax/issues/2049) (closed `not_planned`). Separately regression-guarded: [`#2174`](https://github.com/boxd-sh/virtax/issues/2174) (reported by `@shiran-yu`, fixed in `0.1.22`). Full notes in [`docs/UPSTREAM_FINDINGS.md`](docs/UPSTREAM_FINDINGS.md).
