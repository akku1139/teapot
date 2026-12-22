/**
 * #315 — the `+N −M` a tool card shows for `edit_file` / `apply_patch`.
 *
 * The counts come from the ARGUMENTS (the card has to say it before the result lands, and a failed edit still says how big
 * the attempt was). An `edit_file` replacement is diffed by lines, so a one-word change on a 20-line block is `+1 −1` and
 * not "old had 20 lines, new has 20".
 */
import test from "node:test";
import assert from "node:assert/strict";
import { editStat, patchStat, statLabel } from "../frontend/lib/diff-stat.ts";

test("a one-word change on a long block is +1 −1, not +20 −20", () => {
  const before = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join("\n");
  const after = before.replace("line 10", "LINE TEN");
  assert.deepEqual(editStat(before, after), { add: 1, del: 1 });
});

test("a pure insertion is +N and no deletion", () => {
  assert.deepEqual(editStat("a\nb\nc\n", "a\nb\nNEW\nc\n"), { add: 1, del: 0 });
});

test("a pure deletion is −N and no addition", () => {
  assert.deepEqual(editStat("a\nb\nc\n", "a\nc\n"), { add: 0, del: 1 });
});

test("an append does not count the trailing newline as a line", () => {
  assert.deepEqual(editStat("a\nb\n", "a\nb\nc\n"), { add: 1, del: 0 });
  assert.deepEqual(editStat("a\nb", "a\nb\n"), { add: 0, del: 0 }, "only the terminator moved");
});

test("an apply_patch counts its own + and − lines", () => {
  const patch = [
    "*** Begin Patch",
    "*** Update File: a.ts",
    "@@",
    " keep",
    "-old one",
    "-old two",
    "+new one",
    "*** Add File: b.ts",
    "+fresh",
    "*** End Patch",
  ].join("\n");
  assert.deepEqual(patchStat(patch), { add: 2, del: 2 });
});

test("a delete hunk's − lines count, and headers never do", () => {
  const patch = ["*** Begin Patch", "*** Delete File: gone.txt", "-bye", "*** End Patch"].join("\n");
  assert.deepEqual(patchStat(patch), { add: 0, del: 1 });
});

test("the label drops a zero half", () => {
  assert.equal(statLabel({ add: 3, del: 0 }), "+3");
  assert.equal(statLabel({ add: 0, del: 2 }), "−2");
  assert.equal(statLabel({ add: 3, del: 2 }), "+3 −2");
  assert.equal(statLabel({ add: 0, del: 0 }), "");
});
