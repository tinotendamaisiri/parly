/**
 * Draws the search graph from a run's event log, as an SVG.
 *
 * Every node and every edge comes from the log, so the picture is of the run
 * that happened rather than a drawing of how it ought to look. Merges are in
 * their own colour, because they are the point.
 *
 *   node --experimental-strip-types tools/graph.ts run.jsonl graph.svg
 */

import { readFileSync, writeFileSync } from "node:fs";

type Line = {
  ms: number;
  kind: string;
  at?: string;
  bootId?: string;
  depthLimit?: number;
  key?: string;
  from?: string;
  into?: string;
  depth?: number;
  action?: string;
};

/** Everything the caption says has to come from the log's own first line. */
type Run = { at?: string; bootId?: string; depth?: unknown; maxLive?: unknown };

const [, , input = "run.jsonl", output = "graph.svg"] = process.argv;

let text: string;
try {
  text = readFileSync(input, "utf8");
} catch (err) {
  console.error(`cannot read the log ${input}: ${(err as Error).message}`);
  process.exit(1);
}

// A run stopped while writing leaves half a line at the end. That line is
// counted and reported, and the rest of the run is still drawn.
let unreadable = 0;
const lines: Line[] = [];
for (const one of text.split("\n")) {
  if (one.trim() === "") continue;
  try {
    lines.push(JSON.parse(one));
  } catch {
    unreadable += 1;
  }
}

// The run's own line: its settings and the boot id of the machine that
// booted. The caption carries them, so a picture can be tied to the run it
// came from rather than passing for any run.
const runLine = lines.find((one) => one.kind === "run");
const run: Run = (runLine ?? {}) as Run;

/** key -> where it sits, and when it appeared */
const nodes = new Map<string, { depth: number; ms: number; index: number }>();
/** the edge that first reached each state: the shape of the search itself */
const edges: { from: string; to: string }[] = [];
const merges: { from: string; into: string; ms: number }[] = [];
const byDepth = new Map<number, number>();

for (const line of lines) {
  if (line.kind === "new" && line.key !== undefined) {
    const depth = line.depth ?? 0;
    const index = byDepth.get(depth) ?? 0;
    byDepth.set(depth, index + 1);
    nodes.set(line.key, { depth, ms: line.ms, index });
    if (line.from) edges.push({ from: line.from, to: line.key });
  }
  if (line.kind === "merge" && line.into !== undefined && line.from !== undefined) {
    // A merge has no node of its own: that is the saving. It is drawn as an
    // arrow from the state being expanded into the one it rediscovered.
    merges.push({ from: line.from, into: line.into, ms: line.ms });
  }
}

const caption = [
  `${nodes.size} states kept, ${merges.length} branches merged back`,
  run.depth === undefined ? undefined : `depth ${run.depth}`,
  run.maxLive === undefined ? undefined : `at most ${run.maxLive} machines`,
  !runLine
    ? "settings unknown, the log has no run line"
    : run.bootId === undefined
      ? "no machines, the stand-in"
      : `boot ${run.bootId}`,
  run.at,
]
  .filter((one) => one !== undefined)
  .join("  |  ");

const widest = Math.max(...byDepth.values(), 1);
const stepX = 190;
const stepY = 26;
// Wide enough for the columns, and for the caption under a shallow search.
const width = Math.max((Math.max(...[...byDepth.keys()], 0) + 2) * stepX, caption.length * 7 + 24);
const height = (widest + 3) * stepY;

const at = (key: string) => {
  const node = nodes.get(key);
  if (!node) return undefined;
  return { x: (node.depth + 1) * stepX, y: (node.index + 1) * stepY };
};

const parts: string[] = [
  `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family="ui-monospace, monospace" font-size="11">`,
  `<rect width="${width}" height="${height}" fill="#0f1115"/>`,
];

let skipped = 0;

for (const edge of edges) {
  const from = at(edge.from);
  const to = at(edge.to);
  if (!from || !to) {
    skipped += 1;
    continue;
  }
  parts.push(
    `<path d="M ${from.x} ${from.y} C ${(from.x + to.x) / 2} ${from.y}, ${(from.x + to.x) / 2} ${to.y}, ${to.x} ${to.y}" fill="none" stroke="#3b4a5a" stroke-width="0.8"/>`,
  );
}

for (const merge of merges) {
  const from = at(merge.from);
  const into = at(merge.into);
  if (!from || !into) {
    skipped += 1;
    continue;
  }
  parts.push(
    `<path d="M ${from.x} ${from.y} C ${(from.x + into.x) / 2} ${from.y}, ${(from.x + into.x) / 2} ${into.y}, ${into.x} ${into.y}" fill="none" stroke="#f0a03c" stroke-width="0.9" opacity="0.75"/>`,
  );
}

for (const [, node] of nodes) {
  const x = (node.depth + 1) * stepX;
  const y = (node.index + 1) * stepY;
  parts.push(`<circle cx="${x}" cy="${y}" r="3" fill="#6fd3a0"/>`);
}

parts.push(
  `<text x="12" y="${height - 28}"><tspan fill="#6fd3a0">state</tspan><tspan dx="14" fill="#6b8299">first route to it</tspan><tspan dx="14" fill="#f0a03c">another route to it, merged</tspan></text>`,
  `<text x="12" y="${height - 12}" fill="#8b93a1">${caption}</text>`,
  "</svg>",
);

writeFileSync(output, parts.join("\n"));
console.log(
  `${output}: ${nodes.size} states, ${edges.length} edges, ${merges.length} merges, from ${lines.length} logged lines`,
);
if (unreadable > 0) {
  console.log(`${unreadable} lines could not be read, so they are not drawn: the log is incomplete`);
}
if (skipped > 0) {
  console.log(`${skipped} lines named a state this log does not hold, so they are not drawn: the log is incomplete`);
}
if (!runLine) {
  console.log("this log has no run line, so the picture names no settings");
} else if (run.bootId === undefined) {
  console.log("this log carries no boot id, so it is from the stand-in, not a cluster");
}
