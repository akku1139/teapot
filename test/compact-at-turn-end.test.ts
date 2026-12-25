import { test } from "node:test";
import assert from "node:assert/strict";
import { Agent } from "../src/agent/agent.ts";
import type { LlmResult } from "../src/agent/llm.ts";
import { useTempDirs } from "./helpers/tmp.ts";

const reply = (content: string): LlmResult => ({ message: { role: "assistant" as const, content } });
const history = (n = 32) =>
  Array.from({ length: n }, (_, i) => ({
    role: (i % 2 ? "assistant" : "user") as "assistant" | "user",
    content: `filler message ${i} — compact me`,
  }));

test("a compact requested during the final generation runs when the turn ends", async () => {
  await useTempDirs(["cte-", "ctes-"], async ([ws, sd]) => {
    let calls = 0;
    let requested = false;
    let queuedAnswer: { ran?: boolean; queued?: boolean } | undefined;
    const a = new Agent({
      id: "cte",
      workspace: ws!,
      sessionDir: sd!,
      llm: { baseUrl: "http://x", apiKey: "k", model: "m" } as never,
      autoContinue: false,
      chatFn: async (): Promise<LlmResult> => {
        calls++;
        if (calls === 1) {
          requested = true;
          queuedAnswer = await a.compactNow();
          return reply("done");
        }
        return reply("compact summary");
      },
    } as never) as Agent;

    try {
      await a.init();
      (a as unknown as { messages: unknown[] }).messages = history();
      a.start("go");

      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        const compactions = (a as unknown as { stats: { compactions: number } }).stats.compactions;
        if (compactions > 0) break;
        await new Promise((r) => setTimeout(r, 25));
      }

      const internals = a as unknown as {
        compactRequested: boolean;
        stats: { compactions: number };
      };
      assert.deepEqual(queuedAnswer, { ran: false, queued: true }, "the in-flight generation defers compaction");
      assert.equal(requested, true);
      assert.equal(internals.compactRequested, false, "the turn-end drain consumes the pending request");
      assert.ok(internals.stats.compactions > 0, "queued compaction must run without another user prompt");
      assert.ok(calls >= 2, "the summarizer call ran after the final assistant response");
    } finally {
      a.stop();
      await a.dispose().catch(() => {});
    }
  });
});
