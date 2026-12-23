/**
 * A transient summarize failure is retried; a persistent one is not (#324, #150).
 *
 * #324: compaction summarize failed on "LLM API error: empty completion" and
 * "Request timed out." — single transient provider failures that fell straight to the truncate
 * fallback. summarize() retries those (bounded), while the #150 circuit breaker still counts a
 * persistent failure once per pass (see compaction-circuit-breaker.test.ts).
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { Agent } from "../src/agent/agent.ts";
import { readEvents } from "../src/log/events.ts";
import { isSummarizerRequest } from "./helpers/summarizer-request.ts";
import { mkdtempInRootSync } from "./helpers/tmp-root.ts";

test("the summarizer retries a transient empty completion / timeout before succeeding (#324)", async () => {
  const ws = mkdtempInRootSync("st-");
  const sd = mkdtempInRootSync("sts-");
  let summarizerCalls = 0;
  let n = 0;
  const a = new Agent({
    id: "t",
    workspace: ws,
    sessionDir: sd,
    llm: { baseUrl: "http://x", apiKey: "k", model: "m" } as never,
    chatFn: async (_c: unknown, m: unknown) => {
      if (isSummarizerRequest(m)) {
        summarizerCalls++;
        if (summarizerCalls === 1) throw new Error("LLM API error: empty completion");
        if (summarizerCalls === 2) throw new Error("Request timed out.");
        return { message: { role: "assistant" as const, content: "## Current work\n- recovered summary" } };
      }
      n++;
      return {
        message: {
          role: "assistant" as const,
          content: "w",
          tool_calls: [
            {
              id: `t${n}`,
              type: "function" as const,
              function: { name: "write_file", arguments: JSON.stringify({ path: `g${n}.txt`, content: "e".repeat(300) }) },
            },
          ],
        },
      };
    },
    llmRetryWaitsMs: [0, 0],
    contextTokenBudget: 3000,
    autoContinue: false,
  } as never) as Agent;
  await a.init();
  try {
    for (let i = 0; i < 3; i++) {
      a.enqueuePrompt(`go ${i} ${"y".repeat(8000)}`);
      a.start("t");
      await a.settled();
    }
    assert.ok(summarizerCalls >= 3, `the transient failures must be retried to a success, got ${summarizerCalls} summarize calls`);
    const notes = (await readEvents(a.log.filePath))
      .filter((e) => e.type === "system_note")
      .map((e) => e.data as Record<string, unknown>);
    const compacted = notes.filter((d) => d.event === "context-compacted");
    assert.ok(
      compacted.some((d) => Number(d.summarized ?? 0) > 0),
      "the summarize must SUCCEED after the retry (summarized > 0), not fall back to truncation",
    );
  } finally {
    a.stop("done");
    await a.settled().catch(() => {});
  }
});
