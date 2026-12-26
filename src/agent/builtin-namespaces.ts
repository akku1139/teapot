import type { BuiltinNamespace } from "./tool-catalog.ts";
import type { ToolContext } from "./tools.ts";
import { SCHEDULE_NAMESPACE, SCHEDULE_NAMESPACE_ID, runScheduleTool } from "../scheduler/schedule-tools.ts";
import { SKILL_NAMESPACE, SKILL_NAMESPACE_ID, runSkillTool } from "./skill-tools.ts";

export const BUILTIN_NAMESPACES: readonly BuiltinNamespace[] = [SCHEDULE_NAMESPACE, SKILL_NAMESPACE];

type BuiltinResult = { ok: boolean; result: string };
type BuiltinRunner = (
  toolName: string,
  args: Record<string, unknown>,
  ctx: ToolContext,
) => Promise<BuiltinResult>;

const RUNNERS: Record<string, BuiltinRunner> = {
  [SCHEDULE_NAMESPACE_ID]: (toolName, args, ctx) =>
    runScheduleTool(toolName, args, ctx.scheduleTools, {
      ...(ctx.agentId ? { agentId: ctx.agentId } : {}),
      ...(ctx.readOnly ? { readOnly: true } : {}),
    }),
  [SKILL_NAMESPACE_ID]: (toolName, args, ctx) => runSkillTool(toolName, args, ctx),
};

export async function runBuiltinTool(
  namespaceId: string,
  toolName: string,
  args: Record<string, unknown>,
  ctx: ToolContext,
): Promise<BuiltinResult> {
  const runner = RUNNERS[namespaceId];
  if (!runner) {
    const ns = BUILTIN_NAMESPACES.find((n) => n.id === namespaceId);
    return { ok: false, result: `built-in namespace tool is not wired: ${ns?.name ?? namespaceId}/${toolName}` };
  }
  return runner(toolName, args, ctx);
}
