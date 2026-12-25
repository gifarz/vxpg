import { createServer as createTcpServer, type Socket } from "node:net";
import { createServer as createHttpServer, type ServerResponse } from "node:http";
import type { Client, MachineId } from "virtax";
import {
  encodeErrorResponse,
  encodeStartupMessage,
  inspectStartupPacket,
  parseBranchRoute,
  SSL_DENY_BYTE,
} from "./pg-wire.js";
import type { StateStore } from "./store.js";
import {
  forkBranch,
  getBranchStatus,
  hibernateBranch,
  promoteBranch,
  queryHostEventsFromBranch,
  rollbackBranch,
  runBranchSQL,
  syncBranchPhase,
  wakeBranch,
  withTransientRetry,
} from "./virtax.js";
import { renderDashboardHtml } from "./ui.js";
import type { ProxyEvent } from "./types.js";

export interface ProxyOptions {
  client: Client;
  store: StateStore;
  pgPort?: number;
  pgHost?: string;
  uiPort?: number;
  uiHost?: string;
  defaultBranch?: string;
  reaperIntervalMs?: number;
}

export interface RunningProxy {
  pgPort: number;
  uiPort: number;
  close(): Promise<void>;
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
  } = opts;

  const activeConns = new Map<string, number>();
  const lastActiveMs = new Map<string, number>();
  const inflightWakes = new Map<string, Promise<number>>();
  const inflightHibernates = new Set<string>();
  const eventLog: ProxyEvent[] = [];
  const sseClients = new Set<ServerResponse>();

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

  const bumpActive = (branchName: string, delta: number) => {
    const next = Math.max(0, (activeConns.get(branchName) ?? 0) + delta);
    activeConns.set(branchName, next);
    lastActiveMs.set(branchName, Date.now());
  };

  const pgServer = createTcpServer((socket: Socket) => {
    let buffer = Buffer.alloc(0);
    let routed = false;
    let boundBranch: string | null = null;
    let tunnelClosed = false;
    let tunnelRef: { write(b: Uint8Array): Promise<void>; end(): Promise<void>; close(): Promise<void> } | null = null;
    const startupTimer = setTimeout(() => {
      if (!routed && !socket.destroyed) {
        socket.destroy();
      }
    }, 15_000);
    startupTimer.unref?.();

    const sendPgError = (msg: string, sqlState = "08006") => {
      clearTimeout(startupTimer);
      if (!socket.destroyed) {
        socket.write(encodeErrorResponse(msg, sqlState));
        socket.end();
      }
    };

    const cleanup = () => {
      clearTimeout(startupTimer);
      if (boundBranch) {
        bumpActive(boundBranch, -1);
        emit({
          type: "disconnect",
          branch: boundBranch,
          detail: `Client disconnected (${activeConns.get(boundBranch) ?? 0} active)`,
        });
        boundBranch = null;
      }
      if (tunnelRef && !tunnelClosed) {
        tunnelClosed = true;
        tunnelRef.close().catch(() => undefined);
      }
    };

    socket.on("error", cleanup);
    socket.on("close", cleanup);

    const onStartupData = async (chunk: Buffer) => {
      if (routed) return;
      buffer = Buffer.concat([buffer, chunk]);

      while (!routed) {
        const inspected = inspectStartupPacket(buffer);
        if (inspected.kind === "incomplete") return;

        if (inspected.kind === "ssl-request" || inspected.kind === "gssenc-request") {
          buffer = buffer.subarray(inspected.consumed);
          socket.write(SSL_DENY_BYTE);
          continue;
        }

        if (inspected.kind === "unknown") {
          sendPgError("Unsupported PostgreSQL startup packet", "0A000");
          return;
        }

        // Valid StartupMessage — pause incoming data while we wake & tunnel.
        routed = true;
        clearTimeout(startupTimer);
        socket.pause();
        socket.removeListener("data", onStartupData);

        const trailing = buffer.subarray(inspected.consumed);
        buffer = Buffer.alloc(0);

        store.reload();
        const route = parseBranchRoute(inspected.params.database, defaultBranch);
        const branch = store.getBranch(route.branch);
        if (!branch) {
          sendPgError(`vxpg branch "${route.branch}" does not exist. Available: ${store.listBranches().map((b) => b.name).join(", ") || "(none)"}`, "3D000");
          return;
        }

        boundBranch = branch.name;
        bumpActive(branch.name, 1);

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
          const startupBuf = encodeStartupMessage(rewrittenParams, inspected.protocolVersion);
          await tunnel.write(startupBuf);
          if (trailing.length > 0) {
            await tunnel.write(trailing);
          }

          // Serialize client -> tunnel writes so framing order is preserved.
          let writeChain = Promise.resolve();
          socket.on("data", (data: Buffer) => {
            lastActiveMs.set(freshBranch.name, Date.now());
            const copy = new Uint8Array(data);
            writeChain = writeChain
              .then(() => tunnel.write(copy))
              .catch(() => {
                if (!socket.destroyed) socket.destroy();
              });
          });
          socket.on("end", () => {
            writeChain.finally(() => {
              tunnel.end().catch(() => undefined);
            });
          });
          socket.resume();

          // Stream tunnel -> client.
          (async () => {
            try {
              for await (const out of tunnel.output) {
                if (socket.destroyed) break;
                lastActiveMs.set(freshBranch.name, Date.now());
                const ok = socket.write(out);
                if (!ok) {
                  await new Promise<void>((resolve) => socket.once("drain", resolve));
                }
              }
            } catch {
              // tunnel ended or reset
            } finally {
              if (!socket.destroyed) socket.end();
              cleanup();
            }
          })();
        } catch (err) {
          sendPgError(`Tunnel to vxpg branch "${freshBranch.name}" failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    };

    socket.on("data", onStartupData);
  });

  // Auto-hibernate idle branches.
  const reaper = setInterval(async () => {
    store.reload();
    const now = Date.now();
    for (const b of store.listBranches()) {
      if (b.autoHibernateSec <= 0) continue;
      if (b.lastPhase !== "running") continue;
      if ((activeConns.get(b.name) ?? 0) > 0) continue;
      if (inflightWakes.has(b.name) || inflightHibernates.has(b.name)) continue;

      const lastMs = lastActiveMs.get(b.name) ?? Date.parse(b.lastActivityAt);
      if (now - lastMs < b.autoHibernateSec * 1000) continue;

      inflightHibernates.add(b.name);
      try {
        const { durationMs } = await hibernateBranch(client, store, b.name);
        emit({
          type: "auto-hibernate",
          branch: b.name,
          durationMs,
          detail: `Auto-hibernated ${b.name} after ${b.autoHibernateSec}s idle (${durationMs} ms)`,
        });
      } catch (err) {
        emit({
          type: "error",
          branch: b.name,
          detail: `Auto-hibernate failed for ${b.name}: ${err instanceof Error ? err.message : String(err)}`,
        });
      } finally {
        inflightHibernates.delete(b.name);
      }
    }
  }, reaperIntervalMs);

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

  const uiServer = createHttpServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", `http://${uiHost}:${uiPort}`);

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
          activeConnections: activeConns.get(b.name) ?? 0,
        }));
        json(res, 200, {
          template: sanitizeTemplate(store.getTemplate()),
          branches,
          points: store.listPoints(),
          events: eventLog.slice(-60),
          pgPort,
        });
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
        const body = JSON.parse(await readBody(req)) as { parent: string; child: string };
        const result = await forkBranch(client, store, body.parent, body.child);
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
        inflightHibernates.add(body.branch);
        try {
          const result = await hibernateBranch(client, store, body.branch);
          emit({
            type: "auto-hibernate",
            branch: body.branch,
            durationMs: result.durationMs,
            detail: `Hibernated ${body.branch} (${result.durationMs} ms)`,
          });
          json(res, 200, { ...result, branch: sanitizeBranch(result.branch) });
        } finally {
          inflightHibernates.delete(body.branch);
        }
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
        const result = await rollbackBranch(client, store, body.branch, body.pointId);
        emit({
          type: "rollback",
          branch: body.branch,
          durationMs: result.rollbackMs,
          detail: `Rolled back ${body.branch} to ${result.pointId} (${result.rollbackMs} ms)`,
        });
        json(res, 200, { ...result, branch: sanitizeBranch(result.branch) });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/promote") {
        const body = JSON.parse(await readBody(req)) as { source: string; target?: string };
        const result = await promoteBranch(client, store, body.source, body.target ?? "main");
        emit({
          type: "promote",
          branch: result.targetName,
          durationMs: result.promoteMs,
          detail: `Promoted ${result.sourceName} -> ${result.targetName}${result.archivedOldAs ? ` (archived old as ${result.archivedOldAs})` : ""}`,
        });
        json(res, 200, { ...result, branch: sanitizeBranch(result.branch) });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/sql") {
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
    async close() {
      clearInterval(reaper);
      for (const res of sseClients) res.end();
      sseClients.clear();
      await Promise.all([
        new Promise<void>((r) => pgServer.close(() => r())),
        new Promise<void>((r) => uiServer.close(() => r())),
      ]);
    },
  };
}
