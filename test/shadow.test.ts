import { mkdtempSync, rmSync } from "node:fs";
import { connect as connectTcp, type Socket } from "node:net";
import { connect as connectTls, type TLSSocket } from "node:tls";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Duplex as NodeDuplex } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import type { Client, Duplex } from "virtax";
import { createScramClientSession, createScramServerSession } from "../src/pg-scram.js";
import {
  encodeAuthOk,
  encodeAuthSASL,
  encodeAuthSASLContinue,
  encodeAuthSASLFinal,
  encodeBackendKeyData,
  encodeErrorResponse,
  encodePgFrame,
  encodeReadyForQuery,
  encodeSASLInitialResponse,
  encodeSASLResponse,
  encodeSimpleQuery,
  encodeStartupMessage,
  encodeTerminate,
  extractPgMessages,
  inspectStartupPacket,
  SSL_REQUEST_CODE,
  type PgFrame,
} from "../src/pg-wire.js";
import { startProxy, type RunningProxy } from "../src/proxy.js";
import { StateStore } from "../src/store.js";

function makeInMemoryDuplex(onClientWrite: (bytes: Buffer, pushToClient: (b: Uint8Array) => void) => void): Duplex {
  const queue: Array<Uint8Array | null> = [];
  let notify: (() => void) | null = null;
  let closed = false;

  const push = (chunk: Uint8Array | null) => {
    if (closed && chunk !== null) return;
    queue.push(chunk);
    if (notify) {
      const fn = notify;
      notify = null;
      fn();
    }
  };

  const output: AsyncIterable<Uint8Array> = {
    async *[Symbol.asyncIterator]() {
      while (true) {
        if (queue.length === 0) {
          await new Promise<void>((r) => {
            notify = r;
          });
        }
        const item = queue.shift();
        if (item === null || item === undefined) return;
        yield item;
      }
    },
  };

  return {
    output,
    async write(bytes: Uint8Array | string) {
      const buf = typeof bytes === "string" ? Buffer.from(bytes) : Buffer.from(bytes);
      onClientWrite(buf, (b) => push(b));
    },
    async end() {
      closed = true;
      push(null);
    },
    async close() {
      closed = true;
      push(null);
    },
  };
}

function encodeDataRow(value: string): Buffer {
  const v = Buffer.from(value, "utf8");
  const body = Buffer.alloc(2 + 4 + v.length);
  body.writeInt16BE(1, 0);
  body.writeInt32BE(v.length, 2);
  v.copy(body, 6);
  return encodePgFrame("D", body);
}

function encodeCommandComplete(tag: string): Buffer {
  return encodePgFrame("C", Buffer.concat([Buffer.from(tag, "utf8"), Buffer.from([0])]));
}

type QueryHandler = (machineId: string, sql: string) => Promise<{
  rows?: string[];
  error?: { sqlState: string; message: string };
  delayMs?: number;
}>;

function makeShadowMockClient(handler: QueryHandler, password = "vxpg") {
  let pointCounter = 0;
  let nextPid = 7000;
  const queriesByMachine = new Map<string, string[]>();

  const client = {
    machine: {
      async get(id: string) {
        return { id, phase: "running" };
      },
      async wake(id: string) {
        return { arrived: { id, phase: "running" } };
      },
      async capture(id: string) {
        pointCounter++;
        const pt = {
          id: `pnt_shd_${pointCounter}`,
          phase: "ready",
          disks: { boot: { id: `dsk_shd_${pointCounter}` } },
          parent: id,
        };
        return { arrived: pt, ...pt };
      },
      async exec(_id: string, cmd: string[] | { command?: string[] }) {
        const arr = Array.isArray(cmd) ? cmd : (cmd?.command ?? []);
        const joined = arr.join(" ");
        const enc = new TextEncoder();
        if (joined.includes("pg_is_in_recovery")) {
          return { code: 0, output: enc.encode("f\n"), errors: new Uint8Array() };
        }
        if (joined.includes("pg_current_wal_lsn")) {
          return { code: 0, output: enc.encode("0/2A00000\n"), errors: new Uint8Array() };
        }
        return { code: 0, output: enc.encode("ok\n"), errors: new Uint8Array() };
      },
      async tunnel(machineId: string, _port: number): Promise<Duplex> {
        let stage: "startup" | "scram1" | "scram2" | "ready" = "startup";
        let inTx = false;
        let acc = Buffer.alloc(0);
        const scram = createScramServerSession(password);
        const myPid = nextPid++;
        const mySecret = myPid * 19;
        const preparedOnBackend = new Map<string, string>();
        let boundStmtSql = "";
        let boundStmtErr: { sqlState: string; message: string } | null = null;

        return makeInMemoryDuplex((buf, reply) => {
          acc = Buffer.concat([acc, buf]);
          if (stage === "startup") {
            const parsed = inspectStartupPacket(acc);
            if (parsed.kind !== "startup") return;
            acc = acc.subarray(parsed.consumed);
            stage = "scram1";
            reply(encodeAuthSASL(["SCRAM-SHA-256"]));
          }
          if (acc.length === 0) return;
          const { frames, rest } = extractPgMessages(acc);
          acc = rest;
          for (const f of frames) {
            if (stage === "scram1" && f.type === "p") {
              const nul = f.payload.indexOf(0);
              const dataLen = f.payload.readInt32BE(nul + 1);
              const clientFirst = f.payload.toString("utf8", nul + 5, nul + 5 + dataLen);
              const { serverFirstMsg } = scram.handleClientFirst(clientFirst);
              stage = "scram2";
              reply(encodeAuthSASLContinue(serverFirstMsg));
            } else if (stage === "scram2" && f.type === "p") {
              const res = scram.handleClientFinal(f.payload.toString("utf8"));
              if (res.ok && res.serverFinalMsg) {
                stage = "ready";
                reply(
                  Buffer.concat([
                    encodeAuthSASLFinal(res.serverFinalMsg),
                    encodeAuthOk(),
                    encodeBackendKeyData(myPid, mySecret),
                    encodeReadyForQuery("I"),
                  ]),
                );
              }
            } else if (stage === "ready" && f.type === "P") {
              // Extended Query Parse: enforce real PostgreSQL NAMEDATALEN-1 (63B) truncation & 42P05 semantics!
              const nul1 = f.payload.indexOf(0);
              const rawStmtName = f.payload.toString("utf8", 0, nul1);
              const stmtName = Buffer.from(rawStmtName, "utf8").subarray(0, 63).toString("utf8");
              const nul2 = f.payload.indexOf(0, nul1 + 1);
              const parsedSql = f.payload.toString("utf8", nul1 + 1, nul2).trim();
              if (stmtName && preparedOnBackend.has(stmtName)) {
                reply(encodeErrorResponse(`prepared statement "${stmtName}" already exists`, "42P05", "ERROR"));
              } else {
                preparedOnBackend.set(stmtName, parsedSql);
                const arr = queriesByMachine.get(machineId) ?? [];
                arr.push(parsedSql);
                queriesByMachine.set(machineId, arr);
                reply(encodePgFrame("1", Buffer.alloc(0))); // ParseComplete
              }
            } else if (stage === "ready" && f.type === "C") {
              if (f.payload[0] === 0x53) {
                const nul = f.payload.indexOf(0, 1);
                const rawStmtName = f.payload.toString("utf8", 1, nul);
                const stmtName = Buffer.from(rawStmtName, "utf8").subarray(0, 63).toString("utf8");
                preparedOnBackend.delete(stmtName);
              }
              reply(encodePgFrame("3", Buffer.alloc(0))); // CloseComplete
            } else if (stage === "ready" && f.type === "B") {
              // Enforce real PostgreSQL NAMEDATALEN-1 (63B) truncation & 26000 missing-statement semantics!
              const pNul = f.payload.indexOf(0);
              const sNul = f.payload.indexOf(0, pNul + 1);
              const rawStmtName = f.payload.toString("utf8", pNul + 1, sNul);
              const stmtName = Buffer.from(rawStmtName, "utf8").subarray(0, 63).toString("utf8");
              const found = preparedOnBackend.get(stmtName);
              if (found === undefined) {
                boundStmtErr = { sqlState: "26000", message: `prepared statement "${stmtName}" does not exist` };
                reply(encodeErrorResponse(boundStmtErr.message, boundStmtErr.sqlState, "ERROR"));
              } else {
                boundStmtErr = null;
                boundStmtSql = found;
                reply(encodePgFrame("2", Buffer.alloc(0))); // BindComplete
              }
            } else if (stage === "ready" && f.type === "E") {
              if (boundStmtErr) {
                continue;
              }
              const parsedSql = boundStmtSql;
              void (async () => {
                const res = await handler(machineId, parsedSql);
                if (res.error) {
                  reply(encodeErrorResponse(res.error.message, res.error.sqlState, "ERROR"));
                } else {
                  const rowBufs = (res.rows ?? []).map((r) => encodeDataRow(r));
                  reply(Buffer.concat([...rowBufs, encodeCommandComplete(`SELECT ${rowBufs.length}`)]));
                }
              })();
            } else if (stage === "ready" && f.type === "S") {
              reply(encodeReadyForQuery(inTx ? "T" : "I"));
            } else if (stage === "ready" && f.type === "Q") {
              const sql = f.payload.toString("utf8").replace(/\0+$/, "").trim();
              const arr = queriesByMachine.get(machineId) ?? [];
              arr.push(sql);
              queriesByMachine.set(machineId, arr);

              if (/^BEGIN\b/i.test(sql)) {
                inTx = true;
                reply(Buffer.concat([encodeCommandComplete("BEGIN"), encodeReadyForQuery("T")]));
              } else if (/^COMMIT\b/i.test(sql)) {
                inTx = false;
                reply(Buffer.concat([encodeCommandComplete("COMMIT"), encodeReadyForQuery("I")]));
              } else if (/^ROLLBACK\b/i.test(sql)) {
                inTx = false;
                reply(Buffer.concat([encodeCommandComplete("ROLLBACK"), encodeReadyForQuery("I")]));
              } else if (sql === "" || sql === ";") {
                reply(Buffer.concat([encodePgFrame("I", Buffer.alloc(0)), encodeReadyForQuery("I")]));
              } else if (/^DISCARD ALL\b/i.test(sql)) {
                preparedOnBackend.clear();
                reply(Buffer.concat([encodeCommandComplete("DISCARD ALL"), encodeReadyForQuery("I")]));
              } else if (/^DEALLOCATE\b/i.test(sql)) {
                const m = /^DEALLOCATE\s+(?:PREPARE\s+)?("[^"]+"|[a-zA-Z_][a-zA-Z0-9_$]*)/i.exec(sql);
                if (m && m[1]!.toUpperCase() === "ALL") {
                  preparedOnBackend.clear();
                } else if (m) {
                  preparedOnBackend.delete(m[1]!.replace(/^"|"$/g, ""));
                }
                reply(Buffer.concat([encodeCommandComplete("DEALLOCATE"), encodeReadyForQuery("I")]));
              } else {
                void (async () => {
                  const res = await handler(machineId, sql);
                  if (res.delayMs) {
                    await new Promise((r) => setTimeout(r, res.delayMs));
                  }
                  if (res.error) {
                    reply(
                      Buffer.concat([
                        encodeErrorResponse(res.error.message, res.error.sqlState, "ERROR"),
                        encodeReadyForQuery(inTx ? "E" : "I"),
                      ]),
                    );
                  } else {
                    const rowBufs = (res.rows ?? []).map((r) => encodeDataRow(r));
                    reply(
                      Buffer.concat([
                        ...rowBufs,
                        encodeCommandComplete(`SELECT ${rowBufs.length}`),
                        encodeReadyForQuery(inTx ? "T" : "I"),
                      ]),
                    );
                  }
                })();
              }
            }
          }
        });
      },
    },
    point: {
      async get(id: string) {
        return { id, phase: "ready", bootDiskId: `dsk_${id}` };
      },
    },
  } as unknown as Client;

  return { client, queriesByMachine };
}

class TestTlsPgClient {
  private stream: NodeDuplex;
  private buf = Buffer.alloc(0);
  private frames: PgFrame[] = [];
  private waiter: ((f: PgFrame | null) => void) | null = null;
  closed = false;

  constructor(stream: NodeDuplex) {
    this.stream = stream;
    stream.on("data", (chunk: Buffer) => {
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
    stream.on("close", () => {
      this.closed = true;
      if (this.waiter) {
        const r = this.waiter;
        this.waiter = null;
        r(null);
      }
    });
  }

  async nextFrame(): Promise<PgFrame | null> {
    if (this.frames.length > 0) return this.frames.shift()!;
    if (this.closed) return null;
    return new Promise((resolve) => {
      this.waiter = resolve;
    });
  }

  async auth(database: string, password = "vxpg"): Promise<void> {
    this.stream.write(encodeStartupMessage({ user: "postgres", database }));
    const scram = createScramClientSession(password);
    while (true) {
      const f = await this.nextFrame();
      if (!f) throw new Error("EOF during auth");
      if (f.type === "E") throw new Error(f.payload.toString("utf8"));
      if (f.type === "R") {
        const t = f.payload.readInt32BE(0);
        if (t === 10) this.stream.write(encodeSASLInitialResponse("SCRAM-SHA-256", scram.clientFirstMsg()));
        else if (t === 11) this.stream.write(encodeSASLResponse(scram.handleServerFirst(f.payload.subarray(4).toString("utf8"))));
      } else if (f.type === "Z") {
        return;
      }
    }
  }

  async query(sql: string): Promise<{ rows: string[]; errored: boolean }> {
    this.stream.write(encodeSimpleQuery(sql));
    const rows: string[] = [];
    let errored = false;
    while (true) {
      const f = await this.nextFrame();
      if (!f) throw new Error("EOF during query");
      if (f.type === "D") {
        const len = f.payload.readInt32BE(2);
        rows.push(f.payload.subarray(6, 6 + len).toString("utf8"));
      } else if (f.type === "E") {
        errored = true;
      } else if (f.type === "Z") {
        return { rows, errored };
      }
    }
  }

  async sendRaw(buf: Buffer): Promise<{ rows: string[]; errored: boolean }> {
    this.stream.write(buf);
    const rows: string[] = [];
    let errored = false;
    while (true) {
      const f = await this.nextFrame();
      if (!f) throw new Error("EOF during raw extended query");
      if (f.type === "D") {
        const len = f.payload.readInt32BE(2);
        rows.push(f.payload.subarray(6, 6 + len).toString("utf8"));
      } else if (f.type === "E") {
        errored = true;
      } else if (f.type === "Z") {
        return { rows, errored };
      }
    }
  }

  async extendedQuery(sql: string): Promise<{ rows: string[]; errored: boolean }> {
    const parsePayload = Buffer.concat([
      Buffer.from([0]), // unnamed statement
      Buffer.from(sql, "utf8"),
      Buffer.from([0]),
      Buffer.alloc(2), // 0 parameter types
    ]);
    const bindPayload = Buffer.concat([
      Buffer.from([0]), // unnamed portal
      Buffer.from([0]), // unnamed statement
      Buffer.alloc(6), // 0 param formats, 0 params, 0 result formats
    ]);
    const execPayload = Buffer.concat([Buffer.from([0]), Buffer.alloc(4)]);
    this.stream.write(
      Buffer.concat([
        encodePgFrame("P", parsePayload),
        encodePgFrame("B", bindPayload),
        encodePgFrame("E", execPayload),
        encodePgFrame("S", Buffer.alloc(0)),
      ]),
    );
    const rows: string[] = [];
    let errored = false;
    while (true) {
      const f = await this.nextFrame();
      if (!f) throw new Error("EOF during extended query");
      if (f.type === "D") {
        const len = f.payload.readInt32BE(2);
        rows.push(f.payload.subarray(6, 6 + len).toString("utf8"));
      } else if (f.type === "E") {
        errored = true;
      } else if (f.type === "Z") {
        return { rows, errored };
      }
    }
  }

  close(): void {
    try {
      this.stream.write(encodeTerminate());
    } catch {
      // ignore
    }
    this.stream.destroy();
  }
}

async function openTlsClient(port: number, database: string): Promise<TestTlsPgClient> {
  const raw = await new Promise<Socket>((resolve, reject) => {
    const s = connectTcp(port, "127.0.0.1", () => resolve(s));
    s.once("error", reject);
  });
  const ssl = Buffer.alloc(8);
  ssl.writeInt32BE(8, 0);
  ssl.writeInt32BE(SSL_REQUEST_CODE, 4);
  raw.write(ssl);
  const replyByte = await new Promise<string>((resolve, reject) => {
    const onData = (chunk: Buffer) => {
      raw.off("data", onData);
      if (chunk.length > 1) raw.unshift(chunk.subarray(1));
      resolve(chunk.subarray(0, 1).toString("ascii"));
    };
    raw.on("data", onData);
    raw.once("error", reject);
  });
  expect(replyByte).toBe("S");
  const tlsSock = await new Promise<TLSSocket>((resolve, reject) => {
    const s = connectTls({ socket: raw, rejectUnauthorized: false, servername: "localhost" }, () => resolve(s));
    s.once("error", reject);
  });
  const c = new TestTlsPgClient(tlsSock);
  await c.auth(database);
  return c;
}

describe("TLS+SCRAM Wire-Level Traffic Shadowing & Promote Gate", () => {
  const tempDirs: string[] = [];
  const proxies: RunningProxy[] = [];

  afterEach(async () => {
    while (proxies.length > 0) await proxies.pop()!.close();
    StateStore.closeAll();
    while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  function setupBranches(store: StateStore, names: Array<{ name: string; machineId: string; parentBranch: string | null }>) {
    const now = new Date().toISOString();
    for (const b of names) {
      store.upsertBranch({
        name: b.name,
        machineId: b.machineId,
        networkId: "net_1",
        parentBranch: b.parentBranch,
        sourcePointId: "pnt_0",
        cpus: 1,
        memoryMiB: 512,
        autoHibernateSec: 0,
        createdAt: now,
        lastPhase: "running",
        lastActivityAt: now,
        password: "vxpg",
        guestServiceEnabled: false,
      });
    }
  }

  it("replays decrypted TLS+SCRAM transactions, passes gate on matching candidate, and promotes with zero dropped sessions", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vxpg-shadow-ok-"));
    tempDirs.push(dir);
    const store = new StateStore(join(dir, "state.db"));
    setupBranches(store, [
      { name: "main", machineId: "mch_main", parentBranch: null },
      { name: "cand-safe", machineId: "mch_safe", parentBranch: "main" },
    ]);

    let nowCall = 0;
    const mock = makeShadowMockClient(async (machineId, sql) => {
      if (sql.includes("now()")) {
        nowCall++;
        return { rows: [`2026-12-25T10:00:0${nowCall}Z`] };
      }
      if (sql.includes("whoami")) {
        return { rows: [machineId] };
      }
      return { rows: ["balance=1000"] };
    });

    const proxy = await startProxy({ client: mock.client, store, pgPort: 0, uiPort: 0, reaperIntervalMs: 60_000 });
    proxies.push(proxy);

    await proxy.startShadow("main", "cand-safe");
    const tlsClient = await openTlsClient(proxy.pgPort, "main");
    try {
      // Multi-statement atomic transaction
      await tlsClient.query("BEGIN;");
      const r1 = await tlsClient.query("SELECT balance FROM accounts WHERE id = 1;");
      expect(r1.rows).toEqual(["balance=1000"]);
      await tlsClient.query("COMMIT;");

      // Non-deterministic query should NOT cause a false checksum divergence
      await tlsClient.query("SELECT now();");

      // Deterministic single query
      await tlsClient.query("SELECT sum(balance) FROM accounts;");

      const report = await proxy.drainShadow("main");
      expect(report).not.toBeNull();
      expect(report!.replayedTurns).toBe(3);
      expect(report!.replayedQueries).toBe(5);
      expect(report!.errorDivergences).toBe(0);
      expect(report!.checksumDivergences).toBe(0);
      expect(report!.nonDeterministicSkipped).toBe(1);

      const gate = proxy.getShadowReport("main", {
        maxErrorDivergences: 0,
        maxChecksumDivergences: 0,
        minReplayedQueries: 5,
      })!.gate!;
      expect(gate.passed).toBe(true);

      // Gate-protected promote succeeds while tlsClient remains connected!
      await proxy.promoteBranch("cand-safe", "main", {
        shadowGate: { maxErrorDivergences: 0, maxChecksumDivergences: 0, minReplayedQueries: 5 },
      });

      // Same TLS client now transparently hits mch_safe!
      const after = await tlsClient.query("SELECT whoami;");
      expect(after.rows).toEqual(["mch_safe"]);
      expect(tlsClient.closed).toBe(false);
    } finally {
      tlsClient.close();
    }
  });

  it("detects SQLSTATE errors, DataRow checksum mismatches, and row-count divergences, blocking shadow-gated promote", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vxpg-shadow-bad-"));
    tempDirs.push(dir);
    const store = new StateStore(join(dir, "state.db"));
    setupBranches(store, [
      { name: "main", machineId: "mch_main", parentBranch: null },
      { name: "cand-bad", machineId: "mch_bad", parentBranch: "main" },
    ]);

    const mock = makeShadowMockClient(async (machineId, sql) => {
      if (machineId === "mch_bad") {
        if (sql.includes("email")) {
          return { error: { sqlState: "42703", message: 'column "email" does not exist' } };
        }
        if (sql.includes("sum(balance)")) {
          return { rows: ["99500"] }; // mutated checksum vs 100000
        }
        if (sql.includes("LIMIT 2")) {
          return { rows: ["row1"] }; // 1 row vs 2 rows
        }
      }
      if (sql.includes("sum(balance)")) return { rows: ["100000"] };
      if (sql.includes("LIMIT 2")) return { rows: ["row1", "row2"] };
      return { rows: ["ok@example.com"] };
    });

    const proxy = await startProxy({ client: mock.client, store, pgPort: 0, uiPort: 0, reaperIntervalMs: 60_000 });
    proxies.push(proxy);

    await proxy.startShadow("main", "cand-bad");
    const tlsClient = await openTlsClient(proxy.pgPort, "main");
    try {
      const q1 = await tlsClient.query("SELECT email FROM users WHERE id = 7;");
      expect(q1.errored).toBe(false);
      const q2 = await tlsClient.query("SELECT sum(balance) FROM accounts;");
      expect(q2.rows).toEqual(["100000"]);
      const q3 = await tlsClient.query("SELECT id FROM accounts LIMIT 2;");
      expect(q3.rows).toEqual(["row1", "row2"]);

      const report = await proxy.drainShadow("main");
      expect(report!.errorDivergences).toBe(1);
      expect(report!.rowCountDivergences).toBe(1);
      expect(report!.checksumDivergences).toBe(2); // 1 row-count + 1 data-hash mismatch
      expect(report!.samples.some((s) => s.kind === "error" && s.shadowSqlState === "42703")).toBe(true);
      expect(report!.samples.some((s) => s.kind === "checksum")).toBe(true);
      expect(report!.samples.some((s) => s.kind === "row-count")).toBe(true);

      await expect(
        proxy.promoteBranch("cand-bad", "main", {
          shadowGate: { maxErrorDivergences: 0, maxChecksumDivergences: 0 },
        }),
      ).rejects.toThrow(/Shadow gate blocked promote/);

      // main must remain completely untouched on mch_main
      store.reload();
      expect(store.requireBranch("main").machineId).toBe("mch_main");
    } finally {
      tlsClient.close();
    }
  });

  it("drops shadow turns under backpressure without stalling primary, and enforces maxP95Ratio gate via HTTP API", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vxpg-shadow-bp-"));
    tempDirs.push(dir);
    const store = new StateStore(join(dir, "state.db"));
    setupBranches(store, [
      { name: "main", machineId: "mch_main", parentBranch: null },
      { name: "cand-slow", machineId: "mch_slow", parentBranch: "main" },
    ]);

    const mock = makeShadowMockClient(async (machineId) => {
      if (machineId === "mch_slow") {
        return { rows: ["ok"], delayMs: 300 };
      }
      return { rows: ["ok"], delayMs: 1 };
    });

    const proxy = await startProxy({ client: mock.client, store, pgPort: 0, uiPort: 0, reaperIntervalMs: 60_000 });
    proxies.push(proxy);

    // Warm up primary backend pool before enabling shadow so PBKDF2 auth doesn't skew timing under parallel CI load.
    const tlsClient = await openTlsClient(proxy.pgPort, "main");
    await tlsClient.query("SELECT 0;");

    // Start via HTTP API with tiny maxQueue=2
    const startRes = await fetch(`http://127.0.0.1:${proxy.uiPort}/api/shadow/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ source: "main", candidate: "cand-slow", maxQueue: 2 }),
    });
    expect(startRes.status).toBe(200);

    try {
      const t0 = Date.now();
      for (let i = 0; i < 10; i++) {
        const r = await tlsClient.query(`SELECT ${i};`);
        expect(r.rows).toEqual(["ok"]);
      }
      const primaryTotalMs = Date.now() - t0;
      // 10 queries on primary must finish MUCH faster than 10 * 300ms = 3000ms (proving zero primary stall even under parallel CPU load!)
      expect(primaryTotalMs).toBeLessThan(1800);

      const report = await proxy.drainShadow("main");
      expect(report!.droppedForBackpressure).toBeGreaterThan(0);
      expect(report!.p95Ratio).toBeGreaterThan(5);

      // Promote over HTTP with maxP95Ratio=2.0 must fail
      const promRes = await fetch(`http://127.0.0.1:${proxy.uiPort}/api/promote`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ source: "cand-slow", target: "main", shadowGate: { maxP95Ratio: 2.0 } }),
      });
      expect(promRes.status).toBe(500);
      const promJson = (await promRes.json()) as { error: string };
      expect(promJson.error).toContain("p95Ratio=");

      const stopRes = await fetch(`http://127.0.0.1:${proxy.uiPort}/api/shadow/stop`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ source: "main" }),
      });
      expect(stopRes.status).toBe(200);
    } finally {
      tlsClient.close();
    }
  });

  it("shadows Extended Query protocol (Parse/Bind/Execute/Sync) used by pgx/node-pg/JDBC drivers", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vxpg-shadow-ext-"));
    tempDirs.push(dir);
    const store = new StateStore(join(dir, "state.db"));
    setupBranches(store, [
      { name: "main", machineId: "mch_main", parentBranch: null },
      { name: "cand-ext", machineId: "mch_ext", parentBranch: "main" },
    ]);

    const mock = makeShadowMockClient(async (machineId, sql) => {
      if (machineId === "mch_ext" && sql.includes("bad_col")) {
        return { error: { sqlState: "42703", message: 'column "bad_col" does not exist' } };
      }
      return { rows: ["ext_ok"] };
    });

    const proxy = await startProxy({ client: mock.client, store, pgPort: 0, uiPort: 0, reaperIntervalMs: 60_000 });
    proxies.push(proxy);

    await proxy.startShadow("main", "cand-ext");
    const tlsClient = await openTlsClient(proxy.pgPort, "main");
    try {
      const ok = await tlsClient.extendedQuery("SELECT good_col FROM items WHERE id = 1");
      expect(ok.rows).toEqual(["ext_ok"]);

      const div = await tlsClient.extendedQuery("SELECT bad_col FROM items WHERE id = 1");
      expect(div.errored).toBe(false);

      const report = await proxy.drainShadow("main");
      expect(report!.replayedQueries).toBe(2);
      expect(report!.errorDivergences).toBe(1);
      expect(report!.samples[0]?.shadowSqlState).toBe("42703");
      expect(report!.samples[0]?.sql).toContain("bad_col");
    } finally {
      tlsClient.close();
    }
  });

  it("tracks named prepared statements across turns in ShadowSession with zero 26000 or 42P05 errors", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vxpg-shadow-cross-turn-"));
    tempDirs.push(dir);
    const store = new StateStore(join(dir, "state.db"));
    setupBranches(store, [
      { name: "main", machineId: "mch_main", parentBranch: null },
      { name: "cand-prep", machineId: "mch_prep", parentBranch: "main" },
    ]);

    const mock = makeShadowMockClient(async (_machineId, sql) => ({ rows: [`val:${sql}`] }));
    const proxy = await startProxy({ client: mock.client, store, pgPort: 0, uiPort: 0, reaperIntervalMs: 60_000 });
    proxies.push(proxy);

    const tlsClient = await openTlsClient(proxy.pgPort, "main");
    try {
      // Turn 1 BEFORE shadow starts: Parse named statement "pgx_s1" on primary client session!
      const parseFrame = encodePgFrame(
        "P",
        Buffer.concat([Buffer.from("pgx_s1\0SELECT 42\0", "utf8"), Buffer.alloc(2)]),
      );
      const bindFrame = encodePgFrame(
        "B",
        Buffer.concat([Buffer.from("\0pgx_s1\0", "utf8"), Buffer.alloc(6)]),
      );
      const execFrame = encodePgFrame("E", Buffer.concat([Buffer.from([0]), Buffer.alloc(4)]));
      const syncFrame = encodePgFrame("S", Buffer.alloc(0));

      // Parse + Bind + Execute in Turn 1 BEFORE shadow starts (so shadow has never seen Parse("pgx_s1")!)
      const r1 = await tlsClient.sendRaw(Buffer.concat([parseFrame, bindFrame, execFrame, syncFrame]));
      expect(r1.rows).toEqual(["val:SELECT 42"]);

      // Now enable shadow and send Bind("pgx_s1") WITHOUT Parse in Turns 2 and 3!
      await proxy.startShadow("main", "cand-prep");
      const r2 = await tlsClient.sendRaw(Buffer.concat([bindFrame, execFrame, syncFrame]));
      expect(r2.rows).toEqual(["val:SELECT 42"]);
      const r3 = await tlsClient.sendRaw(Buffer.concat([bindFrame, execFrame, syncFrame]));
      expect(r3.rows).toEqual(["val:SELECT 42"]);

      const report = await proxy.drainShadow("main");
      expect(report!.replayedQueries).toBe(2);
      expect(report!.errorDivergences).toBe(0);
      expect(report!.checksumDivergences).toBe(0);
    } finally {
      tlsClient.close();
    }
  });

  it("isolates concurrent clients using identical statement names (lrupsc_1_0) with different SQL on shared shadow backend", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vxpg-shadow-multicli-"));
    tempDirs.push(dir);
    const store = new StateStore(join(dir, "state.db"));
    setupBranches(store, [
      { name: "main", machineId: "mch_main", parentBranch: null },
      { name: "cand-multi", machineId: "mch_multi", parentBranch: "main" },
    ]);

    const mock = makeShadowMockClient(async (_machineId, sql) => ({ rows: [`out:${sql}`] }));
    const proxy = await startProxy({ client: mock.client, store, pgPort: 0, uiPort: 0, reaperIntervalMs: 60_000 });
    proxies.push(proxy);

    const cliA = await openTlsClient(proxy.pgPort, "main");
    const cliB = await openTlsClient(proxy.pgPort, "main");
    try {
      await proxy.startShadow("main", "cand-multi");

      const parseA = encodePgFrame("P", Buffer.concat([Buffer.from("lrupsc_1_0\0SELECT 'alpha'\0", "utf8"), Buffer.alloc(2)]));
      const parseB = encodePgFrame("P", Buffer.concat([Buffer.from("lrupsc_1_0\0SELECT 'beta'\0", "utf8"), Buffer.alloc(2)]));
      const bindSameName = encodePgFrame("B", Buffer.concat([Buffer.from("\0lrupsc_1_0\0", "utf8"), Buffer.alloc(6)]));
      const execFrame = encodePgFrame("E", Buffer.concat([Buffer.from([0]), Buffer.alloc(4)]));
      const syncFrame = encodePgFrame("S", Buffer.alloc(0));

      // Both clients prepare "lrupsc_1_0" with DIFFERENT SQL on the same user:database!
      const a1 = await cliA.sendRaw(Buffer.concat([parseA, bindSameName, execFrame, syncFrame]));
      expect(a1.rows).toEqual(["out:SELECT 'alpha'"]);
      const b1 = await cliB.sendRaw(Buffer.concat([parseB, bindSameName, execFrame, syncFrame]));
      expect(b1.rows).toEqual(["out:SELECT 'beta'"]);

      // Now interleave cross-turn Bind("lrupsc_1_0") WITHOUT Parse — must never collide on shadow!
      const a2 = await cliA.sendRaw(Buffer.concat([bindSameName, execFrame, syncFrame]));
      expect(a2.rows).toEqual(["out:SELECT 'alpha'"]);
      const b2 = await cliB.sendRaw(Buffer.concat([bindSameName, execFrame, syncFrame]));
      expect(b2.rows).toEqual(["out:SELECT 'beta'"]);

      // Client A runs DISCARD ALL — must not wipe Client B's prepared statement on the shared shadow backend!
      await cliA.query("DISCARD ALL;");
      const b3 = await cliB.sendRaw(Buffer.concat([bindSameName, execFrame, syncFrame]));
      expect(b3.rows).toEqual(["out:SELECT 'beta'"]);

      const report = await proxy.drainShadow("main");
      expect(report!.replayedQueries).toBe(6);
      expect(report!.errorDivergences).toBe(0);
      expect(report!.checksumDivergences).toBe(0);
    } finally {
      cliA.close();
      cliB.close();
    }
  });

  it("hashes prepared statement names exceeding PostgreSQL 63-byte NAMEDATALEN so long prefix-sharing names never collide", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vxpg-shadow-63b-"));
    tempDirs.push(dir);
    const store = new StateStore(join(dir, "state.db"));
    setupBranches(store, [
      { name: "main", machineId: "mch_main", parentBranch: null },
      { name: "cand-63b", machineId: "mch_63b", parentBranch: "main" },
    ]);

    const mock = makeShadowMockClient(async (_machineId, sql) => ({ rows: [`long:${sql}`] }));
    const proxy = await startProxy({ client: mock.client, store, pgPort: 0, uiPort: 0, reaperIntervalMs: 60_000 });
    proxies.push(proxy);

    // Two 60-character statement names differing ONLY in the final character!
    // Prepending "__vxs_1_" would produce 68 bytes and truncate to identical 63-byte identifiers without hashing.
    const prefix59 = "pgx_prepared_statement_with_a_very_long_shared_prefix_0000_";
    expect(prefix59.length).toBe(59);
    const longNameA = `${prefix59}A`;
    const longNameB = `${prefix59}B`;

    const cli1 = await openTlsClient(proxy.pgPort, "main");
    const cli2 = await openTlsClient(proxy.pgPort, "main");
    try {
      await proxy.startShadow("main", "cand-63b");

      const mkParse = (name: string, sql: string) =>
        encodePgFrame("P", Buffer.concat([Buffer.from(`${name}\0${sql}\0`, "utf8"), Buffer.alloc(2)]));
      const mkBind = (name: string) =>
        encodePgFrame("B", Buffer.concat([Buffer.from(`\0${name}\0`, "utf8"), Buffer.alloc(6)]));
      const execFrame = encodePgFrame("E", Buffer.concat([Buffer.from([0]), Buffer.alloc(4)]));
      const syncFrame = encodePgFrame("S", Buffer.alloc(0));

      // Client 1 prepares BOTH longNameA and longNameB; Client 2 prepares longNameA with different SQL.
      const r1a = await cli1.sendRaw(Buffer.concat([mkParse(longNameA, "SELECT 'c1_a'"), mkBind(longNameA), execFrame, syncFrame]));
      expect(r1a.rows).toEqual(["long:SELECT 'c1_a'"]);
      const r1b = await cli1.sendRaw(Buffer.concat([mkParse(longNameB, "SELECT 'c1_b'"), mkBind(longNameB), execFrame, syncFrame]));
      expect(r1b.rows).toEqual(["long:SELECT 'c1_b'"]);
      const r2a = await cli2.sendRaw(Buffer.concat([mkParse(longNameA, "SELECT 'c2_a'"), mkBind(longNameA), execFrame, syncFrame]));
      expect(r2a.rows).toEqual(["long:SELECT 'c2_a'"]);

      // Cross-turn Bind-only execution verifies zero truncation collisions across all three statements.
      expect((await cli1.sendRaw(Buffer.concat([mkBind(longNameA), execFrame, syncFrame]))).rows).toEqual(["long:SELECT 'c1_a'"]);
      expect((await cli1.sendRaw(Buffer.concat([mkBind(longNameB), execFrame, syncFrame]))).rows).toEqual(["long:SELECT 'c1_b'"]);
      expect((await cli2.sendRaw(Buffer.concat([mkBind(longNameA), execFrame, syncFrame]))).rows).toEqual(["long:SELECT 'c2_a'"]);

      const report = await proxy.drainShadow("main");
      expect(report!.replayedQueries).toBe(6);
      expect(report!.errorDivergences).toBe(0);
      expect(report!.checksumDivergences).toBe(0);
    } finally {
      cli1.close();
      cli2.close();
    }
  });
});
