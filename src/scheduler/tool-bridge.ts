import type { TaskRun, TaskView } from "./tasks.ts";

/**
 * The scheduler operations the agent-facing `schedule` namespace runs against. Master implements this and
 * passes it to each Agent; the tool layer never touches config directly.
 */
export interface ScheduleToolBridge {
  list(opts?: { includeDisabled?: boolean }): TaskView[];
  create(input: unknown, callingAgentId?: string): TaskView;
  update(id: string, patch: unknown): TaskView;
  remove(id: string): boolean;
  run(id: string): Promise<{ ok: boolean; error?: string; task?: TaskView }>;
  history(id: string, limit?: number): TaskRun[];
}
