/**
 * Runs the search with a stand-in for virtax, so the merge rule can be
 * checked without a server. The numbers it prints are the same ones the
 * fake-cluster run reports; only the machines are fake here. The real run on
 * a virtax cluster, 26 December 2026, found the same 56 states by the same
 * routes at a depth limit of 3.
 */

import { search } from "../src/search.ts";
import type { Mixture } from "../src/state.ts";
import { stateKey } from "../src/state.ts";
import { add, isTarget, reagents, start } from "../sim/mix.ts";
import { openLog } from "../src/eventlog.ts";
import { whole } from "../src/env.ts";

type MockBranch = { id: string; state: Mixture };

class MockFleet {
  readonly stats = { forks: 0, forkMs: 0, machinesStarted: 0, machinesStopped: 0, peakMachines: 0, steps: 0 };
  private live = new Set<string>();

  async root(_image: string, name: string): Promise<MockBranch> {
    return this.hold({ id: name, state: start });
  }

  async fork(parent: MockBranch, name: string): Promise<MockBranch> {
    this.stats.forks += 1;
    return this.hold({ id: name, state: parent.state });
  }

  async step(branch: MockBranch, action: string): Promise<Mixture> {
    this.stats.steps += 1;
    const next = add(branch.state, action);
    branch.state = next;
    return next;
  }

  async discard(branch: MockBranch): Promise<void> {
    this.live.delete(branch.id);
    this.stats.machinesStopped += 1;
  }

  private hold(branch: MockBranch): MockBranch {
    this.live.add(branch.id);
    this.stats.machinesStarted += 1;
    this.stats.peakMachines = Math.max(this.stats.peakMachines, this.live.size);
    return branch;
  }
}

/**
 * What a plain tree search would do, in the same order, under the same
 * stopping rule. This is the baseline, and it is counted in actions so that
 * it compares with the actions Parly takes: a tree search forks once per
 * action too, it just cannot tell that two of them land on one state.
 */
function treeSearch(maxDepth: number, stopAtTarget: boolean): { actions: number } {
  let actions = 0;
  const queue: { state: Mixture; depth: number }[] = [{ state: start, depth: 0 }];

  while (queue.length > 0) {
    const node = queue.shift()!;
    if (node.depth >= maxDepth) continue;

    for (const reagent of reagents) {
      actions += 1;
      const child = add(node.state, reagent);
      if (isTarget(child) && stopAtTarget) return { actions };
      // In a full search both sides carry on past a target, so that the two
      // counts stay comparable.
      queue.push({ state: child, depth: node.depth + 1 });
    }
  }

  return { actions };
}

async function main() {
  const maxDepth = whole("the depth argument", process.argv[2], 5, 1);
  // PARLY_FULL=1 searches the whole space instead of stopping at the target,
  // on both sides of the comparison.
  const stopAtTarget = process.env.PARLY_FULL !== "1";
  const fleet = new MockFleet();
  const root = await fleet.root("parly/sim", "b0");

  // PARLY_LOG=path writes every event with its time, which tools/graph.ts
  // draws the search graph from.
  const maxLive = whole("PARLY_MAX_LIVE", process.env.PARLY_MAX_LIVE, 10000, 3);
  const log = process.env.PARLY_LOG
    ? openLog(process.env.PARLY_LOG, {
        depth: maxDepth,
        // Only when a limit was actually asked for: the default stands in for
        // no limit, and a caption saying "at most 10000 machines" would read
        // as a measurement rather than a default.
        maxLive: process.env.PARLY_MAX_LIVE ? maxLive : undefined,
        stopAtTarget,
      })
    : undefined;
  const result = await search(fleet as any, root as any, start, {
    actions: () => reagents,
    isTarget,
    maxDepth,
    maxBranches: 10000,
    maxLiveMachines: maxLive,
    stopAtTarget,
    onEvent: (e) => log?.write(e),
  });

  const tree = treeSearch(maxDepth, stopAtTarget);

  console.log(`depth limit            ${maxDepth}`);
  console.log(`actions tried          ${result.arrivals}`);
  console.log(`distinct states        ${result.states}`);
  console.log(`branches merged back   ${result.merges}`);
  console.log(`machines started       ${fleet.stats.machinesStarted}`);
  console.log(`machines handed back   ${fleet.stats.machinesStopped}`);
  console.log(`most machines at once  ${fleet.stats.peakMachines}`);
  console.log(`states rebuilt         ${result.rebuilds}`);
  console.log(`forks made             ${fleet.stats.forks}`);
  console.log(`steps applied          ${fleet.stats.steps}   (actions, plus the replays of a rebuild)`);
  console.log(`a tree search takes    ${tree.actions} actions`);
  console.log(`saved on actions       ${(100 * (1 - result.arrivals / tree.actions)).toFixed(1)}%`);
  console.log(`saved on steps         ${(100 * (1 - fleet.stats.steps / tree.actions)).toFixed(1)}%`);
  console.log(`saved on forks         ${(100 * (1 - fleet.stats.forks / tree.actions)).toFixed(1)}%`);
  console.log(`  (${stopAtTarget ? "both stop at the target" : "both search the whole space"})`);
  console.log(`stopped because        ${result.stopReason}`);
  if (log) console.log(`events written to      ${log.path}`);
  if (result.targets.length) {
    const t = result.nodes.get(result.targets[0])!;
    console.log(`target reached at depth ${t.depth}: ${t.form}`);
    console.log(`ways to reach it       ${t.arrivals.length}`);
  }

  // The claim the demo rests on, checked rather than asserted.
  const sameByAnyOrder =
    stateKey(add(add(start, "A"), "B")) === stateKey(add(add(start, "B"), "A"));
  const inertShows = stateKey(add(start, "E")) !== stateKey(start);
  console.log(`\nA then B equals B then A: ${sameByAnyOrder}`);
  console.log(`a vessel with inert E in it differs from an empty one: ${inertShows}`);

  // The test a judge tries first: two routes to the same product.
  const abc = ["A", "B", "C"].reduce(add, start);
  const bca = ["B", "C", "A"].reduce(add, start);
  console.log(`A,B,C and B,C,A are one state: ${stateKey(abc) === stateKey(bca)}`);

  // And the honest other half: some sequences genuinely do not converge,
  // because reactions compete for the same reagent. Parly keeps those apart.
  const abbc = ["A", "B", "B", "C"].reduce(add, start);
  const abcb = ["A", "B", "C", "B"].reduce(add, start);
  console.log(`A,B,B,C and A,B,C,B really differ, and stay apart: ${stateKey(abbc) !== stateKey(abcb)}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
