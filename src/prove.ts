import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { MiB, type Client, type DiskId, type MachineId, type NetworkId, type OciMachine, type OciPoint } from "virtax";
import { GUEST_SERVICE_NAME } from "./guest-rpc.js";
import { startProxy } from "./proxy.js";
import type { StateStore } from "./store.js";
import type { BranchRecord, ForkAudit } from "./types.js";
import {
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
} from "./virtax.js";

const execFileAsync = promisify(execFile);

export interface ProofOptions {
  rows?: number;
  writers?: number;
  trials?: number;
  cachePairs?: number;
  densityCount?: number;
  workerMemCmd?: string;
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
  cowBaselineMiB: number;
  cowAfterMiB: number;
  cowAddedMiB: number;
  cowPerBranchMiB: number;
  independentBaselineMiB: number;
  independentAfterMiB: number;
  independentAddedMiB: number;
  independentPerBranchMiB: number;
  memorySavingsPct: number;
}

export interface ProofReport {
  timestamp: string;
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
    medianSpeedupVsDumpRestore: number;
    totalCommittedTxns: number;
    totalFailedTxns: number;
  };
  warmSharedBuffers: {
    pairs: WarmCachePair[];
    medianWarmFirstMs: number;
    medianColdFirstMs: number;
    medianFirstQuerySpeedup: number;
    medianWarmSharedReadBlocks: number;
    medianColdSharedReadBlocks: number;
  };
  cowMemoryDensity?: DensityResult;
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
  stop(): Promise<{ committed: number; failed: number; maxCommitMs: number; sampleErrors: string[] }>;
  waitForProgress(minCommitted: number, timeoutMs?: number): Promise<void>;
}

function startConcurrentWriters(dsn: string, writerCount: number, maxId: number): WriterPool {
  let stopRequested = false;
  let committed = 0;
  let failed = 0;
  let maxCommitMs = 0;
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
      return { committed, failed, maxCommitMs, sampleErrors };
    },
  };
}

async function createPostgresVM(
  client: Client,
  name: string,
  baseDiskId: DiskId,
  networkId: NetworkId,
  guestEnabled: boolean,
  opts: { cpus: number; memoryMiB: number; sharedBuffers: string; maxConnections?: number },
): Promise<OciMachine> {
  const dsk = await withTransientRetry(() =>
    client.disk.copy(baseDiskId, { name: `${name}-boot` }, { wait: true }),
  );
  const arr = await client.machine.create(
    {
      name,
      from: await client.image.oci(dsk.id),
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

  const ver = await client.cluster.version();
  const netId = await ensureNetwork(client);
  const guestEnabled = await hasGuestService(client);
  const baseImg = await client.image.oci(DEFAULT_PG_IMAGE);
  const stamp = Date.now().toString(36).slice(-4);

  const mainName = `prove-main-${stamp}`;
  const restoreName = `prove-restore-${stamp}`;

  const mainVm = await createPostgresVM(client, mainName, baseImg.disk, netId, guestEnabled, {
    cpus: 2,
    memoryMiB: 1024,
    sharedBuffers: "256MB",
    maxConnections: 64,
  });
  const restoreVm = await createPostgresVM(client, restoreName, baseImg.disk, netId, guestEnabled, {
    cpus: 2,
    memoryMiB: 1024,
    sharedBuffers: "256MB",
    maxConnections: 64,
  });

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

  registerTempBranch(mainName, mainVm, 1024, 2);
  registerTempBranch(restoreName, restoreVm, 1024, 2);

  const proxy = await startProxy({
    client,
    store,
    pgPort: 0,
    uiPort: 0,
    defaultBranch: mainName,
    reaperIntervalMs: 600_000,
  });

  const mainDsn = `postgres://postgres:${DEFAULT_PG_PASSWORD}@127.0.0.1:${proxy.pgPort}/${mainName}`;
  const restoreDsn = `postgres://postgres:${DEFAULT_PG_PASSWORD}@127.0.0.1:${proxy.pgPort}/${restoreName}`;

  try {
    await waitForPostgresReady(client, mainVm.id, DEFAULT_PG_PASSWORD, guestEnabled, 120_000);
    await waitForPostgresReady(client, restoreVm.id, DEFAULT_PG_PASSWORD, guestEnabled, 120_000);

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

    // ─── Experiment A: Concurrent-Writer Fork Correctness & pg_dump Baseline ───
    const loadTrials: LoadForkTrial[] = [];
    for (let t = 1; t <= trials; t++) {
      console.log(`[prove] Experiment A · trial ${t}/${trials} (${writers} concurrent writers)...`);
      const preMarker = `pre_capture_t${t}`;
      const postMarker = `post_capture_t${t}`;
      const forkName = `prove-fork-t${t}-${stamp}`;
      const forkDsn = `postgres://postgres:${DEFAULT_PG_PASSWORD}@127.0.0.1:${proxy.pgPort}/${forkName}`;

      await psqlExec(mainDsn, `INSERT INTO witness (marker) VALUES ('${preMarker}');`);
      const pool = startConcurrentWriters(mainDsn, writers, rows);
      await pool.waitForProgress(Math.max(writers, 8), 20_000);

      let captureMs = 0;
      let forkMs = 0;
      let pointId = "";
      let forkMachineId = "";
      let postStart = "";
      let forkStart = "";
      let forkAudit: ForkAudit | null | undefined;
      let writerStats = { committed: 0, failed: 0, maxCommitMs: 0, sampleErrors: [] as string[] };

      try {
        const tf0 = Date.now();
        const forked = await forkBranch(client, store, mainName, forkName, { autoHibernateSec: 0 });
        const totalForkReadyMs = Date.now() - tf0;
        captureMs = forked.point.captureMs ?? 0;
        forkMs = forked.branch.forkMs ?? 0;
        pointId = forked.point.id;
        forkMachineId = forked.branch.machineId;

        await psqlExec(mainDsn, `INSERT INTO witness (marker) VALUES ('${postMarker}');`);
        writerStats = await pool.stop();

        postStart = await psqlExec(mainDsn, "SELECT pg_postmaster_start_time()::text;");
        forkStart = await psqlExec(forkDsn, "SELECT pg_postmaster_start_time()::text;");
        const forkStatus = await getBranchStatus(client, store, forkName);
        forkAudit = forkStatus.guest?.lastForkAudit ?? null;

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
            ok: Boolean(forkAudit && forkAudit.whoIsVerified && !forkAudit.inRecovery && forkAudit.writeProbeOk),
            detail: forkAudit
              ? `whoIs=${forkAudit.whoIsVerified} inRecovery=${forkAudit.inRecovery} writeProbe=${forkAudit.writeProbeOk} term=${forkAudit.terminatedBackends}`
              : "missing",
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
        await execFileAsync("pg_dump", ["-Fc", "--no-owner", "--no-privileges", "-f", dumpPath, mainDsn], { timeout: 180_000 });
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
          `  -> trial ${t}: fork=${totalForkReadyMs}ms (cap=${captureMs}ms), pg_dump/restore=${dumpRestoreMs}ms (${speedupVsDumpRestore}x), invariants=${invariantsPassed}/${invariants.length}, txns=${writerStats.committed} (fail=${writerStats.failed})`,
        );

        loadTrials.push({
          trial: t,
          dbSizeMiB,
          writers,
          committedTxns: writerStats.committed,
          failedTxns: writerStats.failed,
          maxWriterCommitMs: writerStats.maxCommitMs,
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
    console.log(`[prove] Experiment B · ${cachePairs} alternating warm-vs-cold shared_buffers pairs...`);
    await psqlExec(mainDsn, "SELECT count(*), sum(balance), sum(length(payload)) FROM accounts; CHECKPOINT;", 60_000);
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
          registerTempBranch(warmName, m, 1024);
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
            cpus: 1,
            memoryMiB: 1024,
            sharedBuffers: "256MB",
            maxConnections: 64,
          });
          registerTempBranch(coldName, m, 1024);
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
      const srcName = `prove-dsrc-${stamp}`;
      const srcVm = await createPostgresVM(client, srcName, baseImg.disk, netId, guestEnabled, {
        cpus: 1,
        memoryMiB: guestMem,
        sharedBuffers: "128MB",
        maxConnections: 32,
      });
      registerTempBranch(srcName, srcVm, guestMem);
      let dPoint: OciPoint | undefined;
      const cowIds: string[] = [];
      const indIds: string[] = [];
      try {
        await waitForPostgresReady(client, srcVm.id, DEFAULT_PG_PASSWORD, guestEnabled, 120_000);
        const srcDsn = `postgres://postgres:${DEFAULT_PG_PASSWORD}@127.0.0.1:${proxy.pgPort}/${srcName}`;
        const seedDensitySql = `
          CREATE TABLE d_rows (id INTEGER PRIMARY KEY, payload TEXT NOT NULL);
          INSERT INTO d_rows SELECT g, repeat(md5(g::text), 16) FROM generate_series(1, 80000) g;
          SELECT count(*), sum(length(payload)) FROM d_rows;
          CHECKPOINT;
        `;
        await psqlExec(srcDsn, seedDensitySql, 120_000);
        dPoint = (await withTransientRetry(() =>
          client.machine.capture(srcVm.id, { name: `prove-dpt-${stamp}` }, { wait: true }),
        )) as OciPoint;
        const dBootDisk = dPoint.disks["boot"] ?? Object.values(dPoint.disks)[0]!;

        // CoW forks group
        const cowBaselineMiB = await sampleWorkerMemUsedMiB(opts.workerMemCmd);
        for (let i = 1; i <= densityCount; i++) {
          const fname = `prove-dfk-${i}-${stamp}`;
          const dsk = await withTransientRetry(() => client.disk.copy(dBootDisk, { name: `${fname}-d` }, { wait: true }));
          const img = await withTransientRetry(() => client.image.point(dPoint!, { disk: dsk.id }));
          const arr = await client.machine.create(
            { name: fname, from: img, devices: [client.machine.device.net({ name: "eth0", network: netId })] },
            { wait: true },
          );
          const fm = extractArrived(arr) as OciMachine;
          cowIds.push(fm.id);
          await waitForPostgresReady(client, fm.id, DEFAULT_PG_PASSWORD, guestEnabled, 30_000);
        }
        const cowAfterMiB = await sampleWorkerMemUsedMiB(opts.workerMemCmd);
        for (const id of cowIds) await removeMachineSafe(client, id);
        cowIds.length = 0;

        await new Promise((r) => setTimeout(r, 1500));

        // Independent DBs group
        const independentBaselineMiB = await sampleWorkerMemUsedMiB(opts.workerMemCmd);
        for (let i = 1; i <= densityCount; i++) {
          const iname = `prove-din-${i}-${stamp}`;
          const im = await createPostgresVM(client, iname, dBootDisk, netId, guestEnabled, {
            cpus: 1,
            memoryMiB: guestMem,
            sharedBuffers: "128MB",
            maxConnections: 32,
          });
          indIds.push(im.id);
          registerTempBranch(iname, im, guestMem);
          await waitForPostgresReady(client, im.id, DEFAULT_PG_PASSWORD, guestEnabled, 120_000);
          await psqlExec(`postgres://postgres:${DEFAULT_PG_PASSWORD}@127.0.0.1:${proxy.pgPort}/${iname}`, "SELECT count(*), sum(length(payload)) FROM d_rows;", 60_000);
        }
        const independentAfterMiB = await sampleWorkerMemUsedMiB(opts.workerMemCmd);
        for (let i = 1; i <= densityCount; i++) store.deleteBranch(`prove-din-${i}-${stamp}`);
        for (const id of indIds) await removeMachineSafe(client, id);
        indIds.length = 0;

        const cowAddedMiB = round(Math.max(0.1, cowAfterMiB - cowBaselineMiB), 2);
        const independentAddedMiB = round(Math.max(0.1, independentAfterMiB - independentBaselineMiB), 2);
        const memorySavingsPct = round((1 - cowAddedMiB / independentAddedMiB) * 100, 1);

        densityResult = {
          branchCount: densityCount,
          guestMemoryMiB: guestMem,
          cowBaselineMiB,
          cowAfterMiB,
          cowAddedMiB,
          cowPerBranchMiB: round(cowAddedMiB / densityCount, 2),
          independentBaselineMiB,
          independentAfterMiB,
          independentAddedMiB,
          independentPerBranchMiB: round(independentAddedMiB / densityCount, 2),
          memorySavingsPct,
        };
        console.log(
          `  -> density ${densityCount}: CoW +${cowAddedMiB} MiB (${densityResult.cowPerBranchMiB}/branch) vs independent +${independentAddedMiB} MiB (${densityResult.independentPerBranchMiB}/branch) => ${memorySavingsPct}% lower RAM`,
        );
      } finally {
        for (const id of cowIds) await removeMachineSafe(client, id);
        for (let i = 1; i <= densityCount; i++) store.deleteBranch(`prove-din-${i}-${stamp}`);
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

    const passedChecks = loadTrials.reduce((acc, t) => acc + t.invariantsPassed, 0);
    const totalChecks = loadTrials.reduce((acc, t) => acc + t.invariantsTotal, 0);
    const totalCommittedTxns = loadTrials.reduce((acc, t) => acc + t.committedTxns, 0);
    const totalFailedTxns = loadTrials.reduce((acc, t) => acc + t.failedTxns, 0);

    return {
      timestamp: new Date().toISOString(),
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
        medianForkReadyMs: Math.round(median(loadTrials.map((t) => t.totalForkReadyMs))),
        medianDumpRestoreMs: Math.round(median(loadTrials.map((t) => t.dumpRestoreMs))),
        medianSpeedupVsDumpRestore: round(median(loadTrials.map((t) => t.speedupVsDumpRestore)), 2),
        totalCommittedTxns,
        totalFailedTxns,
      },
      warmSharedBuffers: {
        pairs: warmPairs,
        medianWarmFirstMs: round(median(warmPairs.map((p) => p.warmFirstQueryMs)), 2),
        medianColdFirstMs: round(median(warmPairs.map((p) => p.coldFirstQueryMs)), 2),
        medianFirstQuerySpeedup: round(median(warmPairs.map((p) => p.firstQuerySpeedup)), 2),
        medianWarmSharedReadBlocks: Math.round(median(warmPairs.map((p) => p.warmSharedReadBlocks))),
        medianColdSharedReadBlocks: Math.round(median(warmPairs.map((p) => p.coldSharedReadBlocks))),
      },
      cowMemoryDensity: densityResult,
    };
  } finally {
    await proxy.close().catch(() => undefined);
    store.deleteBranch(mainName);
    store.deleteBranch(restoreName);
    await removeMachineSafe(client, mainVm.id);
    await removeMachineSafe(client, restoreVm.id);
  }
}

export function formatProofMarkdown(r: ProofReport): string {
  const lines: string[] = [];
  lines.push(`### Workload Proof Summary (${r.dbSizeMiB} MiB DB, ${r.dbRows.toLocaleString()} accounts)`);
  lines.push(`- **Concurrent-writer fork correctness:** ${r.concurrentWriterFork.passedChecks}/${r.concurrentWriterFork.totalChecks} invariants passed | ${r.concurrentWriterFork.totalCommittedTxns} txns committed, ${r.concurrentWriterFork.totalFailedTxns} failed`);
  lines.push(`- **Fork vs pg_dump/pg_restore:** **${r.concurrentWriterFork.medianForkReadyMs} ms** vs ${r.concurrentWriterFork.medianDumpRestoreMs} ms (**${r.concurrentWriterFork.medianSpeedupVsDumpRestore}×** faster)`);
  lines.push(`- **Warm shared_buffers first query:** **${r.warmSharedBuffers.medianWarmFirstMs} ms** (${r.warmSharedBuffers.medianWarmSharedReadBlocks} reads) vs ${r.warmSharedBuffers.medianColdFirstMs} ms (${r.warmSharedBuffers.medianColdSharedReadBlocks} reads) (**${r.warmSharedBuffers.medianFirstQuerySpeedup}×** faster)`);
  if (r.cowMemoryDensity) {
    const d = r.cowMemoryDensity;
    lines.push(`- **${d.branchCount}-branch CoW RAM density:** +${d.cowAddedMiB} MiB vs +${d.independentAddedMiB} MiB independent (**${d.memorySavingsPct}% lower memory**)`);
  }
  return lines.join("\n");
}
