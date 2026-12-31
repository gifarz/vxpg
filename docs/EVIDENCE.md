# `vxpg` Evidence Ledger (`Headline n = 10` + `Exp A–R`)

Every measurement below comes verbatim from runtime-recorded JSON receipts generated on unmodified stock `virtax 0.1.29` (`rules 16`, zero VMM or kernel patches) in public GitHub Actions KVM CI and checked offline by `npm run verify:evidence` (`17` JSON receipts, `13` byte-for-byte `docs/` ↔ `site/` mirrors).

## Primary Unified 4/4 Green Public CI Run ([`53026303868`](https://github.com/gifarz/vxpg/actions/runs/53026303868) @ `ce7dd9d`)

- **Environment:** GitHub Actions `ubuntu-26.04` L1 KVM (`Linux 7.0.0-1024-azure`, 4 vCPU, 15 GiB RAM)
- **Stock `virtax` build:** `0.1.29` (`d1c2a2fb533ba4f0`, `rules 16`)
- **PostgreSQL:** `17.12` (`ghcr.io/gifarz/vxpg/pg17:ce7dd9d6f822a9754f2a6966f645e422a496579d`)
- **Companion Unit & Upstream PG17 Regression Run:** [`53025833052`](https://github.com/gifarz/vxpg/actions/runs/53025833052) (`71` TS + `28` Go/eBPF = `99` unit tests, `5/5` container negative controls, `15/15` official PG17 `pg_regress` tests + 8-client `pgbench` [`5,464 TPS`] with `35` concurrent `vxpg_scrub_shared_buffers()` calls and `0` `pg_amcheck` corruptions)

### 1. Pre-Registered `n = 10` Headline Proof ([`docs/proof-headline-0.1.29-ci.json`](proof-headline-0.1.29-ci.json))

**Exact command:**
```bash
node dist/cli.js prove-headline --trials 10 --rows 80000 --memory 384 --shared-buffers 128MB \
  --pg-cow-image ghcr.io/gifarz/vxpg/pg17:ce7dd9d6f822a9754f2a6966f645e422a496579d \
  --worker-mem-cmd "cat /proc/meminfo" --out /tmp/ci-headline-n10.json
```

#### Distribution Summary (`n = 10`, `data_checksums = on`, `80,000` rows, `128 MB` `shared_buffers`)

| Metric | Unfrozen Baseline (med `[p5–p95]`, min..max) | `VACUUM (FREEZE, ANALYZE)` (med `[p5–p95]`, min..max) | `vxpg_cow.so` (med `[p5–p95]`, min..max) |
|---|---:|---:|---:|
| Pre-capture scrub (`ms`) | `0` | `844.29` `[596.05–955.41]`, `546.20..958.55` | **`193.77`** `[180.56–293.57]`, `179.57..319.72` (**`4.36×` faster**) |
| Total `PrepareCapture` + `CHECKPOINT` (`ms`) | `0` | `923` `[682.1–1,069.4]`, `644..1,073` | **`311.5`** `[293.3–411.1]`, `292..424` |
| Fork 1st read-only `SELECT` (`ms`) | `3,907.84` `[3,783.61–4,065.26]`, `3,765.81..4,068.08` | `399.37` `[383.96–420.12]`, `381.87..422.82` | **`451.34`** `[438.72–458.14]`, `438.15..458.21` (**`8.66×` vs unfrozen**) |
| `pageinspect` `HEAP_XMIN_COMMITTED` before fork | `0 / 80,000` (all 10) | `80,000 / 80,000` (all 10) | **`80,000 / 80,000`** (all 10) |
| `EXPLAIN` `Shared Dirtied Blocks` | `5,715` (all 10) | `0` (all 10) | **`0`** (all 10) |
| `pg_buffercache` `isdirty` after read | `5,715` (all 10) | `0` (all 10) | **`0`** (all 10) |
| Host `/dev/virtax-control` `HOLDS` `m_rows` dirty GPAs | `11,430` (`44.65 MiB`, all 10) | `0` (`0.00 MiB`, all 10) | **`0`** (`0.00 MiB`, all 10) |
| Host `HOLDS` `BufferBlocks` dirty GPAs | `11,442` (all 10) | `7` (all 10) | **`6`** (`-99.9%`, all 10) |
| Host VMM `smaps_rollup` `Private_Dirty` delta (`MiB`) | `+55.82` `[53.77–56.46]`, `53.48..56.52` | `+2.37` `[2.23–2.47]`, `2.20..2.47` | **`+5.94`** `[4.92–6.76]`, `4.87..6.76` (**`-89.4%`**) |
| `shared_blks_read` during scrub / `pg_amcheck` errors | — | — | **`0` / `0` across all 10/10 trials** |

#### All 10 Raw Paired Trials (Zero Outliers Removed)

| Trial | Unfrozen `SELECT` (`ms`) | Unfrozen `HOLDS` `m_rows` (`pg`) | Unfrozen `Private_Dirty` (`MiB`) | `VACUUM` Scrub / `SELECT` (`ms`) | `VACUUM` `Private_Dirty` (`MiB`) | `vxpg_cow` Scrub / `SELECT` (`ms`) | `vxpg_cow` `HOLDS` `m_rows` / `BufferBlocks` (`pg`) | `vxpg_cow` `Private_Dirty` (`MiB`) | `pg_amcheck` |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 1 | `3,805.37` | `11,430` | `56.38` | `841.70` / `381.87` | `2.47` | `185.67` / `439.42` | `0` / `6` | `4.87` | `0` |
| 2 | `4,068.08` | `11,430` | `55.86` | `839.01` / `386.51` | `2.44` | `185.69` / `438.15` | `0` / `6` | `6.48` | `0` |
| 3 | `3,883.19` | `11,430` | `56.30` | `958.55` / `392.95` | `2.46` | `319.72` / `439.73` | `0` / `6` | `5.09` | `0` |
| 4 | `3,950.28` | `11,430` | `55.66` | `846.87` / `416.82` | `2.27` | `183.07` / `448.89` | `0` / `6` | `6.76` | `0` |
| 5 | `3,910.68` | `11,430` | `56.52` | `913.86` / `398.33` | `2.43` | `181.78` / `458.05` | `0` / `6` | `6.76` | `0` |
| 6 | `4,061.81` | `11,430` | `55.52` | `546.20` / `400.41` | `2.31` | `218.59` / `456.58` | `0` / `6` | `5.91` | `0` |
| 7 | `3,905.00` | `11,430` | `54.12` | `656.97` / `422.82` | `2.29` | `201.85` / `456.12` | `0` / `6` | `5.97` | `0` |
| 8 | `3,765.81` | `11,430` | `55.77` | `951.57` / `392.15` | `2.44` | `203.83` / `458.21` | `0` / `6` | `6.37` | `0` |
| 9 | `3,857.02` | `11,430` | `56.29` | `913.92` / `404.50` | `2.29` | `261.60` / `453.78` | `0` / `6` | `4.99` | `0` |
| 10 | `4,053.76` | `11,430` | `53.48` | `841.14` / `405.55` | `2.20` | `179.57` / `446.76` | `0` / `6` | `5.86` | `0` |

### 2. All 5 Live Negative Controls (`5/5` Caught in Job [`164191550342`](https://github.com/gifarz/vxpg/actions/runs/53026303868/job/164191550342))

| Control | Fault GUC | Independent Oracle | Observed Result | Caught |
|---|---|---|---|---|
| `skip_hint_scrub` | `vxpg_cow.fault_skip_hint_scrub=on` | `pageinspect` + `pg_buffercache` + `EXPLAIN` + `HOLDS` | `pageinspect=0/80,000`, `dirtied=5,715`, `bcDirty=5,715`, `HOLDS m_rows=11,430 pg (44.65 MiB)` | **true** |
| `skip_vm_update` | `vxpg_cow.fault_skip_vm_update=on` | `pg_class.relallvisible` + `EXPLAIN (ANALYZE, BUFFERS)` | Broken: `relallvisible=0, isIos=false`; Healthy: `relallvisible=556, isIos=true, Heap Fetches=0` | **true** |
| `skip_posting_lists` | `vxpg_cow.fault_skip_posting_lists=on` | `pageinspect` `bt_page_items()` | Broken: `0` dead multi-TID posting tuples; Healthy: `5` dead multi-TID posting tuples | **true** |
| `skip_lsn_recheck` | `vxpg_cow.fault_skip_lsn_recheck=on` + `test_inject_lsn_race=on` | `PageGetLSN` lock-upgrade mismatch guard | Healthy: `vmSkippedLsnChanged=77, vmPagesSet=0`; Broken: `vmSkippedLsnChanged=0, vmPagesSet=77` | **true** |
| `skip_atfork_reseed` | `vxpg_cow.fault_skip_atfork_reseed=on` | Seeded `random()` collision + live fork `localCryptoEpoch` | Broken collided (`0.742944875302392 == 0.742944875302392`), fork `localCryptoEpoch=0 < forkEpoch=8`; Healthy diverged (`0.83859... != 0.36239...`) | **true** |

### 2b. Large-Scale Verification: `2 GiB shared_buffers` / `1,000,000` Rows ([`docs/proof-headline-scale2g-0.1.29-ci.json`](proof-headline-scale2g-0.1.29-ci.json), Stock `virtax 0.1.29` `rules 16`, Job [`164178993799`](https://github.com/gifarz/vxpg/actions/runs/53022535351/job/164178993799) @ `a761104`)

Config: `n = 3` paired trials, `1,000,000` rows (`558.04 MiB` heap table), `2 GiB shared_buffers`, `2,816 MiB` guest RAM (kept below the x86-64 `3 GiB` PCI MMIO hole so guest PFNs map 1:1 to `virtax_memory` offsets), `2 vCPU`, `4 GiB` `pgdata` block disk, `data_checksums = on`.

| Mode (`n = 3`, `1M` rows, `2 GiB` `shared_buffers`) | Pre-Capture Scrub (med `[min..max]`) | Fork 1st `SELECT` (med `[min..max]`) | `pageinspect` Hinted | `EXPLAIN` & `pg_buffercache` Dirtied | Host `HOLDS` `m_rows` / `BufferBlocks` | VMM `Private_Dirty` Delta | `pg_amcheck` |
|---|---:|---:|---:|---:|---:|---:|---:|
| Unfrozen baseline | `0 ms` | `30,125.8 ms` `[29,042..30,736]` | `0 / 1,000,000` (3/3) | `71,429 / 71,429` (3/3) | `142,858 pg` (`558.04 MiB`) / `142,870 pg` | `+652.23 MiB` `[650.43..653.69]` | — |
| `VACUUM (FREEZE, ANALYZE)` | `9,725.7 ms` `[9,467..9,762]` | `2,994.7 ms` `[2,954..3,097]` | `1,000,000 / 1,000,000` (3/3) | `0 / 0` (3/3) | `0 pg` (`0.00 MiB`) / `7 pg` | `+29.88 MiB` `[29.68..29.88]` | — |
| **`vxpg_cow.so`** | **`9,393.7 ms` `[7,122..9,679]` (`1.04×`, `0` reads)** | **`3,354.2 ms` `[3,328..3,371]` (`8.98×` vs unfrozen)** | **`1,000,000 / 1,000,000` (3/3)** | **`0 / 0` (3/3)** | **`0 pg` (`0.00 MiB`) / `6 pg` (`-100.0%`)** | **`+48.17 MiB` `[47.90..48.77]` (`-92.6%`)** | **`0` errors (3/3)** |

> **Honest scale note:** When `100%` of a `558 MiB` table fits inside `2 GiB shared_buffers` with `data_checksums = on`, both `vxpg_cow.so` (`9.39 s`) and `VACUUM (FREEZE, ANALYZE)` (`9.73 s`) emit ~`558 MiB` of full-page checksum WAL images and approach scrub parity (trading places within ±20% across noisy CI runs), whereas `vxpg_cow.so` still eliminates all `142,858` table CoW copy-ups (`558.04 MiB → 0.00 MiB`), saves `604.1 MiB` of VMM `Private_Dirty` per fork (`-92.6%`), speeds the first read `8.98×`, and issues `0` disk reads.

---

### 3. Secondary Platform Proofs (`Exp A–R`) — Same 4/4 Green Run [`53026303868`](https://github.com/gifarz/vxpg/actions/runs/53026303868)

| Experiment | Artifact | Key Measured Results (Run `53026303868`, Stock `virtax 0.1.29`, `rules 16`) |
|---|---|---|
| **Bench (`n=3`)** | [`bench-results-virtax-0.1.29-ci-l1.json`](bench-results-virtax-0.1.29-ci-l1.json) | Cold `2,937 ms`, Warm `534 ms` (`5.50×`), Capture `205 ms`, Idle Fork `504 ms`, Hibernate `374 ms`, Wake `377 ms`, Wake-on-Connect `559 ms` |
| **Exp A (Under-load fork)** | [`proof-virtax-0.1.29-ci-l1.json`](proof-virtax-0.1.29-ci-l1.json) | `38/38` invariants, `71` txns / `0` failed, `5.84×` median (`5.84×` ratio) vs `pg_dump`/`pg_restore`; `terminatedBackends>=1`, `droppedReplicationSlots=1`, `disabledSubscriptions=1`, uncommitted parent txn isolated |
| **Exp B (Warm `shared_buffers`)** | [`proof-virtax-0.1.29-ci-l1.json`](proof-virtax-0.1.29-ci-l1.json) | Warm 1st query `134.10 ms` vs cold `507.08 ms` (`3.79×`, `0` vs `4,666` shared reads); repeat queries `13.08 ms` warm vs `11.20 ms` cold (first-query-only gain) |
| **Exp C (4-branch density)** | [`proof-virtax-0.1.29-ci-l1.json`](proof-virtax-0.1.29-ci-l1.json) | `82.0%` idle / `87.7%` post-identical-scan RAM savings |
| **Exp D (`PrepareCapture` A/B)** | [`proof-virtax-0.1.29-ci-l1.json`](proof-virtax-0.1.29-ci-l1.json) | In-hook latency cut `1,524 ms → 16 ms` (`95.25×`, `-99%`) |
| **Exp E & K (TLS + Extended Query)** | [`proof-virtax-0.1.29-ci-l1.json`](proof-virtax-0.1.29-ci-l1.json) | `4/4` TLS `Parse`/`Bind` + `SET` sessions survive Hibernate → Wake → Promote (`801 ms`), `0` drops, `CancelRequest` `50 ms` |
| **Exp F (Live OS `SIGKILL`)** | [`proof-virtax-0.1.29-ci-l1.json`](proof-virtax-0.1.29-ci-l1.json) | `3/3` live `SIGKILL` scenarios reconciled via SQLite WAL (`25 / 146 / 155 ms`), `0` leaked machines/disks/points/secrets |
| **Exp G (TLS Shadow Gate)** | [`proof-virtax-0.1.29-ci-l1.json`](proof-virtax-0.1.29-ci-l1.json) | Safe candidate `64` queries PASS; broken candidate (`10× 42703` + DataRow SHA-256 diff) blocked before promote, primary untouched |
| **Exp H (`O(log N)` Point Bisect)** | [`proof-virtax-0.1.29-ci-l1.json`](proof-virtax-0.1.29-ci-l1.json) | Culprit `#11/16` isolated in `4` CoW forks, `0` leaked VMs |
| **Exp I (Hint-bit A/B)** | [`proof-virtax-0.1.29-ci-l1.json`](proof-virtax-0.1.29-ci-l1.json) | `-95.1%` VMM `Private_Dirty`, `8.00×` faster scan (`3,454 ms → 432 ms`) |
| **Exp J (Isolation & Auth)** | [`proof-virtax-0.1.29-ci-l1.json`](proof-virtax-0.1.29-ci-l1.json) | `13/13` checks PASS: per-branch `egress=false` networks, cross-branch TCP & internet blocked, Secret Store password rotation, Bearer auth, `/api/sql` `403` |
| **Exp M v5 (`vxpg_cow` + eBPF + Compact)** | [`proof-virtax-0.1.29-ci-l1.json`](proof-virtax-0.1.29-ci-l1.json) | `m_rows` `HOLDS` `11,430 → 0`; `n=5` scrub `100.0` vs `357.3 ms` (`3.57×`); `32MB/appdb`: `3,045/5,358` blks, `8` evicted skipped (`0` reads), `VM=2,660`, `relallvisible=1,072` (`IOS=0`), `postingListsHinted=17`, `opensslReseeds=7`, `10/10` SCRAM (`0` coll.); Netlink `779` ev / `70` att, `169.254` `403` `5/5`, `TCX_DROP +7`, `0` PG RSTs across `73` TAPs / `604` pkts; `pg_basebackup` `58→1→65` in `3,872 ms` (`29→4` layers, `work_mem=17MB`, `/*+ vxpg_fork */` `1,052 ms`) |
| **Exp N (50-Branch `put_away`)** | [`proof-density50-virtax-0.1.29-ci-l1.json`](proof-density50-virtax-0.1.29-ci-l1.json) | `50/50` live `512 MiB` branches (`25.6 GiB` virtual on `15 GiB` RAM, `keep=2200MiB`, `put_away=25GiB`, `overcommit=2.0`): `HELD RAM = 2,162.81 MiB` (`43.26 MiB/br`, `11.84×` dedup, `91.6%` saved) + `1,588.08 MiB` `put_away` |
| **Exp L (2-Worker `move` + `kill -9`)** | [`proof-exp-l-2worker-ci-0.1.29.json`](proof-exp-l-2worker-ci-0.1.29.json) | `5× move` `807 ms` med (`392–1,400 ms`, `21` move txns); `3×` mid-write real OS `kill -9 virtax-vmm` (`pid=5701/5993/5794`, 4 active TLS writers): `2–13 ms` detect, `3,827 ms` med (`3,552–4,179 ms`, `0–2 ms` proxy overhead), `142/142` post-Point commits (`0` lost, `0` drops), `100%` auto-rearm, `8/8` eBPF persisted, `amcheck=0`, `2× ABI v2` |
| **Exp O (Hibernated Burst eBPF Gate)** | [`proof-ebpf-hibernate-gate-0.1.29-ci.json`](proof-ebpf-hibernate-gate-0.1.29-ci.json) | Real hibernated PG17 VM (`249 ms` hibernate, zero proxy in TCP path): `5/5` RFC 7323 keepalive ACKs, `4,133 B` burst captured (`17.62 ms` detect), `2` frames replayed via `AF_PACKET`, `797.53 ms` wake query on exact port `45308 → 45308` |
| **Exp P (Live `xmin`-CAS Merge)** | [`proof-live-merge-0.1.29-ci.json`](proof-live-merge-0.1.29-ci.json) | `0→0` main slots, `WRITE_WRITE` + `INSERT` aborted (`0` target writes), throwaway CoW rehearsal `971 ms` (`amcheck=0` / 2 idx), atomic `xmin`-CAS apply `156 ms` (`26` guarded ops, `50/50` main writes kept), `40001` race aborted, `0` leaks |
| **Exp Q (In-Flight `COPY` Rescue)** | [`proof-copy-rescue-0.1.29-ci.json`](proof-copy-rescue-0.1.29-ci.json) | `40,000/40,000` rows (`11,614` pre + `28,386` spliced on same open TLS socket), row-`N` SHA-256 + full MD5 verified, `ALTER TABLE` committed in `1,249 ms` (`fork=1,098 ms`), `0` leaked forks |
| **Exp R (Fork-Fenced S3 WAL DR)** | [`proof-archive-dr-0.1.29-ci.json`](proof-archive-dr-0.1.29-ci.json) | `3,044 KiB` basebackup (SHA-256 verified) + `5` WAL segments (`7` vault PUTs), L1 guest hook fence + L2 kernel eBPF `+20` `TCX_DROP`s (`0` poison), fresh-cluster DR PITR in `3,605 ms`, `150/150` pre+post-backup rows (sum `200,500`), `amcheck=0` |

---

## Appendix: Historical & Alternate-Config Receipts (Separately Archived, Not Mixed Into Headline)

All older/alternate-config receipts remain verified offline by `npm run verify:evidence` for auditability and are kept distinct from Run `53026303868`:

- `docs/proof-headline-0.1.27-ci.json` (Run `52847739691` @ `a1c5052`, `v1.7.0` video provenance): `n=10` on `0.1.27` (`11,430 → 0` GPAs, `211.5 ms` vs `756.0 ms` `3.57×`, `480.7` vs `4,280.4 ms` `8.90×`, `5/5` NCs).
- `docs/proof-density50-virtax-0.1.27-keep1850-ci.json` (Run `52723810954` @ `b0203ca`, `keep=1850MiB`): `50/50` branches → `1,820.96 MiB` RAM (`14.06×` dedup) + `1,791.75 MiB` `put_away`.
- `docs/proof-exp-l-2worker-ci-0.1.27-fast.json` (Run `52723810954` @ `b0203ca`): `5× move` `667 ms`, `3× kill -9` `680 ms` med (`621–706 ms`), `191/191` commits.
- `docs/proof-density50-virtax-0.1.24-ci-l1.json` (Run `52197367008`): `50/50` branches on `0.1.24` (`13.07×` dedup, `put_away=0 MiB`).
- `docs/proof-exp-l-2worker-0.1.24.json` (`0.1.24` high-`n` torture): `100× live move` (`386 ms` med) + `20×` `wal-disk` RPO=0 failover (`19.5 s` med), `8` TLS writers, `854` txns (`0` lost).
- `docs/proof-virtax-0.1.21.json` & `docs/bench-results-virtax-0.1.21-l3.json` (`0.1.21` 2-worker 450k-row / 12-branch suite, `data_checksums=off` `vxpg_cow.so` scrub `13.46 ms` vs `1,643.5 ms` `VACUUM FREEZE`).
