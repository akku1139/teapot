import test from "node:test";
import assert from "node:assert/strict";
import {
  appendTaskRun,
  normalizeTaskConfig,
  slugTaskId,
  taskNextAt,
  toTaskView,
  validateTaskConfig,
  TASK_RUN_LIMIT,
  type TaskConfig,
} from "../src/scheduler/tasks.ts";

const base = (over: Partial<TaskConfig> = {}): TaskConfig => ({
  id: "t1",
  agent: "a1",
  schedule: "every 30m",
  prompt: "check things",
  ...over,
});

test("normalizeTaskConfig defaults enabled/name and trims schedule/at", () => {
  const t = normalizeTaskConfig({ id: " t1 ", agent: "a", prompt: "p", schedule: " every 10m " });
  assert.equal(t.id, "t1");
  assert.equal(t.name, "t1");
  assert.equal(t.enabled, true);
  assert.equal(t.schedule, "every 10m");
  assert.equal(normalizeTaskConfig({ ...t, enabled: false }).enabled, false);
});

test("validateTaskConfig accepts cron/every or one-shot at, rejects both/neither and bad values", () => {
  const agents = new Set(["a1"]);
  const ids = new Set<string>();
  validateTaskConfig(base(), { agentIds: agents, existingIds: ids });
  validateTaskConfig(base({ schedule: undefined, at: new Date(Date.now() + 60_000).toISOString() }), {
    agentIds: agents,
    existingIds: ids,
  });
  assert.throws(() => validateTaskConfig(base({ at: new Date().toISOString() }), { agentIds: agents, existingIds: ids }), /not both/);
  assert.throws(() => validateTaskConfig(base({ schedule: undefined }), { agentIds: agents, existingIds: ids }), /schedule .* or a one-shot at is required/);
  assert.throws(() => validateTaskConfig(base({ schedule: "nonsense" }), { agentIds: agents, existingIds: ids }), /bad schedule/);
  assert.throws(() => validateTaskConfig(base({ agent: "nope" }), { agentIds: agents, existingIds: ids }), /unknown agent/);
  assert.throws(() => validateTaskConfig(base({ prompt: "  " }), { agentIds: agents, existingIds: ids }), /prompt is required/);
  assert.throws(() => validateTaskConfig(base(), { agentIds: agents, existingIds: new Set(["t1"]) }), /already exists/);
  validateTaskConfig(base(), { agentIds: agents, existingIds: new Set(["t1"]), isUpdate: true });
});

test("slugTaskId makes a unique ascii id from a name", () => {
  assert.equal(slugTaskId("Morning Report!", new Set()), "morning-report");
  assert.equal(slugTaskId("Morning Report!", new Set(["morning-report"])), "morning-report-2");
  assert.equal(slugTaskId("日本語", new Set()), "task");
});

test("taskNextAt returns the one-shot time, cron next, and null for disabled/past", () => {
  const now = new Date("2026-06-15T12:00:00Z");
  const future = new Date(now.getTime() + 3_600_000).toISOString();
  const oneShot = normalizeTaskConfig(base({ schedule: undefined, at: future }));
  assert.equal(taskNextAt(oneShot, now), future);
  assert.equal(taskNextAt({ ...oneShot, enabled: false }, now), null, "a paused task has no next run");
  assert.equal(taskNextAt({ ...oneShot, at: new Date(now.getTime() - 1_000).toISOString() }, now), null);
  const cron = normalizeTaskConfig(base({ schedule: "0 9 * * *" }));
  const from = new Date(2026, 5, 15, 12, 0, 0);
  const next = new Date(taskNextAt(cron, from) ?? "");
  assert.ok(next.getTime() > from.getTime(), "next cron fire is in the future");
  assert.equal(next.getHours(), 9, "and at the scheduled 09:00 local time");
  assert.equal(next.getMinutes(), 0);
});

test("task history is newest-first and bounded", () => {
  const t = base();
  for (let i = 0; i < TASK_RUN_LIMIT + 5; i++) {
    appendTaskRun(t, { at: new Date(1_700_000_000_000 + i * 1000).toISOString(), status: "started" });
  }
  assert.equal(t.runs?.length, TASK_RUN_LIMIT);
  assert.ok((t.runs?.[0]?.at ?? "") > (t.runs?.[1]?.at ?? ""), "newest first");
});

test("toTaskView carries the schedule/at, enabled, next/last/status and runs", () => {
  const task = normalizeTaskConfig(
    base({
      name: "nightly",
      at: new Date(Date.now() + 60_000).toISOString(),
      schedule: undefined,
      lastRunAt: "2026-06-01T00:00:00.000Z",
      lastStatus: "started",
      runs: [{ at: "2026-06-01T00:00:00.000Z", status: "started" }],
    }),
  );
  const v = toTaskView(task);
  assert.equal(v.name, "nightly");
  assert.equal(v.enabled, true);
  assert.equal(v.at, task.at);
  assert.equal(v.schedule, "");
  assert.equal(v.next, task.at);
  assert.equal(v.last, "2026-06-01T00:00:00.000Z");
  assert.equal(v.lastStatus, "started");
  assert.equal(v.runs.length, 1);
});
