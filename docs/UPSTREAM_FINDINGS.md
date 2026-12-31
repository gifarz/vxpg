# Upstream `virtax` Findings, Kernel Mechanics & Engineering Notes

During the design, implementation, and live multi-environment testing of `vxpg` on unmodified stock `virtax` (`0.1.17`–`0.1.27`, rules `15`) across GitHub Actions L1 KVM (`7.0.0-1024-azure`), nested 2-worker NVMe-oF TCP (`6.17`/`7.0`), and `boxd` cloud VMs, we documented fifteen concrete `virtax` kernel, hypervisor, and PostgreSQL CoW mechanics.

---

## 1. Boxd Cloud Guest Kernel Missing `virtax` Host Module Prerequisites ([`boxd-sh/virtax#2049`](https://github.com/boxd-sh/virtax/issues/2049))

- **Observed:** On `boxd` cloud machines upgraded to loadable-module kernel `6.18.0-boxd1`, `virtax_host.ko` DKMS failed to build/load because the kernel config lacked `CONFIG_MAPPING_DIRTY_HELPERS`, `CONFIG_VHOST_NET`, and `CONFIG_VHOST_VSOCK`.
- **Upstream status:** Filed [`boxd-sh/virtax#2049`](https://github.com/boxd-sh/virtax/issues/2049). Maintainers confirmed all three missing configs and closed the issue `not_planned` for that guest kernel track.
- **Workaround / Verification:** Used Ubuntu 24.04 HWE (`6.17`) and Ubuntu 26.04 (`7.0.0-1024-azure`) KVM hosts with `CONFIG_MAPPING_DIRTY_HELPERS=y` and `CONFIG_NET_TCX=y`, plus free public GitHub Actions `ubuntu-26.04` L1 KVM CI (`.github/workflows/live-virtax.yml`).

## 2. `virtax_host.ko` 4 KiB CoW Page Amplification from PostgreSQL MVCC Hint Bits

- **Observed:** Profiling `/proc/<vmm_pid>/smaps_rollup`, `minflt`, `/proc/self/pagemap` bit-55 soft-dirty, and PostgreSQL `EXPLAIN (ANALYZE, BUFFERS)` revealed that a 100% read-only `SELECT` on a CoW-forked PostgreSQL 17 microVM dirtied `5,715/5,715` heap pages in `shared_buffers` and faulted `+48.75–52.16 MiB` of `Private_Dirty` RAM per fork.
- **Root cause:** `virtax` shares guest RAM across forks as write-protected 4 KiB CoW pages in `/dev/virtax-memory`. Recently committed PostgreSQL tuples lack `HEAP_XMIN_COMMITTED` hint bits until their first scan; every forked VM independently mutates those 2 bits inside `shared_buffers`, triggering kernel CoW copy-ups across every 8 KiB Postgres page.
- **Fix:** Built native PostgreSQL 17 C extension [`extensions/vxpg_cow/vxpg_cow.c`](../extensions/vxpg_cow/vxpg_cow.c) (`vxpg_scrub_shared_buffers()`) which flushes commit WAL once, keys heap relations by full `RelFileLocator`, pins resident buffers atomically under `BufMappingPartitionLock` (`vxpg_pin_if_resident()`, guaranteeing `0` disk reads under memory pressure), settles heap hint bits via `HeapTupleSatisfiesVisibility()`, sets `PD_ALL_VISIBLE` + `VISIBILITYMAP_ALL_VISIBLE`, and updates `pg_class.relallvisible` in-place via `systable_inplace_update_begin/finish()` so forked branches get natural `Index Only Scan` (`Heap Fetches: 0`) **without `VACUUM` and without `ANALYZE`** — verified with `data_checksums=on` (`FPI_FOR_HINT`), `/proc/self/pagemap` (`0` soft-dirty `BufferBlocks` pages vs `36` `BufferDescriptors` pages in PG 17.12 Linux 7.0 CI), and `pg_amcheck` = `0` corruptions.

## 3. `virtax_host.ko` Hard 64-Layer CoW Depth Limit (`MOST_LAYERS = 64`) & `/dev/virtax-control` ABI v2

- **Observed:** `worker/kernel/src/abi.rs` enforces `pub const MOST_LAYERS: usize = 64;` (returning `Unencodable::Deep` once a memory/disk backing chain exceeds 64 layers). Additionally, `/dev/virtax-control` is created with `mode = 0600` (`root:root`), `REGIONS` (`_IOWR('x', 16, 40)`) returns `Listed.held` / `Listed.away` in **4 KiB pages** (`entry.held * PAGE` in `worker/kernel/src/control.rs`, whereas `HELD` returns bytes), and `HOLDS` (`_IOWR('x', 8, 96)`) returns `-ENOSPC` with the required run count when the caller's buffer is too small.
- **Fix:**
  - Implemented exact ABI v2 Go ioctl bindings ([`services/ebpf/virtax_control_linux.go`](../services/ebpf/virtax_control_linux.go)) matching `boxd-sh/virtax` struct sizes (`40`, `224`, `40`, `16`, `96` bytes) with `ENOSPC` retry on `HOLDS`, `ENOTTY` fallback for ABI v1, and exact `PAGE` (`4096`) scaling on `Listed`.
  - Tracked `cowDepth` per branch and Point in SQLite WAL, added a depth-60 compaction guard + zero-downtime `vxpg compact <branch>` (streaming binary VM-to-VM `pg_basebackup -Fp -Xs` onto a fresh depth-1 base disk while preserving user `postgresql.conf`/`postgresql.auto.conf` GUCs, roles, GRANTs, multi-DB, and open TLS Extended Query clients), and verified live depth `58 → 1 → 65` compaction on `virtax 0.1.27` (`29 → 4` kernel layers, `work_mem=17MB` preserved).

## 4. `image.point()` (`FromPoint`) `egress: false` Device Spec (`boxd-sh/virtax#2174`)

- **Observed:** On `virtax 0.1.21`, forking or rolling back a branch created on an isolated `egress: false` network re-enabled outbound egress if the `FromPoint` `machine.create()` call omitted `egress: false` on its network device specification.
- **Upstream status:** Reported by `@shiran-yu` and fixed upstream in `virtax 0.1.22` (rules 11) via [`boxd-sh/virtax#2174`](https://github.com/boxd-sh/virtax/issues/2174); regression-guarded in `vxpg`.
- **Compatibility safeguard:** `vxpg` continues to pass `egress: false` explicitly on every `create`, `fork`, `rollback`, `failover`, and `compact` call so `0.1.21` clusters remain protected, verified live in Experiment J (with a positive `nc -z 127.0.0.1 5432` control).

## 5. 5-Second `HOOK_BEFORE_CAPTURE` Deadline vs Heavy PostgreSQL `CHECKPOINT`

- **Observed:** Under sustained write load (80k–150k+ dirty rows), running a synchronous `CHECKPOINT` inside `virtax`'s `HOOK_BEFORE_CAPTURE` routinely hit `virtax` init's 5-second per-hook deadline (and our 3.5 s internal cap), forcing aborted flushes.
- **Fix:** Split capture into LSN-aware two-phase capture: `/vxpg.Guest/PrepareCapture` runs `vxpg_scrub_shared_buffers()` + `CHECKPOINT` outside the hook window and records `preparedLSN`; `HOOK_BEFORE_CAPTURE` checks `pg_wal_lsn_diff(pg_current_wal_lsn(), preparedLSN)` and skips redundant flushing when `walDelta == 0` (cutting in-hook time to `13–35 ms` while keeping heavy checkpoints uncancelled).

## 6. Unary `Hosted.Call` / `Inside.Call` Zero-Chunk Framing ([`boxd-sh/virtax#2706`](https://github.com/boxd-sh/virtax/issues/2706))

- **Observed:** Calling zero-argument guest gRPC methods (`/vxpg.Guest/Status`) from `vxpg-host` over `virtax-worker`'s bidirectional `Hosted/Call` stream hung if `CloseSend()` was invoked immediately after `HostedStart` without sending a `HostedChunk`.
- **Upstream status:** Filed [`boxd-sh/virtax#2706`](https://github.com/boxd-sh/virtax/issues/2706). `laurci` closed it with an upstream documentation clarification ("Nothing changes in how calls behave"; callers must send at least one `HostedChunk` before closing the stream).
- **Fix:** Always send `&hostedpb.HostedCall{ Body: &hostedpb.HostedCall_Chunk{ Chunk: &hostedpb.HostedChunk{ Data: payload } } }` (marshalling field 2 as `0x12 0x00` even when `payload` is empty) prior to `CloseSend()`, unit-tested byte-for-byte in [`services/host/main_test.go`](../services/host/main_test.go).

## 7. Post-Fork Guest Identity, Auth-Time SCRAM/TLS Nonce Collisions & Userspace PRNG Cloning

- **Observed:** Memory-preserving CoW forks clone both the `vxpg-guest` Go daemon's heap variables (retaining the parent's `mch_...` ID) and PostgreSQL's userspace PRNG state (`pg_global_prng_state`, session `prng_state`, and OpenSSL DRBG). Worse, because cloned Linux guests share `last_pid`, the first client connecting to Fork A and Fork B spawns a backend with the same PID and generates TLS `ServerHello.random` / SCRAM-SHA-256 nonces **before** any SQL hook (`ExecutorStart_hook` / `post_parse_analyze_hook`) runs.
- **Fix:**
  1. `vxpg-guest` queries `169.254.169.254/identity` → `Hosted/WhoIs` with bounded retry inside both `HOOK_AFTER_START_FROM_POINT` and `Configure()`.
  2. `vxpg_cow.so` maps a lock-free 4 KiB page at `/dev/shm/vxpg_fork_epoch` (`MAP_SHARED`) and registers `pthread_atfork(NULL, NULL, vxpg_atfork_child)` plus `ClientAuthentication_hook`. As the very first line of `HOOK_AFTER_START_FROM_POINT` (`< 10 µs`), `vxpg-guest` increments the mmap epoch before any client connects; every forked Postgres backend immediately reseeds `pg_global_prng_state` and OpenSSL (`SYS_getrandom -> RAND_add/RAND_poll`) inside `vxpg_atfork_child()` before SCRAM/TLS handshake bytes are emitted (`24` atfork reseeds, `10/10` cross-fork SCRAM nonces with `0` collisions on live `virtax 0.1.27`).

## 8. Transient Disk-Release Contention After Hibernate or Live Move

- **Observed:** Calling `machine.capture`, `disk.copy`, or `image.point` immediately after a branch auto-hibernates or finishes `machine.move()` can transiently fail with `"another worker has not let the disk go yet"`.
- **Fix:** Wrapped capture, disk copy, point image creation, and tunnel dial paths in `withTransientRetry()` with bounded exponential backoff (`src/virtax.ts`).

## 9. Unprivileged `vxpg-host` Sandboxing (`CAP_BPF` / `smaps_rollup` / `/dev/virtax-control`)

- **Observed:** `virtax` runs `[[cluster.host_services]]` containers unprivileged (`virtax-vxpg-host`) in the host PID and network namespace without `CAP_BPF`, `CAP_NET_ADMIN`, or root access to `/dev/virtax-control` (`0600`) or `/proc/<vmm>/smaps_rollup`.
- **Fix:** Kept `vxpg-host` strictly unprivileged and privilege-separated kernel access into a small worker daemon (`services/ebpf/vxpg-tap-probe`) that owns `CAP_BPF` (CO-RE TCX ingress/egress + `tap_policy` + `hibernated_conns` ringbuf gate) and `/dev/virtax-control` ABI v2 reads, publishing read-only snapshots over `127.0.0.1:9464` + pinned `/sys/fs/bpf/vxpg_tap_stats` + atomic `/run/*.json` files. `vxpg-host` degrades cleanly (`attached: false` / `available: false`) whenever the worker probe is not deployed.

## 10. `virtax` TAP TCX Ingress `bpf_redirect` Short-Circuiting, Netlink `0 ms` Attach & Stateful Default-Deny Firewall

- **Observed:** When attaching `SEC("tcx/ingress")` to per-VM `virtax` TAPs (`virtax-x<hex>`) with `cilium/ebpf`'s default tail anchor, `vxpg_tcx_ingress` observed `0` packets (`totalPgTxBytes = 0`) and `TCX_DROP` never executed because `virtax-worker`'s own TCX ingress program calls `bpf_redirect` (`TC_ACT_REDIRECT`). Additionally, polling `/sys/class/net` every 250 ms left a 250 ms unprotected window on new TAP creation.
- **Fix:**
  1. Attach both `vxpg_tcx_ingress` and `vxpg_tcx_egress` at `Anchor: link.Head()` triggered synchronously by a Linux `NETLINK_ROUTE` (`RTMGRP_LINK` `RTM_NEWLINK`/`RTM_DELLINK`) watcher ([`services/ebpf/netlink_linux.go`](../services/ebpf/netlink_linux.go)), closing the polling race (`777` events handled, `70` live Netlink attachments in CI).
  2. Correlate `last_guest_ipv4` recorded on `tcx/ingress` with `Hosted/WhoIs` `(guestIp -> machineId)` over the authenticated host-admin listener (`:9465`), enabling deterministic single-TAP per-VM policy enforcement without affecting sibling VMs.
  3. **Stateful Default-Deny Firewall (`services/ebpf/vxpg_tap.bpf.c`):** In `pg-only` (`mode == 1`), permits strictly L2 ARP, ICMPv6 Neighbor Discovery (`133–136`), verified `169.254.169.254:80` (where all admin routes return `403` to guests), and replies matching an active `pg_conntrack` (`BPF_MAP_TYPE_LRU_HASH`, 65,536 entries) inbound `:5432` session (plus opt-in `VXPG_POLICY_FLAG_ALLOW_OUTBOUND_PG` for standby replication). Drops UDP/ICMP, IPv4 fragments (`IP_MF`/offset, closing the `boxd-sh/virtax#2491` class), IPv6 extension headers, IPv4 AND IPv6 source-IP spoofing (`expected_guest_ipv4` + `expected_guest_ipv6`), and unsolicited covert `sport == 5432` packets. Policy is pre-applied on the target worker before cutover during `moveBranch()` and `failoverBranch()`, and cleared on departed workers.
  4. **Live-VM RFC 7323 Hibernated TCP Keepalive Offload + Zero-RTO `AF_PACKET` Replay (`vxpg_tcx_ingress` + `hibernated_servers`, `Exp O`):** Because `virtax` TAPs operate as L3 point-to-point links (destination MAC is `virtax`'s virtual router MAC, not the peer VM's MAC), `hibernated_servers` is keyed by `(server_ip, client_ifindex, server_port)` scoped strictly to peer client TAPs on the branch's isolated `virtax` network (`client.network.members()`), while `tap_mac` caches the server VM's guest MAC while awake (plus dual-stack IPv6 `hibernated_conns6`). While awake, `vxpg_tcx_ingress`/`egress` passively tracks `(snd_nxt, rcv_nxt, rcv_wnd)`. When `hibernateBranch()` hibernates a real `virtax` PG17 microVM (`326 ms`), `vxpg_tcx_ingress` echoes **`5/5` 66-byte RFC 7323 TCP Timestamp keepalive ACKs** (`[1,1,8,10, reply_tsval, cli_tsval]`, zero `bpf_skb_adjust_room`) directly in-kernel via `bpf_redirect()` across `5 s` while `phase == "hibernated"`. On SQL query arrival, eBPF captures the **`132 B` raw waking frame** via `bpf_skb_load_bytes` into `BPF_MAP_TYPE_RINGBUF` streamed over SSE to `startProxy()` (`9.37 ms` detect), wakes the VM via `wakeBranch()`, and injects the L2/IPv4-rewritten frame onto the woken PG17 TAP via `AF_PACKET` (`wakePacketsReplayed = 1`, **`478.77 ms` wake query** on exact same port **`48086 → 48086`**, zero proxy in TCP data path).

## 11. Multi-Worker NVMe-oF TCP Pool Slab Sizing (64 GiB/Worker) & Nested `kvm_amd` vs `kvm_intel`

- **Observed:** On a 2-worker NVMe-oF TCP cluster backed by a `64 GiB` sparse volume, `worker-0` claimed the entire `64 GiB` pool slab and `worker-1` logged `WARN virtax_worker::room: the pool has no room left to hand out`.
- **Fix:** Provision multi-worker NVMe-oF TCP pools at `>= 256 GiB` sparse (`truncate -s 256G`) with `buffered_io=1` hosted directly on the L1 runner (`192.168.100.1:4420`) to eliminate double-qcow2 I/O. All 3 jobs in `.github/workflows/live-virtax.yml` run automatically on `ubuntu-26.04` KVM runners (Run [`52723810954`](https://github.com/gifarz/vxpg/actions/runs/52723810954) 3/3 GREEN in `9m 51s` on stock `virtax 0.1.27`, `rules 15`).

## 12. Per-Network IPAM (`10.64.0.2`) & Single-NIC Topology for VM-to-VM `pg_basebackup` / Hot-Standby Replication

- **Observed:** Every isolated `virtax` Network starts IPAM allocation at `10.64.0.2`. Hot-plugging a second ephemeral network NIC onto a branch VM whose `eth0` already holds `10.64.0.2` creates a local Linux routing collision on `10.64.0.0/16`.
- **Fix:** Both VM-to-VM binary `pg_basebackup` compaction (`compactBranch()`) and hot-standby / `pg_receivewal --synchronous` replication (`enableSyncWal()`) attach the helper microVM directly to the branch's existing isolated `virtax` Network (`egress: false`, single NIC per VM).

## 13. Ext4 Delayed-Allocation NUL Padding on Cold Disk-Only PITR Boots from Warm Points

- **Observed:** When `failoverBranch()` cold-booted a replacement VM solely from `point.disks["boot"]` (`client.image.oci(bootDisk.id)`) for WAL archive recovery, `postgresql.conf` had 38 trailing NUL (`\0`) bytes — the exact length of `shared_preload_libraries = 'vxpg_cow'\n` appended without `fsync()`. Warm memory forks never noticed because guest page cache held those bytes in RAM.
- **Fix:** Call `sync` in `extensions/vxpg_cow/00-vxpg-cow.sh`, `ensureTemplate()`, `enableSyncWal()`, and `syscall.Sync()` inside `vxpg-guest` after `CHECKPOINT` (`services/guest/sync_linux.go`), plus defensively strip trailing NUL bytes during PITR bootstrap.

## 14. `virtax 0.1.26–0.1.27` `put_away` FIEMAP `Prepared::Kept` & Live `1,792 MiB` Eviction Paging

- **Observed:** Starting in `virtax 0.1.26` (`worker/bin/src/away.rs`), `away::prepared()` rejects `tmpfs`/`ramfs` (`#2940`) and zero-writes every unwritten FIEMAP extent of the `put_away` file on first worker start (`Remade::Unwritten` rejects `fallocate`-only files). On a `25 GiB` `put_away` file (`keep = 1850MiB`, `keep + size >= 25.0 GiB` placement check under rules 14/15), sequential zeroing during startup exceeded `virtax-install`'s 120-second worker-health timeout on Azure Standard SSDs.
- **Fix:** Pre-zero `/var/lib/virtax/put-away` (`dd if=/dev/zero ... conv=fsync`) before `virtax-install up` so `away::prepared()` detects 100% written FIEMAP extents (`Prepared::Kept` in `< 10 ms`). With `keep = 1850MiB` + `size = 25GiB` + `overcommit = 2.0` on `virtax 0.1.27` (`rules 15`, Run `52723810954`), 50 live `512 MiB` PG17 branches (`25.6 GiB` virtual on `15 GiB` RAM) booted in `18.88 s`, passed `50/50` verified full table scans, held `1,820.96 MiB` in RAM (`14.06×` RAM dedup, `92.9%` RAM saved), and genuinely paged **`1,791.75 MiB`** (`heldPutAwayMiB`) through `/var/lib/virtax/put-away`.

## 15. Real Mid-Write OS `kill -9 virtax-vmm` Phase Transition & Sub-Second Autonomous Failover

- **Observed:** When `virtax-vmm` receives OS `SIGKILL` (`kill -9`) on a live worker, `virtax-worker` reaps the child, logs `WARN: the machine's vmm ended by a fault while it ran: it is stopped, and says why ... (SIGKILL)`, tears down the TAP and memory layers, and updates Raft phase. Waiting purely for Raft phase can lag brief network/storage cleanup, and a guest-side `postmaster` crash leaves `phase == "running"`.
- **Fix:** `startProxy({ autoFailover: { enabled: true } })` runs a dedicated autonomous failover supervisor probing both `client.machine.get()` / worker health AND a live PostgreSQL 8-byte `SSLRequest` tunnel check on `:5432`, keeping a pre-warmed authenticated standby promoter socket (`0 ms` dial), detecting failure in **`10–32 ms`** and triggering zero-manual-intervention in-place hot-standby promotion (`pg_promote(true, 30)`, **`680 ms` median (`621–706 ms`)** on `virtax 0.1.27` `rules 15` Run `52723810954` with `1–7 ms` proxy overhead above PG17's own `590–699 ms` promotion) + automatic standby re-arming (`12.9–13.1 s`, `3/3` mid-write real `kill -9 virtax-vmm` kills survived live under 4 active concurrent TLS writers, `191/191` post-Point commits survived, `0` lost, `0` dropped TLS sessions). Filed upstream per `boxd-sh/virtax` `CONTRIBUTING.md` ("Issues, not pull requests") and **fixed in [`virtax 0.1.28`](https://github.com/boxd-sh/virtax/releases/tag/v0.1.28)**: [`boxd-sh/virtax#3077`](https://github.com/boxd-sh/virtax/issues/3077) (`abi.rs`/`abi.zig` `Listed.held`/`away` 4 KiB page units — noting per `laurci` that `/dev/virtax-control` is the worker's internal ABI-versioned interface) and [`boxd-sh/virtax#3078`](https://github.com/boxd-sh/virtax/issues/3078) (`put_away` upfront `why` logging, `virtax-install up` waiting on active zero-fill with 60 s stall timeout, and operator docs).
