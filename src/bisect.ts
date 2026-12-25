import { performance } from "node:perf_hooks";
import type { Client, DiskId, MachineId, NetworkId, OciMachine, OciPoint, PointId } from "virtax";
import { guestMetrics, guestQuery } from "./guest-rpc.js";
import type { StateStore } from "./store.js";
import type { TableMetric } from "./types.js";
import {
  DEFAULT_PG_PASSWORD,
  ensureNetwork,
  extractArrived,
  waitForPostgresReady,
  withTransientRetry,
} from "./virtax.js";

export interface BisectStep {
  step: number;
  index: number;
  pointId: string;
  machineId: string;
  forkReadyMs: number;
  checkMs: number;
  teardownMs: number;
  verdict: "good" | "bad";
  actualValue: string | null;
  error?: string;
  lsn?: string;
}

export interface BisectOptions {
  /** Branch whose chronological points should be bisected (if pointIds is omitted). */
  branchName?: string;
  /** Explicit chronological Point IDs from known-good (index 0) to known-bad (index N-1). */
  pointIds?: string[];
  /** Optional starting good Point ID when resolving from branchName. */
  goodPointId?: string;
  /** Optional ending bad Point ID when resolving from branchName. */
  badPointId?: string;
  /** SQL predicate executed inside each CoW microVM probe. */
  checkSql: string;
  /** Expected first-row, first-column string value for a GOOD Point (default: "t"). */
  expectValue?: string;
  /** Optional latency SLA in milliseconds: query taking > maxQueryMs is marked BAD. */
  maxQueryMs?: number;
  /** Database name (default: "postgres"). */
  database?: string;
  /** PostgreSQL password (defaults to branch/template password or "vxpg"). */
  password?: string;
  /** VirtaX network ID (defaults to branch/template network or ensured default network). */
  networkId?: string;
  /** Whether to query via vxpg-guest gRPC (defaults to branch/template guestServiceEnabled). */
  useGuestService?: boolean;
  /** If true, also fork & verify endpoints [0] (good) and [N-1] (bad) before binary search (default: false). */
  verifyEndpoints?: boolean;
  /** Optional progress callback per probe step. */
  onStep?: (step: BisectStep) => void;
}

export interface BisectCulpritTableDiff {
  table: string;
  goodRows: number | null;
  badRows: number | null;
  goodBytes: number | null;
  badBytes: number | null;
  status: "same" | "changed" | "added" | "dropped";
}

export interface BisectReport {
  branchName?: string;
  checkSql: string;
  expectValue: string;
  maxQueryMs?: number;
  totalPoints: number;
  maxTheoreticalSteps: number;
  forksTested: number;
  lastGoodIndex: number;
  lastGoodPointId: string;
  firstBadIndex: number;
  firstBadPointId: string;
  culpritDiff?: {
    lastGoodLsn?: string;
    firstBadLsn?: string;
    tables: BisectCulpritTableDiff[];
  };
  totalMs: number;
  leakedMachines: number;
  steps: BisectStep[];
}

function matchesExpected(actual: string | null, expected: string): boolean {
  if (actual === null) return false;
  const a = actual.trim();
  const e = expected.trim();
  if (a === e) return true;
  if (e === "t" && a.toLowerCase() === "true") return true;
  if (e === "f" && a.toLowerCase() === "false") return true;
  return false;
}

async function execProbeSql(
  client: Client,
  machineId: MachineId,
  sql: string,
  database: string,
  password: string,
  useGuestService: boolean,
): Promise<{ value: string | null; durationMs: number; error?: string }> {
  const t0 = performance.now();
  if (useGuestService) {
    try {
      const res = await guestQuery(client, machineId, sql, database);
      const durationMs = Number((performance.now() - t0).toFixed(2));
      if (res.error) return { value: null, durationMs, error: res.error };
      const firstCell = res.rows?.[0]?.[0];
      return { value: firstCell === undefined || firstCell === null ? null : String(firstCell), durationMs };
    } catch {
      // Fall back to direct psql exec if guest service wasn't active in this Point.
    }
  }

  const res = await client.machine.exec(
    machineId,
    ["psql", "-U", "postgres", "-d", database, "-h", "127.0.0.1", "-v", "ON_ERROR_STOP=1", "-tAc", sql],
    { env: { PGPASSWORD: password }, timeout: 20 },
  );
  const durationMs = Number((performance.now() - t0).toFixed(2));
  if (res.code !== 0) {
    const errText = new TextDecoder().decode(res.errors).trim() || `psql exited with code ${res.code}`;
    return { value: null, durationMs, error: errText };
  }
  const out = new TextDecoder().decode(res.output).trim();
  const firstLine = out.split(/\r?\n/)[0] ?? "";
  return { value: firstLine, durationMs };
}

export async function bisectPoints(
  client: Client,
  store: StateStore,
  opts: BisectOptions,
): Promise<BisectReport> {
  store.reload();
  const branch = opts.branchName ? store.getBranch(opts.branchName) : undefined;
  const tpl = store.getTemplate();

  // Resolve chronological ordered Point IDs (oldest -> newest)
  let pointIds: string[];
  if (opts.pointIds && opts.pointIds.length > 0) {
    pointIds = [...opts.pointIds];
  } else if (opts.branchName) {
    // listPointsForBranch returns newest-first; reverse to chronological oldest->newest
    const chronological = store.listPointsForBranch(opts.branchName).reverse().map((p) => p.id);
    if (chronological.length < 2) {
      throw new Error(
        `Branch "${opts.branchName}" has only ${chronological.length} recorded point(s); need at least 2 points to bisect`,
      );
    }
    let startIdx = 0;
    let endIdx = chronological.length - 1;
    if (opts.goodPointId) {
      startIdx = chronological.indexOf(opts.goodPointId);
      if (startIdx === -1) throw new Error(`Good point "${opts.goodPointId}" not found on branch "${opts.branchName}"`);
    }
    if (opts.badPointId) {
      endIdx = chronological.indexOf(opts.badPointId);
      if (endIdx === -1) throw new Error(`Bad point "${opts.badPointId}" not found on branch "${opts.branchName}"`);
    }
    if (startIdx >= endIdx) {
      throw new Error(`Good point (index ${startIdx}) must precede bad point (index ${endIdx})`);
    }
    pointIds = chronological.slice(startIdx, endIdx + 1);
  } else {
    throw new Error("bisectPoints requires either pointIds or branchName");
  }

  if (pointIds.length < 2) {
    throw new Error(`Need at least 2 points to bisect (got ${pointIds.length})`);
  }

  const database = opts.database ?? "postgres";
  const password = opts.password ?? branch?.password ?? tpl?.password ?? DEFAULT_PG_PASSWORD;
  const networkId = (opts.networkId ?? branch?.networkId ?? tpl?.networkId ?? (await ensureNetwork(client))) as NetworkId;
  const useGuestService = opts.useGuestService ?? branch?.guestServiceEnabled ?? tpl?.guestServiceEnabled ?? false;
  const expectValue = opts.expectValue ?? "t";

  const totalT0 = Date.now();
  const steps: BisectStep[] = [];
  const metricsByIndex = new Map<number, { lsn?: string; tables: TableMetric[] }>();
  let stepCounter = 0;
  let leakedMachines = 0;

  const probePointAt = async (index: number): Promise<BisectStep> => {
    const pointId = pointIds[index]!;
    stepCounter++;
    const probeStart = Date.now();
    let createdDiskId: DiskId | null = null;
    let machineId: MachineId | null = null;

    const point = (await withTransientRetry(() => client.point.get(pointId as PointId))) as OciPoint;
    const bootSrc = point.disks["boot"] ?? Object.values(point.disks)[0];
    if (!bootSrc) {
      throw new Error(`Point ${pointId} has no boot disk`);
    }

    const suffix = `${index}-${Date.now().toString(36).slice(-4)}`;
    try {
      const bootDisk = await withTransientRetry(() =>
        client.disk.copy(bootSrc, { name: `vxpg-bisect-${suffix}-boot` }, { wait: true }),
      );
      createdDiskId = bootDisk.id;
      const fromImg = await withTransientRetry(() => client.image.point(point, { disk: bootDisk.id }));
      const arrival = await client.machine.create(
        {
          name: `vxpg-bisect-${suffix}`,
          from: fromImg,
          devices: [client.machine.device.net({ name: "eth0", network: networkId })],
          labels: { "vxpg.bisect": "true", "vxpg.bisect.point": pointId },
          tags: ["vxpg", "bisect"],
        },
        { wait: true },
      );
      const vm = extractArrived(arrival) as OciMachine;
      machineId = vm.id;
      createdDiskId = null; // owned by VM now; removed via machine.remove({ disks: "all" })

      const lsn = await waitForPostgresReady(client, vm.id, password, useGuestService, 30_000);
      const forkReadyMs = Date.now() - probeStart;

      const check = await execProbeSql(client, vm.id, opts.checkSql, database, password, useGuestService);
      let isGood = !check.error && matchesExpected(check.value, expectValue);
      if (isGood && opts.maxQueryMs !== undefined && check.durationMs > opts.maxQueryMs) {
        isGood = false;
      }

      if (useGuestService) {
        try {
          const m = await guestMetrics(client, vm.id);
          if (!m.error && Array.isArray(m.tables)) {
            metricsByIndex.set(index, { lsn: m.lsn || lsn, tables: m.tables });
          }
        } catch {
          // best-effort telemetry for culprit diff
        }
      }

      const td0 = Date.now();
      try {
        await client.machine.stop(vm.id, { force: true, wait: true });
      } catch {
        // ignore if already stopped
      }
      try {
        await client.machine.remove(vm.id, { disks: "all" });
        machineId = null;
      } catch {
        leakedMachines++;
      }
      const teardownMs = Date.now() - td0;

      const step: BisectStep = {
        step: stepCounter,
        index,
        pointId,
        machineId: vm.id,
        forkReadyMs,
        checkMs: check.durationMs,
        teardownMs,
        verdict: isGood ? "good" : "bad",
        actualValue: check.value,
        ...(check.error ? { error: check.error } : {}),
        ...(lsn ? { lsn } : {}),
      };
      steps.push(step);
      opts.onStep?.(step);
      return step;
    } finally {
      if (machineId) {
        try {
          await client.machine.stop(machineId, { force: true, wait: true });
        } catch {
          // ignore
        }
        try {
          await client.machine.remove(machineId, { disks: "all" });
        } catch {
          leakedMachines++;
        }
      } else if (createdDiskId) {
        try {
          await client.disk.remove(createdDiskId);
        } catch {
          // best effort
        }
      }
    }
  };

  let lo = 0;
  let hi = pointIds.length - 1;

  if (opts.verifyEndpoints) {
    const first = await probePointAt(lo);
    if (first.verdict !== "good") {
      throw new Error(`Starting point ${pointIds[lo]} (index 0) is already BAD (actual=${first.actualValue ?? first.error})`);
    }
    const last = await probePointAt(hi);
    if (last.verdict !== "bad") {
      throw new Error(`Ending point ${pointIds[hi]} (index ${hi}) is still GOOD (actual=${last.actualValue})`);
    }
  }

  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    const res = await probePointAt(mid);
    if (res.verdict === "good") {
      lo = mid;
    } else {
      hi = mid;
    }
  }

  const maxTheoreticalSteps = Math.ceil(Math.log2(pointIds.length - 1)) + (opts.verifyEndpoints ? 2 : 0);

  let culpritDiff: BisectReport["culpritDiff"];
  const goodMetrics = metricsByIndex.get(lo);
  const badMetrics = metricsByIndex.get(hi);
  if (goodMetrics && badMetrics) {
    const goodMap = new Map(goodMetrics.tables.map((t) => [`${t.schema}.${t.name}`, t]));
    const badMap = new Map(badMetrics.tables.map((t) => [`${t.schema}.${t.name}`, t]));
    const names = Array.from(new Set([...goodMap.keys(), ...badMap.keys()])).sort();
    const tables: BisectCulpritTableDiff[] = names.map((name) => {
      const g = goodMap.get(name);
      const b = badMap.get(name);
      if (g && !b) {
        return { table: name, goodRows: g.rowCount, badRows: null, goodBytes: g.bytes, badBytes: null, status: "dropped" };
      }
      if (!g && b) {
        return { table: name, goodRows: null, badRows: b.rowCount, goodBytes: null, badBytes: b.bytes, status: "added" };
      }
      const same = g!.rowCount === b!.rowCount && g!.bytes === b!.bytes;
      return {
        table: name,
        goodRows: g!.rowCount,
        badRows: b!.rowCount,
        goodBytes: g!.bytes,
        badBytes: b!.bytes,
        status: same ? "same" : "changed",
      };
    });
    culpritDiff = {
      lastGoodLsn: goodMetrics.lsn,
      firstBadLsn: badMetrics.lsn,
      tables,
    };
  }

  return {
    ...(opts.branchName ? { branchName: opts.branchName } : {}),
    checkSql: opts.checkSql,
    expectValue,
    ...(opts.maxQueryMs !== undefined ? { maxQueryMs: opts.maxQueryMs } : {}),
    totalPoints: pointIds.length,
    maxTheoreticalSteps,
    forksTested: steps.length,
    lastGoodIndex: lo,
    lastGoodPointId: pointIds[lo]!,
    firstBadIndex: hi,
    firstBadPointId: pointIds[hi]!,
    ...(culpritDiff ? { culpritDiff } : {}),
    totalMs: Date.now() - totalT0,
    leakedMachines,
    steps,
  };
}

export function formatBisectReport(report: BisectReport): string {
  const lines: string[] = [
    `vxpg bisect — O(log N) VirtaX CoW Point Regression Bisector`,
    `Points searched : ${report.totalPoints} (tested ${report.forksTested} CoW forks; theoretical bound <= ${report.maxTheoreticalSteps})`,
    `Check SQL       : ${report.checkSql} (expect="${report.expectValue}"${report.maxQueryMs ? `, maxMs=${report.maxQueryMs}` : ""})`,
    `Last GOOD Point : [${report.lastGoodIndex}] ${report.lastGoodPointId}`,
    `First BAD Point : [${report.firstBadIndex}] ${report.firstBadPointId}`,
    `Total time      : ${report.totalMs} ms | Leaked VMs: ${report.leakedMachines}`,
    ``,
    `${"STEP".padEnd(6)} ${"IDX".padEnd(5)} ${"POINT".padEnd(26)} ${"VERDICT".padEnd(8)} ${"FORK".padEnd(9)} ${"CHECK".padEnd(9)} VALUE`,
  ];
  for (const s of report.steps) {
    lines.push(
      `${String(s.step).padEnd(6)} ${String(s.index).padEnd(5)} ${s.pointId.padEnd(26)} ${s.verdict.toUpperCase().padEnd(8)} ${(s.forkReadyMs + "ms").padEnd(9)} ${(s.checkMs + "ms").padEnd(9)} ${s.actualValue ?? s.error ?? "-"}`,
    );
  }
  if (report.culpritDiff && report.culpritDiff.tables.length > 0) {
    lines.push(``);
    lines.push(
      `Culprit table diff (${report.culpritDiff.lastGoodLsn ?? "-"} -> ${report.culpritDiff.firstBadLsn ?? "-"}):`,
    );
    for (const t of report.culpritDiff.tables) {
      lines.push(
        `  ${t.table.padEnd(28)} good=${String(t.goodRows ?? "-").padEnd(8)} bad=${String(t.badRows ?? "-").padEnd(8)} [${t.status}]`,
      );
    }
  }
  return lines.join("\n");
}
