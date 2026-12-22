#!/usr/bin/env node
import { writeFileSync } from "node:fs";
import { formatBenchmarkMarkdown, runBenchmarks } from "./bench.js";
import { runDemo } from "./demo.js";
import { diffBranches, formatDiffTable } from "./diff.js";
import { runDoctor } from "./doctor.js";
import { startProxy } from "./proxy.js";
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
  vxpg hibernate <name>
  vxpg wake <name>
  vxpg host-events [name]
  vxpg host-probe <name>
  vxpg doctor [--json]
  vxpg destroy <name>
  vxpg proxy [--port 5432] [--ui-port 7543] [--default main]
  vxpg bench [--runs 3] [--out bench-results.json]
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
        const running = await startProxy({ client, store, pgPort, uiPort, defaultBranch });
        console.log(`vxpg Postgres proxy listening on 127.0.0.1:${running.pgPort}`);
        console.log(`vxpg Live Lineage UI listening on http://127.0.0.1:${running.uiPort}`);
        console.log(`Connect with: psql "postgres://postgres:vxpg@127.0.0.1:${running.pgPort}/<branch>"`);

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
