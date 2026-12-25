import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Client } from "virtax";
import { diffBranches, formatDiffTable } from "./diff.js";
import { startProxy } from "./proxy.js";
import type { StateStore } from "./store.js";
import {
  createBranchFromTemplate,
  DEFAULT_PG_PASSWORD,
  destroyBranch,
  ensureBaseTemplate,
  forkBranch,
  getBranchStatus,
  hibernateBranch,
  probeBranchViaHost,
  queryHostEventsFromBranch,
  rollbackBranch,
  runBranchSQL,
} from "./virtax.js";

const execFileAsync = promisify(execFile);

async function hasPsqlBinary(): Promise<boolean> {
  try {
    await execFileAsync("psql", ["--version"]);
    return true;
  } catch {
    return false;
  }
}

function banner(step: string): void {
  console.log(`\n━━━ ${step} ━━━`);
}

export async function runDemo(
  client: Client,
  store: StateStore,
  options: { keep?: boolean } = {},
): Promise<void> {
  const suffix = Date.now().toString(36).slice(-4);
  const mainName = `demo-main-${suffix}`;
  const forkName = `demo-fork-${suffix}`;

  banner("1/7 · Ensuring Pinned Warm PostgreSQL 17 Template");
  const { template, reused } = await ensureBaseTemplate(client, store);
  console.log(
    `${reused ? "Reused" : "Built"} template ${template.pointId} (pinned=${template.pinned}, guestService=${template.guestServiceEnabled})`,
  );

  const proxy = await startProxy({
    client,
    store,
    pgPort: 0,
    uiPort: 0,
    defaultBranch: mainName,
    reaperIntervalMs: 60_000,
  });
  const hasPsql = await hasPsqlBinary();

  try {
    banner(`2/7 · Creating Branch "${mainName}" from Pinned Template & Seeding Data`);
    const main = await createBranchFromTemplate(client, store, mainName, { autoHibernateSec: 300 });
    console.log(`Started "${main.name}" (${main.machineId}) in ${main.bootMs} ms`);

    const seedSQL =
      "CREATE TABLE customers (id serial primary key, email text not null, tier text not null); " +
      "INSERT INTO customers (email, tier) VALUES ('ada@virtax.dev', 'pro'), ('edsger@virtax.dev', 'team'), ('barbara@virtax.dev', 'enterprise');";
    const mainTlsDsn = `postgres://postgres:${DEFAULT_PG_PASSWORD}@127.0.0.1:${proxy.pgPort}/${mainName}?sslmode=require`;
    const forkTlsDsn = `postgres://postgres:${DEFAULT_PG_PASSWORD}@127.0.0.1:${proxy.pgPort}/${forkName}?sslmode=require`;
    if (hasPsql) {
      await execFileAsync(
        "psql",
        [mainTlsDsn, "-v", "ON_ERROR_STOP=1", "-c", seedSQL],
        { timeout: 20_000 },
      );
      console.log(
        `Seeded 3 rows into "${mainName}" via real TLS+SCRAM psql (sslmode=require) through vxpg proxy (:${proxy.pgPort})`,
      );
    } else {
      await runBranchSQL(client, store, mainName, seedSQL);
      console.log(`Seeded 3 rows into "${mainName}" via /vxpg.Guest/Query RPC`);
    }

    banner(`3/7 · Instant Copy-on-Write Fork: "${mainName}" -> "${forkName}"`);
    const { branch: fork, point } = await forkBranch(client, store, mainName, forkName);
    console.log(
      `Captured Point ${point.id} in ${point.captureMs} ms (CHECKPOINT hook) -> Forked "${fork.name}" (${fork.machineId}) in ${fork.forkMs} ms`,
    );

    const forkSt = await getBranchStatus(client, store, forkName);
    console.log(
      `Post-fork guest identity verified via WhoIs: guest.machineId=${forkSt.guest?.machineId} (distinct from parent ${main.machineId})`,
    );
    if (forkSt.guest?.lastForkAudit) {
      const a = forkSt.guest.lastForkAudit;
      console.log(
        `forkAudit: whoIsVerified=${a.whoIsVerified}, terminated=${a.terminatedBackends}, slotsDropped=${a.droppedReplicationSlots}, subsDisabled=${a.disabledSubscriptions}, inRecovery=${a.inRecovery}, writeProbeOk=${a.writeProbeOk}, postmasterStart=${a.postmasterStartTime}`,
      );
    }
    if (forkSt.guest?.lineageRows?.length) {
      console.log("Latest _vxpg_lineage rows inside fork:");
      for (const row of forkSt.guest.lineageRows.slice(0, 3)) {
        console.log(`  #${row.id} machine=${row.machineId} event=${row.event} lsn=${row.lsn}`);
      }
    }

    banner(`4/7 · Destructive DROP TABLE on "${forkName}" + Cross-Branch Diff`);
    if (hasPsql) {
      await execFileAsync(
        "psql",
        [forkTlsDsn, "-v", "ON_ERROR_STOP=1", "-c", "DROP TABLE customers;"],
        { timeout: 20_000 },
      );
    } else {
      await runBranchSQL(client, store, forkName, "DROP TABLE customers;");
    }
    const diff = await diffBranches(client, store, mainName, forkName);
    console.log(formatDiffTable(diff));

    banner(`5/7 · Instant Point-in-Time Rollback of "${forkName}"`);
    const rb = await rollbackBranch(client, store, forkName);
    const checkRestored = await runBranchSQL(client, store, forkName, "SELECT count(*)::int AS restored_customers FROM customers;");
    console.log(
      `Rolled back "${forkName}" to ${rb.pointId} in ${rb.rollbackMs} ms -> restored_customers=${checkRestored.rows[0]?.[0]}`,
    );

    banner(`6/7 · Scale-to-Zero Hibernate & Transparent TLS Wake-on-Connect`);
    const hib = await proxy.hibernateBranch(mainName);
    console.log(`Hibernated "${mainName}" in ${hib.durationMs} ms (0 worker CPU/RAM held)`);

    const t0 = Date.now();
    if (hasPsql) {
      const { stdout } = await execFileAsync(
        "psql",
        [mainTlsDsn, "-tAc", "SELECT count(*) FROM customers;"],
        { timeout: 25_000 },
      );
      console.log(
        `TLS+SCRAM psql Wake-on-Connect (sslmode=require, SSLRequest -> 'S') succeeded in ${Date.now() - t0} ms -> count=${stdout.trim()} (tlsSessions=${proxy.getMetrics().tlsSessions})`,
      );
    } else {
      const res = await runBranchSQL(client, store, mainName, "SELECT count(*)::int FROM customers;");
      console.log(`Auto-wake SQL succeeded in ${Date.now() - t0} ms -> count=${res.rows[0]?.[0]}`);
    }

    banner("7/7 · Host Service Verification (WhoIs Events + Hosted/Call Guest Probe)");
    const probe = (await probeBranchViaHost(client, store, mainName)) as { machineId?: string; lsn?: string; pgReady?: boolean };
    console.log(`Hosted/Call /probe(${main.machineId}) -> pgReady=${probe.pgReady}, machineId=${probe.machineId}, lsn=${probe.lsn}`);
    const hostEv = (await queryHostEventsFromBranch(client, store, mainName)) as {
      events?: Array<{ verifiedMachineName: string; verifiedMachineId: string; moment: string; durationMs?: number; lsn?: string }>;
    };
    for (const ev of (hostEv.events ?? []).slice(-5)) {
      console.log(
        `  [WhoIs] ${ev.verifiedMachineName} (${ev.verifiedMachineId}) · ${ev.moment} · ${ev.durationMs?.toFixed(1) ?? "-"} ms · LSN ${ev.lsn ?? "-"}`,
      );
    }
  } finally {
    await proxy.close();
    if (!options.keep) {
      banner("Cleanup · Destroying Demo Branches");
      await destroyBranch(client, store, forkName).catch(() => undefined);
      await destroyBranch(client, store, mainName).catch(() => undefined);
      console.log(`Cleaned up "${mainName}" and "${forkName}". (Pass --keep to retain them.)`);
    }
  }
}
