/**
 * #326: the audit attempt caps are "consecutive unattended retries", so a new contract or an
 * operator prompt restarts the budget while the auto-retry cap itself still stops a silent loop.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { useTempDirs } from "./helpers/tmp.ts";
import { Agent } from "../src/agent/agent.ts";

test("changing the contract and an operator prompt both restart the audit attempt budget (#326)", async () => {
  await useTempDirs(["acr-", "acrb-"], async ([ws, sd]) => {
    const a = new Agent({
      id: "c",
      workspace: ws!,
      sessionDir: sd!,
      llm: { baseUrl: "http://x", apiKey: "k", model: "m" } as never,
      chatFn: async () => ({ message: { role: "assistant" as const, content: "ok" } }),
      autoContinue: false,
    } as never) as Agent;
    const caps = a as unknown as { consecutiveAuditRejects: number; auditUnavailableStreak: number };
    const setBoth = (v: number) => {
      caps.consecutiveAuditRejects = v;
      caps.auditUnavailableStreak = v;
    };
    const both = () => [caps.consecutiveAuditRejects, caps.auditUnavailableStreak];
    await a.init();
    try {
      setBoth(2);
      await a.setGoalVerify("new contract");
      assert.deepEqual(both(), [0, 0], "a changed verification contract starts a fresh audit budget");
      setBoth(2);
      a.enqueuePrompt("operator guidance", "user");
      assert.deepEqual(both(), [0, 0], "an operator prompt restarts the audit budget (auto retries stay capped)");
      setBoth(2);
      a.enqueuePrompt("[harness] sub-agent finished", "harness");
      assert.deepEqual(both(), [2, 2], "a harness prompt must NOT reset the audit budget");
    } finally {
      await a.dispose();
    }
  });
});
