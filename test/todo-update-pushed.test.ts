/**
 * The agent's own goal/todo writes must reach the panel (#309).
 *
 * "エージェントからのtasksのアップデートがリアルタイムでエディターに反映されてない" — the tasks pane (and
 * the goal pane) read the AGENT SNAPSHOT, and a snapshot only reaches the browser on an `agent-update`
 * frame. `recordProgress` already pushes one; the goal/todo writers did not, so what the agent wrote
 * stayed invisible until some unrelated update carried it.
 *
 * Asserted on the bus frame for THIS agent, not on "the state changed" — the state was always right in
 * memory, which is why a state-only test would pass against the broken wiring.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { useTempDirs } from "./helpers/tmp.ts";
import { Agent } from "../src/agent/agent.ts";
import { bus } from "../src/bus.ts";

test("set_todo / updateTodoItems / setGoal each push an agent-update (#309)", async () => {
  await useTempDirs(["todo309-", "todo309d-"], async ([ws, sd]) => {
    const agent = new Agent({
      id: "t",
      workspace: ws!,
      sessionDir: sd!,
      llm: { baseUrl: "http://x", apiKey: "k", model: "m" } as never,
      chatFn: async () => ({ message: { role: "assistant" as const, content: "unused" } }),
      autoContinue: false,
    } as never);
    await agent.init();
    const id = agent.snapshot().id;
    let pushes = 0;
    const onUpdate = (raw: unknown) => {
      const ev = raw as { kind?: string; agentId?: string };
      if (ev?.kind === "agent-update" && ev.agentId === id) pushes++;
    };
    bus.on("update", onUpdate);
    try {
      const before = pushes;
      await agent.setTodo("- [ ] check the parser");
      assert.equal(pushes, before + 1, "the operator-facing task list is snapshot state — nothing pushed it");

      const afterSet = pushes;
      await agent.updateTodoItems([{ item: "check the parser", done: true }]);
      assert.equal(pushes, afterSet + 1, "an agent's tick-off is the report the operator is waiting for");

      const afterUpdate = pushes;
      await agent.setGoal("achieve something");
      assert.equal(pushes, afterUpdate + 1, "the goal pane reads the same snapshot");
    } finally {
      bus.off("update", onUpdate);
      await agent.dispose();
    }
  });
});
