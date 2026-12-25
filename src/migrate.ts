import type { Client } from "virtax";
import { diffBranches, type BranchDiffReport } from "./diff.js";
import type { StateStore } from "./store.js";
import { destroyBranch, forkBranch, runBranchSQL } from "./virtax.js";

export interface MigrationTestOptions {
  label?: string;
  database?: string;
  verifySql?: string;
  keep?: boolean;
}

export interface MigrationTestResult {
  ok: boolean;
  parentName: string;
  ephemeralBranch: string;
  kept: boolean;
  captureMs: number;
  forkMs: number;
  migrationDurationMs: number;
  error?: string;
  verifyError?: string;
  diff?: BranchDiffReport;
}

export async function testMigrationOnBranch(
  client: Client,
  store: StateStore,
  parentName: string,
  sqlText: string,
  options: MigrationTestOptions = {},
): Promise<MigrationTestResult> {
  const database = options.database ?? "postgres";
  const tempName = options.label ?? `mig-${Date.now().toString(36).slice(-5)}`;
  const { branch, point } = await forkBranch(client, store, parentName, tempName, {
    autoHibernateSec: 0,
  });

  let error: string | undefined;
  let verifyError: string | undefined;
  let migrationDurationMs = 0;
  let diff: BranchDiffReport | undefined;

  try {
    const migRes = await runBranchSQL(client, store, tempName, sqlText, database);
    migrationDurationMs = Math.round(migRes.durationMs);
    if (migRes.error) {
      error = migRes.error;
    } else if (options.verifySql) {
      const verRes = await runBranchSQL(client, store, tempName, options.verifySql, database);
      if (verRes.error) {
        verifyError = verRes.error;
      }
    }

    try {
      diff = await diffBranches(client, store, parentName, tempName);
    } catch {
      // diff is best-effort if parent or guest metrics unavailable
    }

    return {
      ok: !error && !verifyError,
      parentName,
      ephemeralBranch: tempName,
      kept: Boolean(options.keep),
      captureMs: point.captureMs ?? 0,
      forkMs: branch.forkMs ?? 0,
      migrationDurationMs,
      error,
      verifyError,
      diff,
    };
  } finally {
    if (!options.keep) {
      await destroyBranch(client, store, tempName).catch(() => undefined);
    }
  }
}
