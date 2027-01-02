import { createHash, randomInt, timingSafeEqual } from "node:crypto";
import { createServer as createTcpServer, type Socket } from "node:net";
import { createServer as createHttpServer, type ServerResponse } from "node:http";
import { performance } from "node:perf_hooks";
import { TLSSocket } from "node:tls";
import type { Duplex as NodeDuplex } from "node:stream";
import type { Client, MachineId, NodeName } from "virtax";
import { openBackendConnection, type PgBackendConnection } from "./pg-backend.js";
import { createScramServerSession } from "./pg-scram.js";
import {
  DataRowHasher,
  evaluateShadowReport,
  extractErrorFields,
  extractSqlFromFrame,
  ShadowSession,
  type ShadowGatePolicy,
  type ShadowReport,
  type ShadowStep,
} from "./shadow.js";
import {
  encodeAuthOk,
  encodeAuthSASL,
  encodeAuthSASLContinue,
  encodeAuthSASLFinal,
  encodeBackendKeyData,
  encodeCancelRequest,
  encodeErrorResponse,
  encodeParameterStatus,
  encodeReadyForQuery,
  encodeSimpleQuery,
  encodeStartupMessage,
  extractPgMessages,
  inspectStartupPacket,
  parseBranchRoute,
  parseReadyForQueryStatus,
  SSL_ACCEPT_BYTE,
  SSL_DENY_BYTE,
  SSL_REQUEST_CODE,
  type PgFrame,
} from "./pg-wire.js";
import { getOrCreateSelfSignedCert, type SelfSignedCert } from "./tls-cert.js";
import type { StateStore } from "./store.js";
import {
  compactBranch as virtaxCompactBranch,
  destroyBranch as virtaxDestroyBranch,
  failoverBranch as virtaxFailoverBranch,
  forkBranch,
  getBranchStatus,
  hibernateBranch as virtaxHibernateBranch,
  moveBranch as virtaxMoveBranch,
  promoteBranch as virtaxPromoteBranch,
  queryHostCowTelemetry,
  queryHostEventsFromBranch,
  rollbackBranch,
  runBranchSQL,
  syncBranchPhase,
  tryAutoRearmSyncWal,
  wakeBranch,
  withTransientRetry,
} from "./virtax.js";
import { renderDashboardHtml } from "./ui.js";
import type { BranchRecord, ProxyEvent } from "./types.js";

export interface ProxyOptions {
  client: Client;
  store: StateStore;
  pgPort?: number;
  pgHost?: string;
  uiPort?: number;
  uiHost?: string;
  defaultBranch?: string;
  reaperIntervalMs?: number;
  /** Multiplex at SQL transaction boundaries (default: "multiplex"). */
  mode?: "multiplex" | "passthrough";
  /** Terminate TLS via SSLRequest -> 'S' with an auto-generated localhost X.509 cert (default: true). */
  tls?: boolean;
  /** Client auth mode in multiplex mode (default: "scram"). */
  authMode?: "scram" | "trust";
  /** Optional custom TLS cert/key override. */
  tlsCert?: SelfSignedCert;
  /** Optional bearer token protecting all /api/* endpoints (falls back to VXPG_API_TOKEN env var). */
  apiToken?: string;
  /** Enable arbitrary SQL execution via POST /api/sql (disabled by default for safety). */
  enableSqlConsole?: boolean;
  /**
   * Optional kernel eBPF TCX idle-seconds lookup consulted by the auto-hibernate reaper
   * so branches serving direct/replication port-5432 traffic are not hibernated mid-query.
   * Defaults to querying vxpg-host /cow-telemetry when guestServiceEnabled is true.
   */
  ebpfIdleLookup?: (branch: BranchRecord) => Promise<number | null>;
  /**
   * Autonomous primary-health supervisor & RPO=0 failover loop. When enabled, detects
   * primary VMM death (kill -9 virtax-vmm / worker failure / tunnel EOF) and promotes the
   * armed synchronous hot standby automatically with zero manual CLI intervention.
   */
  autoFailover?: {
    enabled: boolean;
    probeIntervalMs?: number;
    failureThreshold?: number;
    autoRearm?: boolean;
  };
  /**
   * Optional URL of vxpg-tap-probe (e.g. http://127.0.0.1:9464) to subscribe to
   * live BPF_MAP_TYPE_RINGBUF wake events on GET /hibernate-gate/stream and wake
   * hibernated virtax microVMs directly from kernel TCP traffic.
   */
  ebpfProbeUrl?: string;
  /**
   * Transparent memory-warm CoW fork offload for /*+ vxpg_fork *\/ analytical queries
   * and read queries contending with active AccessExclusiveLock DDL (ALTER TABLE).
   */
  enableForkOffload?: boolean;
}

export interface AutonomousFailoverRecord {
  branch: string;
  trigger: "health-probe" | "backend-eof";
  detectedAt: string;
  detectedAtMs?: number;
  detectionMs?: number;
  failoverMs: number;
  promoteMs?: number;
  promoteFlipMs?: number;
  fromWorker: string;
  toWorker: string;
  oldMachineId: string;
  newMachineId: string;
  pointId: string;
  rpoSeconds: number;
  walReplayMode: "hot-standby-sync-rpo0" | "sync-wal-disk-rpo0" | "point-only";
  policyPersisted?: boolean;
  rearmed?: boolean;
  rearmMs?: number;
  rearmStandbyWorker?: string;
}

export interface ForkOffloadRecord {
  at: string;
  branch: string;
  offloadBranch: string;
  reason: "hint" | "ddl-contention" | "inflight-copy-rescue";
  forkMs: number;
  queryMs: number;
  sqlPreview: string;
  rowsDeliveredBeforeRescue?: number;
  rowsSplicedFromFork?: number;
  boundaryHashVerified?: boolean;
  ddlUnblockedMs?: number;
}

export interface RunningProxy {
  pgPort: number;
  uiPort: number;
  tlsEnabled: boolean;
  mode: "multiplex" | "passthrough";
  hibernateBranch(branchName: string, options?: { force?: boolean; drainTimeoutMs?: number }): Promise<{ durationMs: number }>;
  promoteBranch(
    source: string,
    target?: string,
    options?: { shadowGate?: ShadowGatePolicy; captureSafetyPoint?: boolean; destroyOld?: boolean; force?: boolean; drainTimeoutMs?: number },
  ): Promise<Awaited<ReturnType<typeof virtaxPromoteBranch>>>;
  moveBranch(
    branchName: string,
    options?: { to?: NodeName; heldStillAtMostMs?: number; force?: boolean; drainTimeoutMs?: number },
  ): Promise<Awaited<ReturnType<typeof virtaxMoveBranch>>>;
  failoverBranch(
    branchName: string,
    options?: { to?: NodeName; fromPointId?: string; autoRearm?: boolean },
  ): Promise<Awaited<ReturnType<typeof virtaxFailoverBranch>>>;
  compactBranch(
    branchName: string,
    options?: { captureSafetyPoint?: boolean; scrubMode?: "auto" | "extension" | "vacuum" | "none"; on?: NodeName; force?: boolean; drainTimeoutMs?: number },
  ): Promise<Awaited<ReturnType<typeof virtaxCompactBranch>>>;
  startShadow(
    sourceBranch: string,
    candidateBranch: string,
    options?: { maxQueue?: number; ignoreNonDeterministic?: boolean },
  ): Promise<ShadowReport>;
  stopShadow(sourceBranch: string, options?: { drainMs?: number }): Promise<ShadowReport | null>;
  drainShadow(sourceBranch: string, timeoutMs?: number): Promise<ShadowReport | null>;
  getShadowReport(sourceBranch: string, policy?: ShadowGatePolicy): ShadowReport | null;
  listShadowReports(): ShadowReport[];
  getAutonomousFailovers(): AutonomousFailoverRecord[];
  waitForAutonomousFailover(
    branchName: string,
    afterCount: number,
    timeoutMs?: number,
    opts?: { waitForRearm?: boolean },
  ): Promise<AutonomousFailoverRecord>;
  waitForStandbyRearm(branchName: string, timeoutMs?: number): Promise<{
    rearmed: boolean;
    rearmStandbyWorker?: string;
    rearmMs?: number;
    rearmDeferredReason?: string;
  } | null>;
  prewarmStandby(branchName: string): Promise<boolean>;
  getForkOffloads(): ForkOffloadRecord[];
  getMetrics(): {
    parkedConnections: Record<string, number>;
    activeTransactions: Record<string, number>;
    idleBackends: number;
    tlsSessions: number;
    totalQueriesRouted: number;
    totalCancelRequestsForwarded: number;
    totalHibernatesPreservingClients: number;
    totalPromotesPreservingClients: number;
    totalMovesPreservingClients: number;
    totalFailoversPreservingClients: number;
    totalAutonomousFailovers: number;
    totalReadRetriesAcrossFailover: number;
    totalForkOffloads: number;
    totalInflightCopyRescues: number;
    totalCompactsPreservingClients: number;
    totalReaperDeferralsFromEbpf: number;
    totalEbpfRingbufWakes: number;
    totalStatementsRehydrated: number;
    totalSetsRehydrated: number;
    pinnedSessions: number;
    totalAutoPinnedSessions: number;
    activeShadows: number;
  };
  close(): Promise<void>;
}

const MAX_IDLE_BACKENDS_PER_KEY = 16;

const REHYDRATABLE_GUCS = new Set([
  "search_path",
  "timezone",
  "time zone",
  "statement_timeout",
  "lock_timeout",
  "idle_in_transaction_session_timeout",
  "application_name",
  "extra_float_digits",
  "datestyle",
  "client_encoding",
]);

export function extractParseStatementName(frame: PgFrame): string | null {
  if (frame.type !== "P") return null;
  const nul = frame.payload.indexOf(0);
  if (nul <= 0) return null; // empty name = unnamed statement (not persisted across transactions)
  return frame.payload.toString("utf8", 0, nul);
}

export function extractCloseStatementName(frame: PgFrame): string | null {
  if (frame.type !== "C" || frame.payload.length < 2) return null;
  if (frame.payload[0] !== 0x53) return null; // 'S' = prepared statement ('P' = portal)
  const nul = frame.payload.indexOf(0, 1);
  if (nul <= 1) return null;
  return frame.payload.toString("utf8", 1, nul);
}

export function extractSessionSetGuc(sql: string): { key: string; sql: string } | null {
  const trimmed = sql.trim().replace(/;+\s*$/, "");
  if (!trimmed || trimmed.includes(";")) return null;
  // Ignore transaction-scoped SET LOCAL
  if (/^SET\s+LOCAL\b/i.test(trimmed)) return null;
  const m = /^SET\s+(?:SESSION\s+)?(TIME\s+ZONE|[a-zA-Z_][a-zA-Z0-9_]*)\s*(?:=|TO)\s+(.+)$/i.exec(trimmed);
  if (!m) return null;
  const key = m[1]!.toLowerCase().replace(/\s+/g, " ");
  if (!REHYDRATABLE_GUCS.has(key)) return null;
  return { key: key === "time zone" ? "timezone" : key, sql: `${trimmed};` };
}

export function extractDeallocateAction(sql: string): "all" | "discard" | string | null {
  const trimmed = sql.trim().replace(/;+\s*$/, "");
  if (/^DISCARD\s+ALL$/i.test(trimmed)) return "discard";
  if (/^DEALLOCATE\s+(?:PREPARE\s+)?ALL$/i.test(trimmed)) return "all";
  const m = /^DEALLOCATE\s+(?:PREPARE\s+)?("[^"]+"|[a-zA-Z_][a-zA-Z0-9_$]*)$/i.exec(trimmed);
  if (!m) return null;
  return m[1]!.replace(/^"|"$/g, "");
}

/**
 * Detects session-scoped PostgreSQL features that require keeping the client pinned
 * to a single backend connection instead of returning the backend to the transaction pool.
 * Replaces the global --passthrough cliff with automatic per-session pinning while
 * preserving auto-hibernate and CancelRequest for all other sessions.
 */
export function detectSessionPinReason(sql: string): string | null {
  const trimmed = sql.trim().replace(/;+\s*$/, "");
  if (!trimmed) return null;
  if (/\bCREATE\s+(?:TEMP|TEMPORARY)\s+(?:TABLE|VIEW|SEQUENCE)\b/i.test(trimmed)) return "temp-object";
  if (/(?:^|;\s*)LISTEN\s+/i.test(trimmed)) return "listen";
  if (/\bpg_(?:try_)?advisory_lock(?:_shared)?\s*\(/i.test(trimmed)) return "advisory-lock";
  if (/(?:^|;\s*)PREPARE\s+[a-zA-Z_"]/i.test(trimmed)) return "sql-prepare";
  if (
    /^SET\s+(?:SESSION\s+)?(?!LOCAL\b|TRANSACTION\b|CONSTRAINTS\b|ROLE\b)/i.test(trimmed) &&
    !extractSessionSetGuc(trimmed)
  ) {
    return "custom-guc";
  }
  return null;
}

export function shouldClearSessionPin(sql: string, currentReason: string | null): boolean {
  if (!currentReason) return false;
  const trimmed = sql.trim().replace(/;+\s*$/, "");
  if (/^DISCARD\s+ALL$/i.test(trimmed)) return true;
  if (currentReason === "listen" && /^UNLISTEN\s+\*$/i.test(trimmed)) return true;
  if (currentReason === "advisory-lock" && /\bpg_advisory_unlock_all\s*\(\s*\)/i.test(trimmed)) return true;
  if (currentReason === "custom-guc" && /^RESET\s+ALL$/i.test(trimmed)) return true;
  if (currentReason === "sql-prepare" && /^DEALLOCATE\s+(?:PREPARE\s+)?ALL$/i.test(trimmed)) return true;
  return false;
}

export function hasForkOffloadHint(sql: string): boolean {
  return /\/\*\+\s*vxpg_fork\s*\*\//i.test(sql);
}

export function isAccessExclusiveDdl(sql: string): boolean {
  const cleaned = sql.replace(/\/\*[\s\S]*?\*\//g, " ").trim();
  return /^(?:ALTER\s+TABLE|REINDEX\s+TABLE|CLUSTER\s+|VACUUM\s+FULL|TRUNCATE\s+)/i.test(cleaned);
}

export function isCopyOutSql(sql: string): boolean {
  const cleaned = sql.replace(/\/\*[\s\S]*?\*\//g, " ").trim().replace(/;+\s*$/, "");
  if (!cleaned || cleaned.includes(";")) return false;
  if (!/^COPY\s+/i.test(cleaned)) return false;
  if (!/\bTO\s+STDOUT\b/i.test(cleaned)) return false;
  if (/\bFROM\s+/i.test(cleaned) && !/^COPY\s*\(/i.test(cleaned)) return false;
  if (
    /\b(?:random|clock_timestamp|timeofday|txid_current|pg_current_xact_id|nextval|setval|gen_random_uuid)\s*\(/i.test(
      cleaned,
    )
  ) {
    return false;
  }
  return true;
}

export function isReadOnlyAnalyticalSql(sql: string): boolean {
  const cleaned = sql.replace(/\/\*[\s\S]*?\*\//g, " ").trim();
  if (!cleaned) return false;
  // Never offload write statements, SELECT FOR UPDATE, or multi-statement batches.
  if (/\bFOR\s+(?:UPDATE|NO\s+KEY\s+UPDATE|SHARE|KEY\s+SHARE)\b/i.test(cleaned)) return false;
  if (/\b(?:INSERT|UPDATE|DELETE|MERGE|CREATE|ALTER|DROP|TRUNCATE|GRANT|REVOKE|SET|BEGIN|COMMIT|ROLLBACK)\b/i.test(cleaned)) {
    return false;
  }
  return /^(?:SELECT|WITH|EXPLAIN\s+(?:\([^)]*\)\s*)?SELECT|COPY\s+\(\s*SELECT)/i.test(cleaned);
}

/**
 * Strictly determines whether a single-statement turn interrupted mid-flight by a primary
 * SIGKILL failover can be transparently replayed on the newly promoted standby without any
 * risk of duplicating writes, sequence increments, locks, or transaction side effects.
 */
export function isSafeReadRetry(sql: string): boolean {
  const cleaned = sql.replace(/\/\*[\s\S]*?\*\//g, " ").trim().replace(/;+\s*$/, "");
  if (!cleaned || cleaned.includes(";")) return false;
  if (/\bFOR\s+(?:UPDATE|NO\s+KEY\s+UPDATE|SHARE|KEY\s+SHARE)\b/i.test(cleaned)) return false;
  if (/\bEXPLAIN\s*\([^)]*\bANALYZE\b/i.test(cleaned) || /^EXPLAIN\s+ANALYZE\b/i.test(cleaned)) return false;
  if (
    /\b(?:INSERT|UPDATE|DELETE|MERGE|CREATE|ALTER|DROP|TRUNCATE|GRANT|REVOKE|SET|RESET|DISCARD|BEGIN|COMMIT|ROLLBACK|SAVEPOINT|CALL|DO|COPY|VACUUM|LOCK|LISTEN|NOTIFY|PREPARE|DEALLOCATE|nextval|setval|pg_advisory|pg_terminate|pg_cancel|pg_promote|pg_create|pg_drop|vxpg_)\b/i.test(
      cleaned,
    )
  ) {
    return false;
  }
  return /^(?:SELECT|WITH|SHOW|EXPLAIN)\b/i.test(cleaned);
}

function writeToStream(stream: NodeDuplex, data: Buffer | Uint8Array): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (stream.destroyed || !stream.writable) {
      resolve();
      return;
    }
    const ok = stream.write(data, (err) => {
      if (err) reject(err);
    });
    if (ok) {
      resolve();
    } else {
      stream.once("drain", resolve);
    }
  });
}

export async function startProxy(opts: ProxyOptions): Promise<RunningProxy> {
  const {
    client,
    store,
    pgPort = 5432,
    pgHost = "127.0.0.1",
    uiPort = 7543,
    uiHost = "127.0.0.1",
    defaultBranch = "main",
    reaperIntervalMs = 5000,
    mode = "multiplex",
    tls: tlsEnabled = true,
    authMode = "scram",
  } = opts;

  const cert: SelfSignedCert | null = tlsEnabled ? (opts.tlsCert ?? getOrCreateSelfSignedCert()) : null;

  const parkedConns = new Map<string, number>();
  const activeTxns = new Map<string, number>();
  const lastActiveMs = new Map<string, number>();
  const inflightWakes = new Map<string, Promise<number>>();
  const inflightHibernates = new Set<string>();
  const inflightFailovers = new Map<string, Promise<AutonomousFailoverRecord | null>>();
  const inflightRearms = new Map<
    string,
    Promise<{
      rearmed: boolean;
      rearmStandbyWorker?: string;
      rearmMs?: number;
      rearmDeferredReason?: string;
    }>
  >();
  const consecutiveHealthFailures = new Map<string, number>();
  const autonomousFailovers: AutonomousFailoverRecord[] = [];
  const autonomousFailoverWaiters: Array<(rec: AutonomousFailoverRecord) => void> = [];
  const activeDdlCount = new Map<string, number>();
  interface RescuedCopyForkInfo {
    offloadName: string;
    machineId: string;
    password: string;
    forkMs: number;
    ddlUnblockedMs: number;
    releaseFork: () => Promise<void>;
  }
  interface ActiveCopyOutStream {
    clientId: number;
    branchName: string;
    user: string;
    database: string;
    clientAppName: string;
    rawQueryFrame: Buffer;
    sql: string;
    conn: PgBackendConnection;
    copyOutHeaderSeen: boolean;
    rowsDelivered: number;
    bytesDelivered: number;
    lastRowSha256: string;
    rescueRequested: boolean;
    pausedAtBoundary: boolean;
    pauseWaiters: Array<() => void>;
    rescueSignalResolve: (() => void) | null;
    rescueSignalPromise: Promise<void>;
    forkReadyResolve: ((info: RescuedCopyForkInfo | null) => void) | null;
    forkReadyPromise: Promise<RescuedCopyForkInfo | null>;
  }
  const activeCopyStreams = new Map<string, Set<ActiveCopyOutStream>>();
  const forkOffloads: ForkOffloadRecord[] = [];
  const enableForkOffload = opts.enableForkOffload === true;
  const autoFailoverCfg = opts.autoFailover ?? { enabled: false };
  const eventLog: ProxyEvent[] = [];
  const sseClients = new Set<ServerResponse>();
  const clientSockets = new Set<NodeDuplex>();

  // Idle backend pool keyed by `${machineId}:${user}:${database}` -> PgBackendConnection[]
  const idlePool = new Map<string, PgBackendConnection[]>();

  // Pre-warmed hot-standby promoter connections keyed by branchName so failover executes
  // pg_terminate_backend(walreceiver) + pg_promote(false) with 0 ms dial/SCRAM latency.
  const standbyPromoterConns = new Map<
    string,
    { machineId: string; conn: PgBackendConnection; lastKeepaliveAt: number }
  >();
  const standbyPrewarmPromises = new Map<string, Promise<void>>();

  const closeStandbyPromoter = async (branchName?: string): Promise<void> => {
    const names = branchName ? [branchName] : Array.from(standbyPromoterConns.keys());
    for (const name of names) {
      const entry = standbyPromoterConns.get(name);
      if (entry) {
        standbyPromoterConns.delete(name);
        await entry.conn.close().catch(() => undefined);
      }
    }
  };

  const ensurePrewarmedStandbyConn = async (b: BranchRecord): Promise<void> => {
    if (!autoFailoverCfg.enabled || typeof client.machine.tunnel !== "function") return;
    if (!b.syncWal || b.syncWal.mode !== "hot-standby" || b.lastPhase !== "running") {
      await closeStandbyPromoter(b.name);
      return;
    }
    const existing = standbyPromoterConns.get(b.name);
    if (existing) {
      if (existing.machineId === b.syncWal.walMachineId && existing.conn.isAlive()) {
        if (Date.now() - existing.lastKeepaliveAt >= 10_000) {
          existing.lastKeepaliveAt = Date.now();
          const ping = await existing.conn.querySimple("SELECT 1;").catch(() => null);
          if (!ping || ping.error) {
            standbyPromoterConns.delete(b.name);
            await existing.conn.close().catch(() => undefined);
          } else {
            return;
          }
        } else {
          return;
        }
      } else {
        standbyPromoterConns.delete(b.name);
        await existing.conn.close().catch(() => undefined);
      }
    }
    const existingTask = standbyPrewarmPromises.get(b.name);
    if (existingTask) {
      await existingTask;
      return;
    }
    const task = (async () => {
      try {
        const targetId = b.syncWal!.walMachineId;
        const conn = await openBackendConnection(client, targetId, "postgres", "postgres", b.password, {
          application_name: "vxpg-promoter",
        });
        if (!conn.isAlive()) {
          await conn.close().catch(() => undefined);
          return;
        }
        const prev = standbyPromoterConns.get(b.name);
        if (prev) await prev.conn.close().catch(() => undefined);
        standbyPromoterConns.set(b.name, { machineId: targetId, conn, lastKeepaliveAt: Date.now() });
      } catch {
        // Standby may still be booting or hibernated; retry on next supervisor tick.
      } finally {
        standbyPrewarmPromises.delete(b.name);
      }
    })();
    standbyPrewarmPromises.set(b.name, task);
    await task;
  };

  const takePrewarmedStandbyConn = async (
    branchName: string,
    expectedMachineId?: string,
  ): Promise<PgBackendConnection | undefined> => {
    if (!standbyPromoterConns.has(branchName)) {
      const inflight = standbyPrewarmPromises.get(branchName);
      if (inflight) {
        await Promise.race([inflight, new Promise<void>((r) => setTimeout(r, 1000))]);
      }
    }
    const entry = standbyPromoterConns.get(branchName);
    if (!entry) return undefined;
    standbyPromoterConns.delete(branchName);
    if (expectedMachineId && entry.machineId !== expectedMachineId) {
      void entry.conn.close().catch(() => undefined);
      return undefined;
    }
    if (!entry.conn.isAlive()) {
      void entry.conn.close().catch(() => undefined);
      return undefined;
    }
    return entry.conn;
  };

  // Wire-level decrypted SQL shadow sessions keyed by sourceBranch
  const shadowSessions = new Map<string, ShadowSession>();
  const lastShadowReports = new Map<string, ShadowReport>();

  // Per-branch drain gate for hibernate / promote / rollback
  interface DrainGate {
    promise: Promise<void>;
    release: () => void;
  }
  const drainGates = new Map<string, DrainGate>();
  const txnZeroWaiters = new Map<string, Array<() => void>>();

  let nextClientId = 1000;
  let tlsSessions = 0;
  let totalQueriesRouted = 0;
  let totalCancelRequestsForwarded = 0;
  let totalHibernatesPreservingClients = 0;
  let totalPromotesPreservingClients = 0;
  let totalMovesPreservingClients = 0;
  let totalFailoversPreservingClients = 0;
  let totalAutonomousFailovers = 0;
  let totalReadRetriesAcrossFailover = 0;
  let totalForkOffloads = 0;
  let totalInflightCopyRescues = 0;
  let totalCompactsPreservingClients = 0;
  let totalReaperDeferralsFromEbpf = 0;
  let totalEbpfRingbufWakes = 0;
  let totalStatementsRehydrated = 0;
  let totalSetsRehydrated = 0;
  let pinnedSessions = 0;
  let totalAutoPinnedSessions = 0;

  // Map "${clientId}:${clientSecret}" -> active multiplexed session for PG CancelRequest (Ctrl+C) forwarding.
  const clientSessions = new Map<string, { branchName: string; getPinned: () => PgBackendConnection | null }>();

  const forwardCancelRequest = async (pid: number, secretKey: number): Promise<void> => {
    const entry = clientSessions.get(`${pid}:${secretKey}`);
    if (!entry) return;
    const backend = entry.getPinned();
    if (!backend || !backend.isAlive() || !backend.backendPid) return;
    try {
      const cancelTunnel = await client.machine.tunnel(backend.machineId as MachineId, 5432);
      try {
        await cancelTunnel.write(encodeCancelRequest(backend.backendPid, backend.backendSecret));
        await cancelTunnel.end().catch(() => undefined);
        // Wait briefly for PostgreSQL inside the microVM to read the 16-byte CancelRequest and close the tunnel.
        await Promise.race([
          (async () => {
            try {
              for await (const _chunk of cancelTunnel.output) {
                // drain until backend closes
              }
            } catch {
              // ignore
            }
          })(),
          new Promise<void>((r) => setTimeout(r, 1500)),
        ]);
        totalCancelRequestsForwarded++;
        emit({
          type: "cancel",
          branch: entry.branchName,
          detail: `Forwarded PG CancelRequest for client pid=${pid} -> backend pid=${backend.backendPid} (${backend.machineId})`,
        });
      } finally {
        await cancelTunnel.close().catch(() => undefined);
      }
    } catch {
      // Best-effort per PostgreSQL CancelRequest protocol (no client reply).
    }
  };

  const emit = (ev: Omit<ProxyEvent, "at">) => {
    const full: ProxyEvent = { at: new Date().toISOString(), ...ev };
    eventLog.push(full);
    if (eventLog.length > 200) eventLog.shift();
    const frame = `data: ${JSON.stringify(full)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(frame);
      } catch {
        sseClients.delete(res);
      }
    }
  };

  const bumpMap = (m: Map<string, number>, key: string, delta: number): number => {
    const next = Math.max(0, (m.get(key) ?? 0) + delta);
    if (next === 0) m.delete(key);
    else m.set(key, next);
    lastActiveMs.set(key, Date.now());
    return next;
  };

  const bumpActiveTxn = (branchName: string, delta: number): number => {
    const next = bumpMap(activeTxns, branchName, delta);
    if (next === 0) {
      const waiters = txnZeroWaiters.get(branchName);
      if (waiters) {
        txnZeroWaiters.delete(branchName);
        for (const fn of waiters) fn();
      }
    }
    return next;
  };

  const waitDrainClear = async (branchName: string): Promise<void> => {
    while (drainGates.has(branchName)) {
      await drainGates.get(branchName)!.promise;
    }
  };

  const acquireDrain = async (
    branchName: string,
    options: { timeoutMs?: number; force?: boolean } = {},
  ): Promise<() => void> => {
    const timeoutMs = options.timeoutMs ?? 15_000;
    const force = options.force === true;
    await waitDrainClear(branchName);
    let releaseFn!: () => void;
    const promise = new Promise<void>((resolve) => {
      releaseFn = resolve;
    });
    drainGates.set(branchName, { promise, release: releaseFn });

    const releaseGate = () => {
      const gate = drainGates.get(branchName);
      if (gate) {
        drainGates.delete(branchName);
        gate.release();
      }
    };

    // Wait for any in-flight SQL transactions on this branch to reach ReadyForQuery('I').
    // Fail closed when activeTxns > 0 after timeout unless `force: true` is explicitly passed
    // so planned hibernate/move/promote/compact never sever an active SQL transaction.
    if ((activeTxns.get(branchName) ?? 0) > 0) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
        const list = txnZeroWaiters.get(branchName) ?? [];
        list.push(() => {
          clearTimeout(timer);
          resolve();
        });
        txnZeroWaiters.set(branchName, list);
      });
      const remaining = activeTxns.get(branchName) ?? 0;
      if (remaining > 0 && !force) {
        releaseGate();
        throw new Error(
          `Drain timed out after ${timeoutMs} ms on branch "${branchName}" with ${remaining} active transaction(s) still open; pass force=true (--force) to override`,
        );
      }
    }

    return releaseGate;
  };

  const closeIdleBackendsForMachine = async (machineId: string): Promise<void> => {
    const toClose: PgBackendConnection[] = [];
    for (const [key, list] of idlePool.entries()) {
      if (key.startsWith(`${machineId}:`)) {
        toClose.push(...list);
        idlePool.delete(key);
      }
    }
    await Promise.all(toClose.map((b) => b.close().catch(() => undefined)));
  };

  const closeAllIdleBackends = async (): Promise<void> => {
    const toClose: PgBackendConnection[] = [];
    for (const list of idlePool.values()) toClose.push(...list);
    idlePool.clear();
    await Promise.all(toClose.map((b) => b.close().catch(() => undefined)));
  };

  const checkoutIdleBackend = (
    machineId: string,
    user: string,
    database: string,
    preferredClientId: number,
  ): PgBackendConnection | null => {
    const key = `${machineId}:${user}:${database}`;
    const list = idlePool.get(key);
    if (!list) return null;
    // Prefer a backend last used by the same client so session GUCs stay warm with 0 reset cost.
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i]!.lastClientId === preferredClientId) {
        const [conn] = list.splice(i, 1);
        if (list.length === 0) idlePool.delete(key);
        if (conn!.isAlive()) return conn!;
        conn!.close().catch(() => undefined);
      }
    }
    while (list.length > 0) {
      const conn = list.pop()!;
      if (conn.isAlive()) {
        if (list.length === 0) idlePool.delete(key);
        return conn;
      }
      conn.close().catch(() => undefined);
    }
    idlePool.delete(key);
    return null;
  };

  const returnIdleBackend = (branchName: string, conn: PgBackendConnection): void => {
    if (!conn.isAlive() || drainGates.has(branchName)) {
      conn.close().catch(() => undefined);
      return;
    }
    const key = `${conn.machineId}:${conn.user}:${conn.database}`;
    const list = idlePool.get(key) ?? [];
    if (list.length >= MAX_IDLE_BACKENDS_PER_KEY) {
      conn.close().catch(() => undefined);
      return;
    }
    list.push(conn);
    idlePool.set(key, list);
  };

  const ensureAwake = async (branchName: string): Promise<number> => {
    const existing = inflightWakes.get(branchName);
    if (existing) return existing;

    const task = (async () => {
      const phase = await syncBranchPhase(client, store, branchName);
      if (phase === "running") return 0;

      const b = store.requireBranch(branchName);
      b.lastPhase = "waking";
      store.upsertBranch(b);
      emit({ type: "wake-start", branch: branchName, detail: `Waking ${branchName} from ${phase}` });

      const { durationMs } = await wakeBranch(client, store, branchName);
      emit({
        type: "wake-done",
        branch: branchName,
        durationMs,
        detail: `Woke ${branchName} in ${durationMs} ms`,
      });
      return durationMs;
    })()
      .catch((err) => {
        emit({
          type: "wake-error",
          branch: branchName,
          detail: err instanceof Error ? err.message : String(err),
        });
        throw err;
      })
      .finally(() => {
        inflightWakes.delete(branchName);
      });

    inflightWakes.set(branchName, task);
    return task;
  };

  const drainAndHibernate = async (
    branchName: string,
    auto = false,
    hibOpts?: { force?: boolean; drainTimeoutMs?: number },
  ): Promise<{ branch: ReturnType<StateStore["requireBranch"]>; durationMs: number }> => {
    if (inflightHibernates.has(branchName)) {
      throw new Error(`Branch "${branchName}" is already hibernating`);
    }
    inflightHibernates.add(branchName);
    let release: (() => void) | undefined;
    try {
      release = await acquireDrain(branchName, {
        force: hibOpts?.force,
        timeoutMs: hibOpts?.drainTimeoutMs,
      });
      store.reload();
      const b = store.requireBranch(branchName);
      await closeIdleBackendsForMachine(b.machineId);
      const parked = parkedConns.get(branchName) ?? 0;
      const result = await virtaxHibernateBranch(client, store, branchName);
      if (parked > 0) totalHibernatesPreservingClients++;
      emit({
        type: "auto-hibernate",
        branch: branchName,
        durationMs: result.durationMs,
        detail: `${auto ? "Auto-hibernated" : "Hibernated"} ${branchName} (${result.durationMs} ms; ${parked} client session${parked === 1 ? "" : "s"} parked alive)`,
      });
      return result;
    } finally {
      release?.();
      inflightHibernates.delete(branchName);
    }
  };

  const startShadowSession = async (
    sourceBranch: string,
    candidateBranch: string,
    shadowOpts?: { maxQueue?: number; ignoreNonDeterministic?: boolean },
  ): Promise<ShadowReport> => {
    if (sourceBranch === candidateBranch) {
      throw new Error(`Cannot shadow branch "${sourceBranch}" onto itself`);
    }
    store.reload();
    store.requireBranch(sourceBranch);
    store.requireBranch(candidateBranch);

    const existing = shadowSessions.get(sourceBranch);
    if (existing) {
      const prevReport = await existing.stop({ drainMs: 500 });
      lastShadowReports.set(sourceBranch, prevReport);
      shadowSessions.delete(sourceBranch);
    }

    // Wake candidate before shadowing so initial replay measures true query latency, not wake time.
    await ensureAwake(candidateBranch);

    const session = new ShadowSession({
      client,
      store,
      sourceBranch,
      candidateBranch,
      ensureAwake,
      maxQueue: shadowOpts?.maxQueue,
      ignoreNonDeterministic: shadowOpts?.ignoreNonDeterministic,
      onDivergence: (sample) => {
        emit({
          type: "shadow-divergence",
          branch: sourceBranch,
          detail: `Shadow ${sourceBranch} -> ${candidateBranch} [${sample.kind}] ${sample.shadowSqlState ?? sample.shadowHash ?? ""} on "${sample.sql.slice(0, 72)}"`,
        });
      },
    });
    shadowSessions.set(sourceBranch, session);
    emit({
      type: "shadow-start",
      branch: sourceBranch,
      detail: `Started TLS+SCRAM wire shadow: ${sourceBranch} -> ${candidateBranch} (maxQueue=${session.maxQueue})`,
    });
    return session.getReport();
  };

  const stopShadowSession = async (sourceBranch: string, drainMs = 2000): Promise<ShadowReport | null> => {
    const sess = shadowSessions.get(sourceBranch);
    if (!sess) return lastShadowReports.get(sourceBranch) ?? null;
    shadowSessions.delete(sourceBranch);
    const report = await sess.stop({ drainMs });
    lastShadowReports.set(sourceBranch, report);
    emit({
      type: "shadow-stop",
      branch: sourceBranch,
      detail: `Stopped shadow ${sourceBranch} -> ${report.candidateBranch} (replayed=${report.replayedQueries}, errDiv=${report.errorDivergences}, hashDiv=${report.checksumDivergences}, p95Ratio=${report.p95Ratio}x)`,
    });
    return report;
  };

  const drainShadowSession = async (sourceBranch: string, timeoutMs = 30_000): Promise<ShadowReport | null> => {
    const sess = shadowSessions.get(sourceBranch);
    if (!sess) return lastShadowReports.get(sourceBranch) ?? null;
    return sess.drain(timeoutMs);
  };

  const getShadowSessionReport = (sourceBranch: string, policy?: ShadowGatePolicy): ShadowReport | null => {
    const sess = shadowSessions.get(sourceBranch);
    if (sess) return sess.getReport(policy);
    const prev = lastShadowReports.get(sourceBranch);
    if (!prev) return null;
    return policy ? { ...prev, gate: evaluateShadowReport(prev, policy) } : prev;
  };

  const listAllShadowReports = (): ShadowReport[] => {
    const out: ShadowReport[] = [];
    for (const sess of shadowSessions.values()) {
      out.push(sess.getReport());
    }
    for (const [src, rep] of lastShadowReports.entries()) {
      if (!shadowSessions.has(src)) out.push(rep);
    }
    return out;
  };

  const drainAndPromote = async (
    source: string,
    target = "main",
    promoteOpts?: { shadowGate?: ShadowGatePolicy; captureSafetyPoint?: boolean; destroyOld?: boolean; force?: boolean; drainTimeoutMs?: number },
  ) => {
    if (promoteOpts?.shadowGate) {
      const activeSess = shadowSessions.get(target);
      let shadowReport: ShadowReport | null = null;
      if (activeSess && activeSess.candidateBranch === source) {
        shadowReport = await activeSess.drain(30_000);
      } else {
        const last = lastShadowReports.get(target);
        if (last && last.candidateBranch === source) {
          shadowReport = last;
        }
      }
      if (!shadowReport) {
        const msg = `Shadow gate blocked promote ${source} -> ${target}: no shadow session recorded for ${target} -> ${source}`;
        emit({ type: "shadow-gate-blocked", branch: target, detail: msg });
        throw new Error(msg);
      }
      const gate = evaluateShadowReport(shadowReport, promoteOpts.shadowGate);
      if (!gate.passed) {
        const msg = `Shadow gate blocked promote ${source} -> ${target}: ${gate.reasons.join("; ")}`;
        emit({ type: "shadow-gate-blocked", branch: target, detail: msg });
        throw new Error(msg);
      }
      if (activeSess && activeSess.candidateBranch === source) {
        await stopShadowSession(target, 500);
      }
    } else {
      // Stop any shadow targeting the branch being promoted/replaced so stale tunnels don't linger.
      if (shadowSessions.has(target)) {
        await stopShadowSession(target, 500);
      }
    }

    const release = await acquireDrain(target, {
      force: promoteOpts?.force,
      timeoutMs: promoteOpts?.drainTimeoutMs,
    });
    try {
      store.reload();
      const oldTarget = store.getBranch(target);
      if (oldTarget) {
        await closeIdleBackendsForMachine(oldTarget.machineId);
      }
      const parked = parkedConns.get(target) ?? 0;
      const result = await virtaxPromoteBranch(client, store, source, target, {
        captureSafetyPoint: promoteOpts?.captureSafetyPoint,
        destroyOld: promoteOpts?.destroyOld,
      });
      if (parked > 0) totalPromotesPreservingClients++;
      emit({
        type: "promote",
        branch: result.targetName,
        durationMs: result.promoteMs,
        detail: `Promoted ${result.sourceName} -> ${result.targetName} (${parked} parked client${parked === 1 ? "" : "s"} seamlessly re-routed)`,
      });
      return result;
    } finally {
      release();
    }
  };

  const drainAndMove = async (
    branchName: string,
    moveOpts?: { to?: NodeName; heldStillAtMostMs?: number; force?: boolean; drainTimeoutMs?: number },
  ) => {
    const release = await acquireDrain(branchName, {
      force: moveOpts?.force,
      timeoutMs: moveOpts?.drainTimeoutMs,
    });
    try {
      store.reload();
      const existing = store.requireBranch(branchName);
      await closeIdleBackendsForMachine(existing.machineId);
      const parked = parkedConns.get(branchName) ?? 0;
      const result = await virtaxMoveBranch(client, store, branchName, moveOpts);
      if (parked > 0) totalMovesPreservingClients++;
      emit({
        type: "move",
        branch: branchName,
        durationMs: result.durationMs,
        detail: `Live-migrated ${branchName} ${result.fromWorker} -> ${result.toWorker} (${result.durationMs} ms, ${parked} parked TLS client${parked === 1 ? "" : "s"} preserved)`,
      });
      return result;
    } finally {
      release();
    }
  };

  const drainAndFailover = async (
    branchName: string,
    foOpts?: { to?: NodeName; fromPointId?: string; autoRearm?: boolean },
  ) => {
    // Emergency worker-loss failover forces drain clear after brief grace since dead worker backends cannot respond.
    const release = await acquireDrain(branchName, { force: true, timeoutMs: 50 });
    let result: Awaited<ReturnType<typeof virtaxFailoverBranch>>;
    let previousSyncWalMode: "hot-standby" | "wal-disk" | undefined;
    let previousSyncWalSlot: string | undefined;
    try {
      store.reload();
      const existing = store.requireBranch(branchName);
      if (existing.syncWal) {
        previousSyncWalMode = existing.syncWal.mode ?? "wal-disk";
        previousSyncWalSlot = existing.syncWal.slotName;
      }
      // Close dead primary idle pool in background so cutover isn't delayed waiting for dead tunnels.
      void closeIdleBackendsForMachine(existing.machineId).catch(() => undefined);
      const parked = parkedConns.get(branchName) ?? 0;
      const prewarmed = await takePrewarmedStandbyConn(branchName, existing.syncWal?.walMachineId);
      // Cut over while holding the drain lock, then release parked clients BEFORE optional auto-rearm.
      result = await virtaxFailoverBranch(client, store, branchName, {
        to: foOpts?.to,
        fromPointId: foOpts?.fromPointId,
        autoRearm: false,
        prewarmedStandbyConn: prewarmed,
      });
      // Recycle the already-authenticated promoted standby socket straight into the primary idle pool
      // so the very first waiting client resumes with 0 ms dial/SCRAM latency!
      if (prewarmed) {
        if (prewarmed.isAlive() && result.newMachineId === prewarmed.machineId) {
          prewarmed.lastClientId = 0;
          returnIdleBackend(branchName, prewarmed);
        } else {
          void prewarmed.close().catch(() => undefined);
        }
      }
      if (parked > 0) totalFailoversPreservingClients++;
      emit({
        type: "failover",
        branch: branchName,
        durationMs: result.failoverMs,
        detail: `Failed over ${branchName} ${result.fromWorker} -> ${result.toWorker} (${result.walReplayMode}, ${result.failoverMs} ms, flip ${result.promoteFlipMs ?? "n/a"} ms, RPO ${result.rpoSeconds}s, ${parked} parked client${parked === 1 ? "" : "s"} preserved)`,
      });
    } finally {
      release();
    }

    if (foOpts?.autoRearm && previousSyncWalMode) {
      const rearm = await tryAutoRearmSyncWal(client, store, branchName, {
        mode: previousSyncWalMode,
        slotName: previousSyncWalSlot,
      });
      result = { ...result, ...rearm };
      if (rearm.rearmed) {
        store.reload();
        const refreshed = store.getBranch(branchName);
        if (refreshed) void ensurePrewarmedStandbyConn(refreshed);
      }
    }
    return result;
  };

  const checkAndTriggerAutonomousFailover = (
    branchName: string,
    trigger: "health-probe" | "backend-eof",
  ): Promise<AutonomousFailoverRecord | null> => {
    const existing = inflightFailovers.get(branchName);
    if (existing) return existing;

    const task = (async (): Promise<AutonomousFailoverRecord | null> => {
      if (inflightHibernates.has(branchName) || drainGates.has(branchName)) return null;
      store.reload();
      const b = store.getBranch(branchName);
      if (!b || !b.syncWal || b.lastPhase !== "running") return null;

      const tDetect0 = Date.now();
      let confirmedDead = false;
      try {
        const m = await client.machine.get(b.machineId as MachineId);
        if (m.phase !== "running") {
          confirmedDead = true;
        } else {
          // Check if primary worker node is already marked dead in Raft.
          try {
            const nodes = await client.node.list({ kind: "worker" });
            const myWorker = nodes.find((n) => n.name === (m.on ?? b.workerNode));
            if (myWorker && myWorker.health === "dead") {
              confirmedDead = true;
            }
          } catch {
            // ignore transient node.list errors
          }

          // When the VM still reports running, verify port 5432 is actually reachable over
          // a real PG SSLRequest probe (catches kill -9 virtax-vmm before Raft phase transition
          // AND catches an in-guest postmaster crash!).
          if (!confirmedDead && typeof client.machine.tunnel === "function") {
            const probeTimeoutMs = trigger === "backend-eof" ? 300 : 1000;
            const probePg5432 = async (): Promise<boolean> => {
              let probeTun: Awaited<ReturnType<Client["machine"]["tunnel"]>> | undefined;
              try {
                probeTun = await Promise.race([
                  client.machine.tunnel(b.machineId as MachineId, 5432),
                  new Promise<never>((_, rej) => setTimeout(() => rej(new Error("tunnel-timeout")), probeTimeoutMs)),
                ]);
                const sslReq = Buffer.alloc(8);
                sslReq.writeInt32BE(8, 0);
                sslReq.writeInt32BE(SSL_REQUEST_CODE, 4);
                await probeTun.write(sslReq);
                const gotReply = await Promise.race([
                  (async () => {
                    for await (const chunk of probeTun!.output) {
                      if (chunk.length > 0) return true;
                    }
                    return false;
                  })(),
                  new Promise<boolean>((r) => setTimeout(() => r(false), probeTimeoutMs)),
                ]);
                return gotReply;
              } catch {
                return false;
              } finally {
                await probeTun?.close().catch(() => undefined);
              }
            };
            const alive = await probePg5432();
            if (alive) {
              consecutiveHealthFailures.delete(branchName);
              return null;
            }
            if (trigger === "backend-eof") {
              confirmedDead = true;
            } else {
              const threshold = Math.max(1, autoFailoverCfg.failureThreshold ?? 2);
              const count = (consecutiveHealthFailures.get(branchName) ?? 0) + 1;
              consecutiveHealthFailures.set(branchName, count);
              if (count >= threshold) confirmedDead = true;
            }
          }
        }
      } catch {
        const threshold = Math.max(1, autoFailoverCfg.failureThreshold ?? 2);
        const count = (consecutiveHealthFailures.get(branchName) ?? 0) + 1;
        consecutiveHealthFailures.set(branchName, count);
        if (count >= threshold) confirmedDead = true;
      }

      if (!confirmedDead) return null;
      consecutiveHealthFailures.delete(branchName);

      // Stop the detection clock BEFORE cutover and standby rearm so detectionMs reflects
      // pure failure-detection latency rather than failoverMs + rearmMs.
      const detectedAtMs = Date.now();
      const detectionMs = Math.max(0, detectedAtMs - tDetect0);
      const detectedAt = new Date(detectedAtMs).toISOString();
      const prevSyncWalMode = b.syncWal.mode ?? "wal-disk";
      const prevSyncWalSlot = b.syncWal.slotName;

      // Cut over immediately (autoRearm: false) so in-flight & parked TLS clients resume
      // writing within <1-2s without blocking on background standby re-arming.
      const res = await drainAndFailover(branchName, {
        autoRearm: false,
      });
      totalAutonomousFailovers++;
      const rec: AutonomousFailoverRecord = {
        branch: branchName,
        trigger,
        detectedAt,
        detectedAtMs,
        detectionMs,
        failoverMs: res.failoverMs,
        ...(res.walReplayMs !== undefined ? { promoteMs: res.walReplayMs } : {}),
        ...(res.promoteFlipMs !== undefined ? { promoteFlipMs: res.promoteFlipMs } : {}),
        fromWorker: res.fromWorker,
        toWorker: res.toWorker,
        oldMachineId: res.oldMachineId,
        newMachineId: res.newMachineId,
        pointId: res.pointId,
        rpoSeconds: res.rpoSeconds,
        walReplayMode: res.walReplayMode,
        ...(res.policyPersisted !== undefined ? { policyPersisted: res.policyPersisted } : {}),
      };

      if (autoFailoverCfg.autoRearm === true && prevSyncWalMode) {
        const rearmTask = tryAutoRearmSyncWal(client, store, branchName, {
          mode: prevSyncWalMode,
          slotName: prevSyncWalSlot,
        })
          .then(async (rearm) => {
            rec.rearmed = rearm.rearmed;
            if (rearm.rearmMs !== undefined) rec.rearmMs = rearm.rearmMs;
            if (rearm.rearmStandbyWorker) rec.rearmStandbyWorker = rearm.rearmStandbyWorker;
            if (rearm.rearmed) {
              store.reload();
              const refreshed = store.getBranch(branchName);
              if (refreshed) await ensurePrewarmedStandbyConn(refreshed);
            }
            return rearm;
          })
          .catch((err) => {
            rec.rearmed = false;
            return {
              rearmed: false,
              rearmDeferredReason: err instanceof Error ? err.message : String(err),
            };
          })
          .finally(() => {
            if (inflightRearms.get(branchName) === rearmTask) {
              inflightRearms.delete(branchName);
            }
          });
        inflightRearms.set(branchName, rearmTask);
      }

      autonomousFailovers.push(rec);
      emit({
        type: "autonomous-failover",
        branch: branchName,
        durationMs: rec.failoverMs,
        detail: `Autonomous failover (${trigger}) ${rec.fromWorker} -> ${rec.toWorker} in ${rec.failoverMs} ms (detect ${rec.detectionMs} ms, promote ${rec.promoteMs ?? "n/a"} ms, RPO=${rec.rpoSeconds}s)`,
      });
      for (const fn of autonomousFailoverWaiters.splice(0, autonomousFailoverWaiters.length)) {
        fn(rec);
      }
      return rec;
    })()
      .catch((err) => {
        emit({
          type: "error",
          branch: branchName,
          detail: `Autonomous failover error for ${branchName}: ${err instanceof Error ? err.message : String(err)}`,
        });
        return null;
      })
      .finally(() => {
        inflightFailovers.delete(branchName);
      });

    inflightFailovers.set(branchName, task);
    return task;
  };

  const rescueActiveCopyStreamsForDdl = async (
    branchName: string,
    victims: ActiveCopyOutStream[],
  ): Promise<void> => {
    if (victims.length === 0) return;
    const tDdl0 = Date.now();
    for (const v of victims) {
      v.rescueRequested = true;
      v.rescueSignalResolve?.();
    }
    // Wait briefly for each streaming pump to pause cleanly at its exact delivered row boundary N.
    await Promise.all(
      victims.map((v) =>
        v.pausedAtBoundary
          ? Promise.resolve()
          : new Promise<void>((resolve) => {
              const t = setTimeout(resolve, 1500);
              t.unref?.();
              v.pauseWaiters.push(() => {
                clearTimeout(t);
                resolve();
              });
            }),
      ),
    );

    const offloadName = `${branchName}-copyrescue-${Date.now().toString(36).slice(-5)}-${randomInt(100, 999)}`;
    const tFork0 = Date.now();
    let forked: Awaited<ReturnType<typeof forkBranch>>;
    try {
      forked = await forkBranch(client, store, branchName, offloadName, {
        autoHibernateSec: 60,
        scrubMode: "none",
        rotatePassword: false,
        isolateNetwork: false,
        allowEgress: false,
      });
    } catch {
      for (const v of victims) {
        v.forkReadyResolve?.(null);
      }
      return;
    }
    const forkMs = Date.now() - tFork0;

    // Terminate the primary COPY backends immediately so ALTER TABLE's AccessExclusiveLock
    // acquires without waiting for the long COPY to drain!
    await Promise.all(
      victims.map(async (v) => {
        const pid = v.conn.backendPid;
        const secret = v.conn.backendSecret;
        const mId = v.conn.machineId;
        if (pid > 0 && secret > 0) {
          try {
            const cancelTunnel = await client.machine.tunnel(mId as MachineId, 5432);
            try {
              await cancelTunnel.write(encodeCancelRequest(pid, secret));
              await cancelTunnel.end().catch(() => undefined);
            } finally {
              await cancelTunnel.close().catch(() => undefined);
            }
          } catch {
            // best-effort cancel before terminate
          }
        }
        await v.conn.close().catch(() => undefined);
        if (pid > 0) {
          await runBranchSQL(client, store, branchName, `SELECT pg_terminate_backend(${pid});`, v.database).catch(
            () => undefined,
          );
        }
      }),
    );

    const ddlUnblockedMs = Date.now() - tDdl0;
    let remaining = victims.length;
    let destroyPromise: Promise<void> | null = null;
    const releaseFork = async () => {
      remaining--;
      if (remaining <= 0 && !destroyPromise) {
        destroyPromise = virtaxDestroyBranch(client, store, offloadName).catch(() => undefined);
      }
      if (destroyPromise) await destroyPromise;
    };

    const info: RescuedCopyForkInfo = {
      offloadName,
      machineId: forked.branch.machineId,
      password: forked.branch.password,
      forkMs,
      ddlUnblockedMs,
      releaseFork,
    };
    for (const v of victims) {
      v.forkReadyResolve?.(info);
    }
  };

  const runOffloadedQueryOnWarmFork = async (
    branchName: string,
    user: string,
    database: string,
    clientAppName: string,
    rawQueryFrame: Buffer,
    sql: string,
    reason: "hint" | "ddl-contention",
    clientStream: NodeDuplex,
  ): Promise<void> => {
    const tFork0 = Date.now();
    const offloadName = `${branchName}-offload-${Date.now().toString(36).slice(-5)}-${randomInt(100, 999)}`;
    const forked = await forkBranch(client, store, branchName, offloadName, {
      autoHibernateSec: 60,
    });
    const forkMs = Date.now() - tFork0;
    let conn: PgBackendConnection | null = null;
    try {
      const tQuery0 = Date.now();
      conn = await openBackendConnection(
        client,
        forked.branch.machineId,
        user,
        database,
        forked.branch.password,
        { application_name: `${clientAppName}-fork-offload` },
      );
      await conn.write(rawQueryFrame);
      while (true) {
        const frame = await conn.readFrame();
        if (!frame) throw new Error("Fork offload backend closed mid-query");
        await writeToStream(clientStream, frame.raw);
        if (frame.type === "Z") break;
      }
      const queryMs = Date.now() - tQuery0;
      totalForkOffloads++;
      const rec: ForkOffloadRecord = {
        at: new Date().toISOString(),
        branch: branchName,
        offloadBranch: offloadName,
        reason,
        forkMs,
        queryMs,
        sqlPreview: sql.slice(0, 120),
      };
      forkOffloads.push(rec);
      emit({
        type: "fork-offload",
        branch: branchName,
        durationMs: forkMs + queryMs,
        detail: `Offloaded analytical SELECT (${reason}) onto warm CoW fork "${offloadName}" (fork ${forkMs} ms, query ${queryMs} ms)`,
      });
    } finally {
      await conn?.close().catch(() => undefined);
      await virtaxDestroyBranch(client, store, offloadName).catch(() => undefined);
    }
  };

  const drainAndCompact = async (
    branchName: string,
    compactOpts?: { captureSafetyPoint?: boolean; scrubMode?: "auto" | "extension" | "vacuum" | "none"; on?: NodeName; force?: boolean; drainTimeoutMs?: number },
  ) => {
    const release = await acquireDrain(branchName, {
      force: compactOpts?.force,
      timeoutMs: compactOpts?.drainTimeoutMs,
    });
    try {
      store.reload();
      const existing = store.requireBranch(branchName);
      await closeIdleBackendsForMachine(existing.machineId);
      const parked = parkedConns.get(branchName) ?? 0;
      const result = await virtaxCompactBranch(client, store, branchName, compactOpts);
      if (parked > 0) totalCompactsPreservingClients++;
      emit({
        type: "compact",
        branch: branchName,
        durationMs: result.compactedMs,
        detail: `Compacted ${branchName} CoW depth ${result.previousCowDepth} -> ${result.newCowDepth} (${result.compactedMs} ms, ${parked} parked TLS client${parked === 1 ? "" : "s"} preserved)`,
      });
      return result;
    } finally {
      release();
    }
  };

  // ─── PostgreSQL v3 Connection Handler ───

  const handlePassthroughClient = (rawSocket: Socket) => {
    clientSockets.add(rawSocket);
    let stream: NodeDuplex = rawSocket;
    let buffer = Buffer.alloc(0);
    let routed = false;
    let boundBranch: string | null = null;
    let tunnelClosed = false;
    let tunnelRef: { write(b: Uint8Array): Promise<void>; end(): Promise<void>; close(): Promise<void> } | null = null;

    const startupTimer = setTimeout(() => {
      if (!routed && !stream.destroyed) stream.destroy();
    }, 15_000);
    startupTimer.unref?.();

    const sendPgError = (msg: string, sqlState = "08006") => {
      clearTimeout(startupTimer);
      if (!stream.destroyed) {
        stream.write(encodeErrorResponse(msg, sqlState));
        stream.end();
      }
    };

    const cleanup = () => {
      clearTimeout(startupTimer);
      clientSockets.delete(rawSocket);
      clientSockets.delete(stream);
      if (boundBranch) {
        bumpMap(parkedConns, boundBranch, -1);
        bumpActiveTxn(boundBranch, -1);
        emit({
          type: "disconnect",
          branch: boundBranch,
          detail: `Client disconnected (${parkedConns.get(boundBranch) ?? 0} active)`,
        });
        boundBranch = null;
      }
      if (tunnelRef && !tunnelClosed) {
        tunnelClosed = true;
        tunnelRef.close().catch(() => undefined);
      }
    };

    const bindLifecycle = (s: NodeDuplex) => {
      s.on("error", cleanup);
      s.on("close", cleanup);
    };
    bindLifecycle(rawSocket);

    const onStartupData = async (chunk: Buffer) => {
      if (routed) return;
      buffer = Buffer.concat([buffer, chunk]);

      while (!routed) {
        const inspected = inspectStartupPacket(buffer);
        if (inspected.kind === "incomplete") return;

        if (inspected.kind === "cancel-request") {
          rawSocket.end();
          void forwardCancelRequest(inspected.pid, inspected.secretKey);
          return;
        }

        if (inspected.kind === "gssenc-request") {
          buffer = buffer.subarray(inspected.consumed);
          stream.write(SSL_DENY_BYTE);
          continue;
        }

        if (inspected.kind === "ssl-request") {
          buffer = buffer.subarray(inspected.consumed);
          if (cert && stream === rawSocket) {
            rawSocket.write(SSL_ACCEPT_BYTE);
            rawSocket.removeListener("data", onStartupData);
            rawSocket.removeListener("error", cleanup);
            rawSocket.removeListener("close", cleanup);
            const tlsSock = new TLSSocket(rawSocket, { isServer: true, key: cert.key, cert: cert.cert });
            tlsSessions++;
            stream = tlsSock;
            clientSockets.add(tlsSock);
            bindLifecycle(tlsSock);
            tlsSock.on("data", onStartupData);
            return;
          }
          stream.write(SSL_DENY_BYTE);
          continue;
        }

        if (inspected.kind === "unknown") {
          sendPgError("Unsupported PostgreSQL startup packet", "0A000");
          return;
        }

        routed = true;
        clearTimeout(startupTimer);
        stream.pause();
        stream.removeListener("data", onStartupData);

        const trailing = buffer.subarray(inspected.consumed);
        buffer = Buffer.alloc(0);

        store.reload();
        const route = parseBranchRoute(inspected.params.database, defaultBranch);
        const branch = store.getBranch(route.branch);
        if (!branch) {
          sendPgError(
            `vxpg branch "${route.branch}" does not exist. Available: ${store.listBranches().map((b) => b.name).join(", ") || "(none)"}`,
            "3D000",
          );
          return;
        }

        boundBranch = branch.name;
        bumpMap(parkedConns, branch.name, 1);
        bumpActiveTxn(branch.name, 1);

        try {
          await ensureAwake(branch.name);
        } catch (err) {
          sendPgError(`Failed to wake vxpg branch "${branch.name}": ${err instanceof Error ? err.message : String(err)}`);
          return;
        }

        const freshBranch = store.requireBranch(branch.name);
        emit({
          type: "connect",
          branch: freshBranch.name,
          detail: `psql -> ${freshBranch.name}/${route.database} (machine ${freshBranch.machineId})`,
        });

        try {
          const tunnel = await withTransientRetry(
            () => client.machine.tunnel(freshBranch.machineId as MachineId, 5432),
            { attempts: 4, baseDelayMs: 200 },
          );
          tunnelRef = tunnel;

          const rewrittenParams = { ...inspected.params, database: route.database };
          await tunnel.write(encodeStartupMessage(rewrittenParams, inspected.protocolVersion));
          if (trailing.length > 0) await tunnel.write(trailing);

          let writeChain = Promise.resolve();
          stream.on("data", (data: Buffer) => {
            lastActiveMs.set(freshBranch.name, Date.now());
            const copy = new Uint8Array(data);
            writeChain = writeChain
              .then(() => tunnel.write(copy))
              .catch(() => {
                if (!stream.destroyed) stream.destroy();
              });
          });
          stream.on("end", () => {
            writeChain.finally(() => {
              tunnel.end().catch(() => undefined);
            });
          });
          stream.resume();

          (async () => {
            try {
              for await (const out of tunnel.output) {
                if (stream.destroyed) break;
                lastActiveMs.set(freshBranch.name, Date.now());
                await writeToStream(stream, out);
              }
            } catch {
              // tunnel ended
            } finally {
              if (!stream.destroyed) stream.end();
              cleanup();
            }
          })();
        } catch (err) {
          sendPgError(`Tunnel to vxpg branch "${freshBranch.name}" failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    };

    rawSocket.on("data", onStartupData);
  };

  const handleMultiplexClient = (rawSocket: Socket) => {
    const clientId = nextClientId++;
    clientSockets.add(rawSocket);
    let stream: NodeDuplex = rawSocket;
    let isTls = false;
    let closed = false;
    let boundBranch: string | null = null;
    let user = "postgres";
    let targetDb = "postgres";
    let clientAppName = "vxpg-client";
    let sessionKey: string | null = null;

    // Startup buffer + frame queue
    let rawBuf: Buffer = Buffer.alloc(0);
    let stage: "startup" | "auth-first" | "auth-final" | "ready" = "startup";
    let scramServer: ReturnType<typeof createScramServerSession> | null = null;

    // Multiplexed backend state
    let pinned: PgBackendConnection | null = null;
    let pinnedFromPool = false;
    let forwardedAnyInTurn = false;
    let turnReplayBufs: Buffer[] = [];
    let turnReplaySql = "";
    let pendingSyncs = 0;
    let hasUnsyncedExtended = false;
    let sessionPinnedReason: string | null = null;
    let activeDdlBranch: string | null = null;
    let activeCopy: ActiveCopyOutStream | null = null;
    let txStatus: "I" | "T" | "E" = "I";
    let backendPumpPromise: Promise<void> | null = null;

    // Virtual client session state rehydrated transparently across Hibernate -> Wake, Move & Promote
    const clientPreparedStmts = new Map<string, Buffer>();
    const clientSessionSets = new Map<string, string>();

    // Transaction-scoped shadow capture state (active only when sourceBranch has an active ShadowSession)
    let txShadowSession: ShadowSession | null = null;
    let txShadowAborted = false;
    let txShadowSteps: ShadowStep[] = [];
    let curFrontendFrames: Buffer[] = [];
    let curFrontendSqlParts: string[] = [];
    let definedStmtsInTurn = new Set<string>();
    let inFlightShadowSteps: Array<{ frames: Buffer[]; sqlText: string; startedAtHr: number; expectedZ: number }> = [];
    let curPrimaryHasher = new DataRowHasher();
    let curPrimarySqlState: string | null = null;
    let curPrimaryErrorMessage: string | null = null;

    const resetShadowCapture = (sess: ShadowSession | null) => {
      txShadowSession = sess;
      txShadowAborted = false;
      txShadowSteps = [];
      curFrontendFrames = [];
      curFrontendSqlParts = [];
      definedStmtsInTurn = new Set<string>();
      inFlightShadowSteps = [];
      curPrimaryHasher = new DataRowHasher();
      curPrimarySqlState = null;
      curPrimaryErrorMessage = null;
    };

    // Serialized frontend frame processing queue
    const frameQueue: PgFrame[] = [];
    let processingFrames = false;

    const startupTimer = setTimeout(() => {
      if (stage !== "ready" && !stream.destroyed) stream.destroy();
    }, 15_000);
    startupTimer.unref?.();

    const setSessionPin = (reason: string | null) => {
      if (reason && !sessionPinnedReason) {
        sessionPinnedReason = reason;
        pinnedSessions++;
        totalAutoPinnedSessions++;
        emit({
          type: "session-pin",
          branch: boundBranch ?? undefined,
          detail: `Auto-pinned client pid=${clientId} to dedicated backend (${reason}; CancelRequest preserved, auto-hibernate paused for this session)`,
        });
      } else if (!reason && sessionPinnedReason) {
        sessionPinnedReason = null;
        pinnedSessions = Math.max(0, pinnedSessions - 1);
      }
    };

    const releasePinned = (healthy: boolean) => {
      const conn = pinned;
      pinned = null;
      pinnedFromPool = false;
      forwardedAnyInTurn = false;
      turnReplayBufs = [];
      turnReplaySql = "";
      pendingSyncs = 0;
      hasUnsyncedExtended = false;
      setSessionPin(null);
      if (activeCopy) {
        const set = activeCopyStreams.get(activeCopy.branchName);
        set?.delete(activeCopy);
        if (set && set.size === 0) activeCopyStreams.delete(activeCopy.branchName);
        activeCopy.pausedAtBoundary = true;
        for (const w of activeCopy.pauseWaiters.splice(0)) w();
        activeCopy = null;
      }
      if (activeDdlBranch) {
        bumpMap(activeDdlCount, activeDdlBranch, -1);
        activeDdlBranch = null;
      }
      txStatus = "I";
      resetShadowCapture(null);
      if (conn && boundBranch) {
        if (healthy) {
          returnIdleBackend(boundBranch, conn);
        } else {
          conn.close().catch(() => undefined);
        }
        bumpActiveTxn(boundBranch, -1);
      } else if (conn) {
        conn.close().catch(() => undefined);
      }
    };

    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearTimeout(startupTimer);
      clientSockets.delete(rawSocket);
      clientSockets.delete(stream);
      if (sessionKey) {
        clientSessions.delete(sessionKey);
        sessionKey = null;
      }
      if (pinned) {
        // Never return an in-flight or mid-transaction backend to pool on client drop.
        releasePinned(false);
      }
      if (boundBranch) {
        const remaining = bumpMap(parkedConns, boundBranch, -1);
        emit({
          type: "disconnect",
          branch: boundBranch,
          detail: `Client disconnected (${remaining} parked)`,
        });
        boundBranch = null;
      }
    };

    const sendFatalAndClose = (msg: string, sqlState = "08006") => {
      clearTimeout(startupTimer);
      if (!stream.destroyed) {
        stream.write(encodeErrorResponse(msg, sqlState, "FATAL"));
        stream.end();
      }
    };

    const dialFreshBackend = async (branchName: string): Promise<PgBackendConnection> => {
      await ensureAwake(branchName);
      store.reload();
      const freshBranch = store.requireBranch(branchName);
      const fresh = await openBackendConnection(client, freshBranch.machineId, user, targetDb, freshBranch.password, {
        application_name: clientAppName,
      });
      if (clientSessionSets.size > 0 || clientPreparedStmts.size > 0) {
        const re = await fresh.rehydrateClientState(clientSessionSets, clientPreparedStmts);
        totalSetsRehydrated += re.setsRehydrated;
        totalStatementsRehydrated += re.stmtsRehydrated;
      }
      fresh.lastClientId = clientId;
      return fresh;
    };

    const runBackendPump = async (initialConn: PgBackendConnection, branchName: string): Promise<void> => {
      let conn = initialConn;
      const performCopyRescueSplice = async (copy: ActiveCopyOutStream): Promise<boolean> => {
        copy.pausedAtBoundary = true;
        for (const w of copy.pauseWaiters.splice(0)) w();
        const forkInfo = await copy.forkReadyPromise;
        if (!forkInfo) return false;

        const tSplice0 = Date.now();
        let forkConn: PgBackendConnection | null = null;
        let rowsSpliced = 0;
        let boundaryHashVerified = copy.rowsDelivered === 0;
        try {
          forkConn = await openBackendConnection(
            client,
            forkInfo.machineId,
            copy.user,
            copy.database,
            forkInfo.password,
            { application_name: `${copy.clientAppName}-copy-rescue` },
          );
          // Disable synchronize_seqscans so sequential heap scans on the warm CoW fork start
          // deterministically at block 0 and match primary's row 1..N byte-for-byte.
          await forkConn.write(encodeSimpleQuery("SET synchronize_seqscans = off"));
          while (true) {
            const sf = await forkConn.readFrame();
            if (!sf) throw new Error("Copy rescue fork closed during SET synchronize_seqscans");
            if (sf.type === "Z") break;
          }

          await forkConn.write(copy.rawQueryFrame);
          let forkRowsSeen = 0;
          let boundaryAborted = false;
          while (!closed) {
            const ff = await forkConn.readFrame();
            if (!ff) throw new Error("Copy rescue fork backend closed mid-stream");
            if (ff.type === "H") {
              if (!copy.copyOutHeaderSeen) {
                copy.copyOutHeaderSeen = true;
                await writeToStream(stream, ff.raw);
              }
              continue;
            }
            if (ff.type === "d") {
              forkRowsSeen++;
              if (forkRowsSeen <= copy.rowsDelivered) {
                if (forkRowsSeen === copy.rowsDelivered) {
                  const h = createHash("sha256").update(ff.payload).digest("hex");
                  if (h !== copy.lastRowSha256) {
                    boundaryAborted = true;
                    await writeToStream(
                      stream,
                      encodeErrorResponse(
                        "vxpg in-flight COPY rescue aborted: boundary row SHA-256 mismatch (non-deterministic scan order)",
                        "40001",
                        "ERROR",
                      ),
                    );
                    await writeToStream(stream, encodeReadyForQuery("I"));
                    break;
                  }
                  boundaryHashVerified = true;
                }
                continue;
              }
              await writeToStream(stream, ff.raw);
              rowsSpliced++;
              continue;
            }
            if (ff.type === "c" && copy.rowsDelivered > 0 && !boundaryHashVerified) {
              boundaryAborted = true;
              await writeToStream(
                stream,
                encodeErrorResponse(
                  "vxpg in-flight COPY rescue aborted: fork stream ended before delivered row boundary",
                  "40001",
                  "ERROR",
                ),
              );
              await writeToStream(stream, encodeReadyForQuery("I"));
              break;
            }
            await writeToStream(stream, ff.raw);
            if (ff.type === "Z") {
              const st = parseReadyForQueryStatus(ff);
              if (st) txStatus = st;
              break;
            }
          }

          if (!boundaryAborted) {
            const queryMs = Date.now() - tSplice0;
            totalForkOffloads++;
            totalInflightCopyRescues++;
            forkOffloads.push({
              at: new Date().toISOString(),
              branch: branchName,
              offloadBranch: forkInfo.offloadName,
              reason: "inflight-copy-rescue",
              forkMs: forkInfo.forkMs,
              queryMs,
              sqlPreview: copy.sql.slice(0, 120),
              rowsDeliveredBeforeRescue: copy.rowsDelivered,
              rowsSplicedFromFork: rowsSpliced,
              boundaryHashVerified,
              ddlUnblockedMs: forkInfo.ddlUnblockedMs,
            });
            emit({
              type: "fork-offload",
              branch: branchName,
              durationMs: forkInfo.forkMs + queryMs,
              detail: `Rescued in-flight COPY TO STDOUT onto warm CoW fork "${forkInfo.offloadName}" (pre-rescue ${copy.rowsDelivered} rows, spliced ${rowsSpliced} rows, SHA-256 boundary=${boundaryHashVerified}, DDL unblocked in ${forkInfo.ddlUnblockedMs} ms)`,
            });
          }
          return true;
        } finally {
          await forkConn?.close().catch(() => undefined);
          await forkInfo.releaseFork().catch(() => undefined);
          releasePinned(false);
        }
      };

      try {
        while (!closed && pinned === conn) {
          if (activeCopy && activeCopy.rescueRequested) {
            const spliced = await performCopyRescueSplice(activeCopy);
            if (spliced) return;
          }

          let frame: PgFrame | null = null;
          let readErr: unknown = null;
          let wokeForRescue = false;
          try {
            if (activeCopy && !activeCopy.rescueRequested) {
              const raced = await Promise.race([
                conn
                  .readFrame()
                  .then((f) => ({ kind: "frame" as const, frame: f }))
                  .catch(() => ({ kind: "frame" as const, frame: null })),
                activeCopy.rescueSignalPromise.then(() => ({ kind: "rescue" as const })),
              ]);
              if (raced.kind === "rescue") {
                wokeForRescue = true;
              } else {
                frame = raced.frame;
              }
            } else {
              frame = await conn.readFrame();
            }
          } catch (err) {
            readErr = err;
          }

          if (closed) return;

          if (wokeForRescue && activeCopy) {
            const spliced = await performCopyRescueSplice(activeCopy);
            if (spliced) return;
            continue;
          }

          if (!frame || readErr) {
            if (activeCopy && activeCopy.rescueRequested) {
              const spliced = await performCopyRescueSplice(activeCopy);
              if (spliced) return;
            }
            // If autonomous failover is enabled on a sync-WAL branch, detect primary VMM death
            // immediately and transparently replay ONLY safe single-statement read-only turns
            // (txStatus === 'I', zero bytes forwarded). Mid-flight writes receive clean PG 08006
            // + ReadyForQuery('I') on the intact TLS socket so commits are never double-applied.
            if (autoFailoverCfg.enabled) {
              const foRec = await checkAndTriggerAutonomousFailover(branchName, "backend-eof");
              if (
                foRec &&
                !forwardedAnyInTurn &&
                txStatus === "I" &&
                turnReplayBufs.length > 0 &&
                isSafeReadRetry(turnReplaySql) &&
                !closed
              ) {
                totalReadRetriesAcrossFailover++;
                conn.close().catch(() => undefined);
                pinnedFromPool = false;
                const fresh = await dialFreshBackend(branchName);
                if (closed) {
                  fresh.close().catch(() => undefined);
                  return;
                }
                pinned = fresh;
                conn = fresh;
                curPrimaryHasher = new DataRowHasher();
                curPrimarySqlState = null;
                curPrimaryErrorMessage = null;
                if (inFlightShadowSteps.length > 0) {
                  inFlightShadowSteps[0]!.startedAtHr = performance.now();
                }
                for (const b of turnReplayBufs) {
                  await conn.write(b);
                }
                continue;
              }
            }
            // Transparent retry if a pooled idle backend closed before sending any bytes in this turn.
            if (!forwardedAnyInTurn && pinnedFromPool && turnReplayBufs.length > 0) {
              conn.close().catch(() => undefined);
              pinnedFromPool = false;
              const fresh = await dialFreshBackend(branchName);
              if (closed) {
                fresh.close().catch(() => undefined);
                return;
              }
              pinned = fresh;
              conn = fresh;
              curPrimaryHasher = new DataRowHasher();
              curPrimarySqlState = null;
              curPrimaryErrorMessage = null;
              if (inFlightShadowSteps.length > 0) {
                inFlightShadowSteps[0]!.startedAtHr = performance.now();
              }
              for (const b of turnReplayBufs) {
                await conn.write(b);
              }
              continue;
            }
            const errMsg = readErr instanceof Error ? readErr.message : "Backend tunnel closed unexpectedly";
            await writeToStream(stream, encodeErrorResponse(errMsg, "08006", "ERROR"));
            await writeToStream(stream, encodeReadyForQuery("I"));
            releasePinned(false);
            return;
          }

          forwardedAnyInTurn = true;
          lastActiveMs.set(branchName, Date.now());

          if (txShadowSession && !txShadowAborted) {
            if (frame.type === "G" || frame.type === "H" || frame.type === "W") {
              txShadowAborted = true;
            } else if (frame.type === "D") {
              curPrimaryHasher.update(frame.payload);
            } else if (frame.type === "E") {
              const ef = extractErrorFields(frame.payload);
              curPrimarySqlState = ef.sqlState;
              curPrimaryErrorMessage = ef.message;
            } else if (frame.type === "Z") {
              const completed = inFlightShadowSteps.shift();
              if (completed) {
                txShadowSteps.push({
                  frames: completed.frames,
                  sqlText: completed.sqlText,
                  expectedZ: completed.expectedZ,
                  primaryMs: Number((performance.now() - completed.startedAtHr).toFixed(2)),
                  primarySqlState: curPrimarySqlState,
                  primaryErrorMessage: curPrimaryErrorMessage,
                  primaryRowCount: curPrimaryHasher.rowCount,
                  primaryDataHash: curPrimaryHasher.digest(),
                });
              }
              curPrimaryHasher = new DataRowHasher();
              curPrimarySqlState = null;
              curPrimaryErrorMessage = null;
            }
          }

          if (activeCopy) {
            if (frame.type === "H") {
              activeCopy.copyOutHeaderSeen = true;
            } else if (frame.type === "d") {
              if (activeCopy.rescueRequested) {
                const spliced = await performCopyRescueSplice(activeCopy);
                if (spliced) return;
              }
              await writeToStream(stream, frame.raw);
              activeCopy.rowsDelivered++;
              activeCopy.bytesDelivered += frame.payload.length;
              activeCopy.lastRowSha256 = createHash("sha256").update(frame.payload).digest("hex");
              if (activeCopy.rescueRequested) {
                const spliced = await performCopyRescueSplice(activeCopy);
                if (spliced) return;
              }
              continue;
            } else if (frame.type === "c" || frame.type === "C" || frame.type === "E" || frame.type === "Z") {
              const set = activeCopyStreams.get(activeCopy.branchName);
              set?.delete(activeCopy);
              if (set && set.size === 0) activeCopyStreams.delete(activeCopy.branchName);
              activeCopy = null;
            }
          }

          await writeToStream(stream, frame.raw);

          if (frame.type === "Z") {
            const st = parseReadyForQueryStatus(frame);
            if (st) txStatus = st;
            pendingSyncs = Math.max(0, pendingSyncs - 1);
            // Note: do NOT clear hasUnsyncedExtended here — a pipelining client may have
            // already sent Parse/Bind for the NEXT query while waiting for this ReadyForQuery.

            if (pendingSyncs === 0 && !hasUnsyncedExtended && txStatus === "I" && !sessionPinnedReason) {
              if (txShadowSession) {
                if (txShadowAborted) {
                  txShadowSession.recordSkippedTurn();
                } else if (txShadowSteps.length > 0) {
                  const prepDict: Record<string, Buffer> = {};
                  for (const [k, v] of clientPreparedStmts.entries()) {
                    prepDict[k] = Buffer.from(v);
                  }
                  txShadowSession.enqueue({
                    clientId,
                    user,
                    database: targetDb,
                    steps: txShadowSteps,
                    ...(Object.keys(prepDict).length > 0 ? { preparedStmts: prepDict } : {}),
                  });
                }
              }
              // Transaction boundary reached — park client & return backend to pool!
              releasePinned(true);
              return;
            }
          }
        }
      } catch (err) {
        if (!closed && !stream.destroyed) {
          const msg = err instanceof Error ? err.message : String(err);
          await writeToStream(stream, encodeErrorResponse(msg, "08006", "ERROR")).catch(() => undefined);
          await writeToStream(stream, encodeReadyForQuery("I")).catch(() => undefined);
        }
        releasePinned(false);
      }
    };

    const ensurePinnedBackend = async (branchName: string): Promise<PgBackendConnection> => {
      if (pinned && pinned.isAlive()) return pinned;

      await waitDrainClear(branchName);
      if (closed) throw new Error("Client closed");

      bumpActiveTxn(branchName, 1);
      try {
        await ensureAwake(branchName);
        store.reload();
        const freshBranch = store.requireBranch(branchName);

        let conn = checkoutIdleBackend(freshBranch.machineId, user, targetDb, clientId);
        let fromPool = true;
        if (conn && conn.lastClientId !== 0 && conn.lastClientId !== clientId) {
          // Sanitize session-level GUC state (e.g. pg_restore's search_path='') before handing to a different client.
          try {
            await conn.discardAll();
          } catch {
            conn.close().catch(() => undefined);
            conn = null;
          }
        }
        if (!conn) {
          fromPool = false;
          conn = await openBackendConnection(client, freshBranch.machineId, user, targetDb, freshBranch.password, {
            application_name: clientAppName,
          });
        }
        conn.lastClientId = clientId;
        if (clientSessionSets.size > 0 || clientPreparedStmts.size > 0) {
          const re = await conn.rehydrateClientState(clientSessionSets, clientPreparedStmts);
          totalSetsRehydrated += re.setsRehydrated;
          totalStatementsRehydrated += re.stmtsRehydrated;
        }
        if (closed) {
          conn.close().catch(() => undefined);
          bumpActiveTxn(branchName, -1);
          throw new Error("Client closed");
        }

        pinned = conn;
        pinnedFromPool = fromPool;
        forwardedAnyInTurn = false;
        turnReplayBufs = [];
        turnReplaySql = "";
        pendingSyncs = 0;
        hasUnsyncedExtended = false;
        txStatus = "I";

        const activeSess = shadowSessions.get(branchName);
        resetShadowCapture(activeSess && activeSess.isActive() ? activeSess : null);

        backendPumpPromise = runBackendPump(conn, branchName);
        return conn;
      } catch (err) {
        bumpActiveTxn(branchName, -1);
        throw err;
      }
    };

    const processFrameQueue = async () => {
      if (processingFrames) return;
      processingFrames = true;
      try {
        while (frameQueue.length > 0 && !closed) {
          const f = frameQueue.shift()!;

          if (stage === "auth-first") {
            if (f.type !== "p") {
              sendFatalAndClose("Expected SASLInitialResponse", "08P01");
              return;
            }
            const nul = f.payload.indexOf(0);
            if (nul === -1 || f.payload.length < nul + 5) {
              sendFatalAndClose("Malformed SASLInitialResponse", "08P01");
              return;
            }
            const mech = f.payload.toString("utf8", 0, nul);
            if (mech !== "SCRAM-SHA-256") {
              sendFatalAndClose(`Unsupported SASL mechanism: ${mech}`, "0A000");
              return;
            }
            const dataLen = f.payload.readInt32BE(nul + 1);
            const clientFirst = f.payload.toString("utf8", nul + 5, nul + 5 + dataLen);
            try {
              const { serverFirstMsg } = scramServer!.handleClientFirst(clientFirst);
              stage = "auth-final";
              await writeToStream(stream, encodeAuthSASLContinue(serverFirstMsg));
            } catch (err) {
              sendFatalAndClose(err instanceof Error ? err.message : "SCRAM auth failed", "28P01");
              return;
            }
            continue;
          }

          if (stage === "auth-final") {
            if (f.type !== "p") {
              sendFatalAndClose("Expected SASLResponse", "08P01");
              return;
            }
            const clientFinal = f.payload.toString("utf8");
            const res = scramServer!.handleClientFinal(clientFinal);
            if (!res.ok || !res.serverFinalMsg) {
              sendFatalAndClose(`password authentication failed for user "${user}"`, "28P01");
              return;
            }
            await writeToStream(stream, encodeAuthSASLFinal(res.serverFinalMsg));
            await completeClientReady();
            continue;
          }

          // stage === "ready"
          if (f.type === "X") {
            stream.end();
            cleanup();
            return;
          }

          const branchName = boundBranch!;
          lastActiveMs.set(branchName, Date.now());

          // Wait if a previous turn is just finishing its unpin so we never split a drain gate.
          if (!pinned && backendPumpPromise) {
            await backendPumpPromise;
            backendPumpPromise = null;
          }

          // Transparent memory-warm CoW fork offload for /*+ vxpg_fork */ hints or read queries
          // contending with active AccessExclusiveLock DDL on the primary branch.
          if (enableForkOffload && f.type === "Q" && !pinned && txStatus === "I" && !sessionPinnedReason) {
            const rawSql = extractSqlFromFrame(f) ?? "";
            const hinted = hasForkOffloadHint(rawSql);
            const ddlContending = (activeDdlCount.get(branchName) ?? 0) > 0 && isReadOnlyAnalyticalSql(rawSql);
            if ((hinted && isReadOnlyAnalyticalSql(rawSql)) || ddlContending) {
              totalQueriesRouted++;
              try {
                await runOffloadedQueryOnWarmFork(
                  branchName,
                  user,
                  targetDb,
                  clientAppName,
                  Buffer.from(f.raw),
                  rawSql,
                  hinted ? "hint" : "ddl-contention",
                  stream,
                );
              } catch (err) {
                if (!closed) {
                  const msg = err instanceof Error ? err.message : String(err);
                  await writeToStream(stream, encodeErrorResponse(`Fork offload failed: ${msg}`, "08006", "ERROR"));
                  await writeToStream(stream, encodeReadyForQuery("I"));
                }
              }
              continue;
            }
          }

          // If AccessExclusiveLock DDL (ALTER TABLE, etc.) arrives while one or more clients are
          // mid-flight in COPY ... TO STDOUT holding AccessShareLock, rescue those active streams
          // onto a warm CoW fork BEFORE forwarding DDL so ALTER TABLE commits immediately with
          // zero dropped client bytes!
          if (enableForkOffload && f.type === "Q") {
            const incomingSql = extractSqlFromFrame(f) ?? "";
            if (isAccessExclusiveDdl(incomingSql)) {
              const victims = Array.from(activeCopyStreams.get(branchName) ?? []).filter(
                (s) => !s.rescueRequested && s.conn.isAlive(),
              );
              if (victims.length > 0) {
                await rescueActiveCopyStreamsForDdl(branchName, victims);
              }
            }
          }

          let conn: PgBackendConnection;
          try {
            conn = await ensurePinnedBackend(branchName);
          } catch (err) {
            if (closed) return;
            const msg = err instanceof Error ? err.message : String(err);
            await writeToStream(stream, encodeErrorResponse(msg, "08006", "ERROR"));
            await writeToStream(stream, encodeReadyForQuery("I"));
            continue;
          }

          if (f.type === "Q" || f.type === "F") {
            pendingSyncs++;
            totalQueriesRouted++;
            if (f.type === "Q") {
              const sql = extractSqlFromFrame(f) ?? "";
              if (enableForkOffload && txStatus === "I" && isCopyOutSql(sql) && !activeCopy) {
                let rescueSignalResolve: (() => void) | null = null;
                const rescueSignalPromise = new Promise<void>((res) => {
                  rescueSignalResolve = res;
                });
                let forkReadyResolve: ((info: RescuedCopyForkInfo | null) => void) | null = null;
                const forkReadyPromise = new Promise<RescuedCopyForkInfo | null>((res) => {
                  forkReadyResolve = res;
                });
                activeCopy = {
                  clientId,
                  branchName,
                  user,
                  database: targetDb,
                  clientAppName,
                  rawQueryFrame: Buffer.from(f.raw),
                  sql,
                  conn,
                  copyOutHeaderSeen: false,
                  rowsDelivered: 0,
                  bytesDelivered: 0,
                  lastRowSha256: "",
                  rescueRequested: false,
                  pausedAtBoundary: false,
                  pauseWaiters: [],
                  rescueSignalResolve,
                  rescueSignalPromise,
                  forkReadyResolve,
                  forkReadyPromise,
                };
                let set = activeCopyStreams.get(branchName);
                if (!set) {
                  set = new Set();
                  activeCopyStreams.set(branchName, set);
                }
                set.add(activeCopy);
              }
              if (enableForkOffload && isAccessExclusiveDdl(sql) && !activeDdlBranch) {
                activeDdlBranch = branchName;
                bumpMap(activeDdlCount, branchName, 1);
              }
              if (shouldClearSessionPin(sql, sessionPinnedReason)) {
                setSessionPin(null);
              } else {
                const pinReason = detectSessionPinReason(sql);
                if (pinReason) setSessionPin(pinReason);
              }
              const dealloc = extractDeallocateAction(sql);
              if (dealloc === "discard") {
                clientPreparedStmts.clear();
                clientSessionSets.clear();
                conn.preparedStmts.clear();
                conn.appliedSets.clear();
              } else if (dealloc === "all") {
                clientPreparedStmts.clear();
                conn.preparedStmts.clear();
              } else if (typeof dealloc === "string") {
                clientPreparedStmts.delete(dealloc);
                conn.preparedStmts.delete(dealloc);
              } else {
                const setInfo = extractSessionSetGuc(sql);
                if (setInfo) {
                  clientSessionSets.set(setInfo.key, setInfo.sql);
                  conn.appliedSets.set(setInfo.key, setInfo.sql);
                }
              }
            }
          } else if (f.type === "S") {
            pendingSyncs++;
            hasUnsyncedExtended = false;
            totalQueriesRouted++;
          } else if (
            f.type === "P" ||
            f.type === "B" ||
            f.type === "D" ||
            f.type === "E" ||
            f.type === "C" ||
            f.type === "H"
          ) {
            hasUnsyncedExtended = true;
            if (f.type === "P") {
              const parseSql = extractSqlFromFrame(f) ?? "";
              if (shouldClearSessionPin(parseSql, sessionPinnedReason)) {
                setSessionPin(null);
              } else {
                const pinReason = detectSessionPinReason(parseSql);
                if (pinReason) setSessionPin(pinReason);
              }
              const stmtName = extractParseStatementName(f);
              if (stmtName) {
                const rawCopy = Buffer.from(f.raw);
                clientPreparedStmts.set(stmtName, rawCopy);
                conn.preparedStmts.set(stmtName, rawCopy);
              }
            } else if (f.type === "C") {
              const stmtName = extractCloseStatementName(f);
              if (stmtName) {
                clientPreparedStmts.delete(stmtName);
                conn.preparedStmts.delete(stmtName);
              }
            }
          }

          if (!forwardedAnyInTurn && turnReplayBufs.length < 32) {
            turnReplayBufs.push(Buffer.from(f.raw));
            if (f.type === "Q" || f.type === "P") {
              const s = extractSqlFromFrame(f);
              if (s) turnReplaySql = turnReplaySql ? `${turnReplaySql}; ${s}` : s;
            }
          }

          if (txShadowSession && !txShadowAborted) {
            if (f.type === "d" || f.type === "c" || f.type === "f" || f.type === "F") {
              txShadowAborted = true;
            } else if (txShadowSteps.length + inFlightShadowSteps.length >= 64) {
              txShadowAborted = true;
            } else if (f.type === "Q" || f.type === "S") {
              curFrontendFrames.push(Buffer.from(f.raw));
              const sqlPart = extractSqlFromFrame(f);
              if (sqlPart) curFrontendSqlParts.push(sqlPart);
              inFlightShadowSteps.push({
                frames: curFrontendFrames,
                sqlText: curFrontendSqlParts.join("; "),
                startedAtHr: performance.now(),
                expectedZ: 1,
              });
              curFrontendFrames = [];
              curFrontendSqlParts = [];
            } else {
              if (f.type === "P") {
                const nul = f.payload.indexOf(0);
                if (nul > 0) definedStmtsInTurn.add(f.payload.toString("utf8", 0, nul));
              } else if (f.type === "B") {
                const pNul = f.payload.indexOf(0);
                const sNul = pNul !== -1 ? f.payload.indexOf(0, pNul + 1) : -1;
                if (pNul !== -1 && sNul > pNul + 1) {
                  const stmtName = f.payload.toString("utf8", pNul + 1, sNul);
                  if (!definedStmtsInTurn.has(stmtName) && !clientPreparedStmts.has(stmtName)) {
                    // References an unknown named prepared statement created outside this proxy session.
                    txShadowAborted = true;
                  }
                }
              }
              if (!txShadowAborted) {
                curFrontendFrames.push(Buffer.from(f.raw));
                const sqlPart = extractSqlFromFrame(f);
                if (sqlPart) curFrontendSqlParts.push(sqlPart);
              }
            }
          }

          try {
            await conn.write(f.raw);
          } catch {
            // Backend pump will detect EOF and retry once if from pool, or report error.
          }

          // For Simple Query ('Q'), wait until the backend pump either unpins (Idle)
          // or settles into an open transaction? Wait: if client sends COPY IN ('G'),
          // client will send 'd'/'c' frames which MUST be forwarded right away, so do NOT
          // block processFrameQueue waiting on backendPumpPromise here!
        }
      } finally {
        processingFrames = false;
      }
    };

    const completeClientReady = async () => {
      clearTimeout(startupTimer);
      stage = "ready";
      const secret = randomInt(1, 0x7fffffff);
      sessionKey = `${clientId}:${secret}`;
      clientSessions.set(sessionKey, {
        branchName: boundBranch!,
        getPinned: () => pinned,
      });
      const readyPayload = Buffer.concat([
        encodeAuthOk(),
        encodeParameterStatus("server_version", "17.4 (vxpg)"),
        encodeParameterStatus("server_encoding", "UTF8"),
        encodeParameterStatus("client_encoding", "UTF8"),
        encodeParameterStatus("DateStyle", "ISO, MDY"),
        encodeParameterStatus("TimeZone", "UTC"),
        encodeParameterStatus("integer_datetimes", "on"),
        encodeParameterStatus("standard_conforming_strings", "on"),
        encodeBackendKeyData(clientId, secret),
        encodeReadyForQuery("I"),
      ]);
      await writeToStream(stream, readyPayload);

      const parked = bumpMap(parkedConns, boundBranch!, 1);
      emit({
        type: "connect",
        branch: boundBranch!,
        detail: `${isTls ? "TLS " : ""}client parked on ${boundBranch}/${targetDb} (${parked} parked)`,
      });
    };

    const onData = (chunk: Buffer) => {
      if (closed) return;
      rawBuf = rawBuf.length === 0 ? chunk : Buffer.concat([rawBuf, chunk]);

      if (stage === "startup") {
        while (stage === "startup") {
          const inspected = inspectStartupPacket(rawBuf);
          if (inspected.kind === "incomplete") return;

          if (inspected.kind === "cancel-request") {
            rawBuf = rawBuf.subarray(inspected.consumed);
            stream.end();
            void forwardCancelRequest(inspected.pid, inspected.secretKey);
            return;
          }

          if (inspected.kind === "gssenc-request") {
            rawBuf = rawBuf.subarray(inspected.consumed);
            stream.write(SSL_DENY_BYTE);
            continue;
          }

          if (inspected.kind === "ssl-request") {
            rawBuf = rawBuf.subarray(inspected.consumed);
            if (cert && stream === rawSocket) {
              rawSocket.write(SSL_ACCEPT_BYTE);
              rawSocket.removeListener("data", onData);
              rawSocket.removeListener("error", cleanup);
              rawSocket.removeListener("close", cleanup);
              const tlsSock = new TLSSocket(rawSocket, {
                isServer: true,
                key: cert.key,
                cert: cert.cert,
              });
              isTls = true;
              tlsSessions++;
              stream = tlsSock;
              clientSockets.add(tlsSock);
              tlsSock.on("error", cleanup);
              tlsSock.on("close", cleanup);
              tlsSock.on("data", onData);
              return;
            }
            stream.write(SSL_DENY_BYTE);
            continue;
          }

          if (inspected.kind === "unknown") {
            sendFatalAndClose("Unsupported PostgreSQL startup packet", "0A000");
            return;
          }

          rawBuf = rawBuf.subarray(inspected.consumed);
          store.reload();
          const route = parseBranchRoute(inspected.params.database, defaultBranch);
          const branch = store.getBranch(route.branch);
          if (!branch) {
            sendFatalAndClose(
              `vxpg branch "${route.branch}" does not exist. Available: ${store.listBranches().map((b) => b.name).join(", ") || "(none)"}`,
              "3D000",
            );
            return;
          }

          boundBranch = branch.name;
          user = inspected.params.user || "postgres";
          targetDb = route.database;
          clientAppName = inspected.params.application_name || "vxpg-client";

          if (authMode === "scram" && branch.password) {
            scramServer = createScramServerSession(branch.password);
            stage = "auth-first";
            stream.write(encodeAuthSASL(["SCRAM-SHA-256"]));
          } else {
            void completeClientReady().then(() => {
              if (frameQueue.length > 0) void processFrameQueue();
            });
          }
          break;
        }
      }

      if (stage !== "startup" && rawBuf.length > 0) {
        try {
          const { frames, rest } = extractPgMessages(rawBuf);
          rawBuf = rest;
          if (frames.length > 0) {
            frameQueue.push(...frames);
            void processFrameQueue();
          }
        } catch (err) {
          sendFatalAndClose(err instanceof Error ? err.message : "Protocol framing error", "08P01");
        }
      }
    };

    rawSocket.on("error", cleanup);
    rawSocket.on("close", cleanup);
    rawSocket.on("data", onData);
  };

  const pgServer = createTcpServer((socket: Socket) => {
    if (mode === "passthrough") {
      handlePassthroughClient(socket);
    } else {
      handleMultiplexClient(socket);
    }
  });

  // Auto-hibernate idle branches.
  // In multiplex mode, branches with activeTxns === 0 auto-hibernate EVEN while client TCP/TLS sockets remain parked!
  // Before hibernating, consult kernel eBPF TCX port-5432 idleSeconds (via vxpg-host /cow-telemetry or
  // injected ebpfIdleLookup) so direct/replication TCP clients are never hibernated mid-query.
  let cachedEbpfTapAt = 0;
  let cachedEbpfIfaces: Array<{ machineId?: string; branchName?: string; idleSeconds?: number }> = [];

  const lookupKernelEbpfIdleSec = async (b: BranchRecord): Promise<number | null> => {
    if (opts.ebpfIdleLookup) {
      try {
        return await opts.ebpfIdleLookup(b);
      } catch {
        return null;
      }
    }
    if (!b.guestServiceEnabled) return null;
    try {
      const nowMs = Date.now();
      if (nowMs - cachedEbpfTapAt > 2000) {
        const tel = (await queryHostCowTelemetry(b.workerNode)) as {
          ebpfTap?: {
            attached?: boolean;
            interfaces?: Array<{ machineId?: string; branchName?: string; idleSeconds?: number }>;
          };
        };
        cachedEbpfTapAt = nowMs;
        cachedEbpfIfaces = tel?.ebpfTap?.attached ? (tel.ebpfTap.interfaces ?? []) : [];
      }
      const matched = cachedEbpfIfaces.find(
        (ifc) =>
          (ifc.machineId && ifc.machineId === b.machineId) ||
          (ifc.branchName && ifc.branchName === b.name),
      );
      if (matched && typeof matched.idleSeconds === "number" && Number.isFinite(matched.idleSeconds)) {
        return matched.idleSeconds;
      }
    } catch {
      // Fail open: if vxpg-host or eBPF tap probe is unavailable, fall back to proxy lastActiveMs.
    }
    return null;
  };

  const reaper = setInterval(async () => {
    store.reload();
    const now = Date.now();
    for (const b of store.listBranches()) {
      if (b.autoHibernateSec <= 0) continue;
      if (b.lastPhase !== "running") continue;
      if ((activeTxns.get(b.name) ?? 0) > 0) continue;
      if (inflightWakes.has(b.name) || inflightHibernates.has(b.name) || drainGates.has(b.name)) continue;

      const lastMs = lastActiveMs.get(b.name) ?? Date.parse(b.lastActivityAt);
      if (now - lastMs < b.autoHibernateSec * 1000) continue;

      const kernelIdleSec = await lookupKernelEbpfIdleSec(b);
      if (kernelIdleSec !== null && kernelIdleSec < b.autoHibernateSec) {
        lastActiveMs.set(b.name, now - Math.round(kernelIdleSec * 1000));
        totalReaperDeferralsFromEbpf++;
        continue;
      }

      try {
        await drainAndHibernate(b.name, true);
      } catch (err) {
        emit({
          type: "error",
          branch: b.name,
          detail: `Auto-hibernate failed for ${b.name}: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }
  }, reaperIntervalMs);

  const healthSupervisor = autoFailoverCfg.enabled
    ? setInterval(async () => {
        store.reload();
        for (const b of store.listBranches()) {
          if (!b.syncWal || b.lastPhase !== "running") {
            if (standbyPromoterConns.has(b.name)) void closeStandbyPromoter(b.name);
            continue;
          }
          if (inflightFailovers.has(b.name) || inflightHibernates.has(b.name) || drainGates.has(b.name)) continue;
          void ensurePrewarmedStandbyConn(b);
          await checkAndTriggerAutonomousFailover(b.name, "health-probe");
        }
      }, Math.max(150, autoFailoverCfg.probeIntervalMs ?? 500))
    : null;
  healthSupervisor?.unref?.();

  // Live kernel BPF_MAP_TYPE_RINGBUF wake subscriber: listens to vxpg-tap-probe's
  // /hibernate-gate/stream SSE feed and wakes hibernated virtax PG17 microVMs the
  // instant a client transmits SQL over a keepalive-preserved direct TCP connection.
  const ebpfWakeAbort = new AbortController();
  const ebpfProbeBaseUrl = (opts.ebpfProbeUrl ?? process.env.VXPG_TAP_PROBE_URL ?? "").trim().replace(/\/+$/, "");
  if (ebpfProbeBaseUrl) {
    void (async () => {
      while (!ebpfWakeAbort.signal.aborted) {
        try {
          const resp = await fetch(`${ebpfProbeBaseUrl}/hibernate-gate/stream`, {
            headers: { Accept: "text/event-stream" },
            signal: ebpfWakeAbort.signal,
          });
          if (!resp.ok || !resp.body) {
            await new Promise((r) => setTimeout(r, 1500));
            continue;
          }
          const reader = resp.body.getReader();
          const dec = new TextDecoder();
          let buf = "";
          while (!ebpfWakeAbort.signal.aborted) {
            const { value, done } = await reader.read();
            if (done) break;
            buf += dec.decode(value, { stream: true });
            let nl: number;
            while ((nl = buf.indexOf("\n\n")) !== -1) {
              const block = buf.slice(0, nl);
              buf = buf.slice(nl + 2);
              const dataLine = block
                .split("\n")
                .map((l) => l.trim())
                .find((l) => l.startsWith("data:"));
              if (!dataLine) continue;
              try {
                const ev = JSON.parse(dataLine.slice(5).trim()) as {
                  branch?: string;
                  serverIp?: string;
                  payloadLen?: number;
                  addrFamily?: number;
                  burstSeq?: number;
                };
                if (typeof ev.burstSeq === "number" && ev.burstSeq > 1) {
                  // Frames 2..16 of a pipelined burst are already queued by vxpg-tap-probe for
                  // ordered zero-RTO AF_PACKET replay; wake was triggered on burstSeq == 1.
                  continue;
                }
                store.reload();
                let targetBranch = ev.branch;
                if (!targetBranch && ev.serverIp) {
                  const found = store.listBranches().find((b) => b.lastGuestIp === ev.serverIp && b.lastPhase === "hibernated");
                  targetBranch = found?.name;
                }
                if (targetBranch && store.getBranch(targetBranch)) {
                  totalEbpfRingbufWakes++;
                  emit({
                    type: "wake-start",
                    branch: targetBranch,
                    detail: `eBPF BPF_MAP_TYPE_RINGBUF ipv${ev.addrFamily ?? 4} wake trigger (${ev.payloadLen ?? 0}B payload) -> waking hibernated virtax VM`,
                  });
                  void ensureAwake(targetBranch).catch(() => undefined);
                }
              } catch {
                // ignore malformed SSE frame
              }
            }
          }
        } catch {
          if (ebpfWakeAbort.signal.aborted) break;
          await new Promise((r) => setTimeout(r, 1500));
        }
      }
    })();
  }

  // Built-in dashboard + REST/SSE control API.
  const readBody = async (req: import("node:http").IncomingMessage): Promise<string> => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    return Buffer.concat(chunks).toString("utf8");
  };

  const json = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  };

  function sanitizeBranch<T extends { password?: string }>(b: T): Omit<T, "password"> {
    const { password: _pw, ...rest } = b;
    return rest;
  }

  function sanitizeTemplate<T extends { password?: string }>(t: T | null): Omit<T, "password"> | null {
    if (!t) return null;
    const { password: _pw, ...rest } = t;
    return rest;
  }

  const countIdleBackends = () => {
    let n = 0;
    for (const list of idlePool.values()) n += list.length;
    return n;
  };

  const apiToken = opts.apiToken ?? process.env.VXPG_API_TOKEN ?? "";
  const enableSqlConsole = opts.enableSqlConsole === true;

  const isAuthorized = (req: import("node:http").IncomingMessage, url: URL): boolean => {
    if (!apiToken) return true;
    const authHeader = req.headers.authorization ?? "";
    const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    const provided = bearer || (url.pathname === "/api/events" ? (url.searchParams.get("token") ?? "") : "");
    const a = Buffer.from(provided);
    const b = Buffer.from(apiToken);
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  };

  const uiServer = createHttpServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", `http://${uiHost}:${uiPort}`);

      if (url.pathname.startsWith("/api/") && !isAuthorized(req, url)) {
        res.writeHead(401, {
          "Content-Type": "application/json",
          "WWW-Authenticate": 'Bearer realm="vxpg"',
        });
        res.end(JSON.stringify({ error: "Unauthorized: valid Authorization: Bearer <token> required" }));
        return;
      }

      if (req.method === "GET" && url.pathname === "/") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(renderDashboardHtml());
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/events") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        sseClients.add(res);
        res.write(`data: ${JSON.stringify({ at: new Date().toISOString(), type: "connected", detail: "Live stream open" })}\n\n`);
        for (const ev of eventLog.slice(-30)) {
          res.write(`data: ${JSON.stringify(ev)}\n\n`);
        }
        req.on("close", () => sseClients.delete(res));
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/state") {
        store.reload();
        const branches = store.listBranches().map((b) => ({
          ...sanitizeBranch(b),
          activeConnections: parkedConns.get(b.name) ?? 0,
          activeTransactions: activeTxns.get(b.name) ?? 0,
        }));
        json(res, 200, {
          template: sanitizeTemplate(store.getTemplate()),
          branches,
          points: store.listPoints(),
          events: eventLog.slice(-60),
          pgPort,
          proxyMode: mode,
          tlsEnabled,
          authRequired: Boolean(apiToken),
          sqlConsoleEnabled: enableSqlConsole,
          idleBackends: countIdleBackends(),
          tlsSessions,
          totalQueriesRouted,
          shadows: listAllShadowReports(),
        });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/cow-telemetry") {
        const workerNode = url.searchParams.get("worker") ?? store.listBranches().find((b) => b.lastPhase === "running")?.workerNode;
        const cowData = await queryHostCowTelemetry(workerNode);
        json(res, 200, cowData);
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/shadow") {
        const source = url.searchParams.get("source");
        if (source) {
          const rep = getShadowSessionReport(source);
          if (!rep) {
            json(res, 404, { error: `No shadow session for branch "${source}"` });
            return;
          }
          json(res, 200, rep);
          return;
        }
        json(res, 200, { shadows: listAllShadowReports() });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/shadow/start") {
        const body = JSON.parse(await readBody(req)) as {
          source: string;
          candidate: string;
          maxQueue?: number;
          ignoreNonDeterministic?: boolean;
        };
        const rep = await startShadowSession(body.source, body.candidate, {
          maxQueue: body.maxQueue,
          ignoreNonDeterministic: body.ignoreNonDeterministic,
        });
        json(res, 200, rep);
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/shadow/stop") {
        const body = JSON.parse(await readBody(req)) as { source: string; drainMs?: number };
        const rep = await stopShadowSession(body.source, body.drainMs ?? 2000);
        if (!rep) {
          json(res, 404, { error: `No shadow session for branch "${body.source}"` });
          return;
        }
        json(res, 200, rep);
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/status") {
        const name = url.searchParams.get("branch") ?? "";
        const st = await getBranchStatus(client, store, name);
        json(res, 200, { ...st, branch: sanitizeBranch(st.branch) });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/hooks") {
        const running = store.listBranches().find((b) => b.lastPhase === "running");
        if (!running) {
          json(res, 200, { events: [], note: "No running branch to query vxpg-host" });
          return;
        }
        const hostData = await queryHostEventsFromBranch(client, store, running.name);
        json(res, 200, hostData);
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/branch") {
        const body = JSON.parse(await readBody(req)) as {
          parent: string;
          child: string;
          freeze?: boolean;
          scrubMode?: "auto" | "extension" | "vacuum" | "none";
        };
        const result = await forkBranch(client, store, body.parent, body.child, {
          freeze: body.freeze !== false && body.scrubMode !== "none",
          scrubMode: body.scrubMode ?? (body.freeze === false ? "none" : "auto"),
        });
        emit({
          type: "branch",
          branch: body.child,
          durationMs: result.branch.forkMs,
          detail: `Forked ${body.child} from ${body.parent} (capture ${result.point.captureMs} ms, fork ${result.branch.forkMs} ms)`,
        });
        json(res, 200, { ...result, branch: sanitizeBranch(result.branch) });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/hibernate") {
        const body = JSON.parse(await readBody(req)) as { branch: string };
        if (inflightHibernates.has(body.branch)) {
          json(res, 409, { error: `Branch "${body.branch}" is already hibernating` });
          return;
        }
        const result = await drainAndHibernate(body.branch, false);
        json(res, 200, { ...result, branch: sanitizeBranch(result.branch) });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/wake") {
        const body = JSON.parse(await readBody(req)) as { branch: string };
        const durationMs = await ensureAwake(body.branch);
        json(res, 200, { branch: body.branch, durationMs });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/rollback") {
        const body = JSON.parse(await readBody(req)) as { branch: string; pointId?: string };
        const release = await acquireDrain(body.branch);
        try {
          const old = store.getBranch(body.branch);
          if (old) await closeIdleBackendsForMachine(old.machineId);
          const result = await rollbackBranch(client, store, body.branch, body.pointId);
          emit({
            type: "rollback",
            branch: body.branch,
            durationMs: result.rollbackMs,
            detail: `Rolled back ${body.branch} to ${result.pointId} (${result.rollbackMs} ms)`,
          });
          json(res, 200, { ...result, branch: sanitizeBranch(result.branch) });
        } finally {
          release();
        }
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/promote") {
        const body = JSON.parse(await readBody(req)) as {
          source: string;
          target?: string;
          shadowGate?: ShadowGatePolicy;
        };
        const result = await drainAndPromote(body.source, body.target ?? "main", {
          shadowGate: body.shadowGate,
        });
        json(res, 200, { ...result, branch: sanitizeBranch(result.branch) });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/move") {
        const body = JSON.parse(await readBody(req)) as {
          branch: string;
          to?: NodeName;
          heldStillAtMostMs?: number;
        };
        const result = await drainAndMove(body.branch, {
          to: body.to,
          heldStillAtMostMs: body.heldStillAtMostMs,
        });
        json(res, 200, { ...result, branch: sanitizeBranch(result.branch) });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/failover") {
        const body = JSON.parse(await readBody(req)) as {
          branch: string;
          to?: NodeName;
          fromPointId?: string;
        };
        const result = await drainAndFailover(body.branch, {
          to: body.to,
          fromPointId: body.fromPointId,
        });
        json(res, 200, { ...result, branch: sanitizeBranch(result.branch) });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/compact") {
        const body = JSON.parse(await readBody(req)) as {
          branch: string;
          captureSafetyPoint?: boolean;
        };
        const result = await drainAndCompact(body.branch, {
          captureSafetyPoint: body.captureSafetyPoint,
        });
        json(res, 200, { ...result, branch: sanitizeBranch(result.branch) });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/sql") {
        if (!enableSqlConsole) {
          json(res, 403, {
            error: "SQL console endpoint /api/sql is disabled by default. Restart proxy with --enable-sql-console to opt in.",
          });
          return;
        }
        const body = JSON.parse(await readBody(req)) as { branch: string; sql: string; database?: string };
        const result = await runBranchSQL(client, store, body.branch, body.sql, body.database ?? "postgres");
        lastActiveMs.set(body.branch, Date.now());
        json(res, 200, result);
        return;
      }

      json(res, 404, { error: "Not found" });
    } catch (err) {
      json(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  await new Promise<void>((resolve, reject) => {
    pgServer.once("error", reject);
    pgServer.listen(pgPort, pgHost, () => resolve());
  });
  await new Promise<void>((resolve, reject) => {
    uiServer.once("error", reject);
    uiServer.listen(uiPort, uiHost, () => resolve());
  });

  const pgAddr = pgServer.address();
  const uiAddr = uiServer.address();

  return {
    pgPort: typeof pgAddr === "object" && pgAddr ? pgAddr.port : pgPort,
    uiPort: typeof uiAddr === "object" && uiAddr ? uiAddr.port : uiPort,
    tlsEnabled,
    mode,
    async hibernateBranch(branchName: string, hibOpts?: { force?: boolean; drainTimeoutMs?: number }) {
      const r = await drainAndHibernate(branchName, false, hibOpts);
      return { durationMs: r.durationMs };
    },
    async promoteBranch(
      source: string,
      target = "main",
      promoteOpts?: { shadowGate?: ShadowGatePolicy; captureSafetyPoint?: boolean; destroyOld?: boolean; force?: boolean; drainTimeoutMs?: number },
    ) {
      return drainAndPromote(source, target, promoteOpts);
    },
    async moveBranch(branchName: string, moveOpts?: { to?: NodeName; heldStillAtMostMs?: number; force?: boolean; drainTimeoutMs?: number }) {
      return drainAndMove(branchName, moveOpts);
    },
    async failoverBranch(branchName: string, foOpts?: { to?: NodeName; fromPointId?: string; autoRearm?: boolean }) {
      return drainAndFailover(branchName, foOpts);
    },
    async compactBranch(
      branchName: string,
      compactOpts?: { captureSafetyPoint?: boolean; scrubMode?: "auto" | "extension" | "vacuum" | "none"; on?: NodeName; force?: boolean; drainTimeoutMs?: number },
    ) {
      return drainAndCompact(branchName, compactOpts);
    },
    async startShadow(
      sourceBranch: string,
      candidateBranch: string,
      shadowOpts?: { maxQueue?: number; ignoreNonDeterministic?: boolean },
    ) {
      return startShadowSession(sourceBranch, candidateBranch, shadowOpts);
    },
    async stopShadow(sourceBranch: string, stopOpts?: { drainMs?: number }) {
      return stopShadowSession(sourceBranch, stopOpts?.drainMs ?? 2000);
    },
    async drainShadow(sourceBranch: string, timeoutMs = 30_000) {
      return drainShadowSession(sourceBranch, timeoutMs);
    },
    getShadowReport(sourceBranch: string, policy?: ShadowGatePolicy) {
      return getShadowSessionReport(sourceBranch, policy);
    },
    listShadowReports() {
      return listAllShadowReports();
    },
    getAutonomousFailovers() {
      return [...autonomousFailovers];
    },
    async waitForAutonomousFailover(
      branchName: string,
      afterCount: number,
      timeoutMs = 45_000,
      opts: { waitForRearm?: boolean } = {},
    ) {
      const waitRearm = opts.waitForRearm !== false;
      const existing = autonomousFailovers.filter((r) => r.branch === branchName);
      const rec =
        existing.length > afterCount
          ? existing[existing.length - 1]!
          : await new Promise<AutonomousFailoverRecord>((resolve, reject) => {
              const timer = setTimeout(() => {
                reject(
                  new Error(`Timed out after ${timeoutMs} ms waiting for autonomous failover on branch "${branchName}"`),
                );
              }, timeoutMs);
              timer.unref?.();
              const check = (r: AutonomousFailoverRecord) => {
                if (r.branch !== branchName) {
                  autonomousFailoverWaiters.push(check);
                  return;
                }
                const matching = autonomousFailovers.filter((x) => x.branch === branchName);
                if (matching.length > afterCount) {
                  clearTimeout(timer);
                  resolve(r);
                } else {
                  autonomousFailoverWaiters.push(check);
                }
              };
              autonomousFailoverWaiters.push(check);
            });
      if (waitRearm) {
        const pendingRearm = inflightRearms.get(branchName);
        if (pendingRearm) {
          await Promise.race([
            pendingRearm,
            new Promise<void>((r) => {
              const t = setTimeout(r, timeoutMs);
              t.unref?.();
            }),
          ]);
        }
      }
      return rec;
    },
    async waitForStandbyRearm(branchName: string, timeoutMs = 180_000) {
      const pending = inflightRearms.get(branchName);
      if (!pending) return null;
      return Promise.race([
        pending,
        new Promise<null>((r) => {
          const t = setTimeout(() => r(null), timeoutMs);
          t.unref?.();
        }),
      ]);
    },
    async prewarmStandby(branchName: string) {
      store.reload();
      const b = store.getBranch(branchName);
      if (!b || !b.syncWal) return false;
      await ensurePrewarmedStandbyConn(b);
      const entry = standbyPromoterConns.get(branchName);
      return Boolean(entry && entry.machineId === b.syncWal.walMachineId && entry.conn.isAlive());
    },
    getForkOffloads() {
      return [...forkOffloads];
    },
    getMetrics() {
      return {
        parkedConnections: Object.fromEntries(parkedConns.entries()),
        activeTransactions: Object.fromEntries(activeTxns.entries()),
        idleBackends: countIdleBackends(),
        tlsSessions,
        totalQueriesRouted,
        totalCancelRequestsForwarded,
        totalHibernatesPreservingClients,
        totalPromotesPreservingClients,
        totalMovesPreservingClients,
        totalFailoversPreservingClients,
        totalAutonomousFailovers,
        totalReadRetriesAcrossFailover,
        totalForkOffloads,
        totalInflightCopyRescues,
        totalCompactsPreservingClients,
        totalReaperDeferralsFromEbpf,
        totalEbpfRingbufWakes,
        totalStatementsRehydrated,
        totalSetsRehydrated,
        pinnedSessions,
        totalAutoPinnedSessions,
        activeShadows: shadowSessions.size,
      };
    },
    async close() {
      ebpfWakeAbort.abort();
      clearInterval(reaper);
      if (healthSupervisor) clearInterval(healthSupervisor);
      for (const src of Array.from(shadowSessions.keys())) {
        await stopShadowSession(src, 0).catch(() => undefined);
      }
      for (const s of clientSockets) {
        try {
          s.destroy();
        } catch {
          // ignore
        }
      }
      clientSockets.clear();
      await closeStandbyPromoter();
      await closeAllIdleBackends();
      for (const res of sseClients) res.end();
      sseClients.clear();
      await Promise.all([
        new Promise<void>((r) => pgServer.close(() => r())),
        new Promise<void>((r) => uiServer.close(() => r())),
      ]);
    },
  };
}
