# `vxpg` Evidence Ledger (`Headline n = 10` + `Exp A–R`)

Every measurement below comes verbatim from runtime-recorded JSON receipts generated on unmodified stock `virtax 0.1.27` (`rules 15`, zero VMM or kernel patches) in public GitHub Actions KVM CI and checked offline by `npm run verify:evidence` (`16` JSON receipts, `13` byte-for-byte `docs/` ↔ `site/` mirrors).

## Primary Unified 4/4 Green Public CI Run ([`52847739691`](https://github.com/gifarz/vxpg/actions/runs/52847739691) @ `a1c5052`)

- **Environment:** GitHub Actions `ubuntu-26.04` L1 KVM (`Linux 7.0.0-1024-azure`, 4 vCPU, 15 GiB RAM)
- **Stock `virtax` build:** `0.1.27` (`c4473dc9b62ba4b2`, `rules 15`)
- **PostgreSQL:** `17.12` (`ghcr.io/gifarz/vxpg/pg17:a1c5052079f3de88159e83cdd12a83d1ebcaa52b`)
- **Companion Unit & Upstream PG17 Regression Run:** [`52842001580`](https://github.com/gifarz/vxpg/actions/runs/52842001580) (`71` TS + `28` Go/eBPF = `99` unit tests, `5/5` container negative controls, `15/15` official PG17 `pg_regress` tests + 8-client `pgbench` [`2,806 TPS`] with `33` concurrent `vxpg_scrub_shared_buffers()` calls and `0` `pg_amcheck` corruptions)

### 1. Pre-Registered `n = 10` Headline Proof ([`docs/proof-headline-0.1.27-ci.json`](proof-headline-0.1.27-ci.json))

**Exact command:**
```bash
node dist/cli.js prove-headline --trials 10 --rows 80000 --memory 384 --shared-buffers 128MB \
  --pg-cow-image ghcr.io/gifarz/vxpg/pg17:a1c5052079f3de88159e83cdd12a83d1ebcaa52b \
  --worker-mem-cmd "cat /proc/meminfo" --out /tmp/ci-headline-n10.json
```

#### Distribution Summary (`n = 10`, `data_checksums = on`, `80,000` rows, `128 MB` `shared_buffers`)

| Metric | Unfrozen Baseline (med `[p5–p95]`, min..max) | `VACUUM (FREEZE, ANALYZE)` (med `[p5–p95]`, min..max) | `vxpg_cow.so` (med `[p5–p95]`, min..max) |
|---|---:|---:|---:|
| Pre-capture scrub (`ms`) | `0` | `756.01` `[708.60–773.37]`, `680.22..774.05` | **`211.50`** `[207.42–235.85]`, `207.08..244.36` (**`3.57×` faster**) |
| Total `PrepareCapture` + `CHECKPOINT` (`ms`) | `0` | `855` `[811.9–872.6]`, `784..873` | **`348`** `[340.9–450.5]`, `340..509` |
| Fork 1st read-only `SELECT` (`ms`) | `4,280.40` `[4,033.16–4,380.17]`, `3,952.72..4,395.46` | `429.84` `[415.19–433.17]`, `413.62..433.62` | **`480.71`** `[465.83–491.10]`, `461.78..494.92` (**`8.90×` vs unfrozen**) |
| `pageinspect` `HEAP_XMIN_COMMITTED` before fork | `0 / 80,000` (all 10) | `80,000 / 80,000` (all 10) | **`80,000 / 80,000`** (all 10) |
| `EXPLAIN` `Shared Dirtied Blocks` | `5,715` (all 10) | `0` (all 10) | **`0`** (all 10) |
| `pg_buffercache` `isdirty` after read | `5,715` (all 10) | `0` (all 10) | **`0`** (all 10) |
| Host `/dev/virtax-control` `HOLDS` `m_rows` dirty GPAs | `11,430` (`44.65 MiB`, all 10) | `0` (`0.00 MiB`, all 10) | **`0`** (`0.00 MiB`, all 10) |
| Host `HOLDS` `BufferBlocks` dirty GPAs | `11,442` (all 10) | `7` (all 10) | **`6`** (`-99.9%`, all 10) |
| Host VMM `smaps_rollup` `Private_Dirty` delta (`MiB`) | `+55.58` `[54.68–55.89]`, `54.22..55.94` | `+2.22` `[2.20–2.32]`, `2.19..2.38` | **`+5.64`** `[4.94–6.44]`, `4.84..6.49` (**`-89.9%`**) |
| `shared_blks_read` during scrub / `pg_amcheck` errors | — | — | **`0` / `0` across all 10/10 trials** |

#### All 10 Raw Paired Trials (Zero Outliers Removed)

| Trial | Unfrozen `SELECT` (`ms`) | Unfrozen `HOLDS` `m_rows` (`pg`) | Unfrozen `Private_Dirty` (`MiB`) | `VACUUM` Scrub / `SELECT` (`ms`) | `VACUUM` `Private_Dirty` (`MiB`) | `vxpg_cow` Scrub / `SELECT` (`ms`) | `vxpg_cow` `HOLDS` `m_rows` / `BufferBlocks` (`pg`) | `vxpg_cow` `Private_Dirty` (`MiB`) | `pg_amcheck` |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 1 | `4,133.20` | `11,430` | `55.94` | `743.29` / `417.10` | `2.21` | `209.73` / `461.78` | `0` / `6` | `6.38` | `0` |
| 2 | `3,952.72` | `11,430` | `54.22` | `680.22` / `431.38` | `2.25` | `207.83` / `470.77` | `0` / `6` | `4.84` | `0` |
| 3 | `4,271.05` | `11,430` | `55.46` | `765.68` / `432.61` | `2.22` | `223.02` / `479.74` | `0` / `6` | `5.06` | `0` |
| 4 | `4,297.70` | `11,430` | `55.37` | `759.60` / `431.13` | `2.25` | `208.61` / `484.11` | `0` / `6` | `5.83` | `0` |
| 5 | `4,278.57` | `11,430` | `55.60` | `745.48` / `433.62` | `2.21` | `213.85` / `494.92` | `0` / `6` | `5.38` | `0` |
| 6 | `4,282.23` | `11,430` | `55.56` | `755.52` / `420.92` | `2.38` | `225.45` / `473.46` | `0` / `6` | `5.36` | `0` |
| 7 | `4,131.48` | `11,430` | `55.73` | `774.05` / `413.62` | `2.19` | `213.07` / `476.53` | `0` / `6` | `6.04` | `0` |
| 8 | `4,395.46` | `11,430` | `55.76` | `755.60` / `425.88` | `2.21` | `207.08` / `486.44` | `0` / `6` | `5.92` | `0` |
| 9 | `4,361.48` | `11,430` | `55.25` | `772.54` / `432.33` | `2.22` | `209.93` / `483.27` | `0` / `6` | `6.49` | `0` |
| 10 | `4,354.30` | `11,430` | `55.83` | `756.42` / `428.54` | `2.22` | `244.36` / `481.68` | `0` / `6` | `5.44` | `0` |

### 2. All 5 Live Negative Controls (`5/5` Caught in Job [`163597317187`](https://github.com/gifarz/vxpg/actions/runs/52847739691/job/163597317187))

| Control | Fault GUC | Independent Oracle | Observed Result | Caught |
|---|---|---|---|---|
| `skip_hint_scrub` | `vxpg_cow.fault_skip_hint_scrub=on` | `pageinspect` + `pg_buffercache` + `EXPLAIN` + `HOLDS` | `pageinspect=0/80,000`, `dirtied=5,715`, `bcDirty=5,715`, `HOLDS m_rows=11,430 pg (44.65 MiB)` | **true** |
| `skip_vm_update` | `vxpg_cow.fault_skip_vm_update=on` | `pg_class.relallvisible` + `EXPLAIN (ANALYZE, BUFFERS)` | Broken: `relallvisible=0, isIos=false`; Healthy: `relallvisible=556, isIos=true, Heap Fetches=0` | **true** |
| `skip_posting_lists` | `vxpg_cow.fault_skip_posting_lists=on` | `pageinspect` `bt_page_items()` | Broken: `0` dead multi-TID posting tuples; Healthy: `5` dead multi-TID posting tuples | **true** |
| `skip_lsn_recheck` | `vxpg_cow.fault_skip_lsn_recheck=on` + `test_inject_lsn_race=on` | `PageGetLSN` lock-upgrade mismatch guard | Healthy: `vmSkippedLsnChanged=77, vmPagesSet=0`; Broken: `vmSkippedLsnChanged=0, vmPagesSet=77` | **true** |
| `skip_atfork_reseed` | `vxpg_cow.fault_skip_atfork_reseed=on` | Seeded `random()` collision + live fork `localCryptoEpoch` | Broken collided (`0.742944875302392 == 0.742944875302392`), fork `localCryptoEpoch=0 < forkEpoch=8`; Healthy diverged (`0.38286... != 0.30103...`) | **true** |

### 2b. Large-Scale Verification: `2 GiB shared_buffers` / `1,000,000` Rows ([`docs/proof-headline-scale2g-0.1.27-ci.json`](proof-headline-scale2g-0.1.27-ci.json), 4/4 Green Run [`52872487708`](https://github.com/gifarz/vxpg/actions/runs/52872487708/job/163681117122) @ `496b8cf`)

Config: `n = 3` paired trials, `1,000,000` rows (`558.04 MiB` heap table), `2 GiB shared_buffers`, `2,816 MiB` guest RAM (kept below the x86-64 `3 GiB` PCI MMIO hole so guest PFNs map 1:1 to `virtax_memory` offsets), `2 vCPU`, `4 GiB` `pgdata` block disk, `data_checksums = on`.

| Mode (`n = 3`, `1M` rows, `2 GiB` `shared_buffers`) | Pre-Capture Scrub (med `[min..max]`) | Fork 1st `SELECT` (med `[min..max]`) | `pageinspect` Hinted | `EXPLAIN` & `pg_buffercache` Dirtied | Host `HOLDS` `m_rows` / `BufferBlocks` | VMM `Private_Dirty` Delta | `pg_amcheck` |
|---|---:|---:|---:|---:|---:|---:|---:|
| Unfrozen baseline | `0 ms` | `21,554.9 ms` `[20,726..22,454]` | `0 / 1,000,000` (3/3) | `71,429 / 71,429` (3/3) | `142,858 pg` (`558.04 MiB`) / `142,870 pg` | `+649.01 MiB` `[648.49..649.05]` | — |
| `VACUUM (FREEZE, ANALYZE)` | `9,343.4 ms` `[8,388..10,066]` | `2,250.6 ms` `[2,187..2,376]` | `1,000,000 / 1,000,000` (3/3) | `0 / 0` (3/3) | `0 pg` (`0.00 MiB`) / `7 pg` | `+29.98 MiB` `[29.86..31.03]` | — |
| **`vxpg_cow.so`** | **`8,053.6 ms` `[7,488..8,533]` (`1.16×`, `0` reads)** | **`2,895.6 ms` `[2,550..2,983]` (`7.44×` vs unfrozen)** | **`1,000,000 / 1,000,000` (3/3)** | **`0 / 0` (3/3)** | **`0 pg` (`0.00 MiB`) / `6 pg` (`-100.0%`)** | **`+48.63 MiB` `[48.15..49.02]` (`-92.5%`)** | **`0` errors (3/3)** |

> **Honest scale note:** When `100%` of a `558 MiB` table fits inside `2 GiB shared_buffers` with `data_checksums = on`, both `vxpg_cow.so` (`8.05 s`) and `VACUUM (FREEZE, ANALYZE)` (`9.34 s`) emit ~`558 MiB` of full-page checksum WAL images and approach scrub parity (trading places within ±20% across noisy CI runs), whereas `vxpg_cow.so` still eliminates all `142,858` table CoW copy-ups (`558.04 MiB → 0.00 MiB`), saves `600.4 MiB` of VMM `Private_Dirty` per fork (`-92.5%`), speeds the first read `7.44×`, and issues `0` disk reads.

---

### 3. Secondary Platform Proofs (`Exp A–R`) — Same 4/4 Green Run [`52847739691`](https://github.com/gifarz/vxpg/actions/runs/52847739691)

| Experiment | Artifact | Key Measured Results (Run `52847739691`, Stock `virtax 0.1.27`) |
|---|---|---|
| **Bench (`n=3`)** | [`bench-results-virtax-0.1.27-ci-l1.json`](bench-results-virtax-0.1.27-ci-l1.json) | Cold `2,169 ms`, Warm `414 ms` (`5.24×`), Capture `278 ms`, Idle Fork `393 ms`, Hibernate `423 ms`, Wake `283 ms`, Wake-on-Connect `424 ms` |
| **Exp A (Under-load fork)** | [`proof-virtax-0.1.27-ci-l1.json`](proof-virtax-0.1.27-ci-l1.json) | `38/38` invariants, `64` txns / `0` failed, `4.00×` median (`3.88×` ratio) vs `pg_dump`/`pg_restore`; `terminatedBackends>=1`, `droppedReplicationSlots=1`, `disabledSubscriptions=1`, uncommitted parent txn isolated |
| **Exp B (Warm `shared_buffers`)** | [`proof-virtax-0.1.27-ci-l1.json`](proof-virtax-0.1.27-ci-l1.json) | Warm 1st query `106.01 ms` vs cold `321.66 ms` (`3.04×`, `0` vs `2,594` shared reads); repeat queries `10.51 ms` warm vs `8.50 ms` cold (first-query-only gain) |
| **Exp C (4-branch density)** | [`proof-virtax-0.1.27-ci-l1.json`](proof-virtax-0.1.27-ci-l1.json) | `81.2%` idle / `85.2%` post-identical-scan RAM savings |
| **Exp D (`PrepareCapture` A/B)** | [`proof-virtax-0.1.27-ci-l1.json`](proof-virtax-0.1.27-ci-l1.json) | In-hook latency cut `876 ms → 14 ms` (`62.57×`, `-98.4%`) |
| **Exp E & K (TLS + Extended Query)** | [`proof-virtax-0.1.27-ci-l1.json`](proof-virtax-0.1.27-ci-l1.json) | `4/4` TLS `Parse`/`Bind` + `SET` sessions survive Hibernate → Wake → Promote (`910 ms`), `0` drops, `CancelRequest` `52 ms` |
| **Exp F (Live OS `SIGKILL`)** | [`proof-virtax-0.1.27-ci-l1.json`](proof-virtax-0.1.27-ci-l1.json) | `3/3` live `SIGKILL` scenarios reconciled via SQLite WAL (`23 / 141 / 146 ms`), `0` leaked machines/disks/points/secrets |
| **Exp G (TLS Shadow Gate)** | [`proof-virtax-0.1.27-ci-l1.json`](proof-virtax-0.1.27-ci-l1.json) | Safe candidate `64` queries PASS; broken candidate (`10× 42703` + DataRow SHA-256 diff) blocked before promote, primary untouched |
| **Exp H (`O(log N)` Point Bisect)** | [`proof-virtax-0.1.27-ci-l1.json`](proof-virtax-0.1.27-ci-l1.json) | Culprit `#11/16` isolated in `4` CoW forks, `0` leaked VMs |
| **Exp I (Hint-bit A/B)** | [`proof-virtax-0.1.27-ci-l1.json`](proof-virtax-0.1.27-ci-l1.json) | `-95.7%` VMM `Private_Dirty`, `7.43×` faster scan |
| **Exp J (Isolation & Auth)** | [`proof-virtax-0.1.27-ci-l1.json`](proof-virtax-0.1.27-ci-l1.json) | `13/13` checks PASS: per-branch `egress=false` networks, cross-branch TCP & internet blocked, Secret Store password rotation, Bearer auth, `/api/sql` `403` |
| **Exp M v5 (`vxpg_cow` + eBPF + Compact)** | [`proof-virtax-0.1.27-ci-l1.json`](proof-virtax-0.1.27-ci-l1.json) | `m_rows` `HOLDS` `11,430 → 0`; `n=5` scrub `66.53` vs `256.16 ms` (`3.85×`); `32MB/appdb`: `3,050/5,358` blks, `10` evicted skipped (`0` reads), `VM=2,660`, `relallvisible=1,072` (`IOS=0`), `postingListsHinted=17`, `opensslReseeds=7`, `10/10` SCRAM (`0` coll.); Netlink `777` ev / `70` att, `169.254` `403` `5/5`, `TCX_DROP +7`, `0` PG RSTs across `73` TAPs / `590` pkts; `pg_basebackup` `58→1→65` in `3,515 ms` (`29→4` layers, `work_mem=17MB`, `/*+ vxpg_fork */` `916 ms`) |
| **Exp N (50-Branch `put_away`)** | [`proof-density50-virtax-0.1.27-ci-l1.json`](proof-density50-virtax-0.1.27-ci-l1.json) | `50/50` live `512 MiB` branches (`25.6 GiB` virtual on `15 GiB` RAM, `keep=2200MiB`, `put_away=25GiB`, `overcommit=2.0`): `HELD RAM = 2,181.66 MiB` (`43.63 MiB/br`, `11.73×` dedup, `91.5%` saved) + `1,547.14 MiB` `put_away` |
| **Exp L (2-Worker `move` + `kill -9`)** | [`proof-exp-l-2worker-ci-0.1.27.json`](proof-exp-l-2worker-ci-0.1.27.json) | `5× move` `375 ms` med (`313–685 ms`, `27` move txns); `3×` mid-write real OS `kill -9 virtax-vmm` (`pid=5769/6005/5879`, 4 active TLS writers): `3–20 ms` detect, `1,204 ms` med (`1,202–1,301 ms`, `0–1 ms` proxy overhead), `157/157` post-Point commits (`0` lost, `0` drops), `100%` auto-rearm, `8/8` eBPF persisted, `amcheck=0`, `2× ABI v2` |
| **Exp O (Hibernated Burst eBPF Gate)** | [`proof-ebpf-hibernate-gate-0.1.27-ci.json`](proof-ebpf-hibernate-gate-0.1.27-ci.json) | Real hibernated PG17 VM (`317 ms` hibernate, zero proxy in TCP path): `5/5` RFC 7323 keepalive ACKs, `4,133 B` burst captured (`13.43 ms` detect), `2` frames replayed via `AF_PACKET`, `789.59 ms` wake query on exact port `48762 → 48762` |
| **Exp P (Live `xmin`-CAS Merge)** | [`proof-live-merge-0.1.27-ci.json`](proof-live-merge-0.1.27-ci.json) | `0→0` main slots, `WRITE_WRITE` + `INSERT` aborted (`0` target writes), throwaway CoW rehearsal `815 ms` (`amcheck=0` / 2 idx), atomic `xmin`-CAS apply `117 ms` (`26` guarded ops, `50/50` main writes kept), `40001` race aborted, `0` leaks |
| **Exp Q (In-Flight `COPY` Rescue)** | [`proof-copy-rescue-0.1.27-ci.json`](proof-copy-rescue-0.1.27-ci.json) | `40,000/40,000` rows (`13,104` pre + `26,896` spliced on same open TLS socket), row-`N` SHA-256 + full MD5 verified, `ALTER TABLE` committed in `1,285 ms` (`fork=1,166 ms`), `0` leaked forks |
| **Exp R (Fork-Fenced S3 WAL DR)** | [`proof-archive-dr-0.1.27-ci.json`](proof-archive-dr-0.1.27-ci.json) | `3,036 KiB` basebackup (SHA-256 verified) + `5` WAL segments (`7` vault PUTs), L1 guest hook fence + L2 kernel eBPF `+20` `TCX_DROP`s (`0` poison), fresh-cluster DR PITR in `3,117 ms`, `150/150` pre+post-backup rows (sum `200,500`), `amcheck=0` |

---

## Appendix: Historical & Scale Receipts (Separately Archived, Not Mixed Into Headline)

All older/alternate-config receipts remain verified offline by `npm run verify:evidence` for auditability and are kept distinct from Run `52847739691`:

- `docs/proof-density50-virtax-0.1.27-keep1850-ci.json` (Run `52723810954` @ `b0203ca`, `keep=1850MiB`): `50/50` branches → `1,820.96 MiB` RAM (`14.06×` dedup) + `1,791.75 MiB` `put_away`.
- `docs/proof-exp-l-2worker-ci-0.1.27-fast.json` (Run `52723810954` @ `b0203ca`): `5× move` `667 ms`, `3× kill -9` `680 ms` med (`621–706 ms`), `191/191` commits.
- `docs/proof-density50-virtax-0.1.24-ci-l1.json` (Run `52197367008`): `50/50` branches on `0.1.24` (`13.07×` dedup, `put_away=0 MiB`).
- `docs/proof-exp-l-2worker-0.1.24.json` (`0.1.24` high-`n` torture): `100× live move` (`386 ms` med) + `20×` `wal-disk` RPO=0 failover (`19.5 s` med), `8` TLS writers, `854` txns (`0` lost).
- `docs/proof-virtax-0.1.21.json` & `docs/bench-results-virtax-0.1.21-l3.json` (`0.1.21` 2-worker 450k-row / 12-branch suite, `data_checksums=off` `vxpg_cow.so` scrub `13.46 ms` vs `1,643.5 ms` `VACUUM FREEZE`).
