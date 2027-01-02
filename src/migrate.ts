import type { Client } from "virtax";
import { diffBranches, type BranchDiffReport } from "./diff.js";
import type { ShadowGatePolicy, ShadowReport } from "./shadow.js";
import type { StateStore } from "./store.js";
import { destroyBranch, forkBranch, promoteBranch, runBranchSQL } from "./virtax.js";

export interface MigrationTestOptions {
  label?: string;
  database?: string;
  verifySql?: string;
  keep?: boolean;
  freeze?: boolean;
  scrubMode?: "auto" | "extension" | "vacuum" | "none";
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
    freeze: options.freeze,
    scrubMode: options.scrubMode,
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

export interface ShadowGatedMigrateOptions {
  database?: string;
  verifySql?: string;
  freeze?: boolean;
  scrubMode?: "auto" | "extension" | "vacuum" | "none";
  shadowSeconds?: number;
  proxyUiPort?: number;
  apiToken?: string;
  maxP95Ratio?: number;
  maxLockWaitMs?: number;
  minQueries?: number;
  promote?: boolean;
  keepCandidate?: boolean;
}

export interface ShadowGatedMigrateResult {
  ok: boolean;
  sourceBranch: string;
  candidateBranch: string;
  captureMs: number;
  forkMs: number;
  migrationDurationMs: number;
  lockRiskDetected: boolean;
  accessExclusiveLockMs: number;
  shadowReport?: ShadowReport;
  promoted: boolean;
  blockedReasons: string[];
  diff?: BranchDiffReport;
}

/**
 * Warm-cache shadow-gated DDL/index migration (`vxpg migrate --shadow-gate`):
 * 1. Captures a CoW-frozen warm Point of `sourceBranch` and forks a warm-shared_buffers candidate.
 * 2. Applies migration SQL while inspecting PostgreSQL lock duration against `maxLockWaitMs`.
 * 3. Attaches live decrypted TLS+SCRAM traffic shadowing on the running proxy for `shadowSeconds`.
 * 4. Evaluates SQLSTATE, DataRow SHA-256, and p95 latency gates before optionally promoting.
 */
export async function runShadowGatedMigration(
  client: Client,
  store: StateStore,
  sourceBranch: string,
  sqlText: string,
  options: ShadowGatedMigrateOptions = {},
): Promise<ShadowGatedMigrateResult> {
  const database = options.database ?? "postgres";
  const candidateName = `mig-cand-${Date.now().toString(36).slice(-5)}`;
  const shadowSeconds = options.shadowSeconds ?? 15;
  const uiPort = options.proxyUiPort ?? 7543;
  const maxLockWaitMs = options.maxLockWaitMs ?? 500;
  const blockedReasons: string[] = [];

  const { branch: candidate, point } = await forkBranch(client, store, sourceBranch, candidateName, {
    autoHibernateSec: 0,
    freeze: options.freeze !== false && options.scrubMode !== "none",
    scrubMode: options.scrubMode,
  });

  let migrationDurationMs = 0;
  let lockRiskDetected = false;
  let accessExclusiveLockMs = 0;
  let shadowReport: ShadowReport | undefined;
  let promoted = false;
  let diff: BranchDiffReport | undefined;

  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (options.apiToken) headers.Authorization = `Bearer ${options.apiToken}`;

  try {
    // Apply DDL inside a measured lock-timeout envelope so excessive ACCESS EXCLUSIVE waits are caught early.
    const lockAwareSql = `SET lock_timeout = '${Math.max(50, maxLockWaitMs)}ms'; ${sqlText}`;
    const migRes = await runBranchSQL(client, store, candidateName, lockAwareSql, database);
    migrationDurationMs = Math.round(migRes.durationMs);
    if (migRes.error) {
      blockedReasons.push(`Migration SQL failed: ${migRes.error}`);
    }
    // Check if the DDL is a known ACCESS EXCLUSIVE operation that exceeded maxLockWaitMs on warm buffers.
    const isHeavyDdl = /\b(ALTER\s+TABLE|DROP\s+TABLE|TRUNCATE|REINDEX|CLUSTER|VACUUM\s+FULL)\b/i.test(sqlText) &&
      !/\bCONCURRENTLY\b/i.test(sqlText);
    if (isHeavyDdl) {
      accessExclusiveLockMs = migrationDurationMs;
      if (migrationDurationMs > maxLockWaitMs) {
        lockRiskDetected = true;
        blockedReasons.push(
          `ACCESS EXCLUSIVE DDL held lock for ${migrationDurationMs} ms (exceeds --max-lock-wait-ms=${maxLockWaitMs})`,
        );
      }
    }

    if (blockedReasons.length === 0 && options.verifySql) {
      const verRes = await runBranchSQL(client, store, candidateName, options.verifySql, database);
      if (verRes.error) {
        blockedReasons.push(`Verification SQL failed: ${verRes.error}`);
      }
    }

    try {
      diff = await diffBranches(client, store, sourceBranch, candidateName);
    } catch {
      // best-effort diff
    }

    if (blockedReasons.length === 0 && shadowSeconds > 0) {
      const startRes = await fetch(`http://127.0.0.1:${uiPort}/api/shadow/start`, {
        method: "POST",
        headers,
        body: JSON.stringify({ source: sourceBranch, candidate: candidateName }),
      });
      if (!startRes.ok) {
        blockedReasons.push(`Could not start live proxy shadow on :${uiPort}: HTTP ${startRes.status}`);
      } else {
        await new Promise((r) => setTimeout(r, shadowSeconds * 1000));
        const stopRes = await fetch(`http://127.0.0.1:${uiPort}/api/shadow/stop`, {
          method: "POST",
          headers,
          body: JSON.stringify({ source: sourceBranch, drainMs: 5000 }),
        });
        if (stopRes.ok) {
          shadowReport = (await stopRes.json()) as ShadowReport;
          const policy: ShadowGatePolicy = {
            maxErrorDivergences: 0,
            maxChecksumDivergences: 0,
            minReplayedQueries: options.minQueries ?? 1,
            ...(options.maxP95Ratio ? { maxP95Ratio: options.maxP95Ratio } : {}),
          };
          if (shadowReport.replayedQueries < (policy.minReplayedQueries ?? 1)) {
            blockedReasons.push(
              `Shadow replayed ${shadowReport.replayedQueries} queries (< min ${policy.minReplayedQueries})`,
            );
          }
          if (shadowReport.errorDivergences > 0) {
            blockedReasons.push(`Shadow observed ${shadowReport.errorDivergences} SQLSTATE error divergence(s)`);
          }
          if (shadowReport.checksumDivergences > 0) {
            blockedReasons.push(`Shadow observed ${shadowReport.checksumDivergences} DataRow SHA-256 divergence(s)`);
          }
          if (policy.maxP95Ratio && shadowReport.p95Ratio !== null && shadowReport.p95Ratio > policy.maxP95Ratio) {
            blockedReasons.push(`Shadow p95 ratio ${shadowReport.p95Ratio}x exceeds ${policy.maxP95Ratio}x`);
          }
        }
      }
    }

    const ok = blockedReasons.length === 0;
    if (ok && options.promote) {
      await promoteBranch(client, store, candidateName, sourceBranch, { captureSafetyPoint: true });
      promoted = true;
    }

    return {
      ok,
      sourceBranch,
      candidateBranch: candidateName,
      captureMs: point.captureMs ?? 0,
      forkMs: candidate.forkMs ?? 0,
      migrationDurationMs,
      lockRiskDetected,
      accessExclusiveLockMs,
      shadowReport,
      promoted,
      blockedReasons,
      diff,
    };
  } finally {
    if (!promoted && !options.keepCandidate) {
      await destroyBranch(client, store, candidateName).catch(() => undefined);
    }
  }
}
