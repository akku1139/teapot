import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { createCatalog, SEARCH_TOOL, RUN_TOOL } from "../src/agent/tool-catalog.ts";
import { BUILTIN_NAMESPACES } from "../src/agent/builtin-namespaces.ts";
import type { ScheduleToolBridge } from "../src/scheduler/tool-bridge.ts";
import { executeTool } from "../src/agent/tools.ts";
import { Agent } from "../src/agent/agent.ts";
import { useTempDirs } from "./helpers/tmp.ts";
import type { LlmResult } from "../src/agent/llm.ts";

const BUNDLED_SKILLS = path.resolve("skills");
const view = {
  id: "daily",
  name: "daily",
  agent: "sched",
  schedule: "every 30m",
  at: null,
  enabled: true,
  forked: false,
  prompt: "do the thing",
  next: new Date(Date.now() + 1_800_000).toISOString(),
  last: null,
  lastStatus: null,
  runs: [],
};

test("built-in namespaces are always deferred: only search_tools/run_tool and the namespace description enter the prompt (#327)", () => {
  const c = createCatalog([], { builtInCount: 90, namespaces: BUILTIN_NAMESPACES });
  assert.equal(c.deferred, true, "even with no MCP servers the built-in namespace stays out of the tool list");
  assert.deepEqual(c.tools.map((t) => t.name), [SEARCH_TOOL, RUN_TOOL]);
  assert.match(c.guidance, /## Tool namespaces — NOT preloaded/);
  assert.match(c.guidance, /- schedule \(6 built-in tools\): Scheduled tasks/);
  assert.match(c.guidance, /- skill \(3 built-in tools\): Reusable skills/);
  const browse = c.search("", 0);
  assert.equal(browse.mode, "browse");
  assert.equal(browse.total, 9, "six schedule + three skill tools are in the catalog");
  const scheduleEntries = browse.entries.filter((e) => e.server === "schedule" && e.builtin);
  assert.equal(scheduleEntries.length, 6, "all six schedule tools are in the catalog");
  const create = c.search("create scheduled task", 0).entries.find((e) => e.name === "create");
  assert.ok(create, "search finds schedule/create");
  assert.match(JSON.stringify(create?.inputSchema), /prompt/);
  assert.equal(c.resolve('["builtin:schedule","create"]')?.name, "create");
  assert.equal(c.resolve('["schedule","list"]')?.name, "list");
  assert.equal(c.resolve("schedule/update")?.name, "update");
});

test("the scheduled-tasks built-in skill is discoverable and documents the namespace workflow", async () => {
  const roots = [{ dir: BUNDLED_SKILLS, source: "bundled" }];
  const res = await executeTool(
    "load_skill",
    JSON.stringify({ name: "scheduled-tasks" }),
    { cwd: BUNDLED_SKILLS, maxOutputBytes: 100_000, skillRoots: roots } as never,
  );
  assert.equal(res.ok, true, res.result);
  assert.match(res.result, /schedule/i);
  assert.match(res.result, /search_tools/);
  assert.match(res.result, /run_tool/);
});

test("the agent request hides schedule tools and runs them through search_tools -> run_tool (#327)", async () => {
  await useTempDirs(["sn-a-", "sn-as-"], async ([ws, sd]) => {
    const calls: { tool: string; args: unknown }[] = [];
    const bridge: ScheduleToolBridge = {
      list(opts) {
        calls.push({ tool: "list", args: opts });
        return [view];
      },
      create(input, callingAgentId) {
        calls.push({ tool: "create", args: { input, callingAgentId } });
        return view;
      },
      update(id, patch) {
        calls.push({ tool: "update", args: { id, patch } });
        return view;
      },
      remove(id) {
        calls.push({ tool: "remove", args: id });
        return true;
      },
      async run(id) {
        calls.push({ tool: "run", args: id });
        return { ok: true, task: view };
      },
      history(id, limit) {
        calls.push({ tool: "history", args: { id, limit } });
        return [];
      },
    };
    const seenTools: string[][] = [];
    const seenPrompts: string[] = [];
    let turn = 0;
    const tc = (id: string, name: string, args: unknown) => ({
      id,
      type: "function" as const,
      function: { name, arguments: JSON.stringify(args) },
    });
    const chatFn = async (_cfg: unknown, messages: { role: string; content?: string }[], tools: { function: { name: string } }[]): Promise<LlmResult> => {
      turn++;
      if (turn === 1) {
        seenTools.push(tools.map((t) => t.function.name));
        seenPrompts.push(String(messages[0]?.content ?? ""));
      }
      if (turn === 1) return { message: { role: "assistant", content: "", tool_calls: [tc("c1", "search_tools", { server: "schedule", query: "create" })] } };
      if (turn === 2)
        return {
          message: {
            role: "assistant",
            content: "",
            tool_calls: [
              tc("c2", "run_tool", {
                tool_id: '["builtin:schedule","create"]',
                arguments: { name: "daily", schedule: "every 30m", prompt: "do the thing" },
              }),
            ],
          },
        };
      if (turn === 3)
        return {
          message: {
            role: "assistant",
            content: "",
            tool_calls: [tc("c3", "run_tool", { tool_id: "schedule/list", arguments: {} })],
          },
        };
      return { message: { role: "assistant", content: "done" } };
    };
    const agent = new Agent({
      id: "sched",
      workspace: ws!,
      sessionDir: sd!,
      llm: { baseUrl: "http://x", apiKey: "k", model: "m" } as never,
      chatFn,
      scheduleTools: bridge,
      bundledSkillsDir: BUNDLED_SKILLS,
      autoContinue: false,
    } as never) as InstanceType<typeof Agent>;
    await agent.init();
    agent.enqueuePrompt("set up a daily task", "user");
    agent.start("t");
    await agent.settled();

    const toolNames = seenTools[0]!;
    assert.ok(toolNames.includes(SEARCH_TOOL) && toolNames.includes(RUN_TOOL), "discovery tools are in the request");
    assert.ok(!toolNames.some((n) => /^schedule[_.:/-]/.test(n)), `schedule tools must not be in the request: ${toolNames.filter((n) => /schedule/.test(n))}`);
    assert.ok(!toolNames.some((n) => n.startsWith("mcp__")), "no MCP tool is flat in the request either");
    const sys = seenPrompts[0]!;
    assert.match(sys, /## Tool namespaces — NOT preloaded/);
    assert.match(sys, /- schedule \(6 built-in tools\)/);
    assert.match(sys, /scheduled-tasks/, "the skill catalogue lists the matching built-in skill");
    assert.match(sys, /scheduled-tasks[\s\S]*schedule|schedule[\s\S]*scheduled-tasks/);

    const createCall = calls.find((c) => c.tool === "create");
    assert.ok(createCall, "run_tool dispatched schedule/create");
    assert.equal((createCall?.args as { callingAgentId: string }).callingAgentId, "sched", "the calling agent is the default target");
    assert.equal((createCall?.args as { input: { prompt: string } }).input.prompt, "do the thing");
    const listCall = calls.find((c) => c.tool === "list");
    assert.ok(listCall, "run_tool dispatched schedule/list via its server/name spelling");
    assert.deepEqual((listCall?.args as { includeDisabled: boolean }).includeDisabled, true);
    await agent.dispose();
  });
});

test("a read-only agent cannot create/run schedule tasks through run_tool (#327)", async () => {
  let createCalled = false;
  const bridge: ScheduleToolBridge = {
    list: () => [],
    create: () => {
      createCalled = true;
      return view;
    },
    update: () => view,
    remove: () => true,
    run: async () => ({ ok: true, task: view }),
    history: () => [],
  };
  const ctx = {
    cwd: BUNDLED_SKILLS,
    maxOutputBytes: 100_000,
    readOnly: true,
    scheduleTools: bridge,
  } as never;
  const r = await executeTool(
    "run_tool",
    JSON.stringify({ tool_id: '["builtin:schedule","create"]', arguments: { prompt: "x" } }),
    ctx,
  );
  assert.equal(r.ok, false);
  assert.match(r.result, /read-only/i);
  assert.equal(createCalled, false);
});
