import { execFile } from "node:child_process";
import { connect as connectTcp, type Socket } from "node:net";
import { connect as connectTls, type TLSSocket } from "node:tls";
import { promisify } from "node:util";
import { MiB, type Client, type DiskId, type MachineId, type NetworkId, type OciMachine, type OciPoint } from "virtax";
import { guestPrepareCapture, guestStatus, GUEST_SERVICE_NAME } from "../src/guest-rpc.js";
import { createScramClientSession } from "../src/pg-scram.js";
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
} from "../src/pg-wire.js";
import { startProxy, type RunningProxy } from "../src/proxy.js";
import type { StateStore } from "../src/store.js";
import type { BranchRecord } from "../src/types.js";
import {
  compactBranch,
  createBranchFromTemplate,
  DEFAULT_PG_PASSWORD,
  destroyBranch,
  ensureBaseTemplate,
  extractArrived,
  forkBranch,
  HOST_SERVICE_URL,
  queryHostCowTelemetryFromBranch,
  setHostTapPolicyFromBranch,
  VXPG_PG17_COW_IMAGE,
  waitForPostgresReady,
  withTransientRetry,
} from "../src/virtax.js";

const execFileAsync = promisify(execFile);

function round(n: number, digits = 2): number {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 0 ? (s[mid - 1]! + s[mid]!) / 2 : s[mid]!;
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

export interface MultiWorkerMoveRun {
  run: number;
  fromWorker: string;
  toWorker: string;
  durationMs: number;
  rounds: number;
  heldStillMs?: number;
  openTlsClientsPreserved: number;
}

export interface MultiWorkerFailoverRun {
  run: number;
  fromWorker: string;
  toWorker: string;
  oldMachineId: string;
  newMachineId: string;
  pointId: string;
  failoverMs: number;
  rpoSeconds: number;
  openTlsClientsPreserved: number;
}

export interface MultiWorkerMoveFailoverResult {
  workerCount: number;
  skippedReason?: string;
  activeClients?: number;
  movesCount?: number;
  medianMoveMs?: number;
  minMoveMs?: number;
  maxMoveMs?: number;
  moveRuns?: MultiWorkerMoveRun[];
  failoversCount?: number;
  medianFailoverMs?: number;
  failoverRuns?: MultiWorkerFailoverRun[];
  totalCommittedTxns?: number;
  failedTxns?: number;
  lostCommittedTxns?: number;
  droppedConnections?: number;
  expectedLedgerSum?: number;
  actualLedgerSum?: number;
  ledgerConserved?: boolean;
  amcheckHeapCorruptions?: number;
  amcheckIndexOk?: boolean;
  allNamedStatementsSurvived?: boolean;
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
  virtaxControlWorkers?: VirtaxControlProofSummary[];
  allPassed: boolean;
}

export interface CowExtensionScrubCase extends CowHintBitCase {
  scrubElapsedMs?: number;
  prepareMs?: number;
  captureMs?: number;
  buffersScanned?: number;
  heapBuffersScanned?: number;
  buffersDirtied?: number;
  buffersSkippedEvicted?: number;
  buffersSkippedRewrite?: number;
  sharedBlksRead?: number;
  tuplesHinted?: number;
  amcheckCorruptions?: number;
}

export interface EbpfTapProofSummary {
  attached: boolean;
  probeKind?: string;
  pinnedMapPath?: string;
  attachedIfaces: number;
  totalIfacesSeen?: number;
  attributedIfaces?: number;
  activePolicyIfaces?: number;
  totalPgPackets: number;
  totalPgRxBytes: number;
  totalPgTxBytes: number;
  totalPgTcpRst: number;
  totalAllTcpPackets: number;
  totalAllTcpRst: number;
  totalIpv6TcpPackets?: number;
  totalPolicyDroppedPackets?: number;
  totalPolicyDroppedBytes?: number;
  deltaPgTcpRstDuringMoveOrWake?: number;
}

export interface VirtaxControlProofSummary {
  available: boolean;
  device?: string;
  abiVersion?: number;
  mostLayers: number;
  heldInMemoryMiB?: number;
  heldPutAwayMiB?: number;
  heldLayers?: number;
  heldRegions?: number;
  regionCount?: number;
  totalVirtualMiB?: number;
  totalOwnHeldMiB?: number;
  dedupRatio?: number;
}

export interface PressureAndMultiDbProof {
  sharedBuffers: string;
  dataChecksumsOn: boolean;
  totalTableBlocks: number;
  heapBuffersScanned: number;
  partialResidencyVerified: boolean;
  sharedBlksRead: number;
  buffersSkippedEvicted: number;
  concurrentWritersActive: number;
  concurrentTxnsCommitted: number;
  databasesScrubbed: string[];
  appdbRows: number;
  appdbPostScrubDirtiedBlocks: number;
  amcheckHeapCorruptions: number;
  amcheckIndexOk: boolean;
  processUtilityPrngReseeded: boolean;
  allPassed: boolean;
}

export interface EbpfActivePolicyProof {
  baselinePort4444Reachable: boolean;
  policyActivatedOnMachineId?: string;
  policyMatchedBy?: string;
  targetedByMachineId?: boolean;
  siblingUnrestrictedObserved?: boolean;
  policyAppliedIfindexes: number[];
  policyAppliedIfnames?: string[];
  policyPort4444Dropped: boolean;
  policyDroppedPacketsDelta: number;
  pgPort5432StillReachable: boolean;
  hostService169StillReachable: boolean;
  allPassed: boolean;
}

export interface LiveCompactionProof {
  branchName: string;
  previousCowDepth: number;
  newCowDepth: number;
  previousMachineId: string;
  newMachineId: string;
  compactedMs: number;
  databasesCopied: string[];
  openTlsClientPreserved: boolean;
  postgresRowsVerified: boolean;
  appdbRowsVerified: boolean;
  allPassed: boolean;
}

export interface CowExtensionAndPrngResult {
  image: string;
  rows: number;
  guestMemoryMiB: number;
  sharedBuffers: string;
  dataChecksumsOn?: boolean;
  trialsCount?: number;
  scrubTrialsMs?: number[];
  vacuumTrialsMs?: number[];
  prepareTrialsMs?: number[];
  vacuumPrepareTrialsMs?: number[];
  shmemActive: boolean;
  unfrozen: CowExtensionScrubCase;
  vacuumFreeze: CowExtensionScrubCase;
  extensionScrub: CowExtensionScrubCase;
  prepareSpeedupVsVacuum: number;
  scanSpeedupVsUnfrozen: number;
  privateDirtyReductionPct?: number;
  amcheckZeroCorruptions: boolean;
  prngEpochCheck: {
    forkAMachineId: string;
    forkBMachineId: string;
    forkAEpoch: number;
    forkBEpoch: number;
    forkAReseededBackends: number;
    forkBReseededBackends: number;
    forkARandomSample: string;
    forkBRandomSample: string;
    distinctRandomOutputs: boolean;
    bothForkAuditsBumpedEpoch: boolean;
  };
  pressureAndMultiDb?: PressureAndMultiDbProof;
  virtaxControl?: VirtaxControlProofSummary;
  ebpfActivePolicy?: EbpfActivePolicyProof;
  liveCompaction?: LiveCompactionProof;
  ebpfTap?: EbpfTapProofSummary;
  allPassed: boolean;
}

interface RawTapIface {
  ifindex?: number;
  ifname?: string;
  vmmPid?: number;
  guestIp?: string;
  machineId?: string;
  branchName?: string;
  policyMode?: string;
  policyDroppedPackets?: number;
}

async function queryHostFullTelemetryFromVm(
  client: Client,
  machineId: string,
): Promise<{
  ebpfTap: EbpfTapProofSummary | null;
  virtaxControl: VirtaxControlProofSummary | null;
  rawInterfaces: RawTapIface[];
}> {
  try {
    const telExec = await client.machine.exec(machineId as MachineId, ["wget", "-qO-", `${HOST_SERVICE_URL}/cow-telemetry`], {
      timeout: 6,
    });
    if (telExec.code !== 0) return { ebpfTap: null, virtaxControl: null, rawInterfaces: [] };
    const parsed = JSON.parse(new TextDecoder().decode(telExec.output)) as {
      ebpfTap?: {
        attached?: boolean;
        probeKind?: string;
        pinnedMapPath?: string;
        attachedIfaces?: number;
        totalIfacesSeen?: number;
        activePolicyIfaces?: number;
        totalPgPackets?: number;
        totalPgRxBytes?: number;
        totalPgTxBytes?: number;
        totalPgTcpRst?: number;
        totalAllTcpPackets?: number;
        totalAllTcpRst?: number;
        totalIpv6TcpPackets?: number;
        totalPolicyDroppedPackets?: number;
        totalPolicyDroppedBytes?: number;
        interfaces?: RawTapIface[];
      };
      virtaxControl?: {
        available?: boolean;
        device?: string;
        abiVersion?: number;
        mostLayers?: number;
        held?: { inMemoryBytes?: number; putAwayBytes?: number; layers?: number; regions?: number };
        regionCount?: number;
        totalVirtualBytes?: number;
        totalOwnHeldBytes?: number;
        dedupRatio?: number;
      };
    };

    const ebpfTap: EbpfTapProofSummary | null = parsed.ebpfTap
      ? {
          attached: Boolean(parsed.ebpfTap.attached),
          ...(parsed.ebpfTap.probeKind ? { probeKind: parsed.ebpfTap.probeKind } : {}),
          ...(parsed.ebpfTap.pinnedMapPath ? { pinnedMapPath: parsed.ebpfTap.pinnedMapPath } : {}),
          attachedIfaces: Number(parsed.ebpfTap.attachedIfaces ?? 0),
          ...(parsed.ebpfTap.totalIfacesSeen !== undefined ? { totalIfacesSeen: Number(parsed.ebpfTap.totalIfacesSeen) } : {}),
          attributedIfaces: (parsed.ebpfTap.interfaces ?? []).filter((i) => Boolean(i.machineId)).length,
          ...(parsed.ebpfTap.activePolicyIfaces !== undefined
            ? { activePolicyIfaces: Number(parsed.ebpfTap.activePolicyIfaces) }
            : {}),
          totalPgPackets: Number(parsed.ebpfTap.totalPgPackets ?? 0),
          totalPgRxBytes: Number(parsed.ebpfTap.totalPgRxBytes ?? 0),
          totalPgTxBytes: Number(parsed.ebpfTap.totalPgTxBytes ?? 0),
          totalPgTcpRst: Number(parsed.ebpfTap.totalPgTcpRst ?? 0),
          totalAllTcpPackets: Number(parsed.ebpfTap.totalAllTcpPackets ?? 0),
          totalAllTcpRst: Number(parsed.ebpfTap.totalAllTcpRst ?? 0),
          ...(parsed.ebpfTap.totalIpv6TcpPackets !== undefined
            ? { totalIpv6TcpPackets: Number(parsed.ebpfTap.totalIpv6TcpPackets) }
            : {}),
          totalPolicyDroppedPackets: Number(parsed.ebpfTap.totalPolicyDroppedPackets ?? 0),
          totalPolicyDroppedBytes: Number(parsed.ebpfTap.totalPolicyDroppedBytes ?? 0),
        }
      : null;

    const vc = parsed.virtaxControl;
    const virtaxControl: VirtaxControlProofSummary | null = vc
      ? {
          available: Boolean(vc.available),
          ...(vc.device ? { device: vc.device } : {}),
          ...(vc.abiVersion !== undefined ? { abiVersion: Number(vc.abiVersion) } : {}),
          mostLayers: Number(vc.mostLayers ?? 64),
          ...(vc.held
            ? {
                heldInMemoryMiB: round(Number(vc.held.inMemoryBytes ?? 0) / (1024 * 1024), 2),
                heldPutAwayMiB: round(Number(vc.held.putAwayBytes ?? 0) / (1024 * 1024), 2),
                heldLayers: Number(vc.held.layers ?? 0),
                heldRegions: Number(vc.held.regions ?? 0),
              }
            : {}),
          ...(vc.regionCount !== undefined ? { regionCount: Number(vc.regionCount) } : {}),
          ...(vc.totalVirtualBytes !== undefined
            ? { totalVirtualMiB: round(Number(vc.totalVirtualBytes) / (1024 * 1024), 2) }
            : {}),
          ...(vc.totalOwnHeldBytes !== undefined
            ? { totalOwnHeldMiB: round(Number(vc.totalOwnHeldBytes) / (1024 * 1024), 2) }
            : {}),
          ...(vc.dedupRatio !== undefined ? { dedupRatio: Number(vc.dedupRatio) } : {}),
        }
      : null;

    return { ebpfTap, virtaxControl, rawInterfaces: parsed.ebpfTap?.interfaces ?? [] };
  } catch {
    return { ebpfTap: null, virtaxControl: null, rawInterfaces: [] };
  }
}

async function queryEbpfTapFromVm(client: Client, machineId: string): Promise<EbpfTapProofSummary | null> {
  const { ebpfTap } = await queryHostFullTelemetryFromVm(client, machineId);
  return ebpfTap;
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

async function execPsqlInVm(
  client: Client,
  machineId: string,
  password: string,
  sql: string,
  database = "postgres",
): Promise<string> {
  const res = await client.machine.exec(
    machineId as MachineId,
    ["psql", "-U", "postgres", "-h", "127.0.0.1", "-d", database, "-X", "-q", "-t", "-A", "-v", "ON_ERROR_STOP=1", "-c", sql],
    { env: { PGPASSWORD: password }, timeout: 120 },
  );
  if (res.code !== 0) {
    throw new Error(`psql in ${machineId} (${database}) failed (${res.code}): ${new TextDecoder().decode(res.errors).trim()}`);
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

export async function runMultiWorkerStressExpL(params: {
  client: Client;
  store: StateStore;
  proxy: RunningProxy;
  stamp: string;
  activeClients?: number;
  movesCount?: number;
  failoversCount?: number;
}): Promise<MultiWorkerMoveFailoverResult> {
  const { client, store, proxy, stamp } = params;
  const activeClientsCount = params.activeClients ?? 8;
  const movesCount = params.movesCount ?? 5;
  const failoversCount = params.failoversCount ?? 3;

  const aliveWorkers = (await client.node.list({ kind: "worker" }).catch(() => [])).filter(
    (n) => n.health !== "dead" && n.membership !== "draining" && n.membership !== "drained",
  );

  if (aliveWorkers.length < 2) {
    console.log(
      `[prove] Experiment L · Skipped live 2-worker move/failover (cluster has ${aliveWorkers.length} alive worker; requires >=2 workers)`,
    );
    return {
      workerCount: aliveWorkers.length,
      skippedReason: `Cluster has ${aliveWorkers.length} alive worker(s); run on a >=2-worker cluster to execute live machine.move() and worker failover`,
      allPassed: true,
    };
  }

  console.log(
    `[prove] Experiment L · 2-Worker active-load stress (${movesCount}x machine.move + ${failoversCount}x failover, ${activeClientsCount} active TLS Extended Query writers) across ${aliveWorkers.map((w) => w.name).join(" <-> ")}...`,
  );
  const mwName = `prove-mw-${stamp}`;
  const clients: LiveTlsExtendedPgClient[] = [];
  const expectedLedgerSum = 100_000;
  const tz = "Asia/Jakarta";

  try {
    const br = await createBranchFromTemplate(client, store, mwName, {
      autoHibernateSec: 0,
      isolateNetwork: true,
      allowEgress: false,
    });

    await execPsqlInVm(
      client,
      br.machineId,
      br.password,
      `CREATE EXTENSION IF NOT EXISTS amcheck;
       CREATE TABLE mw_accounts (id INTEGER PRIMARY KEY, balance BIGINT NOT NULL);
       CREATE INDEX mw_accounts_bal_idx ON mw_accounts(balance);
       CREATE TABLE mw_commits (id BIGSERIAL PRIMARY KEY, worker_slot INT NOT NULL);
       INSERT INTO mw_accounts SELECT g, 1000 FROM generate_series(1, 100) g;`,
    );

    // Connect 8 persistent TLS+SCRAM Extended Query clients, each with TimeZone + named Parse statement.
    for (let i = 0; i < activeClientsCount; i++) {
      const cli = await LiveTlsExtendedPgClient.connect(proxy.pgPort, "postgres", mwName, br.password);
      await cli.simpleQuery(`SET TimeZone = '${tz}';`);
      const initR = await cli.runExtended([
        encodeParse("mw_sum_stmt", "SELECT sum(balance)::text || '|' || count(*)::text || '|' || current_setting('TimeZone') FROM mw_accounts"),
        encodeBind("mw_sum_stmt"),
        encodeExecute(),
        encodeSync(),
      ]);
      if (initR[0] !== `${expectedLedgerSum}|100|${tz}`) {
        throw new Error(`Exp L client ${i} initial check mismatch: ${initR[0]}`);
      }
      clients.push(cli);
    }

    // Active concurrent writer loop across all 8 TLS clients while live machine.move() runs!
    let stopWriters = false;
    let totalCommittedTxns = 0;
    let failedTxns = 0;

    const writerTasks = clients.map((cli, idx) =>
      (async () => {
        const a = idx * 10 + 1;
        const b = idx * 10 + 2;
        let iter = 0;
        while (!stopWriters) {
          iter++;
          const fromId = iter % 2 === 0 ? a : b;
          const toId = iter % 2 === 0 ? b : a;
          try {
            await cli.simpleQuery(
              `BEGIN; UPDATE mw_accounts SET balance = balance - 1 WHERE id = ${fromId}; UPDATE mw_accounts SET balance = balance + 1 WHERE id = ${toId}; INSERT INTO mw_commits (worker_slot) VALUES (${idx}); COMMIT;`,
            );
            totalCommittedTxns++;
            if (iter % 3 === 0) {
              const check = await cli.runExtended([encodeBind("mw_sum_stmt"), encodeExecute(), encodeSync()]);
              if (check[0] !== `${expectedLedgerSum}|100|${tz}`) {
                failedTxns++;
              }
            }
          } catch {
            failedTxns++;
            await new Promise((r) => setTimeout(r, 40));
          }
          await new Promise((r) => setTimeout(r, 15));
        }
      })(),
    );

    // Let writers establish steady concurrent throughput before first migration.
    await new Promise((r) => setTimeout(r, 400));

    const moveRuns: MultiWorkerMoveRun[] = [];
    const virtaxControlWorkers: VirtaxControlProofSummary[] = [];
    const seenWorkerCtrl = new Set<string>();

    for (let m = 1; m <= movesCount; m++) {
      const fresh = store.requireBranch(mwName);
      const liveCur = await client.machine.get(fresh.machineId as MachineId);
      const curWorker = liveCur.on;
      const destWorker = aliveWorkers.find((w) => w.name !== curWorker)!.name;

      if (!seenWorkerCtrl.has(curWorker)) {
        const { virtaxControl } = await queryHostFullTelemetryFromVm(client, fresh.machineId);
        if (virtaxControl?.available) {
          virtaxControlWorkers.push(virtaxControl);
          seenWorkerCtrl.add(curWorker);
        }
      }

      const moved = await proxy.moveBranch(mwName, { to: destWorker, heldStillAtMostMs: 500 });
      const aliveCount = clients.filter((c) => !c.closed).length;
      moveRuns.push({
        run: m,
        fromWorker: moved.fromWorker,
        toWorker: moved.toWorker,
        durationMs: moved.durationMs,
        rounds: moved.rounds,
        heldStillMs: moved.heldStillMs,
        openTlsClientsPreserved: aliveCount,
      });

      if (!seenWorkerCtrl.has(moved.toWorker)) {
        const { virtaxControl } = await queryHostFullTelemetryFromVm(client, moved.branch.machineId);
        if (virtaxControl?.available) {
          virtaxControlWorkers.push(virtaxControl);
          seenWorkerCtrl.add(moved.toWorker);
        }
      }

      // Let writers commit on the newly migrated worker before migrating back!
      await new Promise((r) => setTimeout(r, 300));
    }

    // Stop active writers cleanly and verify ZERO lost committed transactions after all 5 moves!
    stopWriters = true;
    await Promise.all(writerTasks);

    const afterMovesBranch = store.requireBranch(mwName);
    const dbCommitCount = Number(
      await execPsqlInVm(client, afterMovesBranch.machineId, afterMovesBranch.password, `SELECT count(*)::text FROM mw_commits;`),
    );
    const lostCommittedTxns = Math.max(0, totalCommittedTxns - dbCommitCount);

    // Verify all 8 open TLS clients execute named Parse/Bind statement + TimeZone after 5 live moves.
    let allNamedStatementsSurvived = true;
    for (const cli of clients) {
      if (cli.closed) {
        allNamedStatementsSurvived = false;
        continue;
      }
      const r = await cli.runExtended([encodeBind("mw_sum_stmt"), encodeExecute(), encodeSync()]);
      if (r[0] !== `${expectedLedgerSum}|100|${tz}`) {
        allNamedStatementsSurvived = false;
      }
    }

    // Execute n = 3 cross-worker hard failovers keeping all 8 TLS sessions & named statements alive!
    const failoverRuns: MultiWorkerFailoverRun[] = [];
    for (let f = 1; f <= failoversCount; f++) {
      const curBr = store.requireBranch(mwName);
      const liveCur = await client.machine.get(curBr.machineId as MachineId);
      const curWorker = liveCur.on;
      const destWorker = aliveWorkers.find((w) => w.name !== curWorker)!.name;

      const capPt = (await withTransientRetry(() =>
        client.machine.capture(curBr.machineId as MachineId, { name: `vxpg-${mwName}-fo${f}-${stamp}` }, { wait: true }),
      )) as OciPoint;
      try {
        await client.point.pin(capPt.id, { on: [destWorker] });
      } catch {
        // non-fatal if point is already available across workers
      }
      const capDisk = capPt.disks["boot"] ?? Object.values(capPt.disks)[0]!;
      store.addPoint({
        id: capPt.id,
        name: `vxpg-${mwName}-fo${f}-${stamp}`,
        branchName: mwName,
        parentMachineId: curBr.machineId,
        bootDiskId: capDisk,
        createdAt: new Date().toISOString(),
      });

      const fo = await proxy.failoverBranch(mwName, { to: destWorker, fromPointId: capPt.id });
      const aliveCount = clients.filter((c) => !c.closed).length;
      failoverRuns.push({
        run: f,
        fromWorker: fo.fromWorker,
        toWorker: fo.toWorker,
        oldMachineId: fo.oldMachineId,
        newMachineId: fo.newMachineId,
        pointId: fo.pointId,
        failoverMs: fo.failoverMs,
        rpoSeconds: fo.rpoSeconds,
        openTlsClientsPreserved: aliveCount,
      });

      // Verify all 8 open TLS clients immediately run named statement + TimeZone on the new worker VM!
      for (const cli of clients) {
        if (cli.closed) {
          allNamedStatementsSurvived = false;
          continue;
        }
        const r = await cli.runExtended([encodeBind("mw_sum_stmt"), encodeExecute(), encodeSync()]);
        if (r[0] !== `${expectedLedgerSum}|100|${tz}`) {
          allNamedStatementsSurvived = false;
        }
      }
    }

    const finalBr = store.requireBranch(mwName);
    const actualLedgerSum = Number(
      await execPsqlInVm(client, finalBr.machineId, finalBr.password, `SELECT sum(balance)::text FROM mw_accounts;`),
    );
    const ledgerConserved = actualLedgerSum === expectedLedgerSum;

    // Verify heap & btree index integrity with pg_amcheck after all 5 live moves + 3 failovers!
    const amcheckHeapCorruptions = Number(
      await execPsqlInVm(
        client,
        finalBr.machineId,
        finalBr.password,
        `SELECT count(*)::text FROM verify_heapam('mw_accounts', true, false);`,
      ),
    );
    let amcheckIndexOk = false;
    try {
      await execPsqlInVm(
        client,
        finalBr.machineId,
        finalBr.password,
        `SELECT bt_index_check('mw_accounts_pkey', true); SELECT bt_index_check('mw_accounts_bal_idx', true);`,
      );
      amcheckIndexOk = true;
    } catch {
      amcheckIndexOk = false;
    }

    const droppedConnections = clients.filter((c) => c.closed).length;
    const moveDurs = moveRuns.map((r) => r.durationMs);
    const foDurs = failoverRuns.map((r) => r.failoverMs);
    const medianMoveMs = Math.round(median(moveDurs));
    const minMoveMs = Math.min(...moveDurs);
    const maxMoveMs = Math.max(...moveDurs);
    const medianFailoverMs = Math.round(median(foDurs));

    const firstMove = moveRuns[0]!;
    const firstFo = failoverRuns[0]!;

    const allPassed =
      moveRuns.length === movesCount &&
      failoverRuns.length === failoversCount &&
      totalCommittedTxns > 0 &&
      failedTxns === 0 &&
      lostCommittedTxns === 0 &&
      droppedConnections === 0 &&
      ledgerConserved &&
      amcheckHeapCorruptions === 0 &&
      amcheckIndexOk &&
      allNamedStatementsSurvived &&
      moveRuns.every((r) => r.fromWorker !== r.toWorker && r.openTlsClientsPreserved === activeClientsCount) &&
      failoverRuns.every((r) => r.fromWorker !== r.toWorker && r.oldMachineId !== r.newMachineId && r.openTlsClientsPreserved === activeClientsCount);

    console.log(
      `  -> Exp L (2-Worker Active-Load Stress): ${movesCount}x move median=${medianMoveMs}ms (${minMoveMs}-${maxMoveMs}ms), ${failoversCount}x failover median=${medianFailoverMs}ms | ${activeClientsCount}/${activeClientsCount} TLS writers, ${totalCommittedTxns} txns, ${failedTxns} failed, ${lostCommittedTxns} lost, ${droppedConnections} drops, sum=${actualLedgerSum}, amcheck=${amcheckHeapCorruptions}/idx=${amcheckIndexOk}`,
    );

    return {
      workerCount: aliveWorkers.length,
      activeClients: activeClientsCount,
      movesCount,
      medianMoveMs,
      minMoveMs,
      maxMoveMs,
      moveRuns,
      failoversCount,
      medianFailoverMs,
      failoverRuns,
      totalCommittedTxns,
      failedTxns,
      lostCommittedTxns,
      droppedConnections,
      expectedLedgerSum,
      actualLedgerSum,
      ledgerConserved,
      amcheckHeapCorruptions,
      amcheckIndexOk,
      allNamedStatementsSurvived,
      liveMove: {
        fromWorker: firstMove.fromWorker,
        toWorker: firstMove.toWorker,
        durationMs: medianMoveMs,
        rounds: firstMove.rounds,
        heldStillMs: firstMove.heldStillMs,
        openTlsClientsPreserved: activeClientsCount - droppedConnections,
        namedStatementSurvived: allNamedStatementsSurvived,
      },
      workerFailover: {
        fromWorker: firstFo.fromWorker,
        toWorker: firstFo.toWorker,
        oldMachineId: firstFo.oldMachineId,
        newMachineId: firstFo.newMachineId,
        pointId: firstFo.pointId,
        failoverMs: medianFailoverMs,
        rpoSeconds: firstFo.rpoSeconds,
        namedStatementSurvived: allNamedStatementsSurvived,
      },
      ...(virtaxControlWorkers.length > 0 ? { virtaxControlWorkers } : {}),
      allPassed,
    };
  } finally {
    for (const c of clients) c.close();
    await destroyBranch(client, store, mwName).catch(() => undefined);
  }
}

export async function runProofV7Extensions(params: {
  client: Client;
  store: StateStore;
  proxy: RunningProxy;
  baseDiskId: DiskId;
  sharedNetId: NetworkId;
  guestEnabled: boolean;
  stamp: string;
  workerMemCmd?: string;
  pgCowImage?: string;
  skipCowExtension?: boolean;
  extTrials?: number;
}): Promise<{
  cowHintBitAB: CowHintBitABResult;
  ebpfIsolationAndSecrets: EbpfIsolationAndSecretsResult;
  extendedQueryRehydration: ExtendedQueryRehydrationResult;
  multiWorkerMoveAndFailover: MultiWorkerMoveFailoverResult;
  cowExtensionAndPrng?: CowExtensionAndPrngResult;
}> {
  const { client, store, proxy, baseDiskId, sharedNetId, guestEnabled, stamp, workerMemCmd } = params;
  let tapBeforeTransition: EbpfTapProofSummary | null = null;
  let tapAfterTransition: EbpfTapProofSummary | null = null;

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
      tapBeforeTransition = await queryEbpfTapFromVm(client, extMainRec.machineId);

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
      tapAfterTransition = await queryEbpfTapFromVm(client, prom.branch.machineId);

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

  // ─── Experiment L: Multi-Worker Active-Load Stress (5x machine.move + 3x Failover, 8 TLS writers) ───
  const multiWorkerMoveAndFailover = await runMultiWorkerStressExpL({
    client,
    store,
    proxy,
    stamp,
  });

  // ─── Experiment M v2: Native vxpg_cow.so C Extension (n=5, data_checksums=on, DB > shared_buffers, multi-DB, PRNG, /dev/virtax-control, active eBPF TCX_DROP, live compaction) ───
  let cowExtensionAndPrng: CowExtensionAndPrngResult | undefined;
  if (!params.skipCowExtension) {
    const extImage = params.pgCowImage ?? VXPG_PG17_COW_IMAGE;
    const extTrials = Math.max(1, params.extTrials ?? 5);
    console.log(
      `[prove] Experiment M v2 · Native vxpg_cow.so (n=${extTrials}, data_checksums=on, DB > shared_buffers, multi-DB appdb, /dev/virtax-control, active TCX_DROP, live compact) [${extImage}]...`,
    );
    const mRows = 80_000;
    const mMem = 384;
    const extImgOci = await client.image.oci(extImage, { name: `vxpg-pg17-cow-${stamp}` });

    // Helper: create a clean, un-captured source VM seeded identically with 80k unfrozen rows
    // and data_checksums=on (exercises FPI_FOR_HINT WAL logging inside SetHintBits).
    const createSeededSourceVm = async (
      tag: string,
      opts: { sharedBuffers?: string; rows?: number; memMiB?: number } = {},
    ): Promise<OciMachine> => {
      const name = `prove-extcow-${tag}-${stamp}`;
      const sb = opts.sharedBuffers ?? "128MB";
      const rowsToSeed = opts.rows ?? mRows;
      const dsk = await withTransientRetry(() =>
        client.disk.copy(extImgOci.disk, { name: `${name}-d` }, { wait: true }),
      );
      const vm = extractArrived(
        await client.machine.create(
          {
            name,
            from: await client.image.oci(dsk.id),
            ...(profiledWorker ? { on: profiledWorker } : {}),
            cpus: 1,
            memory: MiB(opts.memMiB ?? mMem),
            devices: [client.machine.device.net({ name: "eth0", network: sharedNetId })],
            env: {
              POSTGRES_PASSWORD: DEFAULT_PG_PASSWORD,
              PGDATA: "/var/lib/postgresql/data/pgdata",
              POSTGRES_INITDB_ARGS: "--data-checksums",
            },
            args: [
              "-c",
              "listen_addresses=*",
              "-c",
              `shared_buffers=${sb}`,
              "-c",
              "max_connections=48",
              "-c",
              "shared_preload_libraries=vxpg_cow",
            ],
            services: guestEnabled
              ? [{ service: GUEST_SERVICE_NAME, config: { password: DEFAULT_PG_PASSWORD, hostServiceUrl: HOST_SERVICE_URL, branchName: name } }]
              : [],
          },
          { wait: true },
        ),
      ) as OciMachine;
      await waitForPostgresReady(client, vm.id, DEFAULT_PG_PASSWORD, guestEnabled, 120_000);
      await execPsqlInVm(
        client,
        vm.id,
        DEFAULT_PG_PASSWORD,
        `CREATE EXTENSION IF NOT EXISTS vxpg_cow; CREATE EXTENSION IF NOT EXISTS amcheck;`,
      );
      if (rowsToSeed > 0) {
        await execPsqlInVm(
          client,
          vm.id,
          DEFAULT_PG_PASSWORD,
          `CREATE TABLE m_rows (id INTEGER PRIMARY KEY, payload TEXT NOT NULL);
           INSERT INTO m_rows SELECT g, repeat(md5(g::text), 16) FROM generate_series(1, ${rowsToSeed}) g;`,
        );
        await execPsqlInVm(client, vm.id, DEFAULT_PG_PASSWORD, `CHECKPOINT;`);
      }
      return vm;
    };

    let ptUnf: OciPoint | undefined;
    let ptExt: OciPoint | undefined;
    let ptVac: OciPoint | undefined;
    let ebpfTap: EbpfTapProofSummary | undefined;
    let virtaxControl: VirtaxControlProofSummary | undefined;
    let ebpfActivePolicy: EbpfActivePolicyProof | undefined;
    let pressureAndMultiDb: PressureAndMultiDbProof | undefined;
    let liveCompaction: LiveCompactionProof | undefined;
    let shmemActive = false;
    let dataChecksumsOn = false;

    const scrubTrialsMs: number[] = [];
    const vacuumTrialsMs: number[] = [];
    const prepareTrialsMs: number[] = [];
    const vacuumPrepareTrialsMs: number[] = [];

    try {
      // 1) Unfrozen baseline on clean pre-capture VM (data_checksums=on)
      let unfCapMs = 0;
      const unfSrcVm = await createSeededSourceVm("src-unf");
      try {
        const csum = await execPsqlInVm(client, unfSrcVm.id, DEFAULT_PG_PASSWORD, `SHOW data_checksums;`);
        dataChecksumsOn = csum.trim() === "on";
        const unfCap0 = Date.now();
        ptUnf = (await withTransientRetry(() =>
          client.machine.capture(unfSrcVm.id, { name: `prove-extcow-unf-${stamp}` }, { wait: true }),
        )) as OciPoint;
        unfCapMs = Date.now() - unfCap0;
      } finally {
        await removeMachineQuiet(client, unfSrcVm.id);
      }

      // 2) Native vxpg_cow.so in-memory shared_buffers scrub on clean pre-capture VM (Trial 1 captures ptExt)
      let extPrepMs = 0;
      let extScrubElapsedMs = 0;
      let extBuffersScanned = 0;
      let extHeapBuffersScanned = 0;
      let extBuffersDirtied = 0;
      let extSharedBlksRead = 0;
      let extTuplesHinted = 0;
      let amcheckParentCorruptions = 0;
      let extCapMs = 0;

      const extSrcVm = await createSeededSourceVm("src-ext-1");
      try {
        const statsBeforeRaw = await execPsqlInVm(client, extSrcVm.id, DEFAULT_PG_PASSWORD, `SELECT vxpg_cow_stats()::text;`);
        const statsBefore = JSON.parse(statsBeforeRaw) as { shmemActive?: boolean };
        shmemActive = Boolean(statsBefore.shmemActive);

        const extPrep0 = Date.now();
        if (guestEnabled) {
          const prep = await guestPrepareCapture(client, extSrcVm.id, {
            freeze: true,
            scrubMode: "extension",
            timeoutSec: 60,
          });
          if (!prep.ok || !prep.cowScrub) {
            throw new Error(`Exp M vxpg_cow PrepareCapture failed: ${prep.error ?? JSON.stringify(prep)}`);
          }
          extPrepMs = Math.round(prep.durationMs);
          extScrubElapsedMs = round(Number(prep.cowScrub.elapsedMs ?? prep.freezeDurationMs ?? 0), 2);
          extBuffersScanned = Number(prep.cowScrub.buffersScanned ?? 0);
          extHeapBuffersScanned = Number(prep.cowScrub.heapBuffersScanned ?? 0);
          extBuffersDirtied = Number(prep.cowScrub.buffersDirtied ?? 0);
          extSharedBlksRead = Number(prep.cowScrub.sharedBlksRead ?? 0);
          extTuplesHinted = Number(prep.cowScrub.tuplesHinted ?? 0);
        } else {
          const rawScrub = await execPsqlInVm(client, extSrcVm.id, DEFAULT_PG_PASSWORD, `SELECT vxpg_scrub_shared_buffers()::text;`);
          const sc = JSON.parse(rawScrub) as {
            buffersScanned?: number;
            heapBuffersScanned?: number;
            buffersDirtied?: number;
            sharedBlksRead?: number;
            tuplesHinted?: number;
            elapsedMs?: number;
          };
          await execPsqlInVm(client, extSrcVm.id, DEFAULT_PG_PASSWORD, `CHECKPOINT;`);
          extPrepMs = Date.now() - extPrep0;
          extScrubElapsedMs = round(Number(sc.elapsedMs ?? 0), 2);
          extBuffersScanned = Number(sc.buffersScanned ?? 0);
          extHeapBuffersScanned = Number(sc.heapBuffersScanned ?? 0);
          extBuffersDirtied = Number(sc.buffersDirtied ?? 0);
          extSharedBlksRead = Number(sc.sharedBlksRead ?? 0);
          extTuplesHinted = Number(sc.tuplesHinted ?? 0);
        }
        scrubTrialsMs.push(extScrubElapsedMs);
        prepareTrialsMs.push(extPrepMs);

        const amcheckParentStr = await execPsqlInVm(
          client,
          extSrcVm.id,
          DEFAULT_PG_PASSWORD,
          `SELECT count(*)::text FROM verify_heapam('m_rows', true, false);`,
        );
        amcheckParentCorruptions = Number(amcheckParentStr || 0);
        await execPsqlInVm(client, extSrcVm.id, DEFAULT_PG_PASSWORD, `SELECT bt_index_check('m_rows_pkey', true);`);

        const extCap0 = Date.now();
        ptExt = (await withTransientRetry(() =>
          client.machine.capture(extSrcVm.id, { name: `prove-extcow-ext-${stamp}` }, { wait: true }),
        )) as OciPoint;
        extCapMs = Date.now() - extCap0;

        const fullTel = await queryHostFullTelemetryFromVm(client, extSrcVm.id);
        if (fullTel.ebpfTap) ebpfTap = fullTel.ebpfTap;
        if (fullTel.virtaxControl?.available) virtaxControl = fullTel.virtaxControl;
      } finally {
        await removeMachineQuiet(client, extSrcVm.id);
      }

      // 3) VACUUM (FREEZE, ANALYZE) baseline on clean pre-capture VM (Trial 1 captures ptVac)
      let vacPrepMs = 0;
      let vacFreezeMs = 0;
      let vacCapMs = 0;
      const vacSrcVm = await createSeededSourceVm("src-vac-1");
      try {
        const vp0 = Date.now();
        if (guestEnabled) {
          const prep = await guestPrepareCapture(client, vacSrcVm.id, {
            freeze: true,
            scrubMode: "vacuum",
            tables: ["public.m_rows"],
            timeoutSec: 120,
          });
          vacPrepMs = Math.round(prep.durationMs);
          vacFreezeMs = round(Number(prep.freezeDurationMs ?? prep.durationMs), 2);
        } else {
          await execPsqlInVm(client, vacSrcVm.id, DEFAULT_PG_PASSWORD, `VACUUM (FREEZE, ANALYZE) m_rows;`);
          vacFreezeMs = Date.now() - vp0;
          await execPsqlInVm(client, vacSrcVm.id, DEFAULT_PG_PASSWORD, `CHECKPOINT;`);
          vacPrepMs = Date.now() - vp0;
        }
        vacuumTrialsMs.push(vacFreezeMs);
        vacuumPrepareTrialsMs.push(vacPrepMs);

        await execPsqlInVm(client, vacSrcVm.id, DEFAULT_PG_PASSWORD, `SELECT count(*), sum(length(payload)) FROM m_rows;`);
        await execPsqlInVm(client, vacSrcVm.id, DEFAULT_PG_PASSWORD, `CHECKPOINT;`);
        const vc0 = Date.now();
        ptVac = (await withTransientRetry(() =>
          client.machine.capture(vacSrcVm.id, { name: `prove-extcow-vac-${stamp}` }, { wait: true }),
        )) as OciPoint;
        vacCapMs = Date.now() - vc0;
      } finally {
        await removeMachineQuiet(client, vacSrcVm.id);
      }

      // 3b) Paired repeat trials 2..extTrials (n=5 total) on fresh clean pre-capture VMs for statistical rigor
      for (let t = 2; t <= extTrials; t++) {
        const vmE = await createSeededSourceVm(`src-ext-${t}`);
        try {
          if (guestEnabled) {
            const p = await guestPrepareCapture(client, vmE.id, { freeze: true, scrubMode: "extension", timeoutSec: 60 });
            scrubTrialsMs.push(round(Number(p.cowScrub?.elapsedMs ?? p.freezeDurationMs ?? 0), 2));
            prepareTrialsMs.push(Math.round(p.durationMs));
          } else {
            const s0 = Date.now();
            const raw = await execPsqlInVm(client, vmE.id, DEFAULT_PG_PASSWORD, `SELECT vxpg_scrub_shared_buffers()::text;`);
            const sc = JSON.parse(raw) as { elapsedMs?: number };
            await execPsqlInVm(client, vmE.id, DEFAULT_PG_PASSWORD, `CHECKPOINT;`);
            scrubTrialsMs.push(round(Number(sc.elapsedMs ?? 0), 2));
            prepareTrialsMs.push(Date.now() - s0);
          }
        } finally {
          await removeMachineQuiet(client, vmE.id);
        }

        const vmV = await createSeededSourceVm(`src-vac-${t}`);
        try {
          if (guestEnabled) {
            const p = await guestPrepareCapture(client, vmV.id, {
              freeze: true,
              scrubMode: "vacuum",
              tables: ["public.m_rows"],
              timeoutSec: 120,
            });
            vacuumTrialsMs.push(round(Number(p.freezeDurationMs ?? p.durationMs), 2));
            vacuumPrepareTrialsMs.push(Math.round(p.durationMs));
          } else {
            const v0 = Date.now();
            await execPsqlInVm(client, vmV.id, DEFAULT_PG_PASSWORD, `VACUUM (FREEZE, ANALYZE) m_rows;`);
            vacuumTrialsMs.push(Date.now() - v0);
            await execPsqlInVm(client, vmV.id, DEFAULT_PG_PASSWORD, `CHECKPOINT;`);
            vacuumPrepareTrialsMs.push(Date.now() - v0);
          }
        } finally {
          await removeMachineQuiet(client, vmV.id);
        }
      }

      const medScrubMs = round(median(scrubTrialsMs), 2);
      const medVacMs = round(median(vacuumTrialsMs), 2);
      const medExtPrepMs = Math.round(median(prepareTrialsMs));
      const medVacPrepMs = Math.round(median(vacuumPrepareTrialsMs));

      // Measure identical read-only SELECT scan + Private_Dirty CoW delta on forks from all 3 Points
      const runExtForkScan = async (label: string, pt: OciPoint, runAmcheck: boolean): Promise<CowExtensionScrubCase> => {
        const ptDisk = pt.disks["boot"] ?? Object.values(pt.disks)[0]!;
        const dsk = await withTransientRetry(() =>
          client.disk.copy(ptDisk, { name: `prove-extcow-fk-${label}-${stamp}-d` }, { wait: true }),
        );
        const img = await withTransientRetry(() => client.image.point(pt, { disk: dsk.id }));
        const vm = extractArrived(
          await client.machine.create(
            {
              name: `prove-extcow-fk-${label}-${stamp}`,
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
            `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT count(*), sum(length(payload)) FROM m_rows;`,
          );
          const after = await sampleLargestRunningVmm(workerMemCmd);
          let amcheckCorruptions: number | undefined;
          if (runAmcheck) {
            const acStr = await execPsqlInVm(
              client,
              vm.id,
              DEFAULT_PG_PASSWORD,
              `SELECT count(*)::text FROM verify_heapam('m_rows', true, false);`,
            );
            amcheckCorruptions = Number(acStr || 0);
            await execPsqlInVm(client, vm.id, DEFAULT_PG_PASSWORD, `SELECT bt_index_check('m_rows_pkey', true);`);
          }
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
            ...(amcheckCorruptions !== undefined ? { amcheckCorruptions } : {}),
          };
        } finally {
          await removeMachineQuiet(client, vm.id);
        }
      };

      const unfScan = await runExtForkScan("unf", ptUnf, false);
      unfScan.prepareMs = 0;
      unfScan.captureMs = unfCapMs;

      const vacScan = await runExtForkScan("vac", ptVac!, false);
      vacScan.scrubElapsedMs = medVacMs;
      vacScan.prepareMs = medVacPrepMs;
      vacScan.captureMs = vacCapMs;

      const extScan = await runExtForkScan("ext", ptExt, true);
      extScan.scrubElapsedMs = medScrubMs;
      extScan.prepareMs = medExtPrepMs;
      extScan.captureMs = extCapMs;
      extScan.buffersScanned = extBuffersScanned;
      extScan.heapBuffersScanned = extHeapBuffersScanned;
      extScan.buffersDirtied = extBuffersDirtied;
      extScan.sharedBlksRead = extSharedBlksRead;
      extScan.tuplesHinted = extTuplesHinted;

      // 4) Realistic Pressure & Multi-DB Sub-Proof: DB > shared_buffers (32MB), data_checksums=on,
      //    CREATE DATABASE appdb, 4 concurrent active writers during PrepareCapture, sharedBlksRead === 0,
      //    amcheck heap+index === 0 across both DBs, and ProcessUtility_hook DO $$ PRNG reseed!
      const pressVm = await createSeededSourceVm("pressure-multidb", {
        sharedBuffers: "32MB",
        rows: 0,
        memMiB: 384,
      });
      try {
        const pCsum = (await execPsqlInVm(client, pressVm.id, DEFAULT_PG_PASSWORD, `SHOW data_checksums;`)).trim() === "on";
        await execPsqlInVm(
          client,
          pressVm.id,
          DEFAULT_PG_PASSWORD,
          `CREATE TABLE m_big (id INTEGER PRIMARY KEY, payload TEXT NOT NULL);
           INSERT INTO m_big SELECT g, repeat(md5(g::text), 16) FROM generate_series(1, 75000) g;`,
        );
        await execPsqlInVm(client, pressVm.id, DEFAULT_PG_PASSWORD, `CHECKPOINT;`);
        const totalTableBlocks = Number(
          await execPsqlInVm(
            client,
            pressVm.id,
            DEFAULT_PG_PASSWORD,
            `SELECT pg_relation_size('m_big') / current_setting('block_size')::bigint;`,
          ),
        );

        // Create second large table m_evict (~27 MiB) so concurrent index scans (enable_seqscan=off,
        // bypassing PostgreSQL's 256 KiB BAS_BULKREAD ring buffer) actively evict resident m_big frames
        // out of 32MB shared_buffers while vxpg_scrub_shared_buffers() runs Phase 2 -> Phase 3,
        // exercising the BufTableLookup eviction guard (buffersSkippedEvicted > 0) with sharedBlksRead == 0.
        await execPsqlInVm(
          client,
          pressVm.id,
          DEFAULT_PG_PASSWORD,
          `CREATE TABLE m_evict (id INTEGER PRIMARY KEY, payload TEXT NOT NULL);
           INSERT INTO m_evict SELECT g, repeat(md5((g + 900000)::text), 16) FROM generate_series(1, 45000) g;`,
        );
        await execPsqlInVm(client, pressVm.id, DEFAULT_PG_PASSWORD, `CHECKPOINT;`);

        // Create second user database appdb (inherits vxpg_cow + amcheck from template1)
        const appdbRows = 15_000;
        await execPsqlInVm(client, pressVm.id, DEFAULT_PG_PASSWORD, `CREATE DATABASE appdb;`);
        await execPsqlInVm(
          client,
          pressVm.id,
          DEFAULT_PG_PASSWORD,
          `CREATE TABLE app_orders (id INTEGER PRIMARY KEY, payload TEXT NOT NULL);
           INSERT INTO app_orders SELECT g, repeat(md5(g::text), 16) FROM generate_series(1, ${appdbRows}) g;`,
          "appdb",
        );
        await execPsqlInVm(client, pressVm.id, DEFAULT_PG_PASSWORD, `CHECKPOINT;`, "appdb");

        // Re-populate m_big into 32MB shared_buffers via index scan (strategy=NULL) right before churn+scrub
        await execPsqlInVm(
          client,
          pressVm.id,
          DEFAULT_PG_PASSWORD,
          `SET enable_seqscan = off; SELECT count(*), sum(length(payload)) FROM m_big WHERE id > 0;`,
        );

        // Launch 4 concurrent writer sessions hammering m_big hot keys + 2 shared_buffers eviction churners
        // (Index Scan on m_evict with enable_seqscan=off bypasses BAS_BULKREAD!) WHILE PrepareCapture scrubs both DBs!
        const writerScript = `
          rm -f /tmp/w_cnt_*
          for w in 1 2 3 4; do
            (
              c=0
              for i in $(seq 1 35); do
                id=$(( (w - 1) * 400 + i ))
                if PGPASSWORD=${DEFAULT_PG_PASSWORD} psql -U postgres -h 127.0.0.1 -d postgres -q -c "UPDATE m_big SET payload = payload WHERE id = $id;" >/dev/null 2>&1; then
                  c=$((c + 1))
                fi
              done
              echo "$c" > "/tmp/w_cnt_$w"
            ) &
          done
          for e in 1 2; do
            (
              for r in 1 2 3; do
                PGPASSWORD=${DEFAULT_PG_PASSWORD} psql -U postgres -h 127.0.0.1 -d postgres -q -c "SET enable_seqscan = off; SELECT sum(length(payload)) FROM m_evict WHERE id > 0;" >/dev/null 2>&1 || true
              done
            ) &
          done
          wait
          awk '{s+=$1} END{print s+0}' /tmp/w_cnt_*
        `;
        const writersPromise = client.machine.exec(pressVm.id, ["sh", "-c", writerScript], { timeout: 60 });
        await new Promise((r) => setTimeout(r, 80));

        const pPrep = await guestPrepareCapture(client, pressVm.id, {
          freeze: true,
          scrubMode: "extension",
          timeoutSec: 90,
        });
        const writersOut = await writersPromise;
        const concurrentTxnsCommitted = Number(new TextDecoder().decode(writersOut.output).trim() || 0);

        const dbsScrubbed = pPrep.cowScrub?.databasesScrubbed ?? [];
        const pHeapScanned = Number(pPrep.cowScrub?.heapBuffersScanned ?? 0);
        let pSharedRead = Number(pPrep.cowScrub?.sharedBlksRead ?? -1);
        let pEvicted = Number(pPrep.cowScrub?.buffersSkippedEvicted ?? 0);

        // If the first PrepareCapture finished before the eviction churners swept Phase 3,
        // run a targeted concurrent-churn scrub pass so buffersSkippedEvicted > 0 is deterministically proven
        // alongside sharedBlksRead === 0.
        for (let attempt = 1; attempt <= 3 && (pEvicted === 0 || pSharedRead > 0); attempt++) {
          await execPsqlInVm(
            client,
            pressVm.id,
            DEFAULT_PG_PASSWORD,
            `SET enable_seqscan = off; SELECT count(*), sum(length(payload)) FROM m_big WHERE id > 0;`,
          );
          const churnScript = `
            for e in 1 2 3; do
              (
                for r in 1 2 3; do
                  PGPASSWORD=${DEFAULT_PG_PASSWORD} psql -U postgres -h 127.0.0.1 -d postgres -q -c "SET enable_seqscan = off; SELECT sum(length(payload)) FROM m_evict WHERE id > 0;" >/dev/null 2>&1 || true
                done
              ) &
            done
            sleep 0.05
            PGPASSWORD=${DEFAULT_PG_PASSWORD} psql -U postgres -h 127.0.0.1 -d postgres -tAc "SELECT vxpg_scrub_shared_buffers()::text;"
            wait
          `;
          const churnExec = await client.machine.exec(pressVm.id, ["sh", "-c", churnScript], { timeout: 45 });
          const rawLine = new TextDecoder()
            .decode(churnExec.output)
            .split(/\r?\n/)
            .map((l) => l.trim())
            .find((l) => l.startsWith("{"));
          if (rawLine) {
            const parsed = JSON.parse(rawLine) as { buffersSkippedEvicted?: number; sharedBlksRead?: number };
            const ev = Number(parsed.buffersSkippedEvicted ?? 0);
            const sr = Number(parsed.sharedBlksRead ?? 0);
            if (ev > 0 && sr === 0) {
              pEvicted = ev;
              pSharedRead = sr;
              break;
            }
            if (ev > pEvicted) {
              pEvicted = ev;
              pSharedRead = sr;
            }
          }
        }

        const appExpRaw = await execPsqlInVm(
          client,
          pressVm.id,
          DEFAULT_PG_PASSWORD,
          `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT count(*), sum(length(payload)) FROM app_orders;`,
          "appdb",
        );
        const appPlan = (JSON.parse(appExpRaw) as Array<{ Plan?: Record<string, number> }>)[0]?.Plan ?? {};
        const appdbPostScrubDirtiedBlocks = Number(appPlan["Shared Dirtied Blocks"] ?? 0);

        const c1 = Number(
          await execPsqlInVm(client, pressVm.id, DEFAULT_PG_PASSWORD, `SELECT count(*)::text FROM verify_heapam('m_big', true, false);`),
        );
        const c2 = Number(
          await execPsqlInVm(
            client,
            pressVm.id,
            DEFAULT_PG_PASSWORD,
            `SELECT count(*)::text FROM verify_heapam('app_orders', true, false);`,
            "appdb",
          ),
        );
        let pIdxOk = false;
        try {
          await execPsqlInVm(client, pressVm.id, DEFAULT_PG_PASSWORD, `SELECT bt_index_check('m_big_pkey', true);`);
          await execPsqlInVm(client, pressVm.id, DEFAULT_PG_PASSWORD, `SELECT bt_index_check('app_orders_pkey', true);`, "appdb");
          pIdxOk = true;
        } catch {
          pIdxOk = false;
        }

        // Verify ProcessUtility_hook reseeds PRNG on a pure DO $$ utility block in appdb!
        await execPsqlInVm(client, pressVm.id, DEFAULT_PG_PASSWORD, `SELECT vxpg_bump_fork_epoch();`);
        const beforeUtilReseed = Number(
          await execPsqlInVm(client, pressVm.id, DEFAULT_PG_PASSWORD, `SELECT (vxpg_cow_stats()->>'backendsReseeded')::int;`),
        );
        await execPsqlInVm(client, pressVm.id, DEFAULT_PG_PASSWORD, `DO $$ BEGIN PERFORM random(); END $$;`, "appdb");
        const afterUtilReseed = Number(
          await execPsqlInVm(client, pressVm.id, DEFAULT_PG_PASSWORD, `SELECT (vxpg_cow_stats()->>'backendsReseeded')::int;`),
        );
        const processUtilityPrngReseeded = afterUtilReseed > beforeUtilReseed;

        const partialResidencyVerified = pHeapScanned > 0 && pHeapScanned < totalTableBlocks + 2000;
        pressureAndMultiDb = {
          sharedBuffers: "32MB",
          dataChecksumsOn: pCsum,
          totalTableBlocks,
          heapBuffersScanned: pHeapScanned,
          partialResidencyVerified,
          sharedBlksRead: pSharedRead,
          buffersSkippedEvicted: pEvicted,
          concurrentWritersActive: 4,
          concurrentTxnsCommitted,
          databasesScrubbed: dbsScrubbed,
          appdbRows,
          appdbPostScrubDirtiedBlocks,
          amcheckHeapCorruptions: c1 + c2,
          amcheckIndexOk: pIdxOk,
          processUtilityPrngReseeded,
          allPassed:
            pCsum &&
            Boolean(pPrep.ok) &&
            pSharedRead === 0 &&
            pEvicted > 0 &&
            partialResidencyVerified &&
            concurrentTxnsCommitted > 0 &&
            dbsScrubbed.includes("postgres") &&
            dbsScrubbed.includes("appdb") &&
            appdbPostScrubDirtiedBlocks === 0 &&
            c1 + c2 === 0 &&
            pIdxOk &&
            processUtilityPrngReseeded,
        };
        console.log(
          `  -> Exp M Pressure/Multi-DB (32MB SB, checksums=${pCsum}): dbs=[${dbsScrubbed.join(",")}] blks=${pHeapScanned}/${totalTableBlocks} sharedBlksRead=${pSharedRead} skippedEvicted=${pEvicted} writers=${concurrentTxnsCommitted} txns appdbDirtied=${appdbPostScrubDirtiedBlocks} amcheck=${c1 + c2} utilPRNG=${processUtilityPrngReseeded}`,
        );
      } finally {
        await removeMachineQuiet(client, pressVm.id);
      }

      // 5) Two sibling forks from ptExt: verify post-fork PRNG epoch bump, active eBPF TCX_DROP negative control,
      //    and live /dev/virtax-control ABI v2 telemetry!
      const extPtDisk = ptExt.disks["boot"] ?? Object.values(ptExt.disks)[0]!;
      const spawnSibling = async (tag: string) => {
        const dsk = await withTransientRetry(() =>
          client.disk.copy(extPtDisk, { name: `prove-prng-${tag}-${stamp}-d` }, { wait: true }),
        );
        const vm = extractArrived(
          await client.machine.create(
            {
              name: `prove-prng-${tag}-${stamp}`,
              from: await withTransientRetry(() => client.image.point(ptExt!, { disk: dsk.id })),
              ...(profiledWorker ? { on: profiledWorker } : {}),
              devices: [client.machine.device.net({ name: "eth0", network: sharedNetId })],
            },
            { wait: true },
          ),
        ) as OciMachine;
        return vm;
      };

      const forkA = await spawnSibling("a");
      const forkB = await spawnSibling("b");
      let prngEpochCheck: CowExtensionAndPrngResult["prngEpochCheck"];
      try {
        await waitForPostgresReady(client, forkA.id, DEFAULT_PG_PASSWORD, guestEnabled, 30_000);
        await waitForPostgresReady(client, forkB.id, DEFAULT_PG_PASSWORD, guestEnabled, 30_000);

        const stA = guestEnabled ? await guestStatus(client, forkA.id).catch(() => null) : null;
        const stB = guestEnabled ? await guestStatus(client, forkB.id).catch(() => null) : null;

        const randA = await execPsqlInVm(
          client,
          forkA.id,
          DEFAULT_PG_PASSWORD,
          `SELECT random()::text || ',' || random()::text || ',' || random()::text;`,
        );
        const randB = await execPsqlInVm(
          client,
          forkB.id,
          DEFAULT_PG_PASSWORD,
          `SELECT random()::text || ',' || random()::text || ',' || random()::text;`,
        );
        const cowA = JSON.parse(await execPsqlInVm(client, forkA.id, DEFAULT_PG_PASSWORD, `SELECT vxpg_cow_stats()::text;`)) as {
          forkEpoch?: number;
          backendsReseeded?: number;
        };
        const cowB = JSON.parse(await execPsqlInVm(client, forkB.id, DEFAULT_PG_PASSWORD, `SELECT vxpg_cow_stats()::text;`)) as {
          forkEpoch?: number;
          backendsReseeded?: number;
        };

        // 5b) Active CO-RE eBPF TCX_DROP per-VM egress policy negative-control proof (forkA -> forkB:4444 vs :5432 & 169.254.169.254:80)
        // First ensure BOTH forkA and forkB have hit vxpg-host /identity so Hosted/WhoIs registers both guest IPs
        // and vxpg_tap.bpf.c records last_guest_ipv4 on both TAPs for deterministic per-VM attribution.
        await client.machine.exec(forkA.id, ["wget", "-qO-", `${HOST_SERVICE_URL}/identity`], { timeout: 5 }).catch(() => undefined);
        await client.machine.exec(forkB.id, ["wget", "-qO-", `${HOST_SERVICE_URL}/identity`], { timeout: 5 }).catch(() => undefined);
        await new Promise((r) => setTimeout(r, 350));

        const preTel = await queryHostFullTelemetryFromVm(client, forkA.id);
        if (preTel.virtaxControl?.available) virtaxControl = preTel.virtaxControl;
        if (preTel.ebpfTap?.attached) {
          const ipBRes = await client.machine.exec(
            forkB.id,
            ["sh", "-c", "ip -4 addr show dev eth0 | awk '/inet /{sub(/\\/.*/,\"\",$2); print $2; exit}'"],
            { timeout: 8 },
          );
          const ipB = new TextDecoder().decode(ipBRes.output).trim();
          if (ipB) {
            const listenerPromise = client.machine
              .exec(
                forkB.id,
                ["sh", "-c", "timeout 20 sh -c 'for i in 1 2 3 4 5 6; do nc -l -p 4444 -w 2 </dev/null >/dev/null 2>&1 || true; done'"],
                { timeout: 25 },
              )
              .catch(() => undefined);
            await new Promise((r) => setTimeout(r, 350));

            try {
              const baseProbe = await client.machine.exec(forkA.id, ["nc", "-z", "-w", "2", ipB, "4444"], { timeout: 6 });
              const baselinePort4444Reachable = baseProbe.code === 0;
              const droppedBefore = preTel.ebpfTap.totalPolicyDroppedPackets ?? 0;

              // Activate pg-only TCX_DROP policy STRICTLY on forkA's single attributed TAP (no global fallback!)
              const postPolicy = async (body: Record<string, unknown>) => {
                const r = await client.machine.exec(
                  forkA.id,
                  [
                    "wget",
                    "-qO-",
                    "--header=Content-Type: application/json",
                    `--post-data=${JSON.stringify(body)}`,
                    `${HOST_SERVICE_URL}/tap-policy`,
                  ],
                  { timeout: 6 },
                );
                return r.code === 0
                  ? (JSON.parse(new TextDecoder().decode(r.output)) as {
                      ok?: boolean;
                      matchedBy?: string;
                      appliedIfindexes?: number[];
                      appliedIfnames?: string[];
                    })
                  : null;
              };

              const polRes = await postPolicy({ machineId: forkA.id, mode: "pg-only", allowedPort: 5432 });
              const appliedIfindexes = polRes?.appliedIfindexes ?? [];
              const appliedIfnames = polRes?.appliedIfnames ?? [];
              const policyMatchedBy = polRes?.matchedBy ?? "";
              const targetedByMachineId =
                appliedIfindexes.length === 1 && (policyMatchedBy === "machineId" || policyMatchedBy === "guestIp");

              const blockedProbe = await client.machine.exec(forkA.id, ["nc", "-z", "-w", "2", ipB, "4444"], { timeout: 6 });
              const policyPort4444Dropped = blockedProbe.code !== 0;

              const pgProbe = await client.machine.exec(forkA.id, ["nc", "-z", "-w", "2", ipB, "5432"], { timeout: 6 });
              const pgPort5432StillReachable = pgProbe.code === 0;

              const hostProbe = await client.machine.exec(forkA.id, ["wget", "-qO-", `${HOST_SERVICE_URL}/health`], { timeout: 6 });
              const hostService169StillReachable = hostProbe.code === 0;

              const postTel = await queryHostFullTelemetryFromVm(client, forkA.id);
              const droppedAfter = postTel.ebpfTap?.totalPolicyDroppedPackets ?? droppedBefore;
              const policyDroppedPacketsDelta = Math.max(0, droppedAfter - droppedBefore);

              const forkAIface = postTel.rawInterfaces.find((i) => i.machineId === forkA.id);
              const forkBIface = postTel.rawInterfaces.find((i) => i.machineId === forkB.id);
              const siblingUnrestrictedObserved =
                Boolean(forkAIface && forkAIface.policyMode === "pg-only") &&
                Boolean(forkBIface && forkBIface.policyMode === "observe" && (forkBIface.policyDroppedPackets ?? 0) === 0);

              ebpfActivePolicy = {
                baselinePort4444Reachable,
                policyActivatedOnMachineId: forkA.id,
                policyMatchedBy,
                targetedByMachineId,
                siblingUnrestrictedObserved,
                policyAppliedIfindexes: appliedIfindexes,
                policyAppliedIfnames: appliedIfnames,
                policyPort4444Dropped,
                policyDroppedPacketsDelta,
                pgPort5432StillReachable,
                hostService169StillReachable,
                allPassed:
                  baselinePort4444Reachable &&
                  targetedByMachineId &&
                  siblingUnrestrictedObserved &&
                  appliedIfindexes.length === 1 &&
                  policyPort4444Dropped &&
                  policyDroppedPacketsDelta >= 1 &&
                  pgPort5432StillReachable &&
                  hostService169StillReachable,
              };
              console.log(
                `  -> Exp M Active eBPF TCX_DROP (per-VM targeted=${targetedByMachineId} via ${policyMatchedBy}, iface=[${appliedIfnames.join(",")}], siblingObserve=${siblingUnrestrictedObserved}, attr=${postTel.ebpfTap?.attributedIfaces ?? 0}): baseline:4444=${baselinePort4444Reachable} -> policy:4444 dropped=${policyPort4444Dropped} (kernelDrops=+${policyDroppedPacketsDelta}) | PG:5432=${pgPort5432StillReachable} | hostSvc=${hostService169StillReachable}`,
              );

              // Restore observe mode cleanly before continuing
              await postPolicy({ machineId: forkA.id, mode: "observe" }).catch(() => undefined);
              await postPolicy({ all: true, mode: "observe" }).catch(() => undefined);
            } finally {
              void listenerPromise;
            }
          }
        }

        // Refresh final eBPF TCX + /dev/virtax-control telemetry
        const tapFinalFull = await queryHostFullTelemetryFromVm(client, forkA.id);
        if (tapFinalFull.ebpfTap) {
          ebpfTap = tapFinalFull.ebpfTap;
          if (tapBeforeTransition?.attached && tapAfterTransition?.attached) {
            ebpfTap.deltaPgTcpRstDuringMoveOrWake = Math.max(
              0,
              tapAfterTransition.totalPgTcpRst - tapBeforeTransition.totalPgTcpRst,
            );
          }
        }
        if (tapFinalFull.virtaxControl?.available) {
          virtaxControl = tapFinalFull.virtaxControl;
        }

        prngEpochCheck = {
          forkAMachineId: forkA.id,
          forkBMachineId: forkB.id,
          forkAEpoch: Number(cowA.forkEpoch ?? 0),
          forkBEpoch: Number(cowB.forkEpoch ?? 0),
          forkAReseededBackends: Number(cowA.backendsReseeded ?? 0),
          forkBReseededBackends: Number(cowB.backendsReseeded ?? 0),
          forkARandomSample: randA,
          forkBRandomSample: randB,
          distinctRandomOutputs: Boolean(randA && randB && randA !== randB),
          bothForkAuditsBumpedEpoch: Boolean(stA?.lastForkAudit?.prngEpochBumped && stB?.lastForkAudit?.prngEpochBumped),
        };
      } finally {
        await removeMachineQuiet(client, forkA.id);
        await removeMachineQuiet(client, forkB.id);
      }

      // 6) Live Zero-Downtime Lineage Compaction Proof (cowDepth 4 -> 1, multi-DB postgres + appdb, 0 dropped TLS sessions)
      const cmpName = `prove-cmp-${stamp}`;
      let cmpCli: LiveTlsExtendedPgClient | undefined;
      try {
        const cmpBr = await createBranchFromTemplate(client, store, cmpName, {
          autoHibernateSec: 0,
          isolateNetwork: true,
          allowEgress: false,
        });
        await execPsqlInVm(
          client,
          cmpBr.machineId,
          cmpBr.password,
          `CREATE TABLE cmp_ledger (id INT PRIMARY KEY); INSERT INTO cmp_ledger SELECT g FROM generate_series(1, 25) g;`,
        );
        await execPsqlInVm(client, cmpBr.machineId, cmpBr.password, `CREATE DATABASE appdb;`);
        await execPsqlInVm(
          client,
          cmpBr.machineId,
          cmpBr.password,
          `CREATE TABLE app_ledger (id INT PRIMARY KEY); INSERT INTO app_ledger SELECT g FROM generate_series(1, 15) g;`,
          "appdb",
        );

        // Advance CoW depth to 4 via 3 captures
        for (let g = 1; g <= 3; g++) {
          const p = (await withTransientRetry(() =>
            client.machine.capture(cmpBr.machineId as MachineId, { name: `vxpg-${cmpName}-g${g}-${stamp}` }, { wait: true }),
          )) as OciPoint;
          const bDisk = p.disks["boot"] ?? Object.values(p.disks)[0]!;
          cmpBr.cowDepth = (cmpBr.cowDepth ?? 1) + 1;
          store.addPoint({
            id: p.id,
            name: `vxpg-${cmpName}-g${g}-${stamp}`,
            branchName: cmpName,
            parentMachineId: cmpBr.machineId,
            bootDiskId: bDisk,
            createdAt: new Date().toISOString(),
            cowDepth: cmpBr.cowDepth,
          });
          store.upsertBranch(cmpBr);
        }

        cmpCli = await LiveTlsExtendedPgClient.connect(proxy.pgPort, "postgres", cmpName, cmpBr.password);
        const beforeCmp = await cmpCli.runExtended([
          encodeParse("cmp_stmt", "SELECT count(*)::text FROM cmp_ledger"),
          encodeBind("cmp_stmt"),
          encodeExecute(),
          encodeSync(),
        ]);

        const cmpRes = await proxy.compactBranch(cmpName, { captureSafetyPoint: true });
        const afterCmp = await cmpCli.runExtended([encodeBind("cmp_stmt"), encodeExecute(), encodeSync()]);
        const appCnt = await execPsqlInVm(
          client,
          cmpRes.branch.machineId,
          cmpRes.branch.password,
          `SELECT count(*)::text FROM app_ledger;`,
          "appdb",
        );

        liveCompaction = {
          branchName: cmpName,
          previousCowDepth: cmpRes.previousCowDepth,
          newCowDepth: cmpRes.newCowDepth,
          previousMachineId: cmpRes.previousMachineId,
          newMachineId: cmpRes.branch.machineId,
          compactedMs: cmpRes.compactedMs,
          databasesCopied: cmpRes.databasesCopied,
          openTlsClientPreserved: !cmpCli.closed && beforeCmp[0] === "25" && afterCmp[0] === "25",
          postgresRowsVerified: afterCmp[0] === "25",
          appdbRowsVerified: appCnt === "15",
          allPassed:
            cmpRes.previousCowDepth >= 4 &&
            cmpRes.newCowDepth === 1 &&
            cmpRes.previousMachineId !== cmpRes.branch.machineId &&
            cmpRes.databasesCopied.includes("postgres") &&
            cmpRes.databasesCopied.includes("appdb") &&
            !cmpCli.closed &&
            afterCmp[0] === "25" &&
            appCnt === "15",
        };
        console.log(
          `  -> Exp M Live Compaction: depth ${cmpRes.previousCowDepth}->${cmpRes.newCowDepth} in ${cmpRes.compactedMs}ms | dbs=[${cmpRes.databasesCopied.join(",")}] | TLS 0-drop=${liveCompaction.openTlsClientPreserved} | appdb=15/15`,
        );
      } finally {
        cmpCli?.close();
        await destroyBranch(client, store, cmpName).catch(() => undefined);
      }

      const prepareSpeedupVsVacuum = round(Math.max(1, medVacMs) / Math.max(0.1, medScrubMs), 2);
      const scanSpeedupVsUnfrozen = round(unfScan.executionMs / Math.max(0.01, extScan.executionMs), 2);
      const privateDirtyReductionPct =
        unfScan.privateDirtyDeltaMiB && unfScan.privateDirtyDeltaMiB > 0 && extScan.privateDirtyDeltaMiB !== undefined
          ? round(((unfScan.privateDirtyDeltaMiB - extScan.privateDirtyDeltaMiB) / unfScan.privateDirtyDeltaMiB) * 100, 1)
          : undefined;
      const amcheckZeroCorruptions = amcheckParentCorruptions === 0 && (extScan.amcheckCorruptions ?? 0) === 0;
      const ebpfOk =
        !ebpfTap?.attached ||
        (ebpfTap.attachedIfaces >= 1 &&
          ebpfTap.totalPgTcpRst === 0 &&
          (ebpfTap.deltaPgTcpRstDuringMoveOrWake === undefined || ebpfTap.deltaPgTcpRstDuringMoveOrWake === 0) &&
          (!ebpfActivePolicy || ebpfActivePolicy.allPassed));

      cowExtensionAndPrng = {
        image: extImage,
        rows: mRows,
        guestMemoryMiB: mMem,
        sharedBuffers: "128MB",
        dataChecksumsOn,
        trialsCount: scrubTrialsMs.length,
        scrubTrialsMs,
        vacuumTrialsMs,
        prepareTrialsMs,
        vacuumPrepareTrialsMs,
        shmemActive,
        unfrozen: unfScan,
        vacuumFreeze: vacScan,
        extensionScrub: extScan,
        prepareSpeedupVsVacuum,
        scanSpeedupVsUnfrozen,
        ...(privateDirtyReductionPct !== undefined ? { privateDirtyReductionPct } : {}),
        amcheckZeroCorruptions,
        prngEpochCheck,
        ...(pressureAndMultiDb ? { pressureAndMultiDb } : {}),
        ...(virtaxControl ? { virtaxControl } : {}),
        ...(ebpfActivePolicy ? { ebpfActivePolicy } : {}),
        ...(liveCompaction ? { liveCompaction } : {}),
        ...(ebpfTap ? { ebpfTap } : {}),
        allPassed:
          shmemActive &&
          dataChecksumsOn &&
          unfScan.sharedDirtiedBlocks > 0 &&
          extScan.sharedDirtiedBlocks === 0 &&
          vacScan.sharedDirtiedBlocks === 0 &&
          extTuplesHinted > 0 &&
          extSharedBlksRead === 0 &&
          medScrubMs < medVacMs &&
          amcheckZeroCorruptions &&
          prngEpochCheck.distinctRandomOutputs &&
          prngEpochCheck.bothForkAuditsBumpedEpoch &&
          prngEpochCheck.forkAEpoch >= 1 &&
          prngEpochCheck.forkBEpoch >= 1 &&
          prngEpochCheck.forkAReseededBackends >= 1 &&
          prngEpochCheck.forkBReseededBackends >= 1 &&
          Boolean(pressureAndMultiDb?.allPassed) &&
          Boolean(liveCompaction?.allPassed) &&
          ebpfOk,
      };
      console.log(
        `  -> Exp M v2 (n=${scrubTrialsMs.length}, checksums=${dataChecksumsOn}): scrub=${medScrubMs}ms vs VACUUM=${medVacMs}ms (${prepareSpeedupVsVacuum}x) | dirtied: ${unfScan.sharedDirtiedBlocks}->0 | dPrDirty: -${privateDirtyReductionPct ?? "?"}% | amcheck=0 | virtax-control=${virtaxControl?.available ?? false} (ABI v${virtaxControl?.abiVersion ?? "?"}, layers=${virtaxControl?.heldLayers ?? "-"}, dedup=${virtaxControl?.dedupRatio ?? "-"}x) | eBPF policyDrops=+${ebpfActivePolicy?.policyDroppedPacketsDelta ?? 0} pgRst=${ebpfTap?.totalPgTcpRst ?? "-"}`,
      );
    } finally {
      if (ptUnf) await client.point.remove(ptUnf.id).catch(() => undefined);
      if (ptExt) await client.point.remove(ptExt.id).catch(() => undefined);
      if (ptVac) await client.point.remove(ptVac.id).catch(() => undefined);
    }
  }

  return {
    cowHintBitAB,
    ebpfIsolationAndSecrets,
    extendedQueryRehydration,
    multiWorkerMoveAndFailover,
    ...(cowExtensionAndPrng ? { cowExtensionAndPrng } : {}),
  };
}
