/** Reading numbers from the environment, so a typo is a complaint, not a NaN. */

/** A whole number from the environment or an argument, or a clear complaint. */
export function whole(name: string, given: string | undefined, fallback: number, least: number): number {
  if (given === undefined || given === "") return fallback;
  const value = Number(given);
  if (!Number.isInteger(value) || value < least) {
    throw new Error(`${name} must be a whole number of at least ${least}, not ${given}`);
  }
  return value;
}
