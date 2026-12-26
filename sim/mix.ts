/**
 * The example experiment: mixing reagents.
 *
 * This runs inside each machine. It is deliberately small and deterministic,
 * because the point of the demo is the search, not the chemistry. What
 * matters is the property every real search space has: different orders often
 * reach the same state, and then they merge. Some do not, because reactions
 * compete for the same reagent, and Parly keeps those apart.
 *
 * Amounts are whole numbers, so two routes to one vessel give one key exactly
 * rather than nearly.
 */

import type { Mixture } from "../src/state.ts";

export type Rule = {
  /** consumed, as component -> amount per unit of reaction */
  consumes: Record<string, number>;
  /** produced, as component -> amount per unit of reaction */
  produces: Record<string, number>;
  /** heat released per unit, which shows up as an observable */
  heat: number;
};

/**
 * A tiny reaction network. Several routes lead to the same product, and the
 * two routes to ABC release the same heat, so they merge. Some longer
 * sequences genuinely do not converge, because reactions compete for the same
 * reagent: that is real, and Parly keeps those apart rather than pretending.
 */
export const rules: Rule[] = [
  { consumes: { A: 1, B: 1 }, produces: { AB: 1 }, heat: 2 },
  { consumes: { B: 1, C: 1 }, produces: { BC: 1 }, heat: 2 },
  { consumes: { AB: 1, C: 1 }, produces: { ABC: 1 }, heat: 3 },
  { consumes: { BC: 1, A: 1 }, produces: { ABC: 1 }, heat: 3 },
  { consumes: { ABC: 1, D: 1 }, produces: { TARGET: 1 }, heat: 5 },
  // E takes part in no reaction. Adding it still changes the vessel, because
  // the vessel then holds an E, and the key says so. It is here to show that
  // a state is what is in the vessel, not what was done to it.
];

export const reagents = ["A", "B", "C", "D", "E"];

function copy(m: Mixture): Mixture {
  return {
    components: { ...m.components },
    observables: { ...(m.observables ?? {}) },
  };
}

/** Run the network to completion. */
export function settle(input: Mixture): Mixture {
  const m = copy(input);
  m.observables = { ...m.observables, heat: m.observables?.heat ?? 0 };

  let changed = true;
  let guard = 0;
  while (changed) {
    changed = false;
    if (++guard > 1000) throw new Error("reaction network did not settle");

    for (const rule of rules) {
      let times = Infinity;
      for (const [name, amount] of Object.entries(rule.consumes)) {
        times = Math.min(times, Math.floor((m.components[name] ?? 0) / amount));
      }
      if (!Number.isFinite(times) || times < 1) continue;

      for (const [name, amount] of Object.entries(rule.consumes)) {
        m.components[name] = (m.components[name] ?? 0) - amount * times;
        if (m.components[name] <= 0) delete m.components[name];
      }
      for (const [name, amount] of Object.entries(rule.produces)) {
        m.components[name] = (m.components[name] ?? 0) + amount * times;
      }
      m.observables.heat += rule.heat * times;
      changed = true;
    }
  }

  return m;
}

/** One step: add a unit of a reagent, then let the network settle. */
export function add(state: Mixture, reagent: string): Mixture {
  const m = copy(state);
  m.components[reagent] = (m.components[reagent] ?? 0) + 1;
  return settle(m);
}

export function isTarget(state: Mixture): boolean {
  return (state.components.TARGET ?? 0) >= 1;
}

export const start: Mixture = { components: {}, observables: { heat: 0 } };
