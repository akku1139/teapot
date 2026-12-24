import test from "node:test";
import assert from "node:assert/strict";
import { Agent } from "../src/agent/agent.ts";
import { readEvents } from "../src/log/events.ts";
import type { LlmResult } from "../src/agent/llm.ts";
import { useTempDirs } from "./helpers/tmp.ts";
import { waitFor } from "./helpers/wait-for.ts";
import { markPosixOnly } from "./helpers/posix-only.ts";

markPosixOnly("the fixture writes POSIX temp paths");

const dataOf = (e: { data?: unknown }) => (e.data ?? {}) as Record<string, unknown>;

type Internals = {
  messages: { role: string; content: string }[];
  status: string;
  compactPhase: string;
  compactRequested: boolean;
  compactedAtLen: number;
  stats: { compactions: number };
  consecutiveCompactFailures: number;
};

async function mkAgent(ws: string, sd: string, chatFn: (cfg: unknown, msgs: unknown, tools: unknown, signal?: AbortSignal) => Promise<LlmResult>) {
  const agent = new Agent({
    id: "ci",
    workspace: ws,
    sessionDir: sd,
    llm: { baseUrl: "http://x", apiKey: "k", model: "m" } as never,
    chatFn,
    contextTokenBudget: 500,
    autoContinue: false,
    llmRetryWaitsMs: [5_000, 5_000, 5_000],
  } as never) as Agent;
  await agent.init();
  const inner = agent as unknown as Internals;
  // enough history that force/truncation has a prefix to drop
  for (let i = 0; i < 6; i++) {
    inner.messages.push({ role: i % 2 === 0 ? "user" : "assistant", content: `message ${i} ${"x".repeat(120)}` });
  }
  return agent;
}

test("stopping during a compaction summarize aborts it at once and settles by dropping (#262)", async () => {
  await useTempDirs(["ci-a-", "ci-as-"], async ([ws, sd]) => {
    let calls = 0;
    const agent = await mkAgent(ws!, sd!, async (_cfg, _msgs, _tools, signal) => {
      calls++;
      if (calls === 1) {
        // the summarizing call: hang until the harness aborts it
        return await new Promise<never>((_resolve, reject) => {
          const abort = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
          if (signal?.aborted) abort();
          else signal?.addEventListener("abort", abort, { once: true });
        });
      }
      return { message: { role: "assistant", content: "ok" }, reasoning: undefined, usage: undefined };
    });
    const inner = agent as unknown as Internals;
    try {
      const p = agent.compactNow();
      await waitFor(() => inner.compactPhase === "summarizing" && calls === 1, {
        what: "the compaction to start summarizing",
        timeoutMs: 5_000,
      });
      const t0 = Date.now();
      agent.stop("interrupt");
      // a message sent right after the interrupt must not be counted as queued behind the compaction
      const pid = agent.enqueuePrompt("after interrupt", "user");
      assert.equal(agent.pendingAheadOf(pid), 0, "a message after stop is not queued behind a dead compaction");
      const r = await Promise.race([
        p,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("compactNow never settled after stop")), 2_000)),
      ]);
      assert.equal(r.queued, false, "the interrupted compaction settled instead of staying queued");
      assert.ok(Date.now() - t0 < 1_500, `stop must not wait for the summarizer (${Date.now() - t0}ms)`);
      assert.equal(inner.compactPhase, "", "compactPhase is cleared after an interrupt");
      assert.equal(inner.consecutiveCompactFailures, 0, "an operator interrupt is not a summarizer failure");
      const events = await readEvents(agent.log.filePath);
      assert.ok(
        events.some((e) => e.type === "system_note" && dataOf(e).event === "context-compaction-interrupted"),
        "the interruption is recorded",
      );
      const compact = events.find((e) => e.type === "compaction");
      assert.ok(compact, "the interrupted compaction still settles with a compaction event");
      assert.equal(dataOf(compact).mode, "truncate", "dropping-only is the fallback when the summary did not finish");
      assert.ok(Number(dataOf(compact).dropped) > 0, "the old prefix was dropped");
      assert.ok(
        !events.some((e) => e.type === "error" && /compaction summarize failed/.test(String(dataOf(e).message ?? ""))),
        "stopping is not logged as a summarize failure",
      );
      await waitFor(() => inner.status === "stopped", { what: "the stopped status after the interrupt", timeoutMs: 2_000 });

      // the prompt sent at the interrupt is delivered once the agent runs again
      agent.start("prompt");
      await waitFor(
        async () => {
          const ev = await readEvents(agent.log.filePath);
          return ev.some(
            (e) =>
              e.type === "system_note" &&
              dataOf(e).event === "prompt-delivered" &&
              dataOf(e).promptId === pid,
          );
        },
        { what: "the post-interrupt prompt to be delivered", timeoutMs: 5_000 },
      );
    } finally {
      agent.stop("done");
      await agent.dispose().catch(() => {});
    }
  });
});

test("stopping during a summarize retry wait cancels immediately instead of sleeping 5s (#262)", async () => {
  await useTempDirs(["ci-b-", "ci-bs-"], async ([ws, sd]) => {
    let calls = 0;
    const agent = await mkAgent(ws!, sd!, async () => {
      calls++;
      if (calls === 1) throw new Error("LLM API error: empty completion");
      return { message: { role: "assistant", content: "summary" }, reasoning: undefined, usage: undefined };
    });
    const inner = agent as unknown as Internals;
    try {
      const p = agent.compactNow();
      await waitFor(
        async () => {
          const ev = await readEvents(agent.log.filePath);
          return ev.some((e) => e.type === "system_note" && dataOf(e).event === "llm-retry" && dataOf(e).where === "summarize");
        },
        { what: "the summarize retry wait", timeoutMs: 5_000 },
      );
      const t0 = Date.now();
      agent.stop("interrupt");
      const r = await Promise.race([
        p,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("compactNow slept through stop")), 2_000)),
      ]);
      assert.equal(r.queued, false);
      assert.ok(Date.now() - t0 < 1_500, `stop woke the retry wait (${Date.now() - t0}ms)`);
      const events = await readEvents(agent.log.filePath);
      assert.ok(events.some((e) => e.type === "system_note" && dataOf(e).event === "context-compaction-interrupted"));
      assert.equal(dataOf(events.find((e) => e.type === "compaction") ?? {}).mode, "truncate");
      assert.equal(inner.consecutiveCompactFailures, 0);
    } finally {
      agent.stop("done");
      await agent.dispose().catch(() => {});
    }
  });
});

test("a compaction request that was only queued at a turn boundary is cancelled by stop (#262)", async () => {
  await useTempDirs(["ci-c-", "ci-cs-"], async ([ws, sd]) => {
    const agent = await mkAgent(ws!, sd!, async () => ({
      message: { role: "assistant", content: "ok" },
      reasoning: undefined,
      usage: undefined,
    }));
    const inner = agent as unknown as Internals;
    try {
      inner.status = "running"; // a turn in flight: /compact defers to its next boundary
      const r = await agent.compactNow();
      assert.equal(r.queued, true);
      assert.equal(inner.compactRequested, true);
      agent.stop("interrupt");
      assert.equal(inner.compactRequested, false, "stop cancels the queued compaction request");
      const pid = agent.enqueuePrompt("after stop", "user");
      assert.equal(agent.pendingAheadOf(pid), 0, "a message after stop is not queued behind a cancelled compaction");
    } finally {
      agent.stop("done");
      await agent.dispose().catch(() => {});
    }
  });
});
