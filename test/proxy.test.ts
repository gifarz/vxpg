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
  encodeCancelRequest,
  encodeErrorResponse,
  encodePgFrame,
  encodeReadyForQuery,
  encodeSASLInitialResponse,
  encodeSASLResponse,
  encodeSimpleQuery,
  encodeStartupMessage,
  encodeTerminate,
  extractPgMessages,
  GSSENC_REQUEST_CODE,
  inspectStartupPacket,
  SSL_REQUEST_CODE,
  type PgFrame,
} from "../src/pg-wire.js";
import { isCopyOutSql, startProxy, type RunningProxy } from "../src/proxy.js";
import { StateStore } from "../src/store.js";
import type { BranchPhase } from "../src/types.js";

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

function decodeFirstDataRow(frames: PgFrame[]): string | null {
  const row = frames.find((f) => f.type === "D");
  if (!row || row.payload.length < 6) return null;
  const len = row.payload.readInt32BE(2);
  return row.payload.subarray(6, 6 + len).toString("utf8");
}

function makeMockClient(initialPhases: Record<string, BranchPhase>, password = "vxpg") {
  const phases = new Map<string, BranchPhase>(Object.entries(initialPhases));
  const machineWorkers = new Map<string, string>();
  for (const id of Object.keys(initialPhases)) machineWorkers.set(id, "worker-0");
  let wakeCalls = 0;
  let hibernateCalls = 0;
  let moveCalls = 0;
  let pointCounter = 0;
  const receivedStartups: Array<{ machineId: string; params: Record<string, string> }> = [];
  const receivedQueries: string[] = [];
  const receivedCancels: Array<{ machineId: string; pid: number; secretKey: number }> = [];
  let nextBackendPid = 5000;
  const activeTunnels = new Set<Duplex>();
  let primaryCopyLocks = 0;
  let ddlSawZeroCopyLocks = true;
  let copyRowsEmitted = 0;

  const client = {
    node: {
      async list() {
        return [
          { kind: "worker", name: "worker-0", health: "alive", membership: "serving" },
          { kind: "worker", name: "worker-1", health: "alive", membership: "serving" },
        ];
      },
    },
    machine: {
      async get(id: string) {
        return { id, phase: phases.get(id) ?? "running", on: machineWorkers.get(id) ?? "worker-0" };
      },
      async move(id: string, opts?: { to?: string }) {
        moveCalls++;
        const dest = opts?.to ?? "worker-1";
        machineWorkers.set(id, dest);
        return { arrived: { id, phase: phases.get(id) ?? "running", on: dest } };
      },
      async create(opts: { name: string; on?: string }) {
        const id = `mch_fo_${++pointCounter}`;
        phases.set(id, "running");
        machineWorkers.set(id, opts.on ?? "worker-1");
        return { arrived: { id, name: opts.name, phase: "running", on: opts.on ?? "worker-1" } };
      },
      async stop(id: string) {
        phases.set(id, "stopped");
        return { arrived: { id, phase: "stopped" } };
      },
      async remove(id: string) {
        phases.delete(id);
        return { removed: id, left: [] };
      },
      device: {
        net(cfg: Record<string, unknown>) {
          return { kind: "net", ...cfg };
        },
      },
      async *moving(id: string) {
        yield { machine: id, from: "worker-0", to: machineWorkers.get(id) ?? "worker-1", step: "copying-memory", round: 0, remaining: 4096 };
        yield { machine: id, from: "worker-0", to: machineWorkers.get(id) ?? "worker-1", step: "done", round: 1, remaining: 0, heldStill: 14 };
      },
      async wake(id: string) {
        wakeCalls++;
        await new Promise((r) => setTimeout(r, 35));
        phases.set(id, "running");
        return { arrived: { id, phase: "running" } };
      },
      async hibernate(id: string) {
        hibernateCalls++;
        phases.set(id, "hibernated");
        return { arrived: { id, phase: "hibernated" } };
      },
      async capture(id: string) {
        pointCounter++;
        const pt = {
          id: `pnt_mock_${pointCounter}`,
          phase: "ready",
          disks: { boot: { id: `dsk_mock_${pointCounter}` } },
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
          return { code: 0, output: enc.encode("0/1A00000\n"), errors: new Uint8Array() };
        }
        return { code: 0, output: enc.encode("ok\n"), errors: new Uint8Array() };
      },
      async tunnel(machineId: string, _port: number): Promise<Duplex> {
        let stage: "startup" | "scram1" | "scram2" | "ready" = "startup";
        let inTx = false;
        let acc = Buffer.alloc(0);
        const scram = createScramServerSession(password);
        const myPid = nextBackendPid++;
        const mySecret = myPid * 17;
        const prepared = new Map<string, string>();
        let boundStmtSql: string | null = null;
        let boundError: string | null = null;
        let sessionTz = "UTC";
        let copyAborted = false;
        let holdsPrimaryCopyLock = false;

        const releaseCopyLock = () => {
          copyAborted = true;
          if (holdsPrimaryCopyLock) {
            holdsPrimaryCopyLock = false;
            primaryCopyLocks = Math.max(0, primaryCopyLocks - 1);
          }
        };

        const duplex = makeInMemoryDuplex((buf, reply) => {
          acc = Buffer.concat([acc, buf]);
          if (stage === "startup") {
            const parsed = inspectStartupPacket(acc);
            if (parsed.kind === "cancel-request") {
              acc = acc.subarray(parsed.consumed);
              receivedCancels.push({ machineId, pid: parsed.pid, secretKey: parsed.secretKey });
              void duplex.close();
              return;
            }
            if (parsed.kind !== "startup") return;
            acc = acc.subarray(parsed.consumed);
            receivedStartups.push({ machineId, params: parsed.params });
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
            } else if (stage === "ready" && f.type === "Q") {
              const sql = f.payload.toString("utf8").replace(/\0+$/, "").trim();
              receivedQueries.push(sql);
              if (/^BEGIN\b/i.test(sql)) {
                inTx = true;
                reply(Buffer.concat([encodeCommandComplete("BEGIN"), encodeReadyForQuery("T")]));
              } else if (/^COMMIT\b/i.test(sql)) {
                inTx = false;
                reply(Buffer.concat([encodeCommandComplete("COMMIT"), encodeReadyForQuery("I")]));
              } else if (/^DISCARD\s+ALL/i.test(sql)) {
                prepared.clear();
                sessionTz = "UTC";
                reply(Buffer.concat([encodeCommandComplete("DISCARD ALL"), encodeReadyForQuery("I")]));
              } else if (/^SET\s+TimeZone\s*=\s*'([^']+)'/i.test(sql)) {
                const m = /^SET\s+TimeZone\s*=\s*'([^']+)'/i.exec(sql);
                if (m) sessionTz = m[1]!;
                reply(Buffer.concat([encodeCommandComplete("SET"), encodeReadyForQuery(inTx ? "T" : "I")]));
              } else if (/^SET\s+synchronize_seqscans\s*=\s*off/i.test(sql)) {
                reply(Buffer.concat([encodeCommandComplete("SET"), encodeReadyForQuery(inTx ? "T" : "I")]));
              } else if (/^COPY\s+big_table\s+TO\s+STDOUT/i.test(sql)) {
                const copyOutHeader = encodePgFrame("H", Buffer.from([0, 0, 1, 0, 0]));
                reply(copyOutHeader);
                const totalRows = 20;
                if (machineId === "mch_main") {
                  holdsPrimaryCopyLock = true;
                  primaryCopyLocks++;
                  void (async () => {
                    for (let r = 1; r <= totalRows; r++) {
                      await new Promise((res) => setTimeout(res, 50));
                      if (copyAborted) return;
                      copyRowsEmitted = r;
                      reply(encodePgFrame("d", Buffer.from(`row_${String(r).padStart(2, "0")}\n`, "utf8")));
                    }
                    if (copyAborted) return;
                    releaseCopyLock();
                    reply(
                      Buffer.concat([
                        encodePgFrame("c", Buffer.alloc(0)),
                        encodeCommandComplete(`COPY ${totalRows}`),
                        encodeReadyForQuery(inTx ? "T" : "I"),
                      ]),
                    );
                  })();
                } else {
                  const chunks: Buffer[] = [];
                  for (let r = 1; r <= totalRows; r++) {
                    chunks.push(encodePgFrame("d", Buffer.from(`row_${String(r).padStart(2, "0")}\n`, "utf8")));
                  }
                  chunks.push(
                    encodePgFrame("c", Buffer.alloc(0)),
                    encodeCommandComplete(`COPY ${totalRows}`),
                    encodeReadyForQuery(inTx ? "T" : "I"),
                  );
                  reply(Buffer.concat(chunks));
                }
              } else if (/^ALTER\s+TABLE\b/i.test(sql)) {
                if (primaryCopyLocks > 0) ddlSawZeroCopyLocks = false;
                reply(Buffer.concat([encodeCommandComplete("ALTER TABLE"), encodeReadyForQuery(inTx ? "T" : "I")]));
              } else if (/^SHOW\s+TimeZone/i.test(sql)) {
                reply(
                  Buffer.concat([
                    encodeDataRow(`${machineId}@${machineWorkers.get(machineId)}:tz=${sessionTz}`),
                    encodeCommandComplete("SHOW"),
                    encodeReadyForQuery(inTx ? "T" : "I"),
                  ]),
                );
              } else {
                reply(
                  Buffer.concat([
                    encodeDataRow(`${machineId}:${sql}`),
                    encodeCommandComplete("SELECT 1"),
                    encodeReadyForQuery(inTx ? "T" : "I"),
                  ]),
                );
              }
            } else if (stage === "ready" && f.type === "P") {
              const nul1 = f.payload.indexOf(0);
              const nul2 = f.payload.indexOf(0, nul1 + 1);
              const stmtName = f.payload.toString("utf8", 0, nul1);
              const querySql = f.payload.toString("utf8", nul1 + 1, nul2);
              prepared.set(stmtName, querySql);
              reply(encodePgFrame("1", Buffer.alloc(0)));
            } else if (stage === "ready" && f.type === "B") {
              const nul1 = f.payload.indexOf(0);
              const nul2 = f.payload.indexOf(0, nul1 + 1);
              const stmtName = f.payload.toString("utf8", nul1 + 1, nul2);
              if (!prepared.has(stmtName)) {
                boundStmtSql = null;
                boundError = `prepared statement "${stmtName}" does not exist`;
                reply(encodeErrorResponse(boundError, "26000", "ERROR"));
              } else {
                boundError = null;
                boundStmtSql = prepared.get(stmtName)!;
                reply(encodePgFrame("2", Buffer.alloc(0)));
              }
            } else if (stage === "ready" && f.type === "E") {
              if (!boundError && boundStmtSql !== null) {
                reply(
                  Buffer.concat([
                    encodeDataRow(`${machineId}@${machineWorkers.get(machineId)}:exec:${boundStmtSql}`),
                    encodeCommandComplete("SELECT 1"),
                  ]),
                );
              }
            } else if (stage === "ready" && f.type === "C") {
              if (f.payload[0] === 0x53) {
                const nul = f.payload.indexOf(0, 1);
                prepared.delete(f.payload.toString("utf8", 1, nul));
              }
              reply(encodePgFrame("3", Buffer.alloc(0)));
            } else if (stage === "ready" && f.type === "S") {
              boundError = null;
              boundStmtSql = null;
              reply(encodeReadyForQuery(inTx ? "T" : "I"));
            }
          }
        });

        const origClose = duplex.close.bind(duplex);
        duplex.close = async () => {
          releaseCopyLock();
          await origClose();
        };
        const origEnd = duplex.end.bind(duplex);
        duplex.end = async () => {
          releaseCopyLock();
          await origEnd();
        };
        activeTunnels.add(duplex);
        return duplex;
      },
    },
    point: {
      async get(id: string) {
        return { id, phase: "ready", bootDiskId: `dsk_${id}`, disks: { boot: `dsk_${id}` } };
      },
      async remove() {
        return { removed: true };
      },
    },
    disk: {
      async copy(id: string) {
        return { id: `dsk_copy_${id}` };
      },
      async remove() {
        return { removed: true };
      },
    },
    image: {
      async point(pt: { id: string }, opts?: { disk?: string }) {
        return { kind: "point", pointId: pt.id, disk: opts?.disk };
      },
    },
  } as unknown as Client;

  return {
    client,
    phases,
    getWakeCalls: () => wakeCalls,
    getHibernateCalls: () => hibernateCalls,
    getMoveCalls: () => moveCalls,
    getDdlSawZeroCopyLocks: () => ddlSawZeroCopyLocks,
    getCopyRowsEmitted: () => copyRowsEmitted,
    receivedStartups,
    receivedQueries,
    receivedCancels,
  };
}

class TestPgClient {
  private stream: NodeDuplex;
  private buf = Buffer.alloc(0);
  private frames: PgFrame[] = [];
  private waiter: ((f: PgFrame | null) => void) | null = null;
  closed = false;
  backendPid = 0;
  backendSecret = 0;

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
    stream.on("error", () => {
      this.closed = true;
    });
  }

  async nextFrame(): Promise<PgFrame | null> {
    if (this.frames.length > 0) return this.frames.shift()!;
    if (this.closed) return null;
    return new Promise((resolve) => {
      this.waiter = resolve;
    });
  }

  async startupAndAuth(params: Record<string, string>, password: string): Promise<{ ok: boolean; error?: string }> {
    this.stream.write(encodeStartupMessage(params));
    const scram = createScramClientSession(password);
    while (true) {
      const f = await this.nextFrame();
      if (!f) return { ok: false, error: "EOF" };
      if (f.type === "E") return { ok: false, error: f.payload.toString("utf8") };
      if (f.type === "R") {
        const authType = f.payload.readInt32BE(0);
        if (authType === 10) {
          this.stream.write(encodeSASLInitialResponse("SCRAM-SHA-256", scram.clientFirstMsg()));
        } else if (authType === 11) {
          const sf = f.payload.subarray(4).toString("utf8");
          this.stream.write(encodeSASLResponse(scram.handleServerFirst(sf)));
        } else if (authType === 12) {
          expect(scram.verifyServerFinal(f.payload.subarray(4).toString("utf8"))).toBe(true);
        }
      } else if (f.type === "K" && f.payload.length >= 8) {
        this.backendPid = f.payload.readInt32BE(0);
        this.backendSecret = f.payload.readInt32BE(4);
      } else if (f.type === "Z") {
        return { ok: true };
      }
    }
  }

  async query(sql: string): Promise<{ frames: PgFrame[]; value: string | null; txStatus: string }> {
    this.stream.write(encodeSimpleQuery(sql));
    const out: PgFrame[] = [];
    while (true) {
      const f = await this.nextFrame();
      if (!f) throw new Error("Socket closed mid-query");
      out.push(f);
      if (f.type === "Z") {
        return {
          frames: out,
          value: decodeFirstDataRow(out),
          txStatus: String.fromCharCode(f.payload[0]!),
        };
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

function openTcp(port: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const s = connectTcp(port, "127.0.0.1", () => resolve(s));
    s.once("error", reject);
  });
}

function readOneByte(sock: Socket): Promise<string> {
  return new Promise((resolve, reject) => {
    const onData = (chunk: Buffer) => {
      sock.off("data", onData);
      if (chunk.length > 1) sock.unshift(chunk.subarray(1));
      resolve(chunk.subarray(0, 1).toString("ascii"));
    };
    sock.on("data", onData);
    sock.once("error", reject);
  });
}

async function openTlsPgClient(port: number): Promise<{ client: TestPgClient; tlsSock: TLSSocket }> {
  const raw = await openTcp(port);
  // 1. GSSENCRequest -> expect 'N'
  const gss = Buffer.alloc(8);
  gss.writeInt32BE(8, 0);
  gss.writeInt32BE(GSSENC_REQUEST_CODE, 4);
  raw.write(gss);
  expect(await readOneByte(raw)).toBe("N");

  // 2. SSLRequest -> expect 'S'
  const ssl = Buffer.alloc(8);
  ssl.writeInt32BE(8, 0);
  ssl.writeInt32BE(SSL_REQUEST_CODE, 4);
  raw.write(ssl);
  expect(await readOneByte(raw)).toBe("S");

  // 3. Upgrade socket to TLS 1.2/1.3
  const tlsSock = await new Promise<TLSSocket>((resolve, reject) => {
    const s = connectTls({ socket: raw, rejectUnauthorized: false, servername: "localhost" }, () => resolve(s));
    s.once("error", reject);
  });
  return { client: new TestPgClient(tlsSock), tlsSock };
}

describe("Multiplexed TLS PostgreSQL v3 Proxy", () => {
  const tempDirs: string[] = [];
  const proxies: RunningProxy[] = [];

  afterEach(async () => {
    while (proxies.length > 0) {
      await proxies.pop()!.close();
    }
    StateStore.closeAll();
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function setupStore(): StateStore {
    const dir = mkdtempSync(join(tmpdir(), "vxpg-proxy-"));
    tempDirs.push(dir);
    return new StateStore(join(dir, "state.json"));
  }

  it("terminates real TLS (SSLRequest -> 'S'), authenticates via SCRAM-SHA-256, routes branch/db, and rejects bad passwords", async () => {
    const store = setupStore();
    const now = new Date().toISOString();
    store.upsertBranch({
      name: "feat",
      machineId: "mch_feat",
      networkId: "net_1",
      parentBranch: "main",
      sourcePointId: "pnt_1",
      cpus: 1,
      memoryMiB: 512,
      autoHibernateSec: 0,
      createdAt: now,
      lastPhase: "running",
      lastActivityAt: now,
      password: "vxpg",
      guestServiceEnabled: true,
    });

    const mock = makeMockClient({ mch_feat: "running" });
    const proxy = await startProxy({
      client: mock.client,
      store,
      pgPort: 0,
      uiPort: 0,
      reaperIntervalMs: 60_000,
    });
    proxies.push(proxy);

    // Valid TLS + SCRAM-SHA-256 session
    const { client: pg } = await openTlsPgClient(proxy.pgPort);
    try {
      const auth = await pg.startupAndAuth({ user: "postgres", database: "feat/analytics" }, "vxpg");
      expect(auth.ok).toBe(true);

      const res = await pg.query("SELECT current_database()");
      expect(res.value).toBe("mch_feat:SELECT current_database()");
      expect(res.txStatus).toBe("I");
      expect(mock.receivedStartups[0]?.params.database).toBe("analytics");
      expect(proxy.getMetrics().tlsSessions).toBe(1);
    } finally {
      pg.close();
    }

    // Wrong password -> SQLSTATE 28P01
    const { client: bad } = await openTlsPgClient(proxy.pgPort);
    try {
      const auth = await bad.startupAndAuth({ user: "postgres", database: "feat" }, "wrong-pass");
      expect(auth.ok).toBe(false);
      expect(auth.error).toContain("28P01");
    } finally {
      bad.close();
    }
  });

  it("returns framed PostgreSQL ErrorResponse (SQLSTATE 3D000) for unknown branch", async () => {
    const store = setupStore();
    const mock = makeMockClient({});
    const proxy = await startProxy({
      client: mock.client,
      store,
      pgPort: 0,
      uiPort: 0,
      reaperIntervalMs: 60_000,
    });
    proxies.push(proxy);

    const raw = await openTcp(proxy.pgPort);
    const pg = new TestPgClient(raw);
    try {
      const auth = await pg.startupAndAuth({ user: "postgres", database: "missing-branch" }, "vxpg");
      expect(auth.ok).toBe(false);
      expect(auth.error).toContain("3D000");
      expect(auth.error).toContain('branch "missing-branch" does not exist');
    } finally {
      pg.close();
    }
  });

  it("coalesces concurrent wakes AND keeps parked TLS clients alive across Hibernate -> Wake and Promote", async () => {
    const store = setupStore();
    const now = new Date().toISOString();
    store.upsertBranch({
      name: "main",
      machineId: "mch_main",
      networkId: "net_1",
      parentBranch: null,
      sourcePointId: "pnt_tpl",
      cpus: 1,
      memoryMiB: 512,
      autoHibernateSec: 0,
      createdAt: now,
      lastPhase: "hibernated",
      lastActivityAt: now,
      password: "vxpg",
      guestServiceEnabled: false,
    });
    store.upsertBranch({
      name: "release",
      machineId: "mch_release",
      networkId: "net_1",
      parentBranch: "main",
      sourcePointId: "pnt_rel",
      cpus: 1,
      memoryMiB: 512,
      autoHibernateSec: 0,
      createdAt: now,
      lastPhase: "running",
      lastActivityAt: now,
      password: "vxpg",
      guestServiceEnabled: false,
    });

    const mock = makeMockClient({ mch_main: "hibernated", mch_release: "running" });
    const proxy = await startProxy({
      client: mock.client,
      store,
      pgPort: 0,
      uiPort: 0,
      reaperIntervalMs: 60_000,
    });
    proxies.push(proxy);

    // 1. Open 4 persistent TLS clients against hibernated "main" and fire simultaneous queries
    const clients = await Promise.all(
      Array.from({ length: 4 }, async () => {
        const { client: c } = await openTlsPgClient(proxy.pgPort);
        const auth = await c.startupAndAuth({ user: "postgres", database: "main" }, "vxpg");
        expect(auth.ok).toBe(true);
        return c;
      }),
    );

    try {
      const q1 = await Promise.all(clients.map((c, i) => c.query(`SELECT ${i}`)));
      expect(q1.map((r) => r.value)).toEqual([
        "mch_main:SELECT 0",
        "mch_main:SELECT 1",
        "mch_main:SELECT 2",
        "mch_main:SELECT 3",
      ]);
      // Single-flight guarantee: strictly 1 wake() call despite 4 simultaneous clients!
      expect(mock.getWakeCalls()).toBe(1);

      // 2. Hibernate "main" while ALL 4 TLS clients stay OPEN and parked!
      await proxy.hibernateBranch("main");
      expect(mock.getHibernateCalls()).toBe(1);
      expect(mock.phases.get("mch_main")).toBe("hibernated");
      expect(clients.every((c) => !c.closed)).toBe(true);

      // 3. Fire queries on the EXACT SAME 4 open TLS clients -> transparent wake, 0 disconnects!
      const q2 = await Promise.all(clients.map((c, i) => c.query(`SELECT after_wake_${i}`)));
      expect(q2.map((r) => r.value)).toEqual([
        "mch_main:SELECT after_wake_0",
        "mch_main:SELECT after_wake_1",
        "mch_main:SELECT after_wake_2",
        "mch_main:SELECT after_wake_3",
      ]);
      expect(mock.getWakeCalls()).toBe(2);
      expect(proxy.getMetrics().totalHibernatesPreservingClients).toBe(1);

      // 4. Hold an open BEGIN transaction on client[0]; verify promote waits for COMMIT before swapping!
      const beginRes = await clients[0]!.query("BEGIN");
      expect(beginRes.txStatus).toBe("T");
      expect(proxy.getMetrics().activeTransactions.main).toBe(1);

      let promoteFinished = false;
      const promotePromise = proxy.promoteBranch("release", "main").then((r) => {
        promoteFinished = true;
        return r;
      });

      await new Promise((r) => setTimeout(r, 40));
      expect(promoteFinished).toBe(false); // Drain gate held while BEGIN txn is active!

      const commitRes = await clients[0]!.query("COMMIT");
      expect(commitRes.txStatus).toBe("I");
      await promotePromise;
      expect(promoteFinished).toBe(true);
      expect(clients.every((c) => !c.closed)).toBe(true);

      // 5. Next query on the EXACT SAME 4 open TLS clients hits mch_release with 0 disconnects!
      const q3 = await Promise.all(clients.map((c, i) => c.query(`SELECT after_promote_${i}`)));
      expect(q3.map((r) => r.value)).toEqual([
        "mch_release:SELECT after_promote_0",
        "mch_release:SELECT after_promote_1",
        "mch_release:SELECT after_promote_2",
        "mch_release:SELECT after_promote_3",
      ]);
      expect(proxy.getMetrics().totalPromotesPreservingClients).toBe(1);
    } finally {
      for (const c of clients) c.close();
    }
  });

  it("auto-hibernates an idle branch even while a client TLS connection stays parked, then wakes on next query", async () => {
    const store = setupStore();
    const now = new Date().toISOString();
    store.upsertBranch({
      name: "main",
      machineId: "mch_main",
      networkId: "net_1",
      parentBranch: null,
      sourcePointId: "pnt_tpl",
      cpus: 1,
      memoryMiB: 512,
      autoHibernateSec: 0.25,
      createdAt: now,
      lastPhase: "running",
      lastActivityAt: now,
      password: "vxpg",
      guestServiceEnabled: false,
    });

    const mock = makeMockClient({ mch_main: "running" });
    const proxy = await startProxy({
      client: mock.client,
      store,
      pgPort: 0,
      uiPort: 0,
      reaperIntervalMs: 60,
    });
    proxies.push(proxy);

    const { client: pg } = await openTlsPgClient(proxy.pgPort);
    try {
      expect((await pg.startupAndAuth({ user: "postgres", database: "main" }, "vxpg")).ok).toBe(true);
      expect((await pg.query("SELECT 1")).value).toBe("mch_main:SELECT 1");

      const hibBefore = mock.getHibernateCalls();
      const wakesBefore = mock.getWakeCalls();

      // Leave client open and parked -> reaper auto-hibernates the VM while keeping TLS socket open!
      await new Promise((r) => setTimeout(r, 420));
      expect(mock.getHibernateCalls() - hibBefore).toBe(1);
      expect(pg.closed).toBe(false);

      // Next query on the same socket transparently wakes the VM!
      expect((await pg.query("SELECT 2")).value).toBe("mch_main:SELECT 2");
      expect(mock.getWakeCalls() - wakesBefore).toBe(1);
    } finally {
      pg.close();
    }
  });

  it("strips passwords from /api/state responses and exposes proxy mode & TLS metadata", async () => {
    const store = setupStore();
    const now = new Date().toISOString();
    store.setTemplate({
      networkId: "net_1",
      baseDiskId: "dsk_base",
      pointId: "pnt_tpl",
      pointDiskId: "dsk_tpl",
      image: "postgres:17-alpine",
      cpus: 1,
      memoryMiB: 512,
      password: "super-secret-template",
      pinned: true,
      guestServiceEnabled: true,
      createdAt: now,
      coldBootMs: 12000,
      captureMs: 600,
    });
    store.upsertBranch({
      name: "main",
      machineId: "mch_main",
      networkId: "net_1",
      parentBranch: null,
      sourcePointId: "pnt_tpl",
      cpus: 1,
      memoryMiB: 512,
      autoHibernateSec: 0,
      createdAt: now,
      lastPhase: "running",
      lastActivityAt: now,
      password: "super-secret-branch",
      guestServiceEnabled: true,
    });

    const mock = makeMockClient({ mch_main: "running" });
    const proxy = await startProxy({
      client: mock.client,
      store,
      pgPort: 0,
      uiPort: 0,
      reaperIntervalMs: 60_000,
    });
    proxies.push(proxy);

    const res = await fetch(`http://127.0.0.1:${proxy.uiPort}/api/state`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      template: Record<string, unknown> | null;
      branches: Array<Record<string, unknown>>;
      proxyMode: string;
      tlsEnabled: boolean;
    };
    expect("password" in (body.template ?? {})).toBe(false);
    expect(body.branches).toHaveLength(1);
    expect("password" in body.branches[0]!).toBe(false);
    expect(body.proxyMode).toBe("multiplex");
    expect(body.tlsEnabled).toBe(true);
    expect(JSON.stringify(body)).not.toContain("super-secret");
  });

  it("runs DISCARD ALL when handing a pooled backend to a different multiplexed client", async () => {
    const store = setupStore();
    const now = new Date().toISOString();
    store.upsertBranch({
      name: "main",
      machineId: "mch_main",
      networkId: "net_1",
      parentBranch: null,
      sourcePointId: "pnt_tpl",
      cpus: 1,
      memoryMiB: 512,
      autoHibernateSec: 0,
      createdAt: now,
      lastPhase: "running",
      lastActivityAt: now,
      password: "vxpg",
      guestServiceEnabled: false,
    });

    const mock = makeMockClient({ mch_main: "running" });
    const proxy = await startProxy({
      client: mock.client,
      store,
      pgPort: 0,
      uiPort: 0,
      reaperIntervalMs: 60_000,
    });
    proxies.push(proxy);

    const { client: c1 } = await openTlsPgClient(proxy.pgPort);
    const { client: c2 } = await openTlsPgClient(proxy.pgPort);
    try {
      expect((await c1.startupAndAuth({ user: "postgres", database: "main" }, "vxpg")).ok).toBe(true);
      expect((await c2.startupAndAuth({ user: "postgres", database: "main" }, "vxpg")).ok).toBe(true);

      // Client 1 runs two queries consecutively -> same-client affinity, NO DISCARD ALL needed.
      await c1.query("SELECT set_config('search_path', '', false)");
      await c1.query("SELECT 1");
      expect(mock.receivedQueries).not.toContain("DISCARD ALL;");

      // Client 2 reuses the pooled backend -> proxy MUST execute DISCARD ALL first!
      await c2.query("SELECT count(*) FROM accounts");
      expect(mock.receivedQueries).toContain("DISCARD ALL;");
      expect(mock.receivedStartups).toHaveLength(1); // Strictly 1 backend tunnel reused cleanly!
    } finally {
      c1.close();
      c2.close();
    }
  });

  it("forwards PostgreSQL CancelRequest (80877102) to the active pinned backend tunnel", async () => {
    const store = setupStore();
    const now = new Date().toISOString();
    store.upsertBranch({
      name: "main",
      machineId: "mch_main",
      networkId: "net_1",
      parentBranch: null,
      sourcePointId: "pnt_tpl",
      cpus: 1,
      memoryMiB: 512,
      autoHibernateSec: 0,
      createdAt: now,
      lastPhase: "running",
      lastActivityAt: now,
      password: "vxpg",
      guestServiceEnabled: false,
    });

    const mock = makeMockClient({ mch_main: "running" });
    const proxy = await startProxy({
      client: mock.client,
      store,
      pgPort: 0,
      uiPort: 0,
      reaperIntervalMs: 60_000,
    });
    proxies.push(proxy);

    const { client: pg } = await openTlsPgClient(proxy.pgPort);
    try {
      expect((await pg.startupAndAuth({ user: "postgres", database: "main" }, "vxpg")).ok).toBe(true);
      expect(pg.backendPid).toBeGreaterThan(0);
      expect(pg.backendSecret).toBeGreaterThan(0);

      // Pin backend via an open transaction so CancelRequest maps client key -> backend key.
      expect((await pg.query("BEGIN")).txStatus).toBe("T");

      const cancelSock = await openTcp(proxy.pgPort);
      cancelSock.write(encodeCancelRequest(pg.backendPid, pg.backendSecret));
      await new Promise<void>((r) => cancelSock.once("close", () => r()));

      await new Promise((r) => setTimeout(r, 40));
      expect(mock.receivedCancels).toHaveLength(1);
      expect(mock.receivedCancels[0]).toEqual({
        machineId: "mch_main",
        pid: 5000,
        secretKey: 5000 * 17,
      });
      expect(proxy.getMetrics().totalCancelRequestsForwarded).toBe(1);

      expect((await pg.query("COMMIT")).txStatus).toBe("I");
    } finally {
      pg.close();
    }
  });

  it("enforces Bearer API auth when apiToken is set and disables /api/sql by default", async () => {
    const store = setupStore();
    const now = new Date().toISOString();
    store.upsertBranch({
      name: "main",
      machineId: "mch_main",
      networkId: "net_1",
      parentBranch: null,
      sourcePointId: "pnt_tpl",
      cpus: 1,
      memoryMiB: 512,
      autoHibernateSec: 0,
      createdAt: now,
      lastPhase: "running",
      lastActivityAt: now,
      password: "vxpg",
      guestServiceEnabled: false,
    });

    const mock = makeMockClient({ mch_main: "running" });
    const proxy = await startProxy({
      client: mock.client,
      store,
      pgPort: 0,
      uiPort: 0,
      apiToken: "top-secret-bearer-token",
      reaperIntervalMs: 60_000,
    });
    proxies.push(proxy);

    const unauth = await fetch(`http://127.0.0.1:${proxy.uiPort}/api/state`);
    expect(unauth.status).toBe(401);

    const badAuth = await fetch(`http://127.0.0.1:${proxy.uiPort}/api/state`, {
      headers: { Authorization: "Bearer wrong-token" },
    });
    expect(badAuth.status).toBe(401);

    const authed = await fetch(`http://127.0.0.1:${proxy.uiPort}/api/state`, {
      headers: { Authorization: "Bearer top-secret-bearer-token" },
    });
    expect(authed.status).toBe(200);
    const stateJson = (await authed.json()) as { authRequired: boolean; sqlConsoleEnabled: boolean };
    expect(stateJson.authRequired).toBe(true);
    expect(stateJson.sqlConsoleEnabled).toBe(false);

    const sqlBlocked = await fetch(`http://127.0.0.1:${proxy.uiPort}/api/sql`, {
      method: "POST",
      headers: {
        Authorization: "Bearer top-secret-bearer-token",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ branch: "main", sql: "SELECT 1" }),
    });
    expect(sqlBlocked.status).toBe(403);
  });

  it("rehydrates named Extended Query prepared statements (Parse/Bind) and session SETs across Hibernate -> Wake, Live Move, and Promote", async () => {
    const store = setupStore();
    const now = new Date().toISOString();
    store.upsertBranch({
      name: "main",
      machineId: "mch_main",
      networkId: "net_1",
      workerNode: "worker-0",
      parentBranch: null,
      sourcePointId: "pnt_tpl",
      cpus: 1,
      memoryMiB: 512,
      autoHibernateSec: 0,
      createdAt: now,
      lastPhase: "running",
      lastActivityAt: now,
      password: "vxpg",
      guestServiceEnabled: false,
    });
    store.upsertBranch({
      name: "release",
      machineId: "mch_release",
      networkId: "net_2",
      workerNode: "worker-1",
      parentBranch: "main",
      sourcePointId: "pnt_rel",
      cpus: 1,
      memoryMiB: 512,
      autoHibernateSec: 0,
      createdAt: now,
      lastPhase: "running",
      lastActivityAt: now,
      password: "vxpg",
      guestServiceEnabled: false,
    });

    const mock = makeMockClient({ mch_main: "running", mch_release: "running" });
    const proxy = await startProxy({
      client: mock.client,
      store,
      pgPort: 0,
      uiPort: 0,
      reaperIntervalMs: 60_000,
    });
    proxies.push(proxy);

    const encodeParse = (stmt: string, sql: string) =>
      encodePgFrame("P", Buffer.concat([Buffer.from(stmt + "\0" + sql + "\0", "utf8"), Buffer.from([0, 0])]));
    const encodeBind = (stmt: string) =>
      encodePgFrame("B", Buffer.concat([Buffer.from("\0" + stmt + "\0", "utf8"), Buffer.from([0, 0, 0, 0, 0, 0])]));
    const encodeExecute = () => encodePgFrame("E", Buffer.concat([Buffer.from([0]), Buffer.from([0, 0, 0, 0])]));
    const encodeSync = () => encodePgFrame("S", Buffer.alloc(0));

    const { client: pg, tlsSock } = await openTlsPgClient(proxy.pgPort);
    const runExtended = async (frames: Buffer[]) => {
      tlsSock.write(Buffer.concat(frames));
      const collected: PgFrame[] = [];
      while (true) {
        const f = await pg.nextFrame();
        if (!f) throw new Error("unexpected EOF");
        collected.push(f);
        if (f.type === "Z") break;
      }
      return collected;
    };

    try {
      expect((await pg.startupAndAuth({ user: "postgres", database: "main" }, "vxpg")).ok).toBe(true);

      // 1. Set session GUC + prepare a named Extended Query statement on main (worker-0)
      await pg.query("SET TimeZone = 'Asia/Jakarta'");
      const p1 = await runExtended([
        encodeParse("stmt_orders", "SELECT count(*) FROM orders"),
        encodeBind("stmt_orders"),
        encodeExecute(),
        encodeSync(),
      ]);
      expect(p1.some((f) => f.type === "E")).toBe(false);
      expect(decodeFirstDataRow(p1)).toBe("mch_main@worker-0:exec:SELECT count(*) FROM orders");

      // 2. Hibernate main -> open TLS client stays parked -> Bind+Execute WITHOUT re-sending Parse!
      await proxy.hibernateBranch("main");
      const p2 = await runExtended([encodeBind("stmt_orders"), encodeExecute(), encodeSync()]);
      expect(p2.some((f) => f.type === "E")).toBe(false);
      expect(decodeFirstDataRow(p2)).toBe("mch_main@worker-0:exec:SELECT count(*) FROM orders");
      expect((await pg.query("SHOW TimeZone")).value).toBe("mch_main@worker-0:tz=Asia/Jakarta");

      // 3. Live-migrate main from worker-0 -> worker-1 -> Bind+Execute still succeeds with 0 drops!
      const moved = await proxy.moveBranch("main", { to: "worker-1", heldStillAtMostMs: 50 });
      expect(moved.fromWorker).toBe("worker-0");
      expect(moved.toWorker).toBe("worker-1");
      expect(mock.getMoveCalls()).toBe(1);
      const p3 = await runExtended([encodeBind("stmt_orders"), encodeExecute(), encodeSync()]);
      expect(p3.some((f) => f.type === "E")).toBe(false);
      expect(decodeFirstDataRow(p3)).toBe("mch_main@worker-1:exec:SELECT count(*) FROM orders");

      // 4. Promote release -> main (different machine!) -> SAME named prepared statement + TimeZone rehydrated!
      await proxy.promoteBranch("release", "main");
      const p4 = await runExtended([encodeBind("stmt_orders"), encodeExecute(), encodeSync()]);
      expect(p4.some((f) => f.type === "E")).toBe(false);
      expect(decodeFirstDataRow(p4)).toBe("mch_release@worker-0:exec:SELECT count(*) FROM orders");
      expect((await pg.query("SHOW TimeZone")).value).toBe("mch_release@worker-0:tz=Asia/Jakarta");

      const metrics = proxy.getMetrics();
      expect(metrics.totalStatementsRehydrated).toBeGreaterThanOrEqual(3);
      expect(metrics.totalSetsRehydrated).toBeGreaterThanOrEqual(3);
      expect(metrics.totalMovesPreservingClients).toBe(1);
      expect(metrics.totalPromotesPreservingClients).toBe(1);

      // 5. Hard worker-loss failover from worker-0 -> worker-1 (different VM from Point) preserves client + stmt!
      store.addPoint({
        id: "pnt_fo_latest",
        name: "vxpg-main-fo",
        branchName: "main",
        parentMachineId: "mch_release",
        bootDiskId: "dsk_fo_latest",
        createdAt: new Date(Date.now() - 2500).toISOString(),
        lsn: "0/2B00000",
      });
      const fo = await proxy.failoverBranch("main", { to: "worker-1", fromPointId: "pnt_fo_latest" });
      expect(fo.fromWorker).toBe("worker-0");
      expect(fo.toWorker).toBe("worker-1");
      expect(fo.pointId).toBe("pnt_fo_latest");
      expect(fo.rpoSeconds).toBeGreaterThanOrEqual(2);
      const p5 = await runExtended([encodeBind("stmt_orders"), encodeExecute(), encodeSync()]);
      expect(p5.some((f) => f.type === "E")).toBe(false);
      expect(decodeFirstDataRow(p5)).toBe(`${fo.newMachineId}@worker-1:exec:SELECT count(*) FROM orders`);
      expect(proxy.getMetrics().totalFailoversPreservingClients).toBe(1);
    } finally {
      pg.close();
    }
  });

  it("keeps backend pinned during pipelined Extended Query Parse/Bind when prior Sync's ReadyForQuery arrives", async () => {
    const store = setupStore();
    const now = new Date().toISOString();
    store.upsertBranch({
      name: "main",
      machineId: "mch_main",
      networkId: "net_1",
      parentBranch: null,
      sourcePointId: "pnt_tpl",
      cpus: 1,
      memoryMiB: 512,
      autoHibernateSec: 0,
      createdAt: now,
      lastPhase: "running",
      lastActivityAt: now,
      password: "vxpg",
      guestServiceEnabled: false,
    });

    const mock = makeMockClient({ mch_main: "running" });
    const proxy = await startProxy({
      client: mock.client,
      store,
      pgPort: 0,
      uiPort: 0,
      reaperIntervalMs: 60_000,
    });
    proxies.push(proxy);

    const encodeParse = (stmt: string, sql: string) =>
      encodePgFrame("P", Buffer.concat([Buffer.from(stmt + "\0" + sql + "\0", "utf8"), Buffer.from([0, 0])]));
    const encodeBind = (stmt: string) =>
      encodePgFrame("B", Buffer.concat([Buffer.from("\0" + stmt + "\0", "utf8"), Buffer.from([0, 0, 0, 0, 0, 0])]));
    const encodeExecute = () => encodePgFrame("E", Buffer.concat([Buffer.from([0]), Buffer.from([0, 0, 0, 0])]));
    const encodeSync = () => encodePgFrame("S", Buffer.alloc(0));

    const { client: pg, tlsSock } = await openTlsPgClient(proxy.pgPort);
    try {
      expect((await pg.startupAndAuth({ user: "postgres", database: "main" }, "vxpg")).ok).toBe(true);

      // Pipeline [Parse1, Bind1, Execute1, Sync1] IMMEDIATELY followed by [Parse2, Bind2] (no Sync2 yet!)
      // Regression test for hasUnsyncedExtended: Z1 arriving MUST NOT unpin the backend before Execute2+Sync2!
      tlsSock.write(
        Buffer.concat([
          encodeParse("pipe1", "SELECT 111"),
          encodeBind("pipe1"),
          encodeExecute(),
          encodeSync(),
          encodeParse("pipe2", "SELECT 222"),
          encodeBind("pipe2"),
        ]),
      );

      // Drain until first ReadyForQuery ('Z') from Sync1
      const batch1: PgFrame[] = [];
      while (true) {
        const f = await pg.nextFrame();
        expect(f).not.toBeNull();
        batch1.push(f!);
        if (f!.type === "Z") break;
      }
      expect(decodeFirstDataRow(batch1)).toBe("mch_main@worker-0:exec:SELECT 111");

      // Backend MUST STILL be pinned (activeTransactions === 1, idleBackends === 0) while Parse2/Bind2 await Execute2+Sync2!
      expect(proxy.getMetrics().activeTransactions.main).toBe(1);
      expect(proxy.getMetrics().idleBackends).toBe(0);

      // Now finish the second pipelined turn with Execute2 + Sync2
      tlsSock.write(Buffer.concat([encodeExecute(), encodeSync()]));
      const batch2: PgFrame[] = [];
      while (true) {
        const f = await pg.nextFrame();
        expect(f).not.toBeNull();
        batch2.push(f!);
        if (f!.type === "Z") break;
      }
      expect(batch2.some((f) => f.type === "E")).toBe(false);
      expect(decodeFirstDataRow(batch2)).toBe("mch_main@worker-0:exec:SELECT 222");
      expect(proxy.getMetrics().activeTransactions.main).toBeUndefined();
      expect(proxy.getMetrics().idleBackends).toBe(1);
    } finally {
      pg.close();
    }
  });

  it("auto-pins sessions on CREATE TEMP / LISTEN / advisory locks while preserving CancelRequest and unpins on DISCARD ALL", async () => {
    const store = setupStore();
    const now = new Date().toISOString();
    store.upsertBranch({
      name: "main",
      machineId: "mch_main",
      networkId: "net_1",
      parentBranch: null,
      sourcePointId: "pnt_tpl",
      cpus: 1,
      memoryMiB: 512,
      autoHibernateSec: 0.15,
      createdAt: now,
      lastPhase: "running",
      lastActivityAt: now,
      password: "vxpg",
      guestServiceEnabled: false,
    });

    const mock = makeMockClient({ mch_main: "running" });
    const proxy = await startProxy({
      client: mock.client,
      store,
      pgPort: 0,
      uiPort: 0,
      reaperIntervalMs: 50,
    });
    proxies.push(proxy);

    const { client: pg } = await openTlsPgClient(proxy.pgPort);
    try {
      expect((await pg.startupAndAuth({ user: "postgres", database: "main" }, "vxpg")).ok).toBe(true);

      // Session creates a TEMP TABLE -> proxy MUST auto-pin this session without global --passthrough
      await pg.query("CREATE TEMP TABLE scratch_ids (id int)");
      expect(proxy.getMetrics().pinnedSessions).toBe(1);
      expect(proxy.getMetrics().totalAutoPinnedSessions).toBe(1);
      expect(proxy.getMetrics().activeTransactions.main).toBe(1);

      // Auto-hibernate reaper MUST NOT hibernate while this session holds a TEMP TABLE!
      await new Promise((r) => setTimeout(r, 260));
      expect(mock.getHibernateCalls()).toBe(0);

      // CancelRequest STILL works for an auto-pinned session!
      const cancelSock = await openTcp(proxy.pgPort);
      cancelSock.write(encodeCancelRequest(pg.backendPid, pg.backendSecret));
      await new Promise<void>((r) => cancelSock.once("close", () => r()));
      await new Promise((r) => setTimeout(r, 40));
      expect(mock.receivedCancels).toHaveLength(1);

      // DISCARD ALL releases the session pin so the backend returns to pool & branch can auto-hibernate!
      await pg.query("DISCARD ALL");
      expect(proxy.getMetrics().pinnedSessions).toBe(0);
      expect(proxy.getMetrics().activeTransactions.main).toBeUndefined();

      await new Promise((r) => setTimeout(r, 260));
      expect(mock.getHibernateCalls()).toBe(1);
    } finally {
      pg.close();
    }
  });

  it("defers auto-hibernate when kernel eBPF TCX reports active port-5432 traffic (idleSeconds < autoHibernateSec)", async () => {
    const store = setupStore();
    const now = new Date().toISOString();
    store.upsertBranch({
      name: "main",
      machineId: "mch_main",
      networkId: "net_1",
      parentBranch: null,
      sourcePointId: "pnt_tpl",
      cpus: 1,
      memoryMiB: 512,
      autoHibernateSec: 0.15,
      createdAt: now,
      lastPhase: "running",
      lastActivityAt: new Date(Date.now() - 5000).toISOString(),
      password: "vxpg",
      guestServiceEnabled: true,
    });

    let simulatedKernelIdleSec = 0.02; // Active direct/replication PG traffic on TAP
    const mock = makeMockClient({ mch_main: "running" });
    const proxy = await startProxy({
      client: mock.client,
      store,
      pgPort: 0,
      uiPort: 0,
      reaperIntervalMs: 50,
      ebpfIdleLookup: async () => simulatedKernelIdleSec,
    });
    proxies.push(proxy);

    // Wait > autoHibernateSec while kernel eBPF reports 0.02s idle -> MUST NOT hibernate!
    await new Promise((r) => setTimeout(r, 260));
    expect(mock.getHibernateCalls()).toBe(0);
    expect(proxy.getMetrics().totalReaperDeferralsFromEbpf).toBeGreaterThanOrEqual(1);

    // Once kernel eBPF reports idle >= autoHibernateSec, reaper hibernates cleanly!
    simulatedKernelIdleSec = 10.0;
    await new Promise((r) => setTimeout(r, 320));
    expect(mock.getHibernateCalls()).toBe(1);
  });

  it("fails closed on acquireDrain when an active SQL transaction is open unless force=true is passed", async () => {
    const store = setupStore();
    const now = new Date().toISOString();
    store.upsertBranch({
      name: "main",
      machineId: "mch_main",
      networkId: "net_1",
      parentBranch: null,
      sourcePointId: "pnt_tpl",
      cpus: 1,
      memoryMiB: 512,
      autoHibernateSec: 0,
      createdAt: now,
      lastPhase: "running",
      lastActivityAt: now,
      password: "vxpg",
      guestServiceEnabled: false,
    });

    const mock = makeMockClient({ mch_main: "running" });
    const proxy = await startProxy({
      client: mock.client,
      store,
      pgPort: 0,
      uiPort: 0,
      reaperIntervalMs: 60_000,
    });
    proxies.push(proxy);

    const { client: pg } = await openTlsPgClient(proxy.pgPort);
    try {
      expect((await pg.startupAndAuth({ user: "postgres", database: "main" }, "vxpg")).ok).toBe(true);

      // Open a multi-statement transaction -> activeTxns.main === 1
      await pg.query("BEGIN");
      expect(proxy.getMetrics().activeTransactions.main).toBe(1);

      // Planned hibernate without force MUST fail closed rather than severing the open transaction!
      await expect(proxy.hibernateBranch("main", { drainTimeoutMs: 120 })).rejects.toThrow(
        /Drain timed out.*active transaction/i,
      );
      expect(mock.getHibernateCalls()).toBe(0);

      // The open transaction must still be alive and committable after the rejected drain!
      await pg.query("COMMIT");
      expect(proxy.getMetrics().activeTransactions.main).toBeUndefined();

      // Now planned hibernate succeeds cleanly with 0 active transactions!
      await proxy.hibernateBranch("main", { drainTimeoutMs: 250 });
      expect(mock.getHibernateCalls()).toBe(1);
    } finally {
      pg.close();
    }
  });

  it("rescues an in-flight COPY ... TO STDOUT onto a warm CoW fork when ALTER TABLE arrives, unblocking DDL with zero dropped or duplicated rows", async () => {
    expect(isCopyOutSql("COPY big_table TO STDOUT")).toBe(true);
    expect(isCopyOutSql("COPY (SELECT id, name FROM big_table ORDER BY id) TO STDOUT WITH (FORMAT csv)")).toBe(true);
    expect(isCopyOutSql("COPY big_table FROM STDIN")).toBe(false);
    expect(isCopyOutSql("COPY (SELECT random()) TO STDOUT")).toBe(false);

    const store = setupStore();
    const now = new Date().toISOString();
    store.upsertBranch({
      name: "main",
      machineId: "mch_main",
      networkId: "net_1",
      parentBranch: null,
      sourcePointId: "pnt_tpl",
      cpus: 1,
      memoryMiB: 512,
      autoHibernateSec: 0,
      createdAt: now,
      lastPhase: "running",
      lastActivityAt: now,
      password: "vxpg",
      guestServiceEnabled: false,
    });

    const mock = makeMockClient({ mch_main: "running" });
    const proxy = await startProxy({
      client: mock.client,
      store,
      pgPort: 0,
      uiPort: 0,
      enableForkOffload: true,
      reaperIntervalMs: 60_000,
    });
    proxies.push(proxy);

    const { client: copyClient } = await openTlsPgClient(proxy.pgPort);
    const { client: ddlClient } = await openTlsPgClient(proxy.pgPort);
    try {
      expect((await copyClient.startupAndAuth({ user: "postgres", database: "main" }, "vxpg")).ok).toBe(true);
      expect((await ddlClient.startupAndAuth({ user: "postgres", database: "main" }, "vxpg")).ok).toBe(true);

      // Client A begins a slow COPY big_table TO STDOUT (20 rows @ 35 ms/row = 700 ms).
      const copyPromise = copyClient.query("COPY big_table TO STDOUT");

      // Wait deterministically until >= 5 rows have been emitted to Client A while AccessShareLock is held
      // (rows 1..3 have already been flushed through the proxy, leaving >= 13 rows to splice from the fork).
      const waitDeadline = Date.now() + 5_000;
      while (mock.getCopyRowsEmitted() < 5 && Date.now() < waitDeadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      await new Promise((r) => setTimeout(r, 50));

      // Client B sends ALTER TABLE -> proxy pauses Client A at exact row N, forks warm Point,
      // terminates primary COPY backend so ALTER TABLE commits immediately, and splices rows N+1..20!
      const ddlRes = await ddlClient.query("ALTER TABLE big_table ADD COLUMN migrated_tag text");
      expect(ddlRes.frames.some((f) => f.type === "C")).toBe(true);
      expect(mock.getDdlSawZeroCopyLocks()).toBe(true);

      const copyRes = await copyPromise;
      const copyDataRows = copyRes.frames
        .filter((f) => f.type === "d")
        .map((f) => f.payload.toString("utf8"));
      const expectedRows = Array.from({ length: 20 }, (_, i) => `row_${String(i + 1).padStart(2, "0")}\n`);
      expect(copyDataRows).toEqual(expectedRows);
      expect(copyRes.frames.filter((f) => f.type === "H")).toHaveLength(1);
      expect(copyRes.frames.some((f) => f.type === "c")).toBe(true);
      expect(copyRes.txStatus).toBe("I");

      // Verify offload telemetry + SHA-256 boundary check + fork cleanup.
      const m = proxy.getMetrics();
      expect(m.totalInflightCopyRescues).toBe(1);
      const offloads = proxy.getForkOffloads();
      const rescue = offloads.find((o) => o.reason === "inflight-copy-rescue");
      expect(rescue).toBeDefined();
      expect(rescue!.boundaryHashVerified).toBe(true);
      expect(rescue!.rowsDeliveredBeforeRescue!).toBeGreaterThanOrEqual(2);
      expect(rescue!.rowsSplicedFromFork!).toBeGreaterThanOrEqual(2);
      expect(rescue!.rowsDeliveredBeforeRescue! + rescue!.rowsSplicedFromFork!).toBe(20);
      expect(store.listBranches().map((b) => b.name)).toEqual(["main"]);

      // Client A's exact same TLS socket remains healthy for follow-up queries!
      const afterRes = await copyClient.query("SELECT 'alive_after_copy_rescue'");
      expect(decodeFirstDataRow(afterRes.frames)).toContain("alive_after_copy_rescue");
    } finally {
      copyClient.close();
      ddlClient.close();
    }
  });
});
