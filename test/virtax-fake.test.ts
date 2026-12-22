import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { connect } from "virtax";
import { control } from "virtax/testing";
import { StateStore } from "../src/store.js";
import { runDoctor } from "../src/doctor.js";
import {
  createBranchFromTemplate,
  ensureBaseTemplate,
  forkBranch,
  hibernateBranch,
  rollbackBranch,
  wakeBranch,
} from "../src/virtax.js";

describe("virtax fake control plane integration", () => {
  let tempDir: string | undefined;

  afterEach(() => {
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
});
