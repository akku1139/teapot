import { test } from "node:test";
import assert from "node:assert/strict";
import { filterGhostAgents, sortSessionRows, type SessionClock } from "../frontend/lib/session-list.ts";

const agents = [
  { id: "old", workspace: "/w", parent: undefined },
  { id: "new", workspace: "/w", parent: undefined },
  { id: "new-sub", workspace: "/w", parent: "new" },
  { id: "old-sub", workspace: "/w", parent: "old" },
];

const order = (agentsList: typeof agents, clocks: Record<string, SessionClock>, pinned = new Set<string>()) =>
  sortSessionRows({ agents: agentsList, pinned, clockOf: (id) => clocks[id] ?? {} }).map((r) => `${r.depth}:${r.a.id}`);

test("pinned leads, then Needs you → Running → Recent, with sub-agents nested under their parent", () => {
  const clocks: Record<string, SessionClock> = { old: { lastIdleAt: 10 }, new: { lastIdleAt: 30 } };
  assert.deepEqual(order(agents, clocks), ["0:new", "1:new-sub", "0:old", "1:old-sub"], "Recent newest first");

  assert.deepEqual(
    order(agents, { ...clocks, old: { lastIdleAt: 10, needsYou: true } }),
    ["0:old", "1:old-sub", "0:new", "1:new-sub"],
    "Needs you outranks Recent even when older",
  );

  assert.deepEqual(
    order(agents, { old: { runningSince: 500 }, new: { runningSince: 100 } }),
    ["0:new", "1:new-sub", "0:old", "1:old-sub"],
    "Running outranks Recent and is ordered by run start OLDEST first",
  );

  assert.deepEqual(
    order(
      agents,
      { old: { lastIdleAt: 1 }, new: { lastIdleAt: 999 } },
      new Set(["old"]),
    ),
    ["0:old*", "1:old-sub", "0:new", "1:new-sub"].map((s) => s.replace("*", "")),
    "a pinned session leads regardless of clocks",
  );
  assert.equal(
    sortSessionRows({ agents, pinned: new Set(["old"]), clockOf: () => ({}) })[0]!.pinned,
    true,
  );
});

test("flooding a running session with events never reorders it; only finishing moves it to Recent (#sidebar-stable)", () => {
  const list = [{ id: "A" }, { id: "B" }, { id: "C" }];
  const clocks: Record<string, SessionClock> = {
    A: { runningSince: 1000 },
    B: { runningSince: 2000 },
    C: { lastIdleAt: 4000 },
  };
  const ids = () =>
    sortSessionRows({ agents: list, pinned: new Set<string>(), clockOf: (id) => clocks[id] ?? {} }).map((r) => r.a.id);
  assert.deepEqual(ids(), ["A", "B", "C"], "Running (oldest start first), then Recent");

  // hundreds of events in A: the clocks do not change. Even stray lastIdleAt churn on a RUNNING session
  // must not touch the Running key.
  for (const noise of [1, 9_999_999, 5, 12_345, 7]) {
    clocks.A = { ...clocks.A, lastIdleAt: noise };
    assert.deepEqual(ids(), ["A", "B", "C"], `event noise (${noise}) must not move a running session`);
  }

  // A finishes: leaves Running, top of Recent (lastIdleAt 5000 > C 4000); B is still Running so B is first
  clocks.A = { lastIdleAt: 5000 };
  assert.deepEqual(ids(), ["B", "A", "C"], "finishing moves A to the TOP of Recent, after still-running B");

  // B finishes older than C: Recent is A(5000) → C(4000) → B(3000)
  clocks.B = { lastIdleAt: 3000 };
  assert.deepEqual(ids(), ["A", "C", "B"], "A sits at the top of Recent once it has finished");
});

test("opening a session does not move it: the sort has no event/mtime input at all (#sidebar-stable)", () => {
  const list = [{ id: "X" }, { id: "Y" }];
  const clocks: Record<string, SessionClock> = { X: { lastIdleAt: 10 }, Y: { lastIdleAt: 20 } };
  const ids = () =>
    sortSessionRows({ agents: list, pinned: new Set<string>(), clockOf: (id) => clocks[id] ?? {} }).map((r) => r.a.id);
  assert.deepEqual(ids(), ["Y", "X"]);
  // a session load writes a state event (mtime / event ts would move under the old lastEvent sort) but
  // never touches the run clocks, so the order is identical
  for (let i = 0; i < 5; i++) assert.deepEqual(ids(), ["Y", "X"], "session loaded is not a sort input");
});

test("a sub-agent's run lifts its parent group; its finish dates the group in Recent and its needs-you lifts it", () => {
  const list = [{ id: "p" }, { id: "p-sub", parent: "p" }, { id: "other" }];
  const clocks: Record<string, SessionClock> = { p: { lastIdleAt: 10 }, other: { lastIdleAt: 20 } };
  const ids = () =>
    sortSessionRows({ agents: list, pinned: new Set<string>(), clockOf: (id) => clocks[id] ?? {} }).map((r) => r.a.id);
  assert.deepEqual(ids(), ["other", "p", "p-sub"], "Recent: other(20) before p(10)");

  clocks["p-sub"] = { runningSince: 100 };
  assert.deepEqual(ids(), ["p", "p-sub", "other"], "a running child makes the parent group Running");

  clocks["p-sub"] = { lastIdleAt: 50 };
  assert.deepEqual(ids(), ["p", "p-sub", "other"], "a child that finished at 50 dates the group above other(20)");

  clocks["p-sub"] = { lastIdleAt: 50, needsYou: true };
  assert.deepEqual(ids(), ["p", "p-sub", "other"], "and a needs-you child keeps the parent at the top (Needs you)");
});

test("a collapsed parent hides its sub-agents", () => {
  const rows = sortSessionRows({
    agents,
    pinned: new Set<string>(),
    clockOf: (id) => ({ new: { lastIdleAt: 30 }, old: { lastIdleAt: 10 } })[id] ?? {},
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
