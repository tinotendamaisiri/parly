/**
 * Two checks the fake cluster cannot make, because it accepts both the right
 * call and the wrong one, and only a real cluster could show the difference.
 *
 * A fork must start from the point just captured, and must copy the frozen
 * boot disk belonging to that point rather than the parent's live disk. The
 * parent is running again by the time the copy is made, so its disk has moved
 * on from the memory captured in the point, and a machine resumed from memory
 * of one moment with files of another can find its files broken. So the calls
 * themselves are checked here instead of their effect.
 *
 *   node --experimental-strip-types test/fork-disk.ts
 */

import { control } from "virtax/testing";
import { MiB } from "virtax";
import { Fleet } from "../src/virtax.ts";

const ctl = await control({ exec: () => ({ code: 0 }) });

process.env.VIRTAX_API ??= "127.0.0.1:7400";
process.env.VIRTAX_API_KEY ??= "fake-key-for-the-fake-cluster";

const fleet = await Fleet.open({
  cpus: 1,
  memory: MiB(512),
  networkName: "parly-check",
  command: ["/bin/sh", "-c", "sleep infinity"],
});

const api = fleet.api;
let capturedPoint: any;
let copiedFrom: unknown;
let createdFrom: unknown;

const capture = api.machine.capture.bind(api.machine);
(api.machine as any).capture = async (...args: any[]) => {
  capturedPoint = await (capture as any)(...args);
  return capturedPoint;
};

const copy = api.disk.copy.bind(api.disk);
(api.disk as any).copy = async (...args: any[]) => {
  copiedFrom = args[0];
  return (copy as any)(...args);
};

const create = api.machine.create.bind(api.machine);
(api.machine as any).create = async (...args: any[]) => {
  const made = await (create as any)(...args);
  // Only a fork starts from a point; the root starts from an image.
  if (args[0]?.from?.point) createdFrom = args[0].from.point;
  return made;
};

const root = await fleet.root("docker.io/library/node:22-slim", "root");
const parentLiveDisk = (await api.machine.get(root.machine) as any).devices.find(
  (d: any) => d.kind === "block" && d.boot,
).disk;

await fleet.fork(root, "child");

const frozen = capturedPoint.disks["boot"];
const fromThePoint = createdFrom === capturedPoint.id;
const rightDisk = copiedFrom === frozen && copiedFrom !== parentLiveDisk;
const ok = fromThePoint && rightDisk;

console.log(`the point captured               ${capturedPoint.id}`);
console.log(`the point the child started from ${createdFrom}`);
console.log(`the point's frozen boot disk     ${frozen}`);
console.log(`the parent's live boot disk      ${parentLiveDisk}`);
console.log(`the disk the fork copied         ${copiedFrom}`);
console.log(`the child was made from that point:      ${fromThePoint}`);
console.log(`the fork copied the point's frozen disk: ${rightDisk}`);

await fleet.closeAll();
await ctl.close();
if (!ok) process.exit(1);
