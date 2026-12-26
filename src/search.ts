/**
 * The search: fork a machine for every action tried, and merge whenever two
 * branches land on the same state. A machine is forked per action; a state is
 * expanded once, however many paths reach it.
 *
 * The systems we found in this space provide cheap branching and leave what
 * to do with a branch to the caller; we found none that merges two live
 * branches on discovering they hold the same state.
 *
 * Here a branch that rediscovers a known state is not thrown away: its edge
 * is recorded into the node that already holds that state, and only its
 * machine is given back. The tree becomes a graph, and the subtree under
 * that state is explored once instead of once per path that reaches it.
 */

import type { Fleet, Branch } from "./virtax.ts";
import type { Mixture, KeyOptions } from "./state.ts";
import { stateKey, canonicalForm, defaultKeyOptions } from "./state.ts";

export type Node = {
  key: string;
  form: string;
  depth: number;
  /** the live branch holding this state, or undefined once it is exhausted */
  branch?: Branch;
  /**
   * every (parent key, action) that reaches this state. The first is a
   * shortest route, because the frontier is first in, first out, so states
   * are expanded depth by depth and the first arrival at a state comes from
   * the shallowest parent that can reach it. `rebuild` replays that one.
   */
  arrivals: { from: string | null; action: string }[];
  state: Mixture;
};

export type SearchOptions = {
  actions: (state: Mixture, depth: number) => string[];
  isTarget: (state: Mixture) => boolean;
  maxDepth: number;
  maxBranches: number;
  maxLiveMachines: number;
  /** stop the whole search at the first target state. Default true. */
  stopAtTarget?: boolean;
  keyOptions?: KeyOptions;
  onEvent?: (e: SearchEvent) => void;
};

export type SearchEvent =
  | { kind: "new"; key: string; from: string | null; depth: number; action: string; form: string }
  | { kind: "merge"; key: string; from: string; into: string; action: string; savedSubtree: boolean }
  | { kind: "target"; key: string; depth: number }
  | { kind: "stop"; reason: string };

export type SearchResult = {
  nodes: Map<string, Node>;
  targets: string[];
  /** branches that arrived at a state already known */
  merges: number;
  /** states that exist in the graph */
  states: number;
  /**
   * actions taken. Not the tree baseline: a tree search would have taken one
   * action per node of the whole tree, which is far more than this, because
   * this one stops exploring a subtree the moment its root state merges.
   */
  arrivals: number;
  /**
   * states whose machine had been handed back and which had to be made again
   * by forking the root and repeating their route. A fork replays nothing; a
   * rebuild does. A smaller maxLiveMachines buys fewer machines with more of
   * these.
   */
  rebuilds: number;
  stopReason: string;
};

export async function search(
  fleet: Fleet,
  rootBranch: Branch,
  rootState: Mixture,
  opts: SearchOptions,
): Promise<SearchResult> {
  if (opts.maxLiveMachines < 3) {
    throw new Error("maxLiveMachines must be at least 3: the root, the state being expanded and the child in flight");
  }

  const keyOpts = opts.keyOptions ?? defaultKeyOptions;
  const emit = opts.onEvent ?? (() => {});

  const nodes = new Map<string, Node>();
  const targets: string[] = [];
  let merges = 0;
  let arrivals = 0;
  let rebuilds = 0;
  let stopReason = "frontier exhausted";

  const rootKey = stateKey(rootState, keyOpts);
  nodes.set(rootKey, {
    key: rootKey,
    form: canonicalForm(rootState, keyOpts),
    depth: 0,
    branch: rootBranch,
    arrivals: [{ from: null, action: "start" }],
    state: rootState,
  });

  // The root is a state like any other, so it goes in the log too: a drawing
  // made from the log would otherwise have no root to hang the graph on.
  emit({
    kind: "new",
    key: rootKey,
    from: null,
    depth: 0,
    action: "start",
    form: canonicalForm(rootState, keyOpts),
  });

  const frontier: string[] = [rootKey];

  while (frontier.length > 0) {
    if (nodes.size >= opts.maxBranches) {
      stopReason = `reached the limit of ${opts.maxBranches} states, so the search is incomplete`;
      break;
    }

    const key = frontier.shift()!;
    const node = nodes.get(key)!;
    // Its machine was handed back to stay inside the fleet limit. The state
    // is not lost: fork the root and repeat the route to it. This is the one
    // place anything is replayed, and it is counted.
    if (!node.branch) {
      node.branch = await rebuild(fleet, rootBranch, nodes, node, keyOpts);
      rebuilds += 1;
    }

    for (const action of opts.actions(node.state, node.depth)) {
      arrivals += 1;

      // Fork first: the child must carry the parent's live memory, so the
      // action is applied to a copy and the parent stays usable for its
      // other actions.
      const child = await fleet.fork(node.branch, `b${arrivals}-${action}`.slice(0, 40));
      let state: Mixture;
      try {
        state = (await fleet.step(child, action)) as Mixture;
      } catch (err) {
        await fleet.discard(child);
        throw err;
      }

      const childKey = stateKey(state, keyOpts);
      const known = nodes.get(childKey);

      if (known) {
        // THE MERGE. This path is real, so it is recorded, but the state is
        // already in the graph and its subtree is already accounted for.
        known.arrivals.push({ from: key, action });
        merges += 1;
        await fleet.discard(child);
        emit({ kind: "merge", key: childKey, from: key, into: known.key, action, savedSubtree: known.depth < opts.maxDepth });
        continue;
      }

      const childNode: Node = {
        key: childKey,
        form: canonicalForm(state, keyOpts),
        depth: node.depth + 1,
        branch: child,
        arrivals: [{ from: key, action }],
        state,
      };
      nodes.set(childKey, childNode);
      emit({ kind: "new", key: childKey, from: key, depth: childNode.depth, action, form: childNode.form });

      if (opts.isTarget(state)) {
        targets.push(childKey);
        emit({ kind: "target", key: childKey, depth: childNode.depth });
        if (opts.stopAtTarget ?? true) {
          stopReason = "target state reached";
          frontier.length = 0;
          break;
        }
      }

      if (childNode.depth >= opts.maxDepth) {
        // Nothing will be forked from it, so its machine is not needed.
        await fleet.discard(child);
        childNode.branch = undefined;
        continue;
      }

      frontier.push(childKey);

      // Keep the fleet inside its limit by handing back the branches that
      // will be wanted last. A state whose machine goes is not lost: it is
      // rebuilt if the search comes back to it.
      await enforceLiveLimit(fleet, nodes, frontier, opts.maxLiveMachines);
    }

    // Every action from this state has been tried, so nothing will be forked
    // from it again. The root stays: a rebuild forks from it.
    if (node.branch && node.branch !== rootBranch) {
      await fleet.discard(node.branch);
      node.branch = undefined;
    }
  }

  emit({ kind: "stop", reason: stopReason });
  return { nodes, targets, merges, states: nodes.size, arrivals, rebuilds, stopReason };
}

/**
 * Make a branch again for a state whose machine was handed back: fork the
 * root and repeat the route that first reached it. The route is the arrivals
 * chain, whose first entry is a shortest route, so the replay is no longer
 * than the state's depth.
 */
async function rebuild(
  fleet: Fleet,
  root: Branch,
  nodes: Map<string, Node>,
  node: Node,
  keyOpts: KeyOptions,
): Promise<Branch> {
  const route: string[] = [];
  for (let at = node; at.arrivals[0]!.from !== null; at = nodes.get(at.arrivals[0]!.from)!) {
    route.unshift(at.arrivals[0]!.action);
  }

  const branch = await fleet.fork(root, `r-${node.key}`);
  let state: Mixture | undefined;
  for (const action of route) state = (await fleet.step(branch, action)) as Mixture;
  if (!state || stateKey(state, keyOpts) !== node.key) {
    throw new Error(`replaying the route to ${node.key} gave another state`);
  }
  return branch;
}

/**
 * Hand back the waiting branches that will be wanted last, which are the ones
 * deepest in the frontier queue. The state being expanded, the root, and the
 * child in flight are never taken, which is why the limit cannot be below 3.
 */
async function enforceLiveLimit(
  fleet: Fleet,
  nodes: Map<string, Node>,
  frontier: string[],
  limit: number,
): Promise<void> {
  const waiting = frontier.map((key) => nodes.get(key)!).filter((n) => n.branch);
  for (const node of waiting.slice(Math.max(0, limit - 3))) {
    await fleet.discard(node.branch!);
    node.branch = undefined;
  }
}
