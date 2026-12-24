import assert from "node:assert/strict";
import test from "node:test";
import { useTempDirs } from "./helpers/tmp.ts";
import { readEvents } from "../src/log/events.ts";
import { Agent } from "../src/agent/agent.ts";

const dataOf = (e: { data?: unknown }) => (e.data ?? {}) as Record<string, unknown>;

test("a 'context limit' stop is answered, not counted as an idle round (#201)", async () => {
  /**
   * Measured in `mediapad-t5-root-attempt-2-2601e254`: three turns ended with
   * "コンテキスト上限のため停止します" — no tool call, no finish(). The loop counted each as an idle round and
   * stopped after `maxConsecutiveIdleRounds`.
   *
   * The claim is also false here: compaction is the harness's job and runs automatically, so the loop answers
   * it (compact, then say so and carry on) instead of accepting it.
   */
  await useTempDirs(["ctx201a-", "ctx201b-"], async ([ws, sd]) => {
    let calls = 0;
    const a = new Agent({
      id: "t",
      workspace: ws!,
      sessionDir: sd!,
      llm: { baseUrl: "http://x", apiKey: "k", model: "m" } as never,
      chatFn: async () => {
        calls += 1;
        // first round: the reported behaviour. after being told, it finishes properly.
        if (calls === 1) return { message: { role: "assistant" as const, content: "コンテキスト上限のため停止します。" } };
        return {
          message: {
            role: "assistant" as const,
            content: "",
            tool_calls: [
              { id: "c1", type: "function" as const, function: { name: "finish", arguments: '{"goalComplete":true,"summary":"done"}' } },
            ],
          },
        };
      },
      autoContinue: true,
      continueDelayMs: 5,
      maxConsecutiveIdleRounds: 3,
    } as never) as InstanceType<typeof Agent>;
    await a.init();
    await a.setGoal("keep going");
    a.enqueuePrompt("go", "user");
    a.start("t");
    try {
      /**
       * Poll for what the assertions actually need — the note AND the harness prompt carrying the numbers.
       *
       * Waiting only for the note left a race: it is logged BEFORE the prompt, so the prompt could still be
       * absent when `events` was read, and the "must carry the REAL usage" assertion failed. MEASURED: that is
       * how v0.37.120's publish died — the product was fine, the test read the log a moment early.
       */
      const deadline = Date.now() + 15_000;
      let events: Awaited<ReturnType<typeof readEvents>> = [];
      const answeredWithUsage = () =>
        events.some((e) => e.type === "system_note" && dataOf(e).event === "context-claim-answered") &&
        events.some((e) => e.type === "prompt" && dataOf(e).source === "harness" && /context \d+% used \(/.test(String(dataOf(e).text ?? "")));
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
        events = await readEvents(`${sd}/chat.jsonl`);
        if (answeredWithUsage() && calls >= 2) break;
      }
      const answered = events.some((e) => e.type === "system_note" && dataOf(e).event === "context-claim-answered");
      assert.ok(
        answered,
        "the harness must ANSWER the claim (log context-claim-answered) instead of treating the round as idle",
      );
      const harnessPrompts = events.filter((e) => e.type === "prompt" && dataOf(e).source === "harness");
      const said = harnessPrompts.map((e) => String(dataOf(e).text ?? "")).join("\n");
      assert.match(said, /context \d+% used \(/, "the answer must carry the REAL usage, not just reassurance");
      assert.match(said, /FALSE POSITIVE/, "and it must offer the way out when the detection is wrong");
      /**
       * "これ単純にcontinueするだけじゃ意味ないかもしれない / 視野を広くしてとかそういう指示を出さないと数ターン後
       * にやっぱり停止する" — so the answer asks for a different WAY of working, not just another turn.
       */
      assert.match(said, /write down what you have LEARNED/i, "it must ask the agent to externalise what it knows");
      assert.match(said, /SMALLEST next step/i, "and to shrink the next step instead of repeating the attempt");
      assert.match(said, /Change the perspective/i, "and to change angle when the same wall returns");
      assert.match(
        said,
        /compaction is automatic/,
        `the agent must be told the window is the harness's to manage; got: ${said.slice(0, 200)}`,
      );
      assert.ok(calls >= 2, `the loop must carry on after answering (model calls: ${calls})`);
    } finally {
      await a.dispose();
    }
  });
});

test("a finish(false) whose summary blames the context window is refused (#201/#200)", async () => {
  /**
   * This is how it actually arrived: in `mediapad-t5-root-attempt-2-2601e254` the stopping turns were
   * `finish(goalComplete=false)` calls reading "コンテキスト上限のため停止します", not prose. A fix that only
   * covered the no-tool-call path would have missed every occurrence.
   */
  await useTempDirs(["ctx201c-", "ctx201d-"], async ([ws, sd]) => {
    let calls = 0;
    const a = new Agent({
      id: "t",
      workspace: ws!,
      sessionDir: sd!,
      llm: { baseUrl: "http://x", apiKey: "k", model: "m" } as never,
      chatFn: async () => {
        calls += 1;
        const args =
          calls === 1
            ? { goalComplete: false, summary: "temproot 未達。コンテキスト上限のため停止します。" }
            : { goalComplete: true, summary: "done" };
        return {
          message: {
            role: "assistant" as const,
            content: "",
            tool_calls: [
              { id: `c${calls}`, type: "function" as const, function: { name: "finish", arguments: JSON.stringify(args) } },
            ],
          },
        };
      },
      autoContinue: true,
      continueDelayMs: 5,
    } as never) as InstanceType<typeof Agent>;
    await a.init();
    await a.setGoal("keep going");
    a.enqueuePrompt("go", "user");
    a.start("t");
    try {
      const deadline = Date.now() + 15_000;
      let events: Awaited<ReturnType<typeof readEvents>> = [];
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
        events = await readEvents(`${sd}/chat.jsonl`);
        const refused = events.some(
          (e) => e.type === "system_note" && dataOf(e).event === "context-claim-answered" && dataOf(e).via === "finish",
        );
        if (refused && calls >= 2) break;
      }
      assert.ok(
        events.some(
          (e) => e.type === "system_note" && dataOf(e).event === "context-claim-answered" && dataOf(e).via === "finish",
        ),
        "a context-blaming finish(false) must be refused and answered",
      );
      assert.ok(calls >= 2, `the agent must get another turn instead of ending on that finish (calls: ${calls})`);
    } finally {
      await a.dispose();
    }
  });
});

test("finish(false) with no blocker is questioned ONCE, then accepted (#200)", async () => {
  /**
   * "context余裕で(なんならauto-compactもつけてるし)、時間もあるしブロッカーも無いのにfinishを呼んでサボる".
   * The harness knows those facts, so it asks for the blocker — once. A second attempt is accepted, because a
   * genuine blocker phrased in words this vocabulary misses must not trap the agent.
   */
  await useTempDirs(["ctx200a-", "ctx200b-"], async ([ws, sd]) => {
    let calls = 0;
    const a = new Agent({
      id: "t",
      workspace: ws!,
      sessionDir: sd!,
      llm: { baseUrl: "http://x", apiKey: "k", model: "m" } as never,
      chatFn: async () => {
        calls += 1;
        // every turn tries the same dodging finish; only the second one may end the round
        return {
          message: {
            role: "assistant" as const,
            content: "",
            tool_calls: [
              {
                id: `c${calls}`,
                type: "function" as const,
                function: {
                  name: "finish",
                  arguments: JSON.stringify({ goalComplete: false, summary: "ここまでで一旦区切ります。" }),
                },
              },
            ],
          },
        };
      },
      autoContinue: true,
      continueDelayMs: 5,
    } as never) as InstanceType<typeof Agent>;
    await a.init();
    await a.setGoal("keep going");
    a.enqueuePrompt("go", "user");
    a.start("t");
    try {
      const deadline = Date.now() + 15_000;
      let events: Awaited<ReturnType<typeof readEvents>> = [];
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
        events = await readEvents(`${sd}/chat.jsonl`);
        if (events.some((e) => e.type === "system_note" && dataOf(e).event === "finish-without-blocker") && calls >= 2) break;
      }
      const asked = events.filter((e) => e.type === "system_note" && dataOf(e).event === "finish-without-blocker");
      assert.equal(asked.length, 1, "it must be questioned exactly once, not on every attempt");
      assert.ok(calls >= 2, `a second attempt must be accepted (model calls: ${calls})`);
      const after = events.filter((e) => e.type === "system_note" && dataOf(e).event === "goal-done");
      assert.ok(Array.isArray(after), "and the round must end without corruption");
    } finally {
      await a.dispose();
    }
  });
});

test("a claim that lives only in the REASONING is caught too (#201)", async () => {
  /**
   * Verbatim from the follow-up report: the reasoning says "My context is nearly exhausted … let me give a final
   * status and stop" while the message itself is an ordinary status line. Checking only the message missed
   * exactly the reported case.
   */
  await useTempDirs(["ctx201e-", "ctx201f-"], async ([ws, sd]) => {
    let calls = 0;
    const a = new Agent({
      id: "t",
      workspace: ws!,
      sessionDir: sd!,
      llm: { baseUrl: "http://x", apiKey: "k", model: "m" } as never,
      chatFn: async () => {
        calls += 1;
        if (calls === 1) {
          return {
            reasoning: "My context is nearly exhausted. I can't reliably continue, so let me give a final status and stop.",
            message: { role: "assistant" as const, content: "現状のまとめ: 物理読みは全域動作。" },
          };
        }
        return {
          message: {
            role: "assistant" as const,
            content: "",
            tool_calls: [
              { id: "c1", type: "function" as const, function: { name: "finish", arguments: '{"goalComplete":true,"summary":"done"}' } },
            ],
          },
        };
      },
      autoContinue: true,
      continueDelayMs: 5,
      maxConsecutiveIdleRounds: 3,
    } as never) as InstanceType<typeof Agent>;
    await a.init();
    await a.setGoal("keep going");
    a.enqueuePrompt("go", "user");
    a.start("t");
    try {
      const deadline = Date.now() + 15_000;
      let events: Awaited<ReturnType<typeof readEvents>> = [];
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
        events = await readEvents(`${sd}/chat.jsonl`);
        if (events.some((e) => e.type === "system_note" && dataOf(e).event === "context-claim-answered") && calls >= 2) break;
      }
      assert.ok(
        events.some((e) => e.type === "system_note" && dataOf(e).event === "context-claim-answered"),
        "a claim made only in the reasoning must still be answered",
      );
      assert.ok(calls >= 2, `the loop must carry on (model calls: ${calls})`);
    } finally {
      await a.dispose();
    }
  });
});

test("being stuck is answered as its own kind and told to hand the question over (#201/#329)", async () => {
  /**
   * A false window claim gets the measured numbers; "I ran out of my own ideas" is a REAL state, so the answer
   * hands the stuck question over (ask_operator) or asks for a new angle instead of telling it the window is
   * fine and to keep going — continuing the same attempt would only spin.
   */
  await useTempDirs(["ctx201g-", "ctx201h-"], async ([ws, sd]) => {
    let calls = 0;
    const a = new Agent({
      id: "t",
      workspace: ws!,
      sessionDir: sd!,
      llm: { baseUrl: "http://x", apiKey: "k", model: "m" } as never,
      chatFn: async () => {
        calls += 1;
        if (calls === 1) {
          return {
            message: {
              role: "assistant" as const,
              content: "I have reached the limits of my reasoning on this step. これ以上は思いつきません。",
            },
          };
        }
        return {
          message: {
            role: "assistant" as const,
            content: "",
            tool_calls: [
              { id: "c1", type: "function" as const, function: { name: "finish", arguments: '{"goalComplete":true,"summary":"done"}' } },
            ],
          },
        };
      },
      autoContinue: true,
      continueDelayMs: 5,
      maxConsecutiveIdleRounds: 3,
    } as never) as InstanceType<typeof Agent>;
    await a.init();
    await a.setGoal("keep going");
    a.enqueuePrompt("go", "user");
    a.start("t");
    try {
      const deadline = Date.now() + 15_000;
      let events: Awaited<ReturnType<typeof readEvents>> = [];
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
        events = await readEvents(`${sd}/chat.jsonl`);
        if (events.some((e) => e.type === "system_note" && dataOf(e).event === "context-claim-answered") && calls >= 2) break;
      }
      assert.ok(
        events.some((e) => e.type === "system_note" && dataOf(e).event === "context-claim-answered"),
        "a 'cannot see the next step' stop is answered",
      );
      const noted = events.find((e) => e.type === "system_note" && dataOf(e).event === "context-claim-answered");
      assert.equal(noted && dataOf(noted).kind, "own-limit", "the log must say WHICH claim was answered");
      const said = events
        .filter((e) => e.type === "prompt" && dataOf(e).source === "harness")
        .map((e) => String(dataOf(e).text ?? ""))
        .join("\n");
      assert.match(said, /context \d+% used \(/, "the answer states how much window is left");
      assert.match(said, /change the perspective/i, "and asks for a new angle");
      // the tool was renamed to `ask_operator` (models say "operator"); the old name still dispatches
      assert.match(said, /ask_operator/, "with a way to hand the question over");
      assert.doesNotMatch(
        said,
        /giving the context window as the reason/,
        "a stuck-in-my-reasoning stop must not be told it blamed the context window",
      );
    } finally {
      await a.dispose();
    }
  });
});

test("answering a claim does NOT summarise the conversation itself (#201)", async () => {
  /**
   * MEASURED on `mediapad-t5-root-attempt-2-2601e254`: a `finish(false)` that blamed the window triggered a full
   * summarisation of 1,159 messages at 589k tokens on a 750k budget.
   *
   * The guard does not compact at all now: auto-compaction already fires when the budget is reached, and below it
   * the measured numbers in the answer are the refutation. A branch that compacts "to prove the point" spends
   * minutes summarising a conversation nobody was short of.
   */
  await useTempDirs(["ctx201i-", "ctx201j-"], async ([ws, sd]) => {
    let calls = 0;
    const a = new Agent({
      id: "t",
      workspace: ws!,
      sessionDir: sd!,
      llm: { baseUrl: "http://x", apiKey: "k", model: "m" } as never,
      chatFn: async () => {
        calls += 1;
        const args =
          calls === 1
            ? { goalComplete: false, summary: "コンテキスト上限のため停止します。" }
            : { goalComplete: true, summary: "done" };
        return {
          message: {
            role: "assistant" as const,
            content: "",
            tool_calls: [
              { id: `c${calls}`, type: "function" as const, function: { name: "finish", arguments: JSON.stringify(args) } },
            ],
          },
        };
      },
      autoContinue: true,
      continueDelayMs: 5,
    } as never) as InstanceType<typeof Agent>;
    await a.init();
    await a.setGoal("keep going");
    a.enqueuePrompt("go", "user");
    a.start("t");
    try {
      const deadline = Date.now() + 15_000;
      let events: Awaited<ReturnType<typeof readEvents>> = [];
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
        events = await readEvents(`${sd}/chat.jsonl`);
        if (events.some((e) => e.type === "system_note" && dataOf(e).event === "context-claim-answered") && calls >= 2) break;
      }
      assert.equal(
        events.some((e) => e.type === "system_note" && dataOf(e).event === "context-compaction-started"),
        false,
        "a claim answered well under budget must not summarise the whole conversation",
      );
    } finally {
      await a.dispose();
    }
  });
});

test("finish(false) that NAMES a blocker but tried nothing is questioned (#250)", async () => {
  /**
   * "finish(goalComplete=false) はブロッカーがあるだけではなく、ブロッカーが解決できないも条件にしないとモデルがサボる".
   *
   * The #200 ask above fires only when NO blocker is named; this is the other half — a blocker that is named and never attempted. Naming
   * one costs a sentence, so a model that wants to stop can always satisfy the older gate. MEASURED phrasing: "the device is not
   * responding", with nothing tried.
   */
  await useTempDirs(["ctx250a-", "ctx250b-"], async ([ws, sd]) => {
    let calls = 0;
    const a = new Agent({
      id: "t",
      workspace: ws!,
      sessionDir: sd!,
      llm: { baseUrl: "http://x", apiKey: "k", model: "m" } as never,
      chatFn: async () => {
        calls += 1;
        return {
          message: {
            role: "assistant" as const,
            content: "",
            tool_calls: [
              {
                id: `c${calls}`,
                type: "function" as const,
                function: {
                  name: "finish",
                  arguments: JSON.stringify({ goalComplete: false, summary: "the device is not responding" }),
                },
              },
            ],
          },
        };
      },
      autoContinue: true,
      continueDelayMs: 5,
    } as never) as InstanceType<typeof Agent>;
    await a.init();
    await a.setGoal("keep going");
    a.enqueuePrompt("go", "user");
    a.start("t");
    try {
      const deadline = Date.now() + 15_000;
      let events: Awaited<ReturnType<typeof readEvents>> = [];
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
        events = await readEvents(`${sd}/chat.jsonl`);
        if (events.some((e) => e.type === "system_note" && dataOf(e).event === "finish-blocker-not-attempted") && calls >= 2) break;
      }
      assert.ok(
        events.some((e) => e.type === "system_note" && dataOf(e).event === "finish-blocker-not-attempted"),
        "an unattempted blocker must be refused and questioned, not accepted as a stop",
      );
      assert.ok(calls >= 2, `the agent must get another turn instead of ending on that finish (calls: ${calls})`);
      // and the ask is BOUNDED: a second identical finish is accepted rather than trapping the agent
      const asked = events.filter((e) => e.type === "system_note" && dataOf(e).event === "finish-blocker-not-attempted");
      assert.equal(asked.length, 1, `the question must be asked once, got ${asked.length}`);
    } finally {
      await a.dispose();
    }
  });
});

test("window and own-limit claims have separate counters, each capped at 2 (#329)", async () => {
  await useTempDirs(["ctx329a-", "ctx329b-"], async ([ws, sd]) => {
    let calls = 0;
    const stop = (content: string) => ({ message: { role: "assistant" as const, content } });
    const a = new Agent({
      id: "t",
      workspace: ws!,
      sessionDir: sd!,
      llm: { baseUrl: "http://x", apiKey: "k", model: "m" } as never,
      chatFn: async () => {
        calls += 1;
        if (calls === 1) return stop("コンテキスト上限のため停止します。");
        if (calls <= 4) return stop("I have reached the limits of my reasoning. これ以上は思いつきません。");
        return {
          message: {
            role: "assistant" as const,
            content: "",
            tool_calls: [
              { id: "c1", type: "function" as const, function: { name: "finish", arguments: '{"goalComplete":true,"summary":"done"}' } },
            ],
          },
        };
      },
      autoContinue: true,
      continueDelayMs: 5,
      maxConsecutiveIdleRounds: 10,
    } as never) as InstanceType<typeof Agent>;
    await a.init();
    await a.setGoal("keep going");
    a.enqueuePrompt("go", "user");
    a.start("t");
    try {
      const deadline = Date.now() + 15_000;
      let events: Awaited<ReturnType<typeof readEvents>> = [];
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
        events = await readEvents(`${sd}/chat.jsonl`);
        if (calls >= 5) break;
      }
      const answers = events
        .filter((e) => e.type === "system_note" && dataOf(e).event === "context-claim-answered")
        .map((e) => ({ kind: dataOf(e).kind, attempt: dataOf(e).attempt }));
      assert.deepEqual(
        answers,
        [
          { kind: "window", attempt: 1 },
          { kind: "own-limit", attempt: 1 },
          { kind: "own-limit", attempt: 2 },
        ],
        "each kind has its own bound, so one cannot spend the other's",
      );
      assert.ok(calls >= 5, `the 4th own-limit stop is past the cap and must fall through to the idle nudge, not loop forever (calls: ${calls})`);
    } finally {
      await a.dispose();
    }
  });
});

test("a finish(false) blaming the agent's own reasoning is refused with the hand-off answer, and finishReason is logged (#329)", async () => {
  await useTempDirs(["ctx329c-", "ctx329d-"], async ([ws, sd]) => {
    let calls = 0;
    const a = new Agent({
      id: "t",
      workspace: ws!,
      sessionDir: sd!,
      llm: { baseUrl: "http://x", apiKey: "k", model: "m" } as never,
      chatFn: async () => {
        calls += 1;
        const args =
          calls === 1
            ? { goalComplete: false, summary: "自分の推論の限界に達しました。これ以上は思いつきません。" }
            : { goalComplete: true, summary: "done" };
        return {
          message: {
            role: "assistant" as const,
            content: "",
            tool_calls: [
              { id: `c${calls}`, type: "function" as const, function: { name: "finish", arguments: JSON.stringify(args) } },
            ],
          },
          finishReason: calls === 1 ? "length" : "stop",
        };
      },
      autoContinue: true,
      continueDelayMs: 5,
    } as never) as InstanceType<typeof Agent>;
    await a.init();
    await a.setGoal("keep going");
    a.enqueuePrompt("go", "user");
    a.start("t");
    try {
      const deadline = Date.now() + 15_000;
      let events: Awaited<ReturnType<typeof readEvents>> = [];
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
        events = await readEvents(`${sd}/chat.jsonl`);
        if (calls >= 2 && events.some((e) => e.type === "system_note" && dataOf(e).event === "context-claim-answered")) break;
      }
      const note = events.find((e) => e.type === "system_note" && dataOf(e).event === "context-claim-answered");
      assert.ok(note, "the own-reasoning finish must be refused and answered");
      assert.equal(dataOf(note).kind, "own-limit");
      assert.equal(dataOf(note).via, "finish");
      assert.equal(dataOf(note).attempt, 1);
      const said = events
        .filter((e) => e.type === "prompt" && dataOf(e).source === "harness")
        .map((e) => String(dataOf(e).text ?? ""))
        .join("\n");
      assert.match(said, /ask_operator/, "the answer must point at the hand-off tool");
      assert.match(said, /hand the stuck question over/i);
      const reasons = events.filter((e) => e.type === "message" && dataOf(e).finishReason === "length");
      assert.ok(reasons.length >= 1, "the provider finish reason must be recorded on the assistant message event");
    } finally {
      await a.dispose();
    }
  });
});
