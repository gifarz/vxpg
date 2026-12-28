# Upstream VirtaX Findings, Kernel Mechanics & Workarounds

During the design, implementation, and live multi-environment testing of `vxpg` on VirtaX `0.1.17`–`0.1.24` (single-node L1 KVM on Linux `7.0`, nested 2-worker NVMe-oF TCP on Linux `6.17`/`7.0`, and `boxd` cloud VMs), we uncovered, filed upstream, and engineered around thirteen concrete VirtaX platform, hypervisor, and kernel mechanics.

---

## 1. Boxd Cloud Guest Kernel Missing VirtaX Host Module Prerequisites ([`boxd-sh/virtax#2049`](https://github.com/boxd-sh/virtax/issues/2049))

- **Observed:** On `boxd` cloud machines upgraded to loadable-module kernel `6.18.0-boxd1`, `virtax_host.ko` DKMS failed to build/load because the kernel config lacked `CONFIG_MAPPING_DIRTY_HELPERS`, `CONFIG_VHOST_NET`, and `CONFIG_VHOST_VSOCK`.
- **Upstream action:** Filed [`boxd-sh/virtax#2049`](https://github.com/boxd-sh/virtax/issues/2049). Maintainers confirmed all three missing configs and escalated to the `boxd` kernel team.
- **Workaround / Verification:** Used Ubuntu 24.04 HWE (`6.17`) and Ubuntu 26.04 (`7.0.0-1024-azure`) KVM hosts with `CONFIG_MAPPING_DIRTY_HELPERS=y` and `CONFIG_NET_TCX=y`, plus free public GitHub Actions `ubuntu-26.04` L1 KVM CI (`.github/workflows/live-virtax.yml`).

## 2. `virtax_host.ko` 4 KiB CoW Page Amplification from PostgreSQL MVCC Hint Bits

- **Observed:** Profiling `/proc/<vmm_pid>/smaps_rollup`, `minflt`, and PostgreSQL `EXPLAIN (ANALYZE, BUFFERS)` revealed that a 100% read-only `SELECT` on a CoW-forked PostgreSQL 17 microVM dirtied `5,715/5,715` heap pages in `shared_buffers` and faulted `+50–52 MiB` of `Private_Dirty` RAM per fork.
- **Root cause:** VirtaX shares guest RAM across forks as write-protected 4 KiB CoW pages in `/dev/virtax-memory`. Recently committed PostgreSQL tuples lack `HEAP_XMIN_COMMITTED` hint bits until their first scan; every forked VM independently mutates those 2 bits inside `shared_buffers`, triggering kernel CoW copy-ups across every 8 KiB Postgres page.
- **Fix:** Built native PostgreSQL 17 C extension [`extensions/vxpg_cow/vxpg_cow.c`](../extensions/vxpg_cow/vxpg_cow.c) (`vxpg_scrub_shared_buffers()`) which flushes commit WAL once, keys heap relations by full `RelFileLocator`, re-checks buffer residency via `BufTableLookup` under `BufMappingPartitionLock` to guarantee `0` disk reads under memory pressure, and settles hint bits in RAM via PostgreSQL's own `HeapTupleSatisfiesVisibility()` in milliseconds (`44×–122×` faster than `VACUUM (FREEZE)`), verified with `data_checksums=on` (`FPI_FOR_HINT`) and `pg_amcheck` = `0` corruptions.

## 3. `virtax_host.ko` Hard 64-Layer CoW Depth Limit (`MOST_LAYERS = 64`) & `/dev/virtax-control` ABI v2

- **Observed:** `worker/kernel/src/abi.rs` enforces `pub const MOST_LAYERS: usize = 64;` (returning `Unencodable::Deep` once a memory/disk backing chain exceeds 64 layers). Additionally, `/dev/virtax-control` is created with `mode = 0600` (`root:root`), `REGIONS` (`_IOWR('x', 16, 40)`) returns `Listed.held` / `Listed.away` in **4 KiB pages** (whereas `HELD` returns bytes), and `HOLDS` (`_IOWR('x', 8, 96)`) returns `-ENOSPC` with the required run count when the caller's buffer is too small.
- **Fix:**
  - Implemented exact ABI v2 Go ioctl bindings ([`services/ebpf/virtax_control_linux.go`](../services/ebpf/virtax_control_linux.go)) matching `boxd-sh/virtax` struct sizes (`40`, `224`, `40`, `16`, `96` bytes) with `ENOSPC` retry on `HOLDS`, `ENOTTY` fallback for ABI v1, and exact `PAGE` (`4096`) scaling on `Listed`.
  - Tracked `cowDepth` per branch and Point in SQLite WAL, added a depth-60 compaction guard + zero-downtime `vxpg compact <branch>` (rebasing onto a fresh depth-1 base disk while preserving open TLS Extended Query clients across isolated `egress: false` networks), and verified a 65-generation chain test ([`test/compact.test.ts`](../test/compact.test.ts)).

## 4. `image.point()` (`FromPoint`) Does Not Inherit `device.net({ egress: false })`

- **Observed:** Forking or rolling back a branch created on an isolated VirtaX eBPF network (`egress: false`) silently re-enabled outbound egress if the `FromPoint` `machine.create()` call omitted `egress: false` on its network device specification.
- **Fix:** Explicitly pass `egress: false` on every `create`, `fork`, `rollback`, `failover`, and `compact` `machine.create()` call, and verify both lateral-movement blocking and internet-egress blocking live in Experiment J (with a positive `nc -z 127.0.0.1 5432` control).

## 5. 5-Second `HOOK_BEFORE_CAPTURE` Deadline vs Heavy PostgreSQL `CHECKPOINT`

- **Observed:** Under sustained write load (150k+ dirty rows), running a synchronous `CHECKPOINT` inside VirtaX's `HOOK_BEFORE_CAPTURE` routinely hit VirtaX init's 5-second per-hook deadline (and our 3.5 s internal cap), forcing aborted flushes.
- **Fix:** Split capture into LSN-aware two-phase capture: `/vxpg.Guest/PrepareCapture` runs `vxpg_scrub_shared_buffers()` + `CHECKPOINT` outside the hook window and records `preparedLSN`; `HOOK_BEFORE_CAPTURE` checks `pg_wal_lsn_diff(pg_current_wal_lsn(), preparedLSN)` and skips redundant flushing when `walDelta == 0` (cutting in-hook time to `22–35 ms` while keeping heavy checkpoints uncancelled).

## 6. Unary `Hosted.Call` / `Inside.Call` Zero-Chunk Framing & `NoSuchCaller` Error ([`boxd-sh/virtax#2706`](https://github.com/boxd-sh/virtax/issues/2706))

- **Observed:** Calling zero-argument guest gRPC methods (`/vxpg.Guest/Status`) from `vxpg-host` over `virtax-worker`'s bidirectional `Hosted/Call` stream hung if `CloseSend()` was invoked immediately after `HostedStart` without sending a `HostedChunk`. Auditing `boxd-sh/virtax` confirmed the root cause across `worker/bin/src/services/hosted.rs`, `control/bin/src/inside.rs`, and `guest/init/src/services.rs`: zero-chunk unary calls omit the frame dispatch trigger, and `Hosted/WhoIs` surfaces a misleading `NoSuchCaller` error when address formatting mismatches.
- **Upstream action:** Filed [`boxd-sh/virtax#2706`](https://github.com/boxd-sh/virtax/issues/2706) with exact upstream source citations and reproduction details.
- **Fix:** Always send `&hostedpb.HostedCall{ Body: &hostedpb.HostedCall_Chunk{ Chunk: &hostedpb.HostedChunk{ Data: payload } } }` (marshalling field 2 as `0x12 0x00` even when `payload` is empty) prior to `CloseSend()`, unit-tested byte-for-byte in [`services/host/main_test.go`](../services/host/main_test.go).

## 7. Post-Fork Guest Identity & Userspace PRNG Cloning

- **Observed:** Memory-preserving CoW forks clone both the `vxpg-guest` Go daemon's heap variables (preserving the parent's `mch_...` ID) and PostgreSQL's userspace PRNG state (`pg_global_prng_state` and `pseudorandomfuncs.c` session `prng_state`). Additionally, `Configure(WHY_CONFIG_CHANGED)` immediately post-fork can still carry the Point's parent `machine` field.
- **Fix:** Query `169.254.169.254/identity` → `Hosted/WhoIs` with bounded retry inside both `HOOK_AFTER_START_FROM_POINT` and `Configure()`, and invoke `vxpg_bump_fork_epoch()` so `ExecutorStart_hook` and `ProcessUtility_hook` reseed every backend's userspace PRNG from `pg_strong_random()`.

## 8. Transient Disk-Release Contention After Hibernate or Live Move

- **Observed:** Calling `machine.capture`, `disk.copy`, or `image.point` immediately after a branch auto-hibernates or finishes `machine.move()` can transiently fail with `"another worker has not let the disk go yet"`.
- **Fix:** Wrapped capture, disk copy, point image creation, and tunnel dial paths in `withTransientRetry()` with bounded exponential backoff (`src/virtax.ts`).

## 9. Unprivileged `vxpg-host` Sandboxing (`CAP_BPF` / `smaps_rollup` / `/dev/virtax-control`)

- **Observed:** VirtaX runs `[[cluster.host_services]]` containers unprivileged (`virtax-vxpg-host`) in the host PID and network namespace without `CAP_BPF`, `CAP_NET_ADMIN`, or root access to `/dev/virtax-control` (`0600`) or `/proc/<vmm>/smaps_rollup`.
- **Fix:** Kept `vxpg-host` strictly unprivileged and privilege-separated kernel access into a small worker daemon (`services/ebpf/vxpg-tap-probe`) that owns `CAP_BPF` (CO-RE TCX ingress/egress + `tap_policy` map) and `/dev/virtax-control` ABI v2 reads, publishing read-only snapshots over `127.0.0.1:9464` + pinned `/sys/fs/bpf/vxpg_tap_stats` + atomic `/run/*.json` files. `vxpg-host` degrades cleanly (`attached: false` / `available: false`) whenever the worker probe is not deployed.

## 10. VirtaX TAP TCX Ingress `bpf_redirect` Short-Circuiting, Per-VM Attribution & Stateful Default-Deny Firewall

- **Observed:** When attaching `SEC("tcx/ingress")` to per-VM VirtaX TAPs (`virtax-x<hex>`) with `cilium/ebpf`'s default tail anchor, `vxpg_tcx_ingress` observed `0` packets (`totalPgTxBytes = 0`) and `TCX_DROP` never executed, while `vxpg_tcx_egress` observed all RX traffic (`totalPgRxBytes > 0`). Additionally, `virtax-vmm` processes in VirtaX `0.1.23`–`0.1.24` do not expose `mch_...` IDs in `/proc/<pid>/cmdline`, leaving procfs-only TAP attribution unable to isolate a single VM's TAP.
- **Root cause:** `virtax-worker` attaches its own TCX ingress dataplane program at VM creation time, which calls `bpf_redirect` (returning `TC_ACT_REDIRECT`) and short-circuits any TCX program chained after it.
- **Fix:**
  1. Attach both `vxpg_tcx_ingress` and `vxpg_tcx_egress` with `Anchor: link.Head()` in [`services/ebpf/main_linux.go`](../services/ebpf/main_linux.go) so our probe runs ahead of VirtaX's redirect program, excluding shared `virtax-net0` / `virtax-net-tun` / `vx-ing` plumbing via `IsVmTapInterface()`.
  2. Record `last_guest_ipv4` (`ip->saddr`) directly inside `tap_stats_t` on `tcx/ingress` and correlate it with VirtaX's native `Hosted/WhoIs` `(guestIp -> machineId)` mapping pushed via the authenticated host-admin listener (`:9465`), enabling deterministic **single-TAP per-VM enforcement** (`POST /tap-policy { machineId, mode: "pg-only" }`) without touching sibling VMs.
  3. **Upgraded to a Stateful Default-Deny TCX Firewall (`services/ebpf/vxpg_tap.bpf.c`):** In `pg-only` (`mode == 1`), `vxpg_tap.bpf.c` permits strictly L2 ARP, ICMPv6 Neighbor Discovery (`133–136`), verified `169.254.169.254:80` (which itself locks down all admin routes with `403` for guests, leaving only `/identity` and WhoIs-scoped `/event`), and replies matching an active **`pg_conntrack` (`BPF_MAP_TYPE_LRU_HASH`, 65,536 entries)** inbound `:5432` session populated on `tcx/egress` (plus opt-in `VXPG_POLICY_FLAG_ALLOW_OUTBOUND_PG` for standby `pg_receivewal` / `pg_basebackup`). It drops all non-TCP protocols (UDP/DNS/QUIC, ICMP), IPv4 fragments (`IP_MF` / non-zero offset, closing the `boxd-sh/virtax#2491` class) and IPv6 extension headers, IPv4 source-IP spoofing (`saddr != expected_guest_ipv4`), and unsolicited covert `sport == 5432` packets (`policyDroppedNonTcp`, `policyDroppedFrag`, `policyDroppedSpoof`, `policyDroppedConntrack` all live-proven in Exp M v2). Policy is pre-registered on the destination worker before cutover during `moveBranch()` and `failoverBranch()`, and cleared on the departed worker so reused per-network IPAM addresses (`10.64.0.2`) never inherit stale firewall rules.

## 11. Multi-Worker NVMe-oF TCP Pool Slab Sizing (64 GiB/Worker) & Nested `kvm_amd` vs `kvm_intel`

- **Observed:** On a 2-worker NVMe-oF TCP cluster backed by a `64 GiB` sparse volume, `worker-0` claimed the entire `64 GiB` pool slab and `worker-1` logged `WARN virtax_worker::room: the pool has no room left to hand out`. Additionally, nesting QEMU inside Azure GitHub Actions `ubuntu-26.04` runners depends on which CPU pool the runner receives: on `kvm_intel.nested=Y` with L1 host `nvmet_tcp`, our full 2-worker nested VirtaX `0.1.23` cluster bootstraps and passes `Exp L` (`2× move 669 ms med` + `1× failover 3.80 s`, `4/4` TLS writers, `amcheck=0`, `2× /dev/virtax-control` ABI v2) in **`4m50s`** (Run [`52129371585`](https://github.com/gifarz/vxpg/actions/runs/52129371585)); on `kvm_amd.nested=1` (`avic=N`), L3 nested SVM stalls inside `virtax-vmm` whereas single-node L1/L2 VirtaX runs fast on both Intel and AMD.
- **Fix:** Provision multi-worker NVMe-oF TCP pools at `>= 256 GiB` sparse (`truncate -s 256G`) with `buffered_io=1` hosted directly on the L1 runner (`192.168.100.1:4420`) to eliminate double-qcow2 I/O, run single-node L1 KVM CI automatically on every push to `main` (`.github/workflows/live-virtax.yml`), and trigger the 50-branch density and nested 2-worker jobs via `workflow_dispatch`.

## 12. Per-Network IPAM (`10.64.0.2`) & Single-NIC Topology for VM-to-VM `pg_basebackup` / `pg_receivewal`

- **Observed:** Every isolated VirtaX Network starts IPAM allocation at `10.64.0.2`. Hot-plugging a second ephemeral VirtaX Network NIC onto a branch VM whose `eth0` already holds `10.64.0.2` creates a local Linux routing collision on the `10.64.0.0/16` subnet.
- **Fix:** Both VM-to-VM binary `pg_basebackup` compaction (`compactBranch()`) and standby `pg_receivewal --synchronous` archiving (`enableSyncWal()`) attach the helper microVM directly to the branch's existing isolated VirtaX Network (`egress: false`, single NIC per VM), eliminating dual-NIC routing collisions while keeping all replication traffic inside the branch's private L2/L3 network.

## 13. Ext4 Delayed-Allocation NUL Padding on Cold Disk-Only PITR Boots from Warm Points

- **Observed:** When `failoverBranch()` cold-boots a replacement VM solely from `point.disks["boot"]` (`client.image.oci(bootDisk.id)`) to execute synchronous WAL archive recovery (`recovery.signal`), `postgresql.conf` had 38 trailing NUL (`\0`) bytes at line 849 — the exact length of `shared_preload_libraries = 'vxpg_cow'\n` appended by `initdb` hook `00-vxpg-cow.sh` without calling `fsync()`. Warm memory forks (`client.image.point(point)`) never noticed because the guest Linux page cache retained those 38 bytes in RAM, whereas cold disk-only boots replayed the ext4 metadata journal (updated `i_size`) against an un-flushed data block.
- **Fix:** Call `sync` in `extensions/vxpg_cow/00-vxpg-cow.sh`, `ensureTemplate()`, `enableSyncWal()`, and `syscall.Sync()` inside `vxpg-guest` after `CHECKPOINT` in both `PrepareCapture` and `HOOK_BEFORE_CAPTURE` (`services/guest/sync_linux.go`), plus defensively strip trailing NUL bytes from `postgresql.conf`, `pg_hba.conf`, and `postgresql.auto.conf` during PITR bootstrap so every Point boot disk is 100% crash-consistent even on cold disk-only recovery.
