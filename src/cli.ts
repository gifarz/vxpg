#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { formatBenchmarkMarkdown, runBenchmarks } from "./bench.js";
import { bisectPoints, formatBisectReport } from "./bisect.js";
import { runDemo } from "./demo.js";
import { deployControlPlane } from "./deploy.js";
import { diffBranches, formatDiffTable } from "./diff.js";
import { runDoctor } from "./doctor.js";
import { enableBranchArchive, restoreBranchFromArchive } from "./archive.js";
import { formatMergeReport, mergeBranch } from "./merge.js";
import { runShadowGatedMigration, testMigrationOnBranch } from "./migrate.js";
import { collectProvenance } from "./provenance.js";
import { startProxy } from "./proxy.js";
import { formatReconcileReport, reconcileCluster } from "./reconcile.js";
import { StateStore } from "./store.js";
import {
  applyBranchTapPolicy,
  captureBranchPoint,
  compactBranch,
  connectVirtax,
  createBranchFromTemplate,
  destroyBranch,
  disableSyncWal,
  enableSyncWal,
  failoverBranch,
  forkBranch,
  getBranchStatus,
  hibernateBranch,
  moveBranch,
  probeBranchViaHost,
  promoteBranch,
  queryHostCowTelemetry,
  queryHostEvents,
  rollbackBranch,
  runBranchSQL,
  syncBranchPhase,
  wakeBranch,
  ensureBaseTemplate,
} from "./virtax.js";

function parseArgs(argv: string[]): { positional: string[]; flags: Record<string, string | boolean> } {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq !== -1) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const next = argv[i + 1];
        if (next && !next.startsWith("--")) {
          flags[arg.slice(2)] = next;
          i++;
        } else {
          flags[arg.slice(2)] = true;
        }
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function resolveScrubFlags(flags: Record<string, string | boolean>): {
  freeze: boolean;
  scrubMode: "auto" | "extension" | "vacuum" | "none";
} {
  const rawMode = typeof flags["scrub-mode"] === "string" ? flags["scrub-mode"].trim().toLowerCase() : "";
  if (rawMode && rawMode !== "auto" && rawMode !== "extension" && rawMode !== "vacuum" && rawMode !== "none") {
    throw new Error(`Invalid --scrub-mode "${rawMode}" (expected auto, extension, vacuum, or none)`);
  }
  if (Boolean(flags["no-freeze"]) || rawMode === "none") {
    return { freeze: false, scrubMode: "none" };
  }
  const scrubMode = (rawMode || "auto") as "auto" | "extension" | "vacuum";
  return { freeze: true, scrubMode };
}

function usage(): void {
  console.log(`vxpg — Branchable, Scale-to-Zero Postgres on stock virtax

Usage:
  vxpg init [--memory 512] [--cpus 1] [--logical] [--force]
  vxpg create <name> [--idle 120] [--shared-network] [--allow-egress] [--rotate-password]
  vxpg branch <parent> <child> [--idle 120] [--scrub-mode auto|extension|vacuum|none] [--no-freeze] [--track-delta] [--shared-network] [--allow-egress] [--rotate-password]
  vxpg merge <source> --into <target> [--db postgres] [--verify "<SQL>"] [--dry-run] [--json]
  vxpg capture <name> [--note "before migration"] [--scrub-mode auto|extension|vacuum|none] [--no-freeze]
  vxpg list
  vxpg tree
  vxpg status <name>
  vxpg sql <name> "<SQL>" [--db postgres]
  vxpg diff <branchA> <branchB>
  vxpg rollback <name> [pointId] [--no-safety-point]
  vxpg compact <branch> [--idle 120] [--db postgres] [--json]
  vxpg sync-wal <enable|disable> <branch> [--mode hot-standby|wal-disk] [--standby-worker <worker>] [--wal-gib 1]
  vxpg archive <enable|status|restore> <branch> [--endpoint http://host:9000] [--bucket vxpg] [--prefix <pfx>] [--region auto] [--access-key <ak>] [--secret-key <sk>] [--bearer <tok>] [--allow-egress]
  vxpg policy <branch> <pg-only|observe> [--port 5432] [--allow-outbound-pg]
  vxpg promote <source> [target] [--no-safety-point] [--destroy-old] [--shadow-gate] [--ui-port 7543] [--max-p95-ratio 2.5] [--min-queries 1]
  vxpg move <branch> [--to <worker>] [--held-still-ms 50]
  vxpg failover <branch> [--to <worker>] [--from-point <pointId>] [--auto-rearm]
  vxpg shadow <source> <candidate> [--port 5432] [--ui-port 7543] [--duration 60] [--max-queue 256] [--json]
  vxpg bisect <branch> --check "<SQL>" [--good <pointId>] [--bad <pointId>] [--expect t] [--max-ms <N>] [--verify-endpoints] [--json]
  vxpg test-migration <parent> <sql-file-or-sql> [--verify "<SQL>"] [--db postgres] [--scrub-mode auto|extension|vacuum|none] [--no-freeze] [--keep] [--json]
  vxpg migrate <branch> --file <sql-file-or-sql> [--scrub-mode auto|extension|vacuum|none] [--no-freeze] [--shadow-seconds 15] [--max-p95-ratio 1.25] [--max-lock-wait-ms 500] [--promote] [--ui-port 7543] [--json]
  vxpg deploy [--image ghcr.io/gifarz/vxpg/controlplane:latest] [--hostname <dns>] [--public-port-range ports] [--wakes] [--json]
  vxpg hibernate <name>
  vxpg wake <name>
  vxpg host-events [name]
  vxpg host-probe <name>
  vxpg cow-telemetry [name]
  vxpg doctor [--json]
  vxpg reconcile [--apply] [--json]
  vxpg destroy <name>
  vxpg proxy [--host 127.0.0.1] [--port 5432] [--ui-host 127.0.0.1] [--ui-port 7543] [--default main] [--api-token <tok>] [--enable-sql-console] [--auto-failover] [--auto-rearm] [--fork-offload] [--no-tls] [--passthrough]
  vxpg bench [--runs 3] [--out bench-results.json]
  vxpg prove [--rows 450000] [--writers 8] [--trials 4] [--cache-pairs 6] [--density-count 12] [--memory 1024] [--shared-buffers 320MB] [--pg-cow-image ghcr.io/gifarz/vxpg/pg17:latest] [--skip-cow-extension] [--skip-subscription] [--worker-mem-cmd "..."] [--out docs/proof-virtax-0.1.21.json]
  vxpg prove-density50 [--count 50] [--memory 512] [--rows 200000] [--shared-buffers 128MB] [--pg-cow-image ghcr.io/gifarz/vxpg/pg17:latest] [--out docs/proof-density50.json]
  vxpg prove-hibernate-gate [--probe-url http://127.0.0.1:9464] [--sleep-sec 5] [--out docs/proof-ebpf-hibernate-gate.json]
  vxpg prove-merge [--out docs/proof-live-merge.json]
  vxpg prove-copy-rescue [--rows 40000] [--out docs/proof-copy-rescue.json]
  vxpg prove-archive-dr [--probe-url http://127.0.0.1:9464] [--pg-cow-image ghcr.io/gifarz/vxpg/pg17:latest] [--out docs/proof-archive-dr.json]
  vxpg prove-headline [--trials 10] [--rows 80000] [--cpus 1] [--memory 384] [--shared-buffers 128MB] [--data-disk-gib 0] [--skip-negative-controls] [--pg-cow-image ghcr.io/gifarz/vxpg/pg17:latest] [--worker-mem-cmd "..."] [--out docs/proof-headline.json]
  vxpg prove-partial-resident [--trials 3] [--total-rows 2100000] [--hot-rows 260000] [--cpus 2] [--memory 1024] [--shared-buffers 256MB] [--data-disk-gib 4] [--pg-cow-image ghcr.io/gifarz/vxpg/pg17:latest] [--worker-mem-cmd "..."] [--out docs/proof-partial-resident.json]
  vxpg prove-incremental [--trials 5] [--base-rows 1000000] [--delta-rows 10000] [--cpus 2] [--memory 1536] [--shared-buffers 1024MB] [--data-disk-gib 4] [--pg-cow-image ghcr.io/gifarz/vxpg/pg17:latest] [--worker-mem-cmd "..."] [--out docs/proof-incremental.json]
  vxpg demo [--keep] [--local]
`);
}

async function main(): Promise<void> {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const cmd = positional[0];
  if (!cmd || cmd === "help" || flags.help) {
    usage();
    return;
  }

  const store = new StateStore();
  const client = await connectVirtax();

  try {
    switch (cmd) {
      case "init": {
        const memoryMiB = flags.memory ? Number(flags.memory) : 512;
        const cpus = flags.cpus ? Number(flags.cpus) : 1;
        const force = Boolean(flags.force);
        const logical = Boolean(flags.logical);
        const { template, reused } = await ensureBaseTemplate(client, store, { memoryMiB, cpus, force, logical });
        console.log(reused ? "Reused existing warm template:" : "Built & pinned warm PG17 template:");
        console.log(JSON.stringify(template, null, 2));
        break;
      }

      case "create": {
        const name = positional[1];
        if (!name) throw new Error("Usage: vxpg create <name>");
        const autoHibernateSec = flags.idle !== undefined ? Number(flags.idle) : 120;
        const b = await createBranchFromTemplate(client, store, name, {
          autoHibernateSec,
          isolateNetwork: !Boolean(flags["shared-network"]),
          allowEgress: Boolean(flags["allow-egress"]),
          rotatePassword: Boolean(flags["rotate-password"]),
        });
        console.log(
          `Created branch "${b.name}" (${b.machineId}, net=${b.networkId}, egress=${b.egressAllowed ? "on" : "off"}) in ${b.bootMs} ms | LSN ${b.lastLsn ?? "-"}`,
        );
        break;
      }

      case "branch": {
        const parent = positional[1];
        const child = positional[2];
        if (!parent || !child) throw new Error("Usage: vxpg branch <parent> <child>");
        const autoHibernateSec = flags.idle !== undefined ? Number(flags.idle) : undefined;
        const { freeze, scrubMode } = resolveScrubFlags(flags);
        const { branch, point } = await forkBranch(client, store, parent, child, {
          autoHibernateSec,
          freeze,
          scrubMode,
          trackDelta: Boolean(flags["track-delta"]),
          isolateNetwork: !Boolean(flags["shared-network"]),
          allowEgress: Boolean(flags["allow-egress"]),
          rotatePassword: Boolean(flags["rotate-password"]),
        });
        console.log(
          `Forked "${branch.name}" (${branch.machineId}, net=${branch.networkId}, egress=${branch.egressAllowed ? "on" : "off"}, scrub=${scrubMode}${branch.deltaSlotName ? `, slot=${branch.deltaSlotName}` : ""}) from "${parent}" via ${point.id} | capture ${point.captureMs} ms, fork ${branch.forkMs} ms | LSN ${branch.lastLsn ?? "-"}`,
        );
        break;
      }

      case "merge": {
        const source = positional[1];
        const target = typeof flags.into === "string" ? flags.into : positional[2];
        if (!source || !target) {
          throw new Error('Usage: vxpg merge <source> --into <target> [--db postgres] [--verify "<SQL>"] [--dry-run] [--json]');
        }
        const res = await mergeBranch(client, store, source, target, {
          database: typeof flags.db === "string" ? flags.db : "postgres",
          slotName: typeof flags.slot === "string" ? flags.slot : undefined,
          verifySql: typeof flags.verify === "string" ? flags.verify : undefined,
          dryRun: Boolean(flags["dry-run"]),
        });
        if (flags.json) {
          console.log(JSON.stringify(res, null, 2));
        } else {
          console.log(formatMergeReport(res));
        }
        if (!res.ok) process.exitCode = 1;
        break;
      }

      case "capture": {
        const name = positional[1];
        if (!name) throw new Error("Usage: vxpg capture <name> [--scrub-mode auto|extension|vacuum|none] [--no-freeze]");
        const note = typeof flags.note === "string" ? flags.note : undefined;
        const { freeze, scrubMode } = resolveScrubFlags(flags);
        const { record, frozenTables, freezeMs, scrubMode: usedScrubMode } = await captureBranchPoint(client, store, name, note, {
          freeze,
          scrubMode,
        });
        const scrubInfo =
          usedScrubMode === "extension"
            ? ` (vxpg_cow.so scrub in ${freezeMs ?? 0} ms)`
            : frozenTables
              ? ` (VACUUM FREEZE ${frozenTables.length} tables in ${freezeMs ?? 0} ms)`
              : "";
        console.log(`Captured point ${record.id} for "${name}" in ${record.captureMs} ms${scrubInfo} | LSN ${record.lsn ?? "-"}`);
        break;
      }

      case "list": {
        const branches = store.listBranches();
        if (branches.length === 0) {
          console.log("No branches.");
          return;
        }
        console.log(`${"BRANCH".padEnd(18)} ${"PHASE".padEnd(12)} ${"MACHINE".padEnd(26)} ${"PARENT".padEnd(14)} ${"LSN".padEnd(12)} IDLE`);
        for (const b of branches) {
          const phase = await syncBranchPhase(client, store, b.name);
          console.log(
            `${b.name.padEnd(18)} ${phase.padEnd(12)} ${b.machineId.padEnd(26)} ${(b.parentBranch ?? "-").padEnd(14)} ${(b.lastLsn ?? "-").padEnd(12)} ${b.autoHibernateSec}s`,
          );
        }
        break;
      }

      case "tree": {
        const tpl = store.getTemplate();
        if (tpl) {
          console.log(`* PG17 Template (${tpl.pointId}${tpl.pinned ? ", pinned" : ""})`);
        }
        for (const node of store.buildTree()) {
          const indent = "  ".repeat(node.depth + 1);
          console.log(`${indent}└─ ${node.branch.name} [${node.branch.lastPhase}] (${node.branch.machineId}) LSN=${node.branch.lastLsn ?? "-"}`);
        }
        break;
      }

      case "status": {
        const name = positional[1];
        if (!name) throw new Error("Usage: vxpg status <name>");
        const st = await getBranchStatus(client, store, name);
        console.log(JSON.stringify(st, null, 2));
        break;
      }

      case "sql": {
        const name = positional[1];
        const sql = positional[2];
        if (!name || !sql) throw new Error('Usage: vxpg sql <name> "<SQL>"');
        const db = typeof flags.db === "string" ? flags.db : "postgres";
        const res = await runBranchSQL(client, store, name, sql, db);
        if (res.error) {
          console.error(`ERROR: ${res.error}`);
          process.exitCode = 1;
          return;
        }
        console.log(JSON.stringify(res, null, 2));
        break;
      }

      case "diff": {
        const a = positional[1];
        const b = positional[2];
        if (!a || !b) throw new Error("Usage: vxpg diff <branchA> <branchB>");
        const report = await diffBranches(client, store, a, b);
        console.log(formatDiffTable(report));
        break;
      }

      case "rollback": {
        const name = positional[1];
        const pointId = positional[2];
        if (!name) throw new Error("Usage: vxpg rollback <name> [pointId] [--no-safety-point]");
        const captureSafetyPoint = !flags["no-safety-point"];
        const res = await rollbackBranch(client, store, name, pointId, { captureSafetyPoint });
        const safetyMsg = res.safetyPointId ? ` | safety point ${res.safetyPointId}` : "";
        console.log(
          `Rolled back "${name}" to point ${res.pointId} in ${res.rollbackMs} ms (old ${res.oldMachineId} -> new ${res.branch.machineId})${safetyMsg}`,
        );
        break;
      }

      case "promote": {
        const source = positional[1];
        const target = positional[2] ?? "main";
        if (!source) throw new Error("Usage: vxpg promote <source> [target] [--no-safety-point] [--destroy-old] [--shadow-gate]");
        if (flags["shadow-gate"]) {
          const uiPort = flags["ui-port"] ? Number(flags["ui-port"]) : 7543;
          const shadowGate = {
            maxErrorDivergences: flags["max-error-divergences"] ? Number(flags["max-error-divergences"]) : 0,
            maxChecksumDivergences: flags["max-checksum-divergences"] ? Number(flags["max-checksum-divergences"]) : 0,
            minReplayedQueries: flags["min-queries"] ? Number(flags["min-queries"]) : 1,
            ...(flags["max-p95-ratio"] ? { maxP95Ratio: Number(flags["max-p95-ratio"]) } : {}),
          };
          const resp = await fetch(`http://127.0.0.1:${uiPort}/api/promote`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ source, target, shadowGate }),
          });
          const data = (await resp.json()) as { error?: string; promoteMs?: number; branch?: { machineId: string } };
          if (!resp.ok) {
            throw new Error(data.error ?? `Shadow-gated promote failed (HTTP ${resp.status})`);
          }
          console.log(
            `Shadow-gated promote passed: "${source}" -> "${target}" (${data.branch?.machineId ?? ""}) in ${data.promoteMs ?? 0} ms`,
          );
          break;
        }
        const res = await promoteBranch(client, store, source, target, {
          captureSafetyPoint: !flags["no-safety-point"],
          destroyOld: Boolean(flags["destroy-old"]),
        });
        const extras: string[] = [];
        if (res.safetyPointId) extras.push(`safety point ${res.safetyPointId}`);
        if (res.archivedOldAs) extras.push(`archived old ${target} as "${res.archivedOldAs}"`);
        console.log(
          `Promoted "${res.sourceName}" -> "${res.targetName}" (${res.branch.machineId}) in ${res.promoteMs} ms${extras.length ? ` | ${extras.join(", ")}` : ""}`,
        );
        break;
      }

      case "shadow": {
        const source = positional[1];
        const candidate = positional[2];
        if (!source || !candidate) {
          throw new Error("Usage: vxpg shadow <source> <candidate> [--port 5432] [--ui-port 7543] [--duration 60] [--max-queue 256] [--json]");
        }
        const pgPort = flags.port ? Number(flags.port) : 5432;
        const uiPort = flags["ui-port"] ? Number(flags["ui-port"]) : 7543;
        const maxQueue = flags["max-queue"] ? Number(flags["max-queue"]) : 256;
        const durationSec = flags.duration ? Number(flags.duration) : 0;
        const tls = !Boolean(flags["no-tls"]);

        // If a proxy is already running on uiPort, attach via HTTP API; otherwise launch proxy with shadow enabled.
        let attachedToExisting = false;
        try {
          const probe = await fetch(`http://127.0.0.1:${uiPort}/api/shadow/start`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ source, candidate, maxQueue }),
          });
          if (probe.ok) {
            attachedToExisting = true;
            const started = await probe.json();
            if (flags.json) {
              console.log(JSON.stringify(started, null, 2));
            } else {
              console.log(`Attached TLS+SCRAM shadow ${source} -> ${candidate} on running proxy (http://127.0.0.1:${uiPort})`);
            }
          }
        } catch {
          // No running proxy on uiPort — start one directly.
        }

        if (!attachedToExisting) {
          const running = await startProxy({ client, store, pgPort, uiPort, defaultBranch: source, tls, mode: "multiplex" });
          await running.startShadow(source, candidate, { maxQueue });
          if (!flags.json) {
            console.log(`vxpg TLS+SCRAM shadow active: ${source} -> ${candidate} (PG :${running.pgPort}, UI :${running.uiPort})`);
          }
          if (durationSec > 0) {
            await new Promise((r) => setTimeout(r, durationSec * 1000));
            const rep = await running.stopShadow(source, { drainMs: 5000 });
            console.log(JSON.stringify(rep, null, 2));
            await running.close();
          } else {
            await new Promise<void>((resolve) => {
              const stop = async () => {
                const rep = await running.stopShadow(source, { drainMs: 2000 });
                if (flags.json) console.log(JSON.stringify(rep, null, 2));
                await running.close();
                resolve();
              };
              process.once("SIGINT", stop);
              process.once("SIGTERM", stop);
            });
          }
        }
        break;
      }

      case "bisect": {
        const branchName = positional[1];
        const checkSql = typeof flags.check === "string" ? flags.check : "";
        if (!branchName || !checkSql) {
          throw new Error('Usage: vxpg bisect <branch> --check "<SQL>" [--good <pointId>] [--bad <pointId>] [--expect t] [--max-ms <N>] [--verify-endpoints] [--json]');
        }
        const report = await bisectPoints(client, store, {
          branchName,
          goodPointId: typeof flags.good === "string" ? flags.good : undefined,
          badPointId: typeof flags.bad === "string" ? flags.bad : undefined,
          checkSql,
          expectValue: typeof flags.expect === "string" ? flags.expect : "t",
          maxQueryMs: flags["max-ms"] ? Number(flags["max-ms"]) : undefined,
          database: typeof flags.db === "string" ? flags.db : "postgres",
          verifyEndpoints: Boolean(flags["verify-endpoints"]),
          onStep: flags.json
            ? undefined
            : (s) => {
                console.log(
                  `  step ${s.step}: point[${s.index}] ${s.pointId} -> ${s.verdict.toUpperCase()} (fork ${s.forkReadyMs}ms, check ${s.checkMs}ms, val=${s.actualValue ?? s.error ?? "-"})`,
                );
              },
        });
        if (flags.json) {
          console.log(JSON.stringify(report, null, 2));
        } else {
          console.log("\n" + formatBisectReport(report));
        }
        break;
      }

      case "test-migration": {
        const parent = positional[1];
        const sqlArg = positional[2];
        if (!parent || !sqlArg) throw new Error('Usage: vxpg test-migration <parent> <sql-file-or-sql> [--verify "<SQL>"] [--keep]');
        const sqlText = existsSync(sqlArg) ? readFileSync(sqlArg, "utf8") : sqlArg;
        const { freeze, scrubMode } = resolveScrubFlags(flags);
        const res = await testMigrationOnBranch(client, store, parent, sqlText, {
          database: typeof flags.db === "string" ? flags.db : "postgres",
          verifySql: typeof flags.verify === "string" ? flags.verify : undefined,
          freeze,
          scrubMode,
          keep: Boolean(flags.keep),
        });
        if (flags.json) {
          console.log(JSON.stringify(res, null, 2));
        } else {
          console.log(
            `${res.ok ? "[PASS]" : "[FAIL]"} migration on ephemeral branch "${res.ephemeralBranch}" (forked from "${res.parentName}" in ${res.captureMs}ms capture + ${res.forkMs}ms fork, sql ${res.migrationDurationMs}ms, kept=${res.kept})`,
          );
          if (res.error) console.error(`Migration error: ${res.error}`);
          if (res.verifyError) console.error(`Verification error: ${res.verifyError}`);
          if (res.diff) console.log(formatDiffTable(res.diff));
        }
        if (!res.ok) process.exitCode = 1;
        break;
      }

      case "prove": {
        const loadBench = async <T>(file: string): Promise<T> => {
          const compiled = new URL(`../dist-bench/bench/${file}.js`, import.meta.url).href;
          try {
            return (await import(compiled)) as T;
          } catch {
            return (await import(new URL(`../bench/${file}.ts`, import.meta.url).href)) as T;
          }
        };
        if (flags["only-exp-l"]) {
          const { runMultiWorkerStressExpL } = await loadBench<{
            runMultiWorkerStressExpL: (p: {
              client: typeof client;
              store: StateStore;
              proxy: Awaited<ReturnType<typeof startProxy>>;
              stamp: string;
              activeClients?: number;
              movesCount?: number;
              failoversCount?: number;
              rpo0?: boolean;
              killVmmCmd?: string;
            }) => Promise<{ allPassed: boolean; workerCount: number } & Record<string, unknown>>;
          }>("prove-v7");
          const out = typeof flags.out === "string" ? flags.out : "docs/proof-exp-l-2worker-ci.json";
          const killVmmCmd =
            typeof flags["kill-vmm-cmd"] === "string" ? flags["kill-vmm-cmd"] : process.env.VXPG_KILL_VMM_CMD;
          const ver = await client.cluster.version();
          const provenance = await collectProvenance(client);
          await ensureBaseTemplate(client, store, { cpus: 1, memoryMiB: 384 });
          const proxy = await startProxy({
            client,
            store,
            pgPort: 0,
            uiPort: 0,
            reaperIntervalMs: 600_000,
            ...(killVmmCmd
              ? { autoFailover: { enabled: true, probeIntervalMs: 250, failureThreshold: 1, autoRearm: true } }
              : {}),
          });
          try {
            const stamp = Date.now().toString(36).slice(-4);
            const expL = await runMultiWorkerStressExpL({
              client,
              store,
              proxy,
              stamp,
              activeClients: flags.clients ? Number(flags.clients) : 8,
              movesCount: flags.moves ? Number(flags.moves) : 5,
              failoversCount: flags.failovers ? Number(flags.failovers) : 3,
              rpo0: !Boolean(flags["no-rpo0"]),
              ...(killVmmCmd ? { killVmmCmd } : {}),
            });
            const payload = {
              timestamp: new Date().toISOString(),
              commit: provenance.commit,
              serviceImagesTag: provenance.serviceImagesTag,
              serviceImages: provenance.serviceImages,
              environment: provenance.environment,
              clusterBuild: ver.build,
              clusterRules: ver.rules,
              multiWorkerMoveAndFailover: expL,
            };
            writeFileSync(out, JSON.stringify(payload, null, 2) + "\n", "utf8");
            console.log(`Saved 2-worker Exp L stress proof JSON to ${out}`);
            if (!expL.allPassed || expL.workerCount < 2) {
              process.exitCode = 1;
            }
          } finally {
            await proxy.close();
          }
          break;
        }
        const { runWorkloadProof, formatProofMarkdown } = await loadBench<{
          runWorkloadProof: (
            c: typeof client,
            s: StateStore,
            o: Record<string, unknown>,
          ) => Promise<{
            concurrentWriterFork: { allInvariantsPassed: boolean };
            twoPhaseCaptureAB?: { allTwoPhaseWithinHookBudget: boolean };
            multiplexedTlsContinuity?: { allSessionsSurvived: boolean };
            liveSigkillRecovery?: { allPassed: boolean };
            liveTrafficShadow?: { allPassed: boolean };
            livePointBisect?: { allPassed: boolean };
            cowHintBitAB?: { allPassed: boolean };
            ebpfIsolationAndSecrets?: { allPassed: boolean };
            extendedQueryRehydration?: { allPassed: boolean };
            multiWorkerMoveAndFailover?: { allPassed: boolean };
            cowExtensionAndPrng?: { allPassed: boolean };
          }>;
          formatProofMarkdown: (r: unknown) => string;
        }>("prove");
        const out = typeof flags.out === "string" ? flags.out : "docs/proof-virtax-0.1.21.json";
        const report = await runWorkloadProof(client, store, {
          rows: flags.rows ? Number(flags.rows) : undefined,
          writers: flags.writers ? Number(flags.writers) : undefined,
          trials: flags.trials ? Number(flags.trials) : undefined,
          cachePairs: flags["cache-pairs"] ? Number(flags["cache-pairs"]) : undefined,
          densityCount: flags["density-count"] !== undefined ? Number(flags["density-count"]) : undefined,
          workerMemCmd: typeof flags["worker-mem-cmd"] === "string" ? flags["worker-mem-cmd"] : undefined,
          mainMemoryMiB: flags.memory ? Number(flags.memory) : undefined,
          sharedBuffers: typeof flags["shared-buffers"] === "string" ? flags["shared-buffers"] : undefined,
          skipSubscription: Boolean(flags["skip-subscription"]),
          pgCowImage: typeof flags["pg-cow-image"] === "string" ? flags["pg-cow-image"] : undefined,
          skipCowExtension: Boolean(flags["skip-cow-extension"]),
          extTrials: flags["ext-trials"] ? Number(flags["ext-trials"]) : undefined,
        });
        writeFileSync(out, JSON.stringify(report, null, 2) + "\n", "utf8");
        console.log("\n" + formatProofMarkdown(report));
        console.log(`\nSaved workload proof JSON to ${out}`);
        if (
          !report.concurrentWriterFork.allInvariantsPassed ||
          (report.twoPhaseCaptureAB && !report.twoPhaseCaptureAB.allTwoPhaseWithinHookBudget) ||
          (report.multiplexedTlsContinuity && !report.multiplexedTlsContinuity.allSessionsSurvived) ||
          (report.liveSigkillRecovery && !report.liveSigkillRecovery.allPassed) ||
          (report.liveTrafficShadow && !report.liveTrafficShadow.allPassed) ||
          (report.livePointBisect && !report.livePointBisect.allPassed) ||
          (report.cowHintBitAB && !report.cowHintBitAB.allPassed) ||
          (report.ebpfIsolationAndSecrets && !report.ebpfIsolationAndSecrets.allPassed) ||
          (report.extendedQueryRehydration && !report.extendedQueryRehydration.allPassed) ||
          (report.multiWorkerMoveAndFailover && !report.multiWorkerMoveAndFailover.allPassed) ||
          (report.cowExtensionAndPrng && !report.cowExtensionAndPrng.allPassed)
        ) {
          process.exitCode = 1;
        }
        break;
      }

      case "prove-density50": {
        const compiled = new URL("../dist-bench/bench/prove-v7.js", import.meta.url).href;
        const mod = (await import(compiled).catch(() => import(new URL("../bench/prove-v7.ts", import.meta.url).href))) as {
          runHighDensityBranchesProof: (p: {
            client: typeof client;
            count?: number;
            rows?: number;
            memoryMiB?: number;
            sharedBuffers?: string;
            pgCowImage?: string;
          }) => Promise<{ allPassed: boolean } & Record<string, unknown>>;
        };
        const out = typeof flags.out === "string" ? flags.out : "docs/proof-density50.json";
        const ver = await client.cluster.version();
        const provenance = await collectProvenance(client);
        const density = await mod.runHighDensityBranchesProof({
          client,
          count: flags.count ? Number(flags.count) : 50,
          rows: flags.rows ? Number(flags.rows) : 200_000,
          memoryMiB: flags.memory ? Number(flags.memory) : 512,
          sharedBuffers: typeof flags["shared-buffers"] === "string" ? flags["shared-buffers"] : "128MB",
          pgCowImage: typeof flags["pg-cow-image"] === "string" ? flags["pg-cow-image"] : undefined,
        });
        const payload = {
          timestamp: new Date().toISOString(),
          commit: provenance.commit,
          serviceImagesTag: provenance.serviceImagesTag,
          serviceImages: provenance.serviceImages,
          environment: provenance.environment,
          clusterBuild: ver.build,
          clusterRules: ver.rules,
          highDensityBranches: density,
        };
        writeFileSync(out, JSON.stringify(payload, null, 2) + "\n", "utf8");
        console.log(`Saved high-density branch proof JSON to ${out}`);
        if (!density.allPassed) process.exitCode = 1;
        break;
      }

      case "prove-hibernate-gate": {
        const compiled = new URL("../dist-bench/bench/prove-v7.js", import.meta.url).href;
        const mod = (await import(compiled).catch(() => import(new URL("../bench/prove-v7.ts", import.meta.url).href))) as {
          runLiveEbpfHibernateGateProof: (p: {
            client: typeof client;
            store: StateStore;
            ebpfProbeUrl?: string;
            keepaliveSleepSec?: number;
          }) => Promise<{ allPassed: boolean } & Record<string, unknown>>;
        };
        const out = typeof flags.out === "string" ? flags.out : "docs/proof-ebpf-hibernate-gate.json";
        const ver = await client.cluster.version();
        const provenance = await collectProvenance(client);
        const res = await mod.runLiveEbpfHibernateGateProof({
          client,
          store,
          ebpfProbeUrl: typeof flags["probe-url"] === "string" ? flags["probe-url"] : undefined,
          keepaliveSleepSec: flags["sleep-sec"] ? Number(flags["sleep-sec"]) : 5,
        });
        const payload = {
          timestamp: new Date().toISOString(),
          commit: provenance.commit,
          serviceImagesTag: provenance.serviceImagesTag,
          environment: provenance.environment,
          clusterBuild: ver.build,
          clusterRules: ver.rules,
          ...res,
        };
        writeFileSync(out, JSON.stringify(payload, null, 2) + "\n", "utf8");
        console.log(`Saved live real-VM eBPF hibernate gate proof JSON to ${out}`);
        if (!res.allPassed) process.exitCode = 1;
        break;
      }

      case "prove-merge": {
        const out = typeof flags.out === "string" ? flags.out : "docs/proof-live-merge.json";
        const compiled = new URL("../dist-bench/bench/prove-v7.js", import.meta.url).href;
        const mod = (await import(compiled).catch(() => import(new URL("../bench/prove-v7.ts", import.meta.url).href))) as {
          runLiveBranchMergeProof: (args: { client: typeof client; store: StateStore }) => Promise<{ allPassed: boolean }>;
        };
        const ver = await client.cluster.version();
        const provenance = await collectProvenance(client);
        const res = await mod.runLiveBranchMergeProof({ client, store });
        const payload = {
          timestamp: new Date().toISOString(),
          commit: provenance.commit,
          serviceImagesTag: provenance.serviceImagesTag,
          environment: provenance.environment,
          clusterBuild: ver.build,
          clusterRules: ver.rules,
          liveBranchMerge: res,
        };
        writeFileSync(out, JSON.stringify(payload, null, 2) + "\n", "utf8");
        console.log(`Saved live branch merge proof JSON (Exp P) to ${out}`);
        if (!res.allPassed) process.exitCode = 1;
        break;
      }

      case "prove-copy-rescue": {
        const out = typeof flags.out === "string" ? flags.out : "docs/proof-copy-rescue.json";
        const compiled = new URL("../dist-bench/bench/prove-v7.js", import.meta.url).href;
        const mod = (await import(compiled).catch(() => import(new URL("../bench/prove-v7.ts", import.meta.url).href))) as {
          runLiveInflightCopyDdlRescueProof: (args: {
            client: typeof client;
            store: StateStore;
            rows?: number;
          }) => Promise<{ allPassed: boolean }>;
        };
        const ver = await client.cluster.version();
        const provenance = await collectProvenance(client);
        const res = await mod.runLiveInflightCopyDdlRescueProof({
          client,
          store,
          rows: flags.rows ? Number(flags.rows) : 40_000,
        });
        const payload = {
          timestamp: new Date().toISOString(),
          commit: provenance.commit,
          serviceImagesTag: provenance.serviceImagesTag,
          environment: provenance.environment,
          clusterBuild: ver.build,
          clusterRules: ver.rules,
          inflightCopyRescue: res,
        };
        writeFileSync(out, JSON.stringify(payload, null, 2) + "\n", "utf8");
        console.log(`Saved live in-flight COPY rescue proof JSON (Exp Q) to ${out}`);
        if (!res.allPassed) process.exitCode = 1;
        break;
      }

      case "prove-archive-dr": {
        const out = typeof flags.out === "string" ? flags.out : "docs/proof-archive-dr.json";
        const compiled = new URL("../dist-bench/bench/prove-v7.js", import.meta.url).href;
        const mod = (await import(compiled).catch(() => import(new URL("../bench/prove-v7.ts", import.meta.url).href))) as {
          runLiveForkFencedArchiveDrProof: (args: {
            client: typeof client;
            store: StateStore;
            ebpfProbeUrl?: string;
            pgCowImage?: string;
          }) => Promise<{ allPassed: boolean }>;
        };
        const ver = await client.cluster.version();
        const provenance = await collectProvenance(client);
        const res = await mod.runLiveForkFencedArchiveDrProof({
          client,
          store,
          ebpfProbeUrl: typeof flags["probe-url"] === "string" ? flags["probe-url"] : undefined,
          pgCowImage: typeof flags["pg-cow-image"] === "string" ? flags["pg-cow-image"] : undefined,
        });
        const payload = {
          timestamp: new Date().toISOString(),
          commit: provenance.commit,
          serviceImagesTag: provenance.serviceImagesTag,
          environment: provenance.environment,
          clusterBuild: ver.build,
          clusterRules: ver.rules,
          forkFencedArchiveDr: res,
        };
        writeFileSync(out, JSON.stringify(payload, null, 2) + "\n", "utf8");
        console.log(`Saved live fork-fenced S3 archival & DR proof JSON (Exp R) to ${out}`);
        if (!res.allPassed) process.exitCode = 1;
        break;
      }

      case "prove-headline": {
        const out = typeof flags.out === "string" ? flags.out : "docs/proof-headline.json";
        const compiled = new URL("../dist-bench/bench/prove-v7.js", import.meta.url).href;
        const mod = (await import(compiled).catch(() => import(new URL("../bench/prove-v7.ts", import.meta.url).href))) as {
          runHeadlineCowProof: (args: {
            client: typeof client;
            trials?: number;
            rows?: number;
            cpus?: number;
            memoryMiB?: number;
            sharedBuffers?: string;
            dataDiskGiB?: number;
            skipNegativeControls?: boolean;
            pgCowImage?: string;
            workerMemCmd?: string;
            command?: string;
          }) => Promise<{ allPassed: boolean }>;
        };
        const ver = await client.cluster.version();
        const provenance = await collectProvenance(client);
        const res = await mod.runHeadlineCowProof({
          client,
          trials: flags.trials ? Number(flags.trials) : 10,
          rows: flags.rows ? Number(flags.rows) : 80_000,
          cpus: flags.cpus ? Number(flags.cpus) : 1,
          memoryMiB: flags.memory ? Number(flags.memory) : 384,
          sharedBuffers: typeof flags["shared-buffers"] === "string" ? flags["shared-buffers"] : "128MB",
          dataDiskGiB: flags["data-disk-gib"] ? Number(flags["data-disk-gib"]) : 0,
          skipNegativeControls: Boolean(flags["skip-negative-controls"]),
          pgCowImage: typeof flags["pg-cow-image"] === "string" ? flags["pg-cow-image"] : undefined,
          workerMemCmd: typeof flags["worker-mem-cmd"] === "string" ? flags["worker-mem-cmd"] : undefined,
          command: `node dist/cli.js ${process.argv.slice(2).join(" ")}`,
        });
        const payload = {
          timestamp: new Date().toISOString(),
          commit: provenance.commit,
          serviceImagesTag: provenance.serviceImagesTag,
          environment: provenance.environment,
          clusterBuild: ver.build,
          clusterRules: ver.rules,
          headlineCowProof: res,
        };
        writeFileSync(out, JSON.stringify(payload, null, 2) + "\n", "utf8");
        console.log(`Saved pre-registered n=${flags.trials ?? 10} headline proof JSON to ${out}`);
        if (!res.allPassed) process.exitCode = 1;
        break;
      }

      case "prove-partial-resident": {
        const out = typeof flags.out === "string" ? flags.out : "docs/proof-partial-resident.json";
        const compiled = new URL("../dist-bench/bench/prove-v7.js", import.meta.url).href;
        const mod = (await import(compiled).catch(() => import(new URL("../bench/prove-v7.ts", import.meta.url).href))) as {
          runPartialResidentProof: (args: {
            client: typeof client;
            trials?: number;
            totalRows?: number;
            hotRows?: number;
            cpus?: number;
            memoryMiB?: number;
            sharedBuffers?: string;
            dataDiskGiB?: number;
            pgCowImage?: string;
            workerMemCmd?: string;
            command?: string;
          }) => Promise<{ allPassed: boolean }>;
        };
        const ver = await client.cluster.version();
        const provenance = await collectProvenance(client);
        const res = await mod.runPartialResidentProof({
          client,
          trials: flags.trials ? Number(flags.trials) : 3,
          totalRows: flags["total-rows"] ? Number(flags["total-rows"]) : 2_100_000,
          hotRows: flags["hot-rows"] ? Number(flags["hot-rows"]) : 260_000,
          cpus: flags.cpus ? Number(flags.cpus) : 2,
          memoryMiB: flags.memory ? Number(flags.memory) : 1024,
          sharedBuffers: typeof flags["shared-buffers"] === "string" ? flags["shared-buffers"] : "256MB",
          dataDiskGiB: flags["data-disk-gib"] ? Number(flags["data-disk-gib"]) : 6,
          pgCowImage: typeof flags["pg-cow-image"] === "string" ? flags["pg-cow-image"] : undefined,
          workerMemCmd: typeof flags["worker-mem-cmd"] === "string" ? flags["worker-mem-cmd"] : undefined,
          command: `node dist/cli.js ${process.argv.slice(2).join(" ")}`,
        });
        const payload = {
          timestamp: new Date().toISOString(),
          commit: provenance.commit,
          serviceImagesTag: provenance.serviceImagesTag,
          environment: provenance.environment,
          clusterBuild: ver.build,
          clusterRules: ver.rules,
          partialResidentProof: res,
        };
        writeFileSync(out, JSON.stringify(payload, null, 2) + "\n", "utf8");
        console.log(`Saved partial-resident hot working-set proof JSON to ${out}`);
        if (!res.allPassed) process.exitCode = 1;
        break;
      }

      case "prove-incremental": {
        const out = typeof flags.out === "string" ? flags.out : "docs/proof-incremental.json";
        const compiled = new URL("../dist-bench/bench/prove-v7.js", import.meta.url).href;
        const mod = (await import(compiled).catch(() => import(new URL("../bench/prove-v7.ts", import.meta.url).href))) as {
          runIncrementalRebranchProof: (args: {
            client: typeof client;
            trials?: number;
            baseRows?: number;
            deltaRows?: number;
            cpus?: number;
            memoryMiB?: number;
            sharedBuffers?: string;
            dataDiskGiB?: number;
            pgCowImage?: string;
            workerMemCmd?: string;
            command?: string;
          }) => Promise<{ allPassed: boolean }>;
        };
        const ver = await client.cluster.version();
        const provenance = await collectProvenance(client);
        const res = await mod.runIncrementalRebranchProof({
          client,
          trials: flags.trials ? Number(flags.trials) : 5,
          baseRows: flags["base-rows"] ? Number(flags["base-rows"]) : 1_000_000,
          deltaRows: flags["delta-rows"] ? Number(flags["delta-rows"]) : 10_000,
          cpus: flags.cpus ? Number(flags.cpus) : 2,
          memoryMiB: flags.memory ? Number(flags.memory) : 1536,
          sharedBuffers: typeof flags["shared-buffers"] === "string" ? flags["shared-buffers"] : "1024MB",
          dataDiskGiB: flags["data-disk-gib"] ? Number(flags["data-disk-gib"]) : 6,
          pgCowImage: typeof flags["pg-cow-image"] === "string" ? flags["pg-cow-image"] : undefined,
          workerMemCmd: typeof flags["worker-mem-cmd"] === "string" ? flags["worker-mem-cmd"] : undefined,
          command: `node dist/cli.js ${process.argv.slice(2).join(" ")}`,
        });
        const payload = {
          timestamp: new Date().toISOString(),
          commit: provenance.commit,
          serviceImagesTag: provenance.serviceImagesTag,
          environment: provenance.environment,
          clusterBuild: ver.build,
          clusterRules: ver.rules,
          incrementalRebranchProof: res,
        };
        writeFileSync(out, JSON.stringify(payload, null, 2) + "\n", "utf8");
        console.log(`Saved incremental re-branching proof JSON to ${out}`);
        if (!res.allPassed) process.exitCode = 1;
        break;
      }

      case "archive": {
        const sub = positional[1];
        const name = positional[2];
        if (!sub || !name || (sub !== "enable" && sub !== "status" && sub !== "restore")) {
          throw new Error(
            "Usage: vxpg archive <enable|status|restore> <branch> [--endpoint http://host:9000] [--bucket vxpg] [--prefix <pfx>] [--region auto] [--access-key <ak>] [--secret-key <sk>] [--bearer <tok>]",
          );
        }
        if (sub === "status") {
          const br = store.requireBranch(name);
          console.log(JSON.stringify(br.archive ?? { enabled: false, branch: name }, null, 2));
          break;
        }
        const endpoint = typeof flags.endpoint === "string" ? flags.endpoint : (process.env.VXPG_ARCHIVE_ENDPOINT ?? "");
        const bucket = typeof flags.bucket === "string" ? flags.bucket : (process.env.VXPG_ARCHIVE_BUCKET ?? "");
        if (!endpoint || !bucket) {
          throw new Error("vxpg archive enable/restore requires --endpoint and --bucket (or VXPG_ARCHIVE_ENDPOINT / VXPG_ARCHIVE_BUCKET)");
        }
        const target = {
          endpoint,
          bucket,
          prefix: typeof flags.prefix === "string" ? flags.prefix : undefined,
          region: typeof flags.region === "string" ? flags.region : (process.env.VXPG_ARCHIVE_REGION ?? "auto"),
          accessKey: typeof flags["access-key"] === "string" ? flags["access-key"] : process.env.VXPG_ARCHIVE_ACCESS_KEY,
          secretKey: typeof flags["secret-key"] === "string" ? flags["secret-key"] : process.env.VXPG_ARCHIVE_SECRET_KEY,
          bearerToken: typeof flags.bearer === "string" ? flags.bearer : process.env.VXPG_ARCHIVE_BEARER,
        };
        if (sub === "enable") {
          const res = await enableBranchArchive(client, store, name, target);
          if (flags.json) {
            console.log(JSON.stringify(res, null, 2));
          } else {
            console.log(
              `Enabled two-layer fork-fenced S3 archival on "${name}" -> ${res.archive.endpoint}/${res.archive.bucket}/${res.archive.prefix} (base=${res.baseBackupBytes} B, sha256=${res.baseBackupSha256.slice(0, 12)}, wal=${res.walSegmentsArchived}, ebpfAllow=${res.ebpfArchiveAllowApplied}, ${res.durationMs} ms)`,
            );
          }
        } else {
          const res = await restoreBranchFromArchive(client, store, name, target, {
            allowEgress: Boolean(flags["allow-egress"]),
            password: typeof flags.password === "string" ? flags.password : undefined,
            cpus: flags.cpus ? Number(flags.cpus) : undefined,
            memoryMiB: flags.memory ? Number(flags.memory) : undefined,
          });
          if (flags.json) {
            console.log(JSON.stringify(res, null, 2));
          } else {
            console.log(
              `Restored fresh DR branch "${name}" (${res.branch.machineId}) from S3 archive in ${res.restoreMs} ms (lsn=${res.recoveredLsn}, inRecovery=${res.inRecoveryAfterPromote})`,
            );
          }
        }
        break;
      }

      case "sync-wal": {
        const sub = positional[1];
        const name = positional[2];
        if (!sub || !name || (sub !== "enable" && sub !== "disable")) {
          throw new Error("Usage: vxpg sync-wal <enable|disable> <branch> [--mode hot-standby|wal-disk] [--standby-worker <worker>] [--wal-gib 1]");
        }
        if (sub === "enable") {
          const modeRaw = typeof flags.mode === "string" ? flags.mode : "hot-standby";
          if (modeRaw !== "hot-standby" && modeRaw !== "wal-disk") {
            throw new Error(`Invalid --mode "${modeRaw}" (expected hot-standby or wal-disk)`);
          }
          const res = await enableSyncWal(client, store, name, {
            mode: modeRaw,
            standbyWorker: typeof flags["standby-worker"] === "string" ? (flags["standby-worker"] as any) : undefined,
            walDiskGiB: flags["wal-gib"] ? Number(flags["wal-gib"]) : undefined,
          });
          console.log(
            `Enabled RPO=0 synchronous replication (${res.syncWal.mode ?? "hot-standby"}) on "${name}": standby=${res.syncWal.walWorkerNode} vm=${res.syncWal.walMachineId}${res.syncWal.walDiskId ? ` walDisk=${res.syncWal.walDiskId}` : ""} slot=${res.syncWal.slotName} baselinePoint=${res.baselinePointId} (${res.setupMs} ms)`,
          );
        } else {
          await disableSyncWal(client, store, name);
          console.log(`Disabled synchronous replication on "${name}"`);
        }
        break;
      }

      case "policy": {
        const name = positional[1];
        const mode = positional[2];
        if (!name || (mode !== "pg-only" && mode !== "observe")) {
          throw new Error("Usage: vxpg policy <branch> <pg-only|observe> [--port 5432] [--allow-outbound-pg]");
        }
        const res = await applyBranchTapPolicy(client, store, name, {
          mode,
          allowedPort: flags.port ? Number(flags.port) : 5432,
          allowOutboundPg: Boolean(flags["allow-outbound-pg"]),
        });
        console.log(JSON.stringify(res, null, 2));
        break;
      }

      case "reconcile": {
        const report = await reconcileCluster(client, store, { apply: Boolean(flags.apply) });
        if (flags.json) {
          console.log(JSON.stringify(report, null, 2));
        } else {
          console.log(formatReconcileReport(report));
        }
        break;
      }

      case "doctor": {
        const report = await runDoctor(client, store);
        if (flags.json) {
          console.log(JSON.stringify(report, null, 2));
        } else {
          console.log(`Tier 1 (unprivileged stock virtax core) : ${report.tier1StockVirtax}`);
          console.log(`Tier 2 (optional worker eBPF sidecar)   : ${report.tier2EbpfSidecar}`);
          for (const c of report.checks) {
            console.log(`${c.ok ? "[OK]  " : "[FAIL]"} ${c.name.padEnd(15)} ${c.detail}`);
          }
        }
        if (!report.ok) {
          process.exitCode = 1;
        }
        break;
      }

      case "hibernate": {
        const name = positional[1];
        if (!name) throw new Error("Usage: vxpg hibernate <name>");
        const { durationMs } = await hibernateBranch(client, store, name);
        console.log(`Hibernated "${name}" in ${durationMs} ms`);
        break;
      }

      case "wake": {
        const name = positional[1];
        if (!name) throw new Error("Usage: vxpg wake <name>");
        const { durationMs } = await wakeBranch(client, store, name);
        console.log(`Woke "${name}" in ${durationMs} ms`);
        break;
      }

      case "host-events": {
        const name = positional[1];
        const workerNode = name ? store.requireBranch(name).workerNode : store.listBranches().find((b) => b.lastPhase === "running")?.workerNode;
        const ev = await queryHostEvents(workerNode);
        console.log(JSON.stringify(ev, null, 2));
        break;
      }

      case "move": {
        const name = positional[1];
        if (!name) throw new Error("Usage: vxpg move <branch> [--to <worker>] [--held-still-ms 50]");
        const res = await moveBranch(client, store, name, {
          to: typeof flags.to === "string" ? (flags.to as any) : undefined,
          heldStillAtMostMs: flags["held-still-ms"] ? Number(flags["held-still-ms"]) : undefined,
        });
        console.log(
          `Live-migrated "${name}" (${res.branch.machineId}) ${res.fromWorker} -> ${res.toWorker} in ${res.durationMs} ms (rounds=${res.rounds}${res.heldStillMs !== undefined ? `, heldStill=${res.heldStillMs} ms` : ""})`,
        );
        break;
      }

      case "failover": {
        const name = positional[1];
        if (!name) throw new Error("Usage: vxpg failover <branch> [--to <worker>] [--from-point <pointId>] [--auto-rearm]");
        const res = await failoverBranch(client, store, name, {
          to: typeof flags.to === "string" ? (flags.to as any) : undefined,
          fromPointId: typeof flags["from-point"] === "string" ? flags["from-point"] : undefined,
          autoRearm: flags["auto-rearm"] === true,
        });
        console.log(
          `Failed over "${name}" ${res.fromWorker} -> ${res.toWorker} (${res.walReplayMode}, ${res.oldMachineId} -> ${res.newMachineId}) from ${res.pointId} in ${res.failoverMs} ms (RPO ${res.rpoSeconds}s${res.rearmed ? `, re-armed standby on ${res.rearmStandbyWorker} in ${res.rearmMs} ms` : ""})`,
        );
        break;
      }

      case "compact": {
        const name = positional[1];
        if (!name) throw new Error("Usage: vxpg compact <branch> [--no-safety-point] [--to <worker>]");
        const res = await compactBranch(client, store, name, {
          captureSafetyPoint: !Boolean(flags["no-safety-point"]),
          on: typeof flags.to === "string" ? (flags.to as any) : undefined,
        });
        console.log(
          `Compacted "${name}" CoW depth ${res.previousCowDepth} -> ${res.newCowDepth} (${res.previousMachineId} -> ${res.branch.machineId}) in ${res.compactedMs} ms (dbs=${res.databasesCopied.join(",")}${res.freshPointId ? `, point=${res.freshPointId}` : ""})`,
        );
        break;
      }

      case "migrate": {
        const branchName = positional[1];
        const sqlArg = typeof flags.file === "string" ? flags.file : positional[2];
        if (!branchName || !sqlArg) {
          throw new Error("Usage: vxpg migrate <branch> --file <sql-file-or-sql> [--shadow-seconds 15] [--max-p95-ratio 1.25] [--max-lock-wait-ms 500] [--promote]");
        }
        const sqlText = existsSync(sqlArg) ? readFileSync(sqlArg, "utf8") : sqlArg;
        const { freeze, scrubMode } = resolveScrubFlags(flags);
        const res = await runShadowGatedMigration(client, store, branchName, sqlText, {
          database: typeof flags.db === "string" ? flags.db : "postgres",
          verifySql: typeof flags.verify === "string" ? flags.verify : undefined,
          freeze,
          scrubMode,
          shadowSeconds: flags["shadow-seconds"] !== undefined ? Number(flags["shadow-seconds"]) : 15,
          proxyUiPort: flags["ui-port"] ? Number(flags["ui-port"]) : 7543,
          apiToken: typeof flags["api-token"] === "string" ? flags["api-token"] : process.env.VXPG_API_TOKEN,
          maxP95Ratio: flags["max-p95-ratio"] ? Number(flags["max-p95-ratio"]) : 1.25,
          maxLockWaitMs: flags["max-lock-wait-ms"] ? Number(flags["max-lock-wait-ms"]) : 500,
          minQueries: flags["min-queries"] ? Number(flags["min-queries"]) : 1,
          promote: Boolean(flags.promote),
          keepCandidate: Boolean(flags.keep),
        });
        if (flags.json) {
          console.log(JSON.stringify(res, null, 2));
        } else {
          console.log(
            `${res.ok ? "[PASS]" : "[BLOCKED]"} shadow-gated migration on "${res.candidateBranch}" (fork ${res.forkMs}ms, sql ${res.migrationDurationMs}ms, promoted=${res.promoted})`,
          );
          for (const r of res.blockedReasons) console.error(`  - ${r}`);
        }
        if (!res.ok) process.exitCode = 1;
        break;
      }

      case "deploy": {
        const virtaxApi = typeof flags.api === "string" ? flags.api : (process.env.VIRTAX_API ?? "");
        const virtaxApiKey = typeof flags["api-key"] === "string" ? flags["api-key"] : (process.env.VIRTAX_API_KEY ?? "");
        if (!virtaxApi || !virtaxApiKey) {
          throw new Error("vxpg deploy requires VIRTAX_API and VIRTAX_API_KEY (or --api / --api-key)");
        }
        const res = await deployControlPlane(client, {
          name: typeof flags.name === "string" ? flags.name : undefined,
          image: typeof flags.image === "string" ? flags.image : undefined,
          cpus: flags.cpus ? Number(flags.cpus) : undefined,
          memoryMiB: flags.memory ? Number(flags.memory) : undefined,
          ledgerDiskGiB: flags["ledger-gib"] ? Number(flags["ledger-gib"]) : undefined,
          virtaxApi,
          virtaxApiKey,
          apiToken: typeof flags["api-token"] === "string" ? flags["api-token"] : undefined,
          enableSqlConsole: Boolean(flags["enable-sql-console"]),
          hostname: typeof flags.hostname === "string" ? flags.hostname : undefined,
          wakes: !Boolean(flags["no-wakes"]),
          publicPortRange: typeof flags["public-port-range"] === "string" ? flags["public-port-range"] : undefined,
        });
        if (flags.json) {
          console.log(JSON.stringify(res, null, 2));
        } else {
          console.log(`Deployed cluster-native vxpg control plane "${res.machineName}" (${res.machineId}) on worker ${res.workerNode}`);
          console.log(`  Detached WAL ledger disk : ${res.ledgerDiskId} (/var/lib/vxpg)`);
          console.log(`  virtax Secret Store      : ${res.secretStoreId}`);
          if (res.ingressHost) console.log(`  Ingress UI host          : https://${res.ingressHost.hostname} (wakes=${res.ingressHost.wakes})`);
          if (res.publicPgPort) console.log(`  Public PG TCP port       : ${res.publicPgPort.address}:${res.publicPgPort.port}`);
        }
        break;
      }

      case "cow-telemetry": {
        const name = positional[1];
        const workerNode = name ? store.requireBranch(name).workerNode : store.listBranches().find((b) => b.lastPhase === "running")?.workerNode;
        const tel = await queryHostCowTelemetry(workerNode);
        console.log(JSON.stringify(tel, null, 2));
        break;
      }

      case "host-probe": {
        const name = positional[1];
        if (!name) throw new Error("Usage: vxpg host-probe <name>");
        const res = await probeBranchViaHost(client, store, name);
        console.log(JSON.stringify(res, null, 2));
        break;
      }

      case "demo": {
        await runDemo(client, store, { keep: Boolean(flags.keep) });
        break;
      }

      case "destroy": {
        const name = positional[1];
        if (!name) throw new Error("Usage: vxpg destroy <name>");
        await destroyBranch(client, store, name);
        console.log(`Destroyed branch "${name}"`);
        break;
      }

      case "proxy": {
        const pgHost = typeof flags.host === "string" ? flags.host : "127.0.0.1";
        const pgPort = flags.port ? Number(flags.port) : 5432;
        const uiHost = typeof flags["ui-host"] === "string" ? flags["ui-host"] : "127.0.0.1";
        const uiPort = flags["ui-port"] ? Number(flags["ui-port"]) : 7543;
        const defaultBranch = typeof flags.default === "string" ? flags.default : "main";
        const tls = !Boolean(flags["no-tls"]);
        const mode = flags.passthrough ? "passthrough" : "multiplex";
        const apiToken = typeof flags["api-token"] === "string" ? flags["api-token"] : process.env.VXPG_API_TOKEN;
        const enableSqlConsole = Boolean(flags["enable-sql-console"]);
        const autoFailoverEnabled = Boolean(flags["auto-failover"]);
        const autoRearmEnabled = Boolean(flags["auto-rearm"]);
        const enableForkOffload = Boolean(flags["fork-offload"]);
        const running = await startProxy({
          client,
          store,
          pgHost,
          pgPort,
          uiHost,
          uiPort,
          defaultBranch,
          tls,
          mode,
          apiToken,
          enableSqlConsole,
          ...(autoFailoverEnabled
            ? { autoFailover: { enabled: true, autoRearm: autoRearmEnabled, probeIntervalMs: 500, failureThreshold: 2 } }
            : {}),
          enableForkOffload,
        });
        console.log(
          `vxpg Postgres proxy listening on ${pgHost}:${running.pgPort} (mode=${running.mode}, tls=${running.tlsEnabled ? "on" : "off"})`,
        );
        console.log(
          `vxpg Live Lineage UI listening on http://${uiHost}:${running.uiPort} (auth=${apiToken ? "bearer" : "open"}, sqlConsole=${enableSqlConsole ? "enabled" : "disabled"})`,
        );
        console.log(
          `Connect with: psql "postgres://postgres:vxpg@127.0.0.1:${running.pgPort}/<branch>${running.tlsEnabled ? "?sslmode=require" : ""}"`,
        );

        // Keep running until SIGINT / SIGTERM.
        await new Promise<void>((resolve) => {
          const stop = async () => {
            await running.close();
            resolve();
          };
          process.once("SIGINT", stop);
          process.once("SIGTERM", stop);
        });
        break;
      }

      case "bench": {
        const runs = flags.runs ? Number(flags.runs) : 3;
        const out = typeof flags.out === "string" ? flags.out : "bench-results.json";
        const report = await runBenchmarks(client, store, runs);
        writeFileSync(out, JSON.stringify(report, null, 2) + "\n", "utf8");
        console.log(formatBenchmarkMarkdown(report));
        console.log(`\nSaved JSON report to ${out}`);
        break;
      }

      default:
        throw new Error(`Unknown command: ${cmd}`);
    }
  } finally {
    store.close();
    await Promise.race([client.close().catch(() => undefined), new Promise((r) => setTimeout(r, 1500))]);
  }
  if (cmd !== "proxy") {
    process.exit(process.exitCode ?? 0);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
