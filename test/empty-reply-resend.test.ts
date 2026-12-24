import assert from "node:assert/strict";
import test from "node:test";
import { useTempDirs } from "./helpers/tmp.ts";
import { readEvents } from "../src/log/events.ts";
import { Agent } from "../src/agent/agent.ts";
import type { LlmResult } from "../src/agent/llm.ts";
import { markPosixOnly } from "./helpers/posix-only.ts";

markPosixOnly("background bash starts a POSIX shell");

const dataOf = (e: { data?: unknown }) => (e.data ?? {}) as Record<string, unknown>;
const tc = (id: string, name: string, args: unknown = {}) => ({
  id,
  type: "function" as const,
  function: { name, arguments: JSON.stringify(args) },
});
const reply = (content: string, calls?: ReturnType<typeof tc>[]): LlmResult => ({
  message: { role: "assistant", content, ...(calls ? { tool_calls: calls } : {}) },
});

async function runAgent(
  chatFn: (cfg: unknown, messages: unknown) => Promise<LlmResult>,
  opts: Record<string, unknown> = {},
): Promise<{ agent: Agent; events: Awaited<ReturnType<typeof readEvents>>; requests: unknown[] }> {
  let out: { agent: Agent; events: Awaited<ReturnType<typeof readEvents>>; requests: unknown[] } | undefined;
  await useTempDirs(["er-a-", "er-as-"], async ([ws, sd]) => {
    const requests: unknown[] = [];
    const agent = new Agent({
      id: "er",
      workspace: ws!,
      sessionDir: sd!,
      llm: { baseUrl: "http://x", apiKey: "k", model: "m" } as never,
      chatFn: async (cfg: unknown, messages: unknown): Promise<LlmResult> => {
        requests.push(JSON.parse(JSON.stringify(messages)));
        return chatFn(cfg, messages);
      },
      autoContinue: false,
      llmRetryWaitsMs: [0, 0, 0],
      ...opts,
    } as never) as InstanceType<typeof Agent>;
    await agent.init();
    agent.enqueuePrompt("go", "user");
    agent.start("t");
    await agent.settled();
    out = { agent, events: await readEvents(agent.log.filePath), requests };
    await agent.dispose();
  });
  return out!;
}

test("a blank reply after a tool call resends the SAME context instead of logging it or nudging (#318)", async () => {
  for (const blank of ["", "   ", "(no content)"]) {
    let calls = 0;
    const { events, requests } = await runAgent(async () => {
      calls += 1;
      if (calls === 1) return reply("", [tc("c1", "get_todo")]);
      if (calls === 2) return reply(blank);
      return reply("done");
    });
    assert.equal(calls, 3, `the blank reply (${JSON.stringify(blank)}) must be retried once and then succeed`);
    assert.deepEqual(
      requests[2],
      requests[1],
      "the resend must carry the EXACT same context — the empty assistant turn is not appended to history",
    );
    assert.ok(
      events.some((e) => e.type === "system_note" && dataOf(e).event === "llm-retry" && dataOf(e).where === "empty-reply"),
      "the resend is recorded as an empty-reply llm-retry",
    );
    const assistants = events.filter((e) => e.type === "message" && dataOf(e).role === "assistant");
    assert.equal(assistants.length, 2, `tool-call turn + 'done' only (${JSON.stringify(assistants.map((e) => dataOf(e).content))})`);
    assert.ok(
      !events.some((e) => e.type === "prompt" && dataOf(e).source === "harness"),
      "a context resend adds NO harness prompt (unlike the #215 report nudge)",
    );
    assert.ok(
      !events.some((e) => e.type === "system_note" && dataOf(e).event === "auto-continue-after-progress"),
      "this is not the reported-stops path",
    );
    if (blank === "(no content)") {
      assert.ok(
        !JSON.stringify(events).includes("(no content)"),
        "a placeholder blank reply must never reach the log",
      );
    }
  }
});

test("a blank reply is NOT retried when the round called no eligible tool (#318)", async () => {
  // no tool at all → the empty reply is not the "after a tool call" case
  const noTool = await runAgent(async () => reply("   "));
  assert.equal(noTool.requests.length, 1, "an empty reply in a plain turn is not resent");
  assert.ok(
    !noTool.events.some((e) => e.type === "system_note" && dataOf(e).where === "empty-reply"),
    "no empty-reply resend without a tool call",
  );

  // finish / ask_operator are excluded: finish ends the round; ask_operator parks it
  let finishCalls = 0;
  const fin = await runAgent(async () => {
    finishCalls++;
    return reply("", [tc("f1", "finish", { goalComplete: true, summary: "done" })]);
  });
  assert.equal(finishCalls, 1, "finish must end the round, not resend");
  assert.ok(!fin.events.some((e) => e.type === "system_note" && dataOf(e).where === "empty-reply"));

  let askCalls = 0;
  const ask = await runAgent(async () => {
    askCalls++;
    return reply("", [tc("q1", "ask_operator", { question: "which?", options: ["a", "b"] })]);
  });
  assert.equal(askCalls, 1, "ask_operator must park the loop, not resend");
  assert.ok(!ask.events.some((e) => e.type === "system_note" && dataOf(e).where === "empty-reply"));

  // background bash is excluded: the round hands off to the job instead of being an empty tool turn
  let bgCalls = 0;
  const bg = await runAgent(async () => {
    bgCalls++;
    if (bgCalls === 1) return reply("", [tc("b1", "bash", { command: "true", background: true })]);
    return reply("   ");
  }, { bgStartupMs: 2_000 });
  assert.equal(bgCalls, 2, "after a background bash call, a blank reply must not be resent");
  assert.ok(!bg.events.some((e) => e.type === "system_note" && dataOf(e).where === "empty-reply"));
});

test("a visible reply after the tool call stops normally with no resend", async () => {
  let calls = 0;
  const { events } = await runAgent(async () => {
    calls++;
    if (calls === 1) return reply("", [tc("c1", "get_todo")]);
    return reply("all done");
  });
  assert.equal(calls, 2);
  assert.ok(!events.some((e) => e.type === "system_note" && dataOf(e).where === "empty-reply"));
});

test("empty-reply resends are bounded: three retries, then the round stops with a note (#318)", async () => {
  let calls = 0;
  const { events } = await runAgent(async () => {
    calls++;
    if (calls === 1) return reply("", [tc("c1", "get_todo")]);
    return reply("   ");
  });
  assert.equal(calls, 5, "one tool turn + 3 resends + the final stalled attempt");
  const retries = events.filter((e) => e.type === "system_note" && dataOf(e).event === "llm-retry" && dataOf(e).where === "empty-reply");
  assert.equal(retries.length, 3, "three empty-reply resends");
  assert.ok(
    events.some((e) => e.type === "system_note" && dataOf(e).event === "empty-reply-stalled"),
    "after the bound the loop records why it stopped resending",
  );
});
