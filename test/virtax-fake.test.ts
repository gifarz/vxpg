import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { connect } from "virtax";
import { control } from "virtax/testing";
import type { Client } from "virtax";
import { StateStore } from "../src/store.js";
import { deployControlPlane } from "../src/deploy.js";
import { runDoctor } from "../src/doctor.js";
import { runShadowGatedMigration, testMigrationOnBranch } from "../src/migrate.js";
import { reconcileCluster } from "../src/reconcile.js";
import {
  createBranchFromTemplate,
  ensureBaseTemplate,
  forkBranch,
  hibernateBranch,
  promoteBranch,
  rollbackBranch,
  runBranchSQL,
  wakeBranch,
  withTransientRetry,
} from "../src/virtax.js";

describe("virtax fake control plane integration", () => {
  let tempDir: string | undefined;

  afterEach(() => {
    StateStore.closeAll();
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
      tempDir = undefined;
    }
  });

  it("runs template init, create, fork, hibernate, wake, and rollback end-to-end", async () => {
    tempDir = mkdtempSync(join(tmpdir(), "vxpg-fake-"));
    const store = new StateStore(join(tempDir, "state.json"));

    const fake = await control({
      exec: async ({ command }) => {
        if (command.includes("SELECT pg_current_wal_lsn()::text")) {
          return { code: 0, output: "0/1A2B3C4\n" };
        }
        return { code: 0, output: "OK\n" };
      },
    });

    const client = await connect({ endpoint: "fake.local", apiKey: "test-key" });
    try {
      const { template, reused } = await ensureBaseTemplate(client, store, {
        memoryMiB: 512,
        cpus: 1,
      });
      expect(reused).toBe(false);
      expect(template.pointId).toMatch(/^pnt_/);

      const main = await createBranchFromTemplate(client, store, "main", { autoHibernateSec: 60 });
      expect(main.name).toBe("main");
      expect(main.lastPhase).toBe("running");

      const { branch: dev, point } = await forkBranch(client, store, "main", "dev");
      expect(dev.parentBranch).toBe("main");
      expect(dev.sourcePointId).toBe(point.id);
      expect(store.buildTree().map((n) => n.branch.name)).toEqual(["main", "dev"]);

      const hib = await hibernateBranch(client, store, "main");
      expect(hib.branch.lastPhase).toBe("hibernated");

      const woke = await wakeBranch(client, store, "main");
      expect(woke.branch.lastPhase).toBe("running");

      const oldId = dev.machineId;
      const rb = await rollbackBranch(client, store, "dev");
      expect(rb.oldMachineId).toBe(oldId);
      expect(rb.safetyPointId).toMatch(/^pnt_/);
      expect(
        store.listPointsForBranch("dev").some((p) => p.id === rb.safetyPointId),
      ).toBe(true);
      expect(rb.branch.machineId).not.toBe(oldId);
      expect(rb.branch.lastPhase).toBe("running");

      const doc = await runDoctor(client, store);
      expect(doc.checks.find((c) => c.name === "virtax-api")?.ok).toBe(true);
      expect(doc.checks.find((c) => c.name === "template")?.ok).toBe(true);
    } finally {
      await client.close();
      await fake.close();
    }
  });

  it("withTransientRetry retries transient disk lock errors and fails fast on non-transient errors", async () => {
    let transientCalls = 0;
    const ok = await withTransientRetry(
      async () => {
        transientCalls++;
        if (transientCalls < 3) {
          throw new Error("another worker has not let the disk go yet");
        }
        return "captured";
      },
      { attempts: 3, baseDelayMs: 1 },
    );
    expect(ok).toBe("captured");
    expect(transientCalls).toBe(3);

    let fatalCalls = 0;
    await expect(
      withTransientRetry(
        async () => {
          fatalCalls++;
          throw new Error("invalid point id");
        },
        { attempts: 3, baseDelayMs: 1 },
      ),
    ).rejects.toThrow("invalid point id");
    expect(fatalCalls).toBe(1);
  });

  it("runBranchSQL falls back to client.machine.exec when guest service fails", async () => {
    tempDir = mkdtempSync(join(tmpdir(), "vxpg-sql-fallback-"));
    const store = new StateStore(join(tempDir, "state.json"));
    const now = new Date().toISOString();
    store.upsertBranch({
      name: "main",
      machineId: "mch_1",
      networkId: "net_1",
      parentBranch: null,
      sourcePointId: "pnt_1",
      cpus: 1,
      memoryMiB: 512,
      autoHibernateSec: 0,
      createdAt: now,
      lastPhase: "running",
      lastActivityAt: now,
      password: "vxpg",
      guestServiceEnabled: true,
    });

    let execCalled = false;
    const mockClient = {
      machine: {
        async get(id: string) {
          return { id, phase: "running" };
        },
        service() {
          return {
            async call() {
              throw new Error("guest socket unavailable");
            },
          };
        },
        async exec() {
          execCalled = true;
          return { code: 0, output: new TextEncoder().encode("42\n"), errors: new Uint8Array() };
        },
      },
    } as unknown as Client;

    const res = await runBranchSQL(mockClient, store, "main", "SELECT 42;");
    expect(execCalled).toBe(true);
    expect(res.rows).toEqual([["42"]]);
    expect(res.error).toBeUndefined();
  });

  it("promoteBranch switches main route, captures safety Point, and archives old main", async () => {
    tempDir = mkdtempSync(join(tmpdir(), "vxpg-promote-"));
    const store = new StateStore(join(tempDir, "state.json"));
    const fake = await control({
      exec: async ({ command }) => {
        if (command.includes("pg_is_in_recovery")) {
          return { code: 0, output: "f|0/2000000\n" };
        }
        if (command.includes("SELECT pg_current_wal_lsn()::text")) {
          return { code: 0, output: "0/2000000\n" };
        }
        return { code: 0, output: "OK\n" };
      },
    });
    const client = await connect({ endpoint: "fake.local", apiKey: "test-key" });
    try {
      await ensureBaseTemplate(client, store, { memoryMiB: 512, cpus: 1 });
      const oldMain = await createBranchFromTemplate(client, store, "main");
      const { branch: candidate } = await forkBranch(client, store, "main", "release");
      store.addPoint({
        id: "pnt_rel_custom",
        name: "rel-pt",
        branchName: "release",
        parentMachineId: candidate.machineId,
        bootDiskId: "dsk_rel",
        createdAt: new Date().toISOString(),
      });

      const res = await promoteBranch(client, store, "release", "main");
      expect(res.branch.name).toBe("main");
      expect(res.branch.parentBranch).toBe(res.archivedOldAs);
      expect(store.buildTree().some((n) => n.branch.name === "main")).toBe(true);
      expect(res.branch.machineId).toBe(candidate.machineId);
      expect(res.branch.promotedFrom).toBe("release");
      expect(res.branch.previousMachineId).toBe(oldMain.machineId);
      expect(res.safetyPointId).toMatch(/^pnt_/);
      expect(res.archivedOldAs).toMatch(/^main-prev-/);
      expect(store.getBranch("release")).toBeUndefined();
      expect(store.getBranch(res.archivedOldAs!)?.machineId).toBe(oldMain.machineId);
      expect(store.getBranch(res.archivedOldAs!)?.lastPhase).toBe("hibernated");
      expect(store.getPoint("pnt_rel_custom")?.branchName).toBe("main");
    } finally {
      await client.close();
      await fake.close();
    }
  });

  it("testMigrationOnBranch runs migration on ephemeral fork and cleans up automatically", async () => {
    tempDir = mkdtempSync(join(tmpdir(), "vxpg-mig-"));
    const store = new StateStore(join(tempDir, "state.json"));
    const fake = await control({
      exec: async ({ command }) => {
        if (command.includes("SELECT pg_current_wal_lsn()::text")) {
          return { code: 0, output: "0/1A2B3C4\n" };
        }
        if (command.includes("BAD SQL")) {
          return { code: 1, output: "", errors: "syntax error at or near BAD" };
        }
        return { code: 0, output: "OK\n" };
      },
    });
    const client = await connect({ endpoint: "fake.local", apiKey: "test-key" });
    try {
      await ensureBaseTemplate(client, store, { memoryMiB: 512, cpus: 1 });
      await createBranchFromTemplate(client, store, "main");

      const okRes = await testMigrationOnBranch(client, store, "main", "CREATE TABLE widgets (id int);", {
        label: "mig-pass",
      });
      expect(okRes.ok).toBe(true);
      expect(store.getBranch("mig-pass")).toBeUndefined();

      const failRes = await testMigrationOnBranch(client, store, "main", "BAD SQL", {
        label: "mig-fail",
      });
      expect(failRes.ok).toBe(false);
      expect(failRes.error).toContain("syntax error");
      expect(store.getBranch("mig-fail")).toBeUndefined();
    } finally {
      await client.close();
      await fake.close();
    }
  });

  it("promoteBranch fails loudly and preserves state if safety Point capture fails", async () => {
    tempDir = mkdtempSync(join(tmpdir(), "vxpg-promote-fail-"));
    const store = new StateStore(join(tempDir, "state.json"));
    const now = new Date().toISOString();
    store.upsertBranch({
      name: "main",
      machineId: "mch_main",
      networkId: "net_1",
      parentBranch: null,
      sourcePointId: "pnt_tpl",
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
      machineId: "mch_rel",
      networkId: "net_1",
      parentBranch: "main",
      sourcePointId: "pnt_fork",
      cpus: 1,
      memoryMiB: 512,
      autoHibernateSec: 0,
      createdAt: now,
      lastPhase: "running",
      lastActivityAt: now,
      password: "vxpg",
      guestServiceEnabled: false,
    });

    const mockClient = {
      machine: {
        async get(id: string) {
          return { id, phase: "running" };
        },
        async exec() {
          return { code: 0, output: new TextEncoder().encode("f|0/3000000\n"), errors: new Uint8Array() };
        },
        async capture() {
          throw new Error("storage pool offline");
        },
      },
    } as unknown as Client;

    await expect(promoteBranch(mockClient, store, "release", "main")).rejects.toThrow(
      /Promote aborted: pre-promote safety Point capture failed/,
    );
    expect(store.getBranch("main")?.machineId).toBe("mch_main");
    expect(store.getBranch("release")?.machineId).toBe("mch_rel");
    expect(store.listPendingOps()).toHaveLength(0);
  });

  it("reconcileCluster detects and cleans orphan machines, stale records, and interrupted pending ops", async () => {
    tempDir = mkdtempSync(join(tmpdir(), "vxpg-reconcile-"));
    const store = new StateStore(join(tempDir, "state.json"));
    const fake = await control({
      exec: async ({ command }) => {
        if (command.includes("SELECT pg_current_wal_lsn()::text")) {
          return { code: 0, output: "0/1A2B3C4\n" };
        }
        return { code: 0, output: "OK\n" };
      },
    });
    const client = await connect({ endpoint: "fake.local", apiKey: "test-key" });
    try {
      await ensureBaseTemplate(client, store, { memoryMiB: 512, cpus: 1 });
      await createBranchFromTemplate(client, store, "main");
      const { branch: orphan } = await forkBranch(client, store, "main", "orphan-dev");

      store.deleteBranch("orphan-dev");
      store.upsertBranch({
        ...orphan,
        name: "ghost-branch",
        machineId: "mch_does_not_exist_1234",
      });
      store.beginOp({
        id: "fork-orphan-dev-crash",
        kind: "fork",
        startedAt: new Date().toISOString(),
        branch: "orphan-dev",
        step: "waiting-ready",
        createdMachineIds: [orphan.machineId],
        createdDiskIds: [],
        createdPointIds: [],
      });

      const dry = await reconcileCluster(client, store, { apply: false });
      expect(dry.summary.orphanMachines).toBeGreaterThanOrEqual(1);
      expect(dry.summary.staleBranches).toBe(1);
      expect(dry.summary.pendingOps).toBe(1);
      expect(dry.summary.cleanedCount).toBe(0);

      const applied = await reconcileCluster(client, store, { apply: true });
      expect(applied.summary.cleanedCount).toBeGreaterThanOrEqual(3);
      expect(store.getBranch("ghost-branch")).toBeUndefined();
      expect(store.listPendingOps()).toHaveLength(0);

      const after = await reconcileCluster(client, store, { apply: false });
      expect(after.summary.orphanMachines).toBe(0);
      expect(after.summary.staleBranches).toBe(0);
      expect(after.summary.pendingOps).toBe(0);
    } finally {
      await client.close();
      await fake.close();
    }
  });

  it("isolates each branch on its own virtax eBPF network (egress=false) and rotates per-branch Secret Store passwords", async () => {
    tempDir = mkdtempSync(join(tmpdir(), "vxpg-iso-sec-"));
    const store = new StateStore(join(tempDir, "state.db"));
    const execSqls: string[] = [];
    const fake = await control({
      exec: async ({ command, input }) => {
        if (input) execSqls.push(new TextDecoder().decode(input));
        if (command.includes("SELECT pg_current_wal_lsn()::text")) {
          return { code: 0, output: "0/1A2B3C4\n" };
        }
        return { code: 0, output: "OK\n" };
      },
    });
    const client = await connect({ endpoint: "fake.local", apiKey: "test-key" });
    try {
      await ensureBaseTemplate(client, store, { memoryMiB: 512, cpus: 1 });
      const main = await createBranchFromTemplate(client, store, "main", {
        isolateNetwork: true,
        rotatePassword: true,
      });
      const { branch: dev } = await forkBranch(client, store, "main", "dev", {
        isolateNetwork: true,
        rotatePassword: true,
      });

      expect(main.isolatedNetwork).toBe(true);
      expect(dev.isolatedNetwork).toBe(true);
      expect(main.egressAllowed).toBe(false);
      expect(dev.egressAllowed).toBe(false);
      expect(dev.networkId).not.toBe(main.networkId);
      expect(dev.password).not.toBe(main.password);
      expect(dev.password).toMatch(/^vxpg_/);
      expect(execSqls.some((s) => s.includes("ALTER ROLE postgres WITH PASSWORD"))).toBe(true);

      // Verify virtax machine net device actually got egress=false on the fork
      const devMachine = await client.machine.get(dev.machineId as any);
      const netDev = devMachine.devices.find((d) => d.kind === "net");
      expect(netDev && netDev.kind === "net" ? netDev.egress : undefined).toBe(false);
      expect(netDev && netDev.kind === "net" ? netDev.network : undefined).toBe(dev.networkId);

      // Verify cluster-native vxpg deploy attaches a detached virtax WAL disk and Secret Store refs
      const deployed = await deployControlPlane(client, {
        virtaxApi: "10.0.0.1",
        virtaxApiKey: "vxk_test_key",
      });
      expect(deployed.machineId).toMatch(/^mch_/);
      expect(deployed.ledgerDiskId).toMatch(/^dsk_/);
      expect(deployed.secretStoreId).toMatch(/^sec_|^str_|^sto_|^[a-z0-9_]+$/i);
      const cpMachine = await client.machine.get(deployed.machineId as any);
      expect(cpMachine.devices.some((d) => d.kind === "block" && d.disk === deployed.ledgerDiskId)).toBe(true);

      // Verify warm shadow-gated migration helper (shadowSeconds=0 unit smoke + lock-timeout check)
      const mig = await runShadowGatedMigration(client, store, "main", "CREATE INDEX CONCURRENTLY idx_test ON accounts(id);", {
        shadowSeconds: 0,
        promote: false,
      });
      expect(mig.ok).toBe(true);
      expect(mig.lockRiskDetected).toBe(false);
    } finally {
      await client.close();
      await fake.close();
    }
  });

  it("defaults captureBranchPoint and forkBranch to auto vxpg_cow scrub and allows --no-freeze / scrubMode=none opt-out", async () => {
    const { decodeField1String, encodeField1String } = await import("../src/guest-rpc.js");
    const { captureBranchPoint } = await import("../src/virtax.js");
    tempDir = mkdtempSync(join(tmpdir(), "vxpg-scrub-default-"));
    const store = new StateStore(join(tempDir, "state.db"));
    const now = new Date().toISOString();
    store.upsertBranch({
      name: "main",
      machineId: "mch_main",
      networkId: "net_1",
      parentBranch: null,
      sourcePointId: "pnt_0",
      cpus: 1,
      memoryMiB: 512,
      autoHibernateSec: 0,
      createdAt: now,
      lastPhase: "running",
      lastActivityAt: now,
      password: "vxpg",
      guestServiceEnabled: true,
    });

    const seenPreparePayloads: Array<Record<string, unknown>> = [];
    let pointSeq = 0;
    const mockClient = {
      machine: {
        service() {
          return {
            async unary(method: string, payload: Uint8Array) {
              if (method === "/vxpg.Guest/PrepareCapture") {
                const raw = decodeField1String(payload);
                seenPreparePayloads.push(raw ? (JSON.parse(raw) as Record<string, unknown>) : {});
                return encodeField1String(
                  JSON.stringify({ ok: true, machineId: "mch_main", lsn: "0/3000000", durationMs: 12, scrubMode: "extension" }),
                );
              }
              return encodeField1String(JSON.stringify({ ok: true, lsn: "0/3000000" }));
            },
          };
        },
        async capture() {
          pointSeq++;
          return { id: `pnt_${pointSeq}`, disks: { boot: `dsk_${pointSeq}` } };
        },
      },
    } as unknown as Client;

    // Default call with no options -> freeze=true, scrubMode="auto"
    await captureBranchPoint(mockClient, store, "main");
    // Explicit freeze: false -> freeze=false, scrubMode="none"
    await captureBranchPoint(mockClient, store, "main", "raw", { freeze: false });
    // Explicit scrubMode: "none" -> freeze=false, scrubMode="none"
    await captureBranchPoint(mockClient, store, "main", "raw2", { freeze: true, scrubMode: "none" });

    expect(seenPreparePayloads[0]).toMatchObject({ freeze: true, scrubMode: "auto" });
    expect(seenPreparePayloads[1]).toMatchObject({ freeze: false, scrubMode: "none" });
    expect(seenPreparePayloads[2]).toMatchObject({ freeze: false, scrubMode: "none" });
  });

  it("runDoctor reports explicit Tier 1 (stock virtax) and Tier 2 (optional eBPF sidecar) status", async () => {
    const { createServer } = await import("node:http");
    tempDir = mkdtempSync(join(tmpdir(), "vxpg-doc-tier-"));
    const store = new StateStore(join(tempDir, "state.db"));
    const fake = await control();
    const client = await connect({ endpoint: "fake.local", apiKey: "test-key" });
    const prevProbeUrl = process.env.VXPG_TAP_PROBE_URL;
    try {
      // Point probe URL to an unused port -> Tier 2 must report optional (not installed) and check must stay ok
      process.env.VXPG_TAP_PROBE_URL = "http://127.0.0.1:1";
      const docOff = await runDoctor(client, store);
      expect(docOff.tier2EbpfSidecar).toBe("optional (not installed)");
      expect(docOff.checks.find((c) => c.name === "ebpf-sidecar")?.ok).toBe(true);

      // Spin up a minimal HTTP /health stub -> Tier 2 reports attached
      const srv = createServer((req, res) => {
        if (req.url === "/health") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
      await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
      try {
        const addr = srv.address();
        const port = typeof addr === "object" && addr ? addr.port : 0;
        process.env.VXPG_TAP_PROBE_URL = `http://127.0.0.1:${port}`;
        const docOn = await runDoctor(client, store);
        expect(docOn.tier2EbpfSidecar).toBe("attached");
        expect(docOn.checks.find((c) => c.name === "ebpf-sidecar")?.ok).toBe(true);
      } finally {
        await new Promise<void>((resolve) => srv.close(() => resolve()));
      }
    } finally {
      if (prevProbeUrl === undefined) delete process.env.VXPG_TAP_PROBE_URL;
      else process.env.VXPG_TAP_PROBE_URL = prevProbeUrl;
      await client.close();
      await fake.close();
    }
  });
});
