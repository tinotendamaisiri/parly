/**
 * The same search, against the real virtax client.
 *
 * virtax ships a fake control plane (`virtax/testing`) that the real SDK
 * talks to over the wire. The client and its calls are real, and so are its
 * refusals; the machines, points and memory are not. It needs no server, and
 * it cannot catch a call that a real cluster would accept but a real kernel
 * would not: test/fork-disk.ts is there for that.
 *
 * The vessel lives in the exec handler. A machine made from a point inherits
 * its parent's vessel, because that is what a point means: the child carries
 * on from the parent's memory rather than starting over.
 *
 *   node --experimental-strip-types test/fake-run.ts [depth]
 */

import { control, type Control, type FakeExec } from "virtax/testing";
import { MiB } from "virtax";
import { whole } from "../src/env.ts";
import { Fleet } from "../src/virtax.ts";
import { search } from "../src/search.ts";
import type { Mixture } from "../src/state.ts";
import { reagents, add, isTarget, start } from "../sim/mix.ts";

const depth = whole("the depth argument", process.argv[2], 4, 1);

let ctl: Control | undefined;

/** machine id -> the vessel inside that machine */
const vessels = new Map<string, Mixture>();

/** machine id -> how many actions that machine has applied since the root booted */
const appliedBy = new Map<string, number>();

/** the one boot id of the run, as the server inside the root machine would make */
const bootId = "fake-" + Math.random().toString(36).slice(2);

/**
 * machine name -> the machine it was forked from.
 *
 * A real fork carries the parent's memory, so the child's vessel is the
 * parent's. Here the vessel lives outside the machines, so the test has to
 * know which machine a fork came from. It watches the two calls that say so,
 * rather than guessing from names: a point records the machine it was
 * captured from, and a create records the point it starts from. This is a
 * prop of the test, not of Parly.
 */
const forkedFrom = new Map<string, string>();

function watch(api: any): void {
  /** point id -> the machine it was captured from */
  const captured = new Map<string, string>();

  const capture = api.machine.capture.bind(api.machine);
  api.machine.capture = async (...args: any[]) => {
    const point = await capture(...args);
    captured.set(point.id, point.of);
    return point;
  };

  const create = api.machine.create.bind(api.machine);
  api.machine.create = async (...args: any[]) => {
    const machine = await create(...args);
    const from = args[0]?.from?.point;
    const parent = from ? captured.get(from) : undefined;
    if (parent) forkedFrom.set(machine.name, parent);
    return machine;
  };
}

/**
 * The vessel a machine starts life with: the vessel of the machine whose
 * point it was made from, or an empty one for the root. A machine made from
 * a point carries on from its parent's memory, so its vessel is its parent's.
 * The parentage comes from the calls `watch` sees, not from any name.
 */
function vesselOf(id: string): Mixture {
  const held = vessels.get(id);
  if (held) return held;

  let inherited: Mixture = structuredClone(start);
  const name = ctl?.state.machines.get(id)?.["name"];
  const parent = name ? forkedFrom.get(name) : undefined;
  if (parent) inherited = structuredClone(vesselOf(parent));
  vessels.set(id, inherited);
  return inherited;
}

/** How many actions a machine has applied: its parent's count, then its own. */
function appliedOf(id: string): number {
  const held = appliedBy.get(id);
  if (held !== undefined) return held;

  const name = ctl?.state.machines.get(id)?.["name"];
  const parent = name ? forkedFrom.get(name) : undefined;
  const inherited = parent ? appliedOf(parent) : 0;
  appliedBy.set(id, inherited);
  return inherited;
}

/** What /opt/parly/step does inside a machine. */
function step(exec: FakeExec, files: Map<string, { type: any; bytes?: Uint8Array }>) {
  if (exec.command[0] !== "/opt/parly/step") {
    return { output: "", code: 0 };
  }
  const written = files.get("/run/parly/action.json");
  if (!written?.bytes) return { errors: "no action was written", code: 1 };
  const { action, step } = JSON.parse(Buffer.from(written.bytes).toString());

  const next = add(vesselOf(exec.machine), action);
  vessels.set(exec.machine, next);

  // The fake stands in for the server inside the machine, so it reports the
  // same proof: one boot id for the whole run, and a count of the actions
  // applied on this branch, which a fork inherits from its parent.
  const applied = appliedOf(exec.machine) + 1;
  appliedBy.set(exec.machine, applied);

  files.set("/run/parly/state.json", {
    type: "ENTRY_TYPE_FILE",
    bytes: Buffer.from(JSON.stringify({ step, state: next, bootId, applied })),
  });
  return { output: "", code: 0 };
}

async function main() {
  process.env.VIRTAX_API ??= "127.0.0.1:7400";
  process.env.VIRTAX_API_KEY ??= "fake-key-for-the-fake-cluster";

  ctl = await control({ exec: step });
  console.log("fake control plane up on port", ctl.server.port);

  const fleet = await Fleet.open({
    cpus: 1,
    memory: MiB(512),
    networkName: "parly-net",
    command: ["/bin/sh", "-c", "sleep infinity"],
  });

  // Watch the fork calls, so the stand-in knows which vessel a child inherits.
  watch(fleet.api);

  const root = await fleet.root("docker.io/library/node:22-slim", "parly-root");
  const began = Date.now();

  const result = await search(fleet, root, structuredClone(start), {
    actions: () => reagents,
    isTarget,
    maxDepth: depth,
    maxBranches: 4096,
    maxLiveMachines: whole("PARLY_MAX_LIVE", process.env.PARLY_MAX_LIVE, 4096, 3),
    onEvent: (e) => {
      if (e.kind === "merge") console.log(`  ${e.action} merged back into a state already found`);
      if (e.kind === "target") console.log(`  target reached at depth ${e.depth}`);
    },
  });

  const wall = Date.now() - began;
  console.log();
  console.log("depth limit          ", depth);
  console.log("actions tried        ", result.arrivals);
  console.log("distinct states      ", result.states);
  console.log("branches merged back ", result.merges);
  console.log("machines started     ", fleet.stats.machinesStarted);
  console.log("machines handed back ", fleet.stats.machinesStopped);
  console.log("average fork         ", (fleet.stats.forkMs / Math.max(fleet.stats.forks, 1)).toFixed(1), "ms");
  console.log("wall clock           ", wall, "ms");
  console.log("stopped because      ", result.stopReason);
  console.log("machines in the cluster now", ctl.state.machines.size);

  console.log("states rebuilt             ", result.rebuilds);
  const { left } = await fleet.closeAll();
  console.log("machines after teardown    ", ctl.state.machines.size);
  console.log("disks after teardown       ", ctl.state.disks.size);
  console.log("points after teardown      ", ctl.state.points.size);
  if (left.length > 0) console.error("still on the cluster:", left.join(", "));
  await ctl.close();
}

main().catch(async (err) => {
  console.error(err);
  await ctl?.close();
  process.exit(1);
});
