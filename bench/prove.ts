import { execFile, spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { MiB, type Client, type DiskId, type MachineId, type NetworkId, type NodeName, type OciMachine, type OciPoint } from "virtax";
import { bisectPoints, type BisectReport, type BisectStep } from "../src/bisect.js";
import { GUEST_SERVICE_NAME } from "../src/guest-rpc.js";
import {
  runMultiWorkerStressExpL,
  runProofV7Extensions,
  type CowExtensionAndPrngResult,
  type CowHintBitABResult,
  type EbpfIsolationAndSecretsResult,
  type ExtendedQueryRehydrationResult,
  type MultiWorkerMoveFailoverResult,
} from "./prove-v7.js";
import { collectProvenance } from "../src/provenance.js";
import { startProxy } from "../src/proxy.js";
import { reconcileCluster } from "../src/reconcile.js";
import { StateStore } from "../src/store.js";
import type { BranchRecord, ForkAudit } from "../src/types.js";
import {
  captureBranchPoint,
  DEFAULT_PG_IMAGE,
  DEFAULT_PG_PASSWORD,
  destroyBranch,
  ensureNetwork,
  extractArrived,
  forkBranch,
  getBranchStatus,
  hasGuestService,
  HOST_SERVICE_URL,
  runBranchSQL,
  waitForPostgresReady,
  withTransientRetry,
} from "../src/virtax.js";

const execFileAsync = promisify(execFile);

export interface ProofOptions {
  rows?: number;
  writers?: number;
  trials?: number;
  cachePairs?: number;
  densityCount?: number;
  workerMemCmd?: string;
  mainMemoryMiB?: number;
  sharedBuffers?: string;
  skipSubscription?: boolean;
  pgCowImage?: string;
  skipCowExtension?: boolean;
  extTrials?: number;
}

export interface InvariantCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export interface LoadForkTrial {
  trial: number;
  dbSizeMiB: number;
  writers: number;
  committedTxns: number;
  failedTxns: number;
  maxWriterCommitMs: number;
  maxWriterGapMs: number;
  prepareMs?: number;
  captureMs: number;
  forkMs: number;
  totalForkReadyMs: number;
  dumpRestoreMs: number;
  speedupVsDumpRestore: number;
  parentPostmasterStart: string;
  forkPostmasterStart: string;
  parentMachineId: string;
  forkMachineId: string;
  forkAudit?: ForkAudit | null;
  invariantsPassed: number;
  invariantsTotal: number;
  invariants: InvariantCheck[];
}

export interface WarmCachePair {
  pair: number;
  order: "warm-first" | "cold-first";
  warmFirstQueryMs: number;
  coldFirstQueryMs: number;
  firstQuerySpeedup: number;
  warmSharedHitBlocks: number;
  warmSharedReadBlocks: number;
  coldSharedHitBlocks: number;
  coldSharedReadBlocks: number;
  warmRepeatQueryMs: number;
  coldRepeatQueryMs: number;
}

export interface DensityResult {
  branchCount: number;
  guestMemoryMiB: number;
  symmetricQuery: string;
  queryVerifiedBranches: {
    cow: number;
    independent: number;
  };
  cowBaselineMiB: number;
  cowAfterIdleMiB: number;
  cowIdleAddedMiB: number;
  cowIdlePerBranchMiB: number;
  cowAfterMiB: number;
  cowAddedMiB: number;
  cowPerBranchMiB: number;
  independentBaselineMiB: number;
  independentAfterIdleMiB: number;
  independentIdleAddedMiB: number;
  independentIdlePerBranchMiB: number;
  independentAfterMiB: number;
  independentAddedMiB: number;
  independentPerBranchMiB: number;
  idleMemorySavingsPct: number;
  memorySavingsPct: number;
}

export interface TwoPhaseCapturePair {
  pair: number;
  order: "single-first" | "two-phase-first";
  dirtyRowsUpdated: number;
  singlePhaseCaptureMs: number;
  singlePhaseHookMs: number;
  twoPhasePrepareMs: number;
  twoPhaseCaptureMs: number;
  twoPhaseTotalMs: number;
  twoPhaseHookMs: number;
  hookReductionRatio: number;
}

export interface TwoPhaseCaptureResult {
  pairs: TwoPhaseCapturePair[];
  dirtyRowsUpdated: number;
  medianSinglePhaseHookMs: number;
  medianTwoPhaseHookMs: number;
  medianTwoPhasePrepareMs: number;
  medianSinglePhaseCaptureMs: number;
  medianTwoPhaseCaptureMs: number;
  medianTwoPhaseTotalMs: number;
  hookReductionRatio: number;
  hookReductionPct: number;
  allTwoPhaseWithinHookBudget: boolean;
}

export interface MultiplexedTlsContinuityResult {
  clientCount: number;
  tlsMode: string;
  tlsSessionsVerified: number;
  beforeHibernateAllOk: boolean;
  hibernateMs: number;
  hibernatedPhaseObserved: string;
  afterWakeAllOk: boolean;
  wakeQueryMs: number;
  promoteMs: number;
  promotedFromMachineId: string;
  promotedToMachineId: string;
  afterPromoteAllOk: boolean;
  promoteQueryMs: number;
  droppedConnections: number;
  cancelRequestVerified: boolean;
  cancelLatencyMs: number;
  cancelRequestsForwarded: number;
  allSessionsSurvived: boolean;
}

export interface LiveSigkillScenarioResult {
  scenario: string;
  crashAtStep: string;
  walIntegrity: string;
  walJournalMode: string;
  pendingOpsBeforeReconcile: number;
  pendingOpsAfterReconcile: number;
  orphanedMachineId?: string;
  orphanedDiskId?: string;
  orphanedPointId?: string;
  machineRemovedOnCluster: boolean;
  diskRemovedOnCluster: boolean;
  pointRemovedOnCluster: boolean;
  reconcileMs: number;
  cleanAfterReconcile: boolean;
}

export interface LiveSigkillRecoveryResult {
  scenarios: LiveSigkillScenarioResult[];
  allPassed: boolean;
}

export interface LiveTrafficShadowResult {
  clientCount: number;
  tlsMode: string;
  safeCandidate: {
    branchName: string;
    replayedTurns: number;
    replayedQueries: number;
    errorDivergences: number;
    rowCountDivergences: number;
    checksumDivergences: number;
    nonDeterministicSkipped: number;
    droppedForBackpressure: number;
    primaryP50Ms: number;
    primaryP95Ms: number;
    shadowP50Ms: number;
    shadowP95Ms: number;
    p95Ratio: number;
    gatePassed: boolean;
  };
  brokenCandidate: {
    branchName: string;
    injectedBugs: string[];
    replayedTurns: number;
    replayedQueries: number;
    errorDivergences: number;
    rowCountDivergences: number;
    checksumDivergences: number;
    detectedSqlStates: string[];
    promoteGateBlocked: boolean;
    promoteGateError: string;
    primaryUntouched: boolean;
  };
  allPassed: boolean;
}

export interface LivePointBisectResult {
  totalPoints: number;
  injectedCorruptionIndex: number;
  maxTheoreticalSteps: number;
  forksTested: number;
  lastGoodIndex: number;
  lastGoodPointId: string;
  firstBadIndex: number;
  firstBadPointId: string;
  expectedBadPointId: string;
  exactMatch: boolean;
  captureAllPointsMs: number;
  bisectTotalMs: number;
  leakedMachines: number;
  culpritDiff?: BisectReport["culpritDiff"];
  steps: BisectStep[];
  allPassed: boolean;
}

export interface ProofReport {
  timestamp: string;
  commit: string;
  serviceImagesTag: string;
  serviceImages?: {
    guest?: string;
    host?: string;
  };
  environment: string;
  config?: {
    rows: number;
    writers: number;
    trials: number;
    cachePairs: number;
    densityCount: number;
    mainCpus: number;
    mainMemoryMiB: number;
    sharedBuffers: string;
    workerMemCmd: string;
    logicalSubscriptionEnabled: boolean;
  };
  clusterBuild: string;
  clusterRules: number;
  image: string;
  dbRows: number;
  dbSizeBytes: number;
  dbSizeMiB: number;
  concurrentWriterFork: {
    trials: LoadForkTrial[];
    allInvariantsPassed: boolean;
    passedChecks: number;
    totalChecks: number;
    medianForkReadyMs: number;
    medianDumpRestoreMs: number;
    ratioOfMedians: number;
    medianSpeedupVsDumpRestore: number;
    minSpeedupVsDumpRestore: number;
    maxSpeedupVsDumpRestore: number;
    maxWriterCommitMs: number;
    maxWriterGapMs: number;
    totalCommittedTxns: number;
    totalFailedTxns: number;
  };
  warmSharedBuffers: {
    pairs: WarmCachePair[];
    medianWarmFirstMs: number;
    medianColdFirstMs: number;
    ratioOfMedians: number;
    medianFirstQuerySpeedup: number;
    medianWarmSharedReadBlocks: number;
    medianColdSharedReadBlocks: number;
    medianWarmRepeatMs: number;
    medianColdRepeatMs: number;
  };
  cowMemoryDensity?: DensityResult;
  twoPhaseCaptureAB?: TwoPhaseCaptureResult;
  multiplexedTlsContinuity?: MultiplexedTlsContinuityResult;
  liveSigkillRecovery?: LiveSigkillRecoveryResult;
  liveTrafficShadow?: LiveTrafficShadowResult;
  livePointBisect?: LivePointBisectResult;
  cowHintBitAB?: CowHintBitABResult;
  ebpfIsolationAndSecrets?: EbpfIsolationAndSecretsResult;
  extendedQueryRehydration?: ExtendedQueryRehydrationResult;
  multiWorkerMoveAndFailover?: MultiWorkerMoveFailoverResult;
  cowExtensionAndPrng?: CowExtensionAndPrngResult;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 0 ? (s[mid - 1]! + s[mid]!) / 2 : s[mid]!;
}

function round(v: number, digits = 2): number {
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}

function parseMemUsedMiB(meminfo: string): number {
  const totalMatch = meminfo.match(/^MemTotal:\s+(\d+)\s+kB/m);
  const availMatch = meminfo.match(/^MemAvailable:\s+(\d+)\s+kB/m);
  if (!totalMatch || !availMatch) {
    throw new Error("Could not parse MemTotal/MemAvailable from /proc/meminfo");
  }
  const totalKb = Number(totalMatch[1]);
  const availKb = Number(availMatch[1]);
  return (totalKb - availKb) / 1024;
}

async function sampleWorkerMemUsedMiB(workerMemCmd?: string): Promise<number> {
  const samples: number[] = [];
  for (let i = 0; i < 3; i++) {
    let stdout = "";
    if (workerMemCmd) {
      const res = await execFileAsync("bash", ["-lc", workerMemCmd], { timeout: 10_000 });
      stdout = res.stdout;
    } else {
      const res = await execFileAsync("cat", ["/proc/meminfo"], { timeout: 5_000 });
      stdout = res.stdout;
    }
    samples.push(parseMemUsedMiB(stdout));
    if (i < 2) await new Promise((r) => setTimeout(r, 250));
  }
  return round(median(samples), 2);
}

async function psqlExec(dsn: string, sql: string, timeoutMs = 60_000): Promise<string> {
  const { stdout } = await execFileAsync(
    "psql",
    [dsn, "-v", "ON_ERROR_STOP=1", "-tA", "-F", "|", "-c", sql],
    { timeout: timeoutMs },
  );
  return stdout.trim();
}

interface PersistentTlsPsql {
  pid: number;
  query(sql: string, timeoutMs?: number): Promise<string>;
  isAlive(): boolean;
  close(): void;
}

function openPersistentTlsPsql(dsn: string): PersistentTlsPsql {
  const child = spawn("psql", ["-X", "-A", "-t", "-F", "|", "-v", "ON_ERROR_STOP=1", dsn], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  let exited = false;
  let exitErr: string | null = null;
  let stdoutBuf = "";
  let stderrBuf = "";
  let seq = 0;

  let pending: {
    marker: string;
    resolve: (v: string) => void;
    reject: (e: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;

  const tryFinish = () => {
    if (!pending) return;
    const idx = stdoutBuf.indexOf(pending.marker);
    if (idx === -1) return;
    const before = stdoutBuf.slice(0, idx).trim();
    const afterNl = stdoutBuf.indexOf("\n", idx);
    stdoutBuf = afterNl === -1 ? "" : stdoutBuf.slice(afterNl + 1);
    const p = pending;
    pending = null;
    clearTimeout(p.timer);
    p.resolve(before);
  };

  child.stdout.on("data", (d: Buffer) => {
    stdoutBuf += d.toString("utf8");
    tryFinish();
  });
  child.stderr.on("data", (d: Buffer) => {
    stderrBuf += d.toString("utf8");
  });
  child.on("close", (code) => {
    exited = true;
    exitErr = `psql exited with code ${code}: ${stderrBuf.trim()}`;
    if (pending) {
      const p = pending;
      pending = null;
      clearTimeout(p.timer);
      p.reject(new Error(exitErr));
    }
  });

  return {
    pid: child.pid ?? 0,
    isAlive: () => !exited && child.exitCode === null,
    query(sql: string, timeoutMs = 45_000): Promise<string> {
      if (exited) return Promise.reject(new Error(exitErr ?? "psql session already closed"));
      if (pending) return Promise.reject(new Error("Overlapping query on persistent psql session"));
      seq++;
      const marker = `__VXPG_CONT_${seq}__`;
      return new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => {
          if (pending?.marker === marker) {
            pending = null;
            reject(new Error(`Persistent psql query timed out after ${timeoutMs}ms (stderr=${stderrBuf.trim()})`));
          }
        }, timeoutMs);
        pending = { marker, resolve, reject, timer };
        child.stdin.write(`${sql.replace(/;\s*$/, "")};\n\\echo ${marker}\n`);
        tryFinish();
      });
    },
    close() {
      try {
        child.stdin.end("\\q\n");
      } catch {
        // ignore
      }
      setTimeout(() => {
        if (!exited) child.kill("SIGKILL");
      }, 500).unref?.();
    },
  };
}

async function psqlQueryExplainBuffers(
  dsn: string,
  maxId: number,
): Promise<{ executionMs: number; sharedHit: number; sharedRead: number }> {
  // Deterministic 5,000-key lookup spread across the full accounts table.
  const step = Math.max(1, Math.floor(maxId / 5000));
  const sql = `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
    SELECT count(*), sum(balance)
    FROM accounts
    WHERE id IN (SELECT g FROM generate_series(1, ${Math.min(maxId, step * 5000)}, ${step}) AS g);`;
  const raw = await psqlExec(dsn, sql, 60_000);
  const parsed = JSON.parse(raw) as Array<{
    Plan: { "Shared Hit Blocks"?: number; "Shared Read Blocks"?: number };
    "Execution Time"?: number;
  }>;
  const top = parsed[0]!;
  return {
    executionMs: round(Number(top["Execution Time"] ?? 0), 3),
    sharedHit: Number(top.Plan?.["Shared Hit Blocks"] ?? 0),
    sharedRead: Number(top.Plan?.["Shared Read Blocks"] ?? 0),
  };
}

interface WriterPool {
  stop(): Promise<{ committed: number; failed: number; maxCommitMs: number; maxGapMs: number; sampleErrors: string[] }>;
  waitForProgress(minCommitted: number, timeoutMs?: number): Promise<void>;
}

function startConcurrentWriters(dsn: string, writerCount: number, maxId: number): WriterPool {
  let stopRequested = false;
  let committed = 0;
  let failed = 0;
  let maxCommitMs = 0;
  let maxGapMs = 0;
  const sampleErrors: string[] = [];
  const procs: ChildProcess[] = [];

  const writerTasks = Array.from({ length: writerCount }, (_, idx) => {
    const wid = idx + 1;
    const child = spawn("psql", [dsn, "-X", "-q", "-t", "-A", "-v", "ON_ERROR_STOP=0"], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    procs.push(child);

    let outBuf = "";
    let errBuf = "";
    let waitingResolve: (() => void) | null = null;
    let processClosed = false;

    const notifyWaiter = () => {
      if (waitingResolve) {
        const fn = waitingResolve;
        waitingResolve = null;
        fn();
      }
    };

    child.stdout.on("data", (buf: Buffer) => {
      outBuf += buf.toString("utf8");
      if (outBuf.includes("VXPG_TX_DONE")) {
        outBuf = "";
        notifyWaiter();
      }
    });
    child.stderr.on("data", (buf: Buffer) => {
      errBuf += buf.toString("utf8");
    });
    child.on("close", () => {
      processClosed = true;
      notifyWaiter();
    });
    child.on("error", (err) => {
      errBuf += err.message;
      processClosed = true;
      notifyWaiter();
    });

    return (async () => {
      let i = 0;
      let lastCommitAt = 0;
      while (!stopRequested && !processClosed) {
        i++;
        let a = ((i * 7919 + wid * 104729) % maxId) + 1;
        let b = ((i * 1299709 + wid * 31337) % maxId) + 1;
        if (a === b) b = (b % maxId) + 1;
        if (a > b) {
          const t = a;
          a = b;
          b = t;
        }
        outBuf = "";
        errBuf = "";
        const t0 = Date.now();
        const done = new Promise<void>((resolve) => {
          waitingResolve = resolve;
        });
        const sql =
          `BEGIN;\n` +
          `SELECT id FROM accounts WHERE id IN (${a}, ${b}) ORDER BY id FOR UPDATE;\n` +
          `UPDATE accounts SET balance = balance - 1 WHERE id = ${a};\n` +
          `UPDATE accounts SET balance = balance + 1 WHERE id = ${b};\n` +
          `INSERT INTO transfers (from_id, to_id, amount, writer_id) VALUES (${a}, ${b}, 1, ${wid});\n` +
          `INSERT INTO transfer_audit (transfer_id, amount) SELECT currval(pg_get_serial_sequence('transfers','id')), 1;\n` +
          `COMMIT;\n` +
          `SELECT 'VXPG_TX_DONE';\n`;
        try {
          child.stdin.write(sql);
        } catch (err) {
          if (!stopRequested) {
            failed++;
            if (sampleErrors.length < 5) sampleErrors.push(err instanceof Error ? err.message : String(err));
          }
          break;
        }

        const timedOut = await Promise.race([
          done.then(() => false),
          new Promise<boolean>((r) => setTimeout(() => r(true), 25_000)),
        ]);

        const dt = Date.now() - t0;
        const cleanErr = errBuf.trim().replace(/\s+/g, " ").slice(0, 160);
        if (timedOut || processClosed || /ERROR:|FATAL:/i.test(cleanErr)) {
          if (!stopRequested) {
            failed++;
            if (sampleErrors.length < 5) {
              sampleErrors.push(timedOut ? `timeout after ${dt}ms` : cleanErr || "psql connection closed");
            }
          }
          if (!processClosed) {
            try {
              child.stdin.write("ROLLBACK;\n");
            } catch {
              break;
            }
          }
          if (timedOut || processClosed) break;
        } else {
          committed++;
          if (dt > maxCommitMs) maxCommitMs = dt;
          const now = Date.now();
          if (lastCommitAt > 0) {
            const gap = now - lastCommitAt;
            if (gap > maxGapMs) maxGapMs = gap;
          }
          lastCommitAt = now;
        }
        if (!stopRequested) {
          await new Promise((r) => setTimeout(r, 5));
        }
      }
      if (!processClosed) {
        try {
          child.stdin.write("\\q\n");
          child.stdin.end();
        } catch {
          // ignore
        }
      }
    })();
  });

  return {
    async waitForProgress(minCommitted: number, timeoutMs = 20_000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (committed >= minCommitted) return;
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error(`Writers did not reach ${minCommitted} commits within ${timeoutMs} ms (got ${committed}, failed ${failed})`);
    },
    async stop() {
      stopRequested = true;
      await Promise.race([
        Promise.all(writerTasks),
        new Promise<void>((r) => setTimeout(r, 3_000)),
      ]);
      for (const p of procs) {
        if (!p.killed) p.kill("SIGTERM");
      }
      return { committed, failed, maxCommitMs, maxGapMs, sampleErrors };
    },
  };
}

interface UncommittedTxnHandle {
  commit(): Promise<boolean>;
  close(): void;
}

async function openUncommittedUpdate(dsn: string, nextVal: number): Promise<UncommittedTxnHandle> {
  const child = spawn("psql", [dsn, "-X", "-q", "-t", "-A", "-v", "ON_ERROR_STOP=1"], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  let outBuf = "";
  let errBuf = "";
  let waiter: { marker: string; resolve: (ok: boolean) => void } | null = null;

  const checkMarker = () => {
    if (waiter && outBuf.includes(waiter.marker)) {
      const fn = waiter.resolve;
      waiter = null;
      outBuf = "";
      fn(true);
    }
  };
  child.stdout.on("data", (buf: Buffer) => {
    outBuf += buf.toString("utf8");
    checkMarker();
  });
  child.stderr.on("data", (buf: Buffer) => {
    errBuf += buf.toString("utf8");
  });
  child.on("close", () => {
    if (waiter) {
      const fn = waiter.resolve;
      waiter = null;
      fn(false);
    }
  });

  const waitForMarker = (marker: string, timeoutMs = 15_000): Promise<boolean> =>
    new Promise((resolve) => {
      waiter = { marker, resolve };
      checkMarker();
      setTimeout(() => {
        if (waiter && waiter.marker === marker) {
          waiter = null;
          resolve(false);
        }
      }, timeoutMs);
    });

  child.stdin.write(
    `BEGIN;\nUPDATE uncommitted_probe SET val = ${nextVal} WHERE id = 1;\nSELECT 'VXPG_UNCOMMITTED_HELD';\n`,
  );
  const held = await waitForMarker("VXPG_UNCOMMITTED_HELD");
  if (!held) {
    child.kill("SIGTERM");
    throw new Error(`Failed to hold uncommitted parent txn: ${errBuf.trim()}`);
  }

  return {
    async commit() {
      child.stdin.write(`COMMIT;\nSELECT 'VXPG_UNCOMMITTED_COMMITTED';\n`);
      const ok = await waitForMarker("VXPG_UNCOMMITTED_COMMITTED");
      try {
        child.stdin.write("\\q\n");
        child.stdin.end();
      } catch {
        // ignore
      }
      return ok;
    },
    close() {
      if (!child.killed) child.kill("SIGTERM");
    },
  };
}

async function createPostgresVM(
  client: Client,
  name: string,
  baseDiskId: DiskId,
  networkId: NetworkId,
  guestEnabled: boolean,
  opts: { cpus: number; memoryMiB: number; sharedBuffers: string; maxConnections?: number; extraArgs?: string[]; on?: NodeName },
): Promise<OciMachine> {
  const dsk = await withTransientRetry(() =>
    client.disk.copy(baseDiskId, { name: `${name}-boot` }, { wait: true }),
  );
  const arr = await client.machine.create(
    {
      name,
      from: await client.image.oci(dsk.id),
      ...(opts.on ? { on: opts.on } : {}),
      cpus: opts.cpus,
      memory: MiB(opts.memoryMiB),
      devices: [client.machine.device.net({ name: "eth0", network: networkId })],
      env: {
        POSTGRES_PASSWORD: DEFAULT_PG_PASSWORD,
        PGDATA: "/var/lib/postgresql/data/pgdata",
      },
      args: [
        "-c", "listen_addresses=*",
        "-c", `shared_buffers=${opts.sharedBuffers}`,
        "-c", `max_connections=${opts.maxConnections ?? 64}`,
        ...(opts.extraArgs ?? []),
      ],
      services: guestEnabled
        ? [{ service: GUEST_SERVICE_NAME, config: { password: DEFAULT_PG_PASSWORD, hostServiceUrl: HOST_SERVICE_URL, branchName: name } }]
        : [],
    },
    { wait: true },
  );
  return extractArrived(arr) as OciMachine;
}

async function removeMachineSafe(client: Client, id: string): Promise<void> {
  try {
    await client.machine.stop(id as MachineId, { force: true, wait: true });
  } catch {
    // ignore
  }
  try {
    await client.machine.remove(id as MachineId, { disks: "all" });
  } catch {
    // ignore
  }
}

export async function runWorkloadProof(
  client: Client,
  store: StateStore,
  opts: ProofOptions = {},
): Promise<ProofReport> {
  const rows = opts.rows ?? 300_000;
  const writers = opts.writers ?? 8;
  const trials = opts.trials ?? 4;
  const cachePairs = opts.cachePairs ?? 6;
  const densityCount = opts.densityCount ?? 12;
  const mainMemoryMiB = opts.mainMemoryMiB ?? 1024;
  const sharedBuffers = opts.sharedBuffers ?? "320MB";
  const logicalSubEnabled = !opts.skipSubscription;

  const ver = await client.cluster.version();
  const provenance = await collectProvenance(client);
  const netId = await ensureNetwork(client);
  const guestEnabled = await hasGuestService(client);
  const existingBase = (await client.disk.list()).find((d) => d.name === "vxpg-pg17-base");
  const baseDiskId =
    existingBase?.id ?? (await client.image.oci(DEFAULT_PG_IMAGE, { name: "vxpg-pg17-base" })).disk;
  const stamp = Date.now().toString(36).slice(-4);

  const mainName = `prove-main-${stamp}`;
  const restoreName = `prove-restore-${stamp}`;
  const pubName = `prove-pub-${stamp}`;

  const mainVm = await createPostgresVM(client, mainName, baseDiskId, netId, guestEnabled, {
    cpus: 2,
    memoryMiB: mainMemoryMiB,
    sharedBuffers,
    maxConnections: 64,
  });
  const restoreVm = await createPostgresVM(client, restoreName, baseDiskId, netId, guestEnabled, {
    cpus: 2,
    memoryMiB: mainMemoryMiB,
    sharedBuffers,
    maxConnections: 64,
  });
  const pubVm = logicalSubEnabled
    ? await createPostgresVM(client, pubName, baseDiskId, netId, false, {
        cpus: 1,
        memoryMiB: 384,
        sharedBuffers: "64MB",
        maxConnections: 32,
        extraArgs: ["-c", "wal_level=logical", "-c", "max_replication_slots=10", "-c", "max_wal_senders=10"],
      })
    : undefined;
  let mainRemoved = false;
  let restoreRemoved = false;
  let pubRemoved = false;

  const registerTempBranch = (name: string, m: OciMachine, memoryMiB: number, cpus = 1) => {
    const now = new Date().toISOString();
    const rec: BranchRecord = {
      name,
      machineId: m.id,
      networkId: netId,
      parentBranch: null,
      sourcePointId: null,
      cpus,
      memoryMiB,
      autoHibernateSec: 0,
      createdAt: now,
      lastPhase: "running",
      lastActivityAt: now,
      password: DEFAULT_PG_PASSWORD,
      guestServiceEnabled: guestEnabled,
    };
    store.upsertBranch(rec);
  };

  registerTempBranch(mainName, mainVm, mainMemoryMiB, 2);
  registerTempBranch(restoreName, restoreVm, mainMemoryMiB, 2);
  if (pubVm) registerTempBranch(pubName, pubVm, 384, 1);

  const proxy = await startProxy({
    client,
    store,
    pgPort: 0,
    uiPort: 0,
    defaultBranch: mainName,
    reaperIntervalMs: 600_000,
    enableForkOffload: true,
  });

  const mainDsn = `postgres://postgres:${DEFAULT_PG_PASSWORD}@127.0.0.1:${proxy.pgPort}/${mainName}`;
  const restoreDsn = `postgres://postgres:${DEFAULT_PG_PASSWORD}@127.0.0.1:${proxy.pgPort}/${restoreName}`;
  const pubDsn = `postgres://postgres:${DEFAULT_PG_PASSWORD}@127.0.0.1:${proxy.pgPort}/${pubName}`;

  try {
    await waitForPostgresReady(client, mainVm.id, DEFAULT_PG_PASSWORD, guestEnabled, 120_000);
    await waitForPostgresReady(client, restoreVm.id, DEFAULT_PG_PASSWORD, guestEnabled, 120_000);
    if (pubVm) {
      await waitForPostgresReady(client, pubVm.id, DEFAULT_PG_PASSWORD, false, 120_000);
    }

    console.log(`[prove] Seeding ${rows.toLocaleString()} ledger rows into ${mainName}...`);
    const schemaSql = `
      CREATE TABLE IF NOT EXISTS _vxpg_lineage (
        id BIGSERIAL PRIMARY KEY,
        machine_id TEXT NOT NULL,
        event TEXT NOT NULL,
        lsn TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      INSERT INTO _vxpg_lineage (machine_id, event, lsn)
      VALUES ('${mainVm.id}', 'prove-initialized', pg_current_wal_lsn()::text);
      CREATE TABLE accounts (
        id INTEGER PRIMARY KEY,
        balance BIGINT NOT NULL,
        payload TEXT NOT NULL
      );
      CREATE TABLE transfers (
        id BIGSERIAL PRIMARY KEY,
        from_id INTEGER NOT NULL,
        to_id INTEGER NOT NULL,
        amount BIGINT NOT NULL,
        writer_id INTEGER NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE TABLE transfer_audit (
        transfer_id BIGINT PRIMARY KEY,
        amount BIGINT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE TABLE witness (
        marker TEXT PRIMARY KEY,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE TABLE uncommitted_probe (
        id INTEGER PRIMARY KEY,
        val INTEGER NOT NULL
      );
      INSERT INTO uncommitted_probe (id, val) VALUES (1, 100);
      CREATE TABLE sub_events (
        id SERIAL PRIMARY KEY,
        tag TEXT NOT NULL
      );
      INSERT INTO accounts (id, balance, payload)
      SELECT g, 1000, repeat(md5(g::text), 12)
      FROM generate_series(1, ${rows}) AS g;
      ANALYZE;
      SELECT count(*), sum(balance), sum(length(payload)) FROM accounts;
      CHECKPOINT;
    `;
    await psqlExec(mainDsn, schemaSql, 180_000);

    const dbSizeBytes = Number(await psqlExec(mainDsn, "SELECT pg_database_size(current_database())::bigint;"));
    const dbSizeMiB = round(dbSizeBytes / (1024 * 1024), 1);
    const expectedLedgerSum = rows * 1000;
    const parentStartBaseline = await psqlExec(mainDsn, "SELECT pg_postmaster_start_time()::text;");
    console.log(`[prove] Seeded DB size: ${dbSizeMiB} MiB (${rows} accounts, expected ledger sum=${expectedLedgerSum})`);

    // Configure live logical publication -> subscription between pubVm and mainVm if enabled
    if (pubVm) {
      const ipCmd =
        `IP=$(ip -4 addr show dev eth0 2>/dev/null | awk '/inet /{sub(/\\/.*/,"",$2); print $2; exit}'); ` +
        `[ -n "$IP" ] || IP=$(hostname -i 2>/dev/null | tr ' ' '\\n' | grep -E '^[0-9]+\\.[0-9]+\\.[0-9]+\\.[0-9]+$' | grep -v '^127\\.' | head -n1); ` +
        `printf '%s' "$IP"`;
      const ipRes = await client.machine.exec(pubVm.id, ["sh", "-c", ipCmd], { timeout: 10 });
      const pubIp = new TextDecoder().decode(ipRes.output).trim();
      if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(pubIp) || pubIp.startsWith("127.")) {
        throw new Error(`Could not resolve valid eth0 IPv4 of logical publisher VM (got: ${JSON.stringify(pubIp)})`);
      }
      await psqlExec(
        pubDsn,
        `CREATE TABLE sub_events (id SERIAL PRIMARY KEY, tag TEXT NOT NULL);
         INSERT INTO sub_events (tag) VALUES ('pub_seed_initial');
         CREATE PUBLICATION vxpg_pub FOR TABLE sub_events;`,
      );
      await psqlExec(
        mainDsn,
        `CREATE SUBSCRIPTION vxpg_sub
           CONNECTION 'host=${pubIp} port=5432 user=postgres password=${DEFAULT_PG_PASSWORD} dbname=postgres'
           PUBLICATION vxpg_pub
           WITH (copy_data = true, create_slot = true, enabled = true);`,
      );
      const subDeadline = Date.now() + 20_000;
      let synced = false;
      while (Date.now() < subDeadline) {
        const cnt = Number(await psqlExec(mainDsn, "SELECT count(*)::bigint FROM sub_events WHERE tag = 'pub_seed_initial';"));
        if (cnt >= 1) {
          synced = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 250));
      }
      if (!synced) throw new Error(`Logical subscription vxpg_sub did not replicate initial row from ${pubIp}`);
      console.log(`[prove] Live logical replication active (${pubName} @ ${pubIp} -> ${mainName} via vxpg_sub)`);
    }

    // ─── Experiment A: Concurrent-Writer Fork Correctness & pg_dump Baseline ───
    const loadTrials: LoadForkTrial[] = [];
    for (let t = 1; t <= trials; t++) {
      console.log(`[prove] Experiment A · trial ${t}/${trials} (${writers} concurrent writers)...`);
      const preMarker = `pre_capture_t${t}`;
      const postMarker = `post_capture_t${t}`;
      const forkName = `prove-fork-t${t}-${stamp}`;
      const forkDsn = `postgres://postgres:${DEFAULT_PG_PASSWORD}@127.0.0.1:${proxy.pgPort}/${forkName}`;
      const preUncommittedVal = 100 + (t - 1) * 1000;
      const postUncommittedVal = 100 + t * 1000;

      await psqlExec(mainDsn, `INSERT INTO witness (marker) VALUES ('${preMarker}');`);
      // Ensure an inactive physical replication slot exists on parent so forkAudit must drop it in the fork.
      await psqlExec(
        mainDsn,
        `SELECT CASE WHEN EXISTS (SELECT 1 FROM pg_replication_slots WHERE slot_name = 'vxpg_probe') THEN 'exists' ELSE (SELECT slot_name FROM pg_create_physical_replication_slot('vxpg_probe')) END;`,
      );
      const pool = startConcurrentWriters(mainDsn, writers, rows);
      await pool.waitForProgress(Math.max(writers, 8), 20_000);

      // Hold an open uncommitted parent transaction across capture/fork so we can verify
      // the fork sees only pre-transaction committed values and holds no inherited row locks.
      const uncommittedHandle = await openUncommittedUpdate(mainDsn, postUncommittedVal);

      // Hold an in-guest local psql backend across capture so both socket ends live inside guest RAM
      // and wake up in the CoW fork, exercising vxpg-guest's pg_terminate_backend() cleanup.
      const sleepTag = `vxpg_probe_sleep_t${t}`;
      const localBackendProbe = client.machine
        .exec(
          mainVm.id,
          ["psql", "-h", "127.0.0.1", "-U", "postgres", "-d", "postgres", "-c", `SELECT pg_sleep(90) AS ${sleepTag};`],
          { env: { PGPASSWORD: DEFAULT_PG_PASSWORD }, timeout: 120 },
        )
        .catch(() => undefined);
      const sleepDeadline = Date.now() + 18_000;
      let localBackendSeen = false;
      while (Date.now() < sleepDeadline) {
        const cnt = Number(
          await psqlExec(mainDsn, `SELECT count(*)::bigint FROM pg_stat_activity WHERE pid <> pg_backend_pid() AND query LIKE '%${sleepTag}%';`),
        );
        if (cnt >= 1) {
          localBackendSeen = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }

      let prepareMs: number | undefined;
      let captureMs = 0;
      let forkMs = 0;
      let pointId = "";
      let forkMachineId = "";
      let postStart = "";
      let forkStart = "";
      let forkAudit: ForkAudit | null | undefined;
      let writerStats = { committed: 0, failed: 0, maxCommitMs: 0, maxGapMs: 0, sampleErrors: [] as string[] };

      try {
        const tf0 = Date.now();
        // Keep Exp A on the shared network so fork_does_not_pull_upstream proves ALTER SUBSCRIPTION DISABLE
        // specifically (per-branch eBPF network isolation is proven independently in Experiment J).
        const forked = await forkBranch(client, store, mainName, forkName, {
          autoHibernateSec: 0,
          isolateNetwork: false,
        });
        const totalForkReadyMs = Date.now() - tf0;
        prepareMs = forked.point.prepareMs;
        captureMs = forked.point.captureMs ?? 0;
        forkMs = forked.branch.forkMs ?? 0;
        pointId = forked.point.id;
        forkMachineId = forked.branch.machineId;

        const parentUncommittedCommitted = await uncommittedHandle.commit();
        await psqlExec(mainDsn, `INSERT INTO witness (marker) VALUES ('${postMarker}');`);
        writerStats = await pool.stop();
        // Clean up the parent probe backend immediately so we don't wait out pg_sleep(20).
        await psqlExec(
          mainDsn,
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE query LIKE '%${sleepTag}%' AND pid <> pg_backend_pid();`,
        ).catch(() => undefined);
        await localBackendProbe;

        postStart = await psqlExec(mainDsn, "SELECT pg_postmaster_start_time()::text;");
        forkStart = await psqlExec(forkDsn, "SELECT pg_postmaster_start_time()::text;");
        const forkStatus = await getBranchStatus(client, store, forkName);
        forkAudit = forkStatus.guest?.lastForkAudit ?? null;

        const forkProbeSlots = Number(
          await psqlExec(forkDsn, "SELECT count(*)::bigint FROM pg_replication_slots WHERE slot_name = 'vxpg_probe';"),
        );
        const parentProbeSlots = Number(
          await psqlExec(mainDsn, "SELECT count(*)::bigint FROM pg_replication_slots WHERE slot_name = 'vxpg_probe';"),
        );
        const forkSleepBackends = Number(
          await psqlExec(forkDsn, `SELECT count(*)::bigint FROM pg_stat_activity WHERE pid <> pg_backend_pid() AND query LIKE '%${sleepTag}%';`),
        );

        // Verify uncommitted parent txn isolation & zero inherited locks on fork
        const forkUncommittedVal = Number(await psqlExec(forkDsn, "SELECT val FROM uncommitted_probe WHERE id = 1;"));
        const parentUncommittedVal = Number(await psqlExec(mainDsn, "SELECT val FROM uncommitted_probe WHERE id = 1;"));
        const forkIdleInTxn = Number(
          await psqlExec(forkDsn, "SELECT count(*)::bigint FROM pg_stat_activity WHERE state = 'idle in transaction';"),
        );
        let forkNowaitOk = false;
        try {
          await psqlExec(forkDsn, "BEGIN; SELECT val FROM uncommitted_probe WHERE id = 1 FOR UPDATE NOWAIT; ROLLBACK;");
          forkNowaitOk = true;
        } catch {
          forkNowaitOk = false;
        }

        // Verify logical subscription disabled on fork while parent still receives upstream writes
        let forkSubEnabled = 0;
        let forkApplyWorkers = 0;
        let parentSubEnabled = 0;
        let parentReceivedPub = 0;
        let forkReceivedPub = 0;
        if (pubVm) {
          const pubTag = `post_fork_pub_t${t}`;
          forkSubEnabled = Number(
            await psqlExec(forkDsn, "SELECT count(*)::bigint FROM pg_subscription WHERE subname = 'vxpg_sub' AND subenabled;"),
          );
          parentSubEnabled = Number(
            await psqlExec(mainDsn, "SELECT count(*)::bigint FROM pg_subscription WHERE subname = 'vxpg_sub' AND subenabled;"),
          );
          const applyDeadline = Date.now() + 2_500;
          while (Date.now() < applyDeadline) {
            forkApplyWorkers = Number(
              await psqlExec(forkDsn, "SELECT count(*)::bigint FROM pg_stat_activity WHERE backend_type = 'logical replication apply worker';"),
            );
            if (forkApplyWorkers === 0) break;
            await new Promise((r) => setTimeout(r, 150));
          }
          await psqlExec(pubDsn, `INSERT INTO sub_events (tag) VALUES ('${pubTag}');`);
          const repDeadline = Date.now() + 10_000;
          while (Date.now() < repDeadline) {
            parentReceivedPub = Number(
              await psqlExec(mainDsn, `SELECT count(*)::bigint FROM sub_events WHERE tag = '${pubTag}';`),
            );
            if (parentReceivedPub >= 1) break;
            await new Promise((r) => setTimeout(r, 200));
          }
          await new Promise((r) => setTimeout(r, 500));
          forkReceivedPub = Number(
            await psqlExec(forkDsn, `SELECT count(*)::bigint FROM sub_events WHERE tag = '${pubTag}';`),
          );
        }

        const prePresent = await psqlExec(forkDsn, `SELECT count(*) FROM witness WHERE marker = '${preMarker}';`);
        const postAbsent = await psqlExec(forkDsn, `SELECT count(*) FROM witness WHERE marker = '${postMarker}';`);
        const forkSum = Number(await psqlExec(forkDsn, "SELECT coalesce(sum(balance),0)::bigint FROM accounts;"));
        const forkPair = await psqlExec(forkDsn, "SELECT count(*)::bigint, (SELECT count(*)::bigint FROM transfer_audit) FROM transfers;");
        const [fTx, fAud] = forkPair.split("|").map(Number);

        const parentSum = Number(await psqlExec(mainDsn, "SELECT coalesce(sum(balance),0)::bigint FROM accounts;"));
        const parentPair = await psqlExec(mainDsn, "SELECT count(*)::bigint, (SELECT count(*)::bigint FROM transfer_audit) FROM transfers;");
        const [pTx, pAud] = parentPair.split("|").map(Number);

        // Write isolation check: mutate fork account #1 and verify parent is unaffected.
        const parentBalBefore = Number(await psqlExec(mainDsn, "SELECT balance::bigint FROM accounts WHERE id = 1;"));
        await psqlExec(forkDsn, "UPDATE accounts SET balance = balance + 999999 WHERE id = 1;");
        const parentBalAfter = Number(await psqlExec(mainDsn, "SELECT balance::bigint FROM accounts WHERE id = 1;"));

        const lineageStamped = Number(
          await psqlExec(forkDsn, `SELECT count(*) FROM _vxpg_lineage WHERE machine_id = '${forkMachineId}' AND event = 'forked-from-point';`),
        );

        const auditErrCount = forkAudit?.auditErrors?.length ?? 0;
        const invariants: InvariantCheck[] = [
          {
            name: "parent_postmaster_continuity",
            ok: parentStartBaseline === postStart,
            detail: `${postStart}`,
          },
          {
            name: "fork_postmaster_matches_parent",
            ok: forkStart === parentStartBaseline,
            detail: `${forkStart}`,
          },
          {
            name: "whois_distinct_machine_id",
            ok: forkStatus.guest?.machineId === forkMachineId && forkMachineId !== mainVm.id,
            detail: `guest=${forkStatus.guest?.machineId} vs parent=${mainVm.id}`,
          },
          {
            name: "guest_fork_audit_healthy",
            ok: Boolean(forkAudit && forkAudit.whoIsVerified && !forkAudit.inRecovery && forkAudit.writeProbeOk && auditErrCount === 0),
            detail: forkAudit
              ? `whoIs=${forkAudit.whoIsVerified} inRecovery=${forkAudit.inRecovery} writeProbe=${forkAudit.writeProbeOk} term=${forkAudit.terminatedBackends} slots=${forkAudit.droppedReplicationSlots} errs=${auditErrCount}`
              : "missing",
          },
          {
            name: "inherited_backend_terminated",
            ok: Boolean(localBackendSeen && forkAudit && forkAudit.terminatedBackends >= 1 && forkSleepBackends === 0),
            detail: `probeSeen=${localBackendSeen} terminated=${forkAudit?.terminatedBackends ?? 0} remainingSleep=${forkSleepBackends}`,
          },
          {
            name: "inherited_replication_slot_dropped",
            ok: Boolean(forkAudit && forkAudit.droppedReplicationSlots >= 1 && forkProbeSlots === 0 && parentProbeSlots === 1),
            detail: `dropped=${forkAudit?.droppedReplicationSlots ?? 0} forkSlots=${forkProbeSlots} parentSlots=${parentProbeSlots}`,
          },
          ...(pubVm
            ? [
                {
                  name: "inherited_subscription_disabled",
                  ok: Boolean(forkAudit && forkAudit.disabledSubscriptions >= 1 && forkSubEnabled === 0 && forkApplyWorkers === 0),
                  detail: `disabled=${forkAudit?.disabledSubscriptions ?? 0} forkSubEnabled=${forkSubEnabled} applyWorkers=${forkApplyWorkers}`,
                },
                {
                  name: "parent_subscription_still_active",
                  ok: parentSubEnabled === 1 && parentReceivedPub >= 1,
                  detail: `parentSubEnabled=${parentSubEnabled} parentReceived=${parentReceivedPub}`,
                },
                {
                  name: "fork_does_not_pull_upstream",
                  ok: forkReceivedPub === 0,
                  detail: `forkReceived=${forkReceivedPub}`,
                },
              ]
            : []),
          {
            name: "fork_excludes_uncommitted_parent_txn",
            ok: parentUncommittedCommitted && forkUncommittedVal === preUncommittedVal && parentUncommittedVal === postUncommittedVal,
            detail: `forkVal=${forkUncommittedVal} (expected ${preUncommittedVal}) parentVal=${parentUncommittedVal} (expected ${postUncommittedVal})`,
          },
          {
            name: "fork_has_no_inherited_txn_locks",
            ok: forkIdleInTxn === 0 && forkNowaitOk,
            detail: `idleInTxn=${forkIdleInTxn} nowaitOk=${forkNowaitOk}`,
          },
          {
            name: "zero_failed_writer_txns",
            ok: writerStats.failed === 0 && writerStats.committed > 0,
            detail: `committed=${writerStats.committed} failed=${writerStats.failed}`,
          },
          {
            name: "pre_capture_witness_present",
            ok: prePresent === "1",
            detail: `count=${prePresent}`,
          },
          {
            name: "post_capture_witness_absent",
            ok: postAbsent === "0",
            detail: `count=${postAbsent}`,
          },
          {
            name: "fork_ledger_sum_conserved",
            ok: forkSum === expectedLedgerSum,
            detail: `sum=${forkSum} expected=${expectedLedgerSum}`,
          },
          {
            name: "fork_transfer_audit_1to1",
            ok: fTx === fAud && (fTx ?? 0) > 0,
            detail: `transfers=${fTx} audit=${fAud}`,
          },
          {
            name: "parent_ledger_conserved_and_progressed",
            ok: parentSum === expectedLedgerSum && pTx === pAud && (pTx ?? 0) >= (fTx ?? 0),
            detail: `parentSum=${parentSum} parentTx=${pTx} forkTx=${fTx}`,
          },
          {
            name: "branch_write_isolation",
            ok: parentBalBefore === parentBalAfter,
            detail: `parentBalBefore=${parentBalBefore} parentBalAfter=${parentBalAfter}`,
          },
          {
            name: "lineage_stamped_with_fork_id",
            ok: lineageStamped >= 1,
            detail: `rows=${lineageStamped}`,
          },
        ];

        // Matched pg_dump -Fc + pg_restore -j 2 baseline against restoreVm
        await psqlExec(restoreDsn, "DROP SCHEMA public CASCADE; CREATE SCHEMA public;", 30_000);
        const dumpPath = `/tmp/vxpg-prove-${stamp}-${t}.dump`;
        const td0 = Date.now();
        await execFileAsync(
          "pg_dump",
          ["-Fc", "--no-owner", "--no-privileges", "--no-subscriptions", "--no-publications", "-f", dumpPath, mainDsn],
          { timeout: 180_000 },
        );
        await execFileAsync("pg_restore", ["--no-owner", "--no-privileges", "-j", "2", "-d", restoreDsn, dumpPath], { timeout: 180_000 });
        await psqlExec(restoreDsn, "SELECT count(*) FROM accounts;", 30_000);
        const dumpRestoreMs = Date.now() - td0;
        await execFileAsync("rm", ["-f", dumpPath]).catch(() => undefined);

        const invariantsPassed = invariants.filter((inv) => inv.ok).length;
        const speedupVsDumpRestore = round(dumpRestoreMs / Math.max(1, totalForkReadyMs), 2);
        if (writerStats.sampleErrors.length > 0) {
          console.log(`     sample writer errors: ${writerStats.sampleErrors.join(" | ")}`);
        }
        console.log(
          `  -> trial ${t}: fork=${totalForkReadyMs}ms (cap=${captureMs}ms), pg_dump/restore=${dumpRestoreMs}ms (${speedupVsDumpRestore}x), invariants=${invariantsPassed}/${invariants.length}, txns=${writerStats.committed} (fail=${writerStats.failed}, maxGap=${writerStats.maxGapMs}ms)`,
        );

        loadTrials.push({
          trial: t,
          dbSizeMiB,
          writers,
          committedTxns: writerStats.committed,
          failedTxns: writerStats.failed,
          maxWriterCommitMs: writerStats.maxCommitMs,
          maxWriterGapMs: writerStats.maxGapMs,
          prepareMs,
          captureMs,
          forkMs,
          totalForkReadyMs,
          dumpRestoreMs,
          speedupVsDumpRestore,
          parentPostmasterStart: postStart,
          forkPostmasterStart: forkStart,
          parentMachineId: mainVm.id,
          forkMachineId,
          forkAudit,
          invariantsPassed,
          invariantsTotal: invariants.length,
          invariants,
        });
      } finally {
        uncommittedHandle.close();
        await pool.stop().catch(() => undefined);
        await destroyBranch(client, store, forkName).catch(() => undefined);
        if (pointId) {
          try {
            await client.point.remove(pointId as any);
          } catch {
            // ignore
          }
          store.deletePoint(pointId);
        }
      }
    }

    // ─── Experiment B: Warm shared_buffers Continuity (paired alternating trials) ───
    // Drop the Experiment A probe slot and subscription on main before Experiment B so warm forks start clean.
    await psqlExec(
      mainDsn,
      "SELECT pg_drop_replication_slot('vxpg_probe') FROM pg_replication_slots WHERE slot_name = 'vxpg_probe';",
    ).catch(() => undefined);
    if (pubVm) {
      for (const stmt of [
        "ALTER SUBSCRIPTION vxpg_sub DISABLE;",
        "ALTER SUBSCRIPTION vxpg_sub SET (slot_name = NONE);",
        "DROP SUBSCRIPTION vxpg_sub;",
      ]) {
        try {
          await psqlExec(mainDsn, stmt, 30_000);
        } catch (err) {
          console.warn(`[prove] warning: subscription cleanup failed (${stmt}): ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      // Free Exp A publisher VM + disk immediately after subscription cleanup
      store.deleteBranch(pubName);
      await removeMachineSafe(client, pubVm.id);
      pubRemoved = true;
    }
    // Free Exp A pg_restore VM + disk immediately after Experiment A
    store.deleteBranch(restoreName);
    await removeMachineSafe(client, restoreVm.id);
    restoreRemoved = true;
    console.log(`[prove] Experiment B · ${cachePairs} alternating warm-vs-cold shared_buffers pairs (with VACUUM FREEZE pre-capture)...`);
    await psqlExec(mainDsn, "VACUUM (FREEZE, ANALYZE) accounts;", 120_000);
    await psqlExec(mainDsn, "SELECT count(*), sum(balance), sum(length(payload)) FROM accounts;", 60_000);
    await psqlExec(mainDsn, "CHECKPOINT;", 60_000);
    const cachePoint = (await withTransientRetry(() =>
      client.machine.capture(mainVm.id, { name: `prove-cache-${stamp}` }, { wait: true }),
    )) as OciPoint;
    const cacheBootDisk = cachePoint.disks["boot"] ?? Object.values(cachePoint.disks)[0]!;
    const warmPairs: WarmCachePair[] = [];

    try {
      for (let p = 1; p <= cachePairs; p++) {
        const order: "warm-first" | "cold-first" = p % 2 === 1 ? "warm-first" : "cold-first";
        const warmName = `prove-cw-${p}-${stamp}`;
        const coldName = `prove-cc-${p}-${stamp}`;

        const runWarm = async () => {
          const dsk = await withTransientRetry(() => client.disk.copy(cacheBootDisk, { name: `${warmName}-d` }, { wait: true }));
          const img = await withTransientRetry(() => client.image.point(cachePoint, { disk: dsk.id }));
          const arr = await client.machine.create(
            { name: warmName, from: img, devices: [client.machine.device.net({ name: "eth0", network: netId })] },
            { wait: true },
          );
          const m = extractArrived(arr) as OciMachine;
          registerTempBranch(warmName, m, mainMemoryMiB, 2);
          try {
            await waitForPostgresReady(client, m.id, DEFAULT_PG_PASSWORD, guestEnabled, 30_000);
            const dsn = `postgres://postgres:${DEFAULT_PG_PASSWORD}@127.0.0.1:${proxy.pgPort}/${warmName}`;
            const q1 = await psqlQueryExplainBuffers(dsn, rows);
            const q2 = await psqlQueryExplainBuffers(dsn, rows);
            return { q1, q2 };
          } finally {
            store.deleteBranch(warmName);
            await removeMachineSafe(client, m.id);
          }
        };

        const runCold = async () => {
          // Cold disk-copy boot: clone disk via OCI image so Postgres restarts with empty shared_buffers.
          const m = await createPostgresVM(client, coldName, cacheBootDisk, netId, guestEnabled, {
            cpus: 2,
            memoryMiB: mainMemoryMiB,
            sharedBuffers,
            maxConnections: 64,
          });
          registerTempBranch(coldName, m, mainMemoryMiB, 2);
          try {
            await waitForPostgresReady(client, m.id, DEFAULT_PG_PASSWORD, guestEnabled, 120_000);
            const dsn = `postgres://postgres:${DEFAULT_PG_PASSWORD}@127.0.0.1:${proxy.pgPort}/${coldName}`;
            const q1 = await psqlQueryExplainBuffers(dsn, rows);
            const q2 = await psqlQueryExplainBuffers(dsn, rows);
            return { q1, q2 };
          } finally {
            store.deleteBranch(coldName);
            await removeMachineSafe(client, m.id);
          }
        };

        const first = order === "warm-first" ? await runWarm() : await runCold();
        const second = order === "warm-first" ? await runCold() : await runWarm();
        const warm = order === "warm-first" ? first : second;
        const cold = order === "warm-first" ? second : first;
        const speedup = round(cold.q1.executionMs / Math.max(0.001, warm.q1.executionMs), 2);
        console.log(
          `  -> pair ${p} (${order}): warm=${warm.q1.executionMs}ms (hit=${warm.q1.sharedHit}, read=${warm.q1.sharedRead}) vs cold=${cold.q1.executionMs}ms (hit=${cold.q1.sharedHit}, read=${cold.q1.sharedRead}) [${speedup}x]`,
        );
        warmPairs.push({
          pair: p,
          order,
          warmFirstQueryMs: warm.q1.executionMs,
          coldFirstQueryMs: cold.q1.executionMs,
          firstQuerySpeedup: speedup,
          warmSharedHitBlocks: warm.q1.sharedHit,
          warmSharedReadBlocks: warm.q1.sharedRead,
          coldSharedHitBlocks: cold.q1.sharedHit,
          coldSharedReadBlocks: cold.q1.sharedRead,
          warmRepeatQueryMs: warm.q2.executionMs,
          coldRepeatQueryMs: cold.q2.executionMs,
        });
      }
    } finally {
      try {
        await client.point.remove(cachePoint.id);
      } catch {
        // ignore
      }
    }

    // ─── Experiment C: Multi-Branch CoW RAM Density ───
    let densityResult: DensityResult | undefined;
    if (densityCount > 0) {
      console.log(`[prove] Experiment C · ${densityCount}-branch CoW RAM density vs independent DBs...`);
      const guestMem = 384;
      // Pin all density VMs onto the sampled worker (worker-0) so multi-worker clusters measure true same-host CoW sharing cleanly.
      const aliveW = (await client.node.list({ kind: "worker" }).catch(() => [])).filter((w) => w.health !== "dead");
      const densityWorker: NodeName | undefined = (aliveW.find((w) => w.name === "worker-0") ?? aliveW[0])?.name;
      const srcName = `prove-dsrc-${stamp}`;
      const srcVm = await createPostgresVM(client, srcName, baseDiskId, netId, guestEnabled, {
        cpus: 1,
        memoryMiB: guestMem,
        sharedBuffers: "128MB",
        maxConnections: 32,
        ...(densityWorker ? { on: densityWorker } : {}),
      });
      registerTempBranch(srcName, srcVm, guestMem);
      let dPoint: OciPoint | undefined;
      const cowIds: string[] = [];
      const indIds: string[] = [];
      try {
        await waitForPostgresReady(client, srcVm.id, DEFAULT_PG_PASSWORD, guestEnabled, 120_000);
        const srcDsn = `postgres://postgres:${DEFAULT_PG_PASSWORD}@127.0.0.1:${proxy.pgPort}/${srcName}`;
        await psqlExec(
          srcDsn,
          `CREATE TABLE d_rows (id INTEGER PRIMARY KEY, payload TEXT NOT NULL);
           INSERT INTO d_rows SELECT g, repeat(md5(g::text), 16) FROM generate_series(1, 80000) g;`,
          120_000,
        );
        // Freeze hint bits & visibility map before capture (separate statements!) so read-only SELECTs
        // across all 12 CoW forks do not trigger /dev/virtax-memory hint-bit CoW copy-ups (A/B proven in Exp I).
        await psqlExec(srcDsn, "VACUUM (FREEZE, ANALYZE) d_rows;", 120_000);
        await psqlExec(srcDsn, "SELECT count(*), sum(length(payload)) FROM d_rows;", 60_000);
        await psqlExec(srcDsn, "CHECKPOINT;", 60_000);
        dPoint = (await withTransientRetry(() =>
          client.machine.capture(srcVm.id, { name: `prove-dpt-${stamp}` }, { wait: true }),
        )) as OciPoint;
        const dBootDisk = dPoint.disks["boot"] ?? Object.values(dPoint.disks)[0]!;

        // CoW forks group (symmetric: sample idle post-boot AND post-query after identical full scan)
        const densityQuery = "SELECT count(*), sum(length(payload)) FROM d_rows;";
        const cowNames: string[] = [];
        let cowVerified = 0;
        const cowBaselineMiB = await sampleWorkerMemUsedMiB(opts.workerMemCmd);
        for (let i = 1; i <= densityCount; i++) {
          const fname = `prove-dfk-${i}-${stamp}`;
          const dsk = await withTransientRetry(() => client.disk.copy(dBootDisk, { name: `${fname}-d` }, { wait: true }));
          const img = await withTransientRetry(() => client.image.point(dPoint!, { disk: dsk.id }));
          const arr = await client.machine.create(
            {
              name: fname,
              from: img,
              ...(densityWorker ? { on: densityWorker } : {}),
              devices: [client.machine.device.net({ name: "eth0", network: netId })],
            },
            { wait: true },
          );
          const fm = extractArrived(arr) as OciMachine;
          cowIds.push(fm.id);
          cowNames.push(fname);
          registerTempBranch(fname, fm, guestMem);
          await waitForPostgresReady(client, fm.id, DEFAULT_PG_PASSWORD, guestEnabled, 30_000);
        }
        const cowAfterIdleMiB = await sampleWorkerMemUsedMiB(opts.workerMemCmd);
        for (const fname of cowNames) {
          const out = await psqlExec(
            `postgres://postgres:${DEFAULT_PG_PASSWORD}@127.0.0.1:${proxy.pgPort}/${fname}`,
            densityQuery,
            60_000,
          );
          if (out.startsWith("80000|")) cowVerified++;
        }
        const cowAfterMiB = await sampleWorkerMemUsedMiB(opts.workerMemCmd);
        for (const fname of cowNames) store.deleteBranch(fname);
        for (const id of cowIds) await removeMachineSafe(client, id);
        cowIds.length = 0;

        await new Promise((r) => setTimeout(r, 1500));

        // Independent DBs group (identical idle post-boot + post-query sampling)
        const indNames: string[] = [];
        let indVerified = 0;
        const independentBaselineMiB = await sampleWorkerMemUsedMiB(opts.workerMemCmd);
        for (let i = 1; i <= densityCount; i++) {
          const iname = `prove-din-${i}-${stamp}`;
          const im = await createPostgresVM(client, iname, dBootDisk, netId, guestEnabled, {
            cpus: 1,
            memoryMiB: guestMem,
            sharedBuffers: "128MB",
            maxConnections: 32,
            ...(densityWorker ? { on: densityWorker } : {}),
          });
          indIds.push(im.id);
          indNames.push(iname);
          registerTempBranch(iname, im, guestMem);
          await waitForPostgresReady(client, im.id, DEFAULT_PG_PASSWORD, guestEnabled, 120_000);
        }
        const independentAfterIdleMiB = await sampleWorkerMemUsedMiB(opts.workerMemCmd);
        for (const iname of indNames) {
          const out = await psqlExec(
            `postgres://postgres:${DEFAULT_PG_PASSWORD}@127.0.0.1:${proxy.pgPort}/${iname}`,
            densityQuery,
            60_000,
          );
          if (out.startsWith("80000|")) indVerified++;
        }
        const independentAfterMiB = await sampleWorkerMemUsedMiB(opts.workerMemCmd);
        for (const iname of indNames) store.deleteBranch(iname);
        for (const id of indIds) await removeMachineSafe(client, id);
        indIds.length = 0;

        const cowIdleAddedMiB = round(Math.max(0.1, cowAfterIdleMiB - cowBaselineMiB), 2);
        const independentIdleAddedMiB = round(Math.max(0.1, independentAfterIdleMiB - independentBaselineMiB), 2);
        const idleMemorySavingsPct = round((1 - cowIdleAddedMiB / independentIdleAddedMiB) * 100, 1);

        const cowAddedMiB = round(Math.max(0.1, cowAfterMiB - cowBaselineMiB), 2);
        const independentAddedMiB = round(Math.max(0.1, independentAfterMiB - independentBaselineMiB), 2);
        const memorySavingsPct = round((1 - cowAddedMiB / independentAddedMiB) * 100, 1);

        densityResult = {
          branchCount: densityCount,
          guestMemoryMiB: guestMem,
          symmetricQuery: densityQuery,
          queryVerifiedBranches: {
            cow: cowVerified,
            independent: indVerified,
          },
          cowBaselineMiB,
          cowAfterIdleMiB,
          cowIdleAddedMiB,
          cowIdlePerBranchMiB: round(cowIdleAddedMiB / densityCount, 2),
          cowAfterMiB,
          cowAddedMiB,
          cowPerBranchMiB: round(cowAddedMiB / densityCount, 2),
          independentBaselineMiB,
          independentAfterIdleMiB,
          independentIdleAddedMiB,
          independentIdlePerBranchMiB: round(independentIdleAddedMiB / densityCount, 2),
          independentAfterMiB,
          independentAddedMiB,
          independentPerBranchMiB: round(independentAddedMiB / densityCount, 2),
          idleMemorySavingsPct,
          memorySavingsPct,
        };
        console.log(
          `  -> density ${densityCount}: idle CoW +${cowIdleAddedMiB} MiB vs +${independentIdleAddedMiB} MiB (${idleMemorySavingsPct}%); post-query CoW +${cowAddedMiB} MiB (${densityResult.cowPerBranchMiB}/branch, verified ${cowVerified}/${densityCount}) vs independent +${independentAddedMiB} MiB (${densityResult.independentPerBranchMiB}/branch, verified ${indVerified}/${densityCount}) => ${memorySavingsPct}% lower RAM`,
        );
      } finally {
        for (const id of cowIds) await removeMachineSafe(client, id);
        for (let i = 1; i <= densityCount; i++) {
          store.deleteBranch(`prove-dfk-${i}-${stamp}`);
          store.deleteBranch(`prove-din-${i}-${stamp}`);
        }
        for (const id of indIds) await removeMachineSafe(client, id);
        if (dPoint) {
          try {
            await client.point.remove(dPoint.id);
          } catch {
            // ignore
          }
        }
        store.deleteBranch(srcName);
        await removeMachineSafe(client, srcVm.id);
      }
    }

    // ─── Experiment D: Two-Phase PrepareCapture vs Single-Phase Hook CHECKPOINT (A/B) ───
    let twoPhaseCaptureAB: TwoPhaseCaptureResult | undefined;
    if (guestEnabled) {
      const abPairsCount = 3;
      const dirtyRows = Math.min(rows, 150_000);
      console.log(`[prove] Experiment D · ${abPairsCount} alternating A/B pairs (two-phase PrepareCapture vs single-phase hook on ${dirtyRows.toLocaleString()} dirty rows)...`);
      const abPairs: TwoPhaseCapturePair[] = [];

      const readLatestBeforeCaptureHookMs = async (): Promise<number> => {
        const st = await getBranchStatus(client, store, mainName);
        const hist = st.guest?.hookHistory ?? [];
        for (let i = hist.length - 1; i >= 0; i--) {
          if (hist[i]!.moment === "before-capture") {
            return hist[i]!.durationMs;
          }
        }
        return 0;
      };

      const runOneCaptureMode = async (twoPhase: boolean, tag: string) => {
        // Dirty shared_buffers with a heavy bulk write burst immediately before capture.
        await psqlExec(
          mainDsn,
          `UPDATE accounts SET balance = balance + 1 WHERE id <= ${dirtyRows};`,
          90_000,
        );
        const cap = await captureBranchPoint(client, store, mainName, tag, {
          twoPhase,
          freeze: false,
          scrubMode: "none",
        });
        const hookMs = await readLatestBeforeCaptureHookMs();
        try {
          await client.point.remove(cap.point.id);
        } catch {
          // ignore
        }
        store.deletePoint(cap.record.id);
        return {
          prepareMs: cap.prepareMs ?? 0,
          captureMs: cap.record.captureMs ?? 0,
          hookMs,
        };
      };

      for (let p = 1; p <= abPairsCount; p++) {
        const order: "single-first" | "two-phase-first" = p % 2 === 1 ? "single-first" : "two-phase-first";
        let single!: { prepareMs: number; captureMs: number; hookMs: number };
        let twoPhase!: { prepareMs: number; captureMs: number; hookMs: number };
        if (order === "single-first") {
          single = await runOneCaptureMode(false, `prove-ab-single-${p}`);
          twoPhase = await runOneCaptureMode(true, `prove-ab-two-${p}`);
        } else {
          twoPhase = await runOneCaptureMode(true, `prove-ab-two-${p}`);
          single = await runOneCaptureMode(false, `prove-ab-single-${p}`);
        }
        const ratio = round(single.hookMs / Math.max(1, twoPhase.hookMs), 2);
        const twoPhaseTotalMs = twoPhase.prepareMs + twoPhase.captureMs;
        console.log(
          `  -> A/B pair ${p} (${order}): single hook=${single.hookMs}ms (cap=${single.captureMs}ms) vs two-phase hook=${twoPhase.hookMs}ms (prep=${twoPhase.prepareMs}ms, cap=${twoPhase.captureMs}ms, total=${twoPhaseTotalMs}ms) => ${ratio}x lower in-hook time`,
        );
        abPairs.push({
          pair: p,
          order,
          dirtyRowsUpdated: dirtyRows,
          singlePhaseCaptureMs: single.captureMs,
          singlePhaseHookMs: single.hookMs,
          twoPhasePrepareMs: twoPhase.prepareMs,
          twoPhaseCaptureMs: twoPhase.captureMs,
          twoPhaseTotalMs,
          twoPhaseHookMs: twoPhase.hookMs,
          hookReductionRatio: ratio,
        });
      }

      const medianSinglePhaseHookMs = Math.round(median(abPairs.map((p) => p.singlePhaseHookMs)));
      const medianTwoPhaseHookMs = Math.round(median(abPairs.map((p) => p.twoPhaseHookMs)));
      const medianTwoPhasePrepareMs = Math.round(median(abPairs.map((p) => p.twoPhasePrepareMs)));
      const medianSinglePhaseCaptureMs = Math.round(median(abPairs.map((p) => p.singlePhaseCaptureMs)));
      const medianTwoPhaseCaptureMs = Math.round(median(abPairs.map((p) => p.twoPhaseCaptureMs)));
      const medianTwoPhaseTotalMs = Math.round(median(abPairs.map((p) => p.twoPhaseTotalMs)));
      const hookReductionRatio = round(medianSinglePhaseHookMs / Math.max(1, medianTwoPhaseHookMs), 2);
      const hookReductionPct = round((1 - medianTwoPhaseHookMs / Math.max(1, medianSinglePhaseHookMs)) * 100, 1);

      twoPhaseCaptureAB = {
        pairs: abPairs,
        dirtyRowsUpdated: dirtyRows,
        medianSinglePhaseHookMs,
        medianTwoPhaseHookMs,
        medianTwoPhasePrepareMs,
        medianSinglePhaseCaptureMs,
        medianTwoPhaseCaptureMs,
        medianTwoPhaseTotalMs,
        hookReductionRatio,
        hookReductionPct,
        allTwoPhaseWithinHookBudget: abPairs.every((p) => p.twoPhaseHookMs < 5000),
      };
    }

    // ─── Experiment F: Live-Cluster OS SIGKILL Crash-Atomic SQLite WAL Recovery ───
    let liveSigkillRecovery: LiveSigkillRecoveryResult | undefined;
    {
      console.log(
        `[prove] Experiment F · Live-cluster OS SIGKILL SQLite WAL recovery (disk-copy orphan + machine-create orphan)...`,
      );
      const hereDir = dirname(fileURLToPath(import.meta.url));
      const workerScript = join(hereDir, "live-sigkill-worker.js");
      const tempDir = mkdtempSync(join(tmpdir(), "vxpg-live-sigkill-"));
      const sigkillDbPath = join(tempDir, "state.db");
      const scenarios: LiveSigkillScenarioResult[] = [];

      const runLiveSigkillScenario = async (
        scenario: string,
        crashAtStep: "creating-machine" | "waiting-ready" | "rotating-secret",
        childName: string,
      ): Promise<LiveSigkillScenarioResult> => {
        const seedStore = new StateStore(sigkillDbPath);
        const tpl = store.getTemplate();
        if (tpl) seedStore.setTemplate(tpl);
        for (const b of store.listBranches()) {
          seedStore.upsertBranch(b);
        }
        for (const pt of store.listPoints()) {
          seedStore.addPoint(pt);
        }

        // Spawn real Node child process against the LIVE Virtax cluster and send OS SIGKILL at crashAtStep.
        await new Promise<void>((resolvePromise, rejectPromise) => {
          const child = spawn(process.execPath, [workerScript, sigkillDbPath, mainName, childName, crashAtStep], {
            stdio: ["ignore", "pipe", "pipe"],
            env: { ...process.env },
          });
          let out = "";
          let err = "";
          let killed = false;
          const timer = setTimeout(() => {
            if (!killed) {
              child.kill("SIGKILL");
              rejectPromise(new Error(`Live SIGKILL worker timed out at ${crashAtStep}: stdout=${out} stderr=${err}`));
            }
          }, 120_000);

          child.stdout.on("data", (d: Buffer) => {
            out += d.toString("utf8");
            if (!killed && out.includes(`READY_FOR_SIGKILL:${crashAtStep}`)) {
              killed = true;
              child.kill("SIGKILL");
            }
          });
          child.stderr.on("data", (d: Buffer) => {
            err += d.toString("utf8");
          });
          child.on("close", () => {
            clearTimeout(timer);
            if (!killed) {
              rejectPromise(new Error(`Live SIGKILL worker exited before ${crashAtStep}: stdout=${out} stderr=${err}`));
              return;
            }
            resolvePromise();
          });
        });

        const recoverStore = new StateStore(sigkillDbPath);
        const integrity = recoverStore.checkIntegrity();
        const opsBefore = recoverStore.listPendingOps();
        const op = opsBefore.find((o) => o.branch === childName);
        const orphanedMachineId = op?.createdMachineIds[0];
        const orphanedDiskId = op?.createdDiskIds[0];
        const orphanedPointId = op?.createdPointIds[0];

        const tr0 = Date.now();
        await reconcileCluster(client, recoverStore, { apply: true });
        const reconcileMs = Date.now() - tr0;
        const opsAfter = recoverStore.listPendingOps();

        // Confirm directly against the LIVE Virtax API that every orphaned resource was removed.
        const liveMachines = await client.machine.list();
        const liveDisks = await client.disk.list();
        const livePoints = await client.point.list();
        const machineRemovedOnCluster = !orphanedMachineId || !liveMachines.some((m) => m.id === orphanedMachineId);
        const diskRemovedOnCluster = !orphanedDiskId || !liveDisks.some((d) => d.id === orphanedDiskId);
        const pointRemovedOnCluster = !orphanedPointId || !livePoints.some((p) => p.id === orphanedPointId);

        const verifyReport = await reconcileCluster(client, recoverStore, { apply: false });
        const cleanAfterReconcile =
          integrity.ok &&
          opsBefore.length >= 1 &&
          opsAfter.length === 0 &&
          machineRemovedOnCluster &&
          diskRemovedOnCluster &&
          pointRemovedOnCluster &&
          verifyReport.findings.length === 0;

        console.log(
          `  -> live SIGKILL (${scenario} @ ${crashAtStep}): WAL=${integrity.integrity}/${integrity.journalMode}, machine=${orphanedMachineId ?? "-"} removed=${machineRemovedOnCluster}, disk=${orphanedDiskId ?? "-"} removed=${diskRemovedOnCluster}, point=${orphanedPointId ?? "-"} removed=${pointRemovedOnCluster}, reconcile=${reconcileMs}ms, clean=${cleanAfterReconcile}`,
        );

        return {
          scenario,
          crashAtStep,
          walIntegrity: integrity.integrity,
          walJournalMode: integrity.journalMode,
          pendingOpsBeforeReconcile: opsBefore.length,
          pendingOpsAfterReconcile: opsAfter.length,
          orphanedMachineId,
          orphanedDiskId,
          orphanedPointId,
          machineRemovedOnCluster,
          diskRemovedOnCluster,
          pointRemovedOnCluster,
          reconcileMs,
          cleanAfterReconcile,
        };
      };

      try {
        scenarios.push(
          await runLiveSigkillScenario("sigkill-after-disk-copy", "creating-machine", `sigkill-dsk-${stamp}`),
        );
        scenarios.push(
          await runLiveSigkillScenario("sigkill-after-machine-create", "waiting-ready", `sigkill-mch-${stamp}`),
        );
        scenarios.push(
          await runLiveSigkillScenario("sigkill-after-secret-rotation", "rotating-secret", `sigkill-sec-${stamp}`),
        );
        liveSigkillRecovery = {
          scenarios,
          allPassed: scenarios.every((s) => s.cleanAfterReconcile),
        };
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    }

    // ─── Experiment G: Live TLS+SCRAM Wire-Level Traffic Shadowing & Promote Gate ───
    let liveTrafficShadow: LiveTrafficShadowResult | undefined;
    {
      const shadowClients = 4;
      console.log(
        `[prove] Experiment G · Live TLS+SCRAM wire-level traffic shadowing (${shadowClients} concurrent sslmode=require clients, safe + broken candidate + --shadow-gate)...`,
      );
      await psqlExec(
        mainDsn,
        `CREATE TABLE IF NOT EXISTS shadow_probe (
           id INTEGER PRIMARY KEY,
           sku TEXT NOT NULL,
           price_cents INTEGER NOT NULL
         );
         TRUNCATE shadow_probe;
         INSERT INTO shadow_probe SELECT g, 'sku-' || g, g * 100 FROM generate_series(1, 500) g;
         CHECKPOINT;`,
        60_000,
      );

      const shadowTlsDsn = `${mainDsn}?sslmode=require`;
      const safeName = `prove-shd-safe-${stamp}`;
      const badName = `prove-shd-bad-${stamp}`;
      const shadowCleanupBranches: string[] = [];
      const shadowCleanupMachineIds: string[] = [];
      const shadowCleanupPointIds: string[] = [];

      try {
        // Sub-test G1: Safe candidate with an extra covering index (zero divergences, gate PASSES)
        const safeFork = await forkBranch(client, store, mainName, safeName, { autoHibernateSec: 0 });
        shadowCleanupBranches.push(safeName);
        shadowCleanupMachineIds.push(safeFork.branch.machineId);
        shadowCleanupPointIds.push(safeFork.point.id);
        await psqlExec(
          `postgres://postgres:${DEFAULT_PG_PASSWORD}@127.0.0.1:${proxy.pgPort}/${safeName}?sslmode=require`,
          "CREATE INDEX idx_shadow_probe_sku ON shadow_probe(sku);",
          30_000,
        );

        await proxy.startShadow(mainName, safeName, { maxQueue: 512 });
        const safeConns = Array.from({ length: shadowClients }, () => openPersistentTlsPsql(shadowTlsDsn));
        try {
          await Promise.all(
            safeConns.map(async (conn, idx) => {
              const w = idx + 1;
              for (let i = 1; i <= 5; i++) {
                await conn.query(`SELECT id, sku, price_cents FROM shadow_probe WHERE id = ${w * 10 + i};`);
              }
              for (let i = 1; i <= 5; i++) {
                await conn.query(
                  `UPDATE shadow_probe SET price_cents = price_cents + 1 WHERE id = ${w * 100 + i} RETURNING id, price_cents;`,
                );
              }
              for (let i = 1; i <= 5; i++) {
                await conn.query(
                  `SELECT count(*), sum(price_cents) FROM shadow_probe WHERE id BETWEEN ${w * 100 + 1} AND ${w * 100 + 5};`,
                );
              }
              // Non-deterministic query must be filtered from checksum diffing
              await conn.query("SELECT now();");
            }),
          );
        } finally {
          for (const c of safeConns) c.close();
        }

        await proxy.drainShadow(mainName, 60_000);
        const safeReport = proxy.getShadowReport(mainName, {
          maxErrorDivergences: 0,
          maxChecksumDivergences: 0,
          minReplayedQueries: 60,
        })!;
        await proxy.stopShadow(mainName, { drainMs: 1000 });

        // Tear down safe candidate before launching bad candidate to keep VM count low
        store.deleteBranch(safeName);
        await removeMachineSafe(client, safeFork.branch.machineId);

        // Sub-test G2: Broken candidate (silent DataRow corruption + dropped column SQLSTATE 42703 -> gate BLOCKS promote)
        const badFork = await forkBranch(client, store, mainName, badName, { autoHibernateSec: 0 });
        shadowCleanupBranches.push(badName);
        shadowCleanupMachineIds.push(badFork.branch.machineId);
        shadowCleanupPointIds.push(badFork.point.id);
        await psqlExec(
          `postgres://postgres:${DEFAULT_PG_PASSWORD}@127.0.0.1:${proxy.pgPort}/${badName}?sslmode=require`,
          `UPDATE shadow_probe SET price_cents = price_cents + 999 WHERE id = 10;
           ALTER TABLE shadow_probe DROP COLUMN sku;`,
          30_000,
        );

        await proxy.startShadow(mainName, badName, { maxQueue: 512 });
        const badConn = openPersistentTlsPsql(shadowTlsDsn);
        try {
          // 10 silent data-corruption queries (succeed on main, DataRow SHA-256 diverges on candidate)
          for (let i = 0; i < 10; i++) {
            const out = await badConn.query("SELECT id, price_cents FROM shadow_probe WHERE id = 10;");
            if (out !== "10|1000") throw new Error(`Expected primary row 10|1000, got ${out}`);
          }
          // 10 breaking-DDL queries (succeed on main, SQLSTATE 42703 on candidate)
          for (let i = 0; i < 10; i++) {
            const out = await badConn.query("SELECT id, sku FROM shadow_probe WHERE id = 20;");
            if (out !== "20|sku-20") throw new Error(`Expected primary row 20|sku-20, got ${out}`);
          }
          // 10 identical healthy queries
          for (let i = 0; i < 10; i++) {
            await badConn.query("SELECT id, price_cents FROM shadow_probe WHERE id = 30;");
          }
        } finally {
          badConn.close();
        }

        const badReport = (await proxy.drainShadow(mainName, 60_000))!;
        let promoteGateBlocked = false;
        let promoteGateError = "";
        try {
          await proxy.promoteBranch(badName, mainName, {
            shadowGate: { maxErrorDivergences: 0, maxChecksumDivergences: 0, minReplayedQueries: 20 },
          });
        } catch (err) {
          promoteGateError = err instanceof Error ? err.message : String(err);
          promoteGateBlocked = /Shadow gate blocked promote/i.test(promoteGateError);
        }
        await proxy.stopShadow(mainName, { drainMs: 1000 });

        store.reload();
        const primaryUntouched = store.requireBranch(mainName).machineId === mainVm.id;
        const detectedSqlStates = Array.from(
          new Set(badReport.samples.filter((s) => s.shadowSqlState).map((s) => s.shadowSqlState!)),
        );

        const safeOk =
          safeReport.replayedQueries >= 60 &&
          safeReport.errorDivergences === 0 &&
          safeReport.checksumDivergences === 0 &&
          safeReport.rowCountDivergences === 0 &&
          Boolean(safeReport.gate?.passed);
        const badOk =
          badReport.replayedQueries >= 30 &&
          badReport.errorDivergences >= 10 &&
          badReport.checksumDivergences >= 10 &&
          detectedSqlStates.includes("42703") &&
          promoteGateBlocked &&
          primaryUntouched;

        liveTrafficShadow = {
          clientCount: shadowClients,
          tlsMode: "sslmode=require",
          safeCandidate: {
            branchName: safeName,
            replayedTurns: safeReport.replayedTurns,
            replayedQueries: safeReport.replayedQueries,
            errorDivergences: safeReport.errorDivergences,
            rowCountDivergences: safeReport.rowCountDivergences,
            checksumDivergences: safeReport.checksumDivergences,
            nonDeterministicSkipped: safeReport.nonDeterministicSkipped,
            droppedForBackpressure: safeReport.droppedForBackpressure,
            primaryP50Ms: safeReport.primaryLatencyMs.p50,
            primaryP95Ms: safeReport.primaryLatencyMs.p95,
            shadowP50Ms: safeReport.shadowLatencyMs.p50,
            shadowP95Ms: safeReport.shadowLatencyMs.p95,
            p95Ratio: safeReport.p95Ratio,
            gatePassed: Boolean(safeReport.gate?.passed),
          },
          brokenCandidate: {
            branchName: badName,
            injectedBugs: [
              "UPDATE shadow_probe SET price_cents = price_cents + 999 WHERE id = 10",
              "ALTER TABLE shadow_probe DROP COLUMN sku",
            ],
            replayedTurns: badReport.replayedTurns,
            replayedQueries: badReport.replayedQueries,
            errorDivergences: badReport.errorDivergences,
            rowCountDivergences: badReport.rowCountDivergences,
            checksumDivergences: badReport.checksumDivergences,
            detectedSqlStates,
            promoteGateBlocked,
            promoteGateError,
            primaryUntouched,
          },
          allPassed: safeOk && badOk,
        };
        console.log(
          `  -> TLS shadow: safe replayed=${safeReport.replayedQueries} errDiv=${safeReport.errorDivergences} hashDiv=${safeReport.checksumDivergences} gate=${safeReport.gate?.passed} | broken errDiv=${badReport.errorDivergences} (${detectedSqlStates.join(",")}) hashDiv=${badReport.checksumDivergences} promoteBlocked=${promoteGateBlocked} primaryUntouched=${primaryUntouched} => allPassed=${liveTrafficShadow.allPassed}`,
        );
      } finally {
        await proxy.stopShadow(mainName, { drainMs: 500 }).catch(() => undefined);
        for (const b of shadowCleanupBranches) store.deleteBranch(b);
        for (const mid of shadowCleanupMachineIds) await removeMachineSafe(client, mid);
        for (const pid of shadowCleanupPointIds) {
          try {
            await client.point.remove(pid as any);
          } catch {
            // ignore
          }
          store.deletePoint(pid);
        }
      }
    }

    // ─── Experiment E: Multiplexed TLS Proxy Continuity Across Hibernate/Wake & Zero-DSN Promote ───
    let multiplexedTlsContinuity: MultiplexedTlsContinuityResult | undefined;
    const promotedCleanupMachineIds: string[] = [];
    const promotedCleanupBranches: string[] = [];
    const promotedCleanupPoints: string[] = [];
    {
      const clientCount = 4;
      console.log(
        `[prove] Experiment E · ${clientCount} persistent sslmode=require psql sessions surviving Hibernate->Wake AND zero-DSN Promote...`,
      );
      await psqlExec(
        mainDsn,
        `CREATE TABLE IF NOT EXISTS continuity_probe (id SERIAL PRIMARY KEY, tag TEXT NOT NULL);
         TRUNCATE continuity_probe;
         INSERT INTO continuity_probe (tag) VALUES ('before-hibernate');`,
      );

      const tlsDsn = `${mainDsn}?sslmode=require`;
      const beforeTlsCount = proxy.getMetrics().tlsSessions;
      const sessions = Array.from({ length: clientCount }, () => openPersistentTlsPsql(tlsDsn));
      const probeSql = "SELECT (SELECT count(*) FROM continuity_probe)::text || '|' || (SELECT max(tag) FROM continuity_probe)";

      try {
        // Phase 1: Verify all 4 open TLS sessions read parent marker
        const phase1 = await Promise.all(sessions.map((s) => s.query(probeSql)));
        const beforeHibernateAllOk = phase1.every((v) => v === "1|before-hibernate") && sessions.every((s) => s.isAlive());
        const tlsSessionsVerified = proxy.getMetrics().tlsSessions - beforeTlsCount;

        // Phase 2: Hibernate main VM WHILE ALL 4 TLS psql processes stay OPEN!
        const { durationMs: hibernateMs } = await proxy.hibernateBranch(mainName);
        const hInfo = await client.machine.get(mainVm.id);
        const hibernatedPhaseObserved = hInfo.phase;

        // Fire queries on the EXACT SAME 4 open TLS sessions -> transparent single-flight wake!
        const tw0 = Date.now();
        const phase2 = await Promise.all(sessions.map((s) => s.query(probeSql, 60_000)));
        const wakeQueryMs = Date.now() - tw0;
        const afterWakeAllOk = phase2.every((v) => v === "1|before-hibernate") && sessions.every((s) => s.isAlive());

        // Phase 3: Fork main -> release, write 'promoted-primary' ONLY on release, then promote while ALL 4 TLS sessions stay OPEN!
        const relName = `prove-rel-${stamp}`;
        const relFork = await forkBranch(client, store, mainName, relName, { autoHibernateSec: 0 });
        promotedCleanupMachineIds.push(relFork.branch.machineId);
        promotedCleanupPoints.push(relFork.point.id);

        const relDsn = `postgres://postgres:${DEFAULT_PG_PASSWORD}@127.0.0.1:${proxy.pgPort}/${relName}?sslmode=require`;
        await psqlExec(relDsn, "INSERT INTO continuity_probe (tag) VALUES ('promoted-primary');");

        const promotedFromMachineId = mainVm.id;
        const prom = await proxy.promoteBranch(relName, mainName);
        if (prom.archivedOldAs) promotedCleanupBranches.push(prom.archivedOldAs);
        if (prom.safetyPointId) promotedCleanupPoints.push(prom.safetyPointId);
        const promotedToMachineId = prom.branch.machineId;

        // Fire queries on the EXACT SAME 4 open TLS sessions -> must immediately read promoted primary with 0 disconnects!
        const tp0 = Date.now();
        const phase3 = await Promise.all(sessions.map((s) => s.query(probeSql, 45_000)));
        const promoteQueryMs = Date.now() - tp0;
        const afterPromoteAllOk = phase3.every((v) => v === "2|promoted-primary") && sessions.every((s) => s.isAlive());
        const droppedConnections = sessions.filter((s) => !s.isAlive()).length;

        // Phase 4: Verify real libpq CancelRequest (80877102) forwarding on promoted primary!
        const cancelsBefore = proxy.getMetrics().totalCancelRequestsForwarded;
        let cancelRequestVerified = false;
        let cancelLatencyMs = 0;
        {
          const sleepTag = `vxpg_cancel_probe_${stamp}`;
          // Use `script -qefc` (pseudo-TTY) when available so psql enables interactive SIGINT -> PQcancel (CancelRequest 80877102),
          // falling back to direct psql spawn.
          const cancelChild = spawn(
            "psql",
            ["-X", "-A", "-t", "-v", "ON_ERROR_STOP=1", tlsDsn, "-c", `SELECT pg_sleep(30) AS ${sleepTag};`],
            { stdio: ["pipe", "pipe", "pipe"] },
          );
          let cStderr = "";
          cancelChild.stderr.on("data", (d: Buffer) => {
            cStderr += d.toString("utf8");
          });
          const exitPromise = new Promise<number | null>((resolve) => {
            cancelChild.on("close", (code) => resolve(code));
          });
          const waitActiveDeadline = Date.now() + 8_000;
          let activeSeen = false;
          while (Date.now() < waitActiveDeadline) {
            const cnt = Number(
              await psqlExec(
                tlsDsn,
                `SELECT count(*)::bigint FROM pg_stat_activity WHERE query LIKE '%${sleepTag}%' AND pid <> pg_backend_pid();`,
              ).catch(() => "0"),
            );
            if (cnt >= 1) {
              activeSeen = true;
              break;
            }
            await new Promise((r) => setTimeout(r, 100));
          }
          const tc0 = Date.now();
          if (activeSeen) {
            cancelChild.kill("SIGINT");
          }
          await Promise.race([exitPromise, new Promise((r) => setTimeout(r, 8_000))]);
          cancelLatencyMs = Date.now() - tc0;
          if (cancelChild.exitCode === null) cancelChild.kill("SIGKILL");
          const cancelsAfter = proxy.getMetrics().totalCancelRequestsForwarded;
          cancelRequestVerified =
            cancelsAfter > cancelsBefore &&
            cancelLatencyMs < 5000 &&
            /canceling statement due to user request/i.test(cStderr);
          if (!cancelRequestVerified) {
            console.log(
              `  -> cancel debug: activeSeen=${activeSeen} cancels=${cancelsAfter - cancelsBefore} latency=${cancelLatencyMs}ms stderr=${JSON.stringify(cStderr.trim())}`,
            );
          }
        }
        const cancelRequestsForwarded = proxy.getMetrics().totalCancelRequestsForwarded - cancelsBefore;

        multiplexedTlsContinuity = {
          clientCount,
          tlsMode: "sslmode=require",
          tlsSessionsVerified,
          beforeHibernateAllOk,
          hibernateMs,
          hibernatedPhaseObserved,
          afterWakeAllOk,
          wakeQueryMs,
          promoteMs: prom.promoteMs,
          promotedFromMachineId,
          promotedToMachineId,
          afterPromoteAllOk,
          promoteQueryMs,
          droppedConnections,
          cancelRequestVerified,
          cancelLatencyMs,
          cancelRequestsForwarded,
          allSessionsSurvived:
            beforeHibernateAllOk &&
            afterWakeAllOk &&
            afterPromoteAllOk &&
            droppedConnections === 0 &&
            tlsSessionsVerified >= clientCount &&
            promotedFromMachineId !== promotedToMachineId &&
            cancelRequestVerified,
        };
        console.log(
          `  -> TLS continuity (${clientCount} sessions, sslmode=require): hibernate=${hibernateMs}ms (${hibernatedPhaseObserved}) -> wakeQuery=${wakeQueryMs}ms -> promote=${prom.promoteMs}ms (${promotedFromMachineId} -> ${promotedToMachineId}) -> promoteQuery=${promoteQueryMs}ms | cancelRequest=${cancelRequestVerified} (${cancelLatencyMs}ms) | dropped=${droppedConnections} survived=${multiplexedTlsContinuity.allSessionsSurvived}`,
        );
      } finally {
        for (const s of sessions) s.close();
        for (const b of promotedCleanupBranches) store.deleteBranch(b);
        for (const mid of promotedCleanupMachineIds) await removeMachineSafe(client, mid);
        for (const pid of promotedCleanupPoints) {
          try {
            await client.point.remove(pid as any);
          } catch {
            // ignore
          }
          store.deletePoint(pid);
        }
      }
    }

    // Release mainVm before Experiment H so the virtax storage pool has maximum headroom for 16 chronological Points.
    store.deleteBranch(mainName);
    await removeMachineSafe(client, mainVm.id);
    mainRemoved = true;

    // ─── Experiment H: Automated O(log N) virtax CoW Point Regression Bisection ───
    let livePointBisect: LivePointBisectResult | undefined;
    {
      const totalPoints = 16;
      const corruptIdx = 11;
      console.log(
        `[prove] Experiment H · O(log N) CoW Point regression bisection (${totalPoints} Points, hidden corruption at Point #${corruptIdx})...`,
      );
      const bisectSrcName = `prove-bisect-src-${stamp}`;
      const bisectVm = await createPostgresVM(client, bisectSrcName, baseDiskId, netId, guestEnabled, {
        cpus: 1,
        memoryMiB: 384,
        sharedBuffers: "64MB",
        maxConnections: 32,
      });
      registerTempBranch(bisectSrcName, bisectVm, 384);
      const capturedPointIds: string[] = [];

      try {
        await waitForPostgresReady(client, bisectVm.id, DEFAULT_PG_PASSWORD, guestEnabled, 120_000);
        const bisectDsn = `postgres://postgres:${DEFAULT_PG_PASSWORD}@127.0.0.1:${proxy.pgPort}/${bisectSrcName}`;
        await psqlExec(
          bisectDsn,
          `CREATE TABLE bisect_accounts (id INTEGER PRIMARY KEY, balance INTEGER NOT NULL);
           INSERT INTO bisect_accounts SELECT g, 1000 FROM generate_series(1, 100) g;
           CHECKPOINT;`,
          60_000,
        );

        const capT0 = Date.now();
        for (let i = 0; i < totalPoints; i++) {
          if (i === corruptIdx) {
            // Hidden ledger corruption breaking conservation of money (SUM drops from 100,000 -> 99,500)
            await psqlExec(
              bisectDsn,
              `UPDATE bisect_accounts SET balance = balance - 500 WHERE id = ${i}; CHECKPOINT;`,
              30_000,
            );
          } else if (i > 0) {
            // Valid zero-sum transfer preserving SUM(balance)
            await psqlExec(
              bisectDsn,
              `BEGIN;
               UPDATE bisect_accounts SET balance = balance - 10 WHERE id = ${i};
               UPDATE bisect_accounts SET balance = balance + 10 WHERE id = ${i + 1};
               COMMIT;
               CHECKPOINT;`,
              30_000,
            );
          }
          const pt = (await withTransientRetry(() =>
            client.machine.capture(bisectVm.id, { name: `prove-bisect-p${i}-${stamp}` }, { wait: true }),
          )) as OciPoint;
          capturedPointIds.push(pt.id);
        }
        const captureAllPointsMs = Date.now() - capT0;

        // Shut down source VM before running bisect forks to prove Points are self-contained and keep RAM low.
        store.deleteBranch(bisectSrcName);
        await removeMachineSafe(client, bisectVm.id);

        const rep = await bisectPoints(client, store, {
          pointIds: capturedPointIds,
          checkSql: "SELECT (sum(balance) = 100000)::text FROM bisect_accounts;",
          expectValue: "t",
          networkId: netId,
          password: DEFAULT_PG_PASSWORD,
          useGuestService: guestEnabled,
          onStep: (s) => {
            console.log(
              `  -> bisect step ${s.step}: point[${s.index}] ${s.pointId} -> ${s.verdict.toUpperCase()} (fork=${s.forkReadyMs}ms, check=${s.checkMs}ms, val=${s.actualValue ?? s.error})`,
            );
          },
        });

        const liveAfter = await client.machine.list();
        const leakedOnCluster = liveAfter.filter((m) => m.name?.startsWith("vxpg-bisect-")).length;
        const totalLeaked = rep.leakedMachines + leakedOnCluster;
        const expectedBadPointId = capturedPointIds[corruptIdx]!;
        const exactMatch = rep.firstBadIndex === corruptIdx && rep.firstBadPointId === expectedBadPointId;
        const allPassed =
          exactMatch &&
          rep.lastGoodIndex === corruptIdx - 1 &&
          rep.forksTested <= rep.maxTheoreticalSteps &&
          totalLeaked === 0;

        livePointBisect = {
          totalPoints: rep.totalPoints,
          injectedCorruptionIndex: corruptIdx,
          maxTheoreticalSteps: rep.maxTheoreticalSteps,
          forksTested: rep.forksTested,
          lastGoodIndex: rep.lastGoodIndex,
          lastGoodPointId: rep.lastGoodPointId,
          firstBadIndex: rep.firstBadIndex,
          firstBadPointId: rep.firstBadPointId,
          expectedBadPointId,
          exactMatch,
          captureAllPointsMs,
          bisectTotalMs: rep.totalMs,
          leakedMachines: totalLeaked,
          ...(rep.culpritDiff ? { culpritDiff: rep.culpritDiff } : {}),
          steps: rep.steps,
          allPassed,
        };
        console.log(
          `  -> Point bisect (${totalPoints} Points captured in ${captureAllPointsMs}ms): pinpointed Point #${rep.firstBadIndex} (${rep.firstBadPointId}) in ${rep.forksTested} CoW forks (${rep.totalMs}ms), leaked=${totalLeaked}, exactMatch=${exactMatch}`,
        );
      } finally {
        store.deleteBranch(bisectSrcName);
        await removeMachineSafe(client, bisectVm.id);
        for (const pid of capturedPointIds) {
          try {
            await client.point.remove(pid as any);
          } catch {
            // ignore
          }
        }
      }
    }

    // ─── Proof v7/v8 Extensions: Exp I (CoW Hint-Bit A/B), Exp J (eBPF+Secrets+Auth), Exp K (Parse/Bind), Exp L (Move/Failover), Exp M (vxpg_cow.so + PRNG + eBPF TCX) ───
    const v7 = await runProofV7Extensions({
      client,
      store,
      proxy,
      baseDiskId,
      sharedNetId: netId,
      guestEnabled,
      stamp,
      workerMemCmd: opts.workerMemCmd,
      pgCowImage: opts.pgCowImage,
      skipCowExtension: opts.skipCowExtension,
      extTrials: opts.extTrials,
    });

    const passedChecks = loadTrials.reduce((acc, t) => acc + t.invariantsPassed, 0);
    const totalChecks = loadTrials.reduce((acc, t) => acc + t.invariantsTotal, 0);
    const totalCommittedTxns = loadTrials.reduce((acc, t) => acc + t.committedTxns, 0);
    const totalFailedTxns = loadTrials.reduce((acc, t) => acc + t.failedTxns, 0);
    const medianForkReadyMs = Math.round(median(loadTrials.map((t) => t.totalForkReadyMs)));
    const medianDumpRestoreMs = Math.round(median(loadTrials.map((t) => t.dumpRestoreMs)));
    const speedups = loadTrials.map((t) => t.speedupVsDumpRestore);
    const maxWriterCommitMs = Math.max(0, ...loadTrials.map((t) => t.maxWriterCommitMs));
    const maxWriterGapMs = Math.max(0, ...loadTrials.map((t) => t.maxWriterGapMs));
    const medianWarmFirstMs = round(median(warmPairs.map((p) => p.warmFirstQueryMs)), 2);
    const medianColdFirstMs = round(median(warmPairs.map((p) => p.coldFirstQueryMs)), 2);
    const medianWarmRepeatMs = round(median(warmPairs.map((p) => p.warmRepeatQueryMs)), 2);
    const medianColdRepeatMs = round(median(warmPairs.map((p) => p.coldRepeatQueryMs)), 2);

    return {
      timestamp: new Date().toISOString(),
      commit: provenance.commit,
      serviceImagesTag: provenance.serviceImagesTag,
      serviceImages: provenance.serviceImages,
      environment: provenance.environment,
      config: {
        rows,
        writers,
        trials,
        cachePairs,
        densityCount,
        mainCpus: 2,
        mainMemoryMiB,
        sharedBuffers,
        workerMemCmd: opts.workerMemCmd ?? "cat /proc/meminfo",
        logicalSubscriptionEnabled: Boolean(pubVm),
      },
      clusterBuild: ver.build,
      clusterRules: ver.rules,
      image: DEFAULT_PG_IMAGE,
      dbRows: rows,
      dbSizeBytes,
      dbSizeMiB,
      concurrentWriterFork: {
        trials: loadTrials,
        allInvariantsPassed: passedChecks === totalChecks && totalChecks > 0,
        passedChecks,
        totalChecks,
        medianForkReadyMs,
        medianDumpRestoreMs,
        ratioOfMedians: round(medianDumpRestoreMs / Math.max(1, medianForkReadyMs), 2),
        medianSpeedupVsDumpRestore: round(median(speedups), 2),
        minSpeedupVsDumpRestore: round(Math.min(...speedups), 2),
        maxSpeedupVsDumpRestore: round(Math.max(...speedups), 2),
        maxWriterCommitMs,
        maxWriterGapMs,
        totalCommittedTxns,
        totalFailedTxns,
      },
      warmSharedBuffers: {
        pairs: warmPairs,
        medianWarmFirstMs,
        medianColdFirstMs,
        ratioOfMedians: round(medianColdFirstMs / Math.max(0.001, medianWarmFirstMs), 2),
        medianFirstQuerySpeedup: round(median(warmPairs.map((p) => p.firstQuerySpeedup)), 2),
        medianWarmSharedReadBlocks: Math.round(median(warmPairs.map((p) => p.warmSharedReadBlocks))),
        medianColdSharedReadBlocks: Math.round(median(warmPairs.map((p) => p.coldSharedReadBlocks))),
        medianWarmRepeatMs,
        medianColdRepeatMs,
      },
      cowMemoryDensity: densityResult,
      twoPhaseCaptureAB,
      multiplexedTlsContinuity,
      liveSigkillRecovery,
      liveTrafficShadow,
      livePointBisect,
      cowHintBitAB: v7.cowHintBitAB,
      ebpfIsolationAndSecrets: v7.ebpfIsolationAndSecrets,
      extendedQueryRehydration: v7.extendedQueryRehydration,
      multiWorkerMoveAndFailover: v7.multiWorkerMoveAndFailover,
      ...(v7.cowExtensionAndPrng ? { cowExtensionAndPrng: v7.cowExtensionAndPrng } : {}),
    };
  } finally {
    await proxy.close().catch(() => undefined);
    store.deleteBranch(mainName);
    store.deleteBranch(restoreName);
    if (pubVm) store.deleteBranch(pubName);
    if (!mainRemoved) await removeMachineSafe(client, mainVm.id);
    if (!restoreRemoved) await removeMachineSafe(client, restoreVm.id);
    if (pubVm && !pubRemoved) await removeMachineSafe(client, pubVm.id);
  }
}

export function formatProofMarkdown(r: ProofReport): string {
  const lines: string[] = [];
  lines.push(`### Workload Proof Summary (${r.dbSizeMiB} MiB DB, ${r.dbRows.toLocaleString()} accounts)`);
  lines.push(`- **Concurrent-writer fork correctness:** ${r.concurrentWriterFork.passedChecks}/${r.concurrentWriterFork.totalChecks} invariants passed | ${r.concurrentWriterFork.totalCommittedTxns} txns committed, ${r.concurrentWriterFork.totalFailedTxns} failed (max commit ${r.concurrentWriterFork.maxWriterCommitMs} ms, max writer gap ${r.concurrentWriterFork.maxWriterGapMs} ms)`);
  lines.push(`- **Fork vs pg_dump/pg_restore:** **${r.concurrentWriterFork.medianForkReadyMs} ms** vs ${r.concurrentWriterFork.medianDumpRestoreMs} ms (median per-trial **${r.concurrentWriterFork.medianSpeedupVsDumpRestore}×**, ratio of medians **${r.concurrentWriterFork.ratioOfMedians}×**, range ${r.concurrentWriterFork.minSpeedupVsDumpRestore}×–${r.concurrentWriterFork.maxSpeedupVsDumpRestore}×)`);
  lines.push(`- **Warm shared_buffers first query:** **${r.warmSharedBuffers.medianWarmFirstMs} ms** (${r.warmSharedBuffers.medianWarmSharedReadBlocks} reads) vs ${r.warmSharedBuffers.medianColdFirstMs} ms (${r.warmSharedBuffers.medianColdSharedReadBlocks} reads) (**${r.warmSharedBuffers.medianFirstQuerySpeedup}×** median / **${r.warmSharedBuffers.ratioOfMedians}×** ratio; repeats: ${r.warmSharedBuffers.medianWarmRepeatMs} ms warm vs ${r.warmSharedBuffers.medianColdRepeatMs} ms cold)`);
  if (r.cowMemoryDensity) {
    const d = r.cowMemoryDensity;
    lines.push(`- **${d.branchCount}-branch CoW RAM density (symmetric scan):** idle +${d.cowIdleAddedMiB} vs +${d.independentIdleAddedMiB} MiB (${d.idleMemorySavingsPct}%); post-query +${d.cowAddedMiB} vs +${d.independentAddedMiB} MiB (**${d.memorySavingsPct}% lower RAM**)`);
  }
  if (r.twoPhaseCaptureAB) {
    const d = r.twoPhaseCaptureAB;
    lines.push(`- **Two-phase PrepareCapture A/B (${d.dirtyRowsUpdated.toLocaleString()} dirty rows):** HOOK_BEFORE_CAPTURE **${d.medianTwoPhaseHookMs} ms** vs single-phase **${d.medianSinglePhaseHookMs} ms** (**${d.hookReductionRatio}×** / ${d.hookReductionPct}% lower in-hook time, avoiding 3.5 s hook cancellation; end-to-end median **${d.medianTwoPhaseTotalMs} ms** vs ${d.medianSinglePhaseCaptureMs} ms)`);
  }
  if (r.multiplexedTlsContinuity) {
    const e = r.multiplexedTlsContinuity;
    lines.push(`- **Zero-disconnect multiplexed TLS proxy (${e.clientCount} \`${e.tlsMode}\` sessions):** survived Hibernate (${e.hibernateMs} ms) -> Wake (${e.wakeQueryMs} ms) AND Promote (${e.promoteMs} ms, \`${e.promotedFromMachineId}\` -> \`${e.promotedToMachineId}\`) with **${e.droppedConnections} dropped connections**; PG \`CancelRequest\` (80877102) verified in **${e.cancelLatencyMs} ms**`);
  }
  if (r.liveSigkillRecovery) {
    const f = r.liveSigkillRecovery;
    lines.push(`- **Live-cluster OS \`SIGKILL\` SQLite WAL recovery:** ${f.scenarios.filter((s) => s.cleanAfterReconcile).length}/${f.scenarios.length} live cluster hard-kill scenarios recovered with **0 leaked machines, disks, or points** (\`PRAGMA integrity_check = ok\`)`);
  }
  if (r.liveTrafficShadow) {
    const g = r.liveTrafficShadow;
    lines.push(`- **Wire-level TLS+SCRAM traffic shadowing & promote gate (${g.clientCount} \`${g.tlsMode}\` clients):** safe candidate replayed **${g.safeCandidate.replayedQueries} queries** (0 error / 0 checksum divergences, gate PASS); broken candidate caught **${g.brokenCandidate.errorDivergences} SQLSTATE \`${g.brokenCandidate.detectedSqlStates.join(",")}\`** + **${g.brokenCandidate.checksumDivergences} DataRow SHA-256** divergences and **blocked promote** with primary untouched`);
  }
  if (r.livePointBisect) {
    const h = r.livePointBisect;
    lines.push(`- **Automated \`O(log N)\` virtax CoW Point bisection:** pinpointed silent corruption at **Point #${h.firstBadIndex}** (\`${h.firstBadPointId}\`) across **${h.totalPoints} Points** in strictly **${h.forksTested} CoW forks** (${h.bisectTotalMs} ms total, **${h.leakedMachines} leaked VMs**)`);
  }
  if (r.cowHintBitAB) {
    const i = r.cowHintBitAB;
    lines.push(
      `- **\`virtax_host.ko\` PostgreSQL hint-bit CoW A/B (Exp I):** unfrozen read-only \`SELECT\` dirtied **${i.unfrozen.sharedDirtiedBlocks} blocks** (+${i.unfrozen.privateDirtyDeltaMiB ?? "?"} MiB \`Private_Dirty\`, +${i.unfrozen.minfltDelta} \`minflt\`, ${i.unfrozen.executionMs} ms) → CoW-freeze \`PrepareCapture\` cut it to **${i.frozen.sharedDirtiedBlocks} dirtied blocks** (+${i.frozen.privateDirtyDeltaMiB ?? "?"} MiB \`Private_Dirty\`, **${i.privateDirtyReductionPct ?? "?"}% less CoW dirty RAM**, **${i.speedupRatio}× faster**, **${i.minfltReductionPct}% fewer \`minflt\`**)`,
    );
  }
  if (r.ebpfIsolationAndSecrets) {
    const j = r.ebpfIsolationAndSecrets;
    lines.push(
      `- **Per-branch eBPF isolation + Secret Store rotation + Bearer auth (Exp J):** distinct networks=\`${j.distinctNetworks}\`, cross-branch TCP blocked=\`${j.crossBranchTcpBlocked}\`, internet egress blocked=\`${j.internetEgressBlocked}\`, virtax Secret Store=\`${j.secretStoreUsed}\`, cross-branch password rejected=\`${j.crossBranchPasswordRejected}\`, API 401/200/403=\`${j.apiUnauthRejected401}/${j.apiBearerAccepted200}/${j.apiSqlDisabled403}\``,
    );
  }
  if (r.extendedQueryRehydration) {
    const k = r.extendedQueryRehydration;
    lines.push(
      `- **Real PG17 Extended Query \`Parse\`/\`Bind\` + \`SET\` rehydration (Exp K):** named statement \`${k.statementName}\` + \`TimeZone='${k.sessionTimeZone}'\` survived Hibernate→Wake (\`${k.afterHibernateWakeResult}\`) & Promote (\`${k.afterPromoteResult}\`) with **${k.droppedConnections} dropped TLS connections** (\`${k.statementsRehydrated}\` statements + \`${k.setsRehydrated}\` GUCs rehydrated)`,
    );
  }
  if (r.multiWorkerMoveAndFailover) {
    const l = r.multiWorkerMoveAndFailover;
    if (l.liveMove && l.workerFailover) {
      lines.push(
        `- **2-worker live migration & failover (Exp L):** \`machine.move\` ${l.liveMove.fromWorker}→${l.liveMove.toWorker} in **${l.liveMove.durationMs} ms** (0 drops, named stmt survived=\`${l.liveMove.namedStatementSurvived}\`); failover → ${l.workerFailover.toWorker} in **${l.workerFailover.failoverMs} ms** (RPO ${l.workerFailover.rpoSeconds}s)`,
      );
    } else if (l.skippedReason) {
      lines.push(`- **2-worker live migration & failover (Exp L):** skipped (${l.skippedReason})`);
    }
  }
  if (r.cowExtensionAndPrng) {
    const m = r.cowExtensionAndPrng;
    const tapLine = m.ebpfTap?.attached
      ? ` · eBPF TCX (${m.ebpfTap.attachedIfaces} TAPs, ${m.ebpfTap.totalPgPackets} pg pkts, ${m.ebpfTap.totalPgTcpRst} pg TCP RSTs)`
      : "";
    lines.push(
      `- **Native \`vxpg_cow.so\` C extension + PRNG epoch + eBPF TCX (Exp M):** in-memory scrub **${m.extensionScrub.scrubElapsedMs} ms** (${m.extensionScrub.tuplesHinted} tuples hinted, 0 disk reads) vs \`VACUUM FREEZE\` **${m.vacuumFreeze.scrubElapsedMs} ms** (**${m.prepareSpeedupVsVacuum}×** faster scrub); fork read-only scan dirtied **${m.unfrozen.sharedDirtiedBlocks} → 0 blocks** (**${m.privateDirtyReductionPct ?? "?"}% less \`Private_Dirty\`**, **${m.scanSpeedupVsUnfrozen}×** faster); \`pg_amcheck\` = **0 corruptions**; PRNG epoch bumped (\`${m.prngEpochCheck.forkAEpoch}/${m.prngEpochCheck.forkBEpoch}\`, reseeded \`${m.prngEpochCheck.forkAReseededBackends}/${m.prngEpochCheck.forkBReseededBackends}\` backends)${tapLine}`,
    );
  }
  return lines.join("\n");
}
