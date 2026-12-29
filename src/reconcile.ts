import type { Client, DiskId, MachineId, NetworkId, PointId, StoreId } from "virtax";
import type { StateStore } from "./store.js";
import type { PendingOp } from "./types.js";
import { DEFAULT_SECRET_STORE_NAME } from "./virtax.js";

export interface ReconcileFinding {
  kind:
    | "orphan-machine"
    | "orphan-point"
    | "orphan-disk"
    | "orphan-network"
    | "orphan-secret"
    | "stale-branch"
    | "pending-op";
  id: string;
  name?: string;
  detail: string;
  cleaned: boolean;
  error?: string;
}

export interface ReconcileReport {
  applied: boolean;
  timestamp: string;
  findings: ReconcileFinding[];
  pendingOps: PendingOp[];
  summary: {
    orphanMachines: number;
    orphanPoints: number;
    orphanDisks: number;
    orphanNetworks: number;
    orphanSecrets: number;
    staleBranches: number;
    pendingOps: number;
    cleanedCount: number;
  };
}

function isVxpgMachine(m: { name?: string; labels?: Readonly<Record<string, string>>; tags?: readonly string[] }): boolean {
  if (m.labels && typeof m.labels["vxpg.branch"] === "string") return true;
  if (Array.isArray(m.tags) && m.tags.includes("vxpg")) return true;
  if (typeof m.name === "string" && m.name.startsWith("vxpg-")) return true;
  return false;
}

export async function reconcileCluster(
  client: Client,
  store: StateStore,
  options: { apply?: boolean } = {},
): Promise<ReconcileReport> {
  const apply = Boolean(options.apply);
  const findings: ReconcileFinding[] = [];
  const pendingOps = store.listPendingOps();

  const knownBranchMachineIds = new Set<string>();
  const knownDiskIds = new Set<string>(store.listPoints().map((p) => p.bootDiskId).filter(Boolean));
  for (const b of store.listBranches()) {
    knownBranchMachineIds.add(b.machineId);
    if (b.syncWal?.walMachineId) knownBranchMachineIds.add(b.syncWal.walMachineId);
    if (b.syncWal?.walDiskId) knownDiskIds.add(b.syncWal.walDiskId);
  }
  const knownNetworkIds = new Set(store.listBranches().map((b) => b.networkId).filter(Boolean));
  const knownSecretNames = new Set(store.listBranches().map((b) => b.secretName).filter((s): s is string => Boolean(s)));
  const knownPointIds = new Set(store.listPoints().map((p) => p.id));
  const tpl = store.getTemplate();
  if (tpl?.networkId) knownNetworkIds.add(tpl.networkId);
  if (tpl?.pointId) knownPointIds.add(tpl.pointId);
  if (tpl?.baseDiskId) knownDiskIds.add(tpl.baseDiskId);
  if (tpl?.pointDiskId) knownDiskIds.add(tpl.pointDiskId);

  // 1. Scan cluster machines for vxpg-labeled orphans not present in state.json
  const liveMachineIds = new Set<string>();
  try {
    const machines = await client.machine.list();
    for (const m of machines) {
      liveMachineIds.add(m.id);
      if (isVxpgMachine(m) && !knownBranchMachineIds.has(m.id)) {
        const finding: ReconcileFinding = {
          kind: "orphan-machine",
          id: m.id,
          name: m.name,
          detail: `Cluster machine "${m.name}" (${m.phase}) is labeled vxpg but untracked in SQLite WAL state`,
          cleaned: false,
        };
        if (apply) {
          try {
            try {
              await client.machine.stop(m.id as MachineId, { force: true, wait: true });
            } catch {
              // may already be stopped
            }
            await client.machine.remove(m.id as MachineId, { disks: "all" });
            finding.cleaned = true;
          } catch (err) {
            finding.error = err instanceof Error ? err.message : String(err);
          }
        }
        findings.push(finding);
      }
    }
  } catch {
    // Cluster may not support listing in minimal mocks
  }

  // 2. Scan state.json branches whose Virtax machine no longer exists
  if (liveMachineIds.size > 0 || store.listBranches().length > 0) {
    let listSupported = false;
    try {
      await client.machine.list();
      listSupported = true;
    } catch {
      listSupported = false;
    }
    if (listSupported) {
      for (const b of store.listBranches()) {
        if (!liveMachineIds.has(b.machineId)) {
          const finding: ReconcileFinding = {
            kind: "stale-branch",
            id: b.machineId,
            name: b.name,
            detail: `Branch "${b.name}" points to missing machine ${b.machineId}`,
            cleaned: false,
          };
          if (apply) {
            store.deleteBranch(b.name);
            finding.cleaned = true;
          }
          findings.push(finding);
        }
      }
    }
  }

  // 3. Scan cluster points for vxpg-* orphan points not in state.json or template
  try {
    const points = await client.point.list();
    for (const p of points) {
      if (typeof p.name === "string" && p.name.startsWith("vxpg-") && !knownPointIds.has(p.id)) {
        const finding: ReconcileFinding = {
          kind: "orphan-point",
          id: p.id,
          name: p.name,
          detail: `Cluster point "${p.name}" (${p.id}) is untracked in SQLite WAL state`,
          cleaned: false,
        };
        if (apply) {
          try {
            await client.point.remove(p.id as PointId);
            finding.cleaned = true;
          } catch (err) {
            finding.error = err instanceof Error ? err.message : String(err);
          }
        }
        findings.push(finding);
      }
    }
  } catch {
    // non-fatal
  }

  // 3b. Scan cluster for unused orphan vxpg-* disks (e.g., SIGKILL between disk.copy and machine.create)
  try {
    if (client.disk && typeof client.disk.list === "function") {
      const unusedDisks = await client.disk.list({ unused: true });
      for (const d of unusedDisks) {
        if (
          !d.frozen &&
          typeof d.name === "string" &&
          d.name.startsWith("vxpg-") &&
          d.name !== "vxpg-pg17-base" &&
          !knownDiskIds.has(d.id)
        ) {
          const finding: ReconcileFinding = {
            kind: "orphan-disk",
            id: d.id,
            name: d.name,
            detail: `Unused cluster disk "${d.name}" (${d.id}) is untracked in SQLite WAL state`,
            cleaned: false,
          };
          if (apply) {
            try {
              await client.disk.remove(d.id as DiskId);
              finding.cleaned = true;
            } catch (err) {
              finding.error = err instanceof Error ? err.message : String(err);
            }
          }
          findings.push(finding);
        }
      }
    }
  } catch {
    // non-fatal
  }

  // 3c. Scan cluster for orphaned isolated per-branch eBPF networks (vxpg-net-*)
  try {
    if (client.network && typeof client.network.list === "function") {
      const nets = await client.network.list();
      for (const n of nets) {
        if (typeof n.name === "string" && n.name.startsWith("vxpg-net-") && !knownNetworkIds.has(n.id)) {
          const finding: ReconcileFinding = {
            kind: "orphan-network",
            id: n.id,
            name: n.name,
            detail: `Isolated eBPF network "${n.name}" (${n.id}) is untracked in SQLite WAL state`,
            cleaned: false,
          };
          if (apply) {
            try {
              await client.network.remove(n.id as NetworkId);
              finding.cleaned = true;
            } catch (err) {
              finding.error = err instanceof Error ? err.message : String(err);
            }
          }
          findings.push(finding);
        }
      }
    }
  } catch {
    // non-fatal
  }

  // 3d. Scan virtax Secret Store (vxpg-secrets) for orphaned per-branch password secrets
  try {
    if (
      client.secret &&
      typeof client.secret.listStores === "function" &&
      typeof client.secret.list === "function"
    ) {
      const stores = await client.secret.listStores({ name: DEFAULT_SECRET_STORE_NAME });
      for (const st of stores) {
        const secrets = await client.secret.list(st.id);
        for (const sec of secrets) {
          const isManaged = sec.name.startsWith("branch_") || sec.name.startsWith("vxpg_pw_");
          if (isManaged && !knownSecretNames.has(sec.name)) {
            const finding: ReconcileFinding = {
              kind: "orphan-secret",
              id: `${st.id}:${sec.name}`,
              name: sec.name,
              detail: `Virtax Secret Store entry "${sec.name}" in "${DEFAULT_SECRET_STORE_NAME}" is untracked in SQLite WAL state`,
              cleaned: false,
            };
            if (apply) {
              try {
                await client.secret.remove({ store: st.id as StoreId, name: sec.name });
                finding.cleaned = true;
              } catch (err) {
                finding.error = err instanceof Error ? err.message : String(err);
              }
            }
            findings.push(finding);
          }
        }
      }
    }
  } catch {
    // non-fatal
  }

  // 4. Inspect interrupted pending operations from the local crash-safe journal
  for (const op of pendingOps) {
    const finding: ReconcileFinding = {
      kind: "pending-op",
      id: op.id,
      name: op.branch,
      detail: `Interrupted ${op.kind} op for "${op.branch}" stopped at step "${op.step}" (started ${op.startedAt})`,
      cleaned: false,
    };
    if (apply) {
      for (const mid of op.createdMachineIds) {
        if (!knownBranchMachineIds.has(mid)) {
          try {
            await client.machine.stop(mid as MachineId, { force: true, wait: true }).catch(() => undefined);
            await client.machine.remove(mid as MachineId, { disks: "all" });
          } catch {
            // already cleaned above or missing
          }
        }
      }
      for (const did of op.createdDiskIds) {
        if (!knownDiskIds.has(did)) {
          try {
            await client.disk.remove(did as DiskId);
          } catch {
            // already removed with machine or missing
          }
        }
      }
      for (const nid of op.createdNetworkIds ?? []) {
        if (!knownNetworkIds.has(nid)) {
          try {
            await client.network.remove(nid as NetworkId);
          } catch {
            // already removed or still attached
          }
        }
      }
      for (const sref of op.createdSecretRefs ?? []) {
        if (!knownSecretNames.has(sref.name) && client.secret?.remove) {
          try {
            await client.secret.remove({ store: sref.storeId as StoreId, name: sref.name });
          } catch {
            // already removed above or missing
          }
        }
      }
      const shouldPurgeOpPoints =
        (op.kind === "fork" && !store.getBranch(op.branch)) ||
        ((op.kind === "promote" || op.kind === "rollback") && op.step !== "route-swapped");
      for (const pid of op.createdPointIds) {
        if (shouldPurgeOpPoints || !knownPointIds.has(pid)) {
          try {
            await client.point.remove(pid as PointId);
          } catch {
            // already cleaned above or missing
          }
          store.deletePoint(pid);
        }
      }
      store.completeOp(op.id);
      finding.cleaned = true;
    }
    findings.push(finding);
  }

  const summary = {
    orphanMachines: findings.filter((f) => f.kind === "orphan-machine").length,
    orphanPoints: findings.filter((f) => f.kind === "orphan-point").length,
    orphanDisks: findings.filter((f) => f.kind === "orphan-disk").length,
    orphanNetworks: findings.filter((f) => f.kind === "orphan-network").length,
    orphanSecrets: findings.filter((f) => f.kind === "orphan-secret").length,
    staleBranches: findings.filter((f) => f.kind === "stale-branch").length,
    pendingOps: findings.filter((f) => f.kind === "pending-op").length,
    cleanedCount: findings.filter((f) => f.cleaned).length,
  };

  return {
    applied: apply,
    timestamp: new Date().toISOString(),
    findings,
    pendingOps,
    summary,
  };
}

export function formatReconcileReport(r: ReconcileReport): string {
  if (r.findings.length === 0) {
    return `[OK] Cluster state is clean (0 orphan machines, 0 orphan points, 0 orphan disks, 0 orphan networks, 0 orphan secrets, 0 stale branches, 0 pending ops).`;
  }
  const lines: string[] = [];
  lines.push(
    `Reconcile (${r.applied ? "APPLY" : "DRY-RUN"}): ${r.summary.orphanMachines} orphan machine(s), ${r.summary.orphanPoints} orphan point(s), ${r.summary.orphanDisks} orphan disk(s), ${r.summary.orphanNetworks} orphan network(s), ${r.summary.orphanSecrets} orphan secret(s), ${r.summary.staleBranches} stale branch(es), ${r.summary.pendingOps} pending op(s)`,
  );
  for (const f of r.findings) {
    const tag = f.cleaned ? "[CLEANED]" : f.error ? "[ERROR]  " : "[FOUND]  ";
    lines.push(`  ${tag} ${f.kind.padEnd(15)} ${f.id} — ${f.detail}${f.error ? ` (${f.error})` : ""}`);
  }
  if (!r.applied) {
    lines.push(`\nRun "vxpg reconcile --apply" to clean up these items.`);
  }
  return lines.join("\n");
}
