import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Agent } from "../src/agent/agent.ts";
import type { SessionActivity } from "../src/agent/agent.ts";
import type { LlmResult } from "../src/agent/llm.ts";
import { Master } from "../src/master.ts";
import { useTempDir, useTempDirs } from "./helpers/tmp.ts";
import { waitFor } from "./helpers/wait-for.ts";
import { markPosixOnly } from "./helpers/posix-only.ts";

markPosixOnly("sleeps in a shell are not involved; the agent fixture writes POSIX temp paths");

const finishReply = (): LlmResult => ({
  message: {
    role: "assistant",
    content: "",
    tool_calls: [
      { id: "c1", type: "function", function: { name: "finish", arguments: '{"goalComplete":true,"summary":"done"}' } },
    ],
  },
});

const clocks = (a: Agent) =>
  a.snapshot() as unknown as { runSinceMs: number | null; lastIdleAtMs: number | null; status: string };

test("a run sets runSinceMs and finishing records lastIdleAtMs; a retry wait is still the same run", async () => {
  await useTempDirs(["clk-a-", "clk-as-"], async ([ws, sd]) => {
    let stored: SessionActivity | undefined;
    const seen: SessionActivity[] = [];
    let calls = 0;
    let release!: () => void;
    const blocked = new Promise<void>((r) => {
      release = r;
    });
    const a = new Agent({
      id: "c",
      workspace: ws!,
      sessionDir: sd!,
      llm: { baseUrl: "http://x", apiKey: "k", model: "m" } as never,
      chatFn: async () => {
        calls++;
        if (calls === 1) {
          await blocked;
          return finishReply();
        }
        return finishReply();
      },
      sessionActivityOf: () => stored,
      onSessionActivity: (_sid: string, act: SessionActivity) => {
        stored = act;
        seen.push(act);
      },
      autoContinue: false,
      continueDelayMs: 5,
    } as never) as InstanceType<typeof Agent>;
    await a.init();
    a.enqueuePrompt("go");
    a.start("t");
    await waitFor(() => clocks(a).status === "running", { what: "the agent to start running" });
    const live = clocks(a);
    assert.equal(typeof live.runSinceMs, "number", "a running session must carry runSinceMs");
    assert.equal(live.lastIdleAtMs, null, "no idle time yet while the first run is in flight");
    release();
    await waitFor(() => clocks(a).status === "idle", { what: "the run to finish and idle" });
    const end = clocks(a);
    assert.equal(end.runSinceMs, null, "the run ended: runSinceMs is cleared");
    assert.equal(typeof end.lastIdleAtMs, "number", "and lastIdleAtMs records when it ended");
    assert.ok((end.lastIdleAtMs ?? 0) >= (live.runSinceMs ?? 0));
    assert.ok(seen.some((s) => s.runSinceMs !== null), "the start clock was published");
    await a.dispose();
  });
});

test("a retry wait does not clear runSinceMs or move lastIdleAtMs", async () => {
  await useTempDirs(["clk-b-", "clk-bs-"], async ([ws, sd]) => {
    let stored: SessionActivity | undefined;
    const seen: SessionActivity[] = [];
    let calls = 0;
    const a = new Agent({
      id: "c",
      workspace: ws!,
      sessionDir: sd!,
      llm: { baseUrl: "http://x", apiKey: "k", model: "m" } as never,
      chatFn: async () => {
        calls++;
        if (calls <= 4) throw new Error("LLM API error 503: upstream unavailable");
        return finishReply();
      },
      llmRetryWaitsMs: [1, 1, 1],
      onError: "retry",
      retryDelayMs: 5,
      sessionActivityOf: () => stored,
      onSessionActivity: (_sid: string, act: SessionActivity) => {
        stored = act;
        seen.push(act);
      },
      autoContinue: false,
      continueDelayMs: 5,
    } as never) as InstanceType<typeof Agent>;
    await a.init();
    a.enqueuePrompt("go");
    a.start("t");
    await waitFor(() => clocks(a).status === "idle" && clocks(a).lastIdleAtMs !== null, {
      what: "the retried run to finish",
      timeoutMs: 15_000,
    });
    const publishedWhileRunning = seen.filter((s) => s.runSinceMs !== null);
    assert.equal(publishedWhileRunning.length, 1, `the run must start once, not once per retry: ${JSON.stringify(seen)}`);
    assert.ok(seen.some((s) => s.runSinceMs === null && s.lastIdleAtMs !== null), "only the real end publishes lastIdle");
    await a.dispose();
  });
});

test("reloading a session's log (session loaded) keeps its lastIdleAtMs and never starts a run", async () => {
  await useTempDirs(["clk-c-", "clk-cs-"], async ([ws, sd]) => {
    let stored: SessionActivity | undefined;
    const first = new Agent({
      id: "c",
      workspace: ws!,
      sessionDir: sd!,
      llm: { baseUrl: "http://x", apiKey: "k", model: "m" } as never,
      chatFn: async () => finishReply(),
      sessionActivityOf: () => stored,
      onSessionActivity: (_sid: string, act: SessionActivity) => {
        stored = act;
      },
      autoContinue: false,
      continueDelayMs: 5,
    } as never) as InstanceType<typeof Agent>;
    await first.init();
    first.enqueuePrompt("go");
    first.start("t");
    await waitFor(() => clocks(first).status === "idle" && clocks(first).lastIdleAtMs !== null, {
      what: "the first run to finish",
    });
    const end = clocks(first);
    await first.dispose();

    let secondStored: SessionActivity | undefined = stored;
    const published: SessionActivity[] = [];
    const second = new Agent({
      id: "c",
      workspace: ws!,
      sessionDir: sd!,
      llm: { baseUrl: "http://x", apiKey: "k", model: "m" } as never,
      chatFn: async () => finishReply(),
      sessionActivityOf: () => secondStored,
      onSessionActivity: (_sid: string, act: SessionActivity) => {
        secondStored = act;
        published.push(act);
      },
      autoContinue: false,
      continueDelayMs: 5,
    } as never) as InstanceType<typeof Agent>;
    // even before the log is read, the snapshot answers from the stored map
    assert.equal(clocks(second).lastIdleAtMs, end.lastIdleAtMs);
    assert.equal(clocks(second).runSinceMs, null);
    const beforeLoad = Date.now();
    await second.init();
    await second.load();
    const loaded = clocks(second);
    assert.equal(loaded.runSinceMs, null, "a session loaded is not a run");
    assert.ok(
      loaded.lastIdleAtMs !== null && loaded.lastIdleAtMs <= beforeLoad,
      `session loaded must not bump lastIdleAtMs past the load time (${loaded.lastIdleAtMs} vs beforeLoad ${beforeLoad})`,
    );
    assert.ok(
      Math.abs((loaded.lastIdleAtMs ?? 0) - (end.lastIdleAtMs ?? 0)) <= 1_000,
      `the restored clock is the logged end transition, not the load (${loaded.lastIdleAtMs} vs ${end.lastIdleAtMs})`,
    );
    await second.dispose();
  });
});

test("a session without stored clocks restores them from its logged state transitions", async () => {
  await useTempDirs(["clk-d-", "clk-ds-"], async ([ws, sd]) => {
    const first = new Agent({
      id: "c",
      workspace: ws!,
      sessionDir: sd!,
      llm: { baseUrl: "http://x", apiKey: "k", model: "m" } as never,
      chatFn: async () => finishReply(),
      autoContinue: false,
      continueDelayMs: 5,
    } as never) as InstanceType<typeof Agent>;
    await first.init();
    first.enqueuePrompt("go");
    first.start("t");
    await waitFor(() => clocks(first).status === "idle" && clocks(first).lastIdleAtMs !== null, {
      what: "the run to finish",
    });
    const ended = clocks(first).lastIdleAtMs!;
    await first.dispose();

    const restored: SessionActivity[] = [];
    const second = new Agent({
      id: "c",
      workspace: ws!,
      sessionDir: sd!,
      llm: { baseUrl: "http://x", apiKey: "k", model: "m" } as never,
      chatFn: async () => finishReply(),
      onSessionActivity: (_sid: string, act: SessionActivity) => restored.push(act),
      autoContinue: false,
      continueDelayMs: 5,
    } as never) as InstanceType<typeof Agent>;
    await second.init();
    await second.load();
    const after = clocks(second);
    assert.equal(after.runSinceMs, null, "no active run survives a restart");
    assert.ok(typeof after.lastIdleAtMs === "number", "lastIdleAtMs is rebuilt from the log");
    assert.ok(Math.abs(after.lastIdleAtMs! - ended) < 2_000, `restored ${after.lastIdleAtMs} vs live end ${ended}`);
    assert.ok(
      restored.some((s) => s.runSinceMs === null && s.lastIdleAtMs === after.lastIdleAtMs),
      "the restored clocks are written back so /api/sessions sees them",
    );
    await second.dispose();
  });
});

test("Master keeps the session clocks in config.json and exposes them through /api/sessions", async () => {
  await useTempDir("clk-e-", async (dir) => {
    const configPath = path.join(dir, "config.json");
    const workspace = path.join(dir, "ws");
    mkdirSync(workspace, { recursive: true });
    writeFileSync(
      configPath,
      JSON.stringify({
        port: 0,
        dataDir: dir,
        llm: { baseUrl: "http://x", apiKey: "k", model: "m" },
        providers: {},
        agents: [{ id: "a", workspace }],
      }),
    );
    const master = new Master(JSON.parse(readFileSync(configPath, "utf8")), configPath);
    await master.start();
    const agent = master.agents.get("a")!;
    const setStatus = (agent as unknown as { setStatus(s: string, r?: string): void }).setStatus.bind(agent);
    const sessionId = (agent as unknown as { currentSession: string }).currentSession;
    setStatus("running");
    const live = master.allSessions().find((s) => s.id === sessionId);
    assert.ok(live && typeof live.runSinceMs === "number", "a running session exposes runSinceMs through allSessions");
    setStatus("idle");
    const idle = master.allSessions().find((s) => s.id === sessionId);
    assert.equal(idle?.runSinceMs, null);
    assert.ok(typeof idle?.lastIdleAtMs === "number");
    const persisted = JSON.parse(readFileSync(configPath, "utf8")) as { sessionActivity?: Record<string, SessionActivity> };
    assert.equal(persisted.sessionActivity?.[sessionId]?.lastIdleAtMs, idle?.lastIdleAtMs, "config.json holds the clocks");
    agent.stop("done");
    await agent.settled().catch(() => {});
  });
});
