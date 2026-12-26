/**
 * Does Parly hand everything back when something goes wrong?
 *
 * Each case makes one call fail on virtax's fake control plane, or stops part
 * way, then tears down and counts what is left on the cluster. "Reply lost"
 * means the call took effect but the answer never arrived, so Parly holds no
 * handle on what it made. The failures are injected; the cluster is a fake.
 *
 *   node --experimental-strip-types test/cleanup.ts
 */

import { control } from "virtax/testing";
import { MiB } from "virtax";
import { Fleet, type Branch } from "../src/virtax.ts";

process.env.VIRTAX_API ??= "127.0.0.1:7400";
process.env.VIRTAX_API_KEY ??= "fake-key-for-the-fake-cluster";

const IMAGE = "docker.io/library/node:22-slim";

/** Makes the next call to `on[name]` fail, before or after it takes effect. */
function failNext(on: any, name: string, when: "refused" | "reply lost"): void {
  const real = on[name].bind(on);
  on[name] = async (...args: any[]) => {
    on[name] = real;
    if (when === "reply lost") await real(...args);
    throw new Error(`injected: ${name} ${when}`);
  };
}

type Case = {
  name: string;
  /** what goes wrong; the root machine is already running */
  run: (fleet: Fleet, root: Branch) => Promise<unknown>;
  /** the error the run must end with, or undefined when it must succeed */
  fails?: RegExp;
  /** what the teardown must report, when it cannot finish */
  reports?: RegExp;
};

const forkFails = (pick: (api: any) => any, call: string, when: "refused" | "reply lost"): Case => ({
  name: `fork: ${call} ${when}`,
  run: (fleet, root) => {
    failNext(pick(fleet.api), call, when);
    return fleet.fork(root, "child");
  },
  fails: new RegExp(`injected: ${call}`),
});

const cases: Case[] = [
  { name: "nothing goes wrong", run: (fleet, root) => fleet.fork(root, "child") },
  forkFails((api) => api.machine, "create", "refused"),
  forkFails((api) => api.machine, "capture", "reply lost"),
  forkFails((api) => api.disk, "copy", "reply lost"),
  forkFails((api) => api.machine, "create", "reply lost"),
  {
    name: "stopped in the middle of a fork",
    run: async (fleet, root) => {
      const copy = fleet.api.disk.copy.bind(fleet.api.disk) as any;
      let copying = () => {};
      const reached = new Promise<void>((done) => (copying = done));
      (fleet.api.disk as any).copy = async (...args: any[]) => {
        copying();
        await new Promise((done) => setTimeout(done, 100));
        return copy(...args);
      };
      const fork = fleet.fork(root, "child");
      await reached;
      // Not awaited: the teardown has to wait for the fork by itself.
      void fleet.closeAll();
      await fork;
    },
  },
  {
    name: "stopped while a machine is being handed back",
    run: async (fleet, root) => {
      const child = await fleet.fork(root, "child");
      await Promise.all([fleet.discard(child), fleet.closeAll()]);
    },
  },
  {
    // The one case that cannot end clean, so it must say so instead.
    name: "teardown cannot list the disks",
    run: async (fleet) => failNext(fleet.api.disk, "list", "refused"),
    reports: /could not list disk/,
  },
];

let wrong = 0;
for (const one of cases) {
  const ctl = await control({ exec: () => ({ code: 0 }) });
  const fleet = await Fleet.open({
    cpus: 1,
    memory: MiB(512),
    networkName: "parly-cleanup",
    command: ["/bin/sh", "-c", "sleep infinity"],
  });
  const root = await fleet.root(IMAGE, "root");

  let error: string | undefined;
  await one.run(fleet, root).catch((err: Error) => (error = err.message));
  const { left } = await fleet.closeAll();

  const { machines, disks, points, networks } = ctl.state;
  const counts = `${machines.size} machines, ${disks.size} disks, ${points.size} points, ${networks.size} networks`;
  const held = machines.size + disks.size + points.size;
  const endedRight = one.fails ? error !== undefined && one.fails.test(error) : error === undefined;
  const toldRight = one.reports
    ? left.some((line) => one.reports!.test(line))
    : left.length === 0 && networks.size === 0;
  const ok = endedRight && toldRight && held === 0;
  if (!ok) wrong += 1;

  console.log(`${ok ? "ok   " : "WRONG"} ${one.name}: left ${counts}${one.reports && toldRight ? ", and said so" : ""}`);
  if (!ok) console.log(`      error: ${error ?? "none"}; reported: ${left.join("; ") || "nothing"}`);
  await ctl.close();
}

console.log(wrong === 0 ? `\nall ${cases.length} cases handed everything back or said what they could not` : `\n${wrong} of ${cases.length} cases went wrong`);
process.exit(wrong === 0 ? 0 : 1);
