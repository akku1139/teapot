import { test } from "node:test";
import assert from "node:assert/strict";
import { filterGhostAgents, sortSessionRows } from "../frontend/lib/session-list.ts";

const agents = [
  { id: "old", workspace: "/w", parent: undefined },
  { id: "new", workspace: "/w", parent: undefined },
  { id: "new-sub", workspace: "/w", parent: "new" },
  { id: "old-sub", workspace: "/w", parent: "old" },
];

test("top-level sessions sort by their latest event, pinned first, sub-agents nested", () => {
  const last: Record<string, number> = { old: 10, new: 30 };
  const rows = sortSessionRows({ agents, pinned: new Set<string>(), lastEventOf: (id) => last[id] ?? 0 });
  assert.deepEqual(
    rows.map((r) => `${r.depth}:${r.a.id}`),
    ["0:new", "1:new-sub", "0:old", "1:old-sub"],
    "newest session first, its sub-agent directly under it",
  );
  assert.equal(rows[0]!.pinned, false);

  const pinned = sortSessionRows({ agents, pinned: new Set(["old"]), lastEventOf: (id) => last[id] ?? 0 });
  assert.deepEqual(
    pinned.map((r) => `${r.depth}:${r.a.id}${r.pinned ? "*" : ""}`),
    ["0:old*", "1:old-sub", "0:new", "1:new-sub"],
    "a pinned session leads regardless of its last event",
  );
  assert.equal(pinned[2]!.pinned, false);
});

test("a collapsed parent hides its sub-agents", () => {
  const rows = sortSessionRows({
    agents,
    pinned: new Set<string>(),
    lastEventOf: (id) => ({ old: 10, new: 30 })[id] ?? 0,
    collapsedSubs: new Set(["new"]),
  });
  assert.deepEqual(rows.map((r) => r.a.id), ["new", "old", "old-sub"]);
});

test("ghost agents are hidden without orphaning a live child", () => {
  const list = [
    { id: "ghost-parent", workspaceMissing: true },
    { id: "live-child", parent: "ghost-parent" },
    { id: "dead-parent", workspaceMissing: true },
    { id: "dead-child", parent: "dead-parent", workspaceMissing: true },
    { id: "fine" },
  ];
  assert.deepEqual(
    filterGhostAgents(list, true).map((a) => a.id),
    ["ghost-parent", "live-child", "fine"],
    "the ghost parent stays so the live child keeps its parent row; a wholly-ghost subtree is hidden",
  );
  assert.deepEqual(filterGhostAgents(list, false).map((a) => a.id), list.map((a) => a.id));
});
