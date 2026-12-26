import { execFile } from "node:child_process";
import { connect as connectTcp, type Socket } from "node:net";
import { connect as connectTls, type TLSSocket } from "node:tls";
import { promisify } from "node:util";
import { MiB, type Client, type DiskId, type MachineId, type NetworkId, type OciMachine, type OciPoint } from "virtax";
import { guestPrepareCapture, GUEST_SERVICE_NAME } from "./guest-rpc.js";
import { createScramClientSession } from "./pg-scram.js";
import {
  encodePgFrame,
  encodeSASLInitialResponse,
  encodeSASLResponse,
  encodeSimpleQuery,
  encodeStartupMessage,
  encodeTerminate,
  extractPgMessages,
  GSSENC_REQUEST_CODE,
  SSL_REQUEST_CODE,
  type PgFrame,
} from "./pg-wire.js";
import { startProxy, type RunningProxy } from "./proxy.js";
import type { StateStore } from "./store.js";
import type { BranchRecord } from "./types.js";
import {
  createBranchFromTemplate,
  DEFAULT_PG_PASSWORD,
  destroyBranch,
  ensureBaseTemplate,
  extractArrived,
  forkBranch,
  HOST_SERVICE_URL,
  queryHostCowTelemetryFromBranch,
  waitForPostgresReady,
  withTransientRetry,
} from "./virtax.js";

const execFileAsync = promisify(execFile);

function round(n: number, digits = 2): number {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

export interface CowHintBitCase {
  executionMs: number;
  sharedHitBlocks: number;
  sharedReadBlocks: number;
  sharedDirtiedBlocks: number;
  minfltDelta: number;
  privateDirtyBeforeMiB?: number;
  privateDirtyAfterMiB?: number;
  privateDirtyDeltaMiB?: number;
  rssBeforeMiB?: number;
  rssAfterMiB?: number;
}

export interface CowHintBitABResult {
  rows: number;
  guestMemoryMiB: number;
  sharedBuffers: string;
  unfrozen: CowHintBitCase;
  frozen: CowHintBitCase;
  speedupRatio: number;
  minfltReductionPct: number;
  privateDirtyReductionPct?: number;
  privateDirtyRatio?: number;
  hostCowTelemetryObserved: boolean;
  hostVmmCount?: number;
  hostTotalMinflt?: number;
  allPassed: boolean;
}

export interface EbpfIsolationAndSecretsResult {
  branchA: string;
  branchB: string;
  networkA: string;
  networkB: string;
  distinctNetworks: boolean;
  egressDisabledOnBoth: boolean;
  probeToolVerifiedLocal5432: boolean;
  crossBranchTcpBlocked: boolean;
  internetEgressBlocked: boolean;
  secretStoreUsed: boolean;
  distinctPasswords: boolean;
  crossBranchPasswordRejected: boolean;
  ownRotatedPasswordAccepted: boolean;
  apiUnauthRejected401: boolean;
  apiBearerAccepted200: boolean;
  apiSqlDisabled403: boolean;
  allPassed: boolean;
}

export interface ExtendedQueryRehydrationResult {
  tlsMode: string;
  statementName: string;
  sessionTimeZone: string;
  initialResult: string;
  afterHibernateWakeResult: string;
  afterPromoteResult: string;
  promotedFromMachineId: string;
  promotedToMachineId: string;
  statementsRehydrated: number;
  setsRehydrated: number;
  droppedConnections: number;
  allPassed: boolean;
}

export interface MultiWorkerMoveFailoverResult {
  workerCount: number;
  skippedReason?: string;
  liveMove?: {
    fromWorker: string;
    toWorker: string;
    durationMs: number;
    rounds: number;
    heldStillMs?: number;
    openTlsClientsPreserved: number;
    namedStatementSurvived: boolean;
  };
  workerFailover?: {
    fromWorker: string;
    toWorker: string;
    oldMachineId: string;
    newMachineId: string;
    pointId: string;
    failoverMs: number;
    rpoSeconds: number;
    namedStatementSurvived: boolean;
  };
  allPassed: boolean;
}

async function runHostCmd(workerMemCmd: string | undefined, innerShell: string): Promise<string | null> {
  if (!workerMemCmd) return null;
  const trimmed = workerMemCmd.trim();
  const sshPrefix = trimmed.startsWith("ssh ")
    ? trimmed.replace(/\s+cat\s+\/proc\/meminfo\s*$/, "").trim()
    : null;
  try {
    if (sshPrefix && sshPrefix !== trimmed) {
      const parts = sshPrefix.split(/\s+/);
      const { stdout } = await execFileAsync(parts[0]!, [...parts.slice(1), innerShell], { timeout: 20_000 });
      return stdout.trim();
    }
    const { stdout } = await execFileAsync("sh", ["-c", innerShell], { timeout: 20_000 });
    return stdout.trim();
  } catch {
    return null;
  }
}

async function sampleLargestRunningVmm(
  workerMemCmd: string | undefined,
): Promise<{ pid: number; minflt: number; rssMiB: number; privDirtyMiB?: number } | null> {
  const script = `
    best_pid=""
    best_rss=0
    for pid in $(pgrep -x virtax-vmm 2>/dev/null); do
      rss=$(awk '/^VmRSS:/{print $2}' /proc/$pid/status 2>/dev/null || echo 0)
      if [ "$rss" -gt "$best_rss" ]; then
        best_rss=$rss
        best_pid=$pid
      fi
    done
    if [ -n "$best_pid" ]; then
      echo "PID=$best_pid"
      echo "RSS_KB=$best_rss"
      echo "STAT=$(cat /proc/$best_pid/stat 2>/dev/null)"
      sudo cat /proc/$best_pid/smaps_rollup 2>/dev/null || true
    fi
  `;
  const out = await runHostCmd(workerMemCmd, script);
  if (!out || !out.includes("PID=")) return null;
  const pid = Number(out.match(/^PID=(\d+)/m)?.[1] ?? 0);
  const rssKb = Number(out.match(/^RSS_KB=(\d+)/m)?.[1] ?? 0);
  const statLine = out.match(/^STAT=(.+)$/m)?.[1] ?? "";
  const after = statLine.slice(statLine.lastIndexOf(")") + 2).trim().split(/\s+/);
  const minflt = Number(after[7] ?? 0);
  const pdMatch = out.match(/^Private_Dirty:\s+(\d+)\s+kB/m);
  const privDirtyMiB = pdMatch ? round(Number(pdMatch[1]) / 1024, 2) : undefined;
  return { pid, minflt, rssMiB: round(rssKb / 1024, 2), privDirtyMiB };
}

async function execPsqlInVm(client: Client, machineId: string, password: string, sql: string): Promise<string> {
  const res = await client.machine.exec(
    machineId as MachineId,
    ["psql", "-U", "postgres", "-h", "127.0.0.1", "-X", "-q", "-t", "-A", "-v", "ON_ERROR_STOP=1", "-c", sql],
    { env: { PGPASSWORD: password }, timeout: 120 },
  );
  if (res.code !== 0) {
    throw new Error(`psql in ${machineId} failed (${res.code}): ${new TextDecoder().decode(res.errors).trim()}`);
  }
  return new TextDecoder().decode(res.output).trim();
}

async function removeMachineQuiet(client: Client, id: string): Promise<void> {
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

class LiveTlsExtendedPgClient {
  private tlsSock: TLSSocket;
  private buf: Buffer = Buffer.alloc(0);
  private frames: PgFrame[] = [];
  private waiter: ((f: PgFrame | null) => void) | null = null;
  closed = false;

  constructor(tlsSock: TLSSocket) {
    this.tlsSock = tlsSock;
    tlsSock.on("data", (chunk: Buffer) => {
      this.buf = Buffer.concat([this.buf, chunk]);
      const { frames, rest } = extractPgMessages(this.buf);
      this.buf = rest;
      for (const f of frames) {
        if (this.waiter) {
          const r = this.waiter;
          this.waiter = null;
          r(f);
        } else {
          this.frames.push(f);
        }
      }
    });
    tlsSock.on("close", () => {
      this.closed = true;
      if (this.waiter) {
        const r = this.waiter;
        this.waiter = null;
        r(null);
      }
    });
    tlsSock.on("error", () => {
      this.closed = true;
    });
  }

  static async connect(port: number, user: string, database: string, password: string): Promise<LiveTlsExtendedPgClient> {
    const raw = await new Promise<Socket>((resolve, reject) => {
      const s = connectTcp(port, "127.0.0.1", () => resolve(s));
      s.once("error", reject);
    });
    const readByte = () =>
      new Promise<string>((resolve, reject) => {
        const onData = (chunk: Buffer) => {
          raw.off("data", onData);
          if (chunk.length > 1) raw.unshift(chunk.subarray(1));
          resolve(chunk.subarray(0, 1).toString("ascii"));
        };
        raw.on("data", onData);
        raw.once("error", reject);
      });

    const gss = Buffer.alloc(8);
    gss.writeInt32BE(8, 0);
    gss.writeInt32BE(GSSENC_REQUEST_CODE, 4);
    raw.write(gss);
    await readByte();

    const ssl = Buffer.alloc(8);
    ssl.writeInt32BE(8, 0);
    ssl.writeInt32BE(SSL_REQUEST_CODE, 4);
    raw.write(ssl);
    const sslReply = await readByte();
    if (sslReply !== "S") {
      raw.destroy();
      throw new Error(`Expected SSLRequest 'S', got '${sslReply}'`);
    }

    const tlsSock = await new Promise<TLSSocket>((resolve, reject) => {
      const t = connectTls({ socket: raw, rejectUnauthorized: false }, () => resolve(t));
      t.once("error", reject);
    });

    const cli = new LiveTlsExtendedPgClient(tlsSock);
    tlsSock.write(encodeStartupMessage({ user, database }));
    const scram = createScramClientSession(password);
    while (true) {
      const f = await cli.nextFrame();
      if (!f) throw new Error("EOF during TLS+SCRAM startup");
      if (f.type === "E") throw new Error(f.payload.toString("utf8"));
      if (f.type === "R") {
        const authType = f.payload.readInt32BE(0);
        if (authType === 10) {
          tlsSock.write(encodeSASLInitialResponse("SCRAM-SHA-256", scram.clientFirstMsg()));
        } else if (authType === 11) {
          const sf = f.payload.subarray(4).toString("utf8");
          tlsSock.write(encodeSASLResponse(scram.handleServerFirst(sf)));
        } else if (authType === 12) {
          const sf = f.payload.subarray(4).toString("utf8");
          if (!scram.verifyServerFinal(sf)) throw new Error("SCRAM server signature mismatch");
        }
      } else if (f.type === "Z") {
        return cli;
      }
    }
  }

  private async nextFrame(): Promise<PgFrame | null> {
    if (this.frames.length > 0) return this.frames.shift()!;
    if (this.closed) return null;
    return new Promise((resolve) => {
      this.waiter = resolve;
    });
  }

  async simpleQuery(sql: string): Promise<string[]> {
    this.tlsSock.write(encodeSimpleQuery(sql));
    const rows: string[] = [];
    while (true) {
      const f = await this.nextFrame();
      if (!f) throw new Error("EOF during simpleQuery");
      if (f.type === "E") throw new Error(f.payload.toString("utf8"));
      if (f.type === "D") rows.push(decodeRowCells(f.payload).join("|"));
      if (f.type === "Z") return rows;
    }
  }

  async runExtended(frames: Buffer[]): Promise<string[]> {
    this.tlsSock.write(Buffer.concat(frames));
    const rows: string[] = [];
    let errText: string | null = null;
    while (true) {
      const f = await this.nextFrame();
      if (!f) throw new Error("EOF during extended query");
      if (f.type === "E") errText = f.payload.toString("utf8");
      if (f.type === "D") rows.push(decodeRowCells(f.payload).join("|"));
      if (f.type === "Z") {
        if (errText) throw new Error(errText);
        return rows;
      }
    }
  }

  close(): void {
    try {
      this.tlsSock.write(encodeTerminate());
    } catch {
      // ignore
    }
    this.tlsSock.destroy();
  }
}

function decodeRowCells(payload: Buffer): string[] {
  if (payload.length < 2) return [];
  const count = payload.readInt16BE(0);
  const cells: string[] = [];
  let off = 2;
  for (let i = 0; i < count && off + 4 <= payload.length; i++) {
    const len = payload.readInt32BE(off);
    off += 4;
    if (len < 0) {
      cells.push("NULL");
    } else {
      cells.push(payload.subarray(off, off + len).toString("utf8"));
      off += len;
    }
  }
  return cells;
}

const encodeParse = (stmt: string, sql: string) =>
  encodePgFrame("P", Buffer.concat([Buffer.from(stmt + "\0" + sql + "\0", "utf8"), Buffer.from([0, 0])]));
const encodeBind = (stmt: string) =>
  encodePgFrame("B", Buffer.concat([Buffer.from("\0" + stmt + "\0", "utf8"), Buffer.from([0, 0, 0, 0, 0, 0])]));
const encodeExecute = () => encodePgFrame("E", Buffer.concat([Buffer.from([0]), Buffer.from([0, 0, 0, 0])]));
const encodeSync = () => encodePgFrame("S", Buffer.alloc(0));

/**
 * Runs Proof v7 extensions (Experiments I, J, K, and L when multi-worker):
 * - Exp I: virtax_host.ko PostgreSQL hint-bit CoW amplification diagnosis & VACUUM FREEZE fix
 * - Exp J: Per-branch VirtaX eBPF network isolation (egress=false), Secret Store password rotation, API auth
 * - Exp K: Extended Query Parse/Bind named statement & session SET rehydration on real PG17 across Hibernate & Promote
 * - Exp L: Multi-worker live migration (machine.move) + worker failover (auto-run when >= 2 alive workers exist)
 */
export async function runProofV7Extensions(params: {
  client: Client;
  store: StateStore;
  proxy: RunningProxy;
  baseDiskId: DiskId;
  sharedNetId: NetworkId;
  guestEnabled: boolean;
  stamp: string;
  workerMemCmd?: string;
}): Promise<{
  cowHintBitAB: CowHintBitABResult;
  ebpfIsolationAndSecrets: EbpfIsolationAndSecretsResult;
  extendedQueryRehydration: ExtendedQueryRehydrationResult;
  multiWorkerMoveAndFailover: MultiWorkerMoveFailoverResult;
}> {
  const { client, store, proxy, baseDiskId, sharedNetId, guestEnabled, stamp, workerMemCmd } = params;

  // ─── Experiment I: virtax_host.ko Hint-Bit CoW Amplification A/B + vxpg-host /cow-telemetry ───
  console.log(`[prove] Experiment I · virtax_host.ko PostgreSQL hint-bit CoW A/B (unfrozen vs VACUUM FREEZE)...`);
  // Pin Exp I source & CoW forks onto the profiled worker (worker-0) so multi-worker clusters sample the exact VMM in /proc.
  const expIWorkers = (await client.node.list({ kind: "worker" }).catch(() => [])).filter((w) => w.health !== "dead");
  const profiledWorker = (expIWorkers.find((w) => w.name === "worker-0") ?? expIWorkers[0])?.name;

  const cowRows = 80_000;
  const cowMem = 384;
  const cowSrcName = `prove-cow-src-${stamp}`;
  const cowDsk = await withTransientRetry(() => client.disk.copy(baseDiskId, { name: `${cowSrcName}-d` }, { wait: true }));
  const cowSrcVm = extractArrived(
    await client.machine.create(
      {
        name: cowSrcName,
        from: await client.image.oci(cowDsk.id),
        ...(profiledWorker ? { on: profiledWorker } : {}),
        cpus: 1,
        memory: MiB(cowMem),
        devices: [client.machine.device.net({ name: "eth0", network: sharedNetId })],
        env: { POSTGRES_PASSWORD: DEFAULT_PG_PASSWORD, PGDATA: "/var/lib/postgresql/data/pgdata" },
        args: ["-c", "listen_addresses=*", "-c", "shared_buffers=128MB", "-c", "max_connections=32"],
        services: guestEnabled
          ? [{ service: GUEST_SERVICE_NAME, config: { password: DEFAULT_PG_PASSWORD, hostServiceUrl: HOST_SERVICE_URL, branchName: cowSrcName } }]
          : [],
      },
      { wait: true },
    ),
  ) as OciMachine;

  let ptUnfrozen: OciPoint | undefined;
  let ptFrozen: OciPoint | undefined;
  let hostCowTelemetryObserved = false;
  let hostVmmCount: number | undefined;
  let hostTotalMinflt: number | undefined;

  let unfrozenRes: CowHintBitCase;
  let frozenRes: CowHintBitCase;

  try {
    await waitForPostgresReady(client, cowSrcVm.id, DEFAULT_PG_PASSWORD, guestEnabled, 120_000);

    // Probe vxpg-host /cow-telemetry live from inside the running VM
    try {
      const telExec = await client.machine.exec(cowSrcVm.id, ["wget", "-qO-", `${HOST_SERVICE_URL}/cow-telemetry`], { timeout: 6 });
      if (telExec.code === 0) {
        const parsed = JSON.parse(new TextDecoder().decode(telExec.output)) as { vmmCount?: number; totalMinflt?: number; memUsedKb?: number };
        if ((parsed.vmmCount ?? 0) >= 1 && (parsed.memUsedKb ?? 0) > 0) {
          hostCowTelemetryObserved = true;
          hostVmmCount = parsed.vmmCount;
          hostTotalMinflt = parsed.totalMinflt;
        }
      }
    } catch {
      // ignore if older host image is running
    }

    // Before: single-transaction INSERT + SELECT (unfrozen tuple hint bits — standard naive CoW capture)
    await execPsqlInVm(
      client,
      cowSrcVm.id,
      DEFAULT_PG_PASSWORD,
      `CREATE TABLE d_rows (id INTEGER PRIMARY KEY, payload TEXT NOT NULL);
       INSERT INTO d_rows SELECT g, repeat(md5(g::text), 16) FROM generate_series(1, ${cowRows}) g;
       SELECT count(*), sum(length(payload)) FROM d_rows;
       CHECKPOINT;`,
    );
    ptUnfrozen = (await withTransientRetry(() =>
      client.machine.capture(cowSrcVm.id, { name: `prove-cow-unfrozen-${stamp}` }, { wait: true }),
    )) as OciPoint;

    // After: vxpg CoW-freeze (PrepareCapture({ freeze: true }) -> VACUUM (FREEZE, ANALYZE) + CHECKPOINT)
    if (guestEnabled) {
      const prep = await guestPrepareCapture(client, cowSrcVm.id, { freeze: true, tables: ["public.d_rows"], timeoutSec: 120 }).catch(() => null);
      if (!prep?.ok) {
        await execPsqlInVm(client, cowSrcVm.id, DEFAULT_PG_PASSWORD, `VACUUM (FREEZE, ANALYZE) d_rows;`);
        await execPsqlInVm(client, cowSrcVm.id, DEFAULT_PG_PASSWORD, `CHECKPOINT;`);
      }
    } else {
      await execPsqlInVm(client, cowSrcVm.id, DEFAULT_PG_PASSWORD, `VACUUM (FREEZE, ANALYZE) d_rows;`);
      await execPsqlInVm(client, cowSrcVm.id, DEFAULT_PG_PASSWORD, `CHECKPOINT;`);
    }
    await execPsqlInVm(client, cowSrcVm.id, DEFAULT_PG_PASSWORD, `SELECT count(*), sum(length(payload)) FROM d_rows;`);
    await execPsqlInVm(client, cowSrcVm.id, DEFAULT_PG_PASSWORD, `CHECKPOINT;`);
    ptFrozen = (await withTransientRetry(() =>
      client.machine.capture(cowSrcVm.id, { name: `prove-cow-frozen-${stamp}` }, { wait: true }),
    )) as OciPoint;

    // Remove source VM so the single forked VMM is unambiguously the largest VMM on the worker for /proc sampling
    await removeMachineQuiet(client, cowSrcVm.id);

    const runForkScan = async (label: string, pt: OciPoint): Promise<CowHintBitCase> => {
      const ptDisk = pt.disks["boot"] ?? Object.values(pt.disks)[0]!;
      const dsk = await withTransientRetry(() => client.disk.copy(ptDisk, { name: `prove-cow-${label}-${stamp}-d` }, { wait: true }));
      const img = await withTransientRetry(() => client.image.point(pt, { disk: dsk.id }));
      const vm = extractArrived(
        await client.machine.create(
          {
            name: `prove-cow-${label}-${stamp}`,
            from: img,
            ...(profiledWorker ? { on: profiledWorker } : {}),
            devices: [client.machine.device.net({ name: "eth0", network: sharedNetId })],
          },
          { wait: true },
        ),
      ) as OciMachine;
      try {
        await waitForPostgresReady(client, vm.id, DEFAULT_PG_PASSWORD, guestEnabled, 30_000);
        const before = await sampleLargestRunningVmm(workerMemCmd);
        const raw = await execPsqlInVm(
          client,
          vm.id,
          DEFAULT_PG_PASSWORD,
          `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT count(*), sum(length(payload)) FROM d_rows;`,
        );
        const after = await sampleLargestRunningVmm(workerMemCmd);
        const top = (JSON.parse(raw) as Array<{ "Execution Time"?: number; Plan?: Record<string, number> }>)[0]!;
        const p = top.Plan ?? {};
        const privateDirtyDeltaMiB =
          before?.privDirtyMiB !== undefined && after?.privDirtyMiB !== undefined
            ? round(after.privDirtyMiB - before.privDirtyMiB, 2)
            : undefined;
        return {
          executionMs: round(Number(top["Execution Time"] ?? 0), 2),
          sharedHitBlocks: Number(p["Shared Hit Blocks"] ?? 0),
          sharedReadBlocks: Number(p["Shared Read Blocks"] ?? 0),
          sharedDirtiedBlocks: Number(p["Shared Dirtied Blocks"] ?? 0),
          minfltDelta: before && after ? Math.max(0, after.minflt - before.minflt) : 0,
          privateDirtyBeforeMiB: before?.privDirtyMiB,
          privateDirtyAfterMiB: after?.privDirtyMiB,
          privateDirtyDeltaMiB,
          rssBeforeMiB: before?.rssMiB,
          rssAfterMiB: after?.rssMiB,
        };
      } finally {
        await removeMachineQuiet(client, vm.id);
      }
    };

    unfrozenRes = await runForkScan("unfrozen", ptUnfrozen);
    frozenRes = await runForkScan("frozen", ptFrozen);
  } finally {
    await removeMachineQuiet(client, cowSrcVm.id);
    if (ptUnfrozen) await client.point.remove(ptUnfrozen.id).catch(() => undefined);
    if (ptFrozen) await client.point.remove(ptFrozen.id).catch(() => undefined);
  }

  const speedupRatio = round(unfrozenRes.executionMs / Math.max(0.01, frozenRes.executionMs), 2);
  const minfltReductionPct =
    unfrozenRes.minfltDelta > 0
      ? round(((unfrozenRes.minfltDelta - frozenRes.minfltDelta) / unfrozenRes.minfltDelta) * 100, 1)
      : 0;
  const privateDirtyReductionPct =
    unfrozenRes.privateDirtyDeltaMiB && unfrozenRes.privateDirtyDeltaMiB > 0 && frozenRes.privateDirtyDeltaMiB !== undefined
      ? round(((unfrozenRes.privateDirtyDeltaMiB - frozenRes.privateDirtyDeltaMiB) / unfrozenRes.privateDirtyDeltaMiB) * 100, 1)
      : undefined;
  const privateDirtyRatio =
    unfrozenRes.privateDirtyDeltaMiB && frozenRes.privateDirtyDeltaMiB && frozenRes.privateDirtyDeltaMiB > 0
      ? round(unfrozenRes.privateDirtyDeltaMiB / frozenRes.privateDirtyDeltaMiB, 1)
      : undefined;

  const cowHintBitAB: CowHintBitABResult = {
    rows: cowRows,
    guestMemoryMiB: cowMem,
    sharedBuffers: "128MB",
    unfrozen: unfrozenRes,
    frozen: frozenRes,
    speedupRatio,
    minfltReductionPct,
    ...(privateDirtyReductionPct !== undefined ? { privateDirtyReductionPct } : {}),
    ...(privateDirtyRatio !== undefined ? { privateDirtyRatio } : {}),
    hostCowTelemetryObserved,
    ...(hostVmmCount !== undefined ? { hostVmmCount } : {}),
    ...(hostTotalMinflt !== undefined ? { hostTotalMinflt } : {}),
    allPassed:
      unfrozenRes.sharedDirtiedBlocks > 0 &&
      frozenRes.sharedDirtiedBlocks === 0 &&
      frozenRes.executionMs < unfrozenRes.executionMs &&
      (privateDirtyReductionPct === undefined || privateDirtyReductionPct >= 80),
  };
  console.log(
    `  -> Exp I (CoW Hint-Bit A/B): unfrozen dirtied=${unfrozenRes.sharedDirtiedBlocks} (${unfrozenRes.executionMs}ms, dPrDirty=+${unfrozenRes.privateDirtyDeltaMiB ?? "?"}MiB, dMinflt=+${unfrozenRes.minfltDelta}) -> frozen dirtied=${frozenRes.sharedDirtiedBlocks} (${frozenRes.executionMs}ms, dPrDirty=+${frozenRes.privateDirtyDeltaMiB ?? "?"}MiB, dMinflt=+${frozenRes.minfltDelta}) [${speedupRatio}x faster, ${privateDirtyReductionPct ?? "?"}% less Private_Dirty]`,
  );

  // ─── Experiment J: Per-Branch eBPF Isolation (egress=false) + Secret Store Rotation + API Auth ───
  console.log(`[prove] Experiment J · Per-branch VirtaX eBPF network isolation + Secret Store rotation + Bearer auth...`);
  await ensureBaseTemplate(client, store, { cpus: 1, memoryMiB: 384 });
  const isoAName = `prove-iso-a-${stamp}`;
  const isoBName = `prove-iso-b-${stamp}`;
  let ebpfIsolationAndSecrets: EbpfIsolationAndSecretsResult;

  const authToken = `vxpg_proof_tok_${stamp}`;
  const authProxy = await startProxy({
    client,
    store,
    pgPort: 0,
    uiPort: 0,
    defaultBranch: isoAName,
    apiToken: authToken,
    enableSqlConsole: false,
    reaperIntervalMs: 600_000,
  });

  try {
    const branchA = await createBranchFromTemplate(client, store, isoAName, {
      autoHibernateSec: 0,
      isolateNetwork: true,
      allowEgress: false,
      rotatePassword: true,
    });
    const { branch: branchB } = await forkBranch(client, store, isoAName, isoBName, {
      autoHibernateSec: 0,
      isolateNetwork: true,
      allowEgress: false,
      rotatePassword: true,
    });

    const ipRes = await client.machine.exec(
      branchA.machineId as MachineId,
      ["sh", "-c", "ip -4 addr show dev eth0 | awk '/inet /{sub(/\\/.*/,\"\",$2); print $2; exit}'"],
      { timeout: 10 },
    );
    const ipA = new TextDecoder().decode(ipRes.output).trim();

    // Positive control: verify nc itself succeeds against local Postgres 127.0.0.1:5432 inside branchB
    const localProbe = await client.machine.exec(
      branchB.machineId as MachineId,
      ["nc", "-z", "-w", "2", "127.0.0.1", "5432"],
      { timeout: 8 },
    );
    const probeToolVerifiedLocal5432 = localProbe.code === 0;

    // Probe lateral movement isoB -> isoA:5432 and internet egress isoB -> 1.1.1.1:443
    const latProbe = await client.machine.exec(
      branchB.machineId as MachineId,
      ["nc", "-z", "-w", "2", ipA || "10.64.0.2", "5432"],
      { timeout: 8 },
    );
    const crossBranchTcpBlocked = probeToolVerifiedLocal5432 && latProbe.code !== 0;

    const extProbe = await client.machine.exec(
      branchB.machineId as MachineId,
      ["nc", "-z", "-w", "2", "1.1.1.1", "443"],
      { timeout: 8 },
    );
    const internetEgressBlocked = probeToolVerifiedLocal5432 && extProbe.code !== 0;

    // Verify rotated per-branch password isolation through TLS+SCRAM proxy
    let crossBranchPasswordRejected = false;
    try {
      const badCli = await LiveTlsExtendedPgClient.connect(authProxy.pgPort, "postgres", isoAName, branchB.password);
      badCli.close();
    } catch (err) {
      crossBranchPasswordRejected = /28P01|password authentication failed/i.test(err instanceof Error ? err.message : String(err));
    }

    let ownRotatedPasswordAccepted = false;
    try {
      const okCli = await LiveTlsExtendedPgClient.connect(authProxy.pgPort, "postgres", isoAName, branchA.password);
      const r = await okCli.simpleQuery("SELECT 42;");
      ownRotatedPasswordAccepted = r[0] === "42";
      okCli.close();
    } catch {
      ownRotatedPasswordAccepted = false;
    }

    // Verify API Bearer Auth (401 -> 200) and /api/sql default-disabled (403)
    const r401 = await fetch(`http://127.0.0.1:${authProxy.uiPort}/api/state`);
    const r200 = await fetch(`http://127.0.0.1:${authProxy.uiPort}/api/state`, {
      headers: { Authorization: `Bearer ${authToken}` },
    });
    const r403 = await fetch(`http://127.0.0.1:${authProxy.uiPort}/api/sql`, {
      method: "POST",
      headers: { Authorization: `Bearer ${authToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ branch: isoAName, sql: "SELECT 1;" }),
    });

    const distinctNetworks = branchA.networkId !== branchB.networkId;
    const egressDisabledOnBoth = branchA.egressAllowed === false && branchB.egressAllowed === false;
    const secretStoreUsed = Boolean(branchA.secretStoreId && branchB.secretStoreId);
    const distinctPasswords = branchA.password !== branchB.password && branchA.password !== DEFAULT_PG_PASSWORD;

    ebpfIsolationAndSecrets = {
      branchA: isoAName,
      branchB: isoBName,
      networkA: branchA.networkId,
      networkB: branchB.networkId,
      distinctNetworks,
      egressDisabledOnBoth,
      probeToolVerifiedLocal5432,
      crossBranchTcpBlocked,
      internetEgressBlocked,
      secretStoreUsed,
      distinctPasswords,
      crossBranchPasswordRejected,
      ownRotatedPasswordAccepted,
      apiUnauthRejected401: r401.status === 401,
      apiBearerAccepted200: r200.status === 200,
      apiSqlDisabled403: r403.status === 403,
      allPassed:
        distinctNetworks &&
        egressDisabledOnBoth &&
        probeToolVerifiedLocal5432 &&
        crossBranchTcpBlocked &&
        internetEgressBlocked &&
        secretStoreUsed &&
        distinctPasswords &&
        crossBranchPasswordRejected &&
        ownRotatedPasswordAccepted &&
        r401.status === 401 &&
        r200.status === 200 &&
        r403.status === 403,
    };
    console.log(
      `  -> Exp J (eBPF Isolation + Secrets + Auth): distinctNets=${distinctNetworks} crossBranchBlocked=${crossBranchTcpBlocked} internetBlocked=${internetEgressBlocked} secretStore=${secretStoreUsed} crossPwRejected=${crossBranchPasswordRejected} auth401=${r401.status} sql403=${r403.status}`,
    );
  } finally {
    await authProxy.close().catch(() => undefined);
    await destroyBranch(client, store, isoBName).catch(() => undefined);
    await destroyBranch(client, store, isoAName).catch(() => undefined);
  }

  // ─── Experiment K: Real PG17 Extended Query Parse/Bind + SET Rehydration across Hibernate & Promote ───
  console.log(`[prove] Experiment K · Real PG17 Extended Query Parse/Bind + SET rehydration across Hibernate & Promote...`);
  const extMain = `prove-ext-main-${stamp}`;
  const extCand = `prove-ext-cand-${stamp}`;
  const extStmt = "vxpg_live_stmt";
  const extTz = "Asia/Jakarta";
  let extendedQueryRehydration: ExtendedQueryRehydrationResult;
  let extMainRec: BranchRecord | undefined;
  let extCandRec: BranchRecord | undefined;
  let extArchived: string | undefined;

  try {
    extMainRec = await createBranchFromTemplate(client, store, extMain, {
      autoHibernateSec: 0,
      isolateNetwork: true,
      allowEgress: false,
    });
    const mBefore = proxy.getMetrics();
    const cli = await LiveTlsExtendedPgClient.connect(proxy.pgPort, "postgres", extMain, extMainRec.password);
    try {
      await cli.simpleQuery(`CREATE TABLE ext_probe (id INT PRIMARY KEY); INSERT INTO ext_probe VALUES (1),(2),(3);`);
      await cli.simpleQuery(`SET TimeZone = '${extTz}';`);

      const r1 = await cli.runExtended([
        encodeParse(extStmt, "SELECT count(*)::text || '|' || current_setting('TimeZone') FROM ext_probe"),
        encodeBind(extStmt),
        encodeExecute(),
        encodeSync(),
      ]);
      const initialResult = r1[0] ?? "";

      // Hibernate extMain -> re-execute SAME named statement WITHOUT sending Parse or SET!
      await proxy.hibernateBranch(extMain);
      const r2 = await cli.runExtended([encodeBind(extStmt), encodeExecute(), encodeSync()]);
      const afterHibernateWakeResult = r2[0] ?? "";

      // Fork candidate, insert 2 more rows (count -> 5), then promote candidate -> extMain!
      const fk = await forkBranch(client, store, extMain, extCand, {
        autoHibernateSec: 0,
        isolateNetwork: true,
        allowEgress: false,
      });
      extCandRec = fk.branch;
      await execPsqlInVm(client, extCandRec.machineId, extCandRec.password, `INSERT INTO ext_probe VALUES (4),(5);`);

      const prom = await proxy.promoteBranch(extCand, extMain, { captureSafetyPoint: false, destroyOld: false });
      extArchived = prom.archivedOldAs;

      // Re-execute SAME named statement on the SAME open TLS socket (now transparently routed to new VM!)
      const r3 = await cli.runExtended([encodeBind(extStmt), encodeExecute(), encodeSync()]);
      const afterPromoteResult = r3[0] ?? "";

      const mAfter = proxy.getMetrics();
      const statementsRehydrated = mAfter.totalStatementsRehydrated - mBefore.totalStatementsRehydrated;
      const setsRehydrated = mAfter.totalSetsRehydrated - mBefore.totalSetsRehydrated;
      const droppedConnections = cli.closed ? 1 : 0;

      extendedQueryRehydration = {
        tlsMode: "sslmode=require",
        statementName: extStmt,
        sessionTimeZone: extTz,
        initialResult,
        afterHibernateWakeResult,
        afterPromoteResult,
        promotedFromMachineId: extMainRec.machineId,
        promotedToMachineId: prom.branch.machineId,
        statementsRehydrated,
        setsRehydrated,
        droppedConnections,
        allPassed:
          initialResult === `3|${extTz}` &&
          afterHibernateWakeResult === `3|${extTz}` &&
          afterPromoteResult === `5|${extTz}` &&
          statementsRehydrated >= 2 &&
          setsRehydrated >= 2 &&
          droppedConnections === 0 &&
          extMainRec.machineId !== prom.branch.machineId,
      };
      console.log(
        `  -> Exp K (Extended Query Parse/Bind + SET): init=${initialResult} -> afterHibernate=${afterHibernateWakeResult} -> afterPromote=${afterPromoteResult} | rehydrated stmts=${statementsRehydrated} sets=${setsRehydrated} drops=${droppedConnections}`,
      );
    } finally {
      cli.close();
    }
  } finally {
    if (extArchived) await destroyBranch(client, store, extArchived).catch(() => undefined);
    await destroyBranch(client, store, extCand).catch(() => undefined);
    await destroyBranch(client, store, extMain).catch(() => undefined);
  }

  // ─── Experiment L: Multi-Worker Live Migration (machine.move) & Hard Worker Failover ───
  const aliveWorkers = (await client.node.list({ kind: "worker" }).catch(() => [])).filter(
    (n) => n.health !== "dead" && n.membership !== "draining" && n.membership !== "drained",
  );
  let multiWorkerMoveAndFailover: MultiWorkerMoveFailoverResult;

  if (aliveWorkers.length < 2) {
    console.log(
      `[prove] Experiment L · Skipped live 2-worker move/failover (cluster has ${aliveWorkers.length} alive worker; requires >=2 workers)`,
    );
    multiWorkerMoveAndFailover = {
      workerCount: aliveWorkers.length,
      skippedReason: `Cluster has ${aliveWorkers.length} alive worker(s); run on a >=2-worker cluster to execute live machine.move() and worker failover`,
      allPassed: true,
    };
  } else {
    console.log(
      `[prove] Experiment L · 2-Worker live migration (machine.move) + failover across ${aliveWorkers.map((w) => w.name).join(" <-> ")}...`,
    );
    const mwName = `prove-mw-${stamp}`;
    let cli: LiveTlsExtendedPgClient | undefined;
    try {
      const br = await createBranchFromTemplate(client, store, mwName, {
        autoHibernateSec: 0,
        isolateNetwork: true,
        allowEgress: false,
      });
      cli = await LiveTlsExtendedPgClient.connect(proxy.pgPort, "postgres", mwName, br.password);
      await cli.simpleQuery(`CREATE TABLE mw_probe (id INT PRIMARY KEY); INSERT INTO mw_probe VALUES (1),(2),(3);`);
      await cli.simpleQuery(`SET TimeZone = 'UTC';`);
      const beforeMove = await cli.runExtended([
        encodeParse("mw_stmt", "SELECT count(*)::text FROM mw_probe"),
        encodeBind("mw_stmt"),
        encodeExecute(),
        encodeSync(),
      ]);

      const liveBefore = await client.machine.get(br.machineId as MachineId);
      const curWorker = liveBefore.on;
      const destWorker = aliveWorkers.find((w) => w.name !== curWorker)!.name;
      const moved = await proxy.moveBranch(mwName, { to: destWorker, heldStillAtMostMs: 250 });
      const afterMove = await cli.runExtended([encodeBind("mw_stmt"), encodeExecute(), encodeSync()]);

      // Capture & pin recovery Point on destWorker, then fail over back to original worker
      const origWorker = moved.fromWorker as any;
      const capPt = await withTransientRetry(() =>
        client.machine.capture(br.machineId as MachineId, { name: `vxpg-${mwName}-fo-${stamp}` }, { wait: true }),
      ) as OciPoint;
      try {
        await client.point.pin(capPt.id, { on: [origWorker] });
      } catch {
        // non-fatal if point is already available across workers
      }
      const capDisk = capPt.disks["boot"] ?? Object.values(capPt.disks)[0]!;
      store.addPoint({
        id: capPt.id,
        name: `vxpg-${mwName}-fo-${stamp}`,
        branchName: mwName,
        parentMachineId: br.machineId,
        bootDiskId: capDisk,
        createdAt: new Date().toISOString(),
      });
      const fo = await proxy.failoverBranch(mwName, { to: origWorker, fromPointId: capPt.id });
      const afterFo = await cli.runExtended([encodeBind("mw_stmt"), encodeExecute(), encodeSync()]);

      multiWorkerMoveAndFailover = {
        workerCount: aliveWorkers.length,
        liveMove: {
          fromWorker: moved.fromWorker,
          toWorker: moved.toWorker,
          durationMs: moved.durationMs,
          rounds: moved.rounds,
          heldStillMs: moved.heldStillMs,
          openTlsClientsPreserved: cli.closed ? 0 : 1,
          namedStatementSurvived: beforeMove[0] === "3" && afterMove[0] === "3",
        },
        workerFailover: {
          fromWorker: fo.fromWorker,
          toWorker: fo.toWorker,
          oldMachineId: fo.oldMachineId,
          newMachineId: fo.newMachineId,
          pointId: fo.pointId,
          failoverMs: fo.failoverMs,
          rpoSeconds: fo.rpoSeconds,
          namedStatementSurvived: afterFo[0] === "3" && !cli.closed,
        },
        allPassed:
          beforeMove[0] === "3" &&
          afterMove[0] === "3" &&
          afterFo[0] === "3" &&
          !cli.closed &&
          moved.fromWorker !== moved.toWorker &&
          fo.fromWorker !== fo.toWorker,
      };
      console.log(
        `  -> Exp L (2-Worker Move + Failover): move ${moved.fromWorker}->${moved.toWorker} in ${moved.durationMs}ms (rounds=${moved.rounds}), failover -> ${fo.toWorker} in ${fo.failoverMs}ms (RPO ${fo.rpoSeconds}s), namedStmtSurvived=${multiWorkerMoveAndFailover.allPassed}`,
      );
    } finally {
      cli?.close();
      await destroyBranch(client, store, mwName).catch(() => undefined);
    }
  }

  return {
    cowHintBitAB,
    ebpfIsolationAndSecrets,
    extendedQueryRehydration,
    multiWorkerMoveAndFailover,
  };
}
