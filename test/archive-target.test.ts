import { test } from "node:test";
import assert from "node:assert/strict";
import { archiveClosesOpenSession } from "../frontend/lib/archive-target.ts";

test("archive navigates home only when the open session is archived", () => {
  assert.equal(archiveClosesOpenSession("a", new Set(["a"])), true);
  assert.equal(archiveClosesOpenSession("child", new Set(["parent", "child"])), true);

  // Archiving a different row, or archiving while no session is open, must not
  // select a fallback row or navigate away from the current timeline/home.
  assert.equal(archiveClosesOpenSession("b", new Set(["a"])), false);
  assert.equal(archiveClosesOpenSession(null, new Set(["a"])), false);
  assert.equal(archiveClosesOpenSession(undefined, new Set(["a"])), false);
});
