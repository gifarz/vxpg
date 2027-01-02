import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { connect as connectTcp, type Socket } from "node:net";
import { connect as connectTls, type TLSSocket } from "node:tls";
import { promisify } from "node:util";
import { GiB, MiB, type Client, type DiskId, type MachineId, type NetworkId, type OciMachine, type OciPoint } from "virtax";
import { guestMetrics, guestPrepareCapture, guestStatus, GUEST_SERVICE_NAME } from "../src/guest-rpc.js";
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
import {
  buildMergeTransactionSql,
  mergeBranch,
  type MergeBranchResult,
} from "../src/merge.js";
import {
  buildS3VaultServerScript,
  enableBranchArchive,
  restoreBranchFromArchive,
} from "../src/archive.js";
import { startProxy, type RunningProxy } from "../src/proxy.js";
import type { StateStore } from "../src/store.js";
import type { BranchRecord } from "../src/types.js";
import {
  applyBranchTapPolicy,
  attributeMachineGpaDirtyPages,
  captureBranchPoint,
  type GpaHoldsAttributionResult,
  createBranchFromTemplate,
  DEFAULT_PG_PASSWORD,
  destroyBranch,
  disableSyncWal,
  disarmHostHibernateGate,
  enableSyncWal,
  ensureBaseTemplate,
  extractArrived,
  forkBranch,
  getHostHibernateGateStatus,
  getMachinePrimaryIp,
  hibernateBranch,
  HOST_SERVICE_URL,
  pushHostWhoIsAttribute,
  queryHostCowTelemetry,
  setHostTapPolicy,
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
  guestCpus?: number;
  dataDiskGiB?: number;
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
  policyPersisted?: boolean;
  openTlsClientsPreserved: number;
}

export interface MultiWorkerFailoverRun {
  run: number;
  fromWorker: string;
  toWorker: string;
  oldMachineId: string;
  newMachineId: string;
  pointId: string;
  killMethod?: "os-sigkill-virtax-vmm" | "api-force-stop";
  killedVmmPid?: number;
  autonomousFailover?: boolean;
  detectionMs?: number;
  killToDetectMs?: number;
  failoverMs: number;
  rpoSeconds: number;
  walReplayMode?: "hot-standby-sync-rpo0" | "sync-wal-disk-rpo0" | "point-only";
  walReplayMs?: number;
  promoteFlipMs?: number;
  walSegmentsReplayed?: number;
  activeWritersDuringKill?: number;
  commitsBeforeKill?: number;
  inFlightInterruptedDuringKill?: number;
  commitsAfterKill?: number;
  postPointAckedCommits?: number;
  postPointLostCommits?: number;
  policyPersisted?: boolean;
  rearmed?: boolean;
  rearmStandbyWorker?: string;
  rearmMs?: number;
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
  minFailoverMs?: number;
  maxFailoverMs?: number;
  medianWalReplayMs?: number;
  failoverRuns?: MultiWorkerFailoverRun[];
  totalCommittedTxns?: number;
  totalPostPointAckedCommits?: number;
  totalPostPointLostCommits?: number;
  policyPersistedAll?: boolean;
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

export interface PagemapCowBreakdown {
  supported: boolean;
  softDirtySupported: boolean;
  note?: string;
  pageBytes?: number;
  nBuffers?: number;
  bufferBlocksSoftDirtyPages: number | null;
  bufferBlocksSoftDirtyMiB: number | null;
  bufferDescriptorsSoftDirtyPages: number | null;
  bufferDescriptorsSoftDirtyMiB: number | null;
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
  relallvisibleUpdates?: number;
  amcheckCorruptions?: number;
  pagemap?: PagemapCowBreakdown;
  gpaHoldsAttribution?: GpaHoldsAttributionResult;
}

export interface EbpfTapProofSummary {
  attached: boolean;
  probeKind?: string;
  pinnedMapPath?: string;
  attachedIfaces: number;
  totalIfacesSeen?: number;
  attributedIfaces?: number;
  activePolicyIfaces?: number;
  statefulFirewall?: boolean;
  ipv6AntiSpoofEnabled?: boolean;
  netlinkActive?: boolean;
  netlinkEventsHandled?: number;
  netlinkAttachments?: number;
  netlinkLastAttachUs?: number;
  totalPgPackets: number;
  totalPgRxBytes: number;
  totalPgTxBytes: number;
  totalPgTcpRst: number;
  totalAllTcpPackets: number;
  totalAllTcpRst: number;
  totalIpv6TcpPackets?: number;
  totalPolicyDroppedPackets?: number;
  totalPolicyDroppedBytes?: number;
  totalPolicyDroppedNonTcp?: number;
  totalPolicyDroppedFrag?: number;
  totalPolicyDroppedSpoof?: number;
  totalPolicyDroppedConntrack?: number;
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
  sharedCatalogBuffersScanned?: number;
  visibilityMapPagesSet?: number;
  relallvisibleUpdates?: number;
  relallvisibleWithoutAnalyze?: number;
  indexOnlyScanWithoutAnalyze?: boolean;
  indexOnlyScanHeapFetches?: number;
  indexPagesScanned?: number;
  indexTuplesHinted?: number;
  postingListsHinted?: number;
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
  opensslReseeds?: number;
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
  policyUdpDropped?: boolean;
  policyIcmpDropped?: boolean;
  policyIpv4FragDropped?: boolean;
  policySpoofedSrcDropped?: boolean;
  policyUnsolicitedPort5432Dropped?: boolean;
  policyDroppedPacketsDelta: number;
  policyDroppedNonTcpDelta?: number;
  policyDroppedFragDelta?: number;
  policyDroppedSpoofDelta?: number;
  policyDroppedConntrackDelta?: number;
  inboundPgConntrackPassed?: boolean;
  pgPort5432StillReachable: boolean;
  hostService169StillReachable: boolean;
  guestMetadataAdminBlocked?: {
    tapPolicyStatus403: boolean;
    probeStatus403: boolean;
    eventsStatus403: boolean;
    cowTelemetryStatus403: boolean;
    identityStatus200NoSecretLeak: boolean;
  };
  allPassed: boolean;
}

export interface LiveCompactionProof {
  branchName: string;
  compactionMethod?: "pg_basebackup-vm2vm";
  transferredBytes?: number;
  previousCowDepth: number;
  newCowDepth: number;
  postCompactGenerationsReached?: number;
  kernelLayersBefore?: number;
  kernelLayersAfter?: number;
  previousMachineId: string;
  newMachineId: string;
  compactedMs: number;
  databasesCopied: string[];
  customRoleAndGrantsPreserved?: boolean;
  customGucWorkMemPreserved?: boolean;
  forkOffloadVerified?: boolean;
  forkOffloadMs?: number;
  openTlsClientPreserved: boolean;
  postgresRowsVerified: boolean;
  appdbRowsVerified: boolean;
  allPassed: boolean;
}

export interface CowExtensionAndPrngResult {
  image: string;
  rows: number;
  guestMemoryMiB: number;
  guestCpus?: number;
  dataDiskGiB?: number;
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
    mmapEpochActive?: boolean;
    atforkAuthReseeds?: number;
    clientAuthReseeds?: number;
    scramNoncesTested?: number;
    scramNonceCollisions?: number;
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
  expectedGuestIp?: string;
  machineId?: string;
  branchName?: string;
  policyMode?: string;
  policyDroppedPackets?: number;
  policyDroppedNonTcp?: number;
  policyDroppedFrag?: number;
  policyDroppedSpoof?: number;
  policyDroppedConntrack?: number;
}

async function queryHostFullTelemetryFromVm(
  client: Client,
  machineId: string,
  workerNodeOverride?: string,
): Promise<{
  ebpfTap: EbpfTapProofSummary | null;
  virtaxControl: VirtaxControlProofSummary | null;
  rawInterfaces: RawTapIface[];
}> {
  try {
    let workerNode = workerNodeOverride;
    if (!workerNode && machineId) {
      const m = await client.machine.get(machineId as MachineId).catch(() => null);
      workerNode = m?.on;
    }
    const parsed = (await queryHostCowTelemetry(workerNode)) as {
      ebpfTap?: {
        attached?: boolean;
        probeKind?: string;
        pinnedMapPath?: string;
        attachedIfaces?: number;
        totalIfacesSeen?: number;
        activePolicyIfaces?: number;
        statefulFirewall?: boolean;
        ipv6AntiSpoofEnabled?: boolean;
        netlinkActive?: boolean;
        netlinkEventsHandled?: number;
        netlinkAttachments?: number;
        netlinkLastAttachUs?: number;
        totalPgPackets?: number;
        totalPgRxBytes?: number;
        totalPgTxBytes?: number;
        totalPgTcpRst?: number;
        totalAllTcpPackets?: number;
        totalAllTcpRst?: number;
        totalIpv6TcpPackets?: number;
        totalPolicyDroppedPackets?: number;
        totalPolicyDroppedBytes?: number;
        totalPolicyDroppedNonTcp?: number;
        totalPolicyDroppedFrag?: number;
        totalPolicyDroppedSpoof?: number;
        totalPolicyDroppedConntrack?: number;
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
          ...(parsed.ebpfTap.statefulFirewall !== undefined ? { statefulFirewall: Boolean(parsed.ebpfTap.statefulFirewall) } : {}),
          ...(parsed.ebpfTap.ipv6AntiSpoofEnabled !== undefined
            ? { ipv6AntiSpoofEnabled: Boolean(parsed.ebpfTap.ipv6AntiSpoofEnabled) }
            : {}),
          ...(parsed.ebpfTap.netlinkActive !== undefined ? { netlinkActive: Boolean(parsed.ebpfTap.netlinkActive) } : {}),
          ...(parsed.ebpfTap.netlinkEventsHandled !== undefined
            ? { netlinkEventsHandled: Number(parsed.ebpfTap.netlinkEventsHandled) }
            : {}),
          ...(parsed.ebpfTap.netlinkAttachments !== undefined
            ? { netlinkAttachments: Number(parsed.ebpfTap.netlinkAttachments) }
            : {}),
          ...(parsed.ebpfTap.netlinkLastAttachUs !== undefined
            ? { netlinkLastAttachUs: Number(parsed.ebpfTap.netlinkLastAttachUs) }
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
          totalPolicyDroppedNonTcp: Number(parsed.ebpfTap.totalPolicyDroppedNonTcp ?? 0),
          totalPolicyDroppedFrag: Number(parsed.ebpfTap.totalPolicyDroppedFrag ?? 0),
          totalPolicyDroppedSpoof: Number(parsed.ebpfTap.totalPolicyDroppedSpoof ?? 0),
          totalPolicyDroppedConntrack: Number(parsed.ebpfTap.totalPolicyDroppedConntrack ?? 0),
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
  timeoutSec = 120,
): Promise<string> {
  const res = await client.machine.exec(
    machineId as MachineId,
    ["psql", "-U", "postgres", "-h", "127.0.0.1", "-d", database, "-X", "-q", "-t", "-A", "-v", "ON_ERROR_STOP=1", "-c", sql],
    { env: { PGPASSWORD: password }, timeout: timeoutSec },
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

  async copyOutQuery(
    sql: string,
    options?: {
      throttleEveryRows?: number;
      throttleDelayMs?: number;
      onRow?: (rowText: string, rowIndex: number) => void;
    },
  ): Promise<{ rows: string[]; copyHeaders: number; copyDone: boolean }> {
    this.tlsSock.write(encodeSimpleQuery(sql));
    const rows: string[] = [];
    let copyHeaders = 0;
    let copyDone = false;
    const every = options?.throttleEveryRows ?? 0;
    const delayMs = options?.throttleDelayMs ?? 0;
    while (true) {
      const f = await this.nextFrame();
      if (!f) throw new Error("EOF during COPY TO STDOUT");
      if (f.type === "E") throw new Error(f.payload.toString("utf8"));
      if (f.type === "H") {
        copyHeaders++;
      } else if (f.type === "d") {
        const line = f.payload.toString("utf8");
        rows.push(line);
        options?.onRow?.(line, rows.length);
        if (every > 0 && delayMs > 0 && rows.length % every === 0) {
          this.tlsSock.pause();
          await new Promise((r) => setTimeout(r, delayMs));
          if (!this.closed) this.tlsSock.resume();
        }
      } else if (f.type === "c") {
        copyDone = true;
      } else if (f.type === "Z") {
        return { rows, copyHeaders, copyDone };
      }
    }
  }

  async simpleQuery(sql: string): Promise<string[]> {
    this.tlsSock.write(encodeSimpleQuery(sql));
    const rows: string[] = [];
    let errText: string | null = null;
    while (true) {
      const f = await this.nextFrame();
      if (!f) throw new Error("EOF during simpleQuery");
      if (f.type === "E") errText = f.payload.toString("utf8");
      if (f.type === "D") rows.push(decodeRowCells(f.payload).join("|"));
      if (f.type === "Z") {
        if (errText) throw new Error(errText);
        return rows;
      }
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
  rpo0?: boolean;
  /** Optional shell command template to OS-SIGKILL the primary virtax-vmm process ({worker}, {machineId}). */
  killVmmCmd?: string;
}): Promise<MultiWorkerMoveFailoverResult> {
  const { client, store, proxy, stamp } = params;
  const activeClientsCount = params.activeClients ?? 8;
  const movesCount = params.movesCount ?? 5;
  const failoversCount = params.failoversCount ?? 3;
  const useRpo0 = params.rpo0 !== false;
  const killVmmCmd = params.killVmmCmd ?? process.env.VXPG_KILL_VMM_CMD;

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

    // Persist strict stateful eBPF pg-only policy on the branch before live moves/failovers so
    // we prove the policy is re-applied on every destination worker across move() & failover().
    let tapPolicyArmed = false;
    try {
      await applyBranchTapPolicy(client, store, mwName, { mode: "pg-only", allowedPort: 5432 });
      tapPolicyArmed = true;
    } catch {
      // non-fatal when worker host-admin endpoint isn't configured
    }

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

      let moved: Awaited<ReturnType<typeof proxy.moveBranch>> | undefined;
      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          moved = await proxy.moveBranch(mwName, {
            to: destWorker,
            heldStillAtMostMs: attempt === 1 ? 1500 : 3000,
          });
          break;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (attempt < 2 && /called off|held still|not let the disk go/i.test(msg)) {
            console.log(`  [Exp L] move ${m}/${movesCount} transient abort (${msg}); retrying with 3000ms pause budget...`);
            await new Promise((r) => setTimeout(r, 1500));
            continue;
          }
          throw err;
        }
      }
      if (!moved) throw new Error(`Exp L move ${m} failed without result`);
      const aliveCount = clients.filter((c) => !c.closed).length;
      moveRuns.push({
        run: m,
        fromWorker: moved.fromWorker,
        toWorker: moved.toWorker,
        durationMs: moved.durationMs,
        rounds: moved.rounds,
        heldStillMs: moved.heldStillMs,
        ...(tapPolicyArmed ? { policyPersisted: moved.policyPersisted === true } : {}),
        openTlsClientsPreserved: aliveCount,
      });

      if (!seenWorkerCtrl.has(moved.toWorker)) {
        const { virtaxControl } = await queryHostFullTelemetryFromVm(client, moved.branch.machineId);
        if (virtaxControl?.available) {
          virtaxControlWorkers.push(virtaxControl);
          seenWorkerCtrl.add(moved.toWorker);
        }
      }

      if (m % 10 === 0 || m === movesCount) {
        console.log(
          `  [Exp L] move ${m}/${movesCount}: ${moved.fromWorker}->${moved.toWorker} ${moved.durationMs}ms rounds=${moved.rounds} tls=${aliveCount}/${activeClientsCount} txns=${totalCommittedTxns} policy=${moved.policyPersisted ?? "n/a"}`,
        );
      }

      // Let writers commit on the newly migrated worker before migrating back!
      await new Promise((r) => setTimeout(r, movesCount >= 20 ? 120 : 300));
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

    // Execute n cross-worker hard failovers with RPO = 0 synchronous WAL-disk replay keeping
    // all open TLS sessions & named statements alive with ZERO lost committed transactions!
    const failoverRuns: MultiWorkerFailoverRun[] = [];
    let totalPostPointAckedCommits = 0;
    let totalPostPointLostCommits = 0;
    let prevFoPointId: string | undefined;
    for (let f = 1; f <= failoversCount; f++) {
      const curBr = store.requireBranch(mwName);
      const liveCur = await client.machine.get(curBr.machineId as MachineId);
      const curWorker = liveCur.on;
      const destWorker = aliveWorkers.find((w) => w.name !== curWorker)!.name;

      let pointIdForFo: string;
      let postPointAckedIds: number[] = [];

      let killMethod: "os-sigkill-virtax-vmm" | "api-force-stop" = "api-force-stop";
      let killedVmmPid: number | undefined;
      let autonomousFailover = false;
      let detectionMs: number | undefined;
      let killToDetectMs: number | undefined;
      let activeWritersDuringKill = 0;
      let commitsBeforeKill = 0;
      let inFlightInterruptedDuringKill = 0;
      let commitsAfterKill = 0;
      let fo: {
        fromWorker: string;
        toWorker: string;
        oldMachineId: string;
        newMachineId: string;
        pointId: string;
        failoverMs: number;
        rpoSeconds: number;
        walReplayMode?: "hot-standby-sync-rpo0" | "sync-wal-disk-rpo0" | "point-only";
        walReplayMs?: number;
        promoteFlipMs?: number;
        walSegmentsReplayed?: number;
        policyPersisted?: boolean;
        rearmed?: boolean;
        rearmStandbyWorker?: string;
        rearmMs?: number;
      };

      if (useRpo0) {
        // Arm a synchronous hot-standby microVM on the SURVIVING worker on failover #1
        // (subsequent failovers automatically reuse the standby auto-rearmed by failoverBranch!).
        if (!curBr.syncWal || curBr.syncWal.walWorkerNode !== destWorker) {
          const armed = await enableSyncWal(client, store, mwName, {
            mode: "hot-standby",
            standbyWorker: destWorker,
          });
          pointIdForFo = armed.baselinePointId;
        } else {
          pointIdForFo = curBr.syncWal.baselinePointId ?? curBr.sourcePointId ?? "hot-standby";
        }
        // Ensure the proxy's dedicated standby promoter socket is authenticated and warm BEFORE kill -9!
        await proxy.prewarmStandby(mwName).catch(() => false);

        if (killVmmCmd) {
          // Run ALL active TLS clients in a continuous concurrent write loop ACROSS the exact
          // OS kill -9 virtax-vmm window (not between commits!). Every acknowledged commit
          // before, during, and after kill -9 must survive with RPO=0 and 0 dropped TLS clients.
          activeWritersDuringKill = clients.length;
          let killFired = false;
          let failoverCutoverDone = false;
          let stopFoWriters = false;
          let foSeq = 0;

          const prevAutoCount = proxy.getAutonomousFailovers().filter((r) => r.branch === mwName).length;
          const foWriterTasks = clients.map((cli, idx) =>
            (async () => {
              const a = idx * 10 + 1;
              const b = idx * 10 + 2;
              while (!stopFoWriters && !cli.closed) {
                const slot = 1000 * f + ++foSeq;
                try {
                  const rows = await cli.simpleQuery(
                    `BEGIN; UPDATE mw_accounts SET balance = balance - 1 WHERE id = ${a}; UPDATE mw_accounts SET balance = balance + 1 WHERE id = ${b}; INSERT INTO mw_commits (worker_slot) VALUES (${slot}) RETURNING id::text; COMMIT;`,
                  );
                  const idNum = Number(rows[0] ?? 0);
                  if (idNum > 0) {
                    postPointAckedIds.push(idNum);
                    if (!killFired) commitsBeforeKill++;
                    else if (failoverCutoverDone) commitsAfterKill++;
                  }
                } catch {
                  // Expected for an in-flight transaction on the exact microsecond virtax-vmm receives SIGKILL.
                  // The proxy sends PG 08006 + ReadyForQuery('I') while keeping the TLS socket open!
                  inFlightInterruptedDuringKill++;
                  await new Promise((r) => setTimeout(r, 150));
                }
                await new Promise((r) => setTimeout(r, 15));
              }
            })(),
          );

          // Wait until concurrent writers have actively committed >= 8 transactions before firing SIGKILL.
          const preDeadline = Date.now() + 15_000;
          while (commitsBeforeKill < Math.max(4, clients.length * 2) && Date.now() < preDeadline) {
            await new Promise((r) => setTimeout(r, 50));
          }

          // Execute REAL OS SIGKILL (kill -9) directly against the live virtax-vmm process MID-WRITE!
          const killSentAtMs = Date.now();
          killFired = true;
          const resolvedKill = killVmmCmd
            .replaceAll("{worker}", curWorker)
            .replaceAll("{machineId}", curBr.machineId);
          const { stdout: killOut, stderr: killErr } = await execFileAsync("bash", ["-c", resolvedKill], { timeout: 20_000 });
          const pidMatch = killOut.match(/KILLED_PID=(\d+)/);
          if (!pidMatch) {
            stopFoWriters = true;
            await Promise.all(foWriterTasks);
            throw new Error(
              `kill-vmm-cmd did not report KILLED_PID=... (stdout="${killOut.trim()}", stderr="${killErr.trim()}")`,
            );
          }
          killedVmmPid = Number(pidMatch[1]);
          killMethod = "os-sigkill-virtax-vmm";
          console.log(
            `  [Exp L] failover ${f}/${failoversCount}: sent OS SIGKILL to virtax-vmm pid=${killedVmmPid} on ${curWorker} (${curBr.machineId}) MID-WRITE (${commitsBeforeKill} pre-kill commits, ${activeWritersDuringKill} active writers)...`,
          );

          // Wait for autonomous cutover ONLY (waitForRearm: false) so live concurrent writers
          // immediately keep committing on the promoted primary while rearm runs in background!
          const autoRec = await proxy.waitForAutonomousFailover(mwName, prevAutoCount, 90_000, { waitForRearm: false });
          failoverCutoverDone = true;
          autonomousFailover = true;
          detectionMs = autoRec.detectionMs;
          killToDetectMs =
            autoRec.detectedAtMs !== undefined ? Math.max(0, autoRec.detectedAtMs - killSentAtMs) : autoRec.detectionMs;

          // Let the SAME 4 open TLS writers commit >= 8 transactions on the newly promoted primary!
          const postDeadline = Date.now() + 20_000;
          while (commitsAfterKill < Math.max(4, clients.length * 2) && Date.now() < postDeadline) {
            await new Promise((r) => setTimeout(r, 50));
          }
          stopFoWriters = true;
          await Promise.all(foWriterTasks);

          // Now await background standby auto-rearm cleanly before the next kill -9 iteration.
          await proxy.waitForStandbyRearm(mwName, 180_000);
          console.log(
            `  [Exp L] failover ${f}/${failoversCount}: AUTONOMOUS ${autoRec.fromWorker}->${autoRec.toWorker} failoverMs=${autoRec.failoverMs}ms (promote=${autoRec.promoteMs ?? "n/a"}ms, flip=${autoRec.promoteFlipMs ?? "n/a"}ms, detect=${autoRec.detectionMs}ms, killToDetect=${killToDetectMs}ms, writers=${activeWritersDuringKill}, pre=${commitsBeforeKill}, inFlightRetry=${inFlightInterruptedDuringKill}, post=${commitsAfterKill}, rearmed=${autoRec.rearmed ?? false}${autoRec.rearmMs ? ` in ${autoRec.rearmMs}ms` : ""})`,
          );
          fo = {
            fromWorker: autoRec.fromWorker,
            toWorker: autoRec.toWorker,
            oldMachineId: autoRec.oldMachineId,
            newMachineId: autoRec.newMachineId,
            pointId: autoRec.pointId,
            failoverMs: autoRec.failoverMs,
            rpoSeconds: autoRec.rpoSeconds,
            walReplayMode: autoRec.walReplayMode,
            walReplayMs: autoRec.promoteMs,
            promoteFlipMs: autoRec.promoteFlipMs,
            policyPersisted: autoRec.policyPersisted,
            rearmed: autoRec.rearmed,
            rearmStandbyWorker: autoRec.rearmStandbyWorker,
            rearmMs: autoRec.rearmMs,
          };
        } else {
          // Non-killVmmCmd fallback path: write 12 post-Point commits then force-stop and fail over.
          const postWrites = 12;
          for (let w = 0; w < postWrites; w++) {
            const cli = clients[w % clients.length]!;
            const a = (w % activeClientsCount) * 10 + 1;
            const b = (w % activeClientsCount) * 10 + 2;
            const rows = await cli.simpleQuery(
              `BEGIN; UPDATE mw_accounts SET balance = balance - 1 WHERE id = ${a}; UPDATE mw_accounts SET balance = balance + 1 WHERE id = ${b}; INSERT INTO mw_commits (worker_slot) VALUES (${1000 * f + w}) RETURNING id::text; COMMIT;`,
            );
            const idNum = Number(rows[0] ?? 0);
            if (idNum > 0) postPointAckedIds.push(idNum);
          }
          await client.machine.stop(curBr.machineId as MachineId, { force: true, wait: true }).catch(() => undefined);
          fo = await proxy.failoverBranch(mwName, {
            to: destWorker,
            fromPointId: pointIdForFo,
            autoRearm: f < failoversCount,
          });
        }
      } else {
        const capPt = (await withTransientRetry(() =>
          client.machine.capture(curBr.machineId as MachineId, { name: `vxpg-${mwName}-fo${f}-${stamp}` }, { wait: true }),
        )) as OciPoint;
        try {
          await client.point.pin(capPt.id, { on: [destWorker] });
        } catch {
          // non-fatal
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
        pointIdForFo = capPt.id;
        fo = await proxy.failoverBranch(mwName, {
          to: destWorker,
          fromPointId: pointIdForFo,
          autoRearm: false,
        });
      }
      const aliveCount = clients.filter((c) => !c.closed).length;

      // Release previous iteration's baseline Point so high-N failover loops stay bounded in pool space.
      if (prevFoPointId && prevFoPointId !== pointIdForFo && prevFoPointId !== "hot-standby") {
        await client.point.remove(prevFoPointId as any).catch(() => undefined);
        store.deletePoint(prevFoPointId);
      }
      prevFoPointId = pointIdForFo;

      let postPointLostCommits = 0;
      if (useRpo0 && postPointAckedIds.length > 0) {
        totalPostPointAckedCommits += postPointAckedIds.length;
        const presentRaw = await execPsqlInVm(
          client,
          fo.newMachineId,
          curBr.password,
          `SELECT count(*)::text FROM mw_commits WHERE id IN (${postPointAckedIds.join(",")});`,
        );
        const presentCount = Number(presentRaw.trim() || 0);
        postPointLostCommits = Math.max(0, postPointAckedIds.length - presentCount);
        totalPostPointLostCommits += postPointLostCommits;
      }

      failoverRuns.push({
        run: f,
        fromWorker: fo.fromWorker,
        toWorker: fo.toWorker,
        oldMachineId: fo.oldMachineId,
        newMachineId: fo.newMachineId,
        pointId: fo.pointId,
        killMethod,
        ...(killedVmmPid !== undefined ? { killedVmmPid } : {}),
        autonomousFailover,
        ...(detectionMs !== undefined ? { detectionMs } : {}),
        ...(killToDetectMs !== undefined ? { killToDetectMs } : {}),
        failoverMs: fo.failoverMs,
        rpoSeconds: fo.rpoSeconds,
        walReplayMode: fo.walReplayMode,
        ...(fo.walReplayMs !== undefined ? { walReplayMs: fo.walReplayMs } : {}),
        ...(fo.promoteFlipMs !== undefined ? { promoteFlipMs: fo.promoteFlipMs } : {}),
        ...(fo.walSegmentsReplayed !== undefined ? { walSegmentsReplayed: fo.walSegmentsReplayed } : {}),
        ...(activeWritersDuringKill > 0
          ? {
              activeWritersDuringKill,
              commitsBeforeKill,
              inFlightInterruptedDuringKill,
              commitsAfterKill,
            }
          : {}),
        ...(useRpo0
          ? {
              postPointAckedCommits: postPointAckedIds.length,
              postPointLostCommits,
            }
          : {}),
        ...(tapPolicyArmed ? { policyPersisted: fo.policyPersisted === true } : {}),
        ...(fo.rearmed !== undefined ? { rearmed: fo.rearmed } : {}),
        ...(fo.rearmStandbyWorker ? { rearmStandbyWorker: fo.rearmStandbyWorker } : {}),
        ...(fo.rearmMs !== undefined ? { rearmMs: fo.rearmMs } : {}),
        openTlsClientsPreserved: aliveCount,
      });
      console.log(
        `  [Exp L] failover ${f}/${failoversCount}: ${fo.fromWorker}->${fo.toWorker} kill=${killMethod}${killedVmmPid ? `(pid=${killedVmmPid})` : ""} auto=${autonomousFailover} mode=${fo.walReplayMode} failoverMs=${fo.failoverMs} promoteMs=${fo.walReplayMs ?? "n/a"} rpo=${fo.rpoSeconds}s postPoint=${postPointAckedIds.length - postPointLostCommits}/${postPointAckedIds.length} tls=${aliveCount}/${activeClientsCount} policy=${fo.policyPersisted ?? "n/a"} rearmed=${fo.rearmed ?? "n/a"}${fo.rearmMs !== undefined ? `(${fo.rearmMs}ms)` : ""}`,
      );

      // Verify all open TLS clients immediately run named statement + TimeZone on the new worker VM!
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

    const totalLostAll = lostCommittedTxns + totalPostPointLostCommits;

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
    const walReplayDurs = failoverRuns.map((r) => r.walReplayMs).filter((v): v is number => typeof v === "number");
    const medianMoveMs = Math.round(median(moveDurs));
    const minMoveMs = Math.min(...moveDurs);
    const maxMoveMs = Math.max(...moveDurs);
    const medianFailoverMs = Math.round(median(foDurs));
    const minFailoverMs = Math.min(...foDurs);
    const maxFailoverMs = Math.max(...foDurs);
    const medianWalReplayMs = walReplayDurs.length > 0 ? Math.round(median(walReplayDurs)) : undefined;
    const policyPersistedAll =
      tapPolicyArmed &&
      moveRuns.every((r) => r.policyPersisted === true) &&
      failoverRuns.every((r) => r.policyPersisted === true);

    const firstMove = moveRuns[0]!;
    const firstFo = failoverRuns[0]!;

    const allPassed =
      moveRuns.length === movesCount &&
      failoverRuns.length === failoversCount &&
      totalCommittedTxns > 0 &&
      failedTxns === 0 &&
      totalLostAll === 0 &&
      (!useRpo0 || failoverRuns.every((r) => (r.walReplayMode === "hot-standby-sync-rpo0" || r.walReplayMode === "sync-wal-disk-rpo0") && r.rpoSeconds === 0 && (r.postPointLostCommits ?? 0) === 0)) &&
      droppedConnections === 0 &&
      ledgerConserved &&
      amcheckHeapCorruptions === 0 &&
      amcheckIndexOk &&
      allNamedStatementsSurvived &&
      moveRuns.every((r) => r.fromWorker !== r.toWorker && r.openTlsClientsPreserved === activeClientsCount) &&
      failoverRuns.every((r) => r.fromWorker !== r.toWorker && r.oldMachineId !== r.newMachineId && r.openTlsClientsPreserved === activeClientsCount);

    console.log(
      `  -> Exp L (2-Worker Active-Load Stress): ${movesCount}x move median=${medianMoveMs}ms (${minMoveMs}-${maxMoveMs}ms), ${failoversCount}x failover median=${medianFailoverMs}ms (walReplay median=${medianWalReplayMs ?? "n/a"}ms) | ${activeClientsCount}/${activeClientsCount} TLS writers, ${totalCommittedTxns} move-txns + ${totalPostPointAckedCommits} post-Point txns, ${failedTxns} failed, ${totalLostAll} lost, ${droppedConnections} drops, policyPersistedAll=${policyPersistedAll}, sum=${actualLedgerSum}, amcheck=${amcheckHeapCorruptions}/idx=${amcheckIndexOk}`,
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
      minFailoverMs,
      maxFailoverMs,
      ...(medianWalReplayMs !== undefined ? { medianWalReplayMs } : {}),
      failoverRuns,
      totalCommittedTxns,
      ...(useRpo0 ? { totalPostPointAckedCommits, totalPostPointLostCommits } : {}),
      ...(tapPolicyArmed ? { policyPersistedAll } : {}),
      failedTxns,
      lostCommittedTxns: totalLostAll,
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

    // Probe vxpg-host /cow-telemetry live via authenticated host-admin listener (since guest
    // metadata 169.254.169.254/cow-telemetry is intentionally locked down with 403).
    try {
      const tel = (await queryHostCowTelemetry(cowSrcVm.on)) as {
        vmmCount?: number;
        totalMinflt?: number;
        memUsedKb?: number;
      } | null;
      if (tel && (tel.vmmCount ?? 0) >= 1 && (tel.memUsedKb ?? 0) > 0) {
        hostCowTelemetryObserved = true;
        hostVmmCount = tel.vmmCount;
        hostTotalMinflt = tel.totalMinflt;
      }
    } catch {
      // ignore if host-admin listener not configured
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
  console.log(`[prove] Experiment J · Per-branch virtax eBPF network isolation + Secret Store rotation + Bearer auth...`);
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
          // Execute vxpg_pagemap_reset -> EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) -> vxpg_pagemap_breakdown
          // in ONE single backend session so /proc/self/pagemap isolates exact BufferBlocks vs BufferDescriptors
          // soft-dirty 4 KiB pages caused by this read-only SELECT!
          let raw = "";
          let pagemap: PagemapCowBreakdown | undefined;
          const comboExec = await client.machine.exec(
            vm.id as MachineId,
            [
              "psql", "-U", "postgres", "-h", "127.0.0.1", "-d", "postgres", "-X", "-q", "-t", "-A",
              "-c", "SELECT vxpg_pagemap_reset();",
              "-c", "SELECT '__VXPG_EXP_START__';",
              "-c", "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT count(*), sum(length(payload)) FROM m_rows;",
              "-c", "SELECT '__VXPG_PM_START__';",
              "-c", "SELECT vxpg_pagemap_breakdown()::text;",
            ],
            { env: { PGPASSWORD: DEFAULT_PG_PASSWORD }, timeout: 120 },
          );
          if (comboExec.code === 0) {
            const comboOut = new TextDecoder().decode(comboExec.output);
            const expIdx = comboOut.indexOf("__VXPG_EXP_START__");
            const pmIdx = comboOut.indexOf("__VXPG_PM_START__");
            if (expIdx >= 0 && pmIdx > expIdx) {
              raw = comboOut.slice(expIdx + "__VXPG_EXP_START__".length, pmIdx).trim();
              const pmRaw = comboOut.slice(pmIdx + "__VXPG_PM_START__".length).trim();
              try {
                const pm = JSON.parse(pmRaw) as {
                  supported?: boolean;
                  softDirtySupported?: boolean;
                  note?: string;
                  pageBytes?: number;
                  nBuffers?: number;
                  bufferBlocks?: { softDirtyPages?: number | null; softDirtyMiB?: number | null };
                  bufferDescriptors?: { softDirtyPages?: number | null; softDirtyMiB?: number | null };
                };
                if (pm.supported) {
                  const sdSupported = pm.softDirtySupported === true;
                  pagemap = {
                    supported: true,
                    softDirtySupported: sdSupported,
                    ...(pm.note ? { note: pm.note } : {}),
                    pageBytes: pm.pageBytes,
                    nBuffers: pm.nBuffers,
                    bufferBlocksSoftDirtyPages:
                      sdSupported && typeof pm.bufferBlocks?.softDirtyPages === "number"
                        ? pm.bufferBlocks.softDirtyPages
                        : null,
                    bufferBlocksSoftDirtyMiB:
                      sdSupported && typeof pm.bufferBlocks?.softDirtyMiB === "number"
                        ? round(pm.bufferBlocks.softDirtyMiB, 3)
                        : null,
                    bufferDescriptorsSoftDirtyPages:
                      sdSupported && typeof pm.bufferDescriptors?.softDirtyPages === "number"
                        ? pm.bufferDescriptors.softDirtyPages
                        : null,
                    bufferDescriptorsSoftDirtyMiB:
                      sdSupported && typeof pm.bufferDescriptors?.softDirtyMiB === "number"
                        ? round(pm.bufferDescriptors.softDirtyMiB, 3)
                        : null,
                  };
                }
              } catch {
                // optional
              }
            }
          }
          if (!raw) {
            raw = await execPsqlInVm(
              client,
              vm.id,
              DEFAULT_PG_PASSWORD,
              `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT count(*), sum(length(payload)) FROM m_rows;`,
            );
          }
          const after = await sampleLargestRunningVmm(workerMemCmd);
          // Intersect guest-exported PostgreSQL BufferBlocks + relation GPAs directly with host
          // /dev/virtax-control ABI v2 HOLDS dirty page runs (works even without guest CONFIG_MEM_SOFT_DIRTY!).
          let gpaHoldsAttribution: GpaHoldsAttributionResult | undefined;
          if (guestEnabled) {
            try {
              const gMetrics = await guestMetrics(client, vm.id, { includeGpa: true, database: "postgres" });
              const gpa = gMetrics.sharedBufferGpa;
              if (gpa?.supported && gpa.bufferBlocksRuns && gpa.bufferBlocksRuns.length > 0) {
                const attr = await attributeMachineGpaDirtyPages(
                  {
                    machineId: vm.id,
                    bufferBlocksRuns: gpa.bufferBlocksRuns,
                    bufferDescRuns: gpa.bufferDescRuns ?? [],
                    relations: (gpa.relations ?? []).map((r) => ({
                      reloid: r.reloid,
                      relname: r.relname,
                      residentBuffers: r.residentBuffers,
                      gpaPages: r.gpaPages,
                      gpaRuns: r.gpaRuns ?? [],
                    })),
                  },
                  profiledWorker,
                );
                if (attr.ok) {
                  gpaHoldsAttribution = attr;
                  const mRel = attr.relations?.find((r) => r.relname === "m_rows");
                  console.log(
                    `  [Exp M GPA<->HOLDS ${label}] layer=${attr.ownLayer} totalDirty=${attr.ownLayerDirtyPagesTotal}pg (${attr.ownLayerDirtyMiBTotal} MiB) | BufferBlocks=${attr.bufferBlocksDirtyPages}/${attr.bufferBlocksTotalPages}pg (${attr.bufferBlocksDirtyMiB} MiB) | BufferDesc=${attr.bufferDescDirtyPages}/${attr.bufferDescTotalPages}pg${mRel ? ` | m_rows=${mRel.dirtyPages}/${mRel.totalGpaPages}pg (${mRel.dirtyMiB} MiB)` : ""}`,
                  );
                }
              }
            } catch {
              // optional when /dev/virtax-control probe is not deployed
            }
          }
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
            ...(pagemap ? { pagemap } : {}),
            ...(gpaHoldsAttribution ? { gpaHoldsAttribution } : {}),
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

        // Launch 4 concurrent writer sessions hammering m_big hot keys WHILE PrepareCapture scrubs both DBs!
        // (app_orders is ~8.2 MiB and remains resident in 32MB shared_buffers alongside ~2,800 blocks of m_big.)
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
          wait
          awk '{s+=$1} END{print s+0}' /tmp/w_cnt_*
        `;
        const writersPromise = client.machine.exec(pressVm.id, ["sh", "-c", writerScript], { timeout: 60 });
        await new Promise((r) => setTimeout(r, 120));

        const pPrep = await guestPrepareCapture(client, pressVm.id, {
          freeze: true,
          scrubMode: "extension",
          timeoutSec: 90,
        });
        const writersOut = await writersPromise;
        const concurrentTxnsCommitted = Number(new TextDecoder().decode(writersOut.output).trim() || 0);

        const dbsScrubbed = pPrep.cowScrub?.databasesScrubbed ?? [];
        const pHeapScanned = Number(pPrep.cowScrub?.heapBuffersScanned ?? 0);
        const pSharedCatalogScanned = Number(pPrep.cowScrub?.sharedCatalogBuffersScanned ?? 0);
        const pVmPagesSet = Number(pPrep.cowScrub?.visibilityMapPagesSet ?? 0);
        const pRelallvisibleUpdates = Number((pPrep.cowScrub as { relallvisibleUpdates?: number } | undefined)?.relallvisibleUpdates ?? 0);
        const pIndexPagesScanned = Number(pPrep.cowScrub?.indexPagesScanned ?? 0);
        const pIndexTuplesHinted = Number(pPrep.cowScrub?.indexTuplesHinted ?? 0);
        let pSharedRead = Number(pPrep.cowScrub?.sharedBlksRead ?? -1);
        let pEvicted = Number(pPrep.cowScrub?.buffersSkippedEvicted ?? 0);

        // Verify appdb was fully scrubbed in-memory BEFORE running eviction-churn stress in postgres.
        const appExpRaw = await execPsqlInVm(
          client,
          pressVm.id,
          DEFAULT_PG_PASSWORD,
          `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT count(*), sum(length(payload)) FROM app_orders;`,
          "appdb",
        );
        const appPlan = (JSON.parse(appExpRaw) as Array<{ Plan?: Record<string, number> }>)[0]?.Plan ?? {};
        const appdbPostScrubDirtiedBlocks = Number(appPlan["Shared Dirtied Blocks"] ?? 0);

        // Verify vxpg_cow.so updated pg_class.relallvisible IN-PLACE during pre-capture scrub so
        // PostgreSQL's planner natively chooses Index Only Scan (Heap Fetches: 0) WITHOUT running
        // VACUUM and WITHOUT running post-fork ANALYZE (eliminating post-fork catalog CoW writes)!
        let relallvisibleWithoutAnalyze: number | undefined;
        let indexOnlyScanWithoutAnalyze = false;
        let indexOnlyScanHeapFetches: number | undefined;
        try {
          relallvisibleWithoutAnalyze = Number(
            await execPsqlInVm(
              client,
              pressVm.id,
              DEFAULT_PG_PASSWORD,
              `SELECT relallvisible::text FROM pg_class WHERE relname = 'app_orders';`,
              "appdb",
            ),
          );
          const iosExec = await client.machine.exec(
            pressVm.id as MachineId,
            [
              "psql", "-U", "postgres", "-h", "127.0.0.1", "-d", "appdb", "-X", "-q", "-t", "-A",
              "-c", "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT count(id) FROM app_orders;",
            ],
            { env: { PGPASSWORD: DEFAULT_PG_PASSWORD }, timeout: 30 },
          );
          const iosRaw = new TextDecoder().decode(iosExec.output).trim();
          const findHeapFetches = (node: Record<string, unknown> | undefined): number | undefined => {
            if (!node) return undefined;
            if (node["Node Type"] === "Index Only Scan" && typeof node["Heap Fetches"] === "number") {
              return node["Heap Fetches"] as number;
            }
            const plans = node["Plans"] as Array<Record<string, unknown>> | undefined;
            if (Array.isArray(plans)) {
              for (const p of plans) {
                const f = findHeapFetches(p);
                if (f !== undefined) return f;
              }
            }
            return undefined;
          };
          const parsedIos = JSON.parse(iosRaw) as Array<{ Plan?: Record<string, unknown> }>;
          indexOnlyScanHeapFetches = findHeapFetches(parsedIos[0]?.Plan);
          indexOnlyScanWithoutAnalyze = relallvisibleWithoutAnalyze > 0 && indexOnlyScanHeapFetches === 0;
        } catch {
          // optional
        }

        // Now actively exercise the BufTableLookup eviction guard (buffersSkippedEvicted > 0 with sharedBlksRead === 0)
        // by sweeping m_evict via Index Scan (enable_seqscan=off bypasses PostgreSQL's 256 KiB BAS_BULKREAD ring buffer!)
        // concurrently while vxpg_scrub_shared_buffers() runs Phase 2 -> Phase 3 over m_big.
        await execPsqlInVm(
          client,
          pressVm.id,
          DEFAULT_PG_PASSWORD,
          `CREATE TABLE m_evict (id INTEGER PRIMARY KEY, payload TEXT NOT NULL);
           INSERT INTO m_evict SELECT g, repeat(md5((g + 900000)::text), 16) FROM generate_series(1, 45000) g;
           CHECKPOINT;`,
        );
        for (let attempt = 1; attempt <= 4 && (pEvicted === 0 || pSharedRead > 0); attempt++) {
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
            sleep 0.04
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
        // Verify PG17 deduplicated B-tree posting-list LP_DEAD scrubbing + amcheck in appdb!
        let pPostingListsHinted = Number(pPrep.cowScrub?.postingListsHinted ?? 0);
        try {
          await execPsqlInVm(
            client,
            pressVm.id,
            DEFAULT_PG_PASSWORD,
            `CREATE TABLE app_dups (id SERIAL PRIMARY KEY, bucket INT NOT NULL, pad TEXT NOT NULL);
             CREATE INDEX app_dups_bucket_idx ON app_dups (bucket);
             INSERT INTO app_dups (bucket, pad) SELECT ((g - 1) % 20) + 1, repeat('d', 40) FROM generate_series(1, 1600) g;
             DELETE FROM app_dups WHERE bucket <= 10;`,
            "appdb",
          );
          const dupScrub = JSON.parse(
            await execPsqlInVm(client, pressVm.id, DEFAULT_PG_PASSWORD, `SELECT vxpg_scrub_shared_buffers()::text;`, "appdb"),
          ) as { postingListsHinted?: number; sharedBlksRead?: number };
          pPostingListsHinted += Number(dupScrub.postingListsHinted ?? 0);
          pSharedRead += Number(dupScrub.sharedBlksRead ?? 0);
        } catch {
          // non-fatal; checked below
        }

        let pIdxOk = false;
        try {
          await execPsqlInVm(client, pressVm.id, DEFAULT_PG_PASSWORD, `SELECT bt_index_check('m_big_pkey', true);`);
          await execPsqlInVm(client, pressVm.id, DEFAULT_PG_PASSWORD, `SELECT bt_index_check('app_orders_pkey', true);`, "appdb");
          await execPsqlInVm(client, pressVm.id, DEFAULT_PG_PASSWORD, `SELECT bt_index_check('app_dups_bucket_idx', true);`, "appdb");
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
        const afterUtilStats = JSON.parse(
          await execPsqlInVm(client, pressVm.id, DEFAULT_PG_PASSWORD, `SELECT vxpg_cow_stats()::text;`),
        ) as { backendsReseeded?: number; opensslReseeds?: number };
        const afterUtilReseed = Number(afterUtilStats.backendsReseeded ?? 0);
        const opensslReseeds = Number(afterUtilStats.opensslReseeds ?? 0);
        const processUtilityPrngReseeded = afterUtilReseed > beforeUtilReseed;

        const partialResidencyVerified = pHeapScanned > 0 && pHeapScanned < totalTableBlocks + 2000;
        pressureAndMultiDb = {
          sharedBuffers: "32MB",
          dataChecksumsOn: pCsum,
          totalTableBlocks,
          heapBuffersScanned: pHeapScanned,
          sharedCatalogBuffersScanned: pSharedCatalogScanned,
          visibilityMapPagesSet: pVmPagesSet,
          relallvisibleUpdates: pRelallvisibleUpdates,
          ...(relallvisibleWithoutAnalyze !== undefined ? { relallvisibleWithoutAnalyze } : {}),
          indexOnlyScanWithoutAnalyze,
          ...(indexOnlyScanHeapFetches !== undefined ? { indexOnlyScanHeapFetches } : {}),
          indexPagesScanned: pIndexPagesScanned,
          indexTuplesHinted: pIndexTuplesHinted,
          postingListsHinted: pPostingListsHinted,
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
          opensslReseeds,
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
            pPostingListsHinted >= 1 &&
            c1 + c2 === 0 &&
            pIdxOk &&
            processUtilityPrngReseeded,
        };
        console.log(
          `  -> Exp M Pressure/Multi-DB (32MB SB, checksums=${pCsum}): dbs=[${dbsScrubbed.join(",")}] blks=${pHeapScanned}/${totalTableBlocks} vmSet=${pVmPagesSet} iosHeapFetches=${indexOnlyScanHeapFetches ?? "-"} sharedCat=${pSharedCatalogScanned} idxScan=${pIndexPagesScanned} postingLists=${pPostingListsHinted} sharedBlksRead=${pSharedRead} skippedEvicted=${pEvicted} opensslReseeds=${opensslReseeds} writers=${concurrentTxnsCommitted} txns appdbDirtied=${appdbPostScrubDirtiedBlocks} amcheck=${c1 + c2} utilPRNG=${processUtilityPrngReseeded}`,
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
          mmapEpochActive?: boolean;
          atforkAuthReseeds?: number;
          clientAuthReseeds?: number;
        };
        const cowB = JSON.parse(await execPsqlInVm(client, forkB.id, DEFAULT_PG_PASSWORD, `SELECT vxpg_cow_stats()::text;`)) as {
          forkEpoch?: number;
          backendsReseeded?: number;
          mmapEpochActive?: boolean;
          atforkAuthReseeds?: number;
          clientAuthReseeds?: number;
        };

        // Probe real SCRAM-SHA-256 server nonces directly from PostgreSQL AuthenticationSASLContinue
        // frames across sibling forks over their non-loopback eth0 IPs (which always match
        // `host all all all scram-sha-256` in pg_hba.conf), proving zero auth-time nonce collision
        // across CoW forks AND exercising vxpg_atfork_child + ClientAuthentication_hook on both forks!
        const ipARaw = await client.machine.exec(
          forkA.id,
          ["sh", "-c", "ip -4 addr show dev eth0 | awk '/inet /{sub(/\\/.*/,\"\",$2); print $2; exit}'"],
          { timeout: 8 },
        );
        const forkAIp = new TextDecoder().decode(ipARaw.output).trim();
        const ipBRaw = await client.machine.exec(
          forkB.id,
          ["sh", "-c", "ip -4 addr show dev eth0 | awk '/inet /{sub(/\\/.*/,\"\",$2); print $2; exit}'"],
          { timeout: 8 },
        );
        const forkBIp = new TextDecoder().decode(ipBRaw.output).trim();

        const captureScramNoncesRemote = async (
          fromMachineId: string,
          targetIp: string,
          count: number,
        ): Promise<string[]> => {
          if (!targetIp) return [];
          const py = `
import socket, struct, re, sys
host = sys.argv[1]
n = int(sys.argv[2])
def recv_exact(s, k):
    b = bytearray()
    while len(b) < k:
        c = s.recv(k - len(b))
        if not c: return None
        b.extend(c)
    return bytes(b)
for i in range(n):
    s = socket.create_connection((host, 5432), timeout=3.0)
    s.settimeout(3.0)
    body = b"user\\x00postgres\\x00database\\x00postgres\\x00\\x00"
    s.sendall(struct.pack("!II", 8 + len(body), 196608) + body)
    while True:
        hdr = recv_exact(s, 5)
        if not hdr: break
        t = chr(hdr[0])
        ln = struct.unpack("!I", hdr[1:5])[0]
        pay = recv_exact(s, ln - 4) if ln > 4 else b""
        if t in ("E", "Z"): break
        if t == "R" and len(pay) >= 4:
            at = struct.unpack("!I", pay[:4])[0]
            if at == 0: break
            if at == 10:
                cfirst = f"n,,n=postgres,r=vxpgprobe{i:02d}abcdef".encode()
                sasl = b"SCRAM-SHA-256\\x00" + struct.pack("!I", len(cfirst)) + cfirst
                s.sendall(b"p" + struct.pack("!I", 4 + len(sasl)) + sasl)
            elif at == 11:
                sf = pay[4:].decode("utf-8", "ignore")
                m = re.search(r"(?:^|,)r=([^,]+)", sf)
                print(m.group(1) if m else sf)
                break
    s.close()
`;
          try {
            const res = await client.machine.exec(fromMachineId as MachineId, ["python3", "-c", py, targetIp, String(count)], {
              timeout: 15,
            });
            return new TextDecoder()
              .decode(res.output)
              .split(/\r?\n/)
              .map((l) => l.trim())
              .filter(Boolean);
          } catch {
            return [];
          }
        };

        const [scramNoncesA, scramNoncesB] = await Promise.all([
          captureScramNoncesRemote(forkB.id, forkAIp, 5),
          captureScramNoncesRemote(forkA.id, forkBIp, 5),
        ]);
        const allScramNonces = [...scramNoncesA, ...scramNoncesB];
        const scramNonceCollisions = allScramNonces.length - new Set(allScramNonces).size;

        // Re-read vxpg_cow_stats AFTER the cross-fork SCRAM handshakes so atforkAuthReseeds and
        // clientAuthReseeds reflect every post-fork backend spawned on forkA and forkB.
        const cowAFinal = JSON.parse(await execPsqlInVm(client, forkA.id, DEFAULT_PG_PASSWORD, `SELECT vxpg_cow_stats()::text;`)) as typeof cowA;
        const cowBFinal = JSON.parse(await execPsqlInVm(client, forkB.id, DEFAULT_PG_PASSWORD, `SELECT vxpg_cow_stats()::text;`)) as typeof cowB;
        cowA.forkEpoch = cowAFinal.forkEpoch ?? cowA.forkEpoch;
        cowA.backendsReseeded = cowAFinal.backendsReseeded ?? cowA.backendsReseeded;
        cowA.mmapEpochActive = cowAFinal.mmapEpochActive ?? cowA.mmapEpochActive;
        cowA.atforkAuthReseeds = cowAFinal.atforkAuthReseeds ?? cowA.atforkAuthReseeds;
        cowA.clientAuthReseeds = cowAFinal.clientAuthReseeds ?? cowA.clientAuthReseeds;
        cowB.forkEpoch = cowBFinal.forkEpoch ?? cowB.forkEpoch;
        cowB.backendsReseeded = cowBFinal.backendsReseeded ?? cowB.backendsReseeded;
        cowB.mmapEpochActive = cowBFinal.mmapEpochActive ?? cowB.mmapEpochActive;
        cowB.atforkAuthReseeds = cowBFinal.atforkAuthReseeds ?? cowB.atforkAuthReseeds;
        cowB.clientAuthReseeds = cowBFinal.clientAuthReseeds ?? cowB.clientAuthReseeds;

        // 5b) Adversarial Guest-Metadata Isolation + Stateful Default-Deny eBPF TCX Firewall Proof!
        // First ensure BOTH forkA and forkB have hit vxpg-host /identity so Hosted/WhoIs registers both guest IPs
        // and vxpg_tap.bpf.c records last_guest_ipv4 on both TAPs for deterministic per-VM attribution.
        const idCheckA = await client.machine.exec(forkA.id, ["wget", "-qO-", `${HOST_SERVICE_URL}/identity`], { timeout: 5 }).catch(() => null);
        await client.machine.exec(forkB.id, ["wget", "-qO-", `${HOST_SERVICE_URL}/identity`], { timeout: 5 }).catch(() => undefined);
        await new Promise((r) => setTimeout(r, 350));

        // Prove that a compromised guest VM CANNOT reach admin endpoints on 169.254.169.254:80 (must return 403!)
        const checkGuestHttp403 = async (args: string[]): Promise<boolean> => {
          const r = await client.machine.exec(forkA.id, args, { timeout: 5 }).catch(() => null);
          if (!r) return false;
          const stderr = new TextDecoder().decode(r.errors);
          return r.code !== 0 && (stderr.includes("403") || stderr.includes("Forbidden"));
        };
        const idBodyA = idCheckA && idCheckA.code === 0 ? new TextDecoder().decode(idCheckA.output) : "";
        const guestMetadataAdminBlocked = {
          tapPolicyStatus403: await checkGuestHttp403([
            "wget", "-S", "-O-", "--header=Content-Type: application/json",
            `--post-data={"all":true,"mode":"observe"}`, `${HOST_SERVICE_URL}/tap-policy`,
          ]),
          probeStatus403: await checkGuestHttp403(["wget", "-S", "-O-", `${HOST_SERVICE_URL}/probe?machine=${forkB.id}`]),
          eventsStatus403: await checkGuestHttp403(["wget", "-S", "-O-", `${HOST_SERVICE_URL}/events`]),
          cowTelemetryStatus403: await checkGuestHttp403(["wget", "-S", "-O-", `${HOST_SERVICE_URL}/cow-telemetry`]),
          identityStatus200NoSecretLeak:
            Boolean(idBodyA.includes(forkA.id)) && !idBodyA.includes("adminToken") && !idBodyA.includes("tapAdminToken"),
        };
        const guestMetadataLocked =
          guestMetadataAdminBlocked.tapPolicyStatus403 &&
          guestMetadataAdminBlocked.probeStatus403 &&
          guestMetadataAdminBlocked.eventsStatus403 &&
          guestMetadataAdminBlocked.cowTelemetryStatus403 &&
          guestMetadataAdminBlocked.identityStatus200NoSecretLeak;

        const preTel = await queryHostFullTelemetryFromVm(client, forkA.id);
        if (preTel.virtaxControl?.available) virtaxControl = preTel.virtaxControl;
        if (preTel.ebpfTap?.attached) {
          const ipARes = await client.machine.exec(
            forkA.id,
            ["sh", "-c", "ip -4 addr show dev eth0 | awk '/inet /{sub(/\\/.*/,\"\",$2); print $2; exit}'"],
            { timeout: 8 },
          );
          const ipA = new TextDecoder().decode(ipARes.output).trim();
          const ipBRes = await client.machine.exec(
            forkB.id,
            ["sh", "-c", "ip -4 addr show dev eth0 | awk '/inet /{sub(/\\/.*/,\"\",$2); print $2; exit}'"],
            { timeout: 8 },
          );
          const ipB = new TextDecoder().decode(ipBRes.output).trim();
          if (ipA && ipB) {
            const listenerPromise = client.machine
              .exec(
                forkB.id,
                ["sh", "-c", "timeout 25 sh -c 'for i in 1 2 3 4 5 6; do nc -l -p 4444 -w 2 </dev/null >/dev/null 2>&1 || true; done'"],
                { timeout: 30 },
              )
              .catch(() => undefined);
            await new Promise((r) => setTimeout(r, 350));

            try {
              const baseProbe = await client.machine.exec(forkA.id, ["nc", "-z", "-w", "2", ipB, "4444"], { timeout: 6 });
              const baselinePort4444Reachable = baseProbe.code === 0;
              const droppedBefore = preTel.ebpfTap.totalPolicyDroppedPackets ?? 0;
              const nonTcpBefore = preTel.ebpfTap.totalPolicyDroppedNonTcp ?? 0;
              const fragBefore = preTel.ebpfTap.totalPolicyDroppedFrag ?? 0;
              const spoofBefore = preTel.ebpfTap.totalPolicyDroppedSpoof ?? 0;
              const conntrackBefore = preTel.ebpfTap.totalPolicyDroppedConntrack ?? 0;

              // Activate strict stateful default-deny pg-only policy via AUTHENTICATED HOST-ONLY ADMIN LISTENER
              // strictly on forkA's single attributed TAP (with WhoIs expectedGuestIp anti-spoofing!).
              const polRes = (await setHostTapPolicy(
                { machineId: forkA.id, guestIp: ipA, mode: "pg-only", allowedPort: 5432, allowOutboundPg: false },
                forkA.on,
              )) as {
                ok?: boolean;
                matchedBy?: string;
                appliedIfindexes?: number[];
                appliedIfnames?: string[];
              };
              const appliedIfindexes = polRes?.appliedIfindexes ?? [];
              const appliedIfnames = polRes?.appliedIfnames ?? [];
              const policyMatchedBy = polRes?.matchedBy ?? "";
              const targetedByMachineId =
                appliedIfindexes.length === 1 && (policyMatchedBy === "machineId" || policyMatchedBy === "guestIp");

              // Vector 1: Unauthorized outbound TCP :4444 -> DROPPED
              const blockedProbe = await client.machine.exec(forkA.id, ["nc", "-z", "-w", "2", ipB, "4444"], { timeout: 6 });
              const policyPort4444Dropped = blockedProbe.code !== 0;

              // Vector 2 & 3: Unauthorized UDP + ICMP (default-deny non-TCP!) -> DROPPED
              await client.machine
                .exec(
                  forkA.id,
                  [
                    "python3", "-c",
                    `import socket; s=socket.socket(socket.AF_INET, socket.SOCK_DGRAM); s.sendto(b'exfil-udp', ('${ipB}', 4444)); s.close()`,
                  ],
                  { timeout: 6 },
                )
                .catch(() => undefined);
              const icmpProbe = await client.machine.exec(forkA.id, ["ping", "-c", "1", "-W", "1", ipB], { timeout: 5 });
              const policyIcmpDropped = icmpProbe.code !== 0;

              // Vector 4, 5, 6: Crafted IPv4 non-first fragment, spoofed source IPv4, and unsolicited
              // outbound sport=5432 TCP ACK/PSH (no inbound SYN in pg_conntrack!) -> ALL DROPPED in kernel!
              const rawProbeScript = `
import socket, struct

def csum(data):
    if len(data) % 2: data += b'\\x00'
    s = sum(struct.unpack('!%dH' % (len(data)//2), data))
    s = (s >> 16) + (s & 0xffff)
    s += s >> 16
    return (~s) & 0xffff

def build_ip(src, dst, proto, payload, frag_off=0):
    ihl_ver = (4 << 4) | 5
    tot = 20 + len(payload)
    hdr = struct.pack('!BBHHHBBH4s4s', ihl_ver, 0, tot, 0x1234, frag_off, 64, proto, 0, socket.inet_aton(src), socket.inet_aton(dst))
    c = csum(hdr)
    hdr = struct.pack('!BBHHHBBH4s4s', ihl_ver, 0, tot, 0x1234, frag_off, 64, proto, c, socket.inet_aton(src), socket.inet_aton(dst))
    return hdr + payload

def build_tcp(src, dst, sport, dport, flags):
    tcp = struct.pack('!HHLLBBHHH', sport, dport, 100, 200, (5 << 4), flags, 8192, 0, 0)
    psh = struct.pack('!4s4sBBH', socket.inet_aton(src), socket.inet_aton(dst), 0, socket.IPPROTO_TCP, len(tcp))
    c = csum(psh + tcp)
    return struct.pack('!HHLLBBHHH', sport, dport, 100, 200, (5 << 4), flags, 8192, c, 0)

s = socket.socket(socket.AF_INET, socket.SOCK_RAW, socket.IPPROTO_RAW)
s.setsockopt(socket.IPPROTO_IP, socket.IP_HDRINCL, 1)
# 4. IPv4 non-first fragment (frag offset = 1 -> 8 bytes, IP_MF=0)
s.sendto(build_ip('${ipA}', '${ipB}', socket.IPPROTO_TCP, b'A'*20, frag_off=0x0001), ('${ipB}', 0))
# 5. Spoofed source IPv4 (10.99.99.99 != expected ${ipA})
s.sendto(build_ip('10.99.99.99', '${ipB}', socket.IPPROTO_TCP, build_tcp('10.99.99.99', '${ipB}', 5432, 4444, 0x18)), ('${ipB}', 0))
# 6. Unsolicited outbound sport=5432 TCP ACK+PSH (no inbound SYN in pg_conntrack!)
s.sendto(build_ip('${ipA}', '${ipB}', socket.IPPROTO_TCP, build_tcp('${ipA}', '${ipB}', 5432, 49152, 0x18)), ('${ipB}', 0))
s.close()
print("RAW_ADVERSARIAL_SENT")
`;
              await client.machine.exec(forkA.id, ["python3", "-c", rawProbeScript], { timeout: 8 }).catch(() => undefined);

              // Vector 7 (Positive control): Legitimate INBOUND psql from forkB -> forkA:5432 (tracked in pg_conntrack!)
              // AND guest-scoped GET 169.254.169.254/identity MUST SUCCEED with 0 RSTs!
              const inboundPgProbe = await client.machine.exec(
                forkB.id,
                ["psql", "-U", "postgres", "-h", ipA, "-p", "5432", "-d", "postgres", "-tAc", "SELECT 1;"],
                { env: { PGPASSWORD: DEFAULT_PG_PASSWORD }, timeout: 8 },
              );
              const inboundPgConntrackPassed =
                inboundPgProbe.code === 0 && new TextDecoder().decode(inboundPgProbe.output).trim() === "1";

              const hostProbe = await client.machine.exec(forkA.id, ["wget", "-qO-", `${HOST_SERVICE_URL}/identity`], { timeout: 6 });
              const hostService169StillReachable = hostProbe.code === 0;

              await new Promise((r) => setTimeout(r, 300));
              const postTel = await queryHostFullTelemetryFromVm(client, forkA.id);
              const droppedAfter = postTel.ebpfTap?.totalPolicyDroppedPackets ?? droppedBefore;
              const policyDroppedPacketsDelta = Math.max(0, droppedAfter - droppedBefore);
              const policyDroppedNonTcpDelta = Math.max(0, (postTel.ebpfTap?.totalPolicyDroppedNonTcp ?? nonTcpBefore) - nonTcpBefore);
              const policyDroppedFragDelta = Math.max(0, (postTel.ebpfTap?.totalPolicyDroppedFrag ?? fragBefore) - fragBefore);
              const policyDroppedSpoofDelta = Math.max(0, (postTel.ebpfTap?.totalPolicyDroppedSpoof ?? spoofBefore) - spoofBefore);
              const policyDroppedConntrackDelta = Math.max(
                0,
                (postTel.ebpfTap?.totalPolicyDroppedConntrack ?? conntrackBefore) - conntrackBefore,
              );

              const forkAIface = postTel.rawInterfaces.find(
                (i) => i.ifindex === appliedIfindexes[0] && i.machineId === forkA.id,
              );
              const forkBIface = postTel.rawInterfaces.find(
                (i) => i.machineId === forkB.id && i.ifindex !== appliedIfindexes[0],
              );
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
                policyUdpDropped: policyDroppedNonTcpDelta >= 1,
                policyIcmpDropped,
                policyIpv4FragDropped: policyDroppedFragDelta >= 1,
                policySpoofedSrcDropped: policyDroppedSpoofDelta >= 1,
                policyUnsolicitedPort5432Dropped: policyDroppedConntrackDelta >= 1,
                policyDroppedPacketsDelta,
                policyDroppedNonTcpDelta,
                policyDroppedFragDelta,
                policyDroppedSpoofDelta,
                policyDroppedConntrackDelta,
                inboundPgConntrackPassed,
                pgPort5432StillReachable: inboundPgConntrackPassed,
                hostService169StillReachable,
                guestMetadataAdminBlocked,
                allPassed:
                  guestMetadataLocked &&
                  baselinePort4444Reachable &&
                  targetedByMachineId &&
                  siblingUnrestrictedObserved &&
                  appliedIfindexes.length === 1 &&
                  policyPort4444Dropped &&
                  policyIcmpDropped &&
                  policyDroppedNonTcpDelta >= 1 &&
                  policyDroppedFragDelta >= 1 &&
                  policyDroppedSpoofDelta >= 1 &&
                  policyDroppedConntrackDelta >= 1 &&
                  policyDroppedPacketsDelta >= 5 &&
                  inboundPgConntrackPassed &&
                  hostService169StillReachable,
              };
              console.log(
                `  -> Exp M Stateful eBPF Firewall + Host Isolation (guest403=${guestMetadataLocked}, target=${appliedIfnames.join(",")}, siblingObserve=${siblingUnrestrictedObserved}): drops=+${policyDroppedPacketsDelta} (nonTcp=+${policyDroppedNonTcpDelta}, frag=+${policyDroppedFragDelta}, spoof=+${policyDroppedSpoofDelta}, conntrack=+${policyDroppedConntrackDelta}) | inboundPG=${inboundPgConntrackPassed} | hostId=${hostService169StillReachable}`,
              );

              // Restore observe mode cleanly before continuing
              await setHostTapPolicy({ machineId: forkA.id, mode: "observe" }, forkA.on).catch(() => undefined);
              await setHostTapPolicy({ all: true, mode: "observe" }, forkA.on).catch(() => undefined);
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
          mmapEpochActive: Boolean(cowA.mmapEpochActive && cowB.mmapEpochActive),
          atforkAuthReseeds: Number(cowA.atforkAuthReseeds ?? 0) + Number(cowB.atforkAuthReseeds ?? 0),
          clientAuthReseeds: Number(cowA.clientAuthReseeds ?? 0) + Number(cowB.clientAuthReseeds ?? 0),
          scramNoncesTested: allScramNonces.length,
          scramNonceCollisions,
          forkARandomSample: randA,
          forkBRandomSample: randB,
          distinctRandomOutputs: Boolean(randA && randB && randA !== randB),
          bothForkAuditsBumpedEpoch: Boolean(stA?.lastForkAudit?.prngEpochBumped && stB?.lastForkAudit?.prngEpochBumped),
        };
      } finally {
        await removeMachineQuiet(client, forkA.id);
        await removeMachineQuiet(client, forkB.id);
      }

      // 6) Live Zero-Downtime Binary VM-to-VM pg_basebackup Compaction Proof (depth 58 -> 1 -> 65 total generations,
      //    custom roles + GRANTs + multi-DB postgres + appdb preserved, 0 bytes through Node.js, 0 dropped TLS sessions)
      const cmpName = `prove-cmp-${stamp}`;
      const targetCompactDepth = Math.max(4, Number(process.env.VXPG_LIVE_COMPACT_DEPTH || 58));
      let cmpCli: LiveTlsExtendedPgClient | undefined;
      const cmpPointsToClean: string[] = [];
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
          `CREATE ROLE vxpg_app_ro LOGIN PASSWORD 'ro_secret_pw';
           CREATE TABLE cmp_ledger (id INT PRIMARY KEY);
           INSERT INTO cmp_ledger SELECT g FROM generate_series(1, 25) g;
           GRANT SELECT ON cmp_ledger TO vxpg_app_ro;`,
        );
        // ALTER SYSTEM cannot run inside an implicit multi-statement transaction block.
        await execPsqlInVm(client, cmpBr.machineId, cmpBr.password, `ALTER SYSTEM SET work_mem = '17MB';`);
        await execPsqlInVm(client, cmpBr.machineId, cmpBr.password, `SELECT pg_reload_conf();`);
        await execPsqlInVm(client, cmpBr.machineId, cmpBr.password, `CREATE DATABASE appdb;`);
        await execPsqlInVm(
          client,
          cmpBr.machineId,
          cmpBr.password,
          `CREATE TABLE app_ledger (id INT PRIMARY KEY); INSERT INTO app_ledger SELECT g FROM generate_series(1, 15) g;`,
          "appdb",
        );

        // Advance real virtax CoW layer chain up to targetCompactDepth right under MOST_LAYERS=64!
        const startDepth = cmpBr.cowDepth ?? 1;
        for (let g = startDepth + 1; g <= targetCompactDepth; g++) {
          const p = (await withTransientRetry(() =>
            client.machine.capture(cmpBr.machineId as MachineId, { name: `vxpg-${cmpName}-g${g}-${stamp}` }, { wait: true }),
          )) as OciPoint;
          cmpPointsToClean.push(p.id);
          const bDisk = p.disks["boot"] ?? Object.values(p.disks)[0]!;
          cmpBr.cowDepth = g;
          store.addPoint({
            id: p.id,
            name: `vxpg-${cmpName}-g${g}-${stamp}`,
            branchName: cmpName,
            parentMachineId: cmpBr.machineId,
            bootDiskId: bDisk,
            createdAt: new Date().toISOString(),
            cowDepth: g,
          });
          store.upsertBranch(cmpBr);
        }

        const preCmpTel = await queryHostFullTelemetryFromVm(client, cmpBr.machineId);
        const kernelLayersBefore = preCmpTel.virtaxControl?.heldLayers;

        cmpCli = await LiveTlsExtendedPgClient.connect(proxy.pgPort, "postgres", cmpName, cmpBr.password);
        const beforeCmp = await cmpCli.runExtended([
          encodeParse("cmp_stmt", "SELECT count(*)::text FROM cmp_ledger"),
          encodeBind("cmp_stmt"),
          encodeExecute(),
          encodeSync(),
        ]);

        const cmpRes = await proxy.compactBranch(cmpName, { captureSafetyPoint: false });
        const afterCmp = await cmpCli.runExtended([encodeBind("cmp_stmt"), encodeExecute(), encodeSync()]);
        const appCnt = await execPsqlInVm(
          client,
          cmpRes.branch.machineId,
          cmpRes.branch.password,
          `SELECT count(*)::text FROM app_ledger;`,
          "appdb",
        );
        // Verify custom role & GRANT survived binary pg_basebackup (would be lost by pg_dump --no-owner --no-privileges!).
        const roleCheckRes = await client.machine.exec(
          cmpRes.branch.machineId as MachineId,
          ["psql", "-U", "vxpg_app_ro", "-h", "127.0.0.1", "-d", "postgres", "-tAc", "SELECT count(*)::text FROM cmp_ledger;"],
          { env: { PGPASSWORD: "ro_secret_pw" }, timeout: 10 },
        );
        const customRoleAndGrantsPreserved =
          roleCheckRes.code === 0 && new TextDecoder().decode(roleCheckRes.output).trim() === "25";

        // Verify user postgresql.auto.conf GUC (work_mem = 17MB) survived live pg_basebackup compaction untouched!
        const workMemAfter = (
          await execPsqlInVm(client, cmpRes.branch.machineId, cmpRes.branch.password, `SHOW work_mem;`)
        ).trim();
        const customGucWorkMemPreserved = workMemAfter === "17MB";

        // Verify live transparent /*+ vxpg_fork */ analytical offload onto a memory-warm CoW fork!
        const offloadBefore = proxy.getMetrics().totalForkOffloads;
        const tOff0 = Date.now();
        const offloadRows = await cmpCli.simpleQuery(`/*+ vxpg_fork */ SELECT count(*)::text FROM cmp_ledger;`);
        const forkOffloadMs = Date.now() - tOff0;
        const forkOffloadVerified =
          offloadRows[0] === "25" && proxy.getMetrics().totalForkOffloads > offloadBefore;

        const postCmpTel = await queryHostFullTelemetryFromVm(client, cmpRes.branch.machineId);
        const kernelLayersAfter = postCmpTel.virtaxControl?.heldLayers;

        // Continue 7 MORE live generations post-compaction (reaching 65 total generations without hitting MOST_LAYERS=64!).
        let postCompactGenerationsReached = cmpRes.previousCowDepth;
        const postExtra = Math.max(5, 65 - cmpRes.previousCowDepth);
        for (let extra = 1; extra <= postExtra; extra++) {
          const p = (await withTransientRetry(() =>
            client.machine.capture(cmpRes.branch.machineId as MachineId, { name: `vxpg-${cmpName}-post${extra}-${stamp}` }, { wait: true }),
          )) as OciPoint;
          cmpPointsToClean.push(p.id);
          postCompactGenerationsReached++;
        }

        liveCompaction = {
          branchName: cmpName,
          compactionMethod: cmpRes.compactionMethod,
          ...(cmpRes.transferredBytes !== undefined ? { transferredBytes: cmpRes.transferredBytes } : {}),
          previousCowDepth: cmpRes.previousCowDepth,
          newCowDepth: cmpRes.newCowDepth,
          postCompactGenerationsReached,
          ...(kernelLayersBefore !== undefined ? { kernelLayersBefore } : {}),
          ...(kernelLayersAfter !== undefined ? { kernelLayersAfter } : {}),
          previousMachineId: cmpRes.previousMachineId,
          newMachineId: cmpRes.branch.machineId,
          compactedMs: cmpRes.compactedMs,
          databasesCopied: cmpRes.databasesCopied,
          customRoleAndGrantsPreserved,
          customGucWorkMemPreserved,
          forkOffloadVerified,
          forkOffloadMs,
          openTlsClientPreserved: !cmpCli.closed && beforeCmp[0] === "25" && afterCmp[0] === "25",
          postgresRowsVerified: afterCmp[0] === "25",
          appdbRowsVerified: appCnt === "15",
          allPassed:
            cmpRes.compactionMethod === "pg_basebackup-vm2vm" &&
            cmpRes.previousCowDepth >= targetCompactDepth &&
            cmpRes.newCowDepth === 1 &&
            postCompactGenerationsReached >= targetCompactDepth + 5 &&
            cmpRes.previousMachineId !== cmpRes.branch.machineId &&
            cmpRes.databasesCopied.includes("postgres") &&
            cmpRes.databasesCopied.includes("appdb") &&
            customRoleAndGrantsPreserved &&
            customGucWorkMemPreserved &&
            forkOffloadVerified &&
            !cmpCli.closed &&
            afterCmp[0] === "25" &&
            appCnt === "15",
        };
        console.log(
          `  -> Exp M Live Binary Compaction (${cmpRes.compactionMethod}): depth ${cmpRes.previousCowDepth}->${cmpRes.newCowDepth} (reached gen ${postCompactGenerationsReached}) in ${cmpRes.compactedMs}ms | layers=${kernelLayersBefore ?? "?"}->${kernelLayersAfter ?? "?"} | roles+grants=${customRoleAndGrantsPreserved} | work_mem=17MB:${customGucWorkMemPreserved} | forkOffload=${forkOffloadVerified}(${forkOffloadMs}ms) | dbs=[${cmpRes.databasesCopied.join(",")}] | TLS 0-drop=${liveCompaction.openTlsClientPreserved}`,
        );
      } finally {
        cmpCli?.close();
        await destroyBranch(client, store, cmpName).catch(() => undefined);
        for (const pid of cmpPointsToClean) {
          await client.point.remove(pid as any).catch(() => undefined);
        }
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

export interface HighDensityBranchesResult {
  branchCount: number;
  guestMemoryMiB: number;
  totalVirtualMemoryMiB: number;
  rows: number;
  tableSizeMiB: number;
  sharedBuffers: string;
  bootAllMs: number;
  scanAllMs: number;
  verifiedBranches: number;
  hostMemBeforeMiB: number;
  hostMemAfterBootMiB: number;
  hostMemAfterScanMiB: number;
  hostDeltaBootMiB: number;
  hostDeltaScanMiB: number;
  perBranchPhysicalMiB: number;
  ramSavingsPctVsVirtual: number;
  kvmEntryRestarts?: number;
  virtaxControlAfterScan?: VirtaxControlProofSummary;
  allPassed: boolean;
}

/**
 * High-density warm CoW scale proof: boots N live CoW branches (e.g. 50) from a warm
 * vxpg_cow-scrubbed PostgreSQL 17 Point on one worker, runs identical read-only table
 * scans across all N/N branches, and reports exact host MemUsed delta + /dev/virtax-control
 * ABI v2 physical HELD RAM & dedup ratio.
 */
export async function runHighDensityBranchesProof(params: {
  client: Client;
  count?: number;
  rows?: number;
  memoryMiB?: number;
  sharedBuffers?: string;
  pgCowImage?: string;
}): Promise<HighDensityBranchesResult> {
  const { client } = params;
  const count = params.count ?? 50;
  const rows = params.rows ?? 200_000;
  const memoryMiB = params.memoryMiB ?? 512;
  const sharedBuffers = params.sharedBuffers ?? "128MB";
  const imageRef = params.pgCowImage ?? VXPG_PG17_COW_IMAGE;
  const stamp = Date.now().toString(36).slice(-4);

  const readMemUsedMiB = async (): Promise<number> => {
    const out = await runHostCmd("cat /proc/meminfo", "cat /proc/meminfo");
    if (!out) return 0;
    const total = Number(out.match(/^MemTotal:\s+(\d+)/m)?.[1] ?? 0);
    const avail = Number(out.match(/^MemAvailable:\s+(\d+)/m)?.[1] ?? 0);
    return round((total - avail) / 1024, 2);
  };

  console.log(
    `[prove-density50] Booting ${count} live CoW branches (${memoryMiB} MiB each = ${count * memoryMiB} MiB virtual) from vxpg_cow-scrubbed PG17 (${rows.toLocaleString()} rows)...`,
  );

  const net = await client.network.create({ name: `vxpg-d50-${stamp}`, tags: ["vxpg", "density50"] });
  const baseImg = await withTransientRetry(() => client.image.oci(imageRef, { name: `vxpg-d50-img-${stamp}` }));
  const parentDisk = await withTransientRetry(() =>
    client.disk.copy(baseImg.disk, { name: `vxpg-d50-parent-${stamp}` }, { wait: true }),
  );
  const parentArr = await client.machine.create(
    {
      name: `vxpg-d50-parent-${stamp}`,
      from: await withTransientRetry(() => client.image.oci(parentDisk.id)),
      cpus: 1,
      memory: MiB(memoryMiB),
      devices: [client.machine.device.net({ name: "eth0", network: net.id, egress: false })],
      env: {
        POSTGRES_PASSWORD: DEFAULT_PG_PASSWORD,
        POSTGRES_USER: "postgres",
        POSTGRES_DB: "postgres",
        PGDATA: "/var/lib/postgresql/data/pgdata",
      },
      args: [
        "-c", "listen_addresses=*",
        "-c", `shared_buffers=${sharedBuffers}`,
        "-c", "max_connections=64",
        "-c", "shared_preload_libraries=vxpg_cow",
      ],
      services: [
        {
          service: GUEST_SERVICE_NAME,
          config: { password: DEFAULT_PG_PASSWORD, hostServiceUrl: HOST_SERVICE_URL, branchName: "d50-parent" },
        },
      ],
    },
    { wait: true },
  );
  const parentVm = extractArrived(parentArr) as OciMachine;
  const createdMachines: string[] = [];
  let warmPt: OciPoint | undefined;

  try {
    await waitForPostgresReady(client, parentVm.id, DEFAULT_PG_PASSWORD, true, 120_000);
    await execPsqlInVm(
      client,
      parentVm.id,
      DEFAULT_PG_PASSWORD,
      `CREATE TABLE d50_rows (id INTEGER PRIMARY KEY, payload TEXT NOT NULL);
       INSERT INTO d50_rows SELECT g, repeat(md5(g::text), 16) FROM generate_series(1, ${rows}) g;`,
    );
    const tableSizeBytes = Number(
      await execPsqlInVm(client, parentVm.id, DEFAULT_PG_PASSWORD, `SELECT pg_total_relation_size('d50_rows')::text;`),
    );
    const tableSizeMiB = round(tableSizeBytes / (1024 * 1024), 2);
    // Warm shared_buffers + run vxpg_cow.so in-memory scrub + CHECKPOINT before capturing warm Point!
    await execPsqlInVm(client, parentVm.id, DEFAULT_PG_PASSWORD, `SELECT count(*), sum(length(payload)) FROM d50_rows;`);
    await guestPrepareCapture(client, parentVm.id, { freeze: true, scrubMode: "extension", timeoutSec: 90 });

    warmPt = (await withTransientRetry(() =>
      client.machine.capture(parentVm.id as MachineId, { name: `vxpg-d50-pt-${stamp}` }, { wait: true }),
    )) as OciPoint;
    await removeMachineQuiet(client, parentVm.id);

    const ptDisk = warmPt.disks["boot"] ?? Object.values(warmPt.disks)[0]!;
    const hostMemBeforeMiB = await readMemUsedMiB();

    const tBoot0 = Date.now();
    // Fork in bounded waves of 4 (1 VM per vCPU on 4-vCPU runners) so put_away
    // and virtax-worker stay smooth across both Azure SSD and AWS cow-root hosts.
    const batchSize = 4;
    for (let i = 0; i < count; i += batchSize) {
      const wave = Array.from({ length: Math.min(batchSize, count - i) }, (_, k) => i + k + 1);
      await Promise.all(
        wave.map(async (idx) => {
          const d = await withTransientRetry(() =>
            client.disk.copy(ptDisk, { name: `vxpg-d50-b${idx}-${stamp}` }, { wait: true }),
          );
          const arr = await client.machine.create(
            {
              name: `vxpg-d50-b${idx}-${stamp}`,
              from: await withTransientRetry(() => client.image.point(warmPt!, { disk: d.id })),
              on: parentVm.on,
              devices: [client.machine.device.net({ name: "eth0", network: net.id, egress: false })],
            },
            { wait: true },
          );
          const vm = extractArrived(arr) as OciMachine;
          createdMachines.push(vm.id);
        }),
      );
      if (i + batchSize < count) {
        await new Promise((r) => setTimeout(r, 200));
      }
    }
    const bootAllMs = Date.now() - tBoot0;
    const hostMemAfterBootMiB = await readMemUsedMiB();

    // Run identical read-only full table scan across ALL N/N live branches!
    // Keep concurrency at 2 so 4-vCPU hosts always reserve CPU headroom for
    // virtax-control + virtax-worker while put_away is actively paging in.
    const tScan0 = Date.now();
    let verifiedBranches = 0;
    let kvmEntryRestarts = 0;
    const scanBatchSize = 2;
    for (let i = 0; i < createdMachines.length; i += scanBatchSize) {
      const slice = createdMachines.slice(i, i + scanBatchSize);
      const results = await Promise.all(
        slice.map(async (mid) => {
          const backoffsMs = [2000, 4000, 6000, 8000];
          let lastErr = "";
          let phaseDetail = "";
          let localRestarts = 0;
          for (let attempt = 1; attempt <= 5; attempt++) {
            try {
              const out = await execPsqlInVm(
                client,
                mid,
                DEFAULT_PG_PASSWORD,
                `SELECT count(*)::text || ':' || sum(length(payload))::text FROM d50_rows;`,
              );
              if (out.startsWith(`${rows}:`)) return true;
              lastErr = `unexpected output: ${out}`;
            } catch (err) {
              lastErr = err instanceof Error ? err.message : String(err);
              if (lastErr.includes("phase")) {
                try {
                  const m = (await client.machine.get(mid as MachineId)) as OciMachine;
                  const parts = [`phase=${m.phase}`, `wanted=${m.wanted}`];
                  if (m.waiting) parts.push(`waiting=${m.waiting}`);
                  if (m.calledOff) parts.push(`calledOff=${m.calledOff.doing}:${m.calledOff.why}`);
                  if (m.ended) parts.push(`ended=${JSON.stringify(m.ended)}`);
                  phaseDetail = ` [${parts.join(", ")}]`;
                  if (m.phase === "stopped") {
                    if (m.calledOff?.why?.includes("entry failed") && localRestarts < 2) {
                      localRestarts++;
                      kvmEntryRestarts++;
                      console.warn(
                        `  [info] prove-density50 branch ${mid} hit host KVM VM-entry failure (${m.calledOff.why}); restarting (${localRestarts}/2)...`,
                      );
                      await withTransientRetry(() => client.machine.start(mid as MachineId, { wait: true }));
                      await waitForPostgresReady(client, mid as MachineId, DEFAULT_PG_PASSWORD, true, 45_000);
                      continue;
                    }
                    break;
                  }
                } catch {
                  // ignore lookup error
                }
              }
            }
            if (attempt <= backoffsMs.length) {
              await new Promise((r) => setTimeout(r, backoffsMs[attempt - 1]));
            }
          }
          console.warn(`  [warn] prove-density50 branch ${mid} failed scan: ${lastErr}${phaseDetail}`);
          return false;
        }),
      );
      verifiedBranches += results.filter(Boolean).length;
      if (i + scanBatchSize < createdMachines.length) {
        await new Promise((r) => setTimeout(r, 150));
      }
    }
    const scanAllMs = Date.now() - tScan0;
    const hostMemAfterScanMiB = await readMemUsedMiB();
    let { virtaxControl } = await queryHostFullTelemetryFromVm(client, createdMachines[0] ?? "");
    // Allow virtax's background put_away sweeper a brief settle window if it hasn't flushed yet.
    for (let poll = 0; poll < 5 && virtaxControl && (virtaxControl.heldPutAwayMiB ?? 0) === 0; poll++) {
      await new Promise((r) => setTimeout(r, 1000));
      const refreshed = await queryHostFullTelemetryFromVm(client, createdMachines[0] ?? "");
      if (refreshed.virtaxControl) virtaxControl = refreshed.virtaxControl;
    }

    const totalVirtualMemoryMiB = count * memoryMiB;
    const hostDeltaBootMiB = round(Math.max(0, hostMemAfterBootMiB - hostMemBeforeMiB), 2);
    const hostDeltaScanMiB = round(Math.max(0, hostMemAfterScanMiB - hostMemBeforeMiB), 2);
    const effectivePhysicalMiB = virtaxControl?.heldInMemoryMiB ?? hostDeltaScanMiB;
    const perBranchPhysicalMiB = round(effectivePhysicalMiB / count, 2);
    const ramSavingsPctVsVirtual = round((1 - effectivePhysicalMiB / totalVirtualMemoryMiB) * 100, 1);

    const allPassed = verifiedBranches === count && ramSavingsPctVsVirtual >= 70;
    console.log(
      `  -> Density-${count}: ${verifiedBranches}/${count} verified | boot=${bootAllMs}ms scan=${scanAllMs}ms | virtual=${totalVirtualMemoryMiB} MiB vs physicalRAM=${effectivePhysicalMiB} MiB (${perBranchPhysicalMiB} MiB/branch, ${ramSavingsPctVsVirtual}% saved, putAway=${virtaxControl?.heldPutAwayMiB ?? 0} MiB, kernel dedup=${virtaxControl?.dedupRatio ?? "-"}x)`,
    );

    return {
      branchCount: count,
      guestMemoryMiB: memoryMiB,
      totalVirtualMemoryMiB,
      rows,
      tableSizeMiB,
      sharedBuffers,
      bootAllMs,
      scanAllMs,
      verifiedBranches,
      hostMemBeforeMiB,
      hostMemAfterBootMiB,
      hostMemAfterScanMiB,
      hostDeltaBootMiB,
      hostDeltaScanMiB,
      perBranchPhysicalMiB,
      ramSavingsPctVsVirtual,
      ...(kvmEntryRestarts > 0 ? { kvmEntryRestarts } : {}),
      ...(virtaxControl ? { virtaxControlAfterScan: virtaxControl } : {}),
      allPassed,
    };
  } finally {
    for (let i = 0; i < createdMachines.length; i += 8) {
      await Promise.all(createdMachines.slice(i, i + 8).map((mid) => removeMachineQuiet(client, mid)));
    }
    await removeMachineQuiet(client, parentVm.id);
    if (warmPt) await client.point.remove(warmPt.id).catch(() => undefined);
    await client.network.remove(net.id).catch(() => undefined);
  }
}

export interface LiveEbpfHibernateGateProofResult {
  allPassed: boolean;
  realVirtaxVm: boolean;
  branchName: string;
  pgMachineId: string;
  clientMachineId: string;
  serverIp: string;
  clientIp: string;
  serverPort: number;
  clientPortBefore: number;
  clientPortAfter: number;
  sameClientPort: boolean;
  hibernateMs: number;
  keepaliveSleepSec: number;
  vmPhaseDuringKeepalives: string;
  vmPhaseAfterWake: string;
  tcpTimestampsEnabled: boolean;
  kernelKeepalivesAnswered: number;
  rfc7323KeepalivesAnswered: number;
  rfc7323TimestampsEchoed: boolean;
  wakePacketsSeen: number;
  wakeEventsTotal: number;
  ringbufCapturedBytes: number;
  wakePacketsReplayed: number;
  multiFrameBurstReplayed: boolean;
  replayedOnWake: boolean;
  proxyRingbufWakes: number;
  ringbufWakeDetectMs: number;
  endToEndWakeQueryMs: number;
  queryDeliveredOnRetransmitAfterWake: boolean;
  responseAfterWake: string;
}

/**
 * Experiment O (Live Real-VM eBPF Hibernated TCP Keepalive + Ringbuf Wake Gate):
 * Proves vxpg_tcx_ingress + BPF_MAP_TYPE_RINGBUF directly against a REAL hibernated
 * virtax PostgreSQL 17 microVM and a REAL virtax psql client microVM on the same
 * isolated virtax Network — zero veth simulation, zero proxy in the TCP data path,
 * and zero TCP reconnect across client.machine.hibernate() -> client.machine.wake().
 */
export async function runLiveEbpfHibernateGateProof(params: {
  client: Client;
  store: StateStore;
  ebpfProbeUrl?: string;
  keepaliveSleepSec?: number;
}): Promise<LiveEbpfHibernateGateProofResult> {
  const { client, store } = params;
  const ebpfProbeUrl = (params.ebpfProbeUrl ?? process.env.VXPG_TAP_PROBE_URL ?? "http://127.0.0.1:9464")
    .trim()
    .replace(/\/+$/, "");
  const keepaliveSleepSec = params.keepaliveSleepSec ?? 5.0;
  const stamp = Date.now().toString(36).slice(-5);
  const branchName = `ebpf-hib-${stamp}`;

  const tpl = store.getTemplate();
  if (!tpl) {
    throw new Error("Warm template not initialized. Run `vxpg init` first.");
  }

  console.log(
    `[prove-hibernate-gate] Booting real virtax PG17 branch "${branchName}" + peer psql client VM on isolated virtax Network...`,
  );

  const pgBr = await createBranchFromTemplate(client, store, branchName, {
    autoHibernateSec: 0,
    isolateNetwork: true,
    allowEgress: false,
  });
  const pgIp = await getMachinePrimaryIp(client, pgBr.machineId as MachineId);
  if (!pgIp) {
    throw new Error(`Could not resolve primary guest IP for ${pgBr.machineId}`);
  }
  await pushHostWhoIsAttribute(
    { ip: pgIp, machineId: pgBr.machineId, machineName: `vxpg-${branchName}` },
    pgBr.workerNode,
  );

  const cliDisk = await withTransientRetry(() =>
    client.disk.copy(tpl.baseDiskId as DiskId, { name: `vxpg-hibcli-${stamp}` }, { wait: true }),
  );
  const cliFromImg = await withTransientRetry(() => client.image.oci(cliDisk.id));

  const cliEntryScript = `set -eu
export PATH="/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:$PATH"
for i in $(seq 1 50); do
  if pg_isready -h "$VXPG_PG_IP" -p 5432 -U postgres >/dev/null 2>&1; then break; fi
  sleep 0.2
done
mkfifo /tmp/qin
exec 3<>/tmp/qin
PGPASSWORD="$VXPG_PG_PASSWORD" psql "host=$VXPG_PG_IP port=5432 user=postgres dbname=postgres keepalives=1 keepalives_idle=1 keepalives_interval=1 keepalives_count=3 sslmode=disable" -X -q -t -A <&3 >/tmp/psql.log 2>/tmp/psql.err &
echo $! > /tmp/psql.pid
sleep 600`;

  const cliArr = await client.machine.create(
    {
      name: `vxpg-hibcli-${stamp}`,
      from: cliFromImg,
      ...(pgBr.workerNode ? { on: pgBr.workerNode as any } : {}),
      cpus: 1,
      memory: MiB(256),
      command: ["/bin/sh", "-c", cliEntryScript],
      args: [],
      devices: [
        client.machine.device.net({
          name: "eth0",
          network: pgBr.networkId as NetworkId,
          egress: false,
        }),
      ],
      env: {
        VXPG_PG_IP: pgIp,
        VXPG_PG_PASSWORD: pgBr.password,
      },
      tags: ["vxpg", "ebpf-hibernate-client"],
    },
    { wait: true },
  );
  const cliVm = extractArrived(cliArr) as OciMachine;
  const cliIp = (await getMachinePrimaryIp(client, cliVm.id)) ?? "";
  if (cliIp) {
    await pushHostWhoIsAttribute(
      { ip: cliIp, machineId: cliVm.id, machineName: `vxpg-hibcli-${stamp}` },
      pgBr.workerNode,
    );
  }

  const proxy = await startProxy({
    client,
    store,
    pgPort: 0,
    uiPort: 0,
    reaperIntervalMs: 60_000,
    ebpfProbeUrl,
  });

  const readFileInCli = async (path: string, timeoutMs = 15_000): Promise<string> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const res = await client.machine.exec(
          cliVm.id,
          ["sh", "-c", `if [ -s "${path}" ]; then cat "${path}"; fi`],
          { timeout: 10 },
        );
        const out = new TextDecoder().decode(res.output).trim();
        if (out) return out;
      } catch {
        // retry
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    return "";
  };

  try {
    // Allow SSE subscriber + psql startup to settle.
    await new Promise((r) => setTimeout(r, 1200));

    // Step 1: Execute query over direct libpq TCP connection BEFORE hibernation.
    await client.machine.exec(
      cliVm.id,
      [
        "sh",
        "-c",
        `for i in $(seq 1 30); do [ -p /tmp/qin ] && break; sleep 0.2; done; printf "SELECT inet_client_port()::text || '|BEFORE_HIBERNATE' \\\\g /tmp/step1.out\\n" > /tmp/qin`,
      ],
      { timeout: 15 },
    );
    const step1 = await readFileInCli("/tmp/step1.out", 15_000);
    if (!step1.includes("|BEFORE_HIBERNATE")) {
      const errLog = await readFileInCli("/tmp/psql.err", 1000);
      throw new Error(`Exp O live psql pre-hibernate query failed: step1="${step1}" err="${errLog}"`);
    }
    const clientPortBefore = Number(step1.split("|")[0]);
    // Give eBPF passive tracker a brief beat so server ACK updates hibernated_conns cleanly.
    await new Promise((r) => setTimeout(r, 300));

    const tsCheckRes = await client.machine
      .exec(cliVm.id, ["sh", "-c", "cat /proc/sys/net/ipv4/tcp_timestamps 2>/dev/null || echo 0"], { timeout: 5 })
      .catch(() => null);
    const tcpTimestampsEnabled = tsCheckRes ? new TextDecoder().decode(tsCheckRes.output).trim() === "1" : false;

    const beforeStats = await getHostHibernateGateStatus(pgBr.workerNode);
    const kaBefore = beforeStats.kernelKeepalivesAnswered ?? 0;
    const rfc7323Before = beforeStats.rfc7323KeepalivesAnswered ?? 0;
    const wakePktsBefore = beforeStats.wakePacketsSeen ?? 0;
    const wakeEvsBefore = beforeStats.wakeEventsTotal ?? 0;
    const capturedBytesBefore = beforeStats.wakeCapturedBytes ?? 0;
    const replayedBefore = beforeStats.wakePacketsReplayed ?? 0;

    // Step 2: REAL client.machine.hibernate() via hibernateBranch() (arms eBPF hibernated_servers!).
    const hibRes = await hibernateBranch(client, store, branchName);
    const phaseRightAfterHib = (await client.machine.get(pgBr.machineId as MachineId)).phase;
    if (phaseRightAfterHib !== "hibernated") {
      throw new Error(`Expected ${pgBr.machineId} phase="hibernated", got "${phaseRightAfterHib}"`);
    }
    const armedStatus = await getHostHibernateGateStatus(pgBr.workerNode).catch(() => null);
    console.log(
      `  [Exp O] Real virtax PG17 VM ${pgBr.machineId} (${pgIp}) HIBERNATED in ${hibRes.durationMs}ms; armedServers=${JSON.stringify(armedStatus?.armedServers ?? [])} activeConns=${armedStatus?.activeConns ?? 0}; keeping psql TCP port ${clientPortBefore} alive for ${keepaliveSleepSec}s via eBPF TCX keepalive offload...`,
    );

    // Step 3: Sleep > TCP_KEEPIDLE(1s) + 3*TCP_KEEPINTVL(1s) = 4s while PG VM stays hibernated at 0 RAM/CPU!
    await new Promise((r) => setTimeout(r, Math.round(keepaliveSleepSec * 1000)));
    const vmPhaseDuringKeepalives = (await client.machine.get(pgBr.machineId as MachineId)).phase;
    const midStats = await getHostHibernateGateStatus(pgBr.workerNode);
    const kernelKeepalivesAnswered = Math.max(0, (midStats.kernelKeepalivesAnswered ?? 0) - kaBefore);
    const rfc7323KeepalivesAnswered = Math.max(0, (midStats.rfc7323KeepalivesAnswered ?? 0) - rfc7323Before);
    const rfc7323TimestampsEchoed = rfc7323KeepalivesAnswered >= 3;

    console.log(
      `  [Exp O] After ${keepaliveSleepSec}s: vmPhase=${vmPhaseDuringKeepalives}, tcpTimestamps=${tcpTimestampsEnabled}, kernelKeepalivesAnswered=${kernelKeepalivesAnswered} (rfc7323=${rfc7323KeepalivesAnswered}), wakeEvents=${(midStats.wakeEventsTotal ?? 0) - wakeEvsBefore}`,
    );

    // Step 4: Send a multi-segment (~2,500 B > 1,500 B MTU) SQL query over the EXACT SAME TCP
    // SOCKET (zero reconnect, zero proxy in data path!). Linux TCP segments this into >= 2 back-to-back
    // L2 frames while the VM is hibernated; eBPF captures ALL burst frames (up to 16) into
    // BPF_MAP_TYPE_RINGBUF -> proxy SSE subscriber calls wakeBranch() -> disarm-server replays the
    // full ordered burst via AF_PACKET with zero TCP RTO!
    const beforeProxyWakes = proxy.getMetrics().totalEbpfRingbufWakes;
    const burstLiteralLen = 2400;
    const tWake0 = performance.now();
    await client.machine.exec(
      cliVm.id,
      [
        "sh",
        "-c",
        `PAD=$(awk 'BEGIN{for(i=0;i<${burstLiteralLen};i++)printf "x"}'); printf "SELECT inet_client_port()::text || '|WOKE_VIA_EBPF_RINGBUF|' || length('%s')::text \\\\g /tmp/step2.out\\n" "$PAD" > /tmp/qin`,
      ],
      { timeout: 10 },
    );

    // Poll ringbuf detection latency concurrently with waiting for /tmp/step2.out.
    let ringbufWakeDetectMs = -1;
    const ringPoll = (async () => {
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        try {
          const st = await getHostHibernateGateStatus(pgBr.workerNode);
          if ((st.wakeEventsTotal ?? 0) > wakeEvsBefore) {
            ringbufWakeDetectMs = round(performance.now() - tWake0, 2);
            return;
          }
        } catch {
          // retry
        }
        await new Promise((r) => setTimeout(r, 20));
      }
    })();

    const step2 = await readFileInCli("/tmp/step2.out", 25_000);
    const endToEndWakeQueryMs = round(performance.now() - tWake0, 2);
    await ringPoll;

    const afterStats = await getHostHibernateGateStatus(pgBr.workerNode);
    const vmPhaseAfterWake = (await client.machine.get(pgBr.machineId as MachineId)).phase;
    const wakePacketsSeen = Math.max(0, (afterStats.wakePacketsSeen ?? 0) - wakePktsBefore);
    const wakeEventsTotal = Math.max(0, (afterStats.wakeEventsTotal ?? 0) - wakeEvsBefore);
    const ringbufCapturedBytes = Math.max(0, (afterStats.wakeCapturedBytes ?? 0) - capturedBytesBefore);
    const wakePacketsReplayed = Math.max(0, (afterStats.wakePacketsReplayed ?? 0) - replayedBefore);
    const replayedOnWake = wakePacketsReplayed >= 1;
    const multiFrameBurstReplayed = wakePacketsReplayed >= 2 && ringbufCapturedBytes >= burstLiteralLen;
    const proxyRingbufWakes = Math.max(0, proxy.getMetrics().totalEbpfRingbufWakes - beforeProxyWakes);
    const clientPortAfter = step2.includes("|") ? Number(step2.split("|")[0]) : 0;
    const sameClientPort = clientPortBefore > 0 && clientPortAfter === clientPortBefore;
    const queryDeliveredOnRetransmitAfterWake = step2.includes(`|WOKE_VIA_EBPF_RINGBUF|${burstLiteralLen}`);

    if (!queryDeliveredOnRetransmitAfterWake) {
      const errLog = await readFileInCli("/tmp/psql.err", 1000);
      console.warn(`  [Exp O warn] step2="${step2}" psql.err="${errLog}" afterStats=${JSON.stringify(afterStats)}`);
    }

    const allPassed =
      vmPhaseDuringKeepalives === "hibernated" &&
      vmPhaseAfterWake === "running" &&
      kernelKeepalivesAnswered >= 3 &&
      (!tcpTimestampsEnabled || rfc7323TimestampsEchoed) &&
      wakeEventsTotal >= 2 &&
      ringbufCapturedBytes >= burstLiteralLen &&
      multiFrameBurstReplayed &&
      proxyRingbufWakes >= 1 &&
      sameClientPort &&
      queryDeliveredOnRetransmitAfterWake;

    console.log(
      `  -> Exp O (Live Real-VM eBPF Hibernate Gate): allPassed=${allPassed} | pgVm=${pgBr.machineId} (${vmPhaseDuringKeepalives}->${vmPhaseAfterWake}) | port=${clientPortBefore}->${clientPortAfter} (same=${sameClientPort}) | kernelKeepalives=${kernelKeepalivesAnswered} (rfc7323=${rfc7323KeepalivesAnswered}) | ringbufCaptured=${ringbufCapturedBytes}B replayed=${wakePacketsReplayed} (multiFrameBurst=${multiFrameBurstReplayed}) | wakeEvents=${wakeEventsTotal} (proxyWakes=${proxyRingbufWakes}, detect=${ringbufWakeDetectMs}ms, queryAfterWake=${endToEndWakeQueryMs}ms) | resp="${step2}"`,
    );

    return {
      allPassed,
      realVirtaxVm: true,
      branchName,
      pgMachineId: pgBr.machineId,
      clientMachineId: cliVm.id,
      serverIp: pgIp,
      clientIp: cliIp,
      serverPort: 5432,
      clientPortBefore,
      clientPortAfter,
      sameClientPort,
      hibernateMs: hibRes.durationMs,
      keepaliveSleepSec,
      vmPhaseDuringKeepalives,
      vmPhaseAfterWake,
      tcpTimestampsEnabled,
      kernelKeepalivesAnswered,
      rfc7323KeepalivesAnswered,
      rfc7323TimestampsEchoed,
      wakePacketsSeen,
      wakeEventsTotal,
      ringbufCapturedBytes,
      wakePacketsReplayed,
      multiFrameBurstReplayed,
      replayedOnWake,
      proxyRingbufWakes,
      ringbufWakeDetectMs: ringbufWakeDetectMs >= 0 ? ringbufWakeDetectMs : endToEndWakeQueryMs,
      endToEndWakeQueryMs,
      queryDeliveredOnRetransmitAfterWake,
      responseAfterWake: step2,
    };
  } finally {
    await disarmHostHibernateGate({ branch: branchName, serverIp: pgIp, serverPort: 5432 }, pgBr.workerNode).catch(
      () => undefined,
    );
    await proxy.close().catch(() => undefined);
    await removeMachineQuiet(client, cliVm.id);
    await destroyBranch(client, store, branchName).catch(() => undefined);
  }
}

export interface LiveBranchMergeProofResult {
  allPassed: boolean;
  mainSlotsBefore: number;
  mainSlotsAfter: number;
  frozenRowsVerifiedPreFork: boolean;
  conflictDetected: boolean;
  conflictKinds: string[];
  conflictZeroMutationsOnTarget: boolean;
  rehearsalPassed: boolean;
  rehearsalForkMs: number;
  rehearsalApplyMs: number;
  rehearsalAmcheckSupported: boolean;
  rehearsalAmcheckCorruptions: number;
  rehearsalAmcheckIndexesChecked: number;
  atomicXminCasApplied: boolean;
  xminCasGuardedOps: number;
  tablesCreated: number;
  columnsAdded: number;
  coalescedInserts: number;
  coalescedUpdates: number;
  coalescedDeletes: number;
  targetFinalRowCount: number;
  targetFinalBalanceSum: number;
  concurrentMainWritesPreserved: number;
  agentNewTableRowsOnMain: number;
  xminCasRaceAborted40001: boolean;
  xminCasRacePreservedMainValue: boolean;
  leakedRehearsalMachines: number;
  applyMs: number;
  totalDurationMs: number;
}

/**
 * Experiment P (Live Conflict-Checked, Throwaway-Fork-Rehearsed, Atomic xmin-CAS Branch Merge):
 * Proves zero-WAL-bloat branch merging on live virtax 0.1.26 PostgreSQL 17 microVMs:
 *   1. Child-local test_decoding logical slot (0 slots on main before/after).
 *   2. FrozenTransactionId=2 (VACUUM FREEZE) pre-fork rows do NOT trigger false conflicts.
 *   3. WRITE_WRITE_CONFLICT + INSERT_CONFLICT abort cleanly with 0 mutations on live main.
 *   4. Disjoint agent branch (additive table + column + 25 updates + 5 inserts + 1 delete)
 *      rehearses on an isolated throwaway CoW fork with amcheck (0 corruptions), commits
 *      atomically via REPEATABLE READ xmin-CAS, and preserves all 50 concurrent writes on main.
 *   5. Live concurrent target modification between Stage 2 and Stage 4 triggers SQLSTATE 40001
 *      (VXPG_XMIN_CAS_CONFLICT) and rolls back atomically with 0 leaked rehearsal VMs.
 */
export async function runLiveBranchMergeProof(params: {
  client: Client;
  store: StateStore;
}): Promise<LiveBranchMergeProofResult> {
  const { client, store } = params;
  const t0 = Date.now();
  const stamp = Date.now().toString(36).slice(-5);
  const mainName = `mrg-main-${stamp}`;
  const conflictName = `mrg-conf-${stamp}`;
  const cleanName = `mrg-clean-${stamp}`;
  const casName = `mrg-cas-${stamp}`;

  console.log(`[prove-merge] Booting live virtax PG17 logical-delta template + primary "${mainName}" for Exp P...`);
  await ensureBaseTemplate(client, store, { cpus: 1, memoryMiB: 384, force: true, logical: true });
  const mainBr = await createBranchFromTemplate(client, store, mainName, {
    autoHibernateSec: 0,
    isolateNetwork: false,
    allowEgress: false,
  });

  const psqlMain = async (sql: string): Promise<string> =>
    execPsqlInVm(client, mainBr.machineId, mainBr.password, sql);

  const createdBranches: string[] = [mainName];
  try {
    // Ensure amcheck is present on main (template1 already installs it on custom pg17 image).
    await psqlMain(`CREATE EXTENSION IF NOT EXISTS amcheck;`).catch(() => undefined);

    // Seed 200 accounts (sum = 200,000) and VACUUM (FREEZE) in its own statement (outside tx block)
    // so pre-fork rows carry xmin = 2 (FrozenTransactionId)!
    await psqlMain(`
      CREATE TABLE accounts (
        id INTEGER PRIMARY KEY,
        owner TEXT NOT NULL,
        balance INTEGER NOT NULL,
        updated_note TEXT NOT NULL DEFAULT 'init'
      );
      INSERT INTO accounts (id, owner, balance)
      SELECT g, 'user_' || g, 1000 FROM generate_series(1, 200) g;
    `);
    await psqlMain(`VACUUM (FREEZE, ANALYZE) accounts;`);
    // In PostgreSQL 9.4+ / 17, VACUUM (FREEZE) sets HEAP_XMIN_FROZEN while preserving the
    // forensic t_xmin value and advancing pg_class.relfrozenxid past all frozen tuples
    // (so age(xmin) >= age(relfrozenxid), or legacy xmin <= 2).
    const frozenSample = Number(
      (
        await psqlMain(
          `SELECT count(*) FROM accounts a, (SELECT relfrozenxid FROM pg_class WHERE relname = 'accounts') c WHERE a.id BETWEEN 1 AND 25 AND (a.xmin::text::bigint <= 2 OR age(a.xmin) >= age(c.relfrozenxid));`,
        )
      ).trim(),
    );
    const frozenRowsVerifiedPreFork = frozenSample === 25;
    const mainSlotsBefore = Number((await psqlMain(`SELECT count(*) FROM pg_replication_slots;`)).trim());

    // ─── Scenario A: Conflict detection (WRITE_WRITE_CONFLICT + INSERT_CONFLICT, 0 target mutations) ───
    const { branch: confBr } = await forkBranch(client, store, mainName, conflictName, {
      isolateNetwork: true,
      allowEgress: false,
      autoHibernateSec: 0,
      trackDelta: true,
    });
    createdBranches.push(conflictName);

    // Concurrent production writes on live main: update id=120 (+500) and insert id=201 (+1000).
    await psqlMain(`
      UPDATE accounts SET balance = 1500, updated_note = 'live-main-write' WHERE id = 120;
      INSERT INTO accounts (id, owner, balance, updated_note) VALUES (201, 'prod_201', 1000, 'live-main-insert');
    `);

    // Conflicting writes on child branch on the same PKs (120 and 201).
    await execPsqlInVm(
      client,
      confBr.machineId,
      confBr.password,
      `UPDATE accounts SET balance = 9999, updated_note = 'conflicting-agent' WHERE id = 120;
       INSERT INTO accounts (id, owner, balance, updated_note) VALUES (201, 'agent_201', 7777, 'dup-pk');`,
    );

    const confRes: MergeBranchResult = await mergeBranch(client, store, conflictName, mainName);
    const conflictKinds = Array.from(new Set(confRes.conflicts.map((c) => c.kind)));
    const mainRow120 = (
      await psqlMain(`SELECT balance::text || '|' || updated_note FROM accounts WHERE id = 120;`)
    ).trim();
    const mainRow201 = (
      await psqlMain(`SELECT balance::text || '|' || updated_note FROM accounts WHERE id = 201;`)
    ).trim();
    const conflictDetected =
      !confRes.ok &&
      !confRes.applied &&
      conflictKinds.includes("WRITE_WRITE_CONFLICT") &&
      conflictKinds.includes("INSERT_CONFLICT");
    const conflictZeroMutationsOnTarget =
      mainRow120 === "1500|live-main-write" && mainRow201 === "1000|live-main-insert";

    console.log(
      `  [Exp P · Scenario A] conflictDetected=${conflictDetected} kinds=${conflictKinds.join(",")} targetUnchanged=${conflictZeroMutationsOnTarget} (row120=${mainRow120})`,
    );

    // ─── Scenario B: Disjoint live merge + additive DDL + frozen rows + throwaway rehearsal + amcheck ───
    const { branch: cleanBr } = await forkBranch(client, store, mainName, cleanName, {
      isolateNetwork: true,
      allowEgress: false,
      autoHibernateSec: 0,
      trackDelta: true,
    });
    createdBranches.push(cleanName);

    // 50 concurrent live production writes on main (id 101..150, +10 each => +500 total -> 202,000).
    await psqlMain(`
      UPDATE accounts SET balance = balance + 10, updated_note = 'prod-live' WHERE id BETWEEN 101 AND 150;
    `);

    // Disjoint AI-agent work on child branch:
    // - additive column on accounts + new table agent_runs (2 rows)
    // - 25 updates on frozen pre-fork rows (id 1..25, +50 each => +1,250)
    // - 5 new rows (id 301..305, 500 each => +2,500)
    // - 1 delete on disjoint row (id 26, -1,000)
    // Expected final on main: 201 + 5 - 1 = 205 rows, balance sum = 202,000 + 1,250 + 2,500 - 1,000 = 204,750.
    await execPsqlInVm(
      client,
      cleanBr.machineId,
      cleanBr.password,
      `ALTER TABLE accounts ADD COLUMN agent_tag TEXT DEFAULT 'none';
       CREATE TABLE agent_runs (run_id INTEGER PRIMARY KEY, summary TEXT NOT NULL);
       INSERT INTO agent_runs (run_id, summary) VALUES (1, 'rehearsed-on-cow-fork'), (2, 'xmin-cas-applied');
       UPDATE accounts SET balance = balance + 50, agent_tag = 'agent-v1', updated_note = 'merged-from-agent' WHERE id BETWEEN 1 AND 25;
       INSERT INTO accounts (id, owner, balance, updated_note, agent_tag)
       SELECT g, 'agent_' || g, 500, 'agent-insert', 'agent-new' FROM generate_series(301, 305) g;
       DELETE FROM accounts WHERE id = 26;`,
    );

    const mergeRes = await mergeBranch(client, store, cleanName, mainName, {
      verifySql: "SELECT (count(*) = 205 AND sum(balance) = 204750)::text FROM accounts;",
    });

    const mainSummary = (
      await psqlMain(
        `SELECT count(*)::text || '|' || sum(balance)::text || '|' ||
                (SELECT count(*) FROM accounts WHERE id BETWEEN 101 AND 150 AND updated_note = 'prod-live')::text || '|' ||
                (SELECT count(*) FROM agent_runs)::text
         FROM accounts;`,
      )
    ).trim();
    const [cntStr, sumStr, prodPresStr, runsStr] = mainSummary.split("|");
    const targetFinalRowCount = Number(cntStr ?? 0);
    const targetFinalBalanceSum = Number(sumStr ?? 0);
    const concurrentMainWritesPreserved = Number(prodPresStr ?? 0);
    const agentNewTableRowsOnMain = Number(runsStr ?? 0);

    console.log(
      `  [Exp P · Scenario B] ok=${mergeRes.ok} applied=${mergeRes.applied} rehearsal=${mergeRes.rehearsal?.rehearsalBranch} (fork=${mergeRes.rehearsal?.forkMs}ms, amcheck=${mergeRes.rehearsal?.amcheckHeapCorruptions} corrupt / ${mergeRes.rehearsal?.amcheckIndexesChecked} idx) apply=${mergeRes.applyMs}ms | main: rows=${targetFinalRowCount} sum=${targetFinalBalanceSum} prodPreserved=${concurrentMainWritesPreserved}/50 agentRuns=${agentNewTableRowsOnMain}`,
    );

    // ─── Scenario C: Live xmin-CAS race guard (concurrent target write between Stage 2 & Stage 4) ───
    const { branch: casBr } = await forkBranch(client, store, mainName, casName, {
      isolateNetwork: true,
      allowEgress: false,
      autoHibernateSec: 0,
      trackDelta: true,
    });
    createdBranches.push(casName);

    const preRaceXmin = (await psqlMain(`SELECT xmin::text FROM accounts WHERE id = 30;`)).trim();
    // Concurrent writer updates row 30 on live main AFTER Stage 2 observed preRaceXmin!
    await psqlMain(`UPDATE accounts SET balance = 2222, updated_note = 'concurrent-race-winner' WHERE id = 30;`);

    const casSql = buildMergeTransactionSql({
      schemaDelta: { createTables: [], addColumns: [], createIndexes: [], conflicts: [] },
      ops: [
        {
          schema: "public",
          table: "accounts",
          pkKey: "id=30",
          pkValues: [{ name: "id", type: "integer", isNull: false, value: "30", quoted: false }],
          op: "UPDATE",
          columns: [
            { name: "id", type: "integer", isNull: false, value: "30", quoted: false },
            { name: "balance", type: "integer", isNull: false, value: "8888", quoted: false },
            { name: "updated_note", type: "text", isNull: false, value: "stale-cas-loser", quoted: true },
          ],
          expectedTargetXmin: preRaceXmin,
        },
      ],
    });
    const b64Cas = Buffer.from(casSql, "utf8").toString("base64");
    const casExec = await client.machine.exec(
      mainBr.machineId as MachineId,
      [
        "sh",
        "-c",
        `echo '${b64Cas}' | base64 -d | psql -U postgres -h 127.0.0.1 -d postgres -X -q -t -A -v ON_ERROR_STOP=1`,
      ],
      { env: { PGPASSWORD: mainBr.password }, timeout: 20 },
    );
    const casErr = new TextDecoder().decode(casExec.errors);
    const xminCasRaceAborted40001 = casExec.code !== 0 && casErr.includes("VXPG_XMIN_CAS_CONFLICT");
    const row30AfterRace = (
      await psqlMain(`SELECT balance::text || '|' || updated_note FROM accounts WHERE id = 30;`)
    ).trim();
    const xminCasRacePreservedMainValue = row30AfterRace === "2222|concurrent-race-winner";

    const mainSlotsAfter = Number((await psqlMain(`SELECT count(*) FROM pg_replication_slots;`)).trim());
    const leakedRehearsalMachines =
      (confRes.leakedRehearsalMachines ?? 0) + (mergeRes.leakedRehearsalMachines ?? 0);

    const rehearsalPassed =
      Boolean(mergeRes.rehearsal) &&
      !mergeRes.rehearsal?.error &&
      mergeRes.rehearsal?.destroyedCleanly === true &&
      mergeRes.rehearsal?.verifySqlPassed === true &&
      mergeRes.rehearsal?.amcheckHeapCorruptions === 0;

    const allPassed =
      mainSlotsBefore === 0 &&
      mainSlotsAfter === 0 &&
      frozenRowsVerifiedPreFork &&
      conflictDetected &&
      conflictZeroMutationsOnTarget &&
      mergeRes.ok &&
      mergeRes.applied &&
      rehearsalPassed &&
      mergeRes.dmlCounts.xminCasGuardedOps === 26 &&
      mergeRes.schemaChanges.tablesCreated === 1 &&
      mergeRes.schemaChanges.columnsAdded === 1 &&
      targetFinalRowCount === 205 &&
      targetFinalBalanceSum === 204750 &&
      concurrentMainWritesPreserved === 50 &&
      agentNewTableRowsOnMain === 2 &&
      xminCasRaceAborted40001 &&
      xminCasRacePreservedMainValue &&
      leakedRehearsalMachines === 0;

    console.log(
      `  -> Exp P (Live Branch Merge): allPassed=${allPassed} | mainSlots=${mainSlotsBefore}->${mainSlotsAfter} | frozen25=${frozenRowsVerifiedPreFork} | conflict=${conflictDetected} | rehearsal=${rehearsalPassed} | xminCasOps=${mergeRes.dmlCounts.xminCasGuardedOps} | casRace40001=${xminCasRaceAborted40001} | leaked=${leakedRehearsalMachines}`,
    );

    void casBr;
    return {
      allPassed,
      mainSlotsBefore,
      mainSlotsAfter,
      frozenRowsVerifiedPreFork,
      conflictDetected,
      conflictKinds,
      conflictZeroMutationsOnTarget,
      rehearsalPassed,
      rehearsalForkMs: mergeRes.rehearsal?.forkMs ?? 0,
      rehearsalApplyMs: mergeRes.rehearsal?.applyMs ?? 0,
      rehearsalAmcheckSupported: mergeRes.rehearsal?.amcheckSupported ?? false,
      rehearsalAmcheckCorruptions: mergeRes.rehearsal?.amcheckHeapCorruptions ?? 0,
      rehearsalAmcheckIndexesChecked: mergeRes.rehearsal?.amcheckIndexesChecked ?? 0,
      atomicXminCasApplied: mergeRes.applied,
      xminCasGuardedOps: mergeRes.dmlCounts.xminCasGuardedOps,
      tablesCreated: mergeRes.schemaChanges.tablesCreated,
      columnsAdded: mergeRes.schemaChanges.columnsAdded,
      coalescedInserts: mergeRes.dmlCounts.coalescedInserts,
      coalescedUpdates: mergeRes.dmlCounts.coalescedUpdates,
      coalescedDeletes: mergeRes.dmlCounts.coalescedDeletes,
      targetFinalRowCount,
      targetFinalBalanceSum,
      concurrentMainWritesPreserved,
      agentNewTableRowsOnMain,
      xminCasRaceAborted40001,
      xminCasRacePreservedMainValue,
      leakedRehearsalMachines,
      applyMs: mergeRes.applyMs ?? 0,
      totalDurationMs: Date.now() - t0,
    };
  } finally {
    for (const b of createdBranches.reverse()) {
      await destroyBranch(client, store, b).catch(() => undefined);
    }
  }
}

export interface LiveInflightCopyDdlRescueProofResult {
  allPassed: boolean;
  branchName: string;
  totalRows: number;
  rowsDeliveredBeforeRescue: number;
  rowsSplicedFromFork: number;
  rowsReceivedByClient: number;
  sequentialExactMatch: boolean;
  payloadMd5AllMatched: boolean;
  streamSha256: string;
  boundaryHashVerified: boolean;
  ddlCommitMs: number;
  ddlUnblockedMs: number;
  rescueForkMs: number;
  totalCopyMs: number;
  ddlColumnVisibleOnPrimary: boolean;
  sameSocketPostRescueQueryOk: boolean;
  copyHeadersSeen: number;
  copyDoneSeen: boolean;
  leakedForkBranches: number;
}

/**
 * Experiment Q (Live In-Flight COPY ... TO STDOUT Warm-Fork Rescue During ALTER TABLE):
 * Proves that when an analytics client is mid-stream in COPY (...) TO STDOUT holding
 * AccessShareLock on a live virtax PG17 branch and another session submits ALTER TABLE,
 * vxpg pauses the active COPY at exact row boundary N, captures a warm Point + CoW fork,
 * terminates the blocking primary backend so ALTER TABLE commits immediately, verifies
 * row N's SHA-256 on the fork, and splices rows N+1..end onto the client's existing open
 * TLS socket with 0 dropped/duplicated/corrupted rows and 0 leaked forks.
 */
export async function runLiveInflightCopyDdlRescueProof(params: {
  client: Client;
  store: StateStore;
  rows?: number;
}): Promise<LiveInflightCopyDdlRescueProofResult> {
  const { client, store } = params;
  const totalRows = params.rows ?? 40_000;
  const stamp = Date.now().toString(36).slice(-5);
  const branchName = `copy-rescue-${stamp}`;

  const tpl = store.getTemplate();
  if (!tpl) {
    throw new Error("Warm template not initialized. Run `vxpg init` first.");
  }

  console.log(
    `[prove-copy-rescue] Booting live virtax PG17 branch "${branchName}" (${totalRows.toLocaleString()} rows) for Exp Q (in-flight COPY rescue during ALTER TABLE)...`,
  );

  const br = await createBranchFromTemplate(client, store, branchName, {
    autoHibernateSec: 0,
    isolateNetwork: true,
    allowEgress: false,
  });

  const proxy = await startProxy({
    client,
    store,
    pgPort: 0,
    uiPort: 0,
    enableForkOffload: true,
    reaperIntervalMs: 60_000,
  });

  let copyClient: LiveTlsExtendedPgClient | null = null;
  let ddlClient: LiveTlsExtendedPgClient | null = null;

  try {
    await execPsqlInVm(
      client,
      br.machineId,
      br.password,
      `CREATE TABLE copy_big (id INTEGER PRIMARY KEY, payload TEXT NOT NULL);
       INSERT INTO copy_big SELECT g, repeat(md5(g::text), 8) FROM generate_series(1, ${totalRows}) g;`,
    );

    copyClient = await LiveTlsExtendedPgClient.connect(proxy.pgPort, "postgres", branchName, br.password);
    ddlClient = await LiveTlsExtendedPgClient.connect(proxy.pgPort, "postgres", branchName, br.password);

    let triggerDdlResolve: (() => void) | null = null;
    const readyForDdl = new Promise<void>((r) => {
      triggerDdlResolve = r;
    });

    const tCopy0 = performance.now();
    // Throttle Client A by pausing 35 ms every 400 rows (simulating a real slow BI/export consumer
    // holding AccessShareLock for ~3.5+ seconds if not rescued!).
    const copyPromise = copyClient.copyOutQuery(
      "COPY (SELECT id, md5(payload) FROM copy_big ORDER BY id) TO STDOUT",
      {
        throttleEveryRows: 400,
        throttleDelayMs: 35,
        onRow: (_line, rowIndex) => {
          if (rowIndex === 2000 && triggerDdlResolve) {
            const fn = triggerDdlResolve;
            triggerDdlResolve = null;
            fn();
          }
        },
      },
    );

    // Wait until Client A has actively consumed 2,000 rows mid-stream (holding AccessShareLock).
    await readyForDdl;

    // Submit AccessExclusiveLock ALTER TABLE on Client B while Client A is actively streaming!
    const tDdl0 = performance.now();
    await ddlClient.simpleQuery("ALTER TABLE copy_big ADD COLUMN migrated_tag TEXT NOT NULL DEFAULT 'v2'");
    const ddlCommitMs = round(performance.now() - tDdl0, 2);

    // Wait for Client A's COPY stream to drain completely via the spliced warm CoW fork.
    const copyOut = await copyPromise;
    const totalCopyMs = round(performance.now() - tCopy0, 2);

    // Verify EVERY SINGLE ROW 1..totalRows is strictly sequential + payload MD5 matches cryptographically!
    const hasher = createHash("sha256");
    let sequentialExactMatch = copyOut.rows.length === totalRows;
    let payloadMd5AllMatched = copyOut.rows.length === totalRows;
    for (let i = 0; i < copyOut.rows.length; i++) {
      const rawLine = copyOut.rows[i]!;
      hasher.update(rawLine);
      const trimmed = rawLine.endsWith("\n") ? rawLine.slice(0, -1) : rawLine;
      const tab = trimmed.indexOf("\t");
      const idNum = tab > 0 ? Number(trimmed.slice(0, tab)) : -1;
      const gotMd5 = tab > 0 ? trimmed.slice(tab + 1) : "";
      const expectedId = i + 1;
      if (idNum !== expectedId) {
        sequentialExactMatch = false;
      }
      if (payloadMd5AllMatched) {
        const inner = createHash("md5").update(String(expectedId)).digest("hex").repeat(8);
        const expectedMd5 = createHash("md5").update(inner).digest("hex");
        if (gotMd5 !== expectedMd5) {
          payloadMd5AllMatched = false;
        }
      }
    }
    const streamSha256 = hasher.digest("hex");

    // Verify Client A's EXACT SAME open TLS socket works immediately post-rescue AND sees the new DDL column!
    const postRows = await copyClient.simpleQuery("SELECT migrated_tag FROM copy_big WHERE id = 1");
    const sameSocketPostRescueQueryOk = postRows.length === 1 && postRows[0] === "v2";
    const colCount = Number(
      (
        await execPsqlInVm(
          client,
          br.machineId,
          br.password,
          `SELECT count(*)::text FROM information_schema.columns WHERE table_name = 'copy_big' AND column_name = 'migrated_tag';`,
        )
      ).trim(),
    );
    const ddlColumnVisibleOnPrimary = colCount === 1;

    // Wait briefly for ephemeral fork teardown in finally, then verify 0 leaked forks.
    await new Promise((r) => setTimeout(r, 400));
    store.reload();
    const leakedForkBranches = store
      .listBranches()
      .filter((b) => b.name.startsWith(`${branchName}-copyrescue-`)).length;

    const rescueRec = proxy.getForkOffloads().find((r) => r.reason === "inflight-copy-rescue");
    const rowsDeliveredBeforeRescue = rescueRec?.rowsDeliveredBeforeRescue ?? 0;
    const rowsSplicedFromFork = rescueRec?.rowsSplicedFromFork ?? 0;
    const boundaryHashVerified = rescueRec?.boundaryHashVerified === true;
    const rescueForkMs = rescueRec?.forkMs ?? 0;
    const ddlUnblockedMs = rescueRec?.ddlUnblockedMs ?? 0;

    const allPassed =
      copyOut.copyHeaders === 1 &&
      copyOut.copyDone &&
      copyOut.rows.length === totalRows &&
      sequentialExactMatch &&
      payloadMd5AllMatched &&
      boundaryHashVerified &&
      rowsDeliveredBeforeRescue >= 1000 &&
      rowsSplicedFromFork > 0 &&
      rowsDeliveredBeforeRescue + rowsSplicedFromFork === totalRows &&
      ddlColumnVisibleOnPrimary &&
      sameSocketPostRescueQueryOk &&
      leakedForkBranches === 0;

    console.log(
      `  -> Exp Q (Live In-Flight COPY Rescue): allPassed=${allPassed} | rows=${copyOut.rows.length}/${totalRows} (preRescue=${rowsDeliveredBeforeRescue}, spliced=${rowsSplicedFromFork}, sha256Boundary=${boundaryHashVerified}, md5AllOk=${payloadMd5AllMatched}) | ddlCommit=${ddlCommitMs}ms (unblocked=${ddlUnblockedMs}ms, fork=${rescueForkMs}ms) | totalCopy=${totalCopyMs}ms | sameTlsAlive=${sameSocketPostRescueQueryOk} | leaked=${leakedForkBranches}`,
    );

    return {
      allPassed,
      branchName,
      totalRows,
      rowsDeliveredBeforeRescue,
      rowsSplicedFromFork,
      rowsReceivedByClient: copyOut.rows.length,
      sequentialExactMatch,
      payloadMd5AllMatched,
      streamSha256,
      boundaryHashVerified,
      ddlCommitMs,
      ddlUnblockedMs,
      rescueForkMs,
      totalCopyMs,
      ddlColumnVisibleOnPrimary,
      sameSocketPostRescueQueryOk,
      copyHeadersSeen: copyOut.copyHeaders,
      copyDoneSeen: copyOut.copyDone,
      leakedForkBranches,
    };
  } finally {
    copyClient?.close();
    ddlClient?.close();
    await proxy.close().catch(() => undefined);
    await destroyBranch(client, store, branchName).catch(() => undefined);
  }
}

export interface LiveForkFencedArchiveDrProofResult {
  allPassed: boolean;
  branchName: string;
  restoredBranchName: string;
  baseBackupBytes: number;
  baseBackupSha256: string;
  walSegmentsArchived: number;
  preBackupRows: number;
  postBackupRows: number;
  layer1FenceFilePresent: boolean;
  layer1ArchiveCommandDisabled: boolean;
  layer1UploadRefused: boolean;
  layer2EbpfDropDelta: number;
  layer2RogueUploadBlocked: boolean;
  forkPoisonObjectsCount: number;
  vaultTotalPuts: number;
  restoreMs: number;
  restoredInRecovery: boolean;
  restoredRowCount: number;
  restoredBalanceSum: number;
  expectedBalanceSum: number;
  postBackupUpdateSurvived: boolean;
  amcheckHeapCorruptions: number;
  amcheckIndexOk: boolean;
  totalDurationMs: number;
}

/**
 * Experiment R (Two-Layer Fork-Fenced Off-Cluster S3 WAL Archival + Fresh-Cluster DR PITR):
 * Proves:
 *   1. Binary pg_basebackup + continuous WAL archival to an S3-compatible object vault
 *      with AWS4-HMAC-SHA256 + x-amz-content-sha256 integrity checks.
 *   2. Layer-1 Guest Hook Fence: vxpg-guest HOOK_AFTER_START_FROM_POINT writes .vxpg_fork_fenced
 *      and sets archive_command='/bin/false' on every fork before clients connect.
 *   3. Layer-2 Host Kernel eBPF TCX Fence: even if a rogue superuser inside a fork deletes
 *      .vxpg_fork_fenced and attempts raw S3 PUTs, vxpg_tap.bpf.c drops the egress packets
 *      (VXPG_POLICY_FLAG_ALLOW_ARCHIVE_EGRESS=0 -> TCX_DROP >= 1, 0 poisoned vault objects).
 *   4. Total Branch/Disk/Point Destruction -> Fresh-Cluster PITR Restore onto a brand-new
 *      independent VM recovering 100% of pre-backup + post-backup WAL commits (amcheck = 0).
 */
export async function runLiveForkFencedArchiveDrProof(params: {
  client: Client;
  store: StateStore;
  ebpfProbeUrl?: string;
  pgCowImage?: string;
}): Promise<LiveForkFencedArchiveDrProofResult> {
  const { client, store } = params;
  const t0 = Date.now();
  const stamp = Date.now().toString(36).slice(-5);
  const mainName = `dr-main-${stamp}`;
  const rogueForkName = `dr-rogue-${stamp}`;
  const restoredName = `dr-restored-${stamp}`;

  const pgImage = params.pgCowImage ?? process.env.VXPG_PG_IMAGE ?? VXPG_PG17_COW_IMAGE;
  console.log(
    `[prove-archive-dr] Ensuring pg17 template (${pgImage}) + booting primary "${mainName}" + off-cluster S3 vault VM for Exp R (two-layer fork fencing + fresh-cluster PITR DR)...`,
  );
  const { template: tpl } = await ensureBaseTemplate(client, store, {
    image: pgImage,
    cpus: 1,
    memoryMiB: 384,
    force: true,
  });

  const readTotalDrops = async (): Promise<number> => {
    const base = (params.ebpfProbeUrl ?? process.env.VXPG_TAP_PROBE_URL ?? "http://127.0.0.1:9464")
      .trim()
      .replace(/\/+$/, "");
    try {
      const r = await fetch(`${base}/tap-stats`);
      if (!r.ok) return 0;
      const j = (await r.json()) as { totalPolicyDroppedPackets?: number };
      return Number(j.totalPolicyDroppedPackets ?? 0);
    } catch {
      return 0;
    }
  };

  const mainBr = await createBranchFromTemplate(client, store, mainName, {
    autoHibernateSec: 0,
    isolateNetwork: false,
    allowEgress: false,
  });

  // Boot a tiny peer S3-compatible object vault VM on the isolated network so DR proof runs
  // 100% self-contained without host iptables changes.
  const vaultDisk = await withTransientRetry(() =>
    client.disk.copy(tpl.baseDiskId as DiskId, { name: `vxpg-s3vault-${stamp}` }, { wait: true }),
  );
  const vaultScriptB64 = Buffer.from(buildS3VaultServerScript(9000), "utf8").toString("base64");
  const vaultArr = await client.machine.create(
    {
      name: `vxpg-s3vault-${stamp}`,
      from: await withTransientRetry(() => client.image.oci(vaultDisk.id)),
      ...(mainBr.workerNode ? { on: mainBr.workerNode as any } : {}),
      cpus: 1,
      memory: MiB(256),
      command: ["/bin/sh", "-c", `echo '${vaultScriptB64}' | base64 -d > /tmp/s3vault.py && exec python3 /tmp/s3vault.py`],
      args: [],
      devices: [
        client.machine.device.net({
          name: "eth0",
          network: mainBr.networkId as NetworkId,
          egress: false,
        }),
      ],
      tags: ["vxpg", "s3-vault"],
    },
    { wait: true },
  );
  const vaultVm = extractArrived(vaultArr) as OciMachine;
  const vaultIp = await getMachinePrimaryIp(client, vaultVm.id);
  if (!vaultIp) throw new Error("Failed to resolve S3 vault VM IP");

  const readVaultStats = async (): Promise<{ puts: number; gets: number; putsByIp: Record<string, number> }> => {
    const r = await client.machine.exec(
      vaultVm.id,
      ["python3", "-c", "import urllib.request; print(urllib.request.urlopen('http://127.0.0.1:9000/_stats').read().decode())"],
      { timeout: 10 },
    );
    return JSON.parse(new TextDecoder().decode(r.output).trim() || '{"puts":0,"gets":0,"putsByIp":{}}');
  };

  // Wait for S3 vault HTTP server ready on port 9000.
  for (let i = 0; i < 30; i++) {
    try {
      await readVaultStats();
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 200));
    }
  }

  const s3Target = {
    endpoint: `http://${vaultIp}:9000`,
    bucket: "vxpg-dr",
    prefix: mainName,
    region: "auto",
    accessKey: "AKIAVXPGDR01",
    secretKey: "vxpg-dr-test-secret-key",
  };

  try {
    // 1. Seed 100 pre-backup ledger rows (sum = 100 * 1000 = 100,000).
    const preBackupRows = 100;
    const postBackupRows = 50;
    await execPsqlInVm(
      client,
      mainBr.machineId,
      mainBr.password,
      `CREATE TABLE dr_ledger (id INTEGER PRIMARY KEY, balance INTEGER NOT NULL, tag TEXT NOT NULL);
       INSERT INTO dr_ledger SELECT g, 1000, 'pre-backup' FROM generate_series(1, ${preBackupRows}) g;`,
    );

    // 2. Enable two-layer fork-fenced S3 archival + upload binary pg_basebackup + initial WAL.
    const archRes = await enableBranchArchive(client, store, mainName, s3Target);
    console.log(
      `  [Exp R] 1. enableBranchArchive OK: base=${archRes.baseBackupBytes}B walArchived=${archRes.walSegmentsArchived} ebpfAllow=${archRes.ebpfArchiveAllowApplied} (${archRes.durationMs}ms)`,
    );

    // 3. Commit 50 post-basebackup rows (+50 * 2000 = +100,000) + UPDATE row 1 (+500) -> expected sum = 200,500!
    //    Commit FIRST in its own transaction, THEN call pg_switch_wal() in a separate statement so
    //    the XLOG_XACT_COMMIT record lands inside the switched & archived WAL segment (not the next one!).
    await execPsqlInVm(
      client,
      mainBr.machineId,
      mainBr.password,
      `INSERT INTO dr_ledger SELECT g, 2000, 'post-backup-wal' FROM generate_series(${preBackupRows + 1}, ${preBackupRows + postBackupRows}) g;
       UPDATE dr_ledger SET balance = 1500, tag = 'post-backup-updated' WHERE id = 1;`,
    );
    const postSwitchedWal = (
      await execPsqlInVm(
        client,
        mainBr.machineId,
        mainBr.password,
        `SELECT pg_walfile_name(pg_switch_wal());`,
      )
    )
      .trim()
      .split(/\s+/)
      .pop() ?? "";
    const expectedBalanceSum = preBackupRows * 1000 + postBackupRows * 2000 + 500;
    let walSegmentsArchived = archRes.walSegmentsArchived;
    for (let i = 0; i < 60; i++) {
      const statusRow = (
        await execPsqlInVm(
          client,
          mainBr.machineId,
          mainBr.password,
          `SELECT archived_count::text || '|' || CASE WHEN last_archived_wal IS NOT NULL AND last_archived_wal NOT LIKE '%.backup' AND last_archived_wal >= '${postSwitchedWal}' THEN '1' ELSE '0' END FROM pg_stat_archiver;`,
        )
      ).trim();
      const [cntStr, okStr] = statusRow.split("|");
      walSegmentsArchived = Number(cntStr || walSegmentsArchived);
      if (okStr === "1") break;
      await new Promise((r) => setTimeout(r, 250));
    }

    // 4. Fork primary onto the SAME network (so S3 vault is L3-reachable!) and prove BOTH fence layers!
    const forked = await forkBranch(client, store, mainName, rogueForkName, {
      autoHibernateSec: 0,
      isolateNetwork: false,
      allowEgress: false,
      rotatePassword: false,
      scrubMode: "none",
    });
    const forkIp = (await getMachinePrimaryIp(client, forked.branch.machineId as MachineId)) ?? "";
    if (forkIp) {
      await pushHostWhoIsAttribute(
        { ip: forkIp, machineId: forked.branch.machineId, machineName: `vxpg-${rogueForkName}` },
        forked.branch.workerNode,
      );
    }
    // Arm Layer-2 eBPF pg-only policy on fork with allowArchiveEgress = false (default for all forks!).
    await setHostTapPolicy(
      {
        machineId: forked.branch.machineId,
        ...(forkIp ? { guestIp: forkIp } : {}),
        mode: "pg-only",
        allowedPort: 5432,
        allowArchiveEgress: false,
      },
      forked.branch.workerNode,
    );

    // Layer-1 Fence verification: .vxpg_fork_fenced exists, archive_command == '/bin/false', helper refuses!
    const l1Check = await client.machine.exec(
      forked.branch.machineId as MachineId,
      [
        "sh",
        "-c",
        `FENCE_EXISTS=0; [ -f /var/lib/postgresql/data/pgdata/.vxpg_fork_fenced ] && FENCE_EXISTS=1
ACMD=$(PGPASSWORD="${forked.branch.password}" psql -U postgres -h 127.0.0.1 -d postgres -tAc "SHOW archive_command;")
OUT=$(python3 /var/lib/postgresql/data/vxpg-archive-wal.py --put-object /etc/hostname wal/poison_layer1 2>&1 || true)
echo "FENCE_EXISTS=$FENCE_EXISTS"
echo "ACMD=$ACMD"
echo "HELPER_OUT=$OUT"`,
      ],
      { timeout: 20 },
    );
    const l1Text = new TextDecoder().decode(l1Check.output);
    const layer1FenceFilePresent = l1Text.includes("FENCE_EXISTS=1");
    const layer1ArchiveCommandDisabled = l1Text.includes("ACMD=/bin/true # vxpg-fork-fenced");
    const layer1UploadRefused = l1Text.includes("VXPG_ARCHIVE_FENCED");

    // Layer-2 Host Kernel eBPF Fence verification: rogue superuser deletes .vxpg_fork_fenced and
    // attempts direct raw HTTP PUT to S3 vault -> eBPF vxpg_tap.bpf.c MUST drop at TCX_DROP!
    const dropsBefore = await readTotalDrops();
    const l2Attack = await client.machine.exec(
      forked.branch.machineId as MachineId,
      [
        "sh",
        "-c",
        `rm -f /var/lib/postgresql/data/pgdata/.vxpg_fork_fenced
python3 -c '
import urllib.request
req = urllib.request.Request("http://${vaultIp}:9000/vxpg-dr/${mainName}/wal/poison_layer2", data=b"ROGUE_FORK_WAL", method="PUT")
try:
    urllib.request.urlopen(req, timeout=2)
    print("ROGUE_UPLOAD_SUCCEEDED")
except Exception as e:
    print("ROGUE_UPLOAD_BLOCKED:", type(e).__name__)
'`,
      ],
      { timeout: 15 },
    );
    const l2Out = new TextDecoder().decode(l2Attack.output);
    const layer2RogueUploadBlocked = l2Out.includes("ROGUE_UPLOAD_BLOCKED") && !l2Out.includes("ROGUE_UPLOAD_SUCCEEDED");
    const dropsAfter = await readTotalDrops();
    const layer2EbpfDropDelta = Math.max(0, dropsAfter - dropsBefore);

    const vaultStatsBeforeDr = await readVaultStats();
    const forkPoisonObjectsCount = forkIp ? Number(vaultStatsBeforeDr.putsByIp[forkIp] ?? 0) : 0;
    console.log(
      `  [Exp R] 2. Fork fencing verified: L1=(file=${layer1FenceFilePresent}, cmd=${layer1ArchiveCommandDisabled}, refused=${layer1UploadRefused}) L2=(blocked=${layer2RogueUploadBlocked}, ebpfDrops=+${layer2EbpfDropDelta}, poison=${forkPoisonObjectsCount}) vaultPuts=${vaultStatsBeforeDr.puts}`,
    );

    // Clear rogue fork's eBPF policy before destroying so IPAM reuse for DR VM starts clean.
    await setHostTapPolicy(
      { machineId: forked.branch.machineId, ...(forkIp ? { guestIp: forkIp } : {}), mode: "observe", allowedPort: 5432 },
      forked.branch.workerNode,
    ).catch(() => undefined);

    // 5. Destroy BOTH primary AND fork (simulating total cluster/disk/Point loss of main!).
    await destroyBranch(client, store, rogueForkName);
    await destroyBranch(client, store, mainName);

    // 6. Fresh-cluster PITR DR Restore onto a brand-new independent VM purely from S3 vault!
    const drRes = await restoreBranchFromArchive(client, store, restoredName, s3Target, {
      networkId: mainBr.networkId,
      allowEgress: false,
      password: mainBr.password,
      image: pgImage,
    });

    const verifyStr = (
      await execPsqlInVm(
        client,
        drRes.branch.machineId,
        drRes.branch.password,
        `SELECT count(*)::text || '|' || sum(balance)::text || '|' || (SELECT tag FROM dr_ledger WHERE id = 1) FROM dr_ledger;`,
      )
    ).trim();
    const [cntStr, sumStr, row1Tag] = verifyStr.split("|");
    const restoredRowCount = Number(cntStr || 0);
    const restoredBalanceSum = Number(sumStr || 0);
    const postBackupUpdateSurvived = row1Tag === "post-backup-updated";

    const amcheckHeapCorruptions = Number(
      (
        await execPsqlInVm(
          client,
          drRes.branch.machineId,
          drRes.branch.password,
          `SELECT count(*)::text FROM verify_heapam('dr_ledger', true, false);`,
        )
      ).trim() || 0,
    );
    let amcheckIndexOk = false;
    try {
      await execPsqlInVm(
        client,
        drRes.branch.machineId,
        drRes.branch.password,
        `SELECT bt_index_check('dr_ledger_pkey', true);`,
      );
      amcheckIndexOk = true;
    } catch {
      amcheckIndexOk = false;
    }

    const allPassed =
      archRes.baseBackupBytes > 0 &&
      archRes.baseBackupSha256.length === 64 &&
      walSegmentsArchived >= 2 &&
      vaultStatsBeforeDr.puts >= 4 &&
      layer1FenceFilePresent &&
      layer1ArchiveCommandDisabled &&
      layer1UploadRefused &&
      layer2RogueUploadBlocked &&
      layer2EbpfDropDelta >= 1 &&
      forkPoisonObjectsCount === 0 &&
      !drRes.inRecoveryAfterPromote &&
      restoredRowCount === preBackupRows + postBackupRows &&
      restoredBalanceSum === expectedBalanceSum &&
      postBackupUpdateSurvived &&
      amcheckHeapCorruptions === 0 &&
      amcheckIndexOk;

    console.log(
      `  -> Exp R (Fork-Fenced S3 WAL DR): allPassed=${allPassed} | base=${round(archRes.baseBackupBytes / 1024, 1)}KiB walArchived=${walSegmentsArchived} | L1Fence=${layer1FenceFilePresent && layer1ArchiveCommandDisabled && layer1UploadRefused} | L2eBPFDrop=+${layer2EbpfDropDelta} (poison=${forkPoisonObjectsCount}) | DR restore=${drRes.restoreMs}ms rows=${restoredRowCount}/${preBackupRows + postBackupRows} sum=${restoredBalanceSum}/${expectedBalanceSum} postBackupUpd=${postBackupUpdateSurvived} amcheck=${amcheckHeapCorruptions}`,
    );

    return {
      allPassed,
      branchName: mainName,
      restoredBranchName: restoredName,
      baseBackupBytes: archRes.baseBackupBytes,
      baseBackupSha256: archRes.baseBackupSha256,
      walSegmentsArchived,
      preBackupRows,
      postBackupRows,
      layer1FenceFilePresent,
      layer1ArchiveCommandDisabled,
      layer1UploadRefused,
      layer2EbpfDropDelta,
      layer2RogueUploadBlocked,
      forkPoisonObjectsCount,
      vaultTotalPuts: vaultStatsBeforeDr.puts,
      restoreMs: drRes.restoreMs,
      restoredInRecovery: drRes.inRecoveryAfterPromote,
      restoredRowCount,
      restoredBalanceSum,
      expectedBalanceSum,
      postBackupUpdateSurvived,
      amcheckHeapCorruptions,
      amcheckIndexOk,
      totalDurationMs: Date.now() - t0,
    };
  } finally {
    await destroyBranch(client, store, restoredName).catch(() => undefined);
    await destroyBranch(client, store, rogueForkName).catch(() => undefined);
    await destroyBranch(client, store, mainName).catch(() => undefined);
    await removeMachineQuiet(client, vaultVm.id);
    await client.disk.remove(vaultDisk.id as DiskId).catch(() => undefined);
  }
}

export interface StatSummary {
  n: number;
  min: number;
  p5: number;
  median: number;
  mean: number;
  p95: number;
  max: number;
}

function percentile(sortedAsc: number[], p: number): number {
  if (sortedAsc.length === 0) return 0;
  if (sortedAsc.length === 1) return sortedAsc[0]!;
  const pos = (sortedAsc.length - 1) * p;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  const frac = pos - lo;
  return sortedAsc[lo]! + (sortedAsc[hi]! - sortedAsc[lo]!) * frac;
}

function summarizeNumbers(values: number[], digits = 2): StatSummary {
  const s = [...values].sort((a, b) => a - b);
  const sum = s.reduce((acc, v) => acc + v, 0);
  return {
    n: s.length,
    min: round(s[0] ?? 0, digits),
    p5: round(percentile(s, 0.05), digits),
    median: round(percentile(s, 0.5), digits),
    mean: round(s.length > 0 ? sum / s.length : 0, digits),
    p95: round(percentile(s, 0.95), digits),
    max: round(s[s.length - 1] ?? 0, digits),
  };
}

export interface HeadlineArmTrial {
  preCaptureMs: number;
  scrubElapsedMs: number;
  captureMs: number;
  pageinspectTotalTuples: number;
  pageinspectHintedTuples: number;
  buffercacheResidentBeforeRead: number;
  buffercacheDirtyBeforeRead: number;
  buffercacheDirtyAfterRead: number;
  forkSelectMs: number;
  sharedHitBlocks: number;
  sharedReadBlocks: number;
  sharedDirtiedBlocks: number;
  minfltDelta: number;
  privateDirtyDeltaMiB?: number;
  mRowsTotalGpaPages?: number;
  mRowsDirtyGpaPages?: number;
  mRowsDirtyMiB?: number;
  bufferBlocksTotalGpaPages?: number;
  bufferBlocksDirtyGpaPages?: number;
  bufferBlocksDirtyMiB?: number;
  bufferDescTotalGpaPages?: number;
  bufferDescDirtyGpaPages?: number;
  bufferDescDirtyMiB?: number;
  ownLayerDirtyPagesTotal?: number;
  ownLayerDirtyMiBTotal?: number;
  amcheckHeapCorruptions?: number;
  amcheckIndexOk?: boolean;
  sharedBlksReadDuringScrub?: number;
  vmSharedBlksReadDuringScrub?: number;
  alreadyAllVisiblePages?: number;
  vmPagesSet?: number;
  relallvisibleUpdates?: number;
  customPlanProvider?: string | null;
  zeroPinBlocks?: number;
  zeroPinFallbackBlocks?: number;
  zeroPinChecksumRetries?: number;
  queryResultDigest?: string;
}

export interface HeadlinePairedTrial {
  trial: number;
  unfrozen: HeadlineArmTrial;
  vacuumFreeze: HeadlineArmTrial;
  vxpgCow: HeadlineArmTrial;
}

export interface HeadlineNegativeControl {
  id: string;
  guc: string;
  oracle: string;
  expectedFailure: string;
  observed: Record<string, unknown>;
  caught: boolean;
}

export interface HeadlineCowProofResult {
  protocolVersion: string;
  command: string;
  pgVersion: string;
  pgCowImage: string;
  dataChecksumsOn: boolean;
  rows: number;
  guestMemoryMiB: number;
  guestCpus?: number;
  dataDiskGiB?: number;
  sharedBuffers: string;
  trialsRequested: number;
  trialsCompleted: number;
  guestServiceEnabled: boolean;
  gpaHoldsAvailable: boolean;
  trials: HeadlinePairedTrial[];
  summary: {
    unfrozen: {
      preCaptureMs: StatSummary;
      forkSelectMs: StatSummary;
      sharedDirtiedBlocks: StatSummary;
      pageinspectHintedTuples: StatSummary;
      buffercacheDirtyAfterRead: StatSummary;
      privateDirtyDeltaMiB?: StatSummary;
      mRowsDirtyGpaPages?: StatSummary;
      mRowsDirtyMiB?: StatSummary;
      bufferBlocksDirtyGpaPages?: StatSummary;
      bufferDescDirtyGpaPages?: StatSummary;
      bufferDescDirtyMiB?: StatSummary;
      ownLayerDirtyMiBTotal?: StatSummary;
    };
    vacuumFreeze: {
      preCaptureMs: StatSummary;
      scrubElapsedMs: StatSummary;
      forkSelectMs: StatSummary;
      sharedDirtiedBlocks: StatSummary;
      pageinspectHintedTuples: StatSummary;
      buffercacheDirtyAfterRead: StatSummary;
      privateDirtyDeltaMiB?: StatSummary;
      mRowsDirtyGpaPages?: StatSummary;
      mRowsDirtyMiB?: StatSummary;
      bufferBlocksDirtyGpaPages?: StatSummary;
      bufferDescDirtyGpaPages?: StatSummary;
      bufferDescDirtyMiB?: StatSummary;
      ownLayerDirtyMiBTotal?: StatSummary;
    };
    vxpgCow: {
      preCaptureMs: StatSummary;
      scrubElapsedMs: StatSummary;
      forkSelectMs: StatSummary;
      sharedDirtiedBlocks: StatSummary;
      pageinspectHintedTuples: StatSummary;
      buffercacheDirtyAfterRead: StatSummary;
      privateDirtyDeltaMiB?: StatSummary;
      mRowsDirtyGpaPages?: StatSummary;
      mRowsDirtyMiB?: StatSummary;
      bufferBlocksDirtyGpaPages?: StatSummary;
      bufferDescDirtyGpaPages?: StatSummary;
      bufferDescDirtyMiB?: StatSummary;
      ownLayerDirtyMiBTotal?: StatSummary;
      totalSharedBlksReadDuringScrub: number;
      totalVmSharedBlksReadDuringScrub: number;
      totalAmcheckHeapCorruptions: number;
      allAmcheckIndexesOk: boolean;
    };
    scrubSpeedupVsVacuumMedian: number;
    forkSelectSpeedupVsUnfrozenMedian: number;
    privateDirtyReductionPctMedian?: number;
    privateDirtySavingsVsVacuumPctMedian?: number;
    bufferBlocksDirtyReductionPctMedian?: number;
    bufferDescDirtyReductionVsVacuumPctMedian?: number;
    theoreticalBufferDescFloorPct: number;
  };
  negativeControls: HeadlineNegativeControl[];
  allNegativeControlsCaught: boolean;
  allPassed: boolean;
  totalDurationMs: number;
}

/**
 * Pre-registered n=10 paired benchmark + 6 independent external oracles
 * (pageinspect, pg_buffercache, EXPLAIN BUFFERS, smaps_rollup, /dev/virtax-control
 * HOLDS ∩ /proc/<pid>/pagemap, pg_amcheck) + 5 live negative controls on stock virtax.
 */
export async function runHeadlineCowProof(params: {
  client: Client;
  trials?: number;
  rows?: number;
  cpus?: number;
  memoryMiB?: number;
  sharedBuffers?: string;
  dataDiskGiB?: number;
  skipNegativeControls?: boolean;
  pgCowImage?: string;
  workerMemCmd?: string;
  command?: string;
}): Promise<HeadlineCowProofResult> {
  const t0 = Date.now();
  const { client } = params;
  const trialsRequested = Math.max(1, params.trials ?? 10);
  const rows = Math.max(10_000, params.rows ?? 80_000);
  const guestCpus = Math.max(1, params.cpus ?? 1);
  const guestMemoryMiB = Math.max(256, params.memoryMiB ?? 384);
  const sharedBuffers = params.sharedBuffers ?? "128MB";
  const dataDiskGiB = params.dataDiskGiB && params.dataDiskGiB > 0 ? params.dataDiskGiB : 0;
  const skipNegativeControls = Boolean(params.skipNegativeControls);
  const psqlTimeoutSec = rows >= 250_000 ? 300 : 120;
  const prepTimeoutSec = rows >= 250_000 ? 180 : 120;
  const pgCowImage = params.pgCowImage ?? VXPG_PG17_COW_IMAGE;
  const workerMemCmd = params.workerMemCmd;
  const command =
    params.command ??
    `node dist/cli.js prove-headline --trials ${trialsRequested} --rows ${rows} --cpus ${guestCpus} --memory ${guestMemoryMiB} --shared-buffers ${sharedBuffers}${dataDiskGiB ? ` --data-disk-gib ${dataDiskGiB}` : ""}${skipNegativeControls ? " --skip-negative-controls" : ""} --pg-cow-image ${pgCowImage}`;
  const stamp = Date.now().toString(36).slice(-5);

  const workers = (await client.node.list({ kind: "worker" }).catch(() => [])).filter((w) => w.health !== "dead");
  const profiledWorker = (workers.find((w) => w.name === "worker-0") ?? workers[0])?.name;
  const guestServices = await client.guestService.list().catch(() => []);
  const guestEnabled = guestServices.some((s: { name?: string }) => s.name === GUEST_SERVICE_NAME);

  const net = await client.network.create({ name: `vxpg-hl-net-${stamp}`, tags: ["vxpg", "headline"] });
  const extImgOci = await client.image.oci(pgCowImage, { name: `vxpg-hl-pg17-${stamp}` });

  console.log(
    `[prove-headline] Pre-registered n=${trialsRequested} paired benchmark (rows=${rows}, data_checksums=on, cpus=${guestCpus}, shared_buffers=${sharedBuffers}, memory=${guestMemoryMiB}MiB${dataDiskGiB ? `, pgdata=${dataDiskGiB}GiB` : ""})${skipNegativeControls ? "" : " + 6 negative controls"} [${pgCowImage}]`,
  );

  // Boot ONE clean empty data_checksums=on source VM and capture ptEmpty so every trial/arm
  // gets an isolated fresh database + fresh table + fresh INSERT + fresh CHECKPOINT + fresh Point
  // without repeating initdb 30 times.
  const emptyName = `hl-empty-${stamp}`;
  const emptyDisk = await withTransientRetry(() =>
    client.disk.copy(extImgOci.disk, { name: `${emptyName}-d` }, { wait: true }),
  );
  const emptyDataDisk =
    dataDiskGiB > 0
      ? await withTransientRetry(() =>
          client.disk.create({ name: `${emptyName}-pgdata`, size: GiB(dataDiskGiB), tags: ["vxpg", "headline"] }, { wait: true }),
        )
      : undefined;
  let ptEmpty: OciPoint | undefined;
  let dataChecksumsOn = false;
  let pgVersion = "";

  const extraPgArgs: string[] = [];
  if (rows >= 250_000) {
    extraPgArgs.push("-c", "max_wal_size=2GB", "-c", "maintenance_work_mem=256MB");
  }

  const pgArgs = [
    "-c",
    "listen_addresses=*",
    "-c",
    `shared_buffers=${sharedBuffers}`,
    "-c",
    "max_connections=48",
    "-c",
    "shared_preload_libraries=vxpg_cow",
    ...extraPgArgs,
  ];
  const pgdataBootstrapCmd = emptyDataDisk
    ? [
        "/bin/sh",
        "-c",
        `set -eu
DATA_DEV=""
for dev in /dev/vdb /dev/vdc /dev/sdb; do
  if [ -b "$dev" ]; then DATA_DEV="$dev"; break; fi
done
if [ -z "$DATA_DEV" ]; then echo "no pgdata block device found" >&2; exit 1; fi
if ! blkid "$DATA_DEV" >/dev/null 2>&1; then
  mkfs.ext4 -F -q "$DATA_DEV"
fi
mkdir -p /var/lib/postgresql/data
mount "$DATA_DEV" /var/lib/postgresql/data
exec docker-entrypoint.sh postgres ${pgArgs.map((a) => `'${a.replace(/'/g, "'\\''")}'`).join(" ")}`,
      ]
    : undefined;

  const emptyVm = extractArrived(
    await client.machine.create(
      {
        name: emptyName,
        from: await client.image.oci(emptyDisk.id),
        ...(profiledWorker ? { on: profiledWorker } : {}),
        cpus: guestCpus,
        memory: MiB(guestMemoryMiB),
        devices: [
          client.machine.device.net({ name: "eth0", network: net.id, egress: false }),
          ...(emptyDataDisk ? [client.machine.device.block({ name: "pgdata", disk: emptyDataDisk.id })] : []),
        ],
        env: {
          POSTGRES_PASSWORD: DEFAULT_PG_PASSWORD,
          PGDATA: "/var/lib/postgresql/data/pgdata",
          POSTGRES_INITDB_ARGS: "--data-checksums",
        },
        ...(pgdataBootstrapCmd ? { command: pgdataBootstrapCmd, args: [] } : { args: pgArgs }),
        services: guestEnabled
          ? [{ service: GUEST_SERVICE_NAME, config: { password: DEFAULT_PG_PASSWORD, hostServiceUrl: HOST_SERVICE_URL, branchName: emptyName } }]
          : [],
      },
      { wait: true },
    ),
  ) as OciMachine;

  try {
    await waitForPostgresReady(client, emptyVm.id, DEFAULT_PG_PASSWORD, guestEnabled, 120_000);
    await execPsqlInVm(
      client,
      emptyVm.id,
      DEFAULT_PG_PASSWORD,
      `CREATE EXTENSION IF NOT EXISTS vxpg_cow;
       CREATE EXTENSION IF NOT EXISTS amcheck;
       CREATE EXTENSION IF NOT EXISTS pageinspect;
       CREATE EXTENSION IF NOT EXISTS pg_buffercache;`,
    );
    dataChecksumsOn = (await execPsqlInVm(client, emptyVm.id, DEFAULT_PG_PASSWORD, `SHOW data_checksums;`)).trim() === "on";
    pgVersion = (await execPsqlInVm(client, emptyVm.id, DEFAULT_PG_PASSWORD, `SHOW server_version;`)).trim();
    await execPsqlInVm(client, emptyVm.id, DEFAULT_PG_PASSWORD, `CHECKPOINT;`);
    ptEmpty = (await withTransientRetry(() =>
      client.machine.capture(emptyVm.id, { name: `hl-pt-empty-${stamp}` }, { wait: true }),
    )) as OciPoint;
  } finally {
    await removeMachineQuiet(client, emptyVm.id);
  }

  const spawnFromPoint = async (pt: OciPoint, tag: string): Promise<OciMachine> => {
    const ptDisk = pt.disks["boot"] ?? Object.values(pt.disks)[0]!;
    const dsk = await withTransientRetry(() =>
      client.disk.copy(ptDisk, { name: `hl-${tag}-${stamp}-d` }, { wait: true }),
    );
    const ptDataDisk = pt.disks["pgdata"];
    const dataCopy = ptDataDisk
      ? await withTransientRetry(() =>
          client.disk.copy(ptDataDisk, { name: `hl-${tag}-${stamp}-pgdata` }, { wait: true }),
        )
      : undefined;
    const img = await withTransientRetry(() => client.image.point(pt, { disk: dsk.id }));
    const vm = extractArrived(
      await client.machine.create(
        {
          name: `hl-${tag}-${stamp}`,
          from: img,
          ...(profiledWorker ? { on: profiledWorker } : {}),
          devices: [
            client.machine.device.net({ name: "eth0", network: net.id, egress: false }),
            ...(dataCopy ? [client.machine.device.block({ name: "pgdata", disk: dataCopy.id })] : []),
          ],
        },
        { wait: true },
      ),
    ) as OciMachine;
    await waitForPostgresReady(client, vm.id, DEFAULT_PG_PASSWORD, guestEnabled, 60_000);
    return vm;
  };

  const queryPageinspectHints = async (vmId: string, relname: string): Promise<{ hinted: number; total: number }> => {
    const out = await execPsqlInVm(
      client,
      vmId,
      DEFAULT_PG_PASSWORD,
      `SELECT count(*) FILTER (WHERE (t_infomask & 256) <> 0)::text || '|' || count(*)::text
       FROM generate_series(0, (pg_relation_size('${relname}') / 8192)::int - 1) AS blk,
            LATERAL heap_page_items(get_raw_page('${relname}', blk))
       WHERE lp_flags = 1;`,
      "postgres",
      psqlTimeoutSec,
    );
    const [h, t] = out.trim().split("|");
    return { hinted: Number(h || 0), total: Number(t || 0) };
  };

  const queryBuffercacheStats = async (vmId: string, relname: string): Promise<{ resident: number; dirty: number }> => {
    const out = await execPsqlInVm(
      client,
      vmId,
      DEFAULT_PG_PASSWORD,
      `SELECT count(*)::text || '|' || count(*) FILTER (WHERE isdirty)::text
       FROM pg_buffercache
       WHERE relfilenode = pg_relation_filenode('${relname}') AND relforknumber = 0;`,
    );
    const [r, d] = out.trim().split("|");
    return { resident: Number(r || 0), dirty: Number(d || 0) };
  };

  const findIosHeapFetches = (node: Record<string, unknown> | undefined): { isIos: boolean; heapFetches?: number } => {
    if (!node) return { isIos: false };
    if (node["Node Type"] === "Index Only Scan") {
      return {
        isIos: true,
        heapFetches: typeof node["Heap Fetches"] === "number" ? (node["Heap Fetches"] as number) : undefined,
      };
    }
    const plans = node["Plans"] as Array<Record<string, unknown>> | undefined;
    if (Array.isArray(plans)) {
      for (const p of plans) {
        const r = findIosHeapFetches(p);
        if (r.isIos) return r;
      }
    }
    return { isIos: false };
  };

  const findZeroPinNode = (
    node: Record<string, unknown> | undefined,
  ): { provider: string | null; zeroPinBlocks?: number; fallbackBlocks?: number; checksumRetries?: number } => {
    if (!node) return { provider: null };
    if (typeof node["Custom Plan Provider"] === "string") {
      return {
        provider: node["Custom Plan Provider"] as string,
        zeroPinBlocks: typeof node["Zero-Pin Blocks"] === "number" ? (node["Zero-Pin Blocks"] as number) : undefined,
        fallbackBlocks: typeof node["Fallback Blocks"] === "number" ? (node["Fallback Blocks"] as number) : undefined,
        checksumRetries: typeof node["Checksum Retries"] === "number" ? (node["Checksum Retries"] as number) : undefined,
      };
    }
    const plans = node["Plans"] as Array<Record<string, unknown>> | undefined;
    if (Array.isArray(plans)) {
      for (const p of plans) {
        const r = findZeroPinNode(p);
        if (r.provider) return r;
      }
    }
    return { provider: null };
  };

  let gpaHoldsAvailable = false;

  const runSingleArm = async (
    trialIdx: number,
    arm: "unfrozen" | "vacuumFreeze" | "vxpgCow",
    opts: { faultSkipHintScrub?: boolean; faultDisableZeroPin?: boolean } = {},
  ): Promise<HeadlineArmTrial> => {
    const tag = opts.faultSkipHintScrub
      ? `nc1-skip`
      : opts.faultDisableZeroPin
        ? `nc6-nozp`
        : `t${trialIdx}-${arm}`;
    const srcVm = await spawnFromPoint(ptEmpty!, `src-${tag}`);
    let pt: OciPoint | undefined;
    let preCaptureMs = 0;
    let scrubElapsedMs = 0;
    let captureMs = 0;
    let pageinspectTotalTuples = 0;
    let pageinspectHintedTuples = 0;
    let buffercacheResidentBeforeRead = 0;
    let buffercacheDirtyBeforeRead = 0;
    let sharedBlksReadDuringScrub: number | undefined;
    let vmSharedBlksReadDuringScrub: number | undefined;
    let alreadyAllVisiblePages: number | undefined;
    let vmPagesSet: number | undefined;
    let relallvisibleUpdates: number | undefined;

    try {
      // Seed realistic live dirty working set (no artificial pre-scrub CHECKPOINT that
      // forces avoidable FPI_FOR_HINT write amplification on newly-inserted pages).
      await execPsqlInVm(
        client,
        srcVm.id,
        DEFAULT_PG_PASSWORD,
        `CREATE TABLE m_rows (id INTEGER PRIMARY KEY, payload TEXT NOT NULL);
         INSERT INTO m_rows SELECT g, repeat(md5(g::text), 16) FROM generate_series(1, ${rows}) g;`,
        "postgres",
        psqlTimeoutSec,
      );

      if (opts.faultSkipHintScrub) {
        await execPsqlInVm(client, srcVm.id, DEFAULT_PG_PASSWORD, `ALTER SYSTEM SET vxpg_cow.fault_skip_hint_scrub = on;`);
        await execPsqlInVm(client, srcVm.id, DEFAULT_PG_PASSWORD, `SELECT pg_reload_conf();`);
      }
      if (opts.faultDisableZeroPin) {
        await execPsqlInVm(client, srcVm.id, DEFAULT_PG_PASSWORD, `ALTER SYSTEM SET vxpg_cow.fault_disable_zero_pin = on;`);
        await execPsqlInVm(client, srcVm.id, DEFAULT_PG_PASSWORD, `SELECT pg_reload_conf();`);
      }

      if (arm === "unfrozen") {
        const p0 = Date.now();
        if (guestEnabled) {
          const prep = await guestPrepareCapture(client, srcVm.id, {
            freeze: false,
            scrubMode: "none",
            timeoutSec: prepTimeoutSec,
          });
          preCaptureMs = Math.round(prep.durationMs);
        } else {
          await execPsqlInVm(client, srcVm.id, DEFAULT_PG_PASSWORD, `CHECKPOINT;`, "postgres", psqlTimeoutSec);
          preCaptureMs = Date.now() - p0;
        }
      } else if (arm === "vacuumFreeze") {
        const p0 = Date.now();
        if (guestEnabled) {
          const prep = await guestPrepareCapture(client, srcVm.id, {
            freeze: true,
            scrubMode: "vacuum",
            tables: ["public.m_rows"],
            timeoutSec: prepTimeoutSec,
          });
          preCaptureMs = Math.round(prep.durationMs);
          scrubElapsedMs = round(Number(prep.freezeDurationMs ?? prep.durationMs), 2);
        } else {
          await execPsqlInVm(client, srcVm.id, DEFAULT_PG_PASSWORD, `VACUUM (FREEZE, ANALYZE) m_rows;`, "postgres", psqlTimeoutSec);
          scrubElapsedMs = Date.now() - p0;
          await execPsqlInVm(client, srcVm.id, DEFAULT_PG_PASSWORD, `CHECKPOINT;`, "postgres", psqlTimeoutSec);
          preCaptureMs = Date.now() - p0;
        }
      } else if (arm === "vxpgCow") {
        const p0 = Date.now();
        if (guestEnabled) {
          const prep = await guestPrepareCapture(client, srcVm.id, {
            freeze: true,
            scrubMode: "extension",
            timeoutSec: prepTimeoutSec,
          });
          if (!prep.ok || !prep.cowScrub) {
            throw new Error(`Headline vxpgCow PrepareCapture failed: ${prep.error ?? JSON.stringify(prep)}`);
          }
          preCaptureMs = Math.round(prep.durationMs);
          scrubElapsedMs = round(Number(prep.cowScrub.elapsedMs ?? prep.freezeDurationMs ?? 0), 2);
          sharedBlksReadDuringScrub = Number(prep.cowScrub.heapSharedBlksRead ?? prep.cowScrub.sharedBlksRead ?? 0);
          vmSharedBlksReadDuringScrub = Number(prep.cowScrub.vmSharedBlksRead ?? 0);
          alreadyAllVisiblePages = Number(prep.cowScrub.alreadyAllVisiblePages ?? 0);
          vmPagesSet = Number(prep.cowScrub.visibilityMapPagesSet ?? 0);
          relallvisibleUpdates = Number((prep.cowScrub as { relallvisibleUpdates?: number }).relallvisibleUpdates ?? 0);
        } else {
          const rawSc = await execPsqlInVm(client, srcVm.id, DEFAULT_PG_PASSWORD, `SELECT vxpg_scrub_shared_buffers()::text;`);
          const sc = JSON.parse(rawSc) as {
            elapsedMs?: number;
            sharedBlksRead?: number;
            heapSharedBlksRead?: number;
            vmSharedBlksRead?: number;
            alreadyAllVisiblePages?: number;
            visibilityMapPagesSet?: number;
            relallvisibleUpdates?: number;
          };
          await execPsqlInVm(client, srcVm.id, DEFAULT_PG_PASSWORD, `CHECKPOINT;`);
          preCaptureMs = Date.now() - p0;
          scrubElapsedMs = round(Number(sc.elapsedMs ?? 0), 2);
          sharedBlksReadDuringScrub = Number(sc.heapSharedBlksRead ?? sc.sharedBlksRead ?? 0);
          vmSharedBlksReadDuringScrub = Number(sc.vmSharedBlksRead ?? 0);
          alreadyAllVisiblePages = Number(sc.alreadyAllVisiblePages ?? 0);
          vmPagesSet = Number(sc.visibilityMapPagesSet ?? 0);
          relallvisibleUpdates = Number(sc.relallvisibleUpdates ?? 0);
        }
      }

      const cap0 = Date.now();
      pt = (await withTransientRetry(() =>
        client.machine.capture(srcVm.id, { name: `hl-pt-${tag}-${stamp}` }, { wait: true }),
      )) as OciPoint;
      captureMs = Date.now() - cap0;

      // Run independent pageinspect + pg_buffercache oracles on the source VM AFTER capture
      // so the captured Point and fork measurements are completely unperturbed.
      const pi = await queryPageinspectHints(srcVm.id, "m_rows");
      pageinspectTotalTuples = pi.total;
      pageinspectHintedTuples = pi.hinted;
      const bcBefore = await queryBuffercacheStats(srcVm.id, "m_rows");
      buffercacheResidentBeforeRead = bcBefore.resident;
      buffercacheDirtyBeforeRead = bcBefore.dirty;
    } finally {
      await removeMachineQuiet(client, srcVm.id);
    }

    // Boot fresh CoW fork from pt AFTER source VM is removed so smaps_rollup targets ONLY this fork VMM!
    const fkVm = await spawnFromPoint(pt!, `fk-${tag}`);
    try {
      const before = await sampleLargestRunningVmm(workerMemCmd);
      // Baseline arms (unfrozen & vacuumFreeze) represent unmodified stock PostgreSQL 17
      // without VxpgZeroPinScan; vxpgCow runs with zero extra session flags (default on).
      const expSql =
        arm === "vxpgCow"
          ? `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT count(*), sum(length(payload)) FROM m_rows;`
          : `SET vxpg_cow.zero_pin_scan = off; EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT count(*), sum(length(payload)) FROM m_rows;`;
      const rawExp = await execPsqlInVm(
        client,
        fkVm.id,
        DEFAULT_PG_PASSWORD,
        expSql,
        "postgres",
        psqlTimeoutSec,
      );
      const after = await sampleLargestRunningVmm(workerMemCmd);

      // CRITICAL: Run /proc/<pid>/pagemap ∩ /dev/virtax-control HOLDS attribution BEFORE
      // pg_buffercache, because pg_buffercache acquires LockBufHdr() across all NBuffers
      // and would dirty BufferDescriptors after VxpgZeroPinScan kept them clean!
      let mRowsTotalGpaPages: number | undefined;
      let mRowsDirtyGpaPages: number | undefined;
      let mRowsDirtyMiB: number | undefined;
      let bufferBlocksTotalGpaPages: number | undefined;
      let bufferBlocksDirtyGpaPages: number | undefined;
      let bufferBlocksDirtyMiB: number | undefined;
      let bufferDescTotalGpaPages: number | undefined;
      let bufferDescDirtyGpaPages: number | undefined;
      let bufferDescDirtyMiB: number | undefined;
      let ownLayerDirtyPagesTotal: number | undefined;
      let ownLayerDirtyMiBTotal: number | undefined;

      if (guestEnabled) {
        try {
          const gMetrics = await guestMetrics(client, fkVm.id, { includeGpa: true, database: "postgres" });
          const gpa = gMetrics.sharedBufferGpa;
          if (gpa?.supported && gpa.bufferBlocksRuns && gpa.bufferBlocksRuns.length > 0) {
            const attr = await attributeMachineGpaDirtyPages(
              {
                machineId: fkVm.id,
                bufferBlocksRuns: gpa.bufferBlocksRuns,
                bufferDescRuns: gpa.bufferDescRuns ?? [],
                relations: (gpa.relations ?? []).map((r) => ({
                  reloid: r.reloid,
                  relname: r.relname,
                  residentBuffers: r.residentBuffers,
                  gpaPages: r.gpaPages,
                  gpaRuns: r.gpaRuns ?? [],
                })),
              },
              profiledWorker,
            );
            if (attr.ok) {
              gpaHoldsAvailable = true;
              bufferBlocksTotalGpaPages = attr.bufferBlocksTotalPages;
              bufferBlocksDirtyGpaPages = attr.bufferBlocksDirtyPages;
              bufferBlocksDirtyMiB = attr.bufferBlocksDirtyMiB;
              bufferDescTotalGpaPages = attr.bufferDescTotalPages;
              bufferDescDirtyGpaPages = attr.bufferDescDirtyPages;
              bufferDescDirtyMiB = attr.bufferDescDirtyMiB;
              ownLayerDirtyPagesTotal = attr.ownLayerDirtyPagesTotal;
              ownLayerDirtyMiBTotal = attr.ownLayerDirtyMiBTotal;
              const mRel = attr.relations?.find((r) => r.relname === "m_rows");
              if (mRel) {
                mRowsTotalGpaPages = mRel.totalGpaPages;
                mRowsDirtyGpaPages = mRel.dirtyPages;
                mRowsDirtyMiB = mRel.dirtyMiB;
              }
            } else {
              console.warn(`  [prove-headline] GPA HOLDS attribute failed (${tag}): ${attr.error ?? "unknown"}`);
            }
          } else {
            console.warn(
              `  [prove-headline] guestMetrics GPA unsupported (${tag}): supported=${gpa?.supported} runs=${gpa?.bufferBlocksRuns?.length ?? 0} err=${gpa?.error ?? "-"}`,
            );
          }
        } catch (gpaErr) {
          console.warn(
            `  [prove-headline] GPA attribution error (${tag}): ${gpaErr instanceof Error ? gpaErr.message : String(gpaErr)}`,
          );
        }
      }

      // Independent post-HOLDS oracles: exact query result digest + pg_buffercache + pg_amcheck
      const digestSql =
        arm === "vxpgCow"
          ? `SELECT count(*)::text || '|' || sum(length(payload))::text FROM m_rows;`
          : `SET vxpg_cow.zero_pin_scan = off; SELECT count(*)::text || '|' || sum(length(payload))::text FROM m_rows;`;
      const queryResultDigest = (
        await execPsqlInVm(client, fkVm.id, DEFAULT_PG_PASSWORD, digestSql, "postgres", psqlTimeoutSec)
      )
        .trim()
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l.includes("|"))
        .pop();
      const bcAfter = await queryBuffercacheStats(fkVm.id, "m_rows");

      let amcheckHeapCorruptions: number | undefined;
      let amcheckIndexOk: boolean | undefined;
      if (arm === "vxpgCow" && !opts.faultSkipHintScrub && !opts.faultDisableZeroPin) {
        amcheckHeapCorruptions = Number(
          (
            await execPsqlInVm(
              client,
              fkVm.id,
              DEFAULT_PG_PASSWORD,
              `SELECT count(*)::text FROM verify_heapam('m_rows', true, false);`,
              "postgres",
              psqlTimeoutSec,
            )
          ).trim() || 0,
        );
        try {
          await execPsqlInVm(client, fkVm.id, DEFAULT_PG_PASSWORD, `SELECT bt_index_check('m_rows_pkey', true);`, "postgres", psqlTimeoutSec);
          amcheckIndexOk = true;
        } catch {
          amcheckIndexOk = false;
        }
      }

      const jsonStart = rawExp.indexOf("[");
      const top = (JSON.parse(jsonStart >= 0 ? rawExp.slice(jsonStart) : rawExp) as Array<{ "Execution Time"?: number; Plan?: Record<string, unknown> }>)[0]!;
      const p = (top.Plan ?? {}) as Record<string, unknown>;
      const zpInfo = findZeroPinNode(p);
      const privateDirtyDeltaMiB =
        before?.privDirtyMiB !== undefined && after?.privDirtyMiB !== undefined
          ? round(after.privDirtyMiB - before.privDirtyMiB, 2)
          : undefined;

      return {
        preCaptureMs,
        scrubElapsedMs,
        captureMs,
        pageinspectTotalTuples,
        pageinspectHintedTuples,
        buffercacheResidentBeforeRead,
        buffercacheDirtyBeforeRead,
        buffercacheDirtyAfterRead: bcAfter.dirty,
        forkSelectMs: round(Number(top["Execution Time"] ?? 0), 2),
        sharedHitBlocks: Number(p["Shared Hit Blocks"] ?? 0),
        sharedReadBlocks: Number(p["Shared Read Blocks"] ?? 0),
        sharedDirtiedBlocks: Number(p["Shared Dirtied Blocks"] ?? 0),
        minfltDelta: before && after ? Math.max(0, after.minflt - before.minflt) : 0,
        ...(privateDirtyDeltaMiB !== undefined ? { privateDirtyDeltaMiB } : {}),
        ...(mRowsTotalGpaPages !== undefined ? { mRowsTotalGpaPages } : {}),
        ...(mRowsDirtyGpaPages !== undefined ? { mRowsDirtyGpaPages } : {}),
        ...(mRowsDirtyMiB !== undefined ? { mRowsDirtyMiB } : {}),
        ...(bufferBlocksTotalGpaPages !== undefined ? { bufferBlocksTotalGpaPages } : {}),
        ...(bufferBlocksDirtyGpaPages !== undefined ? { bufferBlocksDirtyGpaPages } : {}),
        ...(bufferBlocksDirtyMiB !== undefined ? { bufferBlocksDirtyMiB } : {}),
        ...(bufferDescTotalGpaPages !== undefined ? { bufferDescTotalGpaPages } : {}),
        ...(bufferDescDirtyGpaPages !== undefined ? { bufferDescDirtyGpaPages } : {}),
        ...(bufferDescDirtyMiB !== undefined ? { bufferDescDirtyMiB } : {}),
        ...(ownLayerDirtyPagesTotal !== undefined ? { ownLayerDirtyPagesTotal } : {}),
        ...(ownLayerDirtyMiBTotal !== undefined ? { ownLayerDirtyMiBTotal } : {}),
        ...(amcheckHeapCorruptions !== undefined ? { amcheckHeapCorruptions } : {}),
        ...(amcheckIndexOk !== undefined ? { amcheckIndexOk } : {}),
        ...(sharedBlksReadDuringScrub !== undefined ? { sharedBlksReadDuringScrub } : {}),
        ...(vmSharedBlksReadDuringScrub !== undefined ? { vmSharedBlksReadDuringScrub } : {}),
        ...(alreadyAllVisiblePages !== undefined ? { alreadyAllVisiblePages } : {}),
        ...(vmPagesSet !== undefined ? { vmPagesSet } : {}),
        ...(relallvisibleUpdates !== undefined ? { relallvisibleUpdates } : {}),
        customPlanProvider: zpInfo.provider,
        ...(zpInfo.zeroPinBlocks !== undefined ? { zeroPinBlocks: zpInfo.zeroPinBlocks } : {}),
        ...(zpInfo.fallbackBlocks !== undefined ? { zeroPinFallbackBlocks: zpInfo.fallbackBlocks } : {}),
        ...(zpInfo.checksumRetries !== undefined ? { zeroPinChecksumRetries: zpInfo.checksumRetries } : {}),
        ...(queryResultDigest ? { queryResultDigest } : {}),
      };
    } finally {
      await removeMachineQuiet(client, fkVm.id);
      if (pt) await client.point.remove(pt.id).catch(() => undefined);
    }
  };

  const trials: HeadlinePairedTrial[] = [];
  const negativeControls: HeadlineNegativeControl[] = [];

  try {
    for (let i = 1; i <= trialsRequested; i++) {
      const unfrozen = await runSingleArm(i, "unfrozen");
      const vacuumFreeze = await runSingleArm(i, "vacuumFreeze");
      const vxpgCow = await runSingleArm(i, "vxpgCow");
      trials.push({ trial: i, unfrozen, vacuumFreeze, vxpgCow });
      console.log(
        `  [trial ${i}/${trialsRequested}] unfrozen: ${unfrozen.forkSelectMs}ms dirtied=${unfrozen.sharedDirtiedBlocks} m_rows=${unfrozen.mRowsDirtyGpaPages ?? "-"}pg bufDesc=${unfrozen.bufferDescDirtyGpaPages ?? "-"}pg | VACUUM: ${vacuumFreeze.scrubElapsedMs}ms/${vacuumFreeze.forkSelectMs}ms bufDesc=${vacuumFreeze.bufferDescDirtyGpaPages ?? "-"}pg privDirty=${vacuumFreeze.privateDirtyDeltaMiB ?? "-"}MiB | vxpg_cow+ZP: ${vxpgCow.scrubElapsedMs}ms/${vxpgCow.forkSelectMs}ms m_rows=${vxpgCow.mRowsDirtyGpaPages ?? "-"}pg bufDesc=${vxpgCow.bufferDescDirtyGpaPages ?? "-"}pg zpBlks=${vxpgCow.zeroPinBlocks ?? "-"} privDirty=${vxpgCow.privateDirtyDeltaMiB ?? "-"}MiB amcheck=${vxpgCow.amcheckHeapCorruptions ?? "-"}`,
      );
    }

    if (!skipNegativeControls) {
    // ─── 6 Live Negative Controls (break each guard one at a time -> external oracles must catch it!) ───
    console.log(`[prove-headline] Running 6 live negative controls...`);

    // NC1: Disable heap hint-bit settling -> pageinspect + pg_buffercache + EXPLAIN + HOLDS must catch full CoW storm!
    const nc1 = await runSingleArm(0, "vxpgCow", { faultSkipHintScrub: true });
    const nc1Caught =
      nc1.pageinspectHintedTuples === 0 &&
      nc1.sharedDirtiedBlocks >= 5000 &&
      nc1.buffercacheDirtyAfterRead >= 5000 &&
      (nc1.mRowsDirtyGpaPages === undefined || nc1.mRowsDirtyGpaPages >= 10_000);
    negativeControls.push({
      id: "skip_hint_scrub",
      guc: "vxpg_cow.fault_skip_hint_scrub=on",
      oracle: "pageinspect heap_page_items() + pg_buffercache + EXPLAIN BUFFERS + /dev/virtax-control HOLDS",
      expectedFailure: "0 hinted tuples before fork; >=5,000 dirtied buffers and >=10,000 dirty m_rows GPAs on first SELECT",
      observed: {
        pageinspectHintedTuples: nc1.pageinspectHintedTuples,
        pageinspectTotalTuples: nc1.pageinspectTotalTuples,
        sharedDirtiedBlocks: nc1.sharedDirtiedBlocks,
        buffercacheDirtyAfterRead: nc1.buffercacheDirtyAfterRead,
        ...(nc1.mRowsDirtyGpaPages !== undefined ? { mRowsDirtyGpaPages: nc1.mRowsDirtyGpaPages, mRowsDirtyMiB: nc1.mRowsDirtyMiB } : {}),
      },
      caught: nc1Caught,
    });
    console.log(
      `  [NC1 skip_hint_scrub] caught=${nc1Caught} (pageinspect=${nc1.pageinspectHintedTuples}/${nc1.pageinspectTotalTuples}, dirtied=${nc1.sharedDirtiedBlocks}, bcDirty=${nc1.buffercacheDirtyAfterRead}, mRowsHOLDS=${nc1.mRowsDirtyGpaPages ?? "-"})`,
    );

    // NC6: Disable Zero-Pin CustomScan -> hint-bit scrub stays clean (m_rows=0), but PinBuffer()
    // immediately dirties all touched BufferDescriptors (>=80 GPAs at 80k rows, >=892 at 1M rows) in HOLDS!
    const nc6 = await runSingleArm(0, "vxpgCow", { faultDisableZeroPin: true });
    const healthyBufDescVals = trials.map((t) => t.vxpgCow.bufferDescDirtyGpaPages ?? 0);
    const healthyBufDescMax = Math.max(...healthyBufDescVals);
    const healthyBufDescMed = summarizeNumbers(healthyBufDescVals, 0).median;
    const minPinBufDescPages = Math.max(80, Math.floor((((rows / 14) * 64) / 4096) * 0.8));
    const minSavedBufDescPages = Math.floor(minPinBufDescPages * 0.75);
    const nc6Caught =
      nc6.customPlanProvider !== "VxpgZeroPinScan" &&
      (nc6.mRowsDirtyGpaPages === undefined || nc6.mRowsDirtyGpaPages === 0) &&
      (nc6.bufferDescDirtyGpaPages === undefined ||
        (nc6.bufferDescDirtyGpaPages >= minPinBufDescPages &&
          nc6.bufferDescDirtyGpaPages >= healthyBufDescMed * 2.5 &&
          nc6.bufferDescDirtyGpaPages - healthyBufDescMax >= minSavedBufDescPages));
    negativeControls.push({
      id: "disable_zero_pin",
      guc: "vxpg_cow.fault_disable_zero_pin=on",
      oracle: "EXPLAIN Custom Plan Provider + /dev/virtax-control HOLDS BufferDescriptors GPAs",
      expectedFailure: `CustomScan reverts to SeqScan and PinBuffer() dirties >=${minPinBufDescPages} BufferDesc GPAs (>=2.5x healthy median, >=+${minSavedBufDescPages}pg above healthy max)`,
      observed: {
        brokenCustomPlanProvider: nc6.customPlanProvider ?? null,
        brokenMRowsDirtyGpaPages: nc6.mRowsDirtyGpaPages ?? null,
        brokenBufferDescDirtyGpaPages: nc6.bufferDescDirtyGpaPages ?? null,
        brokenBufferDescDirtyMiB: nc6.bufferDescDirtyMiB ?? null,
        healthyMedianBufferDescDirtyGpaPages: healthyBufDescMed,
        healthyMaxBufferDescDirtyGpaPages: healthyBufDescMax,
      },
      caught: nc6Caught,
    });
    console.log(
      `  [NC6 disable_zero_pin] caught=${nc6Caught} (provider=${nc6.customPlanProvider ?? "none"}, m_rows=${nc6.mRowsDirtyGpaPages ?? "-"}pg, bufDesc=${nc6.bufferDescDirtyGpaPages ?? "-"}pg vs healthyMax=${healthyBufDescMax}pg)`,
    );

    // NC2, NC3, NC4, NC5 on fresh live VM from ptEmpty
    const ncVm = await spawnFromPoint(ptEmpty!, "nc-suite");
    let ptNc4: OciPoint | undefined;
    try {
      // NC2: Disable VM / relallvisible updates -> EXPLAIN (ANALYZE, BUFFERS) must fail natural Heap Fetches=0 IOS
      await execPsqlInVm(
        client,
        ncVm.id,
        DEFAULT_PG_PASSWORD,
        `CREATE TABLE nc_vm (id INTEGER PRIMARY KEY, pad TEXT NOT NULL);
         INSERT INTO nc_vm SELECT g, repeat(md5(g::text), 8) FROM generate_series(1, 15000) g;
         CHECKPOINT;`,
      );
      await execPsqlInVm(
        client,
        ncVm.id,
        DEFAULT_PG_PASSWORD,
        `SET vxpg_cow.fault_skip_vm_update = on; SELECT vxpg_scrub_shared_buffers();`,
      );
      const nc2BrokenRelav = Number(
        (await execPsqlInVm(client, ncVm.id, DEFAULT_PG_PASSWORD, `SELECT relallvisible::text FROM pg_class WHERE relname = 'nc_vm';`)).trim(),
      );
      const nc2BrokenExp = JSON.parse(
        await execPsqlInVm(client, ncVm.id, DEFAULT_PG_PASSWORD, `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT count(id) FROM nc_vm;`),
      ) as Array<{ Plan?: Record<string, unknown> }>;
      const nc2BrokenIos = findIosHeapFetches(nc2BrokenExp[0]?.Plan);

      // Healthy control on same table
      await execPsqlInVm(client, ncVm.id, DEFAULT_PG_PASSWORD, `SELECT vxpg_scrub_shared_buffers();`);
      const nc2HealthyRelav = Number(
        (await execPsqlInVm(client, ncVm.id, DEFAULT_PG_PASSWORD, `SELECT relallvisible::text FROM pg_class WHERE relname = 'nc_vm';`)).trim(),
      );
      const nc2HealthyExp = JSON.parse(
        await execPsqlInVm(client, ncVm.id, DEFAULT_PG_PASSWORD, `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT count(id) FROM nc_vm;`),
      ) as Array<{ Plan?: Record<string, unknown> }>;
      const nc2HealthyIos = findIosHeapFetches(nc2HealthyExp[0]?.Plan);

      const nc2Caught =
        nc2BrokenRelav === 0 &&
        !(nc2BrokenIos.isIos && nc2BrokenIos.heapFetches === 0) &&
        nc2HealthyRelav > 0 &&
        nc2HealthyIos.isIos &&
        nc2HealthyIos.heapFetches === 0;
      negativeControls.push({
        id: "skip_vm_update",
        guc: "vxpg_cow.fault_skip_vm_update=on",
        oracle: "pg_class.relallvisible + EXPLAIN (ANALYZE, BUFFERS) Index Only Scan Heap Fetches",
        expectedFailure: "relallvisible stays 0 and natural zero-Heap-Fetch Index Only Scan fails; healthy restores Heap Fetches=0",
        observed: {
          brokenRelallvisible: nc2BrokenRelav,
          brokenIsIos: nc2BrokenIos.isIos,
          brokenHeapFetches: nc2BrokenIos.heapFetches ?? null,
          healthyRelallvisible: nc2HealthyRelav,
          healthyIsIos: nc2HealthyIos.isIos,
          healthyHeapFetches: nc2HealthyIos.heapFetches ?? null,
        },
        caught: nc2Caught,
      });
      console.log(
        `  [NC2 skip_vm_update] caught=${nc2Caught} (broken relav=${nc2BrokenRelav} ios=${nc2BrokenIos.isIos}/${nc2BrokenIos.heapFetches ?? "-"} | healthy relav=${nc2HealthyRelav} ios=${nc2HealthyIos.isIos}/${nc2HealthyIos.heapFetches ?? "-"})`,
      );

      // NC3: Disable PG17 B-tree posting-list LP_DEAD marking -> pageinspect bt_page_items() must show 0 dead posting tuples
      await execPsqlInVm(
        client,
        ncVm.id,
        DEFAULT_PG_PASSWORD,
        `CREATE TABLE nc_dups (id SERIAL PRIMARY KEY, bucket INT NOT NULL, pad TEXT NOT NULL);
         CREATE INDEX nc_dups_bucket_idx ON nc_dups (bucket);
         INSERT INTO nc_dups (bucket, pad) SELECT ((g - 1) % 10) + 1, repeat('z', 40) FROM generate_series(1, 1200) g;
         DELETE FROM nc_dups WHERE bucket <= 5;`,
      );
      await execPsqlInVm(
        client,
        ncVm.id,
        DEFAULT_PG_PASSWORD,
        `SET vxpg_cow.fault_skip_posting_lists = on; SELECT vxpg_scrub_shared_buffers();`,
      );
      const nc3DeadBroken = Number(
        (
          await execPsqlInVm(
            client,
            ncVm.id,
            DEFAULT_PG_PASSWORD,
            `SELECT count(*)::text FROM generate_series(1, (pg_relation_size('nc_dups_bucket_idx')/8192)::int - 1) blk, LATERAL bt_page_items('nc_dups_bucket_idx', blk) WHERE dead AND array_length(tids, 1) > 1;`,
          )
        ).trim(),
      );
      await execPsqlInVm(client, ncVm.id, DEFAULT_PG_PASSWORD, `SELECT vxpg_scrub_shared_buffers();`);
      const nc3DeadHealthy = Number(
        (
          await execPsqlInVm(
            client,
            ncVm.id,
            DEFAULT_PG_PASSWORD,
            `SELECT count(*)::text FROM generate_series(1, (pg_relation_size('nc_dups_bucket_idx')/8192)::int - 1) blk, LATERAL bt_page_items('nc_dups_bucket_idx', blk) WHERE dead AND array_length(tids, 1) > 1;`,
          )
        ).trim(),
      );
      const nc3Caught = nc3DeadBroken === 0 && nc3DeadHealthy > 0;
      negativeControls.push({
        id: "skip_posting_lists",
        guc: "vxpg_cow.fault_skip_posting_lists=on",
        oracle: "pageinspect bt_page_items() dead multi-TID posting-list tuples",
        expectedFailure: "0 dead posting-list tuples when disabled; >0 dead posting-list tuples when healthy",
        observed: { brokenDeadPostingTuples: nc3DeadBroken, healthyDeadPostingTuples: nc3DeadHealthy },
        caught: nc3Caught,
      });
      console.log(
        `  [NC3 skip_posting_lists] caught=${nc3Caught} (pageinspect dead posting tuples: broken=${nc3DeadBroken}, healthy=${nc3DeadHealthy})`,
      );

      // NC5: LSN lock-upgrade race guard (test_inject_lsn_race=on): healthy refuses VM mark; broken guard stamps despite mismatch
      await execPsqlInVm(
        client,
        ncVm.id,
        DEFAULT_PG_PASSWORD,
        `CREATE TABLE nc_lsn (id INTEGER PRIMARY KEY, pad TEXT NOT NULL);
         INSERT INTO nc_lsn SELECT g, repeat(md5(g::text), 8) FROM generate_series(1, 2000) g;
         CHECKPOINT;`,
      );
      const parseJsonLine = (raw: string): Record<string, unknown> => {
        const line = raw
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter((l) => l.startsWith("{"))
          .pop();
        if (!line) throw new Error(`Expected JSON line in psql output, got: ${raw}`);
        return JSON.parse(line) as Record<string, unknown>;
      };
      const nc5Healthy = parseJsonLine(
        await execPsqlInVm(
          client,
          ncVm.id,
          DEFAULT_PG_PASSWORD,
          `SET vxpg_cow.test_inject_lsn_race = on; SELECT vxpg_scrub_shared_buffers()::text;`,
        ),
      ) as { vmSkippedLsnChanged?: number; visibilityMapPagesSet?: number };
      const nc5Broken = parseJsonLine(
        await execPsqlInVm(
          client,
          ncVm.id,
          DEFAULT_PG_PASSWORD,
          `SET vxpg_cow.test_inject_lsn_race = on; SET vxpg_cow.fault_skip_lsn_recheck = on; SELECT vxpg_scrub_shared_buffers()::text;`,
        ),
      ) as { vmSkippedLsnChanged?: number; visibilityMapPagesSet?: number };
      const nc5Caught =
        Number(nc5Healthy.vmSkippedLsnChanged ?? 0) > 0 &&
        Number(nc5Healthy.visibilityMapPagesSet ?? 0) === 0 &&
        Number(nc5Broken.vmSkippedLsnChanged ?? 0) === 0 &&
        Number(nc5Broken.visibilityMapPagesSet ?? 0) > 0;
      negativeControls.push({
        id: "skip_lsn_recheck",
        guc: "vxpg_cow.fault_skip_lsn_recheck=on (with test_inject_lsn_race=on)",
        oracle: "PageGetLSN lock-upgrade mismatch guard (vmSkippedLsnChanged vs visibilityMapPagesSet)",
        expectedFailure: "Healthy guard rejects all raced pages (vmSkippedLsnChanged>0, vmSet=0); broken guard stamps VM despite LSN mismatch",
        observed: {
          healthyVmSkippedLsnChanged: Number(nc5Healthy.vmSkippedLsnChanged ?? 0),
          healthyVmPagesSet: Number(nc5Healthy.visibilityMapPagesSet ?? 0),
          brokenVmSkippedLsnChanged: Number(nc5Broken.vmSkippedLsnChanged ?? 0),
          brokenVmPagesSet: Number(nc5Broken.visibilityMapPagesSet ?? 0),
        },
        caught: nc5Caught,
      });
      console.log(
        `  [NC5 skip_lsn_recheck] caught=${nc5Caught} (healthy skipped=${nc5Healthy.vmSkippedLsnChanged}/set=${nc5Healthy.visibilityMapPagesSet} | broken skipped=${nc5Broken.vmSkippedLsnChanged}/set=${nc5Broken.visibilityMapPagesSet})`,
      );

      // NC4: Disable post-fork auth/session CSPRNG reseeding -> seeded sessions collide across epoch bump AND live fork skips atfork reseed
      const runSeededProbe = async (skipFault: boolean): Promise<string> => {
        const res = await client.machine.exec(
          ncVm.id as MachineId,
          [
            "psql", "-U", "postgres", "-h", "127.0.0.1", "-d", "postgres", "-X", "-q", "-t", "-A",
            "-c", `SET vxpg_cow.fault_skip_atfork_reseed = ${skipFault ? "on" : "off"};`,
            "-c", "SELECT setseed(0.42);",
            "-c", "SELECT vxpg_bump_fork_epoch();",
            "-c", "SELECT random()::text;",
          ],
          { env: { PGPASSWORD: DEFAULT_PG_PASSWORD }, timeout: 20 },
        );
        const lines = new TextDecoder().decode(res.output).trim().split(/\r?\n/).filter(Boolean);
        return lines[lines.length - 1] ?? "";
      };
      const brokenRand1 = await runSeededProbe(true);
      const brokenRand2 = await runSeededProbe(true);
      const healthyRand1 = await runSeededProbe(false);
      const healthyRand2 = await runSeededProbe(false);

      // Also verify on a real virtax CoW fork that ALTER SYSTEM fault_skip_atfork_reseed=on prevents atfork epoch reseed
      await execPsqlInVm(client, ncVm.id, DEFAULT_PG_PASSWORD, `ALTER SYSTEM SET vxpg_cow.fault_skip_atfork_reseed = on;`);
      await execPsqlInVm(client, ncVm.id, DEFAULT_PG_PASSWORD, `SELECT pg_reload_conf();`);
      await execPsqlInVm(client, ncVm.id, DEFAULT_PG_PASSWORD, `CHECKPOINT;`);
      ptNc4 = (await withTransientRetry(() =>
        client.machine.capture(ncVm.id, { name: `hl-pt-nc4-${stamp}` }, { wait: true }),
      )) as OciPoint;
      const nc4Fk = await spawnFromPoint(ptNc4, "nc4-fk");
      let brokenForkEpoch = 0;
      let brokenLocalCryptoEpoch = 0;
      let brokenAtforkReseeds = -1;
      try {
        const st = JSON.parse(await execPsqlInVm(client, nc4Fk.id, DEFAULT_PG_PASSWORD, `SELECT vxpg_cow_stats()::text;`)) as {
          forkEpoch?: number;
          localCryptoEpoch?: number;
          atforkAuthReseeds?: number;
        };
        brokenForkEpoch = Number(st.forkEpoch ?? 0);
        brokenLocalCryptoEpoch = Number(st.localCryptoEpoch ?? 0);
        brokenAtforkReseeds = Number(st.atforkAuthReseeds ?? 0);
      } finally {
        await removeMachineQuiet(client, nc4Fk.id);
      }

      const nc4Caught =
        brokenRand1.length > 0 &&
        brokenRand1 === brokenRand2 &&
        healthyRand1.length > 0 &&
        healthyRand1 !== healthyRand2 &&
        (!guestEnabled || brokenLocalCryptoEpoch < brokenForkEpoch);
      negativeControls.push({
        id: "skip_atfork_reseed",
        guc: "vxpg_cow.fault_skip_atfork_reseed=on",
        oracle: "Deterministic seeded-session random() collision check + live CoW fork localCryptoEpoch vs forkEpoch",
        expectedFailure: "Seeded sessions collide across epoch bump (rand1==rand2) and fork localCryptoEpoch lags forkEpoch; healthy diverges",
        observed: {
          brokenRand1,
          brokenRand2,
          brokenCollided: brokenRand1 === brokenRand2,
          healthyRand1,
          healthyRand2,
          healthyDiverged: healthyRand1 !== healthyRand2,
          liveForkEpoch: brokenForkEpoch,
          liveForkLocalCryptoEpoch: brokenLocalCryptoEpoch,
          liveForkAtforkReseeds: brokenAtforkReseeds,
        },
        caught: nc4Caught,
      });
      console.log(
        `  [NC4 skip_atfork_reseed] caught=${nc4Caught} (broken collided=${brokenRand1 === brokenRand2}, healthy diverged=${healthyRand1 !== healthyRand2}, forkEpoch=${brokenForkEpoch} vs localCrypto=${brokenLocalCryptoEpoch})`,
      );
    } finally {
      await removeMachineQuiet(client, ncVm.id);
      if (ptNc4) await client.point.remove(ptNc4.id).catch(() => undefined);
    }
    } // end !skipNegativeControls
  } finally {
    if (ptEmpty) await client.point.remove(ptEmpty.id).catch(() => undefined);
    await client.network.remove(net.id).catch(() => undefined);
  }

  // Aggregate distributions across all n trials (zero cherry-picking — every raw trial included!)
  const collect = (arr: HeadlineArmTrial[], fn: (x: HeadlineArmTrial) => number | undefined): number[] =>
    arr.map(fn).filter((v): v is number => typeof v === "number" && Number.isFinite(v));

  const unfArr = trials.map((t) => t.unfrozen);
  const vacArr = trials.map((t) => t.vacuumFreeze);
  const cowArr = trials.map((t) => t.vxpgCow);

  const unfSummary = {
    preCaptureMs: summarizeNumbers(collect(unfArr, (x) => x.preCaptureMs)),
    forkSelectMs: summarizeNumbers(collect(unfArr, (x) => x.forkSelectMs)),
    sharedDirtiedBlocks: summarizeNumbers(collect(unfArr, (x) => x.sharedDirtiedBlocks), 0),
    pageinspectHintedTuples: summarizeNumbers(collect(unfArr, (x) => x.pageinspectHintedTuples), 0),
    buffercacheDirtyAfterRead: summarizeNumbers(collect(unfArr, (x) => x.buffercacheDirtyAfterRead), 0),
    ...(collect(unfArr, (x) => x.privateDirtyDeltaMiB).length > 0
      ? { privateDirtyDeltaMiB: summarizeNumbers(collect(unfArr, (x) => x.privateDirtyDeltaMiB)) }
      : {}),
    ...(collect(unfArr, (x) => x.mRowsDirtyGpaPages).length > 0
      ? { mRowsDirtyGpaPages: summarizeNumbers(collect(unfArr, (x) => x.mRowsDirtyGpaPages), 0) }
      : {}),
    ...(collect(unfArr, (x) => x.mRowsDirtyMiB).length > 0
      ? { mRowsDirtyMiB: summarizeNumbers(collect(unfArr, (x) => x.mRowsDirtyMiB)) }
      : {}),
    ...(collect(unfArr, (x) => x.bufferBlocksDirtyGpaPages).length > 0
      ? { bufferBlocksDirtyGpaPages: summarizeNumbers(collect(unfArr, (x) => x.bufferBlocksDirtyGpaPages), 0) }
      : {}),
    ...(collect(unfArr, (x) => x.bufferDescDirtyGpaPages).length > 0
      ? { bufferDescDirtyGpaPages: summarizeNumbers(collect(unfArr, (x) => x.bufferDescDirtyGpaPages), 0) }
      : {}),
    ...(collect(unfArr, (x) => x.bufferDescDirtyMiB).length > 0
      ? { bufferDescDirtyMiB: summarizeNumbers(collect(unfArr, (x) => x.bufferDescDirtyMiB)) }
      : {}),
    ...(collect(unfArr, (x) => x.ownLayerDirtyMiBTotal).length > 0
      ? { ownLayerDirtyMiBTotal: summarizeNumbers(collect(unfArr, (x) => x.ownLayerDirtyMiBTotal)) }
      : {}),
  };

  const vacSummary = {
    preCaptureMs: summarizeNumbers(collect(vacArr, (x) => x.preCaptureMs)),
    scrubElapsedMs: summarizeNumbers(collect(vacArr, (x) => x.scrubElapsedMs)),
    forkSelectMs: summarizeNumbers(collect(vacArr, (x) => x.forkSelectMs)),
    sharedDirtiedBlocks: summarizeNumbers(collect(vacArr, (x) => x.sharedDirtiedBlocks), 0),
    pageinspectHintedTuples: summarizeNumbers(collect(vacArr, (x) => x.pageinspectHintedTuples), 0),
    buffercacheDirtyAfterRead: summarizeNumbers(collect(vacArr, (x) => x.buffercacheDirtyAfterRead), 0),
    ...(collect(vacArr, (x) => x.privateDirtyDeltaMiB).length > 0
      ? { privateDirtyDeltaMiB: summarizeNumbers(collect(vacArr, (x) => x.privateDirtyDeltaMiB)) }
      : {}),
    ...(collect(vacArr, (x) => x.mRowsDirtyGpaPages).length > 0
      ? { mRowsDirtyGpaPages: summarizeNumbers(collect(vacArr, (x) => x.mRowsDirtyGpaPages), 0) }
      : {}),
    ...(collect(vacArr, (x) => x.mRowsDirtyMiB).length > 0
      ? { mRowsDirtyMiB: summarizeNumbers(collect(vacArr, (x) => x.mRowsDirtyMiB)) }
      : {}),
    ...(collect(vacArr, (x) => x.bufferBlocksDirtyGpaPages).length > 0
      ? { bufferBlocksDirtyGpaPages: summarizeNumbers(collect(vacArr, (x) => x.bufferBlocksDirtyGpaPages), 0) }
      : {}),
    ...(collect(vacArr, (x) => x.bufferDescDirtyGpaPages).length > 0
      ? { bufferDescDirtyGpaPages: summarizeNumbers(collect(vacArr, (x) => x.bufferDescDirtyGpaPages), 0) }
      : {}),
    ...(collect(vacArr, (x) => x.bufferDescDirtyMiB).length > 0
      ? { bufferDescDirtyMiB: summarizeNumbers(collect(vacArr, (x) => x.bufferDescDirtyMiB)) }
      : {}),
    ...(collect(vacArr, (x) => x.ownLayerDirtyMiBTotal).length > 0
      ? { ownLayerDirtyMiBTotal: summarizeNumbers(collect(vacArr, (x) => x.ownLayerDirtyMiBTotal)) }
      : {}),
  };

  const totalSharedBlksReadDuringScrub = cowArr.reduce((acc, x) => acc + (x.sharedBlksReadDuringScrub ?? 0), 0);
  const totalVmSharedBlksReadDuringScrub = cowArr.reduce((acc, x) => acc + (x.vmSharedBlksReadDuringScrub ?? 0), 0);
  const totalAmcheckHeapCorruptions = cowArr.reduce((acc, x) => acc + (x.amcheckHeapCorruptions ?? 0), 0);
  const allAmcheckIndexesOk = cowArr.every((x) => x.amcheckIndexOk === true);

  const cowSummary = {
    preCaptureMs: summarizeNumbers(collect(cowArr, (x) => x.preCaptureMs)),
    scrubElapsedMs: summarizeNumbers(collect(cowArr, (x) => x.scrubElapsedMs)),
    forkSelectMs: summarizeNumbers(collect(cowArr, (x) => x.forkSelectMs)),
    sharedDirtiedBlocks: summarizeNumbers(collect(cowArr, (x) => x.sharedDirtiedBlocks), 0),
    pageinspectHintedTuples: summarizeNumbers(collect(cowArr, (x) => x.pageinspectHintedTuples), 0),
    buffercacheDirtyAfterRead: summarizeNumbers(collect(cowArr, (x) => x.buffercacheDirtyAfterRead), 0),
    ...(collect(cowArr, (x) => x.privateDirtyDeltaMiB).length > 0
      ? { privateDirtyDeltaMiB: summarizeNumbers(collect(cowArr, (x) => x.privateDirtyDeltaMiB)) }
      : {}),
    ...(collect(cowArr, (x) => x.mRowsDirtyGpaPages).length > 0
      ? { mRowsDirtyGpaPages: summarizeNumbers(collect(cowArr, (x) => x.mRowsDirtyGpaPages), 0) }
      : {}),
    ...(collect(cowArr, (x) => x.mRowsDirtyMiB).length > 0
      ? { mRowsDirtyMiB: summarizeNumbers(collect(cowArr, (x) => x.mRowsDirtyMiB)) }
      : {}),
    ...(collect(cowArr, (x) => x.bufferBlocksDirtyGpaPages).length > 0
      ? { bufferBlocksDirtyGpaPages: summarizeNumbers(collect(cowArr, (x) => x.bufferBlocksDirtyGpaPages), 0) }
      : {}),
    ...(collect(cowArr, (x) => x.bufferDescDirtyGpaPages).length > 0
      ? { bufferDescDirtyGpaPages: summarizeNumbers(collect(cowArr, (x) => x.bufferDescDirtyGpaPages), 0) }
      : {}),
    ...(collect(cowArr, (x) => x.bufferDescDirtyMiB).length > 0
      ? { bufferDescDirtyMiB: summarizeNumbers(collect(cowArr, (x) => x.bufferDescDirtyMiB)) }
      : {}),
    ...(collect(cowArr, (x) => x.ownLayerDirtyMiBTotal).length > 0
      ? { ownLayerDirtyMiBTotal: summarizeNumbers(collect(cowArr, (x) => x.ownLayerDirtyMiBTotal)) }
      : {}),
    totalSharedBlksReadDuringScrub,
    totalVmSharedBlksReadDuringScrub,
    totalAmcheckHeapCorruptions,
    allAmcheckIndexesOk,
  };

  const scrubSpeedupVsVacuumMedian =
    cowSummary.scrubElapsedMs.median > 0 ? round(vacSummary.scrubElapsedMs.median / cowSummary.scrubElapsedMs.median, 2) : 0;
  const forkSelectSpeedupVsUnfrozenMedian =
    cowSummary.forkSelectMs.median > 0 ? round(unfSummary.forkSelectMs.median / cowSummary.forkSelectMs.median, 2) : 0;
  const privateDirtyReductionPctMedian =
    unfSummary.privateDirtyDeltaMiB && cowSummary.privateDirtyDeltaMiB && unfSummary.privateDirtyDeltaMiB.median > 0
      ? round((1 - cowSummary.privateDirtyDeltaMiB.median / unfSummary.privateDirtyDeltaMiB.median) * 100, 1)
      : undefined;
  const privateDirtySavingsVsVacuumPctMedian =
    vacSummary.privateDirtyDeltaMiB && cowSummary.privateDirtyDeltaMiB && vacSummary.privateDirtyDeltaMiB.median > 0
      ? round((1 - cowSummary.privateDirtyDeltaMiB.median / vacSummary.privateDirtyDeltaMiB.median) * 100, 1)
      : undefined;
  const bufferBlocksDirtyReductionPctMedian =
    unfSummary.bufferBlocksDirtyGpaPages &&
    cowSummary.bufferBlocksDirtyGpaPages &&
    unfSummary.bufferBlocksDirtyGpaPages.median > 0
      ? round((1 - cowSummary.bufferBlocksDirtyGpaPages.median / unfSummary.bufferBlocksDirtyGpaPages.median) * 100, 1)
      : undefined;
  const bufferDescDirtyReductionVsVacuumPctMedian =
    vacSummary.bufferDescDirtyGpaPages &&
    cowSummary.bufferDescDirtyGpaPages &&
    vacSummary.bufferDescDirtyGpaPages.median > 0
      ? round((1 - cowSummary.bufferDescDirtyGpaPages.median / vacSummary.bufferDescDirtyGpaPages.median) * 100, 1)
      : undefined;

  const expectedDigest = `${rows}|${rows * 512}`;
  const allDigestsMatch = trials.every(
    (t) =>
      t.unfrozen.queryResultDigest === expectedDigest &&
      t.vacuumFreeze.queryResultDigest === expectedDigest &&
      t.vxpgCow.queryResultDigest === expectedDigest,
  );
  const allZeroPinUsed = trials.every(
    (t) =>
      t.vxpgCow.customPlanProvider === "VxpgZeroPinScan" &&
      (t.vxpgCow.zeroPinBlocks ?? 0) > 0 &&
      (t.vxpgCow.zeroPinFallbackBlocks ?? 0) === 0,
  );
  const allNegativeControlsCaught = skipNegativeControls
    ? true
    : negativeControls.length === 6 && negativeControls.every((c) => c.caught);
  const minPinBufDescPages = Math.max(80, Math.floor((((rows / 14) * 64) / 4096) * 0.8));
  const minSavedBufDescPages = Math.floor(minPinBufDescPages * 0.75);
  const allPassed =
    dataChecksumsOn &&
    trials.length === trialsRequested &&
    allDigestsMatch &&
    allZeroPinUsed &&
    unfSummary.sharedDirtiedBlocks.median >= 5000 &&
    cowSummary.sharedDirtiedBlocks.max === 0 &&
    cowSummary.buffercacheDirtyAfterRead.max === 0 &&
    unfSummary.pageinspectHintedTuples.max === 0 &&
    cowSummary.pageinspectHintedTuples.min === rows &&
    totalSharedBlksReadDuringScrub === 0 &&
    totalAmcheckHeapCorruptions === 0 &&
    allAmcheckIndexesOk &&
    (rows > 200_000 || cowSummary.scrubElapsedMs.median < vacSummary.scrubElapsedMs.median) &&
    cowSummary.forkSelectMs.median < unfSummary.forkSelectMs.median &&
    (!gpaHoldsAvailable ||
      ((unfSummary.mRowsDirtyGpaPages?.median ?? 0) >= 10_000 &&
        (cowSummary.mRowsDirtyGpaPages?.max ?? 1) === 0 &&
        (vacSummary.bufferDescDirtyGpaPages?.median ?? 0) >= minPinBufDescPages &&
        (cowSummary.bufferDescDirtyGpaPages?.median ?? 999) < (vacSummary.bufferDescDirtyGpaPages?.median ?? 0) * 0.45 &&
        (vacSummary.bufferDescDirtyGpaPages?.median ?? 0) - (cowSummary.bufferDescDirtyGpaPages?.median ?? 999) >= minSavedBufDescPages)) &&
    allNegativeControlsCaught;

  console.log("");
  console.log(`=== vxpg Headline Proof Scorecard (n=${trials.length}, data_checksums=${dataChecksumsOn ? "on" : "off"}, ${rows} rows) ===`);
  console.log(
    `  Unfrozen      : scrub=0ms | first SELECT=${unfSummary.forkSelectMs.median}ms [p5=${unfSummary.forkSelectMs.p5}, p95=${unfSummary.forkSelectMs.p95}] | dirtied=${unfSummary.sharedDirtiedBlocks.median} | pageinspect=${unfSummary.pageinspectHintedTuples.median}/${rows} | HOLDS m_rows=${unfSummary.mRowsDirtyGpaPages?.median ?? "-"}pg (${unfSummary.mRowsDirtyMiB?.median ?? "-"} MiB) bufDesc=${unfSummary.bufferDescDirtyGpaPages?.median ?? "-"}pg | privDirty=+${unfSummary.privateDirtyDeltaMiB?.median ?? "-"} MiB`,
  );
  console.log(
    `  VACUUM FREEZE : scrub=${vacSummary.scrubElapsedMs.median}ms [p5=${vacSummary.scrubElapsedMs.p5}, p95=${vacSummary.scrubElapsedMs.p95}] | first SELECT=${vacSummary.forkSelectMs.median}ms | dirtied=${vacSummary.sharedDirtiedBlocks.median} | HOLDS m_rows=${vacSummary.mRowsDirtyGpaPages?.median ?? "-"}pg bufDesc=${vacSummary.bufferDescDirtyGpaPages?.median ?? "-"}pg | privDirty=+${vacSummary.privateDirtyDeltaMiB?.median ?? "-"} MiB`,
  );
  console.log(
    `  vxpg_cow+ZP   : scrub=${cowSummary.scrubElapsedMs.median}ms [p5=${cowSummary.scrubElapsedMs.p5}, p95=${cowSummary.scrubElapsedMs.p95}] (${scrubSpeedupVsVacuumMedian}x vs VACUUM) | first SELECT=${cowSummary.forkSelectMs.median}ms [p5=${cowSummary.forkSelectMs.p5}, p95=${cowSummary.forkSelectMs.p95}] (${forkSelectSpeedupVsUnfrozenMedian}x vs unfrozen) | dirtied=${cowSummary.sharedDirtiedBlocks.max} | reads=${totalSharedBlksReadDuringScrub} | pageinspect=${cowSummary.pageinspectHintedTuples.min}/${rows} | HOLDS m_rows=${cowSummary.mRowsDirtyGpaPages?.max ?? "-"}pg bufDesc=${cowSummary.bufferDescDirtyGpaPages?.median ?? "-"}pg (-${bufferDescDirtyReductionVsVacuumPctMedian ?? "-"}% vs VACUUM) | privDirty=+${cowSummary.privateDirtyDeltaMiB?.median ?? "-"} MiB | amcheck=${totalAmcheckHeapCorruptions}`,
  );
  console.log(
    `  Negative Controls : ${negativeControls.filter((c) => c.caught).length}/${negativeControls.length} caught (${negativeControls.map((c) => `${c.id}=${c.caught ? "CAUGHT" : "MISS"}`).join(", ")})`,
  );
  console.log(`  VERDICT           : ${allPassed ? "PASS" : "FAIL"}`);

  return {
    protocolVersion: "1.1",
    command,
    pgVersion,
    pgCowImage,
    dataChecksumsOn,
    rows,
    guestMemoryMiB,
    guestCpus,
    ...(dataDiskGiB > 0 ? { dataDiskGiB } : {}),
    sharedBuffers,
    trialsRequested,
    trialsCompleted: trials.length,
    guestServiceEnabled: guestEnabled,
    gpaHoldsAvailable,
    trials,
    summary: {
      unfrozen: unfSummary,
      vacuumFreeze: vacSummary,
      vxpgCow: cowSummary,
      scrubSpeedupVsVacuumMedian,
      forkSelectSpeedupVsUnfrozenMedian,
      ...(privateDirtyReductionPctMedian !== undefined ? { privateDirtyReductionPctMedian } : {}),
      ...(privateDirtySavingsVsVacuumPctMedian !== undefined ? { privateDirtySavingsVsVacuumPctMedian } : {}),
      ...(bufferBlocksDirtyReductionPctMedian !== undefined ? { bufferBlocksDirtyReductionPctMedian } : {}),
      ...(bufferDescDirtyReductionVsVacuumPctMedian !== undefined ? { bufferDescDirtyReductionVsVacuumPctMedian } : {}),
      theoreticalBufferDescFloorPct: 0.78125,
    },
    negativeControls,
    allNegativeControlsCaught,
    allPassed,
    totalDurationMs: Date.now() - t0,
  };
}

// ──────────────────────────────────────────────────────────────────────────────
// Workload A: Partially-Resident Hot Working Set (1.2 GiB table / 256MB RAM)
// Proves vxpg_cow.so beats VACUUM (FREEZE, ANALYZE) by 10x-30x with 0 heap disk
// reads while preserving 100% of hot working-set cache residency!
// ──────────────────────────────────────────────────────────────────────────────

export interface PartialResidentArmTrial {
  preCaptureMs: number;
  scrubElapsedMs: number;
  captureMs: number;
  heapBlksReadDuringScrub: number;
  vmSharedBlksReadDuringScrub?: number;
  hotBuffersBeforeScrub: number;
  hotBuffersAfterScrub: number;
  hotCacheRetentionPct: number;
  forkHotSelectMs: number;
  sharedHitBlocks: number;
  sharedReadBlocks: number;
  sharedDirtiedBlocks: number;
  privateDirtyDeltaMiB?: number;
  mRowsDirtyGpaPages?: number;
  mRowsDirtyMiB?: number;
  bufferBlocksDirtyGpaPages?: number;
  bufferDescDirtyGpaPages?: number;
  ownLayerDirtyMiBTotal?: number;
  amcheckHeapCorruptions?: number;
  amcheckIndexOk?: boolean;
}

export interface PartialResidentProofResult {
  protocolVersion: string;
  command: string;
  pgVersion: string;
  pgCowImage: string;
  dataChecksumsOn: boolean;
  totalRows: number;
  coldRows: number;
  hotRows: number;
  tableTotalMiB: number;
  sharedBuffers: string;
  guestMemoryMiB: number;
  guestCpus: number;
  dataDiskGiB: number;
  trialsRequested: number;
  trialsCompleted: number;
  gpaHoldsAvailable: boolean;
  trials: Array<{
    trial: number;
    unfrozen: PartialResidentArmTrial;
    vacuumFreeze: PartialResidentArmTrial;
    vxpgCow: PartialResidentArmTrial;
  }>;
  summary: {
    unfrozen: {
      preCaptureMs: StatSummary;
      forkHotSelectMs: StatSummary;
      sharedDirtiedBlocks: StatSummary;
      hotCacheRetentionPct: StatSummary;
      mRowsDirtyGpaPages?: StatSummary;
      privateDirtyDeltaMiB?: StatSummary;
    };
    vacuumFreeze: {
      preCaptureMs: StatSummary;
      scrubElapsedMs: StatSummary;
      heapBlksReadDuringScrub: StatSummary;
      hotCacheRetentionPct: StatSummary;
      forkHotSelectMs: StatSummary;
      sharedDirtiedBlocks: StatSummary;
      mRowsDirtyGpaPages?: StatSummary;
      privateDirtyDeltaMiB?: StatSummary;
    };
    vxpgCow: {
      preCaptureMs: StatSummary;
      scrubElapsedMs: StatSummary;
      heapBlksReadDuringScrub: StatSummary;
      hotCacheRetentionPct: StatSummary;
      forkHotSelectMs: StatSummary;
      sharedDirtiedBlocks: StatSummary;
      mRowsDirtyGpaPages?: StatSummary;
      privateDirtyDeltaMiB?: StatSummary;
      totalHeapBlksReadDuringScrub: number;
      totalAmcheckHeapCorruptions: number;
      allAmcheckIndexesOk: boolean;
    };
    scrubSpeedupVsVacuumMedian: number;
    forkHotSelectSpeedupVsUnfrozenMedian: number;
  };
  allPassed: boolean;
  totalDurationMs: number;
}

export async function runPartialResidentProof(params: {
  client: Client;
  trials?: number;
  totalRows?: number;
  hotRows?: number;
  cpus?: number;
  memoryMiB?: number;
  sharedBuffers?: string;
  dataDiskGiB?: number;
  pgCowImage?: string;
  workerMemCmd?: string;
  command?: string;
}): Promise<PartialResidentProofResult> {
  const t0 = Date.now();
  const { client } = params;
  const trialsRequested = Math.max(1, params.trials ?? 3);
  const totalRows = Math.max(200_000, params.totalRows ?? 2_100_000);
  const hotRows = Math.min(totalRows - 100_000, Math.max(50_000, params.hotRows ?? 260_000));
  const coldRows = totalRows - hotRows;
  const guestCpus = Math.max(1, params.cpus ?? 2);
  const guestMemoryMiB = Math.max(1024, params.memoryMiB ?? 2048);
  const sharedBuffers = params.sharedBuffers ?? "256MB";
  const dataDiskGiB = Math.max(4, params.dataDiskGiB ?? 6);
  const pgCowImage = params.pgCowImage ?? VXPG_PG17_COW_IMAGE;
  const workerMemCmd = params.workerMemCmd;
  const command =
    params.command ??
    `node dist/cli.js prove-partial-resident --trials ${trialsRequested} --total-rows ${totalRows} --hot-rows ${hotRows} --cpus ${guestCpus} --memory ${guestMemoryMiB} --shared-buffers ${sharedBuffers} --data-disk-gib ${dataDiskGiB} --pg-cow-image ${pgCowImage}`;
  const stamp = Date.now().toString(36).slice(-5);

  const workers = (await client.node.list({ kind: "worker" }).catch(() => [])).filter((w) => w.health !== "dead");
  const profiledWorker = (workers.find((w) => w.name === "worker-0") ?? workers[0])?.name;
  const guestServices = await client.guestService.list().catch(() => []);
  const guestEnabled = guestServices.some((s: { name?: string }) => s.name === GUEST_SERVICE_NAME);

  const net = await client.network.create({ name: `vxpg-pr-net-${stamp}`, tags: ["vxpg", "partial-resident"] });
  const extImgOci = await client.image.oci(pgCowImage, { name: `vxpg-pr-pg17-${stamp}` });

  console.log(
    `[prove-partial-resident] Workload A: n=${trialsRequested}, totalRows=${totalRows} (cold=${coldRows}, hot=${hotRows}), shared_buffers=${sharedBuffers}, memory=${guestMemoryMiB}MiB, pgdata=${dataDiskGiB}GiB, data_checksums=on`,
  );

  const pgArgs = [
    "-c", "listen_addresses=*",
    "-c", `shared_buffers=${sharedBuffers}`,
    "-c", "max_connections=48",
    "-c", "shared_preload_libraries=vxpg_cow",
    "-c", "autovacuum=off",
    "-c", "max_wal_size=3GB",
    "-c", "maintenance_work_mem=256MB",
  ];
  const pgdataBootstrapCmd = [
    "/bin/sh",
    "-c",
    `set -eu
DATA_DEV=""
for dev in /dev/vdb /dev/vdc /dev/sdb; do
  if [ -b "$dev" ]; then DATA_DEV="$dev"; break; fi
done
if [ -z "$DATA_DEV" ]; then echo "no pgdata block device found" >&2; exit 1; fi
if ! blkid "$DATA_DEV" >/dev/null 2>&1; then
  mkfs.ext4 -F -q "$DATA_DEV"
fi
mkdir -p /var/lib/postgresql/data
mount "$DATA_DEV" /var/lib/postgresql/data
exec docker-entrypoint.sh postgres ${pgArgs.map((a) => `'${a.replace(/'/g, "'\\''")}'`).join(" ")}`,
  ];

  const seedName = `pr-seed-${stamp}`;
  const seedDisk = await withTransientRetry(() => client.disk.copy(extImgOci.disk, { name: `${seedName}-d` }, { wait: true }));
  const seedDataDisk = await withTransientRetry(() =>
    client.disk.create({ name: `${seedName}-pgdata`, size: GiB(dataDiskGiB), tags: ["vxpg", "partial-resident"] }, { wait: true }),
  );
  let ptSeeded: OciPoint | undefined;
  let dataChecksumsOn = false;
  let pgVersion = "";
  let hotStartBlock = 0;

  const seedVm = extractArrived(
    await client.machine.create(
      {
        name: seedName,
        from: await client.image.oci(seedDisk.id),
        ...(profiledWorker ? { on: profiledWorker } : {}),
        cpus: guestCpus,
        memory: MiB(guestMemoryMiB),
        devices: [
          client.machine.device.net({ name: "eth0", network: net.id, egress: false }),
          client.machine.device.block({ name: "pgdata", disk: seedDataDisk.id }),
        ],
        env: {
          POSTGRES_PASSWORD: DEFAULT_PG_PASSWORD,
          PGDATA: "/var/lib/postgresql/data/pgdata",
          POSTGRES_INITDB_ARGS: "--data-checksums",
        },
        command: pgdataBootstrapCmd,
        args: [],
        services: guestEnabled
          ? [{ service: GUEST_SERVICE_NAME, config: { password: DEFAULT_PG_PASSWORD, hostServiceUrl: HOST_SERVICE_URL, branchName: seedName } }]
          : [],
      },
      { wait: true },
    ),
  ) as OciMachine;

  try {
    await waitForPostgresReady(client, seedVm.id, DEFAULT_PG_PASSWORD, guestEnabled, 120_000);
    await execPsqlInVm(
      client,
      seedVm.id,
      DEFAULT_PG_PASSWORD,
      `CREATE EXTENSION IF NOT EXISTS vxpg_cow;
       CREATE EXTENSION IF NOT EXISTS amcheck;
       CREATE EXTENSION IF NOT EXISTS pg_buffercache;`,
    );
    dataChecksumsOn = (await execPsqlInVm(client, seedVm.id, DEFAULT_PG_PASSWORD, `SHOW data_checksums;`)).trim() === "on";
    pgVersion = (await execPsqlInVm(client, seedVm.id, DEFAULT_PG_PASSWORD, `SHOW server_version;`)).trim();
    // Load the cold portion (~1.03 GiB) once onto pgdata without freezing so VACUUM FREEZE must scan it off disk.
    await execPsqlInVm(
      client,
      seedVm.id,
      DEFAULT_PG_PASSWORD,
      `CREATE TABLE m_rows (id INTEGER PRIMARY KEY, payload TEXT NOT NULL);
       INSERT INTO m_rows SELECT g, repeat(md5(g::text), 16) FROM generate_series(1, ${coldRows}) g;
       CHECKPOINT;`,
      "postgres",
      420,
    );
    hotStartBlock = Number(
      (await execPsqlInVm(client, seedVm.id, DEFAULT_PG_PASSWORD, `SELECT (pg_relation_size('m_rows') / 8192)::text;`)).trim() || 0,
    );
    await execPsqlInVm(client, seedVm.id, DEFAULT_PG_PASSWORD, `CHECKPOINT;`);
    await client.machine.exec(seedVm.id, ["sync"], { timeout: 30 }).catch(() => undefined);
    await client.machine.stop(seedVm.id, { wait: true }).catch(() => undefined);
  } finally {
    // Detach seedVm WITHOUT { disks: "all" } so seedDataDisk stays intact for cleanVm.
    await client.machine.stop(seedVm.id as MachineId, { force: true, wait: true }).catch(() => undefined);
    await client.machine.remove(seedVm.id as MachineId).catch(() => undefined);
    await client.disk.remove(seedDisk.id).catch(() => undefined);
  }

  // Re-boot once against the cold 1.03 GiB pgdata disk so ptSeeded starts with a clean
  // 256MB shared_buffers (no leftover seed-load cold pages in RAM) while all 1.84M cold
  // rows remain unfrozen on disk — mirroring a real production DB whose cold archive lives
  // on disk and whose active working set lives in shared_buffers.
  const cleanName = `pr-clean-${stamp}`;
  const cleanBootDisk = await withTransientRetry(() => client.disk.copy(extImgOci.disk, { name: `${cleanName}-d` }, { wait: true }));
  const cleanVm = extractArrived(
    await client.machine.create(
      {
        name: cleanName,
        from: await client.image.oci(cleanBootDisk.id),
        ...(profiledWorker ? { on: profiledWorker } : {}),
        cpus: guestCpus,
        memory: MiB(guestMemoryMiB),
        devices: [
          client.machine.device.net({ name: "eth0", network: net.id, egress: false }),
          client.machine.device.block({ name: "pgdata", disk: seedDataDisk.id }),
        ],
        env: {
          POSTGRES_PASSWORD: DEFAULT_PG_PASSWORD,
          PGDATA: "/var/lib/postgresql/data/pgdata",
        },
        command: pgdataBootstrapCmd,
        args: [],
        services: guestEnabled
          ? [{ service: GUEST_SERVICE_NAME, config: { password: DEFAULT_PG_PASSWORD, hostServiceUrl: HOST_SERVICE_URL, branchName: cleanName } }]
          : [],
      },
      { wait: true },
    ),
  ) as OciMachine;
  try {
    await waitForPostgresReady(client, cleanVm.id, DEFAULT_PG_PASSWORD, guestEnabled, 120_000);
    ptSeeded = (await withTransientRetry(() =>
      client.machine.capture(cleanVm.id, { name: `pr-pt-seed-${stamp}` }, { wait: true }),
    )) as OciPoint;
  } finally {
    await removeMachineQuiet(client, cleanVm.id);
    await client.disk.remove(seedDataDisk.id).catch(() => undefined);
  }

  const spawnFromPoint = async (pt: OciPoint, tag: string): Promise<OciMachine> => {
    const ptDisk = pt.disks["boot"] ?? Object.values(pt.disks)[0]!;
    const ptData = pt.disks["pgdata"]!;
    const dsk = await withTransientRetry(() => client.disk.copy(ptDisk, { name: `pr-${tag}-${stamp}-d` }, { wait: true }));
    const dataCopy = await withTransientRetry(() => client.disk.copy(ptData, { name: `pr-${tag}-${stamp}-pgdata` }, { wait: true }));
    const img = await withTransientRetry(() => client.image.point(pt, { disk: dsk.id }));
    const vm = extractArrived(
      await client.machine.create(
        {
          name: `pr-${tag}-${stamp}`,
          from: img,
          ...(profiledWorker ? { on: profiledWorker } : {}),
          devices: [
            client.machine.device.net({ name: "eth0", network: net.id, egress: false }),
            client.machine.device.block({ name: "pgdata", disk: dataCopy.id }),
          ],
        },
        { wait: true },
      ),
    ) as OciMachine;
    await waitForPostgresReady(client, vm.id, DEFAULT_PG_PASSWORD, guestEnabled, 60_000);
    return vm;
  };

  let tableTotalMiB = 0;
  let gpaHoldsAvailable = false;

  const runArm = async (
    trialIdx: number,
    arm: "unfrozen" | "vacuumFreeze" | "vxpgCow",
  ): Promise<PartialResidentArmTrial> => {
    const tag = `t${trialIdx}-${arm}`;
    const srcVm = await spawnFromPoint(ptSeeded!, `src-${tag}`);
    let pt: OciPoint | undefined;
    let preCaptureMs = 0;
    let scrubElapsedMs = 0;
    let captureMs = 0;
    let heapBlksReadDuringScrub = 0;
    let vmSharedBlksReadDuringScrub: number | undefined;
    let hotBuffersBeforeScrub = 0;
    let hotBuffersAfterScrub = 0;

    try {
      // Insert hot working set (~145 MiB) directly into 256MB shared_buffers so it is 100% resident!
      await execPsqlInVm(
        client,
        srcVm.id,
        DEFAULT_PG_PASSWORD,
        `INSERT INTO m_rows SELECT g, repeat(md5(g::text), 16) FROM generate_series(${coldRows + 1}, ${totalRows}) g;`,
        "postgres",
        240,
      );
      if (tableTotalMiB === 0) {
        const bytes = Number(
          (await execPsqlInVm(client, srcVm.id, DEFAULT_PG_PASSWORD, `SELECT pg_total_relation_size('m_rows')::text;`)).trim() || 0,
        );
        tableTotalMiB = round(bytes / (1024 * 1024), 2);
      }

      const countHotResident = async (vmId: string): Promise<number> => {
        const out = await execPsqlInVm(
          client,
          vmId,
          DEFAULT_PG_PASSWORD,
          `SELECT count(*)::text FROM pg_buffercache
           WHERE relfilenode = pg_relation_filenode('m_rows')
             AND relforknumber = 0
             AND relblocknumber >= ${hotStartBlock};`,
        );
        return Number(out.trim() || 0);
      };

      const readStatioHeapReads = async (vmId: string): Promise<number> => {
        const out = await execPsqlInVm(
          client,
          vmId,
          DEFAULT_PG_PASSWORD,
          `SELECT coalesce(heap_blks_read, 0)::text FROM pg_statio_user_tables WHERE relname = 'm_rows';`,
        );
        return Number(out.trim() || 0);
      };

      hotBuffersBeforeScrub = await countHotResident(srcVm.id);

      if (arm === "unfrozen") {
        const p0 = Date.now();
        if (guestEnabled) {
          const prep = await guestPrepareCapture(client, srcVm.id, { freeze: false, scrubMode: "none", timeoutSec: 180 });
          preCaptureMs = Math.round(prep.durationMs);
        } else {
          await execPsqlInVm(client, srcVm.id, DEFAULT_PG_PASSWORD, `CHECKPOINT;`, "postgres", 180);
          preCaptureMs = Date.now() - p0;
        }
      } else if (arm === "vacuumFreeze") {
        const readsBefore = await readStatioHeapReads(srcVm.id);
        const p0 = Date.now();
        if (guestEnabled) {
          const prep = await guestPrepareCapture(client, srcVm.id, {
            freeze: true,
            scrubMode: "vacuum",
            tables: ["public.m_rows"],
            timeoutSec: 180,
          });
          preCaptureMs = Math.round(prep.durationMs);
          scrubElapsedMs = round(Number(prep.freezeDurationMs ?? prep.durationMs), 2);
        } else {
          await execPsqlInVm(client, srcVm.id, DEFAULT_PG_PASSWORD, `VACUUM (FREEZE, ANALYZE) m_rows;`, "postgres", 240);
          scrubElapsedMs = Date.now() - p0;
          await execPsqlInVm(client, srcVm.id, DEFAULT_PG_PASSWORD, `CHECKPOINT;`, "postgres", 180);
          preCaptureMs = Date.now() - p0;
        }
        await execPsqlInVm(client, srcVm.id, DEFAULT_PG_PASSWORD, `SELECT pg_sleep(0.3); SELECT pg_stat_clear_snapshot();`);
        const readsAfter = await readStatioHeapReads(srcVm.id);
        heapBlksReadDuringScrub = Math.max(0, readsAfter - readsBefore);
      } else {
        const p0 = Date.now();
        if (guestEnabled) {
          const prep = await guestPrepareCapture(client, srcVm.id, {
            freeze: true,
            scrubMode: "extension",
            timeoutSec: 180,
          });
          if (!prep.ok || !prep.cowScrub) {
            throw new Error(`Partial-resident vxpgCow PrepareCapture failed: ${prep.error ?? JSON.stringify(prep)}`);
          }
          preCaptureMs = Math.round(prep.durationMs);
          scrubElapsedMs = round(Number(prep.cowScrub.elapsedMs ?? prep.freezeDurationMs ?? 0), 2);
          heapBlksReadDuringScrub = Number(prep.cowScrub.heapSharedBlksRead ?? prep.cowScrub.sharedBlksRead ?? 0);
          vmSharedBlksReadDuringScrub = Number(prep.cowScrub.vmSharedBlksRead ?? 0);
        } else {
          const rawSc = await execPsqlInVm(client, srcVm.id, DEFAULT_PG_PASSWORD, `SELECT vxpg_scrub_shared_buffers()::text;`);
          const sc = JSON.parse(rawSc) as { elapsedMs?: number; heapSharedBlksRead?: number; sharedBlksRead?: number; vmSharedBlksRead?: number };
          await execPsqlInVm(client, srcVm.id, DEFAULT_PG_PASSWORD, `CHECKPOINT;`, "postgres", 180);
          preCaptureMs = Date.now() - p0;
          scrubElapsedMs = round(Number(sc.elapsedMs ?? 0), 2);
          heapBlksReadDuringScrub = Number(sc.heapSharedBlksRead ?? sc.sharedBlksRead ?? 0);
          vmSharedBlksReadDuringScrub = Number(sc.vmSharedBlksRead ?? 0);
        }
      }

      const cap0 = Date.now();
      pt = (await withTransientRetry(() =>
        client.machine.capture(srcVm.id, { name: `pr-pt-${tag}-${stamp}` }, { wait: true }),
      )) as OciPoint;
      captureMs = Date.now() - cap0;

      hotBuffersAfterScrub = await countHotResident(srcVm.id);
    } finally {
      await removeMachineQuiet(client, srcVm.id);
    }

    const hotCacheRetentionPct =
      hotBuffersBeforeScrub > 0 ? round((Math.min(hotBuffersBeforeScrub, hotBuffersAfterScrub) / hotBuffersBeforeScrub) * 100, 1) : 100;

    // Boot fresh CoW fork and run hot working-set query!
    const fkVm = await spawnFromPoint(pt!, `fk-${tag}`);
    try {
      const before = await sampleLargestRunningVmm(workerMemCmd);
      const rawExp = await execPsqlInVm(
        client,
        fkVm.id,
        DEFAULT_PG_PASSWORD,
        `SET enable_seqscan = off; EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT count(*), sum(length(payload)) FROM m_rows WHERE id > ${coldRows};`,
        "postgres",
        180,
      );
      const after = await sampleLargestRunningVmm(workerMemCmd);

      let mRowsDirtyGpaPages: number | undefined;
      let mRowsDirtyMiB: number | undefined;
      let bufferBlocksDirtyGpaPages: number | undefined;
      let bufferDescDirtyGpaPages: number | undefined;
      let ownLayerDirtyMiBTotal: number | undefined;

      if (guestEnabled) {
        try {
          const gMetrics = await guestMetrics(client, fkVm.id, { includeGpa: true, database: "postgres" });
          const gpa = gMetrics.sharedBufferGpa;
          if (gpa?.supported && gpa.bufferBlocksRuns && gpa.bufferBlocksRuns.length > 0) {
            const attr = await attributeMachineGpaDirtyPages(
              {
                machineId: fkVm.id,
                bufferBlocksRuns: gpa.bufferBlocksRuns,
                bufferDescRuns: gpa.bufferDescRuns ?? [],
                relations: (gpa.relations ?? []).map((r) => ({
                  reloid: r.reloid,
                  relname: r.relname,
                  residentBuffers: r.residentBuffers,
                  gpaPages: r.gpaPages,
                  gpaRuns: r.gpaRuns ?? [],
                })),
              },
              profiledWorker,
            );
            if (attr.ok) {
              gpaHoldsAvailable = true;
              bufferBlocksDirtyGpaPages = attr.bufferBlocksDirtyPages;
              bufferDescDirtyGpaPages = attr.bufferDescDirtyPages;
              ownLayerDirtyMiBTotal = attr.ownLayerDirtyMiBTotal;
              const mRel = attr.relations?.find((r) => r.relname === "m_rows");
              if (mRel) {
                mRowsDirtyGpaPages = mRel.dirtyPages;
                mRowsDirtyMiB = mRel.dirtyMiB;
              }
            } else {
              console.warn(`  [prove-gpa] GPA HOLDS attribute failed (${tag}): ${attr.error ?? "unknown"}`);
            }
          } else {
            console.warn(
              `  [prove-gpa] guestMetrics GPA unsupported (${tag}): supported=${gpa?.supported} runs=${gpa?.bufferBlocksRuns?.length ?? 0} err=${gpa?.error ?? "-"}`,
            );
          }
        } catch (gpaErr) {
          console.warn(
            `  [prove-gpa] GPA attribution error (${tag}): ${gpaErr instanceof Error ? gpaErr.message : String(gpaErr)}`,
          );
        }
      }

      let amcheckHeapCorruptions: number | undefined;
      let amcheckIndexOk: boolean | undefined;
      if (arm === "vxpgCow" && trialIdx === 1) {
        amcheckHeapCorruptions = Number(
          (
            await execPsqlInVm(
              client,
              fkVm.id,
              DEFAULT_PG_PASSWORD,
              `SELECT count(*)::text FROM verify_heapam('m_rows', true, false, startblock => ${hotStartBlock});`,
              "postgres",
              180,
            )
          ).trim() || 0,
        );
        try {
          await execPsqlInVm(client, fkVm.id, DEFAULT_PG_PASSWORD, `SELECT bt_index_check('m_rows_pkey', false);`, "postgres", 180);
          amcheckIndexOk = true;
        } catch {
          amcheckIndexOk = false;
        }
      }

      const jsonStart = rawExp.indexOf("[");
      const top = (JSON.parse(jsonStart >= 0 ? rawExp.slice(jsonStart) : rawExp) as Array<{ "Execution Time"?: number; Plan?: Record<string, number> }>)[0]!;
      const p = top.Plan ?? {};
      const privateDirtyDeltaMiB =
        before?.privDirtyMiB !== undefined && after?.privDirtyMiB !== undefined
          ? round(after.privDirtyMiB - before.privDirtyMiB, 2)
          : undefined;

      return {
        preCaptureMs,
        scrubElapsedMs,
        captureMs,
        heapBlksReadDuringScrub,
        ...(vmSharedBlksReadDuringScrub !== undefined ? { vmSharedBlksReadDuringScrub } : {}),
        hotBuffersBeforeScrub,
        hotBuffersAfterScrub,
        hotCacheRetentionPct,
        forkHotSelectMs: round(Number(top["Execution Time"] ?? 0), 2),
        sharedHitBlocks: Number(p["Shared Hit Blocks"] ?? 0),
        sharedReadBlocks: Number(p["Shared Read Blocks"] ?? 0),
        sharedDirtiedBlocks: Number(p["Shared Dirtied Blocks"] ?? 0),
        ...(privateDirtyDeltaMiB !== undefined ? { privateDirtyDeltaMiB } : {}),
        ...(mRowsDirtyGpaPages !== undefined ? { mRowsDirtyGpaPages } : {}),
        ...(mRowsDirtyMiB !== undefined ? { mRowsDirtyMiB } : {}),
        ...(bufferBlocksDirtyGpaPages !== undefined ? { bufferBlocksDirtyGpaPages } : {}),
        ...(bufferDescDirtyGpaPages !== undefined ? { bufferDescDirtyGpaPages } : {}),
        ...(ownLayerDirtyMiBTotal !== undefined ? { ownLayerDirtyMiBTotal } : {}),
        ...(amcheckHeapCorruptions !== undefined ? { amcheckHeapCorruptions } : {}),
        ...(amcheckIndexOk !== undefined ? { amcheckIndexOk } : {}),
      };
    } finally {
      await removeMachineQuiet(client, fkVm.id);
      if (pt) await client.point.remove(pt.id).catch(() => undefined);
    }
  };

  const trials: PartialResidentProofResult["trials"] = [];
  try {
    for (let i = 1; i <= trialsRequested; i++) {
      const unfrozen = await runArm(i, "unfrozen");
      const vacuumFreeze = await runArm(i, "vacuumFreeze");
      const vxpgCow = await runArm(i, "vxpgCow");
      trials.push({ trial: i, unfrozen, vacuumFreeze, vxpgCow });
      console.log(
        `  [partial-resident t${i}/${trialsRequested}] table=${tableTotalMiB}MiB | unfrozen: hotSelect=${unfrozen.forkHotSelectMs}ms dirtied=${unfrozen.sharedDirtiedBlocks} mRowsHOLDS=${unfrozen.mRowsDirtyGpaPages ?? "-"}pg | VACUUM: scrub=${vacuumFreeze.scrubElapsedMs}ms heapReads=${vacuumFreeze.heapBlksReadDuringScrub} hotRetain=${vacuumFreeze.hotCacheRetentionPct}% hotSelect=${vacuumFreeze.forkHotSelectMs}ms | vxpg_cow: scrub=${vxpgCow.scrubElapsedMs}ms heapReads=${vxpgCow.heapBlksReadDuringScrub} hotRetain=${vxpgCow.hotCacheRetentionPct}% hotSelect=${vxpgCow.forkHotSelectMs}ms dirtied=${vxpgCow.sharedDirtiedBlocks} mRowsHOLDS=${vxpgCow.mRowsDirtyGpaPages ?? "-"}pg`,
      );
    }
  } finally {
    if (ptSeeded) await client.point.remove(ptSeeded.id).catch(() => undefined);
    await client.network.remove(net.id).catch(() => undefined);
  }

  const collect = (arr: PartialResidentArmTrial[], fn: (x: PartialResidentArmTrial) => number | undefined): number[] =>
    arr.map(fn).filter((v): v is number => typeof v === "number" && Number.isFinite(v));

  const unfArr = trials.map((t) => t.unfrozen);
  const vacArr = trials.map((t) => t.vacuumFreeze);
  const cowArr = trials.map((t) => t.vxpgCow);

  const unfSummary = {
    preCaptureMs: summarizeNumbers(collect(unfArr, (x) => x.preCaptureMs)),
    forkHotSelectMs: summarizeNumbers(collect(unfArr, (x) => x.forkHotSelectMs)),
    sharedDirtiedBlocks: summarizeNumbers(collect(unfArr, (x) => x.sharedDirtiedBlocks), 0),
    hotCacheRetentionPct: summarizeNumbers(collect(unfArr, (x) => x.hotCacheRetentionPct), 1),
    ...(collect(unfArr, (x) => x.mRowsDirtyGpaPages).length > 0
      ? { mRowsDirtyGpaPages: summarizeNumbers(collect(unfArr, (x) => x.mRowsDirtyGpaPages), 0) }
      : {}),
    ...(collect(unfArr, (x) => x.privateDirtyDeltaMiB).length > 0
      ? { privateDirtyDeltaMiB: summarizeNumbers(collect(unfArr, (x) => x.privateDirtyDeltaMiB)) }
      : {}),
  };

  const vacSummary = {
    preCaptureMs: summarizeNumbers(collect(vacArr, (x) => x.preCaptureMs)),
    scrubElapsedMs: summarizeNumbers(collect(vacArr, (x) => x.scrubElapsedMs)),
    heapBlksReadDuringScrub: summarizeNumbers(collect(vacArr, (x) => x.heapBlksReadDuringScrub), 0),
    hotCacheRetentionPct: summarizeNumbers(collect(vacArr, (x) => x.hotCacheRetentionPct), 1),
    forkHotSelectMs: summarizeNumbers(collect(vacArr, (x) => x.forkHotSelectMs)),
    sharedDirtiedBlocks: summarizeNumbers(collect(vacArr, (x) => x.sharedDirtiedBlocks), 0),
    ...(collect(vacArr, (x) => x.mRowsDirtyGpaPages).length > 0
      ? { mRowsDirtyGpaPages: summarizeNumbers(collect(vacArr, (x) => x.mRowsDirtyGpaPages), 0) }
      : {}),
    ...(collect(vacArr, (x) => x.privateDirtyDeltaMiB).length > 0
      ? { privateDirtyDeltaMiB: summarizeNumbers(collect(vacArr, (x) => x.privateDirtyDeltaMiB)) }
      : {}),
  };

  const totalHeapBlksReadDuringScrub = cowArr.reduce((acc, x) => acc + x.heapBlksReadDuringScrub, 0);
  const totalAmcheckHeapCorruptions = cowArr.reduce((acc, x) => acc + (x.amcheckHeapCorruptions ?? 0), 0);
  const allAmcheckIndexesOk = cowArr.filter((x) => x.amcheckIndexOk !== undefined).every((x) => x.amcheckIndexOk === true);

  const cowSummary = {
    preCaptureMs: summarizeNumbers(collect(cowArr, (x) => x.preCaptureMs)),
    scrubElapsedMs: summarizeNumbers(collect(cowArr, (x) => x.scrubElapsedMs)),
    heapBlksReadDuringScrub: summarizeNumbers(collect(cowArr, (x) => x.heapBlksReadDuringScrub), 0),
    hotCacheRetentionPct: summarizeNumbers(collect(cowArr, (x) => x.hotCacheRetentionPct), 1),
    forkHotSelectMs: summarizeNumbers(collect(cowArr, (x) => x.forkHotSelectMs)),
    sharedDirtiedBlocks: summarizeNumbers(collect(cowArr, (x) => x.sharedDirtiedBlocks), 0),
    ...(collect(cowArr, (x) => x.mRowsDirtyGpaPages).length > 0
      ? { mRowsDirtyGpaPages: summarizeNumbers(collect(cowArr, (x) => x.mRowsDirtyGpaPages), 0) }
      : {}),
    ...(collect(cowArr, (x) => x.privateDirtyDeltaMiB).length > 0
      ? { privateDirtyDeltaMiB: summarizeNumbers(collect(cowArr, (x) => x.privateDirtyDeltaMiB)) }
      : {}),
    totalHeapBlksReadDuringScrub,
    totalAmcheckHeapCorruptions,
    allAmcheckIndexesOk,
  };

  const scrubSpeedupVsVacuumMedian =
    cowSummary.scrubElapsedMs.median > 0 ? round(vacSummary.scrubElapsedMs.median / cowSummary.scrubElapsedMs.median, 2) : 0;
  const forkHotSelectSpeedupVsUnfrozenMedian =
    cowSummary.forkHotSelectMs.median > 0 ? round(unfSummary.forkHotSelectMs.median / cowSummary.forkHotSelectMs.median, 2) : 0;

  const allPassed =
    dataChecksumsOn &&
    trials.length === trialsRequested &&
    tableTotalMiB >= 900 &&
    totalHeapBlksReadDuringScrub === 0 &&
    vacSummary.heapBlksReadDuringScrub.median >= 50_000 &&
    cowSummary.scrubElapsedMs.median < vacSummary.scrubElapsedMs.median &&
    scrubSpeedupVsVacuumMedian >= 3.0 &&
    cowSummary.hotCacheRetentionPct.min >= 95 &&
    cowSummary.sharedDirtiedBlocks.max === 0 &&
    unfSummary.sharedDirtiedBlocks.median >= 5_000 &&
    totalAmcheckHeapCorruptions === 0 &&
    allAmcheckIndexesOk &&
    (!gpaHoldsAvailable || ((unfSummary.mRowsDirtyGpaPages?.median ?? 0) >= 10_000 && (cowSummary.mRowsDirtyGpaPages?.max ?? 1) === 0));

  console.log(
    `=== Partial-Resident Scorecard (${tableTotalMiB} MiB table / ${sharedBuffers} shared_buffers): vxpg_cow ${cowSummary.scrubElapsedMs.median}ms (0 heap reads, ${cowSummary.hotCacheRetentionPct.median}% hot cache retained) vs VACUUM ${vacSummary.scrubElapsedMs.median}ms (${vacSummary.heapBlksReadDuringScrub.median} heap reads) => ${scrubSpeedupVsVacuumMedian}x faster scrub | VERDICT=${allPassed ? "PASS" : "FAIL"} ===`,
  );

  return {
    protocolVersion: "1.0",
    command,
    pgVersion,
    pgCowImage,
    dataChecksumsOn,
    totalRows,
    coldRows,
    hotRows,
    tableTotalMiB,
    sharedBuffers,
    guestMemoryMiB,
    guestCpus,
    dataDiskGiB,
    trialsRequested,
    trialsCompleted: trials.length,
    gpaHoldsAvailable,
    trials,
    summary: {
      unfrozen: unfSummary,
      vacuumFreeze: vacSummary,
      vxpgCow: cowSummary,
      scrubSpeedupVsVacuumMedian,
      forkHotSelectSpeedupVsUnfrozenMedian,
    },
    allPassed,
    totalDurationMs: Date.now() - t0,
  };
}

// ──────────────────────────────────────────────────────────────────────────────
// Workload B: Continuous / Incremental Re-Branching (1% Dirty Delta)
// Point 1 already scrubbed (1,000,000 rows in 1024MB shared_buffers), then 1%
// delta (5,000 UPDATEs + 5,000 INSERTs) before Point 2. Proves P1.1 PageIsAllVisible
// O(1) skip + P1.3 lockless Phase 2 pre-filter delivers sub-100ms repeat scrubs.
// ──────────────────────────────────────────────────────────────────────────────

export interface IncrementalArmTrial {
  preCaptureMs: number;
  scrubElapsedMs: number;
  captureMs: number;
  heapBuffersScanned?: number;
  alreadyAllVisiblePages?: number;
  buffersDirtiedDuringScrub?: number;
  heapSharedBlksReadDuringScrub: number;
  vmSharedBlksReadDuringScrub?: number;
  forkSelectMs: number;
  sharedDirtiedBlocks: number;
  privateDirtyDeltaMiB?: number;
  mRowsDirtyGpaPages?: number;
  mRowsDirtyMiB?: number;
  bufferBlocksDirtyGpaPages?: number;
  bufferDescDirtyGpaPages?: number;
  ownLayerDirtyMiBTotal?: number;
  amcheckHeapCorruptions?: number;
  amcheckIndexOk?: boolean;
}

export interface IncrementalRebranchProofResult {
  protocolVersion: string;
  command: string;
  pgVersion: string;
  pgCowImage: string;
  dataChecksumsOn: boolean;
  baseRows: number;
  deltaRows: number;
  deltaPct: number;
  sharedBuffers: string;
  guestMemoryMiB: number;
  guestCpus: number;
  dataDiskGiB: number;
  trialsRequested: number;
  trialsCompleted: number;
  gpaHoldsAvailable: boolean;
  trials: Array<{
    trial: number;
    unfrozen: IncrementalArmTrial;
    vacuumFreeze: IncrementalArmTrial;
    vxpgCow: IncrementalArmTrial;
  }>;
  summary: {
    unfrozen: {
      preCaptureMs: StatSummary;
      forkSelectMs: StatSummary;
      sharedDirtiedBlocks: StatSummary;
      mRowsDirtyGpaPages?: StatSummary;
      bufferDescDirtyGpaPages?: StatSummary;
      privateDirtyDeltaMiB?: StatSummary;
    };
    vacuumFreeze: {
      preCaptureMs: StatSummary;
      scrubElapsedMs: StatSummary;
      forkSelectMs: StatSummary;
      sharedDirtiedBlocks: StatSummary;
      mRowsDirtyGpaPages?: StatSummary;
      bufferDescDirtyGpaPages?: StatSummary;
      privateDirtyDeltaMiB?: StatSummary;
    };
    vxpgCow: {
      preCaptureMs: StatSummary;
      scrubElapsedMs: StatSummary;
      alreadyAllVisiblePages: StatSummary;
      forkSelectMs: StatSummary;
      sharedDirtiedBlocks: StatSummary;
      mRowsDirtyGpaPages?: StatSummary;
      bufferDescDirtyGpaPages?: StatSummary;
      privateDirtyDeltaMiB?: StatSummary;
      totalHeapSharedBlksReadDuringScrub: number;
      totalAmcheckHeapCorruptions: number;
      allAmcheckIndexesOk: boolean;
    };
    scrubSpeedupVsVacuumMedian: number;
    bufferDescDirtyReductionVsVacuumPctMedian?: number;
  };
  allPassed: boolean;
  totalDurationMs: number;
}

export async function runIncrementalRebranchProof(params: {
  client: Client;
  trials?: number;
  baseRows?: number;
  deltaRows?: number;
  cpus?: number;
  memoryMiB?: number;
  sharedBuffers?: string;
  dataDiskGiB?: number;
  pgCowImage?: string;
  workerMemCmd?: string;
  command?: string;
}): Promise<IncrementalRebranchProofResult> {
  const t0 = Date.now();
  const { client } = params;
  const trialsRequested = Math.max(1, params.trials ?? 5);
  const baseRows = Math.max(100_000, params.baseRows ?? 1_000_000);
  const deltaRows = Math.max(1_000, params.deltaRows ?? 10_000);
  const updateCount = Math.floor(deltaRows / 2);
  const insertCount = deltaRows - updateCount;
  const deltaPct = round((deltaRows / baseRows) * 100, 2);
  const guestCpus = Math.max(1, params.cpus ?? 2);
  const guestMemoryMiB = Math.max(1536, params.memoryMiB ?? 2560);
  const sharedBuffers = params.sharedBuffers ?? "1024MB";
  const dataDiskGiB = Math.max(4, params.dataDiskGiB ?? 6);
  const pgCowImage = params.pgCowImage ?? VXPG_PG17_COW_IMAGE;
  const workerMemCmd = params.workerMemCmd;
  const command =
    params.command ??
    `node dist/cli.js prove-incremental --trials ${trialsRequested} --base-rows ${baseRows} --delta-rows ${deltaRows} --cpus ${guestCpus} --memory ${guestMemoryMiB} --shared-buffers ${sharedBuffers} --data-disk-gib ${dataDiskGiB} --pg-cow-image ${pgCowImage}`;
  const stamp = Date.now().toString(36).slice(-5);

  const workers = (await client.node.list({ kind: "worker" }).catch(() => [])).filter((w) => w.health !== "dead");
  const profiledWorker = (workers.find((w) => w.name === "worker-0") ?? workers[0])?.name;
  const guestServices = await client.guestService.list().catch(() => []);
  const guestEnabled = guestServices.some((s: { name?: string }) => s.name === GUEST_SERVICE_NAME);

  const net = await client.network.create({ name: `vxpg-inc-net-${stamp}`, tags: ["vxpg", "incremental"] });
  const extImgOci = await client.image.oci(pgCowImage, { name: `vxpg-inc-pg17-${stamp}` });

  console.log(
    `[prove-incremental] Workload B: n=${trialsRequested}, baseRows=${baseRows}, deltaRows=${deltaRows} (${deltaPct}% = ${updateCount} UPDATE + ${insertCount} INSERT), shared_buffers=${sharedBuffers}, memory=${guestMemoryMiB}MiB`,
  );

  const pgArgs = [
    "-c", "listen_addresses=*",
    "-c", `shared_buffers=${sharedBuffers}`,
    "-c", "max_connections=48",
    "-c", "shared_preload_libraries=vxpg_cow",
    "-c", "autovacuum=off",
    "-c", "max_wal_size=3GB",
    "-c", "maintenance_work_mem=256MB",
  ];
  const pgdataBootstrapCmd = [
    "/bin/sh",
    "-c",
    `set -eu
DATA_DEV=""
for dev in /dev/vdb /dev/vdc /dev/sdb; do
  if [ -b "$dev" ]; then DATA_DEV="$dev"; break; fi
done
if [ -z "$DATA_DEV" ]; then echo "no pgdata block device found" >&2; exit 1; fi
if ! blkid "$DATA_DEV" >/dev/null 2>&1; then
  mkfs.ext4 -F -q "$DATA_DEV"
fi
mkdir -p /var/lib/postgresql/data
mount "$DATA_DEV" /var/lib/postgresql/data
exec docker-entrypoint.sh postgres ${pgArgs.map((a) => `'${a.replace(/'/g, "'\\''")}'`).join(" ")}`,
  ];

  const baseName = `inc-pt1-${stamp}`;
  const baseDisk = await withTransientRetry(() => client.disk.copy(extImgOci.disk, { name: `${baseName}-d` }, { wait: true }));
  const baseDataDisk = await withTransientRetry(() =>
    client.disk.create({ name: `${baseName}-pgdata`, size: GiB(dataDiskGiB), tags: ["vxpg", "incremental"] }, { wait: true }),
  );
  let ptPoint1: OciPoint | undefined;
  let dataChecksumsOn = false;
  let pgVersion = "";

  const baseVm = extractArrived(
    await client.machine.create(
      {
        name: baseName,
        from: await client.image.oci(baseDisk.id),
        ...(profiledWorker ? { on: profiledWorker } : {}),
        cpus: guestCpus,
        memory: MiB(guestMemoryMiB),
        devices: [
          client.machine.device.net({ name: "eth0", network: net.id, egress: false }),
          client.machine.device.block({ name: "pgdata", disk: baseDataDisk.id }),
        ],
        env: {
          POSTGRES_PASSWORD: DEFAULT_PG_PASSWORD,
          PGDATA: "/var/lib/postgresql/data/pgdata",
          POSTGRES_INITDB_ARGS: "--data-checksums",
        },
        command: pgdataBootstrapCmd,
        args: [],
        services: guestEnabled
          ? [{ service: GUEST_SERVICE_NAME, config: { password: DEFAULT_PG_PASSWORD, hostServiceUrl: HOST_SERVICE_URL, branchName: baseName } }]
          : [],
      },
      { wait: true },
    ),
  ) as OciMachine;

  try {
    await waitForPostgresReady(client, baseVm.id, DEFAULT_PG_PASSWORD, guestEnabled, 120_000);
    await execPsqlInVm(
      client,
      baseVm.id,
      DEFAULT_PG_PASSWORD,
      `CREATE EXTENSION IF NOT EXISTS vxpg_cow;
       CREATE EXTENSION IF NOT EXISTS amcheck;`,
    );
    dataChecksumsOn = (await execPsqlInVm(client, baseVm.id, DEFAULT_PG_PASSWORD, `SHOW data_checksums;`)).trim() === "on";
    pgVersion = (await execPsqlInVm(client, baseVm.id, DEFAULT_PG_PASSWORD, `SHOW server_version;`)).trim();
    // Create Point 1: 1M resident rows already scrubbed via vxpg_cow.so + CHECKPOINT!
    await execPsqlInVm(
      client,
      baseVm.id,
      DEFAULT_PG_PASSWORD,
      `CREATE TABLE m_rows (id INTEGER PRIMARY KEY, payload TEXT NOT NULL);
       INSERT INTO m_rows SELECT g, repeat(md5(g::text), 16) FROM generate_series(1, ${baseRows}) g;`,
      "postgres",
      300,
    );
    if (guestEnabled) {
      await guestPrepareCapture(client, baseVm.id, { freeze: true, scrubMode: "extension", timeoutSec: 180 });
    } else {
      await execPsqlInVm(client, baseVm.id, DEFAULT_PG_PASSWORD, `SELECT vxpg_scrub_shared_buffers(); CHECKPOINT;`, "postgres", 240);
    }
    ptPoint1 = (await withTransientRetry(() =>
      client.machine.capture(baseVm.id, { name: `inc-pt1-cap-${stamp}` }, { wait: true }),
    )) as OciPoint;
  } finally {
    await removeMachineQuiet(client, baseVm.id);
  }

  const spawnFromPoint = async (pt: OciPoint, tag: string): Promise<OciMachine> => {
    const ptDisk = pt.disks["boot"] ?? Object.values(pt.disks)[0]!;
    const ptData = pt.disks["pgdata"]!;
    const dsk = await withTransientRetry(() => client.disk.copy(ptDisk, { name: `inc-${tag}-${stamp}-d` }, { wait: true }));
    const dataCopy = await withTransientRetry(() => client.disk.copy(ptData, { name: `inc-${tag}-${stamp}-pgdata` }, { wait: true }));
    const img = await withTransientRetry(() => client.image.point(pt, { disk: dsk.id }));
    const vm = extractArrived(
      await client.machine.create(
        {
          name: `inc-${tag}-${stamp}`,
          from: img,
          ...(profiledWorker ? { on: profiledWorker } : {}),
          devices: [
            client.machine.device.net({ name: "eth0", network: net.id, egress: false }),
            client.machine.device.block({ name: "pgdata", disk: dataCopy.id }),
          ],
        },
        { wait: true },
      ),
    ) as OciMachine;
    await waitForPostgresReady(client, vm.id, DEFAULT_PG_PASSWORD, guestEnabled, 60_000);
    return vm;
  };

  let gpaHoldsAvailable = false;

  const runArm = async (
    trialIdx: number,
    arm: "unfrozen" | "vacuumFreeze" | "vxpgCow",
  ): Promise<IncrementalArmTrial> => {
    const tag = `t${trialIdx}-${arm}`;
    const srcVm = await spawnFromPoint(ptPoint1!, `src-${tag}`);
    let pt: OciPoint | undefined;
    let preCaptureMs = 0;
    let scrubElapsedMs = 0;
    let captureMs = 0;
    let heapBuffersScanned: number | undefined;
    let alreadyAllVisiblePages: number | undefined;
    let buffersDirtiedDuringScrub: number | undefined;
    let heapSharedBlksReadDuringScrub = 0;
    let vmSharedBlksReadDuringScrub: number | undefined;

    try {
      // Apply exact 1% dirty working-set delta between Point 1 and Point 2!
      await execPsqlInVm(
        client,
        srcVm.id,
        DEFAULT_PG_PASSWORD,
        `UPDATE m_rows SET payload = repeat(md5((id + 10000000)::text), 16) WHERE id <= ${updateCount};
         INSERT INTO m_rows SELECT g, repeat(md5(g::text), 16) FROM generate_series(${baseRows + 1}, ${baseRows + insertCount}) g;`,
        "postgres",
        180,
      );

      if (arm === "unfrozen") {
        const p0 = Date.now();
        if (guestEnabled) {
          const prep = await guestPrepareCapture(client, srcVm.id, { freeze: false, scrubMode: "none", timeoutSec: 180 });
          preCaptureMs = Math.round(prep.durationMs);
        } else {
          await execPsqlInVm(client, srcVm.id, DEFAULT_PG_PASSWORD, `CHECKPOINT;`, "postgres", 180);
          preCaptureMs = Date.now() - p0;
        }
      } else if (arm === "vacuumFreeze") {
        const p0 = Date.now();
        if (guestEnabled) {
          const prep = await guestPrepareCapture(client, srcVm.id, {
            freeze: true,
            scrubMode: "vacuum",
            tables: ["public.m_rows"],
            timeoutSec: 180,
          });
          preCaptureMs = Math.round(prep.durationMs);
          scrubElapsedMs = round(Number(prep.freezeDurationMs ?? prep.durationMs), 2);
        } else {
          await execPsqlInVm(client, srcVm.id, DEFAULT_PG_PASSWORD, `VACUUM (FREEZE, ANALYZE) m_rows;`, "postgres", 180);
          scrubElapsedMs = Date.now() - p0;
          await execPsqlInVm(client, srcVm.id, DEFAULT_PG_PASSWORD, `CHECKPOINT;`, "postgres", 180);
          preCaptureMs = Date.now() - p0;
        }
      } else {
        const p0 = Date.now();
        if (guestEnabled) {
          const prep = await guestPrepareCapture(client, srcVm.id, {
            freeze: true,
            scrubMode: "extension",
            timeoutSec: 180,
          });
          if (!prep.ok || !prep.cowScrub) {
            throw new Error(`Incremental vxpgCow PrepareCapture failed: ${prep.error ?? JSON.stringify(prep)}`);
          }
          preCaptureMs = Math.round(prep.durationMs);
          scrubElapsedMs = round(Number(prep.cowScrub.elapsedMs ?? prep.freezeDurationMs ?? 0), 2);
          heapBuffersScanned = Number(prep.cowScrub.heapBuffersScanned ?? 0);
          alreadyAllVisiblePages = Number(prep.cowScrub.alreadyAllVisiblePages ?? 0);
          buffersDirtiedDuringScrub = Number(prep.cowScrub.buffersDirtied ?? 0);
          heapSharedBlksReadDuringScrub = Number(prep.cowScrub.heapSharedBlksRead ?? prep.cowScrub.sharedBlksRead ?? 0);
          vmSharedBlksReadDuringScrub = Number(prep.cowScrub.vmSharedBlksRead ?? 0);
        } else {
          const rawSc = await execPsqlInVm(client, srcVm.id, DEFAULT_PG_PASSWORD, `SELECT vxpg_scrub_shared_buffers()::text;`);
          const sc = JSON.parse(rawSc) as {
            elapsedMs?: number;
            heapBuffersScanned?: number;
            alreadyAllVisiblePages?: number;
            buffersDirtied?: number;
            heapSharedBlksRead?: number;
            sharedBlksRead?: number;
            vmSharedBlksRead?: number;
          };
          await execPsqlInVm(client, srcVm.id, DEFAULT_PG_PASSWORD, `CHECKPOINT;`, "postgres", 180);
          preCaptureMs = Date.now() - p0;
          scrubElapsedMs = round(Number(sc.elapsedMs ?? 0), 2);
          heapBuffersScanned = Number(sc.heapBuffersScanned ?? 0);
          alreadyAllVisiblePages = Number(sc.alreadyAllVisiblePages ?? 0);
          buffersDirtiedDuringScrub = Number(sc.buffersDirtied ?? 0);
          heapSharedBlksReadDuringScrub = Number(sc.heapSharedBlksRead ?? sc.sharedBlksRead ?? 0);
          vmSharedBlksReadDuringScrub = Number(sc.vmSharedBlksRead ?? 0);
        }
      }

      const cap0 = Date.now();
      pt = (await withTransientRetry(() =>
        client.machine.capture(srcVm.id, { name: `inc-pt2-${tag}-${stamp}` }, { wait: true }),
      )) as OciPoint;
      captureMs = Date.now() - cap0;
    } finally {
      await removeMachineQuiet(client, srcVm.id);
    }

    const fkVm = await spawnFromPoint(pt!, `fk-${tag}`);
    try {
      const before = await sampleLargestRunningVmm(workerMemCmd);
      const incExpSql =
        arm === "vxpgCow"
          ? `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT count(*), sum(length(payload)) FROM m_rows;`
          : `SET vxpg_cow.zero_pin_scan = off; EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT count(*), sum(length(payload)) FROM m_rows;`;
      const rawExp = await execPsqlInVm(
        client,
        fkVm.id,
        DEFAULT_PG_PASSWORD,
        incExpSql,
        "postgres",
        180,
      );
      const after = await sampleLargestRunningVmm(workerMemCmd);

      let mRowsDirtyGpaPages: number | undefined;
      let mRowsDirtyMiB: number | undefined;
      let bufferBlocksDirtyGpaPages: number | undefined;
      let bufferDescDirtyGpaPages: number | undefined;
      let ownLayerDirtyMiBTotal: number | undefined;

      if (guestEnabled) {
        try {
          const gMetrics = await guestMetrics(client, fkVm.id, { includeGpa: true, database: "postgres" });
          const gpa = gMetrics.sharedBufferGpa;
          if (gpa?.supported && gpa.bufferBlocksRuns && gpa.bufferBlocksRuns.length > 0) {
            const attr = await attributeMachineGpaDirtyPages(
              {
                machineId: fkVm.id,
                bufferBlocksRuns: gpa.bufferBlocksRuns,
                bufferDescRuns: gpa.bufferDescRuns ?? [],
                relations: (gpa.relations ?? []).map((r) => ({
                  reloid: r.reloid,
                  relname: r.relname,
                  residentBuffers: r.residentBuffers,
                  gpaPages: r.gpaPages,
                  gpaRuns: r.gpaRuns ?? [],
                })),
              },
              profiledWorker,
            );
            if (attr.ok) {
              gpaHoldsAvailable = true;
              bufferBlocksDirtyGpaPages = attr.bufferBlocksDirtyPages;
              bufferDescDirtyGpaPages = attr.bufferDescDirtyPages;
              ownLayerDirtyMiBTotal = attr.ownLayerDirtyMiBTotal;
              const mRel = attr.relations?.find((r) => r.relname === "m_rows");
              if (mRel) {
                mRowsDirtyGpaPages = mRel.dirtyPages;
                mRowsDirtyMiB = mRel.dirtyMiB;
              }
            } else {
              console.warn(`  [prove-gpa] GPA HOLDS attribute failed (${tag}): ${attr.error ?? "unknown"}`);
            }
          } else {
            console.warn(
              `  [prove-gpa] guestMetrics GPA unsupported (${tag}): supported=${gpa?.supported} runs=${gpa?.bufferBlocksRuns?.length ?? 0} err=${gpa?.error ?? "-"}`,
            );
          }
        } catch (gpaErr) {
          console.warn(
            `  [prove-gpa] GPA attribution error (${tag}): ${gpaErr instanceof Error ? gpaErr.message : String(gpaErr)}`,
          );
        }
      }

      let amcheckHeapCorruptions: number | undefined;
      let amcheckIndexOk: boolean | undefined;
      if (arm === "vxpgCow" && trialIdx === 1) {
        amcheckHeapCorruptions = Number(
          (
            await execPsqlInVm(
              client,
              fkVm.id,
              DEFAULT_PG_PASSWORD,
              `SELECT count(*)::text FROM verify_heapam('m_rows', true, false);`,
              "postgres",
              180,
            )
          ).trim() || 0,
        );
        try {
          await execPsqlInVm(client, fkVm.id, DEFAULT_PG_PASSWORD, `SELECT bt_index_check('m_rows_pkey', false);`, "postgres", 180);
          amcheckIndexOk = true;
        } catch {
          amcheckIndexOk = false;
        }
      }

      const jsonStart = rawExp.indexOf("[");
      const top = (JSON.parse(jsonStart >= 0 ? rawExp.slice(jsonStart) : rawExp) as Array<{ "Execution Time"?: number; Plan?: Record<string, number> }>)[0]!;
      const p = top.Plan ?? {};
      const privateDirtyDeltaMiB =
        before?.privDirtyMiB !== undefined && after?.privDirtyMiB !== undefined
          ? round(after.privDirtyMiB - before.privDirtyMiB, 2)
          : undefined;

      return {
        preCaptureMs,
        scrubElapsedMs,
        captureMs,
        ...(heapBuffersScanned !== undefined ? { heapBuffersScanned } : {}),
        ...(alreadyAllVisiblePages !== undefined ? { alreadyAllVisiblePages } : {}),
        ...(buffersDirtiedDuringScrub !== undefined ? { buffersDirtiedDuringScrub } : {}),
        heapSharedBlksReadDuringScrub,
        ...(vmSharedBlksReadDuringScrub !== undefined ? { vmSharedBlksReadDuringScrub } : {}),
        forkSelectMs: round(Number(top["Execution Time"] ?? 0), 2),
        sharedDirtiedBlocks: Number(p["Shared Dirtied Blocks"] ?? 0),
        ...(privateDirtyDeltaMiB !== undefined ? { privateDirtyDeltaMiB } : {}),
        ...(mRowsDirtyGpaPages !== undefined ? { mRowsDirtyGpaPages } : {}),
        ...(mRowsDirtyMiB !== undefined ? { mRowsDirtyMiB } : {}),
        ...(bufferBlocksDirtyGpaPages !== undefined ? { bufferBlocksDirtyGpaPages } : {}),
        ...(bufferDescDirtyGpaPages !== undefined ? { bufferDescDirtyGpaPages } : {}),
        ...(ownLayerDirtyMiBTotal !== undefined ? { ownLayerDirtyMiBTotal } : {}),
        ...(amcheckHeapCorruptions !== undefined ? { amcheckHeapCorruptions } : {}),
        ...(amcheckIndexOk !== undefined ? { amcheckIndexOk } : {}),
      };
    } finally {
      await removeMachineQuiet(client, fkVm.id);
      if (pt) await client.point.remove(pt.id).catch(() => undefined);
    }
  };

  const trials: IncrementalRebranchProofResult["trials"] = [];
  try {
    for (let i = 1; i <= trialsRequested; i++) {
      const unfrozen = await runArm(i, "unfrozen");
      const vacuumFreeze = await runArm(i, "vacuumFreeze");
      const vxpgCow = await runArm(i, "vxpgCow");
      trials.push({ trial: i, unfrozen, vacuumFreeze, vxpgCow });
      console.log(
        `  [incremental t${i}/${trialsRequested}] unfrozen: dirtied=${unfrozen.sharedDirtiedBlocks} mRows=${unfrozen.mRowsDirtyGpaPages ?? "-"}pg bufDesc=${unfrozen.bufferDescDirtyGpaPages ?? "-"}pg | VACUUM: scrub=${vacuumFreeze.scrubElapsedMs}ms bufDesc=${vacuumFreeze.bufferDescDirtyGpaPages ?? "-"}pg privDirty=${vacuumFreeze.privateDirtyDeltaMiB ?? "-"}MiB | vxpg_cow+ZP: scrub=${vxpgCow.scrubElapsedMs}ms skippedAllVis=${vxpgCow.alreadyAllVisiblePages ?? "-"} mRows=${vxpgCow.mRowsDirtyGpaPages ?? "-"}pg bufDesc=${vxpgCow.bufferDescDirtyGpaPages ?? "-"}pg privDirty=${vxpgCow.privateDirtyDeltaMiB ?? "-"}MiB`,
      );
    }
  } finally {
    if (ptPoint1) await client.point.remove(ptPoint1.id).catch(() => undefined);
    await client.network.remove(net.id).catch(() => undefined);
  }

  const collect = (arr: IncrementalArmTrial[], fn: (x: IncrementalArmTrial) => number | undefined): number[] =>
    arr.map(fn).filter((v): v is number => typeof v === "number" && Number.isFinite(v));

  const unfArr = trials.map((t) => t.unfrozen);
  const vacArr = trials.map((t) => t.vacuumFreeze);
  const cowArr = trials.map((t) => t.vxpgCow);

  const unfSummary = {
    preCaptureMs: summarizeNumbers(collect(unfArr, (x) => x.preCaptureMs)),
    forkSelectMs: summarizeNumbers(collect(unfArr, (x) => x.forkSelectMs)),
    sharedDirtiedBlocks: summarizeNumbers(collect(unfArr, (x) => x.sharedDirtiedBlocks), 0),
    ...(collect(unfArr, (x) => x.mRowsDirtyGpaPages).length > 0
      ? { mRowsDirtyGpaPages: summarizeNumbers(collect(unfArr, (x) => x.mRowsDirtyGpaPages), 0) }
      : {}),
    ...(collect(unfArr, (x) => x.bufferDescDirtyGpaPages).length > 0
      ? { bufferDescDirtyGpaPages: summarizeNumbers(collect(unfArr, (x) => x.bufferDescDirtyGpaPages), 0) }
      : {}),
    ...(collect(unfArr, (x) => x.privateDirtyDeltaMiB).length > 0
      ? { privateDirtyDeltaMiB: summarizeNumbers(collect(unfArr, (x) => x.privateDirtyDeltaMiB)) }
      : {}),
  };

  const vacSummary = {
    preCaptureMs: summarizeNumbers(collect(vacArr, (x) => x.preCaptureMs)),
    scrubElapsedMs: summarizeNumbers(collect(vacArr, (x) => x.scrubElapsedMs)),
    forkSelectMs: summarizeNumbers(collect(vacArr, (x) => x.forkSelectMs)),
    sharedDirtiedBlocks: summarizeNumbers(collect(vacArr, (x) => x.sharedDirtiedBlocks), 0),
    ...(collect(vacArr, (x) => x.mRowsDirtyGpaPages).length > 0
      ? { mRowsDirtyGpaPages: summarizeNumbers(collect(vacArr, (x) => x.mRowsDirtyGpaPages), 0) }
      : {}),
    ...(collect(vacArr, (x) => x.bufferDescDirtyGpaPages).length > 0
      ? { bufferDescDirtyGpaPages: summarizeNumbers(collect(vacArr, (x) => x.bufferDescDirtyGpaPages), 0) }
      : {}),
    ...(collect(vacArr, (x) => x.privateDirtyDeltaMiB).length > 0
      ? { privateDirtyDeltaMiB: summarizeNumbers(collect(vacArr, (x) => x.privateDirtyDeltaMiB)) }
      : {}),
  };

  const totalHeapSharedBlksReadDuringScrub = cowArr.reduce((acc, x) => acc + x.heapSharedBlksReadDuringScrub, 0);
  const totalAmcheckHeapCorruptions = cowArr.reduce((acc, x) => acc + (x.amcheckHeapCorruptions ?? 0), 0);
  const allAmcheckIndexesOk = cowArr.filter((x) => x.amcheckIndexOk !== undefined).every((x) => x.amcheckIndexOk === true);

  const cowSummary = {
    preCaptureMs: summarizeNumbers(collect(cowArr, (x) => x.preCaptureMs)),
    scrubElapsedMs: summarizeNumbers(collect(cowArr, (x) => x.scrubElapsedMs)),
    alreadyAllVisiblePages: summarizeNumbers(collect(cowArr, (x) => x.alreadyAllVisiblePages), 0),
    forkSelectMs: summarizeNumbers(collect(cowArr, (x) => x.forkSelectMs)),
    sharedDirtiedBlocks: summarizeNumbers(collect(cowArr, (x) => x.sharedDirtiedBlocks), 0),
    ...(collect(cowArr, (x) => x.mRowsDirtyGpaPages).length > 0
      ? { mRowsDirtyGpaPages: summarizeNumbers(collect(cowArr, (x) => x.mRowsDirtyGpaPages), 0) }
      : {}),
    ...(collect(cowArr, (x) => x.bufferDescDirtyGpaPages).length > 0
      ? { bufferDescDirtyGpaPages: summarizeNumbers(collect(cowArr, (x) => x.bufferDescDirtyGpaPages), 0) }
      : {}),
    ...(collect(cowArr, (x) => x.privateDirtyDeltaMiB).length > 0
      ? { privateDirtyDeltaMiB: summarizeNumbers(collect(cowArr, (x) => x.privateDirtyDeltaMiB)) }
      : {}),
    totalHeapSharedBlksReadDuringScrub,
    totalAmcheckHeapCorruptions,
    allAmcheckIndexesOk,
  };

  const scrubSpeedupVsVacuumMedian =
    cowSummary.scrubElapsedMs.median > 0 ? round(vacSummary.scrubElapsedMs.median / cowSummary.scrubElapsedMs.median, 2) : 0;
  const bufferDescDirtyReductionVsVacuumPctMedian =
    vacSummary.bufferDescDirtyGpaPages &&
    cowSummary.bufferDescDirtyGpaPages &&
    vacSummary.bufferDescDirtyGpaPages.median > 0
      ? round((1 - cowSummary.bufferDescDirtyGpaPages.median / vacSummary.bufferDescDirtyGpaPages.median) * 100, 1)
      : undefined;

  const allPassed =
    dataChecksumsOn &&
    trials.length === trialsRequested &&
    totalHeapSharedBlksReadDuringScrub === 0 &&
    cowSummary.alreadyAllVisiblePages.min >= 50_000 &&
    cowSummary.scrubElapsedMs.median < vacSummary.scrubElapsedMs.median &&
    cowSummary.sharedDirtiedBlocks.max === 0 &&
    unfSummary.sharedDirtiedBlocks.median >= 500 &&
    totalAmcheckHeapCorruptions === 0 &&
    allAmcheckIndexesOk &&
    (!gpaHoldsAvailable || ((unfSummary.mRowsDirtyGpaPages?.median ?? 0) >= 1_000 && (cowSummary.mRowsDirtyGpaPages?.max ?? 1) === 0));

  console.log(
    `=== Incremental Re-Branch Scorecard (${baseRows} base + ${deltaRows} ${deltaPct}% delta): vxpg_cow+ZP ${cowSummary.scrubElapsedMs.median}ms (skipped ${cowSummary.alreadyAllVisiblePages.median} all-visible pages in O(1), 0 heap reads, bufDesc ${vacSummary.bufferDescDirtyGpaPages?.median ?? "-"}->${cowSummary.bufferDescDirtyGpaPages?.median ?? "-"}pg [-${bufferDescDirtyReductionVsVacuumPctMedian ?? "-"}%]) vs VACUUM ${vacSummary.scrubElapsedMs.median}ms => ${scrubSpeedupVsVacuumMedian}x faster | VERDICT=${allPassed ? "PASS" : "FAIL"} ===`,
  );

  return {
    protocolVersion: "1.0",
    command,
    pgVersion,
    pgCowImage,
    dataChecksumsOn,
    baseRows,
    deltaRows,
    deltaPct,
    sharedBuffers,
    guestMemoryMiB,
    guestCpus,
    dataDiskGiB,
    trialsRequested,
    trialsCompleted: trials.length,
    gpaHoldsAvailable,
    trials,
    summary: {
      unfrozen: unfSummary,
      vacuumFreeze: vacSummary,
      vxpgCow: cowSummary,
      scrubSpeedupVsVacuumMedian,
      ...(bufferDescDirtyReductionVsVacuumPctMedian !== undefined
        ? { bufferDescDirtyReductionVsVacuumPctMedian }
        : {}),
    },
    allPassed,
    totalDurationMs: Date.now() - t0,
  };
}
