# `vxpg` Evidence Ledger (`4-Regime Headline + VxpgZeroPinScan` + `Exp A–R`)

Every measurement below comes verbatim from runtime-recorded JSON receipts generated on unmodified stock `virtax 0.1.30` (`rules 16`, zero VMM, kernel, or PostgreSQL patches) in public GitHub Actions KVM CI and verified offline by `npm run verify:evidence` (`19` JSON receipts, `15` byte-for-byte `docs/` ↔ `site/` mirrors).

## Primary Unified 5/5 Green Public CI Run ([`53271545056`](https://github.com/gifarz/vxpg/actions/runs/53271545056) @ `577ff5a`)

- **Environment:** GitHub Actions `ubuntu-26.04` L1 KVM (`Linux 7.0.0-1024-azure`, 4 vCPU, 15 GiB RAM)
- **Stock `virtax` build:** `0.1.30` (`dba406df9d07b3d9`, `rules 16`)
- **PostgreSQL:** `17.12` (`ghcr.io/gifarz/vxpg/pg17:577ff5afad5142730e8eb592155b8c0c5bfde055`, compiled with `-Wall -Wextra -Werror`)
- **Companion Unit, Adversarial Zero-Pin & Upstream PG17 Regression Run:** [`53271168125`](https://github.com/gifarz/vxpg/actions/runs/53271168125) (`73` TS + `29` Go/eBPF = `102` unit tests, `6/6` container negative controls including `NC6_ZERO_PIN_DISABLE_CAUGHT_OK`, `ADVERSARIAL_ZERO_PIN_CONCURRENT_TORTURE_PASSED` [30/30 exact zero-sum reads under live concurrent transfers + eviction thrashing, `amcheck = 0`], and `15/15` official PG17 `pg_regress` tests + 8-client `pgbench` [`2,946 TPS`] with `34` concurrent `vxpg_scrub_shared_buffers()` calls and `VxpgZeroPinScan` active, `0` `pg_amcheck` errors)

---

### 1. Cold Resident `128 MB` Headline Proof (`n = 10`, [`docs/proof-headline-0.1.30-ci.json`](proof-headline-0.1.30-ci.json), Job [`164973099924`](https://github.com/gifarz/vxpg/actions/runs/53271545056/job/164973099924))

**Exact command:**
```bash
node dist/cli.js prove-headline --trials 10 --rows 80000 --memory 384 --shared-buffers 128MB \
  --pg-cow-image ghcr.io/gifarz/vxpg/pg17:577ff5afad5142730e8eb592155b8c0c5bfde055 \
  --worker-mem-cmd "cat /proc/meminfo" --out /tmp/ci-headline-n10.json
```

#### Distribution Summary (`n = 10`, `data_checksums = on`, `80,000` rows, `128 MB` `shared_buffers`)

| Metric | Unfrozen Baseline (med `[p5–p95]`, min..max) | `VACUUM (FREEZE, ANALYZE)` (med `[p5–p95]`, min..max) | `vxpg_cow.so + VxpgZeroPinScan` (med `[p5–p95]`, min..max) |
|---|---:|---:|---:|
| Pre-capture scrub (`ms`) | `0` | `405.71` `[345.33–535.83]`, `343.58..568.15` | **`69.79`** `[67.44–72.51]`, `66.94..73.05` (**`5.81×` faster**) |
| Total `PrepareCapture` + `CHECKPOINT` (`ms`) | `176.5` | `575` `[521.35–717.15]`, `520..750` | **`290.5`** `[275.70–301.30]`, `273..304` |
| Fork 1st read-only `SELECT` (`ms`) | `4,348.80` `[4,003.02–4,410.52]`, `3,929.02..4,419.58` | `455.60` `[420.15–533.72]`, `419.78..535.63` | **`361.36`** `[350.20–378.26]`, `347.02..383.99` (**`12.03×` vs unfrozen, `-20.7%` faster than `VACUUM`**) |
| `pageinspect` `HEAP_XMIN_COMMITTED` before fork | `0 / 80,000` (all 10) | `80,000 / 80,000` (all 10) | **`80,000 / 80,000`** (all 10) |
| `EXPLAIN` / `pg_buffercache` dirtied after read | `5,715 / 5,715` (all 10) | `0 / 0` (all 10) | **`0 / 0`** (all 10; `5,715/5,715` Zero-Pin blocks, `0` fallback) |
| Host `/dev/virtax-control` `HOLDS` `m_rows` dirty GPAs | `11,430` (`44.65 MiB`, all 10) | `0` (`0.00 MiB`, all 10) | **`0`** (`0.00 MiB`, all 10) |
| Host `HOLDS` `BufferDesc` dirty GPAs (pre-`pg_buffercache`) | `115` (`0.45 MiB`, `114..120`) | `103` (`0.40 MiB`, `103..104`) | **`16`** (`0.06 MiB`, `14..19`, **`-84.5%` vs `VACUUM` `PinBuffer()`**) |
| Host `HOLDS` `BufferBlocks` / Total own-layer dirty | `11,546 pg` / `113.54 MiB` | `104 pg` / `30.76 MiB` | **`94 pg`** (`-99.2%`) / **`19.22 MiB`** (`-37.5%` below `VACUUM`) |
| Host VMM `smaps_rollup` `Private_Dirty` delta (`MiB`) | `+55.46` `[51.84–56.40]`, `51.79..56.46` | `+2.23` `[1.82–13.01]`, `1.80..13.98` | **`+2.09`** `[1.95–2.13]`, `1.94..2.13` (**`-96.2%`**, beats `VACUUM` by `-6.3%`) |
| `heap_shared_blks_read` / `pg_amcheck` / exact digest | — | `80000\|40960000` (10/10) | **`0` / `0` / `80000\|40960000` across all 10/10 trials** |

#### All 10 Raw Paired Trials (Zero Outliers Removed)

| Trial | Unfrozen `SELECT` (`ms`) | Unfrozen `HOLDS` `m_rows` (`pg`) | Unfrozen `Private_Dirty` (`MiB`) | `VACUUM` Scrub / `SELECT` (`ms`) | `VACUUM` `BufferDesc` (`pg`) / `PrivDirty` (`MiB`) | `vxpg_cow+ZP` Scrub / `SELECT` (`ms`) | `vxpg_cow+ZP` `m_rows` / `BufferDesc` (`pg`) | `vxpg_cow+ZP` Zero-Pin Blks / `PrivDirty` (`MiB`) | `pg_amcheck` |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 1 | `4,093.47` | `11,430` | `56.33` | `347.46` / `525.74` | `104` / `13.98` | `71.29` / `347.02` | `0` / `15` | `5,715` / `2.13` | `0` |
| 2 | `4,419.58` | `11,430` | `55.32` | `354.97` / `429.94` | `103` / `2.29` | `68.85` / `354.08` | `0` / `15` | `5,715` / `2.09` | `0` |
| 3 | `4,399.45` | `11,430` | `56.46` | `412.85` / `441.46` | `103` / `2.17` | `68.65` / `371.26` | `0` / `18` | `5,715` / `2.13` | `0` |
| 4 | `4,392.31` | `11,430` | `55.51` | `417.79` / `451.27` | `104` / `1.96` | `71.84` / `362.34` | `0` / `15` | `5,715` / `2.09` | `0` |
| 5 | `4,381.03` | `11,430` | `51.89` | `395.82` / `481.65` | `104` / `1.85` | `66.94` / `383.99` | `0` / `18` | `5,715` / `1.96` | `0` |
| 6 | `4,170.33` | `11,430` | `51.93` | `568.15` / `459.93` | `103` / `2.75` | `69.51` / `357.81` | `0` / `15` | `5,715` / `2.11` | `0` |
| 7 | `4,364.03` | `11,430` | `51.79` | `343.58` / `531.39` | `103` / `11.83` | `70.07` / `360.37` | `0` / `14` | `5,715` / `2.10` | `0` |
| 8 | `4,256.64` | `11,430` | `55.41` | `429.52` / `420.61` | `103` / `1.80` | `71.33` / `364.33` | `0` / `16` | `5,715` / `2.08` | `0` |
| 9 | `3,929.02` | `11,430` | `56.18` | `398.56` / `535.63` | `103` / `11.50` | `68.04` / `367.25` | `0` / `17` | `5,715` / `2.09` | `0` |
| 10 | `4,333.56` | `11,430` | `55.97` | `496.33` / `419.78` | `103` / `1.90` | `73.05` / `356.26` | `0` / `19` | `5,715` / `1.94` | `0` |

### 2. All 6 Live Negative Controls (`6/6` Caught in Job [`164973099924`](https://github.com/gifarz/vxpg/actions/runs/53271545056/job/164973099924))

| Control | Fault GUC | Independent Oracle | Observed Result | Caught |
|---|---|---|---|---|
| `skip_hint_scrub` | `vxpg_cow.fault_skip_hint_scrub=on` | `pageinspect` + `pg_buffercache` + `EXPLAIN` + `HOLDS` | `pageinspect=0/80,000`, `dirtied=5,715`, `bcDirty=5,715`, `HOLDS m_rows=11,430 pg (44.65 MiB)` | **true** |
| `disable_zero_pin` | `vxpg_cow.fault_disable_zero_pin=on` | `EXPLAIN Custom Plan Provider` + `HOLDS BufferDescriptors` GPAs | `CustomScan` reverts to `SeqScan` (`provider=null`), `m_rows=0`, `PinBuffer()` spikes `BufferDesc` from `<=19 pg` to **`104 pg (0.406 MiB)`** (`5.5×` healthy max) | **true** |
| `skip_vm_update` | `vxpg_cow.fault_skip_vm_update=on` | `pg_class.relallvisible` + `EXPLAIN (ANALYZE, BUFFERS)` | Broken: `relallvisible=0, isIos=false`; Healthy: `relallvisible=556, isIos=true, Heap Fetches=0` | **true** |
| `skip_posting_lists` | `vxpg_cow.fault_skip_posting_lists=on` | `pageinspect` `bt_page_items()` | Broken: `0` dead multi-TID posting tuples; Healthy: `5` dead multi-TID posting tuples | **true** |
| `skip_lsn_recheck` | `vxpg_cow.fault_skip_lsn_recheck=on` + `test_inject_lsn_race=on` | `PageGetLSN` lock-upgrade mismatch guard | Healthy: `vmSkippedLsnChanged=77, vmPagesSet=0`; Broken: `vmSkippedLsnChanged=0, vmPagesSet=77` | **true** |
| `skip_atfork_reseed` | `vxpg_cow.fault_skip_atfork_reseed=on` | Seeded `random()` collision + live fork `localCryptoEpoch` | Broken collided (`0.742944875302392 == 0.742944875302392`), fork `localCryptoEpoch=0 < forkEpoch=8`; Healthy diverged (`0.88033... != 0.79021...`) | **true** |

---

### 3. Large-Scale Cold Resident `2 GiB / 1M` Rows (`n = 3`, [`docs/proof-headline-scale2g-0.1.30-ci.json`](proof-headline-scale2g-0.1.30-ci.json), Job [`164973099924`](https://github.com/gifarz/vxpg/actions/runs/53271545056/job/164973099924))

Config: `n = 3` paired trials, `1,000,000` rows (`558.04 MiB` heap), `2 GiB shared_buffers`, `2,816 MiB` guest RAM (below x86-64 `3 GiB` PCI MMIO hole), `2 vCPU`, `4 GiB` `pgdata` disk, `data_checksums = on`.

| Mode (`n = 3`, `1M` rows, `2 GiB` `shared_buffers`) | Pre-Capture Scrub (med `[min..max]`) | Fork 1st `SELECT` (med `[min..max]`) | `pageinspect` Hinted | Host `HOLDS` `m_rows` / `BufferDesc` | VMM `Private_Dirty` Delta / Total Own-Layer | `pg_amcheck` |
|---|---:|---:|---:|---:|---:|---:|
| Unfrozen baseline | `0 ms` | `35,078.2 ms` `[32,491..35,300]` | `0 / 1,000,000` (3/3) | `142,858 pg` (`558.04 MiB`) / `2,392 pg` (`9.34 MiB`) | `+649.37 MiB` / `1,363.86 MiB` | — |
| `VACUUM (FREEZE, ANALYZE)` | `640.2 ms` `[622..648]` | `2,972.9 ms` `[2,950..3,085]` | `1,000,000 / 1,000,000` (3/3) | `0 pg` (`0.00 MiB`) / `1,316 pg` (`5.14 MiB`) | `+30.61 MiB` / `73.30 MiB` | — |
| **`vxpg_cow.so + VxpgZeroPinScan`** | **`507.6 ms` `[477..528]` (`1.26×`, `0` reads)** | **`2,467.3 ms` `[2,435..2,499]` (`14.22×` vs unf, `-17.0%` vs VAC)** | **`1,000,000 / 1,000,000` (3/3)** | **`0 pg` (`0.00 MiB`) / `144 pg` (`0.56 MiB`, `-89.1%` vs VAC; `71,429/71,429` Zero-Pin, `0` fallback)** | **`+26.72 MiB` (`-95.9%`, `-12.7%` below `VACUUM`) / `66.11 MiB`** | **`0` errors (3/3)** |

---

### 4. Killer Regime A — Partially-Resident `1.2 GiB` Table / `256 MB` `shared_buffers` (`n = 3`, [`docs/proof-partial-resident-0.1.30-ci.json`](proof-partial-resident-0.1.30-ci.json), Job [`164973099935`](https://github.com/gifarz/vxpg/actions/runs/53271545056/job/164973099935))

Config: `2,100,000` total rows (`1,217.19 MiB` table; `1.84M` cold rows checkpointed on `6 GiB` `pgdata` disk, `260k` hot rows resident in `256 MB` `shared_buffers`), `2 vCPU`, `2,048 MiB` RAM, `data_checksums = on`.

| Mode (`n = 3`, `1,217.19 MiB` table / `256 MB` `shared_buffers`) | Scrub (med `[min..max]`) | Total `PrepareCapture` | `heap_blks_read` During Scrub | Hot Cache Retained | Fork Hot `SELECT` | Host `HOLDS` `m_rows` | VMM `Private_Dirty` | `pg_amcheck` |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| Unfrozen baseline | `0 ms` | `307 ms` | `0` | `100%` | `8,278.8 ms` | `37,143 pg` (`145.09 MiB`) | `+189.04 MiB` | — |
| `VACUUM (FREEZE, ANALYZE)` | `16,527.1 ms` `[16,330..17,109]` | `17,933 ms` | `157,794` reads | `100%` | `940.5 ms` | `0 pg` (`0.00 MiB`) | `+15.97 MiB` | — |
| **`vxpg_cow.so`** | **`162.8 ms` `[161.4..167.1]` (`101.51×` faster)** | **`765 ms` (`23.4×`)** | **`0` reads** | **`100%`** | **`1,198.7 ms` (`6.91×` vs unfrozen)** | **`0 pg` (`0.00 MiB`, 3/3)** | **`+33.33 MiB` (`-82.4%`)** | **`0` errors (3/3)** |

---

### 5. Killer Regime B — Incremental `1%` Delta Re-Branching (`n = 5`, [`docs/proof-incremental-0.1.30-ci.json`](proof-incremental-0.1.30-ci.json), Job [`164973099935`](https://github.com/gifarz/vxpg/actions/runs/53271545056/job/164973099935))

Config: `1,000,000` rows settled at `Point 1`, followed by `1%` delta (`5,000 UPDATE` + `5,000 INSERT`) before `Point 2`, `1,024 MB` `shared_buffers`, `2,560 MiB` RAM, `data_checksums = on`. Demonstrates `O(1)` `PageIsAllVisible` skipping (`71,170` pages), pre-capture `heap_page_prune_opt()`, and `VxpgZeroPinScan` cutting `BufferDesc` dirty GPAs by `93.0%` (`1,178 → 83 pg`, safely falling back on non-all-visible pages modified by `UPDATE`s).

| Mode (`n = 5`, `1M` base + `1%` delta) | Scrub (med `[min..max]`) | Total `PrepareCapture` | `already_all_visible` Skipped | `heap_blks_read` | Fork `SELECT` | Host `HOLDS` `m_rows` / `BufferDesc` | VMM `Private_Dirty` | `pg_amcheck` |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| Unfrozen baseline | `0 ms` | `220 ms` | — | `0` | `3,423.4 ms` | `2,145 pg` (`8.38 MiB`) / `1,257 pg` | `+50.48 MiB` | — |
| `VACUUM (FREEZE, ANALYZE)` | `36,163.3 ms` `[33,391..39,156]` | `41,612 ms` | — | — | `3,015.3 ms` | `0 pg` / `1,178 pg` | `+30.38 MiB` | — |
| **`vxpg_cow.so + VxpgZeroPinScan`** | **`367.7 ms` `[352.5..398.0]` (`98.35×` faster)** | **`616 ms` (`67.6×`)** | **`71,170` pages (`O(1)`)** | **`0` reads** | **`2,613.3 ms` (`-13.3%` vs VAC)** | **`0 pg` (5/5) / `83 pg` (`-93.0%` vs VAC)** | **`+27.22 MiB` (beats VAC by `-3.16 MiB`)** | **`0` errors (5/5)** |

---

### 6. Platform Suite (`Exp A–R`) — Same 5/5 Green Run [`53271545056`](https://github.com/gifarz/vxpg/actions/runs/53271545056)

| Experiment | Artifact | Key Measured Results (Run `53271545056`, Stock `virtax 0.1.30`, `rules 16`) |
|---|---|---|
| **Bench (`n=3`)** | [`bench-results-virtax-0.1.30-ci-l1.json`](bench-results-virtax-0.1.30-ci-l1.json) | Cold `2,228 ms`, Warm `465 ms` (`4.79×`), Capture `286 ms`, Idle Fork `422 ms`, Hibernate `457 ms`, Wake `318 ms`, Wake-on-Connect `481 ms` |
| **Exp A (Under-load fork)** | [`proof-virtax-0.1.30-ci-l1.json`](proof-virtax-0.1.30-ci-l1.json) | `38/38` invariants, `80` txns / `0` failed, `3.34×` median (`2.90×` ratio) vs `pg_dump`/`pg_restore`; `terminatedBackends>=1`, `droppedReplicationSlots=1`, `disabledSubscriptions=1`, uncommitted parent txn isolated |
| **Exp B (Warm `shared_buffers`)** | [`proof-virtax-0.1.30-ci-l1.json`](proof-virtax-0.1.30-ci-l1.json) | Warm 1st query `116.92 ms` vs cold `364.59 ms` (`3.15×`, `0` vs `4,662` shared reads); repeat queries `11.42 ms` warm vs `9.75 ms` cold (first-query-only gain) |
| **Exp C (4-branch density)** | [`proof-virtax-0.1.30-ci-l1.json`](proof-virtax-0.1.30-ci-l1.json) | `81.1%` idle / `94.5%` post-identical-scan RAM savings |
| **Exp D (`PrepareCapture` A/B)** | [`proof-virtax-0.1.30-ci-l1.json`](proof-virtax-0.1.30-ci-l1.json) | In-hook latency cut `772 ms → 23 ms` (`33.57×`, `-97.0%`) |
| **Exp E & K (TLS + Extended Query)** | [`proof-virtax-0.1.30-ci-l1.json`](proof-virtax-0.1.30-ci-l1.json) | `4/4` TLS `Parse`/`Bind` + `SET` sessions survive Hibernate → Wake → Promote (`2,462 ms`), `0` drops, `CancelRequest` `50 ms` |
| **Exp F (Live OS `SIGKILL`)** | [`proof-virtax-0.1.30-ci-l1.json`](proof-virtax-0.1.30-ci-l1.json) | `3/3` live `SIGKILL` scenarios reconciled via SQLite WAL (`20 / 134 / 147 ms`), `0` leaked machines/disks/points/secrets |
| **Exp G (TLS Shadow Gate)** | [`proof-virtax-0.1.30-ci-l1.json`](proof-virtax-0.1.30-ci-l1.json) | Safe candidate `64` queries PASS; broken candidate (`10× 42703` + DataRow SHA-256 diff) blocked before promote, primary untouched |
| **Exp H (`O(log N)` Point Bisect)** | [`proof-virtax-0.1.30-ci-l1.json`](proof-virtax-0.1.30-ci-l1.json) | Culprit `#11/16` isolated in `4` CoW forks, `0` leaked VMs |
| **Exp I (Hint-bit A/B)** | [`proof-virtax-0.1.30-ci-l1.json`](proof-virtax-0.1.30-ci-l1.json) | `-95.6%` VMM `Private_Dirty`, `7.64×` faster scan (`2,688.8 ms → 352.1 ms`) |
| **Exp J (Isolation & Auth)** | [`proof-virtax-0.1.30-ci-l1.json`](proof-virtax-0.1.30-ci-l1.json) | `13/13` checks PASS: per-branch `egress=false` networks, cross-branch TCP & internet blocked, Secret Store password rotation, Bearer auth, `/api/sql` `403` |
| **Exp M v5 (`vxpg_cow` + Zero-Pin + eBPF + Compact)** | [`proof-virtax-0.1.30-ci-l1.json`](proof-virtax-0.1.30-ci-l1.json) | `m_rows` `HOLDS` `11,430 → 0`; `BufferDesc` `HOLDS` `106 → 10 pg` (`-90.6%`); `n=5` scrub `79.95` vs `301.93 ms` (`3.78×`); `32MB/appdb`: `3,042/5,358` blks, `14` evicted skipped (`0` reads), `VM=2,661`, `relallvisible=1,072` (`IOS=0`), `postingListsHinted=17`, `opensslReseeds=7`, `10/10` SCRAM (`0` coll.), `softDirtySupported=false` (honest `null`s); Netlink `781` ev / `70` att, `169.254` `403` `5/5`, `TCX_DROP +7`, `0` PG RSTs across `73` TAPs / `610` pkts; `pg_basebackup` `58→1→65` in `4,279 ms` (`29→4` layers, `work_mem=17MB`, `/*+ vxpg_fork */` `1,300 ms`) |
| **Exp N (50-Branch `put_away`)** | [`proof-density50-virtax-0.1.30-ci-l1.json`](proof-density50-virtax-0.1.30-ci-l1.json) | `50/50` live `512 MiB` branches (`25.6 GiB` virtual on `15 GiB` RAM, `keep=2200MiB`, `put_away=25GiB`, `overcommit=2.0`): `HELD RAM = 2,166.20 MiB` (`43.32 MiB/br`, `11.82×` dedup, `91.5%` saved) + `1,641.82 MiB` `put_away` |
| **Exp L (2-Worker `move` + `kill -9`)** | [`proof-exp-l-2worker-ci-0.1.30.json`](proof-exp-l-2worker-ci-0.1.30.json) | `5× move` **`414 ms` med** (`395–889 ms`, `30` move txns); `3×` mid-write real OS `kill -9 virtax-vmm` (`pid=5756/5993/5850`, 4 active TLS writers): **`815 ms` med** (`791–889 ms`, `9–20 ms` detection), **`156/156` post-Point commits** (`0` lost, `0` drops), `100%` auto-rearm (`13.7 s`), `8/8` eBPF persisted, `amcheck=0`, `2× ABI v2` |
| **Exp O (Hibernated Burst eBPF Gate)** | [`proof-ebpf-hibernate-gate-0.1.30-ci.json`](proof-ebpf-hibernate-gate-0.1.30-ci.json) | Real hibernated PG17 VM (`370 ms` hibernate, zero proxy in TCP path): `5/5` RFC 7323 keepalive ACKs, `4,133 B` burst captured (`15.8 ms` detect), `2` frames replayed via `AF_PACKET`, `790.81 ms` wake query on exact port `38358 → 38358` |
| **Exp P (Live `xmin`-CAS Merge)** | [`proof-live-merge-0.1.30-ci.json`](proof-live-merge-0.1.30-ci.json) | `0→0` main slots, `WRITE_WRITE` + `INSERT` aborted (`0` target writes), throwaway CoW rehearsal `967 ms` (`amcheck=0` / 2 idx), atomic `xmin`-CAS apply `138 ms` (`26` guarded ops, `50/50` main writes kept), `40001` race aborted, `0` leaks |
| **Exp Q (In-Flight `COPY` Rescue)** | [`proof-copy-rescue-0.1.30-ci.json`](proof-copy-rescue-0.1.30-ci.json) | `40,000/40,000` rows (`9,937` pre + `30,063` spliced on same open TLS socket), row-`N` SHA-256 + full MD5 verified, `ALTER TABLE` committed in `1,383 ms` (`fork=1,269 ms`), `0` leaked forks |
| **Exp R (Fork-Fenced S3 WAL DR)** | [`proof-archive-dr-0.1.30-ci.json`](proof-archive-dr-0.1.30-ci.json) | `3,042 KiB` basebackup (SHA-256 verified) + `5` WAL segments (`7` vault PUTs), L1 guest hook fence + L2 kernel eBPF `+4` `TCX_DROP`s (`0` poison), fresh-cluster DR PITR in `2,833 ms`, `150/150` pre+post-backup rows (sum `200,500`), `amcheck=0` |

---

## Appendix: Archived Historical Receipts (Separately Preserved, Not Mixed Into Headline)

All earlier-release reference receipts remain verified offline by `npm run verify:evidence` for longitudinal auditability and are kept separate from Run `53271545056`:

- `docs/proof-headline-0.1.27-ci.json` (Run `52847739691` @ `a1c5052`): `n=10` on `0.1.27` (`11,430 → 0` GPAs, `211.5 ms` vs `756.0 ms` `3.57×`, `480.7` vs `4,280.4 ms` `8.90×`, `5/5` NCs).
- `docs/proof-density50-virtax-0.1.27-keep1850-ci.json` (Run `52723810954` @ `b0203ca`, `keep=1850MiB`): `50/50` branches → `1,820.96 MiB` RAM (`14.06×` dedup) + `1,791.75 MiB` `put_away`.
- `docs/proof-exp-l-2worker-ci-0.1.27-fast.json` (Run `52723810954` @ `b0203ca`): `5× move` `667 ms`, `3× kill -9` `680 ms` med (`621–706 ms`), `191/191` commits.
- `docs/proof-density50-virtax-0.1.24-ci-l1.json` (Run `52197367008`): `50/50` branches on `0.1.24` (`13.07×` dedup, `put_away=0 MiB`).
- `docs/proof-exp-l-2worker-0.1.24.json` (`0.1.24` high-`n` torture): `100× live move` (`386 ms` med) + `20×` `wal-disk` RPO=0 failover (`19.5 s` med), `8` TLS writers, `854` txns (`0` lost).
- `docs/proof-virtax-0.1.21.json` & `docs/bench-results-virtax-0.1.21-l3.json` (`0.1.21` 2-worker 450k-row / 12-branch suite).
