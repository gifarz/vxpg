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
import { startProxy, type RunningProxy } from "../src/proxy.js";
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
  let wakeCalls = 0;
  let hibernateCalls = 0;
  let pointCounter = 0;
  const receivedStartups: Array<{ machineId: string; params: Record<string, string> }> = [];
  const receivedQueries: string[] = [];
  const receivedCancels: Array<{ machineId: string; pid: number; secretKey: number }> = [];
  let nextBackendPid = 5000;
  const activeTunnels = new Set<Duplex>();

  const client = {
    machine: {
      async get(id: string) {
        return { id, phase: phases.get(id) ?? "running" };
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
              } else {
                reply(
                  Buffer.concat([
                    encodeDataRow(`${machineId}:${sql}`),
                    encodeCommandComplete("SELECT 1"),
                    encodeReadyForQuery(inTx ? "T" : "I"),
                  ]),
                );
              }
            }
          }
        });

        activeTunnels.add(duplex);
        return duplex;
      },
    },
    point: {
      async get(id: string) {
        return { id, phase: "ready", bootDiskId: `dsk_${id}` };
      },
    },
  } as unknown as Client;

  return {
    client,
    phases,
    getWakeCalls: () => wakeCalls,
    getHibernateCalls: () => hibernateCalls,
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
});
