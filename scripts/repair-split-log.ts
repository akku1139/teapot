#!/usr/bin/env node
/**
 * Repair a session whose log was split into two ROOTS by the branch bug fixed in 0.37.240.
 *
 * The bug's shape, as it appears on disk: one line whose `parent` is `null` in the MIDDLE of the file. Everything before it is
 * the real conversation; everything from that line on is a second chain, so `restoreFromLog()` — which walks back from the
 * newest event — rebuilt the conversation from the break and the model lost a session's worth of context with nothing logged.
 *
 * The timeline was NOT lost (both chains carry the same branch, so the UI shows every row). What was lost is the model's
 * context, which is why the repair is a one-field change and nothing else.
 *
 * Append-only cannot express this fix: giving the break a parent means changing a line that is already written. So the file is
 * rewritten, which is the one thing this repository otherwise never does to a log — hence:
 *
 *   - DRY RUN BY DEFAULT, printing exactly what would change;
 *   - a `.bak` beside the file, and the original is never overwritten in place (write beside, then rename);
 *   - it repairs ONLY a `parent: null` that has a preceding event, and only one such break, so an operator's deliberate fork
 *     root is not mistaken for damage.
 *
 *   node scripts/repair-split-log.ts <session-dir>          # report
 *   node scripts/repair-split-log.ts <session-dir> --apply  # rewrite (keeps chat.jsonl.bak)
 */
import { readFileSync, writeFileSync, renameSync, existsSync, copyFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";

type Line = { seq: number; ts: string; branch: string; parent: string | null; type: string; data: unknown };

const dir = process.argv[2];
const apply = process.argv.includes("--apply");
if (!dir) {
  console.error("usage: node scripts/repair-split-log.ts <session-dir> [--apply]");
  process.exit(2);
}
const file = path.join(dir, "chat.jsonl");
if (!existsSync(file)) {
  console.error(`no chat.jsonl in ${dir}`);
  process.exit(2);
}

const lines: Line[] = [];
for (const raw of readFileSync(file, "utf8").split("\n")) {
  if (!raw.trim()) continue;
  try {
    lines.push(JSON.parse(raw) as Line);
  } catch {
    console.error(`line ${lines.length + 1} is not JSON — refusing to touch a file this does not understand`);
    process.exit(1);
  }
}

const breaks = lines.filter((l, i) => l.parent === null && i > 0);
if (!breaks.length) {
  console.log(`${file}: one root only — nothing to repair`);
  process.exit(0);
}
/**
 * More than one is a real fork history, not this bug: the bug writes exactly one break, where a branch that was never adopted
 * appended its first event. Guessing at the rest is how a repair tool damages a session that was fine.
 */
if (breaks.length > 1) {
  console.error(`${file}: ${breaks.length} roots — that is a fork history, not this bug. Refusing.`);
  for (const b of breaks) console.error(`  seq ${b.seq} branch ${b.branch} (${b.type})`);
  process.exit(1);
}

const at = lines.findIndex((l) => l === breaks[0]);
const before = lines[at - 1]!;
const after = breaks[0]!;
console.log(`file      : ${file}`);
console.log(`events    : ${lines.length}`);
console.log(`break     : seq ${after.seq} (${after.type}, branch ${after.branch}) has parent: null`);
console.log(`continues : seq ${before.seq} (${before.type}, branch ${before.branch})`);
console.log(`would set : seq ${after.seq}.parent = "e${before.seq}"`);
console.log(`history   : ${at} events before the break, ${lines.length - at} after it`);
if (!apply) {
  console.log("\ndry run — pass --apply to rewrite (a chat.jsonl.bak is kept)");
  process.exit(0);
}

const bak = `${file}.bak`;
copyFileSync(file, bak);
const tmp = `${file}.repairing`;
lines[at] = { ...after, parent: `e${before.seq}` };
writeFileSync(tmp, lines.map((l) => JSON.stringify(l)).join("\n") + "\n", "utf8");
renameSync(tmp, file);
console.log(`\nrepaired. backup at ${bak}`);
console.log("restart the harness (or reload the session) for the agent to rebuild its context from the full chain");
