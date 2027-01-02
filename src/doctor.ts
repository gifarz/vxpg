import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Client, PointId } from "virtax";
import { GUEST_SERVICE_NAME } from "./guest-rpc.js";
import type { StateStore } from "./store.js";

const execFileAsync = promisify(execFile);

export interface DoctorCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export interface DoctorReport {
  ok: boolean;
  timestamp: string;
  tier1StockVirtax: "ready" | "degraded";
  tier2EbpfSidecar: "attached" | "optional (not installed)";
  checks: DoctorCheck[];
}

export async function runDoctor(client: Client, store: StateStore): Promise<DoctorReport> {
  const checks: DoctorCheck[] = [];

  // 1. Control API connectivity + version/rules
  try {
    const ver = await client.cluster.version();
    checks.push({
      name: "virtax-api",
      ok: true,
      detail: `Connected (build ${ver.build}, rules ${ver.rules})`,
    });
  } catch (err) {
    checks.push({
      name: "virtax-api",
      ok: false,
      detail: `Failed to reach Virtax API: ${err instanceof Error ? err.message : String(err)}`,
    });
  }

  // 2. Worker nodes
  try {
    const nodes = await client.node.list();
    const workers = nodes.filter((n) => n.kind === "worker");
    const aliveWorkers = workers.filter((w) => w.health === "alive");
    checks.push({
      name: "workers",
      ok: aliveWorkers.length > 0,
      detail: `${aliveWorkers.length}/${workers.length} worker(s) alive`,
    });
  } catch (err) {
    checks.push({
      name: "workers",
      ok: false,
      detail: `Could not list nodes: ${err instanceof Error ? err.message : String(err)}`,
    });
  }

  // 3. Native Host Service (vxpg-host)
  try {
    const hosts = await client.hostService.list();
    const found = hosts.find((h) => h.name === "vxpg-host");
    checks.push({
      name: "host-service",
      ok: Boolean(found),
      detail: found
        ? `vxpg-host registered at ${found.address} (${found.image})`
        : "vxpg-host not registered in cluster.toml (see cluster/services.snippet.toml)",
    });
  } catch (err) {
    checks.push({
      name: "host-service",
      ok: false,
      detail: `Could not list host services: ${err instanceof Error ? err.message : String(err)}`,
    });
  }

  // 4. Native Guest Service (vxpg-guest)
  try {
    const guests = await client.guestService.list();
    const found = guests.find((g) => g.name === GUEST_SERVICE_NAME);
    const requiredHooks = ["before-capture", "after-start-from-point", "after-wake"];
    const hasAllHooks = found ? requiredHooks.every((h) => found.hooks.includes(h as never)) : false;
    checks.push({
      name: "guest-service",
      ok: Boolean(found) && hasAllHooks,
      detail: found
        ? `vxpg-guest registered (${found.image}) hooks=[${found.hooks.join(", ")}]`
        : "vxpg-guest not registered in cluster.toml (see cluster/services.snippet.toml)",
    });
  } catch (err) {
    checks.push({
      name: "guest-service",
      ok: false,
      detail: `Could not list guest services: ${err instanceof Error ? err.message : String(err)}`,
    });
  }

  // 5. Warm template Point
  const tpl = store.getTemplate();
  if (!tpl) {
    checks.push({
      name: "template",
      ok: true,
      detail: 'Not initialized yet (run "vxpg init" to build & pin warm PG17 template)',
    });
  } else {
    try {
      const pt = await client.point.get(tpl.pointId as PointId);
      checks.push({
        name: "template",
        ok: pt.ready,
        detail: `Template ${pt.id} ready=${pt.ready} pinned=${Boolean(pt.pinned)} (${tpl.image})`,
      });
    } catch {
      checks.push({
        name: "template",
        ok: false,
        detail: `Stored template point ${tpl.pointId} missing on cluster — re-run "vxpg init --force"`,
      });
    }
  }

  // 6. Optional local psql client
  try {
    const { stdout } = await execFileAsync("psql", ["--version"]);
    checks.push({
      name: "psql-client",
      ok: true,
      detail: stdout.trim(),
    });
  } catch {
    checks.push({
      name: "psql-client",
      ok: true,
      detail: "psql not in PATH (optional; vxpg sql and proxy still work)",
    });
  }

  // 7. Optional Tier 2 worker sidecar (vxpg-tap-probe: CO-RE TCX eBPF + /dev/virtax-control HOLDS oracle)
  let tier2EbpfSidecar: "attached" | "optional (not installed)" = "optional (not installed)";
  const probeUrl = (process.env.VXPG_TAP_PROBE_URL ?? "http://127.0.0.1:9464").replace(/\/$/, "");
  try {
    const res = await fetch(`${probeUrl}/health`, { signal: AbortSignal.timeout(800) });
    if (res.ok) {
      tier2EbpfSidecar = "attached";
      checks.push({
        name: "ebpf-sidecar",
        ok: true,
        detail: `Tier 2 optional worker sidecar attached at ${probeUrl} (TCX eBPF + /dev/virtax-control HOLDS oracle)`,
      });
    } else {
      checks.push({
        name: "ebpf-sidecar",
        ok: true,
        detail: `Tier 2 optional worker sidecar not installed (${probeUrl} HTTP ${res.status}); Tier 1 stock virtax core works unprivileged without it`,
      });
    }
  } catch {
    checks.push({
      name: "ebpf-sidecar",
      ok: true,
      detail: "Tier 2 optional worker sidecar not installed; Tier 1 stock virtax core (vxpg_cow.so, guest/host services, proxy, merge, DR) works unprivileged without it",
    });
  }

  const critical = new Set(["virtax-api", "workers", "host-service", "guest-service"]);
  const ok = checks.filter((c) => critical.has(c.name)).every((c) => c.ok);
  return {
    ok,
    timestamp: new Date().toISOString(),
    tier1StockVirtax: ok ? "ready" : "degraded",
    tier2EbpfSidecar,
    checks,
  };
}
