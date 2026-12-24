import type { BuiltinNamespace } from "../agent/tool-catalog.ts";
import type { ScheduleToolBridge } from "./tool-bridge.ts";

export const SCHEDULE_NAMESPACE_ID = "builtin:schedule";
export const SCHEDULE_NAMESPACE_NAME = "schedule";

const schema = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: "object",
  properties,
  ...(required.length ? { required } : {}),
  additionalProperties: false,
});

/**
 * Built-in tool namespace for scheduled tasks (#327). The tools themselves never sit in the default
 * context: the catalog exposes only this namespace + description, and the `scheduled-tasks` skill
 * explains the workflow.
 */
export const SCHEDULE_NAMESPACE: BuiltinNamespace = {
  id: SCHEDULE_NAMESPACE_ID,
  name: SCHEDULE_NAMESPACE_NAME,
  description:
    "Scheduled tasks for this harness: create, list, update, pause/resume, run now, remove, and inspect history " +
    "of recurring (cron / 'every Nm') and one-shot prompts for an agent. Load the scheduled-tasks skill for the workflow.",
  tools: [
    {
      name: "list",
      description: "List scheduled tasks (id, name, target agent, schedule/at, enabled, next/last run, last status).",
      inputSchema: schema({
        include_disabled: { type: "boolean", description: "include paused/disabled and consumed one-shot tasks (default true)" },
      }),
    },
    {
      name: "create",
      description:
        "Create a scheduled task. Give exactly one of schedule (cron '0 9 * * 1-5' or 'every 30m'/'every 2h') and at " +
        "(ISO timestamp, one-shot). prompt is the self-contained instruction delivered to the target agent when it fires " +
        "(defaults to the calling agent when agent is omitted).",
      inputSchema: schema(
        {
          id: { type: "string", description: "optional slug; generated from name/prompt when omitted" },
          name: { type: "string", description: "human label shown in the schedule page" },
          agent: { type: "string", description: "target agent id (default: this agent)" },
          schedule: { type: "string", description: "cron expression or 'every Nm' / 'every Nh'" },
          at: { type: "string", description: "ISO datetime for a one-shot task (must be in the future)" },
          prompt: { type: "string", description: "instruction to deliver when the task fires" },
          forked: { type: "boolean", description: "fork the agent's branch before sending the prompt" },
          enabled: { type: "boolean", description: "start enabled (default true)" },
        },
        ["prompt"],
      ),
    },
    {
      name: "update",
      description:
        "Update a scheduled task by id. Only the supplied fields change; supplying schedule or at replaces the other " +
        "kind, and enabled:false pauses / true resumes.",
      inputSchema: schema(
        {
          id: { type: "string" },
          name: { type: "string" },
          agent: { type: "string" },
          schedule: { type: "string" },
          at: { type: "string" },
          prompt: { type: "string" },
          forked: { type: "boolean" },
          enabled: { type: "boolean" },
        },
        ["id"],
      ),
    },
    {
      name: "remove",
      description: "Delete a scheduled task by id.",
      inputSchema: schema({ id: { type: "string" } }, ["id"]),
    },
    {
      name: "run",
      description: "Run a scheduled task immediately (does not wait for its next fire; works even when paused).",
      inputSchema: schema({ id: { type: "string" } }, ["id"]),
    },
    {
      name: "history",
      description: "Recent runs of a scheduled task, newest first (at, status started/error/missed, detail).",
      inputSchema: schema(
        {
          id: { type: "string" },
          limit: { type: "integer", minimum: 1, maximum: 50, description: "default 5" },
        },
        ["id"],
      ),
    },
  ],
};

export const BUILTIN_NAMESPACES: readonly BuiltinNamespace[] = [SCHEDULE_NAMESPACE];

const MUTATING = new Set(["create", "update", "remove", "run"]);

const str = (v: unknown): string => (typeof v === "string" ? v : "");

export async function runScheduleTool(
  toolName: string,
  args: Record<string, unknown>,
  bridge: ScheduleToolBridge | undefined,
  ctx: { agentId?: string; readOnly?: boolean } = {},
): Promise<{ ok: boolean; result: string }> {
  if (!bridge) return { ok: false, result: "scheduled tasks are not wired in this harness" };
  if (MUTATING.has(toolName) && ctx.readOnly)
    return { ok: false, result: `schedule/${toolName} is blocked: this agent runs with read-only tools` };
  try {
    if (toolName === "list") {
      const includeDisabled = args.include_disabled !== false;
      return { ok: true, result: JSON.stringify({ tasks: bridge.list({ includeDisabled }) }, null, 1) };
    }
    if (toolName === "create") {
      const task = bridge.create(args, ctx.agentId);
      return {
        ok: true,
        result: JSON.stringify(
          {
            task,
            note:
              "scheduled — the prompt runs in the target agent's session at each fire; results appear in its timeline " +
              "(and as a completion notification) with no separate delivery step",
          },
          null,
          1,
        ),
      };
    }
    if (toolName === "update") {
      const id = str(args.id).trim();
      if (!id) return { ok: false, result: "schedule/update: id is required (obtain one with schedule/list)" };
      return { ok: true, result: JSON.stringify({ task: bridge.update(id, args) }, null, 1) };
    }
    if (toolName === "remove") {
      const id = str(args.id).trim();
      if (!id) return { ok: false, result: "schedule/remove: id is required (obtain one with schedule/list)" };
      if (!bridge.remove(id)) return { ok: false, result: `schedule/remove: no task with id ${id}` };
      return { ok: true, result: JSON.stringify({ removed: id }) };
    }
    if (toolName === "run") {
      const id = str(args.id).trim();
      if (!id) return { ok: false, result: "schedule/run: id is required (obtain one with schedule/list)" };
      const r = await bridge.run(id);
      return {
        ok: r.ok,
        result: JSON.stringify(r.ok ? { started: id, task: r.task } : { error: r.error ?? "run failed", task: r.task }, null, 1),
      };
    }
    if (toolName === "history") {
      const id = str(args.id).trim();
      if (!id) return { ok: false, result: "schedule/history: id is required (obtain one with schedule/list)" };
      const limit = Number.isFinite(Number(args.limit)) ? Number(args.limit) : 5;
      return { ok: true, result: JSON.stringify({ id, runs: bridge.history(id, limit) }, null, 1) };
    }
    return { ok: false, result: `unknown schedule tool: ${toolName} (use list, create, update, remove, run, history)` };
  } catch (err) {
    return { ok: false, result: `schedule/${toolName} failed: ${(err as Error).message}` };
  }
}
