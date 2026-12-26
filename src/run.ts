/**
 * The real run: one machine per new state, on virtax.
 *
 * Reads VIRTAX_API and VIRTAX_API_KEY from the environment. Point VIRTAX_API
 * at an SSH tunnel, not at the server's public address: the API speaks plain
 * HTTP on port 7400.
 */

import { readFileSync } from "node:fs";
import { MiB } from "virtax";
import { Fleet } from "./virtax.ts";
import { search } from "./search.ts";
import type { Mixture } from "./state.ts";
import { reagents, isTarget, start } from "../sim/mix.ts";
import { openLog } from "./eventlog.ts";
import { whole } from "./env.ts";

const IMAGE = process.env.PARLY_IMAGE ?? "docker.io/library/node:22-slim";

const DEPTH = whole("PARLY_DEPTH", process.env.PARLY_DEPTH, 5, 1);
const MAX_LIVE = whole("PARLY_MAX_LIVE", process.env.PARLY_MAX_LIVE, 24, 3);
/** PARLY_FULL=1 searches the whole space rather than stopping at the target. */
const STOP_AT_TARGET = process.env.PARLY_FULL !== "1";

/** set once a stop has been asked for, so the exit code is decided in one place */
let stopping = false;

const SERVER = `
/**
 * Runs inside every machine. It holds the vessel in memory between steps,
 * which is the whole reason a branch needs a machine of its own: the fork
 * carries that memory, so a child never replays the history.
 *
 * The id and the count below exist to prove that. Both live only in memory.
 * If a fork were really a fresh boot, or the server had been restarted, the
 * id would change and the count would go back to nothing. Every machine in
 * the run therefore reports the id of the one machine that ever booted, and
 * a count that matches the steps taken on its own branch.
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import http from "node:http";
import { add, start } from "/opt/parly/mix.ts";

mkdirSync("/run/parly", { recursive: true });
const bootId = randomUUID();
let applied = 0;
let state = structuredClone(start);

http
  .createServer((req, res) => {
    // A plain check that the server is up, which applies nothing.
    if (req.url === "/health") {
      res.writeHead(200).end(bootId);
      return;
    }
    try {
      const { action, step } = JSON.parse(readFileSync("/run/parly/action.json", "utf8"));
      state = add(state, action);
      applied += 1;
      // The step number goes back out with the state, so a caller can tell
      // this answer from one left behind by the machine this was forked from.
      writeFileSync("/run/parly/state.json", JSON.stringify({ step, state, bootId, applied }));
      res.writeHead(200).end("ok");
    } catch (err) {
      res.writeHead(500).end(String(err));
    }
  })
  .listen(7471, "127.0.0.1");
`;

/** What `machine.exec` runs for one step: ask the server inside to apply it. */
const STEP = `#!/bin/sh
exec node -e 'const q=require("http").get({host:"127.0.0.1",port:7471},r=>{let b="";r.setEncoding("utf8");r.on("data",c=>{b+=c});r.on("end",()=>{if(r.statusCode!==200)process.stderr.write(b);process.exit(r.statusCode===200?0:1)})});q.on("error",e=>{console.error(e.message);process.exit(1)})'
`;

async function main() {
  if (!process.env.VIRTAX_API_KEY) {
    console.error("set VIRTAX_API and VIRTAX_API_KEY first (see scripts/install.sh)");
    process.exit(1);
  }

  const fleet = await Fleet.open({
    cpus: 1,
    memory: MiB(512),
    networkName: "parly",
    // The root has to stay up: everything else is forked from it.
    command: ["/bin/sh", "-c", "sleep infinity"],
  });

  // From here on, every path out of this function has to give the machines
  // back: a search that throws, or a Ctrl-C, otherwise leaves them running on
  // a server that charges by the hour.
  let given: Promise<void> | undefined;
  const giveBack = () =>
    (given ??= fleet.closeAll().then(({ left }) => {
      if (left.length > 0) console.error(`WARNING, still on the cluster: ${left.join(", ")}`);
    }));
  // One place decides the exit code: a stop asked for exits 130, and main's
  // catch leaves it alone.
  const onSignal = () => {
    if (stopping) {
      console.error("already handing the machines back, please wait");
      return;
    }
    stopping = true;
    console.error("\nstopping, handing the machines back");
    giveBack().then(
      () => process.exit(130),
      () => process.exit(130),
    );
  };
  // `on`, not `once`: a second Ctrl-C must be caught too, or it kills the
  // program with machines still running.
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  try {
    const root = await fleet.root(IMAGE, "parly-root");
    const api = fleet.api;

    // Put the experiment and its server inside the first machine. Every branch
    // is forked from this one, so each inherits them already running. The
    // simulator goes in as TypeScript and node runs it as it stands, exactly as
    // it does here, so there is one copy of the chemistry and no build step.
    const mix = readFileSync(new URL("../sim/mix.ts", import.meta.url), "utf8");
    await api.machine.fs.write(root.machine, "/opt/parly/mix.ts", mix);
    await api.machine.fs.write(root.machine, "/opt/parly/serve.ts", SERVER);
    await api.machine.fs.write(root.machine, "/opt/parly/step", STEP, { mode: 0o755 });
    await api.machine.fs.mkdir(root.machine, "/run/parly");
    // Kept, and named, so it outlives the call that started it.
    await api.machine.spawn(root.machine, ["node", "--experimental-strip-types", "/opt/parly/serve.ts"], {
      keep: true,
      as: "parly",
    });

    // Wait for the server inside to answer, and take the boot id it reports.
    // It comes from the root, before anything is forked, so every machine in
    // the run is measured against the one machine that actually booted.
    const health = `require("http").get({host:"127.0.0.1",port:7471,path:"/health"},r=>{let b="";r.setEncoding("utf8");r.on("data",c=>{b+=c});r.on("end",()=>{process.stdout.write(b);process.exit(r.statusCode===200?0:1)})}).on("error",()=>process.exit(1))`;
    let bootId = "";
    const waitingSince = Date.now();
    for (let tries = 1; ; tries += 1) {
      const ran = await api.machine.exec(root.machine, ["node", "-e", health], { timeout: 5 });
      if (ran.code === 0) {
        bootId = Buffer.from(ran.output).toString().trim();
        break;
      }
      if (tries >= 30) {
        const waited = ((Date.now() - waitingSince) / 1000).toFixed(0);
        throw new Error(
          `the server inside the root machine never answered: ${tries} tries over ${waited} s`,
        );
      }
      await new Promise((done) => setTimeout(done, 500));
    }
    if (!bootId) throw new Error("the root machine's server reported no boot id");
    fleet.expectBoot(bootId);
    console.log(`root machine booted, its server reports ${bootId}`);

    // PARLY_LOG=path writes every event with its time. tools/graph.ts draws
    // the search graph from it, so the picture comes from the real run and
    // the server need not stay up while it is drawn.
    const log = process.env.PARLY_LOG
      ? openLog(process.env.PARLY_LOG, { depth: DEPTH, maxLive: MAX_LIVE, stopAtTarget: STOP_AT_TARGET, bootId })
      : undefined;

    const started = Date.now();
    const result = await search(fleet, root, start as Mixture, {
      actions: () => reagents,
      isTarget,
      maxDepth: DEPTH,
      // A cap on states, not on machines: PARLY_MAX_LIVE limits machines.
      // Reaching it means the search stopped early and the graph is partial,
      // which the stop reason says. Depth 5 finds 256 states and depth 6 474,
      // so it is a guard rather than a setting that bites.
      maxBranches: 500,
      maxLiveMachines: MAX_LIVE,
      stopAtTarget: STOP_AT_TARGET,
      onEvent: (e) => {
        log?.write(e);
        if (e.kind === "merge") console.log(`merged into ${e.into} by ${e.action}`);
        if (e.kind === "new") console.log(`new state ${e.key} at depth ${e.depth}: ${e.form}`);
        if (e.kind === "target") console.log(`TARGET at depth ${e.depth}`);
      },
    });

    const seconds = ((Date.now() - started) / 1000).toFixed(1);
    const forks = Math.max(1, fleet.stats.forks);
    const per = (ms: number) => `${(ms / forks).toFixed(0)} ms`;

    console.log(`\nactions tried          ${result.arrivals}`);
    console.log(`distinct states        ${result.states}`);
    console.log(`branches merged back   ${result.merges}`);
    console.log(`states rebuilt         ${result.rebuilds}`);
    console.log(`forks made             ${fleet.stats.forks}`);
    console.log(`steps applied          ${fleet.stats.steps}`);
    console.log(`machines started       ${fleet.stats.machinesStarted}`);
    console.log(`machines handed back   ${fleet.stats.machinesStopped}`);
    console.log(`most machines at once  ${fleet.stats.peakMachines}`);
    console.log(`forks that failed      ${fleet.stats.forksFailed}`);
    console.log(`average fork           ${per(fleet.stats.forkMs)}`);
    console.log(`  capture              ${per(fleet.stats.captureMs)}`);
    console.log(`  disk copy            ${per(fleet.stats.copyMs)}`);
    console.log(`  start to running     ${per(fleet.stats.startMs)}`);
    console.log(`wall clock             ${seconds} s`);
    console.log(`stopped because        ${result.stopReason}`);
    if (result.stopReason.startsWith("reached the limit of")) {
      console.log("states that were still waiting were never expanded");
    }

    // The fork times go in the log too, so the video's figures and the run's
    // own report cannot drift apart.
    log?.note("forks", {
      forks: fleet.stats.forks,
      steps: fleet.stats.steps,
      forkMs: fleet.stats.forkMs,
      captureMs: fleet.stats.captureMs,
      copyMs: fleet.stats.copyMs,
      startMs: fleet.stats.startMs,
      peakMachines: fleet.stats.peakMachines,
      rebuilds: result.rebuilds,
    });
    if (log) console.log(`events written to      ${log.path}`);
  } finally {
    // The handlers come off only once the machines are back, so a Ctrl-C
    // during the teardown is caught rather than ending the program.
    await giveBack();
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
}

main().catch((err) => {
  console.error(err);
  if (!stopping) process.exit(1);
});
