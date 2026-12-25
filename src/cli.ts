#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { formatBenchmarkMarkdown, runBenchmarks } from "./bench.js";
import { bisectPoints, formatBisectReport } from "./bisect.js";
import { runDemo } from "./demo.js";
import { diffBranches, formatDiffTable } from "./diff.js";
import { runDoctor } from "./doctor.js";
import { testMigrationOnBranch } from "./migrate.js";
import { formatProofMarkdown, runWorkloadProof } from "./prove.js";
import { startProxy } from "./proxy.js";
import { formatReconcileReport, reconcileCluster } from "./reconcile.js";
import { StateStore } from "./store.js";
import {
  captureBranchPoint,
  connectVirtax,
  createBranchFromTemplate,
  destroyBranch,
  forkBranch,
  getBranchStatus,
  hibernateBranch,
  probeBranchViaHost,
  promoteBranch,
  queryHostEventsFromBranch,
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

function usage(): void {
  console.log(`vxpg — Branchable, Scale-to-Zero Postgres on Virtax

Usage:
  vxpg init [--memory 512] [--cpus 1] [--force]
  vxpg create <name> [--idle 120]
  vxpg branch <parent> <child> [--idle 120]
  vxpg capture <name> [--note "before migration"]
  vxpg list
  vxpg tree
  vxpg status <name>
  vxpg sql <name> "<SQL>" [--db postgres]
  vxpg diff <branchA> <branchB>
  vxpg rollback <name> [pointId] [--no-safety-point]
  vxpg promote <source> [target] [--no-safety-point] [--destroy-old] [--shadow-gate] [--ui-port 7543] [--max-p95-ratio 2.5] [--min-queries 1]
  vxpg shadow <source> <candidate> [--port 5432] [--ui-port 7543] [--duration 60] [--max-queue 256] [--json]
  vxpg bisect <branch> --check "<SQL>" [--good <pointId>] [--bad <pointId>] [--expect t] [--max-ms <N>] [--verify-endpoints] [--json]
  vxpg test-migration <parent> <sql-file-or-sql> [--verify "<SQL>"] [--db postgres] [--keep] [--json]
  vxpg hibernate <name>
  vxpg wake <name>
  vxpg host-events [name]
  vxpg host-probe <name>
  vxpg doctor [--json]
  vxpg reconcile [--apply] [--json]
  vxpg destroy <name>
  vxpg proxy [--port 5432] [--ui-port 7543] [--default main] [--no-tls] [--passthrough]
  vxpg bench [--runs 3] [--out bench-results.json]
  vxpg prove [--rows 450000] [--writers 8] [--trials 4] [--cache-pairs 6] [--density-count 12] [--memory 1024] [--shared-buffers 320MB] [--skip-subscription] [--worker-mem-cmd "..."] [--out docs/proof-virtax-0.1.20.json]
  vxpg demo [--keep]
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
        const { template, reused } = await ensureBaseTemplate(client, store, { memoryMiB, cpus, force });
        console.log(reused ? "Reused existing warm template:" : "Built & pinned warm PG17 template:");
        console.log(JSON.stringify(template, null, 2));
        break;
      }

      case "create": {
        const name = positional[1];
        if (!name) throw new Error("Usage: vxpg create <name>");
        const autoHibernateSec = flags.idle !== undefined ? Number(flags.idle) : 120;
        const b = await createBranchFromTemplate(client, store, name, { autoHibernateSec });
        console.log(`Created branch "${b.name}" (${b.machineId}) in ${b.bootMs} ms | LSN ${b.lastLsn ?? "-"}`);
        break;
      }

      case "branch": {
        const parent = positional[1];
        const child = positional[2];
        if (!parent || !child) throw new Error("Usage: vxpg branch <parent> <child>");
        const autoHibernateSec = flags.idle !== undefined ? Number(flags.idle) : undefined;
        const { branch, point } = await forkBranch(client, store, parent, child, { autoHibernateSec });
        console.log(
          `Forked "${branch.name}" (${branch.machineId}) from "${parent}" via ${point.id} | capture ${point.captureMs} ms, fork ${branch.forkMs} ms | LSN ${branch.lastLsn ?? "-"}`,
        );
        break;
      }

      case "capture": {
        const name = positional[1];
        if (!name) throw new Error("Usage: vxpg capture <name>");
        const note = typeof flags.note === "string" ? flags.note : undefined;
        const { record } = await captureBranchPoint(client, store, name, note);
        console.log(`Captured point ${record.id} for "${name}" in ${record.captureMs} ms | LSN ${record.lsn ?? "-"}`);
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
        const res = await testMigrationOnBranch(client, store, parent, sqlText, {
          database: typeof flags.db === "string" ? flags.db : "postgres",
          verifySql: typeof flags.verify === "string" ? flags.verify : undefined,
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
        const out = typeof flags.out === "string" ? flags.out : "docs/proof-virtax-0.1.20.json";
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
          (report.livePointBisect && !report.livePointBisect.allPassed)
        ) {
          process.exitCode = 1;
        }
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
        const name = positional[1] ?? store.listBranches().find((b) => b.lastPhase === "running")?.name;
        if (!name) throw new Error("No running branch found to query vxpg-host.");
        const ev = await queryHostEventsFromBranch(client, store, name);
        console.log(JSON.stringify(ev, null, 2));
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
        const pgPort = flags.port ? Number(flags.port) : 5432;
        const uiPort = flags["ui-port"] ? Number(flags["ui-port"]) : 7543;
        const defaultBranch = typeof flags.default === "string" ? flags.default : "main";
        const tls = !Boolean(flags["no-tls"]);
        const mode = flags.passthrough ? "passthrough" : "multiplex";
        const running = await startProxy({ client, store, pgPort, uiPort, defaultBranch, tls, mode });
        console.log(
          `vxpg Postgres proxy listening on 127.0.0.1:${running.pgPort} (mode=${running.mode}, tls=${running.tlsEnabled ? "on" : "off"})`,
        );
        console.log(`vxpg Live Lineage UI listening on http://127.0.0.1:${running.uiPort}`);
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
