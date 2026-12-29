import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Client } from "virtax";
import { reconcileCluster } from "../src/reconcile.js";
import { StateStore } from "../src/store.js";

interface MockClusterState {
  machines: Map<string, { id: string; name: string; phase: string; labels?: Record<string, string>; tags?: string[] }>;
  points: Map<string, { id: string; name: string; phase: string; bootDiskId: string; disks: { boot: string } }>;
  disks: Map<string, { id: string; name: string; frozen: boolean; attachedTo?: string }>;
  networks: Map<string, { id: string; name: string }>;
  secretStores: Map<string, { id: string; name: string; secrets: Map<string, string> }>;
}

async function startStatefulMockCluster(): Promise<{
  url: string;
  state: MockClusterState;
  client: Client;
  close(): Promise<void>;
}> {
  const state: MockClusterState = {
    machines: new Map(),
    points: new Map(),
    disks: new Map(),
    networks: new Map(),
    secretStores: new Map(),
  };
  let seq = 1;

  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    const body = chunks.length > 0 ? (JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>) : {};
    const ok = (data: unknown) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };

    switch (req.url) {
      case "/machine/get": {
        const m = state.machines.get(String(body.id));
        if (!m) {
          res.writeHead(404);
          res.end("not found");
          return;
        }
        return ok(m);
      }
      case "/machine/list":
        return ok(Array.from(state.machines.values()));
      case "/machine/capture": {
        const id = `pnt_sigkill_${seq++}`;
        const bootDiskId = `dsk_pt_${seq++}`;
        const name = String(body.name ?? `vxpg-pt-${id}`);
        const pt = { id, name, phase: "ready", bootDiskId, disks: { boot: bootDiskId } };
        state.points.set(id, pt);
        return ok({ arrived: pt, ...pt });
      }
      case "/machine/create": {
        const id = `mch_sigkill_${seq++}`;
        const m = {
          id,
          name: String(body.name ?? id),
          phase: "running",
          labels: body.labels as Record<string, string> | undefined,
          tags: body.tags as string[] | undefined,
        };
        state.machines.set(id, m);
        return ok({ arrived: m, ...m });
      }
      case "/machine/hibernate": {
        const m = state.machines.get(String(body.id));
        if (m) m.phase = "hibernated";
        return ok({ arrived: m });
      }
      case "/machine/wake": {
        const m = state.machines.get(String(body.id));
        if (m) m.phase = "running";
        return ok({ arrived: m });
      }
      case "/machine/stop": {
        const m = state.machines.get(String(body.id));
        if (m) m.phase = "stopped";
        return ok({ arrived: m });
      }
      case "/machine/remove": {
        state.machines.delete(String(body.id));
        return ok({ removed: true });
      }
      case "/disk/copy": {
        const id = `dsk_copy_${seq++}`;
        const d = { id, name: String(body.name ?? id), frozen: false };
        state.disks.set(id, d);
        return ok(d);
      }
      case "/point/get": {
        const p = state.points.get(String(body.id));
        if (!p) {
          res.writeHead(404);
          res.end("not found");
          return;
        }
        return ok(p);
      }
      case "/point/list":
        return ok(Array.from(state.points.values()));
      case "/point/remove": {
        state.points.delete(String(body.id));
        return ok({ removed: true });
      }
      case "/network/create": {
        const id = `net_sigkill_${seq++}`;
        const n = { id, name: String(body.name ?? id) };
        state.networks.set(id, n);
        return ok(n);
      }
      case "/network/list":
        return ok(Array.from(state.networks.values()));
      case "/network/remove": {
        state.networks.delete(String(body.id));
        return ok({ removed: true });
      }
      case "/secret/listStores": {
        const want = body.name ? String(body.name) : "";
        const stores = Array.from(state.secretStores.values())
          .filter((s) => !want || s.name === want)
          .map((s) => ({ id: s.id, name: s.name }));
        return ok(stores);
      }
      case "/secret/createStore": {
        const id = `sst_sigkill_${seq++}`;
        const name = String(body.name ?? "vxpg-secrets");
        state.secretStores.set(id, { id, name, secrets: new Map() });
        return ok({ id, name });
      }
      case "/secret/set": {
        const st = state.secretStores.get(String(body.store));
        if (!st) {
          res.writeHead(404);
          res.end("store not found");
          return;
        }
        st.secrets.set(String(body.name), String(body.value ?? ""));
        return ok({ id: st.id, name: st.name });
      }
      case "/secret/list": {
        const st = state.secretStores.get(String(body.store));
        if (!st) return ok([]);
        return ok(Array.from(st.secrets.keys()).map((name) => ({ store: st.id, name })));
      }
      case "/secret/remove": {
        const st = state.secretStores.get(String(body.store));
        if (st) st.secrets.delete(String(body.name));
        return ok({ removed: true });
      }
      default:
        res.writeHead(404);
        res.end("unknown");
    }
  });

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  const url = `http://127.0.0.1:${port}`;

  const client = {
    machine: {
      async list() {
        return Array.from(state.machines.values());
      },
      async stop(id: string) {
        const m = state.machines.get(id);
        if (m) m.phase = "stopped";
      },
      async remove(id: string) {
        state.machines.delete(id);
      },
    },
    disk: {
      async list() {
        return Array.from(state.disks.values()).filter((d) => !d.attachedTo);
      },
      async remove(id: string) {
        state.disks.delete(id);
      },
    },
    point: {
      async list() {
        return Array.from(state.points.values());
      },
      async remove(id: string) {
        state.points.delete(id);
      },
    },
    network: {
      async list() {
        return Array.from(state.networks.values());
      },
      async remove(id: string) {
        state.networks.delete(id);
      },
    },
    secret: {
      async listStores(opts?: { name?: string }) {
        return Array.from(state.secretStores.values())
          .filter((s) => !opts?.name || s.name === opts.name)
          .map((s) => ({ id: s.id, name: s.name }));
      },
      async list(storeId: string) {
        const st = state.secretStores.get(storeId);
        if (!st) return [];
        return Array.from(st.secrets.keys()).map((name) => ({ store: storeId, name }));
      },
      async remove(ref: { store: string; name: string }) {
        state.secretStores.get(ref.store)?.secrets.delete(ref.name);
      },
    },
  } as unknown as Client;

  return {
    url,
    state,
    client,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

function runWorkerAndSigkillAt(
  dbPath: string,
  apiUrl: string,
  opKind: "fork" | "fork-rotate" | "promote" | "rollback",
  crashAtStep: string,
): Promise<void> {
  const workerPath = resolve("test/helpers/crash-worker.mjs");
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [workerPath, dbPath, apiUrl, opKind, crashAtStep], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    let killed = false;

    const timer = setTimeout(() => {
      if (!killed) {
        child.kill("SIGKILL");
        rejectPromise(new Error(`Timed out waiting for READY_FOR_SIGKILL:${crashAtStep}. stdout=${out} stderr=${err}`));
      }
    }, 25_000);

    child.stdout.on("data", (d: Buffer) => {
      out += d.toString("utf8");
      if (!killed && out.includes(`READY_FOR_SIGKILL:${crashAtStep}`)) {
        killed = true;
        // Real uncatchable OS-level hard kill (SIGKILL / TerminateProcess)
        child.kill("SIGKILL");
      }
    });
    child.stderr.on("data", (d: Buffer) => {
      err += d.toString("utf8");
    });
    child.on("close", () => {
      clearTimeout(timer);
      if (!killed) {
        rejectPromise(new Error(`Worker exited before SIGKILL at ${crashAtStep}. stdout=${out} stderr=${err}`));
        return;
      }
      resolvePromise();
    });
  });
}

describe("SQLite WAL Crash-Atomic Recovery under real OS SIGKILL", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    StateStore.closeAll();
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function setupClusterAndDb() {
    const dir = mkdtempSync(join(tmpdir(), "vxpg-sigkill-"));
    const dbPath = join(dir, "state.db");
    const cluster = await startStatefulMockCluster();
    cleanups.push(async () => {
      await cluster.close();
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
      } catch {
        // best-effort temp cleanup on Windows after SIGKILL
      }
    });

    cluster.state.machines.set("mch_main", {
      id: "mch_main",
      name: "vxpg-main",
      phase: "running",
      labels: { "vxpg.branch": "main" },
      tags: ["vxpg", "branch"],
    });
    cluster.state.machines.set("mch_release", {
      id: "mch_release",
      name: "vxpg-release",
      phase: "running",
      labels: { "vxpg.branch": "release" },
      tags: ["vxpg", "branch"],
    });

    const now = new Date().toISOString();
    const store = new StateStore(dbPath);
    store.upsertBranch({
      name: "main",
      machineId: "mch_main",
      networkId: "net_1",
      parentBranch: null,
      sourcePointId: null,
      cpus: 1,
      memoryMiB: 512,
      autoHibernateSec: 0,
      createdAt: now,
      lastPhase: "running",
      lastActivityAt: now,
      password: "vxpg",
      guestServiceEnabled: false,
    });
    store.upsertBranch({
      name: "release",
      machineId: "mch_release",
      networkId: "net_1",
      parentBranch: "main",
      sourcePointId: null,
      cpus: 1,
      memoryMiB: 512,
      autoHibernateSec: 0,
      createdAt: now,
      lastPhase: "running",
      lastActivityAt: now,
      password: "vxpg",
      guestServiceEnabled: false,
    });

    return { dbPath, cluster };
  }

  it("recovers cleanly with 0 leaked machines/points after SIGKILL mid-fork (after machine creation)", async () => {
    const { dbPath, cluster } = await setupClusterAndDb();

    await runWorkerAndSigkillAt(dbPath, cluster.url, "fork", "waiting-ready");

    // Cluster now has an orphaned child VM and an orphaned capture Point.
    expect(cluster.state.machines.size).toBe(3);

    const store = new StateStore(dbPath);
    expect(store.checkIntegrity()).toEqual({ ok: true, integrity: "ok", journalMode: "wal" });
    expect(store.listPendingOps()).toHaveLength(1);
    expect(store.listPendingOps()[0]!.step).toBe("waiting-ready");
    expect(store.getBranch("dev")).toBeUndefined();

    const report = await reconcileCluster(cluster.client, store, { apply: true });
    expect(report.summary.orphanMachines).toBe(1);
    expect(report.summary.pendingOps).toBe(1);
    expect(cluster.state.machines.size).toBe(2); // only mch_main + mch_release remain!
    expect(store.listPendingOps()).toHaveLength(0);

    // Second reconcile must be 100% clean.
    const verify = await reconcileCluster(cluster.client, store, { apply: false });
    expect(verify.findings).toHaveLength(0);
  });

  it("preserves original main untouched after SIGKILL mid-promote (after safety Point capture, before atomic swap)", async () => {
    const { dbPath, cluster } = await setupClusterAndDb();

    await runWorkerAndSigkillAt(dbPath, cluster.url, "promote", "safety-point-captured");

    const store = new StateStore(dbPath);
    expect(store.checkIntegrity()).toEqual({ ok: true, integrity: "ok", journalMode: "wal" });
    // Before the single ACID swap tx, main MUST still point to mch_main!
    expect(store.getBranch("main")?.machineId).toBe("mch_main");
    expect(store.getBranch("release")?.machineId).toBe("mch_release");
    expect(store.listPendingOps()).toHaveLength(1);
    expect(store.listPendingOps()[0]!.step).toBe("safety-point-captured");

    const report = await reconcileCluster(cluster.client, store, { apply: true });
    expect(report.summary.pendingOps).toBe(1);
    expect(store.listPendingOps()).toHaveLength(0);
    expect(cluster.state.machines.has("mch_main")).toBe(true);
    expect(cluster.state.machines.has("mch_release")).toBe(true);
  });

  it("commits route swap + archive atomically even when SIGKILL hits immediately after route-swapped", async () => {
    const { dbPath, cluster } = await setupClusterAndDb();

    await runWorkerAndSigkillAt(dbPath, cluster.url, "promote", "route-swapped");

    const store = new StateStore(dbPath);
    expect(store.checkIntegrity()).toEqual({ ok: true, integrity: "ok", journalMode: "wal" });
    // Single SQLite WAL transaction switched main -> mch_release AND archived old main atomically!
    expect(store.getBranch("main")?.machineId).toBe("mch_release");
    expect(store.getBranch("release")).toBeUndefined();
    const archived = store.listBranches().find((b) => b.name.startsWith("main-prev-"));
    expect(archived?.machineId).toBe("mch_main");
    expect(store.listPendingOps()).toHaveLength(1);

    // Reconcile clears the lingering pending op WITHOUT deleting either live VM!
    const report = await reconcileCluster(cluster.client, store, { apply: true });
    expect(report.summary.orphanMachines).toBe(0);
    expect(report.summary.pendingOps).toBe(1);
    expect(store.listPendingOps()).toHaveLength(0);
    expect(cluster.state.machines.has("mch_main")).toBe(true);
    expect(cluster.state.machines.has("mch_release")).toBe(true);
  });

  it("cleans up orphaned virtax Disks after SIGKILL between disk.copy and machine.create", async () => {
    const { dbPath, cluster } = await setupClusterAndDb();

    await runWorkerAndSigkillAt(dbPath, cluster.url, "fork", "creating-machine");

    // Disk was copied on the cluster before SIGKILL prevented machine.create.
    expect(cluster.state.disks.size).toBe(1);
    expect(cluster.state.machines.size).toBe(2);

    const store = new StateStore(dbPath);
    expect(store.checkIntegrity()).toEqual({ ok: true, integrity: "ok", journalMode: "wal" });
    expect(store.listPendingOps()).toHaveLength(1);
    expect(store.listPendingOps()[0]!.createdDiskIds).toHaveLength(1);

    const report = await reconcileCluster(cluster.client, store, { apply: true });
    expect(report.summary.orphanDisks).toBe(1);
    expect(report.summary.pendingOps).toBe(1);
    expect(cluster.state.disks.size).toBe(0); // Orphaned virtax Disk removed!
    expect(cluster.state.points.size).toBe(0); // Orphaned fork Point also removed!
    expect(store.listPoints()).toHaveLength(0);
    expect(store.listPendingOps()).toHaveLength(0);

    const verify = await reconcileCluster(cluster.client, store, { apply: false });
    expect(verify.findings).toHaveLength(0);
  });

  it("tracks rollbackBranch in pending_ops and cleans orphaned rollback disks after SIGKILL", async () => {
    const { dbPath, cluster } = await setupClusterAndDb();
    const targetPt = {
      id: "pnt_target",
      name: "vxpg-main-target",
      phase: "ready",
      bootDiskId: "dsk_target_boot",
      disks: { boot: "dsk_target_boot" },
    };
    cluster.state.points.set(targetPt.id, targetPt);

    const s0 = new StateStore(dbPath);
    s0.addPoint({
      id: targetPt.id,
      name: targetPt.name,
      branchName: "main",
      parentMachineId: "mch_main",
      bootDiskId: targetPt.bootDiskId,
      createdAt: new Date().toISOString(),
    });

    await runWorkerAndSigkillAt(dbPath, cluster.url, "rollback", "creating-machine");

    expect(cluster.state.disks.size).toBe(1);
    const store = new StateStore(dbPath);
    expect(store.checkIntegrity()).toEqual({ ok: true, integrity: "ok", journalMode: "wal" });
    // Original main route MUST stay intact on mch_main!
    expect(store.getBranch("main")?.machineId).toBe("mch_main");
    expect(store.listPendingOps()).toHaveLength(1);
    expect(store.listPendingOps()[0]!.kind).toBe("rollback");
    expect(store.listPendingOps()[0]!.createdDiskIds).toHaveLength(1);

    const report = await reconcileCluster(cluster.client, store, { apply: true });
    expect(report.summary.orphanDisks).toBe(1);
    expect(report.summary.pendingOps).toBe(1);
    expect(cluster.state.disks.size).toBe(0);
    expect(store.listPendingOps()).toHaveLength(0);
    expect(store.getBranch("main")?.machineId).toBe("mch_main");
  });

  it("cleans orphaned virtax Secret Store entries (branch_* and vxpg_pw_*) after SIGKILL mid-fork with password rotation", async () => {
    const { dbPath, cluster } = await setupClusterAndDb();

    await runWorkerAndSigkillAt(dbPath, cluster.url, "fork-rotate", "rotating-secret");

    // Secret store was created and populated with the rotated branch password before SIGKILL.
    const totalSecretsBefore = Array.from(cluster.state.secretStores.values()).reduce(
      (acc, st) => acc + st.secrets.size,
      0,
    );
    expect(totalSecretsBefore).toBe(1);
    expect(cluster.state.machines.size).toBe(3);

    const store = new StateStore(dbPath);
    expect(store.checkIntegrity()).toEqual({ ok: true, integrity: "ok", journalMode: "wal" });
    expect(store.listPendingOps()[0]?.createdSecretRefs).toHaveLength(1);

    const report = await reconcileCluster(cluster.client, store, { apply: true });
    expect(report.summary.orphanSecrets).toBe(1);
    expect(report.summary.orphanMachines).toBe(1);
    expect(report.summary.pendingOps).toBe(1);

    const totalSecretsAfter = Array.from(cluster.state.secretStores.values()).reduce(
      (acc, st) => acc + st.secrets.size,
      0,
    );
    expect(totalSecretsAfter).toBe(0);
    expect(cluster.state.machines.size).toBe(2);
    expect(cluster.state.disks.size).toBe(0);
    expect(cluster.state.points.size).toBe(0);
    expect(cluster.state.networks.size).toBe(0);
    expect(store.listPendingOps()).toHaveLength(0);
  });

  it("survives an adversarial 10-kill OS SIGKILL chaos matrix across fork, promote, and rollback with zero leaked resources", async () => {
    const scenarios: Array<{
      label: string;
      opKind: "fork" | "fork-rotate" | "promote" | "rollback";
      step: string;
      expectMainSwapped: boolean;
    }> = [
      { label: "fork@copying-disk", opKind: "fork", step: "copying-disk", expectMainSwapped: false },
      { label: "fork@creating-machine", opKind: "fork", step: "creating-machine", expectMainSwapped: false },
      { label: "fork@waiting-ready", opKind: "fork", step: "waiting-ready", expectMainSwapped: false },
      { label: "fork-rotate@rotating-secret", opKind: "fork-rotate", step: "rotating-secret", expectMainSwapped: false },
      { label: "promote@safety-point-captured", opKind: "promote", step: "safety-point-captured", expectMainSwapped: false },
      { label: "promote@route-swapped", opKind: "promote", step: "route-swapped", expectMainSwapped: true },
      { label: "rollback@safety-point-captured", opKind: "rollback", step: "safety-point-captured", expectMainSwapped: false },
      { label: "rollback@creating-machine", opKind: "rollback", step: "creating-machine", expectMainSwapped: false },
      { label: "rollback@configuring-replacement", opKind: "rollback", step: "configuring-replacement", expectMainSwapped: false },
      { label: "rollback@route-swapped", opKind: "rollback", step: "route-swapped", expectMainSwapped: true },
    ];

    const runOne = async (sc: (typeof scenarios)[number]) => {
      const { dbPath, cluster } = await setupClusterAndDb();
      if (sc.opKind === "rollback") {
        const targetPt = {
          id: "pnt_target",
          name: "vxpg-main-target",
          phase: "ready",
          bootDiskId: "dsk_target_boot",
          disks: { boot: "dsk_target_boot" },
        };
        cluster.state.points.set(targetPt.id, targetPt);
        const s0 = new StateStore(dbPath);
        s0.addPoint({
          id: targetPt.id,
          name: targetPt.name,
          branchName: "main",
          parentMachineId: "mch_main",
          bootDiskId: targetPt.bootDiskId,
          createdAt: new Date().toISOString(),
        });
      }

      await runWorkerAndSigkillAt(dbPath, cluster.url, sc.opKind, sc.step);

      const store = new StateStore(dbPath);
      expect(store.checkIntegrity(), sc.label).toEqual({ ok: true, integrity: "ok", journalMode: "wal" });
      if (!sc.expectMainSwapped) {
        expect(store.getBranch("main")?.machineId, sc.label).toBe("mch_main");
      } else {
        expect(store.getBranch("main")?.machineId, sc.label).not.toBe("mch_main");
      }

      await reconcileCluster(cluster.client, store, { apply: true });
      const verify = await reconcileCluster(cluster.client, store, { apply: false });
      expect(verify.findings, `${sc.label} residual findings`).toHaveLength(0);
      expect(store.listPendingOps(), sc.label).toHaveLength(0);
      const leakedSecrets = Array.from(cluster.state.secretStores.values()).reduce((n, st) => n + st.secrets.size, 0);
      expect(leakedSecrets, sc.label).toBe(0);
    };

    // Bounded concurrency (3) prevents CPU starvation on loaded runners while keeping the 10-kill matrix fast.
    for (let i = 0; i < scenarios.length; i += 3) {
      await Promise.all(scenarios.slice(i, i + 3).map(runOne));
    }
  }, 60_000);
});
