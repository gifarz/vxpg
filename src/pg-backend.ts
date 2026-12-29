import type { Client, Duplex, MachineId } from "virtax";
import { createScramClientSession, type ScramClientSession } from "./pg-scram.js";
import {
  encodePasswordMessage,
  encodeSASLInitialResponse,
  encodeSASLResponse,
  encodeSimpleQuery,
  encodeStartupMessage,
  encodeTerminate,
  extractPgMessages,
  type PgFrame,
} from "./pg-wire.js";
import { withTransientRetry } from "./virtax.js";

function parseErrorMessage(payload: Buffer): string {
  const fields: Record<string, string> = {};
  let offset = 0;
  while (offset < payload.length) {
    const code = payload[offset]!;
    if (code === 0) break;
    offset++;
    const nul = payload.indexOf(0, offset);
    if (nul === -1) break;
    fields[String.fromCharCode(code)] = payload.toString("utf8", offset, nul);
    offset = nul + 1;
  }
  const codePart = fields.C ? ` (${fields.C})` : "";
  return `${fields.M || "PostgreSQL backend error"}${codePart}`;
}

export class PgBackendConnection {
  readonly machineId: string;
  readonly user: string;
  readonly database: string;
  readonly serverParams: Record<string, string> = {};
  readonly preparedStmts = new Map<string, Buffer>();
  readonly appliedSets = new Map<string, string>();
  backendPid = 0;
  backendSecret = 0;
  lastClientId = 0;

  private tunnel: Duplex;
  private queue: Array<PgFrame | null> = [];
  private waiter: ((frame: PgFrame | null) => void) | null = null;
  private streamError: Error | null = null;
  private closed = false;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(tunnel: Duplex, machineId: string, user: string, database: string) {
    this.tunnel = tunnel;
    this.machineId = machineId;
    this.user = user;
    this.database = database;
    this.startReader();
  }

  private startReader(): void {
    (async () => {
      let buf: Buffer = Buffer.alloc(0);
      try {
        for await (const chunk of this.tunnel.output) {
          if (this.closed) break;
          buf = buf.length === 0 ? Buffer.from(chunk) : Buffer.concat([buf, Buffer.from(chunk)]);
          const { frames, rest } = extractPgMessages(buf);
          buf = rest;
          for (const frame of frames) {
            this.pushFrame(frame);
          }
        }
      } catch (err) {
        this.streamError = err instanceof Error ? err : new Error(String(err));
      } finally {
        this.closed = true;
        this.pushFrame(null);
      }
    })();
  }

  private pushFrame(frame: PgFrame | null): void {
    if (this.waiter) {
      const resolve = this.waiter;
      this.waiter = null;
      resolve(frame);
      return;
    }
    this.queue.push(frame);
  }

  isAlive(): boolean {
    return !this.closed && !this.streamError;
  }

  async readFrame(): Promise<PgFrame | null> {
    if (this.queue.length > 0) {
      const next = this.queue.shift()!;
      if (next === null && this.streamError) throw this.streamError;
      return next;
    }
    if (this.closed) {
      if (this.streamError) throw this.streamError;
      return null;
    }
    const frame = await new Promise<PgFrame | null>((resolve) => {
      this.waiter = resolve;
    });
    if (frame === null && this.streamError) throw this.streamError;
    return frame;
  }

  write(bytes: Buffer | Uint8Array): Promise<void> {
    if (this.closed) {
      return Promise.reject(new Error("Backend PostgreSQL tunnel is closed"));
    }
    const copy = new Uint8Array(bytes);
    const next = this.writeChain.then(() => this.tunnel.write(copy));
    this.writeChain = next.catch(() => undefined);
    return next;
  }

  /**
   * Executes a single simple-protocol SQL statement and returns decoded text rows
   * (plus any PG ErrorResponse message) over this already-authenticated PG tunnel.
   */
  async querySimple(sql: string): Promise<{ rows: string[][]; error?: string }> {
    await this.write(encodeSimpleQuery(sql));
    const rows: string[][] = [];
    let error: string | undefined;
    while (true) {
      const frame = await this.readFrame();
      if (!frame) throw new Error("Backend closed during querySimple");
      if (frame.type === "D") {
        const colCount = frame.payload.readInt16BE(0);
        const vals: string[] = [];
        let off = 2;
        for (let i = 0; i < colCount; i++) {
          const len = frame.payload.readInt32BE(off);
          off += 4;
          if (len === -1) {
            vals.push("");
          } else {
            vals.push(frame.payload.toString("utf8", off, off + len));
            off += len;
          }
        }
        rows.push(vals);
      } else if (frame.type === "E") {
        error = parseErrorMessage(frame.payload);
      } else if (frame.type === "Z") {
        return { rows, ...(error ? { error } : {}) };
      }
    }
  }

  /**
   * Resets session-level GUC state (e.g., search_path set by pg_restore),
   * temp tables, and prepared statements before handing a pooled backend
   * to a different multiplexed client (PgBouncer server_reset_query).
   */
  async discardAll(): Promise<void> {
    await this.write(encodeSimpleQuery("DISCARD ALL;"));
    while (true) {
      const frame = await this.readFrame();
      if (!frame) throw new Error("Backend closed during DISCARD ALL");
      if (frame.type === "Z") {
        this.preparedStmts.clear();
        this.appliedSets.clear();
        return;
      }
    }
  }

  /**
   * Lazily rehydrates a multiplexed client's session SET parameters and named Extended Query
   * prepared statements (Parse frames) onto this backend before handing over a query turn.
   * Must be called while the backend is exclusively checked out (before runBackendPump starts).
   */
  async rehydrateClientState(
    desiredSets: ReadonlyMap<string, string>,
    desiredStmts: ReadonlyMap<string, Buffer>,
  ): Promise<{ setsRehydrated: number; stmtsRehydrated: number }> {
    let setsRehydrated = 0;
    let stmtsRehydrated = 0;

    for (const [guc, setSql] of desiredSets) {
      if (this.appliedSets.get(guc) === setSql) continue;
      await this.write(encodeSimpleQuery(setSql));
      let hadError = false;
      while (true) {
        const frame = await this.readFrame();
        if (!frame) throw new Error("Backend closed during session SET rehydration");
        if (frame.type === "E") hadError = true;
        if (frame.type === "Z") break;
      }
      if (!hadError) {
        this.appliedSets.set(guc, setSql);
        setsRehydrated++;
      }
    }

    const syncFrame = Buffer.from([0x53, 0x00, 0x00, 0x00, 0x04]);
    for (const [stmtName, rawParse] of desiredStmts) {
      if (!stmtName) continue;
      const existing = this.preparedStmts.get(stmtName);
      if (existing && existing.equals(rawParse)) continue;
      await this.write(rawParse);
      await this.write(syncFrame);
      let hadError = false;
      while (true) {
        const frame = await this.readFrame();
        if (!frame) throw new Error(`Backend closed while rehydrating prepared statement "${stmtName}"`);
        if (frame.type === "E") hadError = true;
        if (frame.type === "Z") break;
      }
      if (!hadError) {
        this.preparedStmts.set(stmtName, Buffer.from(rawParse));
        stmtsRehydrated++;
      }
    }

    return { setsRehydrated, stmtsRehydrated };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      await this.tunnel.write(encodeTerminate());
    } catch {
      // ignore write errors on teardown
    }
    try {
      await this.tunnel.close();
    } catch {
      // ignore close errors
    }
    this.pushFrame(null);
  }
}

export async function openBackendConnection(
  client: Client,
  machineId: string,
  user: string,
  database: string,
  password: string,
  extraParams?: Record<string, string>,
): Promise<PgBackendConnection> {
  const tunnel = await withTransientRetry(
    () => client.machine.tunnel(machineId as MachineId, 5432),
    { attempts: 4, baseDelayMs: 200 },
  );
  const conn = new PgBackendConnection(tunnel, machineId, user, database);

  try {
    const params: Record<string, string> = {
      ...(extraParams ?? {}),
      user,
      database,
    };
    await conn.write(encodeStartupMessage(params));

    let scram: ScramClientSession | null = null;
    while (true) {
      const frame = await conn.readFrame();
      if (!frame) {
        throw new Error(`Backend ${machineId} closed connection during PostgreSQL startup`);
      }

      if (frame.type === "R") {
        const authType = frame.payload.readInt32BE(0);
        if (authType === 0) {
          // AuthenticationOk
          continue;
        }
        if (authType === 3) {
          // AuthenticationCleartextPassword
          await conn.write(encodePasswordMessage(password));
          continue;
        }
        if (authType === 10) {
          // AuthenticationSASL
          const mechs = frame.payload
            .subarray(4)
            .toString("utf8")
            .split("\0")
            .filter(Boolean);
          if (!mechs.includes("SCRAM-SHA-256")) {
            throw new Error(`Unsupported backend SASL mechanisms: ${mechs.join(", ")}`);
          }
          scram = createScramClientSession(password);
          await conn.write(encodeSASLInitialResponse("SCRAM-SHA-256", scram.clientFirstMsg()));
          continue;
        }
        if (authType === 11) {
          // AuthenticationSASLContinue
          if (!scram) throw new Error("Unexpected AuthenticationSASLContinue without SCRAM session");
          const serverFirst = frame.payload.subarray(4).toString("utf8");
          const clientFinal = scram.handleServerFirst(serverFirst);
          await conn.write(encodeSASLResponse(clientFinal));
          continue;
        }
        if (authType === 12) {
          // AuthenticationSASLFinal
          if (!scram) throw new Error("Unexpected AuthenticationSASLFinal without SCRAM session");
          const serverFinal = frame.payload.subarray(4).toString("utf8");
          if (!scram.verifyServerFinal(serverFinal)) {
            throw new Error("Backend SCRAM-SHA-256 server signature verification failed");
          }
          continue;
        }
        throw new Error(`Unsupported backend PostgreSQL authentication type ${authType}`);
      }

      if (frame.type === "S") {
        const nul = frame.payload.indexOf(0);
        if (nul !== -1) {
          const k = frame.payload.toString("utf8", 0, nul);
          const vEnd = frame.payload.indexOf(0, nul + 1);
          const v = frame.payload.toString("utf8", nul + 1, vEnd === -1 ? frame.payload.length : vEnd);
          conn.serverParams[k] = v;
        }
        continue;
      }

      if (frame.type === "K" && frame.payload.length >= 8) {
        conn.backendPid = frame.payload.readInt32BE(0);
        conn.backendSecret = frame.payload.readInt32BE(4);
        continue;
      }

      if (frame.type === "N") {
        continue;
      }

      if (frame.type === "E") {
        throw new Error(parseErrorMessage(frame.payload));
      }

      if (frame.type === "Z") {
        return conn;
      }
    }
  } catch (err) {
    await conn.close();
    throw err;
  }
}
