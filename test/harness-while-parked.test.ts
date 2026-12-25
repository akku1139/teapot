/**
 * A parked question must not be unparked by harness/scheduler traffic (#278).
 *
 * ask_operator parks the loop with awaitingUser. A sub-agent finishing or a scheduled task then
 * calls start(), which used to clear awaitingUser unconditionally and resume the parked turn, and
 * harness prompts landed in pendingPrompts (a queued row on the client) while the operator was
 * still deciding.
 *
 * Fix: non-user prompts arriving while awaitingUser are HELD (not queued, not logged) and start()
 * unparks only when a queued USER prompt is behind it. The held messages are released after the
 * operator's answer is queued, preserving order.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { useTempDirs } from "./helpers/tmp.ts";
import { Agent } from "../src/agent/agent.ts";
import { readEvents } from "../src/log/events.ts";

test("harness traffic while parked on ask_operator neither unparks nor shows; held until the answer", async () => {
  await useTempDirs(["hp-", "hpb-"], async ([ws, sd]) => {
    let calls = 0;
    let lastMessages: { role: string; content?: string }[] = [];
    const agent = new Agent({
      id: "hp",
      workspace: ws!,
      sessionDir: sd!,
      autoContinue: false,
      continueDelayMs: 5,
      llm: { baseUrl: "http://x", apiKey: "k", model: "m" } as never,
      chatFn: async (_cfg: unknown, messages: { role: string; content?: string }[]) => {
        calls += 1;
        lastMessages = messages;
        if (calls === 1) {
          return {
            message: {
              role: "assistant" as const,
              content: "",
              tool_calls: [
                {
                  id: "q1",
                  type: "function" as const,
                  function: { name: "ask_operator", arguments: JSON.stringify({ question: "A or B?" }) },
                },
              ],
            },
          };
        }
        return { message: { role: "assistant" as const, content: "done" } };
      },
    } as never) as InstanceType<typeof Agent>;

    const poll = async (cond: () => Promise<boolean>, what: string) => {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        if (await cond()) return;
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.fail(`timed out waiting for: ${what}`);
    };
    const prompts = async (source: string) =>
      (await readEvents(`${sd}/chat.jsonl`)).filter(
        (e) => e.type === "prompt" && String((e.data as { source?: string }).source ?? "") === source,
      );

    try {
      await agent.init();
      agent.enqueuePrompt("go", "user");
      agent.start("t");
      await poll(async () => (await readEvents(`${sd}/chat.jsonl`)).some((e) => e.type === "question"), "the question to be recorded");
      const parkedCalls = calls;
      assert.equal((agent as unknown as { awaitingUser: boolean }).awaitingUser, true, "parked on the question");

      // A sub-agent finishing (or cron) fires enqueuePrompt(harness) + start() while parked.
      agent.enqueuePrompt("[harness] Sub-agent c1 finished", "harness");
      agent.start("sub-agent finished");
      // time passing is the assertion: nothing may happen while parked
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(calls, parkedCalls, "a harness start must NOT resume the parked agent");
      assert.equal((agent as unknown as { awaitingUser: boolean }).awaitingUser, true, "still parked");
      assert.notEqual((agent as unknown as { status: string }).status, "running", "the loop must not be running");
      assert.equal((await prompts("harness")).length, 0, "the held harness prompt is invisible: no prompt row while parked");

      // The operator answers -> this DOES unpark, and the held report is released after it
      agent.enqueuePrompt("answer: A", "user");
      agent.start("prompt");
      await poll(async () => calls > parkedCalls, "the agent to resume for the operator's answer");
      assert.equal((agent as unknown as { awaitingUser: boolean }).awaitingUser, false, "the operator answer unparks");
      await poll(async () => (await prompts("harness")).length > 0, "the held harness prompt to be released after the answer");
      const textOf = (m: { role: string; content?: string }) => String(m.content ?? "");
      const answerAt = lastMessages.findIndex((m) => textOf(m).includes("answer: A"));
      const reportAt = lastMessages.findIndex((m) => textOf(m).includes("Sub-agent c1 finished"));
      assert.ok(answerAt >= 0, "the operator's answer reached the model");
      assert.ok(reportAt >= 0, "the held harness report was released to the model");
      assert.ok(answerAt < reportAt, "the answer is delivered before the released harness report");
    } finally {
      await agent.dispose();
    }
  });
});

test("a stream-cut recovery does not inject a nudge after ask_operator parks (#278)", async () => {
  await useTempDirs(["hd-", "hdb-"], async ([ws, sd]) => {
    let calls = 0;
    const agent = new Agent({
      id: "hd",
      workspace: ws!,
      sessionDir: sd!,
      autoContinue: false,
      continueDelayMs: 5,
      llm: { baseUrl: "http://x", apiKey: "k", model: "m" } as never,
      chatFn: async () => {
        calls += 1;
        if (calls === 1) {
          return {
            message: {
              role: "assistant" as const,
              content: "",
              tool_calls: [
                {
                  id: "q1",
                  type: "function" as const,
                  function: { name: "ask_operator", arguments: JSON.stringify({ question: "A or B?" }) },
                },
              ],
            },
          };
        }
        return { message: { role: "assistant" as const, content: "done" } };
      },
    } as never) as InstanceType<typeof Agent>;

    try {
      await agent.init();
      // Simulate the repetition detector having armed the stream-cut recovery before the
      // ask_operator tool call parked the loop. The reported log had exactly this race.
      (agent as unknown as { degenerateOutput: boolean }).degenerateOutput = true;
      agent.enqueuePrompt("go", "user");
      agent.start("t");

      const deadline = Date.now() + 5000;
      let events: Awaited<ReturnType<typeof readEvents>> = [];
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
        events = await readEvents(`${sd}/chat.jsonl`);
        if (events.some((e) => e.type === "question")) break;
      }
      const q = (await readEvents(`${sd}/chat.jsonl`)).find((e) => e.type === "question");
      assert.ok(q, "the question must be recorded");
      const qSeq = q!.seq;
      assert.equal((agent as unknown as { awaitingUser: boolean }).awaitingUser, true, "parked on the question");

      await new Promise((r) => setTimeout(r, 180));
      events = await readEvents(`${sd}/chat.jsonl`);
      const nudges = events.filter(
        (e) => e.type === "prompt" && e.seq > qSeq && String((e.data as { source?: string }).source ?? "") === "harness",
      );
      assert.equal(nudges.length, 0, `no stream-cut/auto-continue harness prompt may speak to a parked question: ${JSON.stringify(nudges.map((e) => String((e.data as { text?: string }).text ?? "").slice(0, 80)))}`);
      assert.equal(calls, 1, "the parked turn must not request another model completion");
      assert.equal((agent as unknown as { awaitingUser: boolean }).awaitingUser, true, "still parked");
    } finally {
      await agent.dispose();
    }
  });
});
