/**
 * A record of what the search did, with times, written as it happens.
 *
 * The picture in the video is drawn from this file rather than from a screen
 * recording, so every node and edge in it comes from the run that actually
 * happened, and the server does not have to stay up while the video is cut.
 *
 * One JSON object per line: easy to read, easy to replay, and nothing is held
 * in memory waiting to be written.
 */

import { appendFileSync, writeFileSync } from "node:fs";
import type { SearchEvent } from "./search.ts";

export type Logged = SearchEvent & { ms: number };

export type Log = {
  /** Writes one event with the milliseconds since the log was opened. */
  write(event: SearchEvent): void;
  /** Writes a line of its own, for anything that is not a search event. */
  note(kind: string, about: Record<string, unknown>): void;
  readonly path: string;
};

/** Opens a log at `path`, replacing anything already there. */
export function openLog(path: string, about: Record<string, unknown> = {}): Log {
  const began = Date.now();
  writeFileSync(path, "");

  const line = (value: unknown) => appendFileSync(path, `${JSON.stringify(value)}\n`);
  line({ ms: 0, kind: "run", at: new Date(began).toISOString(), ...about });

  return {
    path,
    write(event) {
      line({ ms: Date.now() - began, ...event });
    },
    note(kind, what) {
      line({ ms: Date.now() - began, kind, ...what });
    },
  };
}
