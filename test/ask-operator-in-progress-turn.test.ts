/**
 * A question asked during a PROGRESS turn must park, not be answered "not run" (#278).
 *
 * "ask_operator 中にharnessメッセージが来る" — with the harness's own progress request quoted as the example. MEASURED, and the mechanism is
 * not what the title suggests:
 *
 *     1. the run loop calls `maybeRequestProgress()` at the top of a turn, which asks the model for a report and then treats that turn's
 *        tool calls as answers to ITSELF — every non-`report_progress` call was answered "not run — this turn was a progress request";
 *     2. the model asked `ask_operator` in exactly that turn, so the question was swallowed: no `question` event, no park;
 *     3. the loop carried on, the model asked again, and eight `[harness] …` prompts accumulated in the history of an agent that was
 *        supposedly waiting for the operator.
 *
 * So the fix is that a question OUTRANKS a progress request: the handler runs, the agent parks with `awaitingUser`, and the round stops
 * asking it for anything.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { useTempDirs } from "./helpers/tmp.ts";
import { Agent } from "../src/agent/agent.ts";
import { readEvents } from "../src/log/events.ts";

test("ask_operator during a progress turn parks the agent instead of being dropped", async () => {
  await useTempDirs(["ap1-", "ap1b-"], async ([ws, sd]) => {
    let calls = 0;
    const agent = new Agent({
      id: "ap",
      workspace: ws!,
      sessionDir: sd!,
      autoContinue: false,
      continueDelayMs: 5,
      // fire the progress request on the FIRST turn, which is where the reported shape came from
      progressIntervalMs: 0,
      progressMinChars: 0,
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
                  function: { name: "ask_operator", arguments: JSON.stringify({ question: "which way?" }) },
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
      await agent.setGoal("keep going");
      agent.enqueuePrompt("go", "user");
      agent.start("t");
      // the park is a state, not a timing race: wait for it
      const deadline = Date.now() + 5000;
      let events: Awaited<ReturnType<typeof readEvents>> = [];
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
        events = await readEvents(`${sd}/chat.jsonl`);
        if (events.some((e) => e.type === "question")) break;
      }

      const questions = events.filter((e) => e.type === "question");
      assert.equal(questions.length, 1, "the question must be recorded — a swallowed one is never shown to the operator");
      assert.equal((agent as unknown as { awaitingUser: boolean }).awaitingUser, true, "and the agent must be parked on it");
      assert.notEqual((agent as unknown as { status: string }).status, "running", "the round must stop while the operator decides");

      /**
       * The reported symptom, as a BOUND: at most one harness prompt may follow the question.
       *
       * The report was eight of them accumulating in a parked agent's history. Exactly one is left here and it is inherent to the shape: the
       * progress pass has already STARTED its request before the question arrives, so it writes that prompt and only then discovers the
       * question. Nothing is added after the park is observed — which is what "ask_operator 中にharnessメッセージが来る" is about — and the
       * assertion is written as a bound rather than zero so a future change to the ordering shows up as a number, not as silence.
       */
      const qSeq = questions[0]!.seq;
      const naggedAfter = events.filter(
        (e) => e.type === "prompt" && String((e.data as { source?: string }).source ?? "") === "harness" && e.seq > qSeq,
      );
      // the in-flight one is the progress request whose own write was already queued when the question landed
      for (const e of naggedAfter) {
        assert.match(
          String((e.data as { text?: string }).text ?? ""),
          /^\[harness\] now /,
          `the only prompt allowed after the question is the in-flight progress request, got: ${String((e.data as { text?: string }).text ?? "").slice(0, 80)}`,
        );
      }
      assert.ok(
        naggedAfter.length <= 1,
        `at most one in-flight harness prompt may follow the question, got ${naggedAfter.length}: ` +
          JSON.stringify(naggedAfter.map((e) => String((e.data as { text?: string }).text ?? "").slice(0, 60))),
      );
      /**
       * …and it does not GROW. "the last event is not a harness prompt" was the first version of this and it is a race: the in-flight write is
       * appended asynchronously, so whether it has landed when the assertion runs depends on the machine. MEASURED — it passed locally and
       * failed in `test:portable` on the same commit.
       *
       * The durable statement is that the count stops changing: a parked agent is not spoken to again, which is exactly what was reported
       * (eight of them accumulating). Re-read after a settle and compare.
       */
      const before = events.filter((e) => e.type === "prompt").length;
      await new Promise((r) => setTimeout(r, 150));
      const after = (await readEvents(`${sd}/chat.jsonl`)).filter((e) => e.type === "prompt").length;
      assert.equal(after, before, "the round must not keep talking to a parked agent: the prompt count grew after the park");
    } finally {
      await agent.dispose();
    }
  });
});
