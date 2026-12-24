import { test } from "node:test";
import assert from "node:assert/strict";
import { filterGhostAgents, sortSessionRows, subtreeLastEvent } from "../frontend/lib/session-list.ts";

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

test("subtreeLastEvent lifts a parent with its descendants' activity", () => {
  const list = [{ id: "p" }, { id: "c", parent: "p" }, { id: "g", parent: "c" }, { id: "other" }];
  const base: Record<string, number> = { p: 10, c: 50, g: 20, other: 999 };
  const direct = (id: string) => base[id] ?? 0;
  assert.equal(subtreeLastEvent(list, "p", direct), 50, "a child's newer event dates the parent row");
  assert.equal(subtreeLastEvent(list, "c", direct), 50);
  assert.equal(subtreeLastEvent(list, "other", direct), 999, "unrelated agents do not count");
});
