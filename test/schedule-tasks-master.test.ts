import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { Master } from "../src/master.ts";
import { buildApp } from "../src/server/api.ts";
import { useTempDir } from "./helpers/tmp.ts";
import type { LlmResult } from "../src/agent/llm.ts";

const LLM = { baseUrl: "http://x", apiKey: "k", model: "m" };
const okReply = async (): Promise<LlmResult> => ({ message: { role: "assistant", content: "ok" } });

async function mkMaster(dir: string, tasks?: unknown[]): Promise<{ m: Master; ws: string }> {
  const ws = path.join(dir, "ws");
  mkdirSync(ws, { recursive: true });
  const m = new Master(
    {
      port: 0,
      dataDir: dir,
      llm: LLM,
      providers: {},
      agents: [{ id: "a1", workspace: ws, provider: "p", session: "a1", chatFn: okReply }],
      ...(tasks ? { tasks } : {}),
    } as never,
    path.join(dir, "config.json"),
  );
  await m.addAgent({ id: "a1", workspace: ws, session: "a1", chatFn: okReply } as never);
  return { m, ws };
}

test("task CRUD validates, persists and lists one-shot/recurring shapes (#327)", async () => {
  await useTempDir("st-crud-", async (dir) => {
    const { m } = await mkMaster(dir);
    try {
      const created = m.createTask(
        { name: "Morning Report!", schedule: "every 30m", prompt: "check the queue", forked: true },
        "a1",
      );
      assert.equal(created.id, "morning-report", "id is slugged from the name when omitted");
      assert.equal(created.name, "Morning Report!");
      assert.equal(created.agent, "a1", "agent defaults to the calling agent");
      assert.equal(created.schedule, "every 30m");
      assert.equal(created.enabled, true);
      assert.equal(created.forked, true);
      assert.ok(created.next, "recurring enabled task has a next run");
      assert.deepEqual(m.tasksView().map((t) => t.id), ["morning-report"]);

      const updated = m.updateTask(created.id, { prompt: "check twice", schedule: "0 9 * * 1-5" });
      assert.equal(updated.prompt, "check twice");
      assert.equal(updated.schedule, "0 9 * * 1-5");

      const paused = m.updateTask(created.id, { enabled: false });
      assert.equal(paused.enabled, false);
      assert.equal(paused.next, null, "paused tasks have no next run");
      assert.equal(m.tasksView(false).length, 0, "list can exclude disabled tasks");
      assert.equal(m.tasksView(true).length, 1);

      const future = new Date(Date.now() + 3_600_000).toISOString();
      const oneShot = m.updateTask(created.id, { at: future });
      assert.equal(oneShot.at, future);
      assert.equal(oneShot.schedule, "", "setting at replaces the recurring schedule");
      m.updateTask(created.id, { enabled: true, schedule: "every 15m" });
      const back = m.tasksView().find((t) => t.id === created.id)!;
      assert.equal(back.at, null, "setting schedule clears at");
      assert.equal(back.schedule, "every 15m");

      assert.throws(() => m.createTask({ schedule: "every 5m", prompt: "x" }, "nope"), /unknown agent/);
      assert.throws(() => m.createTask({ schedule: "every 5m", at: future, prompt: "x" }, "a1"), /not both/);
      assert.throws(() => m.createTask({ schedule: "nope", prompt: "x" }, "a1"), /bad schedule/);
      assert.throws(() => m.createTask({ schedule: "every 5m", prompt: " " }, "a1"), /prompt is required/);
      assert.throws(() => m.createTask({ at: new Date(Date.now() - 1000).toISOString(), prompt: "x" }, "a1"), /future/);
      assert.throws(() => m.updateTask("missing", { enabled: false }), /not found/);

      const persisted = JSON.parse(readFileSync(path.join(dir, "config.json"), "utf8")) as {
        tasks?: { id: string; prompt: string; enabled?: boolean }[];
      };
      const saved = persisted.tasks?.find((t) => t.id === created.id);
      assert.equal(saved?.prompt, "check twice");
      assert.equal(saved?.enabled, true);

      assert.equal(m.removeTask(created.id), true);
      assert.equal(m.removeTask(created.id), false);
      assert.deepEqual(m.tasksView(), []);
    } finally {
      await m.stopAllAgents(100).catch(() => {});
    }
  });
});

test("runTaskNow dispatches to the target agent and records history", async () => {
  await useTempDir("st-run-", async (dir) => {
    const { m } = await mkMaster(dir);
    try {
      const created = m.createTask({ id: "r1", schedule: "every 30m", prompt: "run-now prompt", enabled: false }, "a1");
      const agent = m.agents.get("a1")!;
      const r = await m.runTaskNow(created.id);
      assert.equal(r.ok, true, `manual run must work even when paused (${r.error})`);
      assert.equal(r.task?.lastStatus, "started");
      assert.equal(r.task?.runs[0]?.status, "started");
      assert.equal(r.task?.runs[0]?.detail, "run now");
      assert.equal(r.task?.enabled, false, "run now does not re-enable a paused task");
      assert.equal(m.taskHistory(created.id, 5)[0]?.status, "started");
      await agent.settled().catch(() => {});
      assert.ok(
        agent.exportMessages().some((msg) => String(msg.content ?? "").includes("run-now prompt")),
        "the task prompt reached the agent's conversation",
      );

      const missing = await m.runTaskNow("nope");
      assert.equal(missing.ok, false);
      assert.match(missing.error ?? "", /not found/);
    } finally {
      await await m.stopAllAgents(100).catch(() => {});
    }
  });
});

test("tick fires a cron task once per minute, one-shot within grace, and marks late one-shots missed", async () => {
  await useTempDir("st-tick-", async (dir) => {
    const { m } = await mkMaster(dir);
    try {
      m.updateConfig({
        tasks: [
          { id: "every-min", name: "every", agent: "a1", schedule: "* * * * *", prompt: "tick!" },
          { id: "due-now", agent: "a1", at: new Date(Date.now() - 5_000).toISOString(), prompt: "one shot" },
          { id: "late", agent: "a1", at: new Date(Date.now() - 120_000).toISOString(), prompt: "missed shot" },
          { id: "paused", agent: "a1", schedule: "* * * * *", prompt: "do not fire", enabled: false },
          { id: "bad-agent", agent: "ghost", schedule: "* * * * *", prompt: "nobody" },
        ],
      });
      const tick = () => (m as unknown as { tick(): void }).tick();
      tick();
      await new Promise((r) => setTimeout(r, 120));
      tick(); // same minute: the every-minute task must not fire twice

      const view = (id: string) => m.tasksView().find((t) => t.id === id)!;
      assert.equal(view("every-min").runs.length, 1, "one fire per minute");
      assert.equal(view("every-min").lastStatus, "started");
      assert.equal(view("due-now").enabled, false, "a one-shot disables itself after firing");
      assert.equal(view("due-now").runs.length, 1);
      assert.equal(view("due-now").runs[0]?.status, "started");
      assert.equal(view("late").enabled, false, "a one-shot past its grace is consumed without running");
      assert.equal(view("late").runs[0]?.status, "missed");
      assert.equal(view("paused").runs.length, 0, "paused tasks do not fire");
      assert.equal(view("bad-agent").lastStatus, "error", "an unknown agent is recorded, not thrown");
      assert.match(view("bad-agent").runs[0]?.detail ?? "", /unknown agent/);
      const agentMessages = m.agents.get("a1")!.exportMessages().map((x) => String(x.content ?? "")).join("\n");
      assert.ok(agentMessages.includes("tick!"), "the cron prompt reached the agent");
      assert.ok(agentMessages.includes("one shot"));
      assert.ok(!agentMessages.includes("missed shot"), "a missed one-shot is not dispatched");
    } finally {
      await await m.stopAllAgents(100).catch(() => {});
    }
  });
});

test("one invalid task is skipped without dropping the valid ones (#327)", async () => {
  await useTempDir("st-bad-", async (dir) => {
    const { m } = await mkMaster(dir);
    try {
      m.updateConfig({
        tasks: [
          { id: "bad", agent: "a1", schedule: "not a cron", prompt: "x" },
          { id: "good", agent: "a1", schedule: "every 10m", prompt: "keep me" },
        ],
      });
      assert.deepEqual(m.tasksView().map((t) => t.id), ["good"], "the bad task does not take the good one down");
      assert.ok(
        (m.config.tasks ?? []).some((t) => t.id === "bad"),
        "the invalid task stays in config for the operator to fix instead of being silently deleted",
      );
    } finally {
      await m.stopAllAgents(100).catch(() => {});
    }
  });
});

test("task API: create, list, update, pause, run, history, delete (#327)", async () => {
  await useTempDir("st-api-", async (dir) => {
    const { m } = await mkMaster(dir);
    const app = buildApp(m);
    try {
      const post = await app.request("/api/tasks", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "API task", agent: "a1", schedule: "every 20m", prompt: "from api" }),
      });
      assert.equal(post.status, 200, await post.clone().text());
      const created = ((await post.json()) as { task: { id: string; agent: string; next: string | null } }).task;
      assert.equal(created.id, "api-task");
      assert.equal(created.agent, "a1");
      assert.ok(created.next);

      const list = (await (await app.request("/api/tasks")).json()) as { tasks: { id: string }[] };
      assert.ok(list.tasks.some((t) => t.id === "api-task"));

      const patch = await app.request("/api/tasks/api-task", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled: false, prompt: "paused from api" }),
      });
      assert.equal(patch.status, 200);
      const patched = ((await patch.json()) as { task: { enabled: boolean; prompt: string; next: string | null } }).task;
      assert.equal(patched.enabled, false);
      assert.equal(patched.prompt, "paused from api");
      assert.equal(patched.next, null);

      const run = await app.request("/api/tasks/api-task/run", { method: "POST" });
      assert.equal(run.status, 200, await run.clone().text());
      const ran = ((await run.json()) as { ok: boolean; task: { lastStatus: string } }).task;
      assert.equal(ran.lastStatus, "started");

      const hist = (await (await app.request("/api/tasks/api-task/history?limit=5")).json()) as {
        runs: { status: string }[];
      };
      assert.equal(hist.runs[0]?.status, "started");

      const bad = await app.request("/api/tasks", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ agent: "a1", schedule: "nope", prompt: "x" }),
      });
      assert.equal(bad.status, 400, "validation errors are 400 with a message");
      assert.match(((await bad.json()) as { error: string }).error, /bad schedule/);

      const del = await app.request("/api/tasks/api-task", { method: "DELETE" });
      assert.equal(del.status, 200);
      assert.equal((await app.request("/api/tasks/api-task", { method: "DELETE" })).status, 404);
      assert.equal((await app.request("/api/tasks/api-task/run", { method: "POST" })).status, 404);
    } finally {
      await await m.stopAllAgents(100).catch(() => {});
    }
  });
});
