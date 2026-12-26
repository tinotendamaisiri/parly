/**
 * Canonical state keys.
 *
 * Two branches that reach the same mixture are the same state, however they
 * got there, so the key is built from the result and never from the path.
 * Whether two orders do reach the same mixture is the simulator's business,
 * not this file's.
 *
 * Amounts are reduced to an integer bucket index before hashing, so values
 * that differ by less than the tolerance land on one key. This is not exact
 * at a bucket edge: two values either side of one still differ, and no
 * rounding scheme avoids that. Where it matters, give the simulator
 * whole-number units, as sim/mix.ts does, and the question never arises.
 */

import { createHash } from "node:crypto";

export type Mixture = {
  /** component name -> amount, in the simulator's own units */
  components: Record<string, number>;
  /** anything else the simulator reports that defines the state */
  observables?: Record<string, number>;
};

export type KeyOptions = {
  /** amounts are rounded to this step before hashing */
  tolerance: number;
  /** observables are rounded to this step before hashing */
  observableTolerance: number;
  /** a component whose amount rounds to zero is treated as absent */
  floor: number;
};

export const defaultKeyOptions: KeyOptions = {
  tolerance: 1e-3,
  observableTolerance: 1e-2,
  floor: 1e-6,
};

/** Which bucket a value falls in, as an integer. Half goes away from zero. */
function bucketIndex(value: number, step: number): number {
  const scaled = value / step;
  const n = scaled < 0 ? -Math.round(-scaled) : Math.round(scaled);
  return n === 0 ? 0 : n; // normalise -0
}

function check(kind: string, name: string, value: number): void {
  if (!Number.isFinite(value)) {
    throw new Error(`${kind} ${name} has a non-finite value: ${value}`);
  }
}

/**
 * The canonical shape of a mixture: components and observables kept apart,
 * each as a sorted list of [name, bucket index]. Keeping them apart means a
 * component can never collide with an observable, whatever either is called,
 * and a name holding a separator cannot forge a different state.
 */
function canonical(m: Mixture, opts: KeyOptions): [[string, number][], [string, number][]] {
  const components: [string, number][] = [];
  for (const name of Object.keys(m.components).sort()) {
    const amount = m.components[name];
    check("component", name, amount);
    if (Math.abs(amount) < opts.floor) continue;
    const index = bucketIndex(amount, opts.tolerance);
    if (index === 0) continue; // rounds to nothing, so the vessel has none of it
    components.push([name, index]);
  }

  const observables: [string, number][] = [];
  const obs = m.observables ?? {};
  for (const name of Object.keys(obs).sort()) {
    check("observable", name, obs[name]);
    observables.push([name, bucketIndex(obs[name], opts.observableTolerance)]);
  }

  return [components, observables];
}

/** A readable form of the same thing. For logs and for the graph, not for the key. */
export function canonicalForm(m: Mixture, opts: KeyOptions = defaultKeyOptions): string {
  const [components, observables] = canonical(m, opts);
  const parts = [
    ...components.map(([name, i]) => `${name}=${i * opts.tolerance}`),
    ...observables.map(([name, i]) => `@${name}=${i * opts.observableTolerance}`),
  ];
  return parts.join("|") || "(empty)";
}

/** The key a branch is filed under. */
export function stateKey(m: Mixture, opts: KeyOptions = defaultKeyOptions): string {
  return createHash("sha256")
    .update(JSON.stringify(canonical(m, opts)))
    .digest("hex")
    .slice(0, 16);
}
