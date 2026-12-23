import { mkdtempSync, rmSync } from "node:fs";
import { connect as connectTcp, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Client, Duplex } from "virtax";
import {
  encodeStartupMessage,
  GSSENC_REQUEST_CODE,
  inspectStartupPacket,
  SSL_REQUEST_CODE,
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

function makeMockClient(initialPhases: Record<string, BranchPhase>) {
  const phases = new Map<string, BranchPhase>(Object.entries(initialPhases));
  let wakeCalls = 0;
  let hibernateCalls = 0;
  const receivedStartups: Array<Record<string, string>> = [];

  const client = {
    machine: {
      async get(id: string) {
        return { id, phase: phases.get(id) ?? "running" };
      },
      async wake(id: string) {
        wakeCalls++;
        await new Promise((r) => setTimeout(r, 40));
        phases.set(id, "running");
        return { arrived: { id, phase: "running" } };
      },
      async hibernate(id: string) {
        hibernateCalls++;
        phases.set(id, "hibernated");
        return { arrived: { id, phase: "hibernated" } };
      },
      async tunnel(_id: string, _port: number): Promise<Duplex> {
        let sawStartup = false;
        return makeInMemoryDuplex((buf, reply) => {
          if (!sawStartup) {
            const parsed = inspectStartupPacket(buf);
            if (parsed.kind === "startup") {
              sawStartup = true;
              receivedStartups.push(parsed.params);
              reply(Buffer.from("READY_OK"));
              return;
            }
          }
          // Echo back application bytes
          reply(Buffer.concat([Buffer.from("ECHO:"), buf]));
        });
      },
    },
  } as unknown as Client;

  return {
    client,
    phases,
    getWakeCalls: () => wakeCalls,
    getHibernateCalls: () => hibernateCalls,
    receivedStartups,
  };
}

function openSocket(port: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const s = connectTcp(port, "127.0.0.1", () => resolve(s));
    s.once("error", reject);
  });
}

function readExact(socket: Socket, n: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let acc = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      acc = Buffer.concat([acc, chunk]);
      if (acc.length >= n) {
        socket.off("data", onData);
        const head = acc.subarray(0, n);
        const rest = acc.subarray(n);
        if (rest.length > 0) socket.unshift(rest);
        resolve(head);
      }
    };
    socket.on("data", onData);
    socket.once("error", reject);
  });
}

describe("Wake-on-Connect TCP Proxy", () => {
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

  it("handles GSSENCRequest + SSLRequest negotiation, rewrites branch/db startup, and pipes stream", async () => {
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

    const sock = await openSocket(proxy.pgPort);
    try {
      // 1. Send GSSENCRequest -> expect 'N'
      const gss = Buffer.alloc(8);
      gss.writeInt32BE(8, 0);
      gss.writeInt32BE(GSSENC_REQUEST_CODE, 4);
      sock.write(gss);
      expect((await readExact(sock, 1)).toString("ascii")).toBe("N");

      // 2. Send SSLRequest -> expect 'N'
      const ssl = Buffer.alloc(8);
      ssl.writeInt32BE(8, 0);
      ssl.writeInt32BE(SSL_REQUEST_CODE, 4);
      sock.write(ssl);
      expect((await readExact(sock, 1)).toString("ascii")).toBe("N");

      // 3. Send StartupMessage with "feat/analytics" -> proxy routes to branch "feat" & rewrites database="analytics"
      sock.write(encodeStartupMessage({ user: "postgres", database: "feat/analytics" }));
      expect((await readExact(sock, 8)).toString("utf8")).toBe("READY_OK");
      expect(mock.receivedStartups).toEqual([{ user: "postgres", database: "analytics" }]);

      // 4. Verify bidirectional payload piping after handshake
      sock.write(Buffer.from("PING"));
      expect((await readExact(sock, 9)).toString("utf8")).toBe("ECHO:PING");
    } finally {
      sock.destroy();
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

    const sock = await openSocket(proxy.pgPort);
    try {
      sock.write(encodeStartupMessage({ user: "postgres", database: "missing-branch" }));
      const chunks: Buffer[] = [];
      await new Promise<void>((resolve) => {
        sock.on("data", (c: Buffer) => chunks.push(c));
        sock.on("end", () => resolve());
      });
      const full = Buffer.concat(chunks);
      expect(full.toString("ascii", 0, 1)).toBe("E");
      expect(full.toString("utf8")).toContain("3D000");
      expect(full.toString("utf8")).toContain('branch "missing-branch" does not exist');
    } finally {
      sock.destroy();
    }
  });

  it("coalesces concurrent connections into a single wake() call and auto-hibernates after idle", async () => {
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
      autoHibernateSec: 0.15, // 150ms idle threshold for fast test
      createdAt: now,
      lastPhase: "hibernated",
      lastActivityAt: now,
      password: "vxpg",
      guestServiceEnabled: true,
    });

    const mock = makeMockClient({ mch_main: "hibernated" });
    const proxy = await startProxy({
      client: mock.client,
      store,
      pgPort: 0,
      uiPort: 0,
      reaperIntervalMs: 60,
    });
    proxies.push(proxy);

    // Fire 5 simultaneous connections against the hibernated branch!
    const sockets = await Promise.all(
      Array.from({ length: 5 }, async () => {
        const s = await openSocket(proxy.pgPort);
        s.write(encodeStartupMessage({ user: "postgres", database: "main" }));
        const banner = await readExact(s, 8);
        expect(banner.toString("utf8")).toBe("READY_OK");
        return s;
      }),
    );

    // Single-flight guarantee: strictly 1 wake() call despite 5 concurrent clients!
    expect(mock.getWakeCalls()).toBe(1);

    // While sockets remain open, idle reaper MUST NOT hibernate the branch.
    await new Promise((r) => setTimeout(r, 220));
    expect(mock.getHibernateCalls()).toBe(0);

    // Close all client sockets -> reaper should auto-hibernate within ~250ms.
    for (const s of sockets) s.destroy();
    await new Promise((r) => setTimeout(r, 320));
    expect(mock.getHibernateCalls()).toBe(1);
    expect(store.reload().branches.main?.lastPhase).toBe("hibernated");
  });

  it("strips passwords from /api/state responses", async () => {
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
    };
    expect("password" in (body.template ?? {})).toBe(false);
    expect(body.branches).toHaveLength(1);
    expect("password" in body.branches[0]!).toBe(false);
    expect(JSON.stringify(body)).not.toContain("super-secret");
  });
});
