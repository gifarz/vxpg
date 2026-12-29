import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import type { Client } from "virtax";
import { openBackendConnection, type PgBackendConnection } from "./pg-backend.js";
import {
  encodeCloseStatement,
  encodeSimpleQuery,
  encodeSync,
  extractPgMessages,
  parseReadyForQueryStatus,
  type PgFrame,
} from "./pg-wire.js";
import type { StateStore } from "./store.js";

export interface ShadowGatePolicy {
  maxErrorDivergences?: number;
  maxChecksumDivergences?: number;
  maxRowCountDivergences?: number;
  maxP95Ratio?: number;
  minReplayedQueries?: number;
}

export interface ShadowGateEvaluation {
  policy: Required<Pick<ShadowGatePolicy, "maxErrorDivergences" | "maxChecksumDivergences" | "maxRowCountDivergences" | "minReplayedQueries">> & {
    maxP95Ratio?: number;
  };
  passed: boolean;
  reasons: string[];
}

export interface ShadowDivergenceSample {
  at: string;
  kind: "error" | "checksum" | "row-count";
  sql: string;
  primarySqlState?: string;
  shadowSqlState?: string;
  shadowError?: string;
  primaryRowCount?: number;
  shadowRowCount?: number;
  primaryHash?: string;
  shadowHash?: string;
  primaryMs: number;
  shadowMs: number;
}

export interface LatencySummary {
  count: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
  mean: number;
}

export interface ShadowReport {
  id: string;
  sourceBranch: string;
  candidateBranch: string;
  candidateMachineId: string;
  startedAt: string;
  stoppedAt?: string;
  active: boolean;
  maxQueue: number;
  queueDepth: number;
  enqueuedTurns: number;
  replayedTurns: number;
  replayedQueries: number;
  skippedTurns: number;
  droppedForBackpressure: number;
  errorDivergences: number;
  rowCountDivergences: number;
  checksumDivergences: number;
  nonDeterministicSkipped: number;
  primaryLatencyMs: LatencySummary;
  shadowLatencyMs: LatencySummary;
  p50Ratio: number;
  p95Ratio: number;
  samples: ShadowDivergenceSample[];
  gate?: ShadowGateEvaluation;
}

export interface ShadowStep {
  frames: Buffer[];
  sqlText: string;
  expectedZ: number;
  primaryMs: number;
  primarySqlState: string | null;
  primaryErrorMessage: string | null;
  primaryRowCount: number;
  primaryDataHash: string;
}

export interface ShadowTurn {
  /** Primary client ID so concurrent clients sharing a shadow backend never collide on prepared statement names (e.g. pgx lrupsc_1_0). */
  clientId?: number;
  user: string;
  database: string;
  steps: ShadowStep[];
  /** Client session's live named Parse frames (stmtName -> raw 'P' frame) for cross-turn replay. */
  preparedStmts?: Record<string, Buffer>;
}

export interface ShadowSessionOptions {
  client: Client;
  store: StateStore;
  sourceBranch: string;
  candidateBranch: string;
  ensureAwake: (branchName: string) => Promise<number>;
  maxQueue?: number;
  maxSamples?: number;
  ignoreNonDeterministic?: boolean;
  /** Optional hook invoked immediately when a divergence is detected. */
  onDivergence?: (sample: ShadowDivergenceSample) => void;
}

const NON_DETERMINISTIC_RE =
  /\b(now|clock_timestamp|statement_timestamp|transaction_timestamp|current_timestamp|timeofday|random|setseed|gen_random_uuid|uuid_generate_v4|txid_current|pg_current_xact_id|pg_current_wal_lsn|pg_backend_pid|pg_postmaster_start_time|inet_client_addr|inet_server_addr|inet_client_port|inet_server_port)\s*\(/i;

export function isLikelyNonDeterministicSql(sql: string): boolean {
  if (!sql) return false;
  if (NON_DETERMINISTIC_RE.test(sql)) return true;
  if (/\b(CURRENT_TIMESTAMP|CURRENT_TIME|LOCALTIME|LOCALTIMESTAMP)\b/i.test(sql)) return true;
  return false;
}

export function extractErrorFields(payload: Buffer): { sqlState: string; message: string } {
  let sqlState = "XX000";
  let message = "PostgreSQL error";
  let offset = 0;
  while (offset < payload.length) {
    const code = payload[offset]!;
    if (code === 0) break;
    offset++;
    const nul = payload.indexOf(0, offset);
    if (nul === -1) break;
    const val = payload.toString("utf8", offset, nul);
    if (code === 67) sqlState = val; // 'C'
    else if (code === 77) message = val; // 'M'
    offset = nul + 1;
  }
  return { sqlState, message };
}

export function extractSqlFromFrame(frame: PgFrame): string {
  if (frame.type === "Q") {
    return frame.payload.toString("utf8").replace(/\0+$/, "").trim();
  }
  if (frame.type === "P") {
    // Parse: statementName\0 + query\0 + ...
    const firstNul = frame.payload.indexOf(0);
    if (firstNul === -1) return "";
    const secondNul = frame.payload.indexOf(0, firstNul + 1);
    if (secondNul === -1) return "";
    return frame.payload.toString("utf8", firstNul + 1, secondNul).trim();
  }
  return "";
}

export class DataRowHasher {
  private hash = createHash("sha256");
  rowCount = 0;

  update(payload: Buffer): void {
    this.rowCount++;
    const lenBuf = Buffer.allocUnsafe(4);
    lenBuf.writeInt32BE(payload.length, 0);
    this.hash.update(lenBuf);
    this.hash.update(payload);
  }

  digest(): string {
    return this.hash.digest("hex");
  }
}

export function summarizeLatencies(values: number[]): LatencySummary {
  if (values.length === 0) {
    return { count: 0, p50: 0, p95: 0, p99: 0, max: 0, mean: 0 };
  }
  const sorted = [...values].sort((a, b) => a - b);
  const pct = (p: number) => {
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
    return Number(sorted[idx]!.toFixed(2));
  };
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    count: sorted.length,
    p50: pct(50),
    p95: pct(95),
    p99: pct(99),
    max: Number(sorted[sorted.length - 1]!.toFixed(2)),
    mean: Number((sum / sorted.length).toFixed(2)),
  };
}

export function namespaceStmtName(clientId: number | undefined, stmtName: string): string {
  if (!stmtName || clientId === undefined) return stmtName;
  const raw = `__vxs_${clientId}_${stmtName}`;
  // PostgreSQL NAMEDATALEN - 1 = 63 UTF-8 bytes; hash long driver statement names so
  // prefix-sharing names never silently truncate and collide on the shared shadow backend.
  if (Buffer.byteLength(raw, "utf8") <= 63) return raw;
  const digest = createHash("sha256").update(stmtName, "utf8").digest("hex").slice(0, 16);
  return `__vxs_${clientId}_h_${digest}`;
}

function buildPgFrame(type: string, payload: Buffer): Buffer {
  const out = Buffer.alloc(1 + 4 + payload.length);
  out[0] = type.charCodeAt(0);
  out.writeInt32BE(4 + payload.length, 1);
  payload.copy(out, 5);
  return out;
}

function rewriteParseFrame(frame: PgFrame, newStmtName: string): Buffer {
  const nul = frame.payload.indexOf(0);
  if (nul === -1) return Buffer.from(frame.raw);
  const rest = frame.payload.subarray(nul); // includes leading NUL + query + params
  return buildPgFrame("P", Buffer.concat([Buffer.from(newStmtName, "utf8"), rest]));
}

function rewriteBindFrame(frame: PgFrame, newStmtName: string): Buffer {
  const pNul = frame.payload.indexOf(0);
  const sNul = pNul !== -1 ? frame.payload.indexOf(0, pNul + 1) : -1;
  if (pNul === -1 || sNul === -1) return Buffer.from(frame.raw);
  const portalWithNul = frame.payload.subarray(0, pNul + 1);
  const rest = frame.payload.subarray(sNul); // includes NUL + formats/params
  return buildPgFrame("B", Buffer.concat([portalWithNul, Buffer.from(newStmtName, "utf8"), rest]));
}

function rewriteNamedStmtOpFrame(frame: PgFrame, newStmtName: string): Buffer {
  // Describe ('D') or Close ('C') with target byte 'S' (0x53)
  if (frame.payload.length < 2 || frame.payload[0] !== 0x53) return Buffer.from(frame.raw);
  const payload = Buffer.concat([Buffer.from([0x53]), Buffer.from(newStmtName, "utf8"), Buffer.from([0])]);
  return buildPgFrame(frame.type, payload);
}

export class ShadowSession {
  readonly id: string;
  readonly sourceBranch: string;
  readonly candidateBranch: string;
  readonly startedAt: string;
  readonly maxQueue: number;

  private readonly client: Client;
  private readonly store: StateStore;
  private readonly ensureAwake: (branchName: string) => Promise<number>;
  private readonly maxSamples: number;
  private readonly ignoreNonDeterministic: boolean;
  private readonly onDivergence?: (sample: ShadowDivergenceSample) => void;

  private candidateMachineId: string;
  private active = true;
  private stoppedAt?: string;

  private queue: ShadowTurn[] = [];
  private workerRunning = false;
  private drainWaiters: Array<() => void> = [];
  private backends = new Map<string, PgBackendConnection>();
  private backendPreparedStmts = new Map<PgBackendConnection, Map<string, Buffer>>();

  private enqueuedTurns = 0;
  private replayedTurns = 0;
  private replayedQueries = 0;
  private skippedTurns = 0;
  private droppedForBackpressure = 0;
  private errorDivergences = 0;
  private rowCountDivergences = 0;
  private checksumDivergences = 0;
  private nonDeterministicSkipped = 0;

  private primaryLatencies: number[] = [];
  private shadowLatencies: number[] = [];
  private samples: ShadowDivergenceSample[] = [];

  constructor(opts: ShadowSessionOptions) {
    this.id = `shd_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    this.client = opts.client;
    this.store = opts.store;
    this.sourceBranch = opts.sourceBranch;
    this.candidateBranch = opts.candidateBranch;
    this.ensureAwake = opts.ensureAwake;
    this.maxQueue = opts.maxQueue ?? 256;
    this.maxSamples = opts.maxSamples ?? 50;
    this.ignoreNonDeterministic = opts.ignoreNonDeterministic ?? true;
    this.onDivergence = opts.onDivergence;
    this.startedAt = new Date().toISOString();

    this.store.reload();
    const cand = this.store.requireBranch(this.candidateBranch);
    this.candidateMachineId = cand.machineId;
  }

  isActive(): boolean {
    return this.active;
  }

  recordSkippedTurn(): void {
    this.skippedTurns++;
  }

  /**
   * Non-blocking O(1) enqueue called on primary ReadyForQuery('I') boundary.
   * Drops shadow traffic when full so production primary clients are never stalled.
   */
  enqueue(turn: ShadowTurn): boolean {
    if (!this.active) return false;
    if (turn.steps.length === 0) {
      this.skippedTurns++;
      return false;
    }
    if (this.queue.length >= this.maxQueue) {
      this.droppedForBackpressure++;
      return false;
    }
    this.queue.push(turn);
    this.enqueuedTurns++;
    if (!this.workerRunning) {
      void this.runWorker();
    }
    return true;
  }

  private notifyDrainWaiters(): void {
    if (this.queue.length === 0 && !this.workerRunning) {
      const list = this.drainWaiters.splice(0, this.drainWaiters.length);
      for (const fn of list) fn();
    }
  }

  async drain(timeoutMs = 30_000): Promise<ShadowReport> {
    if (this.queue.length === 0 && !this.workerRunning) {
      return this.getReport();
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, timeoutMs);
      timer.unref?.();
      this.drainWaiters.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
    return this.getReport();
  }

  async stop(options: { drainMs?: number } = {}): Promise<ShadowReport> {
    this.active = false;
    const drainMs = options.drainMs ?? 2000;
    if (drainMs > 0 && (this.queue.length > 0 || this.workerRunning)) {
      await this.drain(drainMs);
    }
    this.queue.length = 0;
    this.stoppedAt = new Date().toISOString();
    await this.closeAllBackends();
    this.notifyDrainWaiters();
    return this.getReport();
  }

  private async closeAllBackends(): Promise<void> {
    const conns = Array.from(this.backends.values());
    this.backends.clear();
    this.backendPreparedStmts.clear();
    await Promise.all(conns.map((c) => c.close().catch(() => undefined)));
  }

  private async getOrOpenBackend(user: string, database: string): Promise<PgBackendConnection> {
    const key = `${user}:${database}`;
    const existing = this.backends.get(key);
    if (existing && existing.isAlive()) {
      return existing;
    }
    if (existing) {
      this.backends.delete(key);
      this.backendPreparedStmts.delete(existing);
      await existing.close().catch(() => undefined);
    }

    await this.ensureAwake(this.candidateBranch);
    this.store.reload();
    const cand = this.store.requireBranch(this.candidateBranch);
    this.candidateMachineId = cand.machineId;

    const conn = await openBackendConnection(
      this.client,
      cand.machineId,
      user,
      database,
      cand.password,
      { application_name: "vxpg-shadow" },
    );
    this.backends.set(key, conn);
    this.backendPreparedStmts.set(conn, new Map());
    return conn;
  }

  private async ensurePreparedStatements(
    conn: PgBackendConnection,
    step: ShadowStep,
    turnPrepared?: Record<string, Buffer>,
    clientId?: number,
  ): Promise<Buffer[]> {
    let defined = this.backendPreparedStmts.get(conn);
    if (!defined) {
      defined = new Map();
      this.backendPreparedStmts.set(conn, defined);
    }

    const rehydrateOnShadow = async (nsName: string, origName: string): Promise<void> => {
      const rawSrc = turnPrepared?.[origName];
      if (!rawSrc) return;
      const { frames: pFrames } = extractPgMessages(rawSrc);
      const parseRaw = pFrames[0]?.type === "P" ? rewriteParseFrame(pFrames[0], nsName) : Buffer.from(rawSrc);
      const prev = defined!.get(nsName);
      if (prev && prev.equals(parseRaw)) return;
      if (prev) {
        await conn.write(encodeCloseStatement(nsName));
      }
      await conn.write(parseRaw);
      await conn.write(encodeSync());
      while (true) {
        const rf = await conn.readFrame();
        if (!rf) throw new Error("Candidate shadow backend closed during Parse rehydration");
        if (rf.type === "Z") break;
      }
      defined!.set(nsName, parseRaw);
    };

    const outFrames: Buffer[] = [];
    for (const rawBuf of step.frames) {
      const { frames } = extractPgMessages(rawBuf);
      if (frames.length === 0) {
        outFrames.push(rawBuf);
        continue;
      }
      for (const f of frames) {
        if (f.type === "P") {
          const nul = f.payload.indexOf(0);
          if (nul > 0) {
            const origName = f.payload.toString("utf8", 0, nul);
            const nsName = namespaceStmtName(clientId, origName);
            const rewritten = nsName === origName ? Buffer.from(f.raw) : rewriteParseFrame(f, nsName);
            const prev = defined.get(nsName);
            if (prev && prev.equals(rewritten)) {
              // Already parsed identically for this client on this shadow backend — skip duplicate Parse to avoid 42P05.
              continue;
            }
            if (prev) {
              // Statement name reused with different SQL by the same client: close old statement first so Parse succeeds.
              outFrames.push(encodeCloseStatement(nsName));
            }
            defined.set(nsName, rewritten);
            outFrames.push(rewritten);
          } else {
            outFrames.push(f.raw);
          }
        } else if (f.type === "B") {
          const pNul = f.payload.indexOf(0);
          const sNul = pNul !== -1 ? f.payload.indexOf(0, pNul + 1) : -1;
          if (pNul !== -1 && sNul > pNul + 1) {
            const origName = f.payload.toString("utf8", pNul + 1, sNul);
            const nsName = namespaceStmtName(clientId, origName);
            await rehydrateOnShadow(nsName, origName);
            outFrames.push(nsName === origName ? f.raw : rewriteBindFrame(f, nsName));
          } else {
            outFrames.push(f.raw);
          }
        } else if (f.type === "D" && f.payload.length >= 2 && f.payload[0] === 0x53) {
          const nul = f.payload.indexOf(0, 1);
          if (nul > 1) {
            const origName = f.payload.toString("utf8", 1, nul);
            const nsName = namespaceStmtName(clientId, origName);
            await rehydrateOnShadow(nsName, origName);
            outFrames.push(nsName === origName ? f.raw : rewriteNamedStmtOpFrame(f, nsName));
          } else {
            outFrames.push(f.raw);
          }
        } else if (f.type === "C" && f.payload.length >= 2 && f.payload[0] === 0x53) {
          const nul = f.payload.indexOf(0, 1);
          if (nul > 1) {
            const origName = f.payload.toString("utf8", 1, nul);
            const nsName = namespaceStmtName(clientId, origName);
            defined.delete(nsName);
            outFrames.push(nsName === origName ? f.raw : rewriteNamedStmtOpFrame(f, nsName));
          } else {
            outFrames.push(f.raw);
          }
        } else if (f.type === "Q") {
          const sql = f.payload.toString("utf8").replace(/\0+$/, "").trim();
          if (/^(?:DISCARD\s+ALL|DEALLOCATE\s+(?:PREPARE\s+)?ALL)\s*;?$/i.test(sql)) {
            if (clientId !== undefined) {
              // Only close this client's namespaced statements so sibling clients' prepared statements stay intact.
              const prefix = `__vxs_${clientId}_`;
              for (const k of Array.from(defined.keys())) {
                if (k.startsWith(prefix)) {
                  await conn.write(encodeCloseStatement(k));
                  await conn.write(encodeSync());
                  while (true) {
                    const rf = await conn.readFrame();
                    if (!rf || rf.type === "Z") break;
                  }
                  defined.delete(k);
                }
              }
              // Emit a 0-row PostgreSQL EmptyQueryResponse (';') so ReadyForQuery matches DISCARD ALL's 0 DataRows.
              outFrames.push(encodeSimpleQuery(";"));
            } else {
              defined.clear();
              outFrames.push(f.raw);
            }
          } else {
            const m = /^DEALLOCATE\s+(?:PREPARE\s+)?("[^"]+"|[a-zA-Z_][a-zA-Z0-9_$]*)\s*;?$/i.exec(sql);
            if (m) {
              const origName = m[1]!.replace(/^"|"$/g, "");
              const nsName = namespaceStmtName(clientId, origName);
              defined.delete(nsName);
              outFrames.push(
                nsName === origName ? f.raw : encodeSimpleQuery(`DEALLOCATE PREPARE "${nsName.replace(/"/g, '""')}";`),
              );
            } else {
              outFrames.push(f.raw);
            }
          }
        } else {
          outFrames.push(f.raw);
        }
      }
    }
    return outFrames;
  }

  private recordSample(sample: ShadowDivergenceSample): void {
    if (this.samples.length < this.maxSamples) {
      this.samples.push(sample);
    }
    this.onDivergence?.(sample);
  }

  private async replayStep(
    conn: PgBackendConnection,
    step: ShadowStep,
    turnPrepared?: Record<string, Buffer>,
    clientId?: number,
  ): Promise<{
    shadowMs: number;
    shadowSqlState: string | null;
    shadowErrorMessage: string | null;
    shadowRowCount: number;
    shadowDataHash: string;
    txStatus: "I" | "T" | "E";
  }> {
    const framesToSend = await this.ensurePreparedStatements(conn, step, turnPrepared, clientId);
    const t0 = performance.now();
    for (const buf of framesToSend) {
      await conn.write(buf);
    }

    const hasher = new DataRowHasher();
    let shadowSqlState: string | null = null;
    let shadowErrorMessage: string | null = null;
    let remainingZ = Math.max(1, step.expectedZ);
    let txStatus: "I" | "T" | "E" = "I";

    while (remainingZ > 0) {
      const frame = await conn.readFrame();
      if (!frame) {
        throw new Error("Candidate shadow backend closed mid-query");
      }
      if (frame.type === "D") {
        hasher.update(frame.payload);
      } else if (frame.type === "E") {
        const parsed = extractErrorFields(frame.payload);
        shadowSqlState = parsed.sqlState;
        shadowErrorMessage = parsed.message;
      } else if (frame.type === "Z") {
        const st = parseReadyForQueryStatus(frame);
        if (st) txStatus = st;
        remainingZ--;
      }
    }

    return {
      shadowMs: Number((performance.now() - t0).toFixed(2)),
      shadowSqlState,
      shadowErrorMessage,
      shadowRowCount: hasher.rowCount,
      shadowDataHash: hasher.digest(),
      txStatus,
    };
  }

  private async replayTurn(turn: ShadowTurn): Promise<void> {
    let conn: PgBackendConnection;
    try {
      conn = await this.getOrOpenBackend(turn.user, turn.database);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      for (const step of turn.steps) {
        this.replayedQueries++;
        this.errorDivergences++;
        this.recordSample({
          at: new Date().toISOString(),
          kind: "error",
          sql: step.sqlText.slice(0, 240),
          primarySqlState: step.primarySqlState ?? undefined,
          shadowSqlState: "08006",
          shadowError: `Shadow connection failed: ${msg}`,
          primaryMs: step.primaryMs,
          shadowMs: 0,
        });
      }
      this.replayedTurns++;
      return;
    }

    let lastTxStatus: "I" | "T" | "E" = "I";
    for (let i = 0; i < turn.steps.length; i++) {
      const step = turn.steps[i]!;
      let res: Awaited<ReturnType<ShadowSession["replayStep"]>>;
      try {
        res = await this.replayStep(conn, step, turn.preparedStmts, turn.clientId);
      } catch (err) {
        // Retry once on step 0 if the idle shadow connection closed between turns.
        this.backends.delete(`${turn.user}:${turn.database}`);
        this.backendPreparedStmts.delete(conn);
        await conn.close().catch(() => undefined);
        if (i === 0) {
          try {
            conn = await this.getOrOpenBackend(turn.user, turn.database);
            res = await this.replayStep(conn, step, turn.preparedStmts, turn.clientId);
          } catch (retryErr) {
            const msg = retryErr instanceof Error ? retryErr.message : String(retryErr);
            this.replayedQueries++;
            this.errorDivergences++;
            this.recordSample({
              at: new Date().toISOString(),
              kind: "error",
              sql: step.sqlText.slice(0, 240),
              primarySqlState: step.primarySqlState ?? undefined,
              shadowSqlState: "08006",
              shadowError: msg,
              primaryMs: step.primaryMs,
              shadowMs: 0,
            });
            lastTxStatus = "I";
            break;
          }
        } else {
          const msg = err instanceof Error ? err.message : String(err);
          this.replayedQueries++;
          this.errorDivergences++;
          this.recordSample({
            at: new Date().toISOString(),
            kind: "error",
            sql: step.sqlText.slice(0, 240),
            primarySqlState: step.primarySqlState ?? undefined,
            shadowSqlState: "08006",
            shadowError: msg,
            primaryMs: step.primaryMs,
            shadowMs: 0,
          });
          lastTxStatus = "I";
          break;
        }
      }

      lastTxStatus = res.txStatus;
      this.replayedQueries++;
      this.primaryLatencies.push(step.primaryMs);
      this.shadowLatencies.push(res.shadowMs);
      // Keep rolling window bounded for very long sessions
      if (this.primaryLatencies.length > 10_000) this.primaryLatencies.shift();
      if (this.shadowLatencies.length > 10_000) this.shadowLatencies.shift();

      const primaryErrored = step.primarySqlState !== null;
      const shadowErrored = res.shadowSqlState !== null;

      if (primaryErrored !== shadowErrored || step.primarySqlState !== res.shadowSqlState) {
        this.errorDivergences++;
        this.recordSample({
          at: new Date().toISOString(),
          kind: "error",
          sql: step.sqlText.slice(0, 240),
          primarySqlState: step.primarySqlState ?? undefined,
          shadowSqlState: res.shadowSqlState ?? undefined,
          shadowError: res.shadowErrorMessage ?? undefined,
          primaryMs: step.primaryMs,
          shadowMs: res.shadowMs,
        });
      } else if (!primaryErrored && !shadowErrored) {
        if (this.ignoreNonDeterministic && isLikelyNonDeterministicSql(step.sqlText)) {
          this.nonDeterministicSkipped++;
        } else if (step.primaryRowCount !== res.shadowRowCount) {
          this.rowCountDivergences++;
          this.checksumDivergences++;
          this.recordSample({
            at: new Date().toISOString(),
            kind: "row-count",
            sql: step.sqlText.slice(0, 240),
            primaryRowCount: step.primaryRowCount,
            shadowRowCount: res.shadowRowCount,
            primaryHash: step.primaryDataHash.slice(0, 16),
            shadowHash: res.shadowDataHash.slice(0, 16),
            primaryMs: step.primaryMs,
            shadowMs: res.shadowMs,
          });
        } else if (step.primaryRowCount > 0 && step.primaryDataHash !== res.shadowDataHash) {
          this.checksumDivergences++;
          this.recordSample({
            at: new Date().toISOString(),
            kind: "checksum",
            sql: step.sqlText.slice(0, 240),
            primaryRowCount: step.primaryRowCount,
            shadowRowCount: res.shadowRowCount,
            primaryHash: step.primaryDataHash.slice(0, 16),
            shadowHash: res.shadowDataHash.slice(0, 16),
            primaryMs: step.primaryMs,
            shadowMs: res.shadowMs,
          });
        }
      }
    }

    // Ensure the shadow backend is never left stuck in an open or aborted transaction ('T'/'E').
    if (lastTxStatus !== "I" && conn.isAlive()) {
      try {
        await conn.write(encodeSimpleQuery("ROLLBACK;"));
        while (true) {
          const f = await conn.readFrame();
          if (!f || f.type === "Z") break;
        }
      } catch {
        this.backends.delete(`${turn.user}:${turn.database}`);
        await conn.close().catch(() => undefined);
      }
    }

    this.replayedTurns++;
  }

  private async runWorker(): Promise<void> {
    if (this.workerRunning) return;
    this.workerRunning = true;
    try {
      while (this.queue.length > 0) {
        const next = this.queue.shift()!;
        await this.replayTurn(next);
      }
    } finally {
      this.workerRunning = false;
      this.notifyDrainWaiters();
    }
  }

  evaluateGate(policy: ShadowGatePolicy = {}): ShadowGateEvaluation {
    return evaluateShadowReport(this.getReport(), policy);
  }

  getReport(policy?: ShadowGatePolicy): ShadowReport {
    const primaryLatencyMs = summarizeLatencies(this.primaryLatencies);
    const shadowLatencyMs = summarizeLatencies(this.shadowLatencies);
    const p50Ratio =
      primaryLatencyMs.count > 0 && shadowLatencyMs.count > 0
        ? Number((shadowLatencyMs.p50 / Math.max(0.1, primaryLatencyMs.p50)).toFixed(2))
        : 1;
    const p95Ratio =
      primaryLatencyMs.count > 0 && shadowLatencyMs.count > 0
        ? Number((shadowLatencyMs.p95 / Math.max(0.1, primaryLatencyMs.p95)).toFixed(2))
        : 1;

    const report: ShadowReport = {
      id: this.id,
      sourceBranch: this.sourceBranch,
      candidateBranch: this.candidateBranch,
      candidateMachineId: this.candidateMachineId,
      startedAt: this.startedAt,
      ...(this.stoppedAt ? { stoppedAt: this.stoppedAt } : {}),
      active: this.active,
      maxQueue: this.maxQueue,
      queueDepth: this.queue.length,
      enqueuedTurns: this.enqueuedTurns,
      replayedTurns: this.replayedTurns,
      replayedQueries: this.replayedQueries,
      skippedTurns: this.skippedTurns,
      droppedForBackpressure: this.droppedForBackpressure,
      errorDivergences: this.errorDivergences,
      rowCountDivergences: this.rowCountDivergences,
      checksumDivergences: this.checksumDivergences,
      nonDeterministicSkipped: this.nonDeterministicSkipped,
      primaryLatencyMs,
      shadowLatencyMs,
      p50Ratio,
      p95Ratio,
      samples: [...this.samples],
    };

    if (policy) {
      report.gate = evaluateShadowReport(report, policy);
    }
    return report;
  }
}

export function evaluateShadowReport(report: ShadowReport, policy: ShadowGatePolicy = {}): ShadowGateEvaluation {
  const resolved = {
    maxErrorDivergences: policy.maxErrorDivergences ?? 0,
    maxChecksumDivergences: policy.maxChecksumDivergences ?? 0,
    maxRowCountDivergences: policy.maxRowCountDivergences ?? 0,
    minReplayedQueries: policy.minReplayedQueries ?? 1,
    ...(policy.maxP95Ratio !== undefined ? { maxP95Ratio: policy.maxP95Ratio } : {}),
  };

  const reasons: string[] = [];
  if (report.replayedQueries < resolved.minReplayedQueries) {
    reasons.push(`replayedQueries=${report.replayedQueries} < minReplayedQueries=${resolved.minReplayedQueries}`);
  }
  if (report.errorDivergences > resolved.maxErrorDivergences) {
    reasons.push(`errorDivergences=${report.errorDivergences} > maxErrorDivergences=${resolved.maxErrorDivergences}`);
  }
  if (report.rowCountDivergences > resolved.maxRowCountDivergences) {
    reasons.push(`rowCountDivergences=${report.rowCountDivergences} > maxRowCountDivergences=${resolved.maxRowCountDivergences}`);
  }
  if (report.checksumDivergences > resolved.maxChecksumDivergences) {
    reasons.push(`checksumDivergences=${report.checksumDivergences} > maxChecksumDivergences=${resolved.maxChecksumDivergences}`);
  }
  if (resolved.maxP95Ratio !== undefined && report.p95Ratio > resolved.maxP95Ratio) {
    reasons.push(
      `p95Ratio=${report.p95Ratio}x > maxP95Ratio=${resolved.maxP95Ratio}x (shadow p95 ${report.shadowLatencyMs.p95}ms vs primary p95 ${report.primaryLatencyMs.p95}ms)`,
    );
  }

  return {
    policy: resolved,
    passed: reasons.length === 0,
    reasons,
  };
}
