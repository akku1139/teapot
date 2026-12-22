/**
 * #316 — a goal that was never SET is nothing to audit.
 *
 * `goal` is `{ text: "", status: "active" }` until `set_goal` is called, and `handleFinish` audited on
 * `completesGoal && status !== "done"` alone — so a session with no objective at all ran an independent AUDITOR against an
 * EMPTY objective, and the auditor could reject a completion claim about a goal nobody set.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { useTempDirs } from "./helpers/tmp.ts";
import { Agent } from "../src/agent/agent.ts";
import { readEvents } from "../src/log/events.ts";

async function finishWithoutGoal(ws: string, sd: string) {
  let calls = 0;
  const agent = new Agent({
    id: "c",
    parent: "p",
    workspace: ws,
    sessionDir: sd,
    llm: { baseUrl: "http://x", apiKey: "k", model: "m" } as never,
    chatFn: async () => {
      calls++;
      return {
        message: {
          role: "assistant" as const,
          content: "",
          tool_calls: [
            {
              id: "f1",
              type: "function" as const,
              function: { name: "finish", arguments: JSON.stringify({ goalComplete: true, summary: "did the thing" }) },
            },
          ],
        },
      };
    },
    autoContinue: false,
  } as never) as Agent;
  await agent.init();
  assert.equal(
    (agent as unknown as { goal: { text: string } }).goal.text,
    "",
    "precondition: no goal was ever set for this session",
  );
  agent.enqueuePrompt("go", "user");
  agent.start("t");
  await agent.settled();
  await new Promise((r) => setTimeout(r, 120));
  const events = await readEvents(agent.log.filePath);
  const out = {
    calls,
    audited: events.some((e) => e.type === "goal" && (e.data as { event?: string })?.event === "audit-started"),
    finals: events.filter((e) => e.type === "message" && (e.data as { final?: boolean })?.final === true).length,
  };
  await agent.dispose();
  return out;
}

test("finish() with no goal set does not run the goal auditor (#316)", async () => {
  await useTempDirs(["g316a-", "g316b-"], async ([ws, sd]) => {
    const r = await finishWithoutGoal(ws!, sd!);
    assert.equal(r.audited, false, "an unset goal must not trigger the audit (#316)");
    assert.equal(r.calls, 1, "and the auditor must not have been called — one turn, no second request");
    assert.equal(r.finals, 1, "the summary is still the operator's to read");
  });
});
