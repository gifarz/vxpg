import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Client } from "virtax";
import { isSafeReadRetry, startProxy } from "../src/proxy.js";
import { reconcileCluster } from "../src/reconcile.js";
import { StateStore } from "../src/store.js";
import { compactBranch, disableSyncWal, enableSyncWal, failoverBranch, hibernateBranch, wakeBranch } from "../src/virtax.js";

function makeTwoWorkerMock(opts: { deadWorkerOnRearm?: string } = {}) {
  let seq = 1;
  const enc = new TextEncoder();
  const machines = new Map<
    string,
    {
      id: string;
      name: string;
      on: string;
      phase: string;
      devices: Array<{ kind: string; name: string; network?: string; ip?: string; egress?: boolean }>;
      labels?: Record<string, string>;
      tags?: string[];
    }
  >();
  const disks = new Map<string, { id: string; name: string; state: string }>();
  const points = new Map<string, { id: string; name: string; phase: string; disks: Record<string, string> }>();
  const execLog: Array<{ machineId: string; cmd: string }> = [];
  const createCmds: Array<{ name: string; cmd: string }> = [];
  let diskCopiesDuringFailover = 0;
  let trackingFailoverCopies = false;
  let worker0Health = "alive";

  machines.set("mch_primary", {
    id: "mch_primary",
    name: "vxpg-main",
    on: "worker-0",
    phase: "running",
    devices: [{ kind: "net", name: "eth0", network: "net_main", ip: "10.64.0.2", egress: false }],
    labels: { "vxpg.branch": "main" },
    tags: ["vxpg"],
  });
  disks.set("dsk_base", { id: "dsk_base", name: "vxpg-pg17-base", state: "ready" });

  const client = {
    node: {
      async list() {
        return [
          { name: "worker-0", kind: "worker", health: worker0Health, membership: "serving" },
          { name: "worker-1", kind: "worker", health: "alive", membership: "serving" },
        ];
      },
    },
    machine: {
      async get(id: string) {
        const m = machines.get(id);
        if (!m) throw new Error(`missing machine ${id}`);
        return m;
      },
      async list() {
        return Array.from(machines.values());
      },
      async capture(id: string, cfg?: { name?: string }) {
        const pid = `pnt_${seq++}`;
        const did = `dsk_pt_${seq++}`;
        disks.set(did, { id: did, name: `${pid}-boot`, state: "ready" });
        const pt = { id: pid, name: cfg?.name ?? pid, phase: "ready", disks: { boot: did } };
        points.set(pid, pt);
        return { arrived: pt, ...pt };
      },
      async create(cfg: {
        name: string;
        on?: string;
        command?: string[];
        devices?: Array<{ kind: string; name: string; network?: string; egress?: boolean }>;
        labels?: Record<string, string>;
        tags?: string[];
      }) {
        const id = `mch_${seq++}`;
        const ip = `10.64.0.${10 + seq}`;
        const devices = (cfg.devices ?? []).map((d) => (d.kind === "net" ? { ...d, ip } : d));
        const m = {
          id,
          name: cfg.name,
          on: cfg.on ?? "worker-1",
          phase: "running",
          devices,
          labels: cfg.labels,
          tags: cfg.tags,
        };
        machines.set(id, m);
        if (cfg.command) createCmds.push({ name: cfg.name, cmd: cfg.command.join(" ") });
        return { arrived: m, ...m };
      },
      async stop(id: string) {
        const m = machines.get(id);
        if (m) m.phase = "stopped";
        return { arrived: m };
      },
      async hibernate(id: string) {
        const m = machines.get(id);
        if (m) m.phase = "hibernated";
        return { arrived: m };
      },
      async wake(id: string) {
        const m = machines.get(id);
        if (m) m.phase = "running";
        return { arrived: m };
      },
      async remove(id: string) {
        machines.delete(id);
      },
      async exec(id: string, cmd: string[]) {
        const joined = cmd.join(" ");
        execLog.push({ machineId: id, cmd: joined });
        if (joined.includes("pg_promote(true, 30)")) {
          return { code: 0, output: enc.encode("t\n"), errors: new Uint8Array() };
        }
        if (joined.includes("pg_is_in_recovery()::text || '|' || pg_current_wal_lsn()")) {
          return { code: 0, output: enc.encode("false|0/2A000100\n"), errors: new Uint8Array() };
        }
        if (joined.includes("SELECT state FROM pg_stat_replication")) {
          return { code: 0, output: enc.encode("streaming\n"), errors: new Uint8Array() };
        }
        if (joined.includes("SELECT sync_state FROM pg_stat_replication")) {
          return { code: 0, output: enc.encode("sync\n"), errors: new Uint8Array() };
        }
        if (joined.includes("pg_database")) {
          return { code: 0, output: enc.encode("postgres\n"), errors: new Uint8Array() };
        }
        return { code: 0, output: enc.encode("0/29000000\n"), errors: new Uint8Array() };
      },
      device: {
        net(cfg: Record<string, unknown>) {
          return { kind: "net", ...cfg };
        },
        block(cfg: Record<string, unknown>) {
          return { kind: "block", ...cfg };
        },
      },
    },
    disk: {
      async create(cfg?: { name?: string }) {
        const id = `dsk_${seq++}`;
        const d = { id, name: cfg?.name ?? id, state: "ready" };
        disks.set(id, d);
        return d;
      },
      async copy(_src: string, cfg?: { name?: string }) {
        if (trackingFailoverCopies) diskCopiesDuringFailover++;
        const id = `dsk_cp_${seq++}`;
        const d = { id, name: cfg?.name ?? id, state: "ready" };
        disks.set(id, d);
        return d;
      },
      async list() {
        return Array.from(disks.values());
      },
      async remove(id: string) {
        disks.delete(id);
      },
    },
    image: {
      async oci(refOrDisk: string) {
        return { kind: "oci", disk: refOrDisk };
      },
      async point(pt: { id: string }, cfg?: { disk?: string }) {
        return { kind: "point", pointId: pt.id, disk: cfg?.disk };
      },
    },
    point: {
      async get(id: string) {
        const pt = points.get(id);
        if (!pt) throw new Error(`missing point ${id}`);
        return pt;
      },
      async list() {
        return Array.from(points.values());
      },
      async remove(id: string) {
        points.delete(id);
      },
    },
    network: {
      async create(cfg?: { name?: string }) {
        return { id: `net_${seq++}`, name: cfg?.name ?? "net" };
      },
      async list() {
        return [{ id: "net_main", name: "vxpg-main" }];
      },
      async members() {
        return Array.from(machines.values()).map((m) => ({
          machine: m.id,
          net: "eth0",
          ip: m.devices[0]?.ip ?? "10.64.0.2",
          mac: "52:54:00:00:00:01",
        }));
      },
      async remove() {},
    },
  } as unknown as Client;

  return {
    client,
    machines,
    execLog,
    createCmds,
    setTrackingFailoverCopies: (v: boolean) => {
      trackingFailoverCopies = v;
      if (v) diskCopiesDuringFailover = 0;
    },
    getDiskCopiesDuringFailover: () => diskCopiesDuringFailover,
    setWorker0Dead: () => {
      if (opts.deadWorkerOnRearm !== "none") worker0Health = "dead";
    },
  };
}

describe("Hot-standby RPO=0 failover, auto-rearm, reconcile protection, and bounded pg_hba markers", () => {
  const dirs: string[] = [];

  afterEach(() => {
    StateStore.closeAll();
    while (dirs.length > 0) {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  function makeStore(): StateStore {
    const dir = mkdtempSync(join(tmpdir(), "vxpg-rpo0-"));
    dirs.push(dir);
    const store = new StateStore(join(dir, "state.db"));
    const now = new Date().toISOString();
    store.setTemplate({
      networkId: "net_main",
      baseDiskId: "dsk_base",
      pointId: "pnt_tpl",
      pointDiskId: "dsk_base",
      image: "ghcr.io/gifarz/vxpg/pg17:latest",
      cpus: 1,
      memoryMiB: 512,
      password: "vxpg",
      pinned: true,
      guestServiceEnabled: false,
      createdAt: now,
      coldBootMs: 1000,
      captureMs: 200,
    });
    store.upsertBranch({
      name: "main",
      machineId: "mch_primary",
      networkId: "net_main",
      workerNode: "worker-0",
      parentBranch: null,
      sourcePointId: "pnt_tpl",
      cowDepth: 1,
      cpus: 1,
      memoryMiB: 512,
      autoHibernateSec: 0,
      createdAt: now,
      lastPhase: "running",
      lastActivityAt: now,
      password: "vxpg",
      guestServiceEnabled: false,
    });
    return store;
  }

  it("promotes hot synchronous standby in-place with zero disk copy, RPO=0, and auto-rearms onto alternate worker", async () => {
    const mock = makeTwoWorkerMock();
    const store = makeStore();

    const armed = await enableSyncWal(mock.client, store, "main");
    expect(armed.syncWal.mode).toBe("hot-standby");
    expect(armed.syncWal.walWorkerNode).toBe("worker-1");
    expect(armed.syncWal.walDiskId).toBeUndefined();
    expect(mock.createCmds.some((c) => c.cmd.includes("standby.signal") && c.cmd.includes("hot_standby = on"))).toBe(true);
    expect(mock.execLog.some((e) => e.cmd.includes("# BEGIN vxpg-sync-wal-repl") && e.cmd.includes("# END vxpg-sync-wal-repl"))).toBe(true);

    // Verify reconcileCluster does NOT treat the armed hot-standby VM as an orphan!
    const rec = await reconcileCluster(mock.client, store, { apply: false });
    expect(rec.findings.filter((f) => f.kind === "orphan-machine")).toHaveLength(0);

    // Fail over without autoRearm first to assert zero disk copies during hot-standby cutover.
    mock.setTrackingFailoverCopies(true);
    const fo1 = await failoverBranch(mock.client, store, "main", { autoRearm: false });
    expect(mock.getDiskCopiesDuringFailover()).toBe(0);
    expect(fo1.walReplayMode).toBe("hot-standby-sync-rpo0");
    expect(fo1.rpoSeconds).toBe(0);
    expect(fo1.newMachineId).toBe(armed.syncWal.walMachineId);
    expect(fo1.toWorker).toBe("worker-1");
    expect(mock.execLog.some((e) => e.machineId === armed.syncWal.walMachineId && e.cmd.includes("pg_promote(true, 30)"))).toBe(true);

    // Re-arm on worker-0, then fail over back to worker-0 WITH autoRearm: true!
    const armed2 = await enableSyncWal(mock.client, store, "main", { mode: "hot-standby" });
    expect(armed2.syncWal.walWorkerNode).toBe("worker-0");
    const fo2 = await failoverBranch(mock.client, store, "main", { autoRearm: true });
    expect(fo2.walReplayMode).toBe("hot-standby-sync-rpo0");
    expect(fo2.rpoSeconds).toBe(0);
    expect(fo2.toWorker).toBe("worker-0");
    expect(fo2.rearmed).toBe(true);
    expect(fo2.rearmStandbyWorker).toBe("worker-1");
    expect(store.requireBranch("main").syncWal?.mode).toBe("hot-standby");

    // disableSyncWal strips bounded markers cleanly.
    await disableSyncWal(mock.client, store, "main");
    expect(store.requireBranch("main").syncWal).toBeUndefined();
    expect(mock.execLog.some((e) => e.cmd.includes("/# BEGIN vxpg-sync-wal-repl/,/# END vxpg-sync-wal-repl/d"))).toBe(true);
  });

  it("defers autoRearm gracefully without failing cutover when the departed worker is still dead", async () => {
    const mock = makeTwoWorkerMock();
    const store = makeStore();

    await enableSyncWal(mock.client, store, "main", { mode: "hot-standby" });
    mock.setWorker0Dead();

    const fo = await failoverBranch(mock.client, store, "main", { autoRearm: true });
    expect(fo.walReplayMode).toBe("hot-standby-sync-rpo0");
    expect(fo.rpoSeconds).toBe(0);
    expect(fo.toWorker).toBe("worker-1");
    expect(fo.rearmed).toBe(false);
    expect(fo.rearmDeferredReason).toMatch(/no alternate healthy worker/i);
  });

  it("uses bounded # BEGIN / # END pg_hba markers in compactBranch instead of deleting to EOF", async () => {
    const mock = makeTwoWorkerMock();
    const store = makeStore();

    await compactBranch(mock.client, store, "main", { captureSafetyPoint: false });
    const hbaAdd = mock.execLog.find((e) => e.cmd.includes("vxpg-compact-repl"));
    expect(hbaAdd?.cmd).toContain("# BEGIN vxpg-compact-repl");
    expect(hbaAdd?.cmd).toContain("# END vxpg-compact-repl");

    const basebackupBoot = mock.createCmds.find((c) => c.cmd.includes("pg_basebackup"));
    expect(basebackupBoot?.cmd).toContain("/# BEGIN vxpg-compact-repl/,/# END vxpg-compact-repl/d");
    expect(basebackupBoot?.cmd).not.toContain("/vxpg-compact-repl/,$d");
    // Must preserve user postgresql.conf / postgresql.auto.conf GUCs (never overwrite with hardcoded CLI flags).
    expect(basebackupBoot?.cmd).not.toContain("-c shared_buffers=128MB");
    expect(basebackupBoot?.cmd).not.toContain("-c max_connections=100");
  });

  it("coordinates hot-standby hibernate and wake in lockstep with the primary branch", async () => {
    const mock = makeTwoWorkerMock();
    const store = makeStore();

    const armed = await enableSyncWal(mock.client, store, "main", { mode: "hot-standby" });
    // Verify fast-failover standby tuning GUCs & no hardcoded shared_buffers overwrite
    const stbyBoot = mock.createCmds.find((c) => c.cmd.includes("standby.signal"));
    expect(stbyBoot?.cmd).toContain("wal_retrieve_retry_interval = '50ms'");
    expect(stbyBoot?.cmd).toContain("wal_receiver_timeout = '30s'");
    expect(stbyBoot?.cmd).toContain("connect_timeout=2");
    expect(stbyBoot?.cmd).not.toContain("-c shared_buffers=128MB");

    await hibernateBranch(mock.client, store, "main");
    expect(mock.machines.get("mch_primary")?.phase).toBe("hibernated");
    expect(mock.machines.get(armed.syncWal.walMachineId)?.phase).toBe("hibernated");

    await wakeBranch(mock.client, store, "main");
    expect(mock.machines.get("mch_primary")?.phase).toBe("running");
    expect(mock.machines.get(armed.syncWal.walMachineId)?.phase).toBe("running");
  });

  it("autonomously detects primary death inside startProxy and promotes hot standby with zero manual CLI calls", async () => {
    const mock = makeTwoWorkerMock();
    const store = makeStore();

    const armed = await enableSyncWal(mock.client, store, "main", { mode: "hot-standby" });
    const proxy = await startProxy({
      client: mock.client,
      store,
      pgPort: 0,
      uiPort: 0,
      reaperIntervalMs: 60_000,
      autoFailover: { enabled: true, probeIntervalMs: 150, failureThreshold: 1, autoRearm: true },
    });

    try {
      // Simulate sudden primary VMM kill -9 (primary transitions to stopped; zero manual failoverBranch() calls!).
      mock.machines.get("mch_primary")!.phase = "stopped";
      const rec = await proxy.waitForAutonomousFailover("main", 0, 5000);

      expect(rec.branch).toBe("main");
      expect(rec.trigger).toBe("health-probe");
      expect(rec.detectionMs).toBeDefined();
      expect(rec.detectionMs!).toBeLessThan(2000);
      expect(rec.detectedAtMs).toBeDefined();
      expect(rec.rpoSeconds).toBe(0);
      expect(rec.walReplayMode).toBe("hot-standby-sync-rpo0");
      expect(rec.newMachineId).toBe(armed.syncWal.walMachineId);
      expect(rec.toWorker).toBe("worker-1");
      expect(rec.rearmed).toBe(true);
      expect(rec.rearmStandbyWorker).toBe("worker-0");
      expect(proxy.getMetrics().totalAutonomousFailovers).toBe(1);
    } finally {
      await proxy.close();
    }
  });

  it("classifies read-only queries safely for mid-flight failover replay while rejecting writes and side-effectful SQL", () => {
    expect(isSafeReadRetry("SELECT count(*) FROM accounts;")).toBe(true);
    expect(isSafeReadRetry("WITH x AS (SELECT 1) SELECT * FROM x")).toBe(true);
    expect(isSafeReadRetry("SHOW TimeZone;")).toBe(true);
    expect(isSafeReadRetry("EXPLAIN SELECT * FROM accounts;")).toBe(true);
    expect(isSafeReadRetry("SELECT * FROM accounts FOR UPDATE;")).toBe(false);
    expect(isSafeReadRetry("EXPLAIN (ANALYZE) SELECT * FROM accounts;")).toBe(false);
    expect(isSafeReadRetry("SELECT nextval('orders_id_seq');")).toBe(false);
    expect(isSafeReadRetry("INSERT INTO orders VALUES (1);")).toBe(false);
    expect(isSafeReadRetry("BEGIN; SELECT 1;")).toBe(false);
    expect(isSafeReadRetry("UPDATE accounts SET balance = balance - 1 WHERE id = 1;")).toBe(false);
  });
});
