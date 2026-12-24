import { test } from "node:test";
import assert from "node:assert/strict";
import { rollbackPatchOps, formatIncompleteRollback } from "../src/agent/tools.ts";

test("rollbackPatchOps attempts every undo in reverse and records failures", async () => {
  const order: string[] = [];
  const { restored, failed } = await rollbackPatchOps([
    { path: "a.txt", run: async () => { order.push("a"); } },
    { path: "b.txt", run: async () => { order.push("b"); throw new Error("EACCES"); } },
    { path: "c.txt", run: async () => { order.push("c"); } },
  ]);
  assert.deepEqual(order, ["c", "b", "a"], "undo runs in reverse and keeps going after a failure");
  assert.deepEqual(restored, ["c.txt", "a.txt"]);
  assert.deepEqual(failed.map((f) => f.path), ["b.txt"]);
  assert.match(failed[0]!.error, /EACCES/);
});

test("an incomplete rollback never claims nothing was written", () => {
  const msg = formatIncompleteRollback({
    restored: ["a.txt"],
    failed: [{ path: "b.txt", error: "EIO" }],
    cause: "rm failed",
  });
  assert.match(msg, /INCOMPLETE/);
  assert.match(msg, /restored: a\.txt/);
  assert.match(msg, /FAILED to restore: b\.txt \(EIO\)/);
  assert.doesNotMatch(msg, /no files changed/);
});
