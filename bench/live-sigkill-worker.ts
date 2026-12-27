// Live-cluster OS SIGKILL worker invoked by Experiment F in bench/prove.ts.
// Runs real forkBranch() against the live Virtax cluster and pauses right AFTER
// a target SQLite WAL pending_ops step commits so the parent sends OS SIGKILL.

import { StateStore } from "../src/store.js";
import { connectVirtax, forkBranch } from "../src/virtax.js";

async function main(): Promise<void> {
  const [, , dbPath, parentBranch, childBranch, crashAtStep] = process.argv;
  if (!dbPath || !parentBranch || !childBranch || !crashAtStep) {
    throw new Error("Usage: live-sigkill-worker <dbPath> <parentBranch> <childBranch> <crashAtStep>");
  }

  const store = new StateStore(dbPath);
  const client = await connectVirtax();
  let hitCrash = false;

  const origUpdateOp = store.updateOp.bind(store);
  store.updateOp = (id, patch) => {
    origUpdateOp(id, patch);
    if (!hitCrash && patch.step === crashAtStep) {
      hitCrash = true;
      process.stdout.write(`READY_FOR_SIGKILL:${patch.step}\n`);
      // Keep event loop alive until parent terminates this process with OS SIGKILL.
      setInterval(() => {}, 10_000);
    }
  };

  const gate = () => (hitCrash ? new Promise<never>(() => {}) : Promise.resolve());
  const wrapNs = <T extends object>(obj: T): T =>
    new Proxy(obj, {
      get(target, prop, receiver) {
        const val = Reflect.get(target, prop, receiver);
        if (typeof val !== "function") return val;
        return async (...args: unknown[]) => {
          await gate();
          return (val as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    });

  const gatedClient = {
    ...client,
    machine: wrapNs(client.machine),
    disk: wrapNs(client.disk),
    image: wrapNs(client.image),
    point: wrapNs(client.point),
    network: wrapNs(client.network),
    secret: wrapNs(client.secret),
  } as typeof client;

  await forkBranch(gatedClient, store, parentBranch, childBranch, {
    autoHibernateSec: 0,
    rotatePassword: crashAtStep === "rotating-secret",
  });
  if (hitCrash) {
    await new Promise(() => {});
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
