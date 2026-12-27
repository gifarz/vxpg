// Child worker process invoked by test/crash-wal.test.ts.
// Executes real forkBranch() or promoteBranch() against a stateful HTTP mock Virtax API
// and pauses right AFTER a chosen SQLite WAL journal step commits so the parent test
// can terminate this process with an uncatchable OS-level SIGKILL.

import { StateStore } from "../../dist/store.js";
import { forkBranch, promoteBranch, rollbackBranch } from "../../dist/virtax.js";

const [, , dbPath, apiUrl, opKind, crashAtStep] = process.argv;

async function rpc(path, body = {}) {
  const res = await fetch(`${apiUrl}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Mock API ${path} returned ${res.status}: ${await res.text()}`);
  return res.json();
}

function makeHttpClient() {
  const enc = new TextEncoder();
  return {
    machine: {
      async get(id) {
        return rpc("/machine/get", { id });
      },
      async list() {
        return rpc("/machine/list");
      },
      async capture(id, opts) {
        return rpc("/machine/capture", { id, name: opts?.name });
      },
      async create(opts) {
        return rpc("/machine/create", { name: opts.name, labels: opts.labels, tags: opts.tags });
      },
      async hibernate(id) {
        return rpc("/machine/hibernate", { id });
      },
      async wake(id) {
        return rpc("/machine/wake", { id });
      },
      async stop(id) {
        return rpc("/machine/stop", { id });
      },
      async remove(id) {
        return rpc("/machine/remove", { id });
      },
      async exec(_id, cmd) {
        const joined = Array.isArray(cmd) ? cmd.join(" ") : "";
        if (joined.includes("pg_is_in_recovery")) {
          return { code: 0, output: enc.encode("f\n"), errors: new Uint8Array() };
        }
        return { code: 0, output: enc.encode("0/2A00000\n"), errors: new Uint8Array() };
      },
      device: {
        net(cfg) {
          return cfg;
        },
      },
    },
    disk: {
      async copy(id, opts) {
        return rpc("/disk/copy", { id, name: opts?.name });
      },
    },
    image: {
      async point(pt, opts) {
        return { kind: "point", pointId: pt.id, disk: opts?.disk };
      },
    },
    point: {
      async get(id) {
        return rpc("/point/get", { id });
      },
      async list() {
        return rpc("/point/list");
      },
      async remove(id) {
        return rpc("/point/remove", { id });
      },
    },
    network: {
      async create(opts) {
        return rpc("/network/create", { name: opts?.name });
      },
      async list() {
        return rpc("/network/list");
      },
      async remove(id) {
        return rpc("/network/remove", { id });
      },
    },
    secret: {
      async listStores(opts) {
        return rpc("/secret/listStores", { name: opts?.name });
      },
      async createStore(opts) {
        return rpc("/secret/createStore", { name: opts?.name });
      },
      async set(store, name, value) {
        return rpc("/secret/set", { store, name, value });
      },
      async list(store) {
        return rpc("/secret/list", { store });
      },
      async remove(ref) {
        return rpc("/secret/remove", ref);
      },
    },
  };
}

function waitForeverAfterSignal(step) {
  process.stdout.write(`READY_FOR_SIGKILL:${step}\n`);
  return new Promise(() => {
    // Hold open until parent sends OS SIGKILL (TerminateProcess on Windows / kill -9 on Linux).
    setInterval(() => {}, 10_000);
  });
}

async function main() {
  const store = new StateStore(dbPath);
  const origUpdate = store.updateOp.bind(store);
  const origAtomicPromote = store.atomicPromoteSwap.bind(store);
  const origAtomicRollback = store.atomicRollbackSwap.bind(store);
  const origUpsertBranch = store.upsertBranch.bind(store);
  const origDeleteBranch = store.deleteBranch.bind(store);
  const origCompleteOp = store.completeOp.bind(store);

  let hitCrash = false;

  store.upsertBranch = (b) => {
    if (hitCrash) return;
    origUpsertBranch(b);
  };
  store.deleteBranch = (name) => {
    if (hitCrash) return undefined;
    return origDeleteBranch(name);
  };
  store.completeOp = (id) => {
    if (hitCrash) return;
    origCompleteOp(id);
  };

  store.updateOp = (id, patch) => {
    if (hitCrash) return;
    origUpdate(id, patch);
    if (!hitCrash && patch.step === crashAtStep) {
      hitCrash = true;
      void waitForeverAfterSignal(patch.step);
    }
  };

  store.atomicPromoteSwap = (params) => {
    if (hitCrash) return;
    origAtomicPromote(params);
    if (!hitCrash && params.nextStep === crashAtStep) {
      hitCrash = true;
      void waitForeverAfterSignal(params.nextStep);
    }
  };

  store.atomicRollbackSwap = (params) => {
    if (hitCrash) return;
    origAtomicRollback(params);
    if (!hitCrash && params.nextStep === crashAtStep) {
      hitCrash = true;
      void waitForeverAfterSignal(params.nextStep);
    }
  };

  const baseClient = makeHttpClient();
  const gate = () => (hitCrash ? new Promise(() => {}) : Promise.resolve());
  const gatedClient = {
    ...baseClient,
    machine: new Proxy(baseClient.machine, {
      get(target, prop) {
        const val = target[prop];
        if (typeof val !== "function") return val;
        return async (...args) => {
          await gate();
          return val.apply(target, args);
        };
      },
    }),
    disk: {
      async copy(...args) {
        await gate();
        return baseClient.disk.copy(...args);
      },
    },
    image: {
      async point(...args) {
        await gate();
        return baseClient.image.point(...args);
      },
    },
    network: {
      async create(...args) {
        await gate();
        return baseClient.network.create(...args);
      },
      async list(...args) {
        await gate();
        return baseClient.network.list(...args);
      },
      async remove(...args) {
        await gate();
        return baseClient.network.remove(...args);
      },
    },
    secret: {
      async listStores(...args) {
        await gate();
        return baseClient.secret.listStores(...args);
      },
      async createStore(...args) {
        await gate();
        return baseClient.secret.createStore(...args);
      },
      async set(...args) {
        await gate();
        return baseClient.secret.set(...args);
      },
      async list(...args) {
        await gate();
        return baseClient.secret.list(...args);
      },
      async remove(...args) {
        await gate();
        return baseClient.secret.remove(...args);
      },
    },
  };

  if (opKind === "fork") {
    await forkBranch(gatedClient, store, "main", "dev");
  } else if (opKind === "fork-rotate") {
    await forkBranch(gatedClient, store, "main", "dev", { rotatePassword: true });
  } else if (opKind === "promote") {
    await promoteBranch(gatedClient, store, "release", "main");
  } else if (opKind === "rollback") {
    await rollbackBranch(gatedClient, store, "main", "pnt_target");
  } else {
    throw new Error(`Unknown opKind: ${opKind}`);
  }

  if (hitCrash) {
    await new Promise(() => {});
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
