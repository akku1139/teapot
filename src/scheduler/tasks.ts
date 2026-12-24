import { nextFireAt, parseSchedule, type Schedule } from "./cron.ts";

export type TaskRunStatus = "started" | "error" | "missed";

export interface TaskRun {
  at: string;
  status: TaskRunStatus;
  detail?: string | undefined;
}

export interface TaskConfig {
  id: string;
  name?: string | undefined;
  agent: string;
  /** cron or `every Nm/h`; exactly one of schedule / at is set */
  schedule?: string | undefined;
  /** ISO timestamp for a one-shot task; fires once (within a short grace) then disables */
  at?: string | undefined;
  prompt: string;
  forked?: boolean | undefined;
  enabled?: boolean | undefined;
  lastRunMin?: number | undefined;
  lastRunAt?: string | undefined;
  lastStatus?: string | undefined;
  /** newest first, bounded (see appendTaskRun) */
  runs?: TaskRun[] | undefined;
}

export interface TaskView {
  id: string;
  name: string;
  agent: string;
  schedule: string;
  at: string | null;
  enabled: boolean;
  forked: boolean;
  prompt: string;
  next: string | null;
  last: string | null;
  lastStatus: string | null;
  runs: TaskRun[];
}

export const TASK_RUN_LIMIT = 20;
export const TASK_PROMPT_MAX = 20_000;
export const ONE_SHOT_GRACE_MS = 60_000;

export function normalizeTaskConfig(raw: TaskConfig): TaskConfig {
  const id = String(raw.id ?? "").trim();
  return {
    ...raw,
    id,
    name: String(raw.name ?? "").trim() || id,
    prompt: String(raw.prompt ?? ""),
    enabled: raw.enabled !== false,
    ...(raw.runs ? { runs: raw.runs.slice(0, TASK_RUN_LIMIT) } : {}),
    ...(raw.forked ? { forked: true } : {}),
    ...(raw.schedule ? { schedule: String(raw.schedule).trim() } : {}),
    ...(raw.at ? { at: String(raw.at).trim() } : {}),
  };
}

export function parseTaskSchedule(task: TaskConfig): Schedule | null {
  if (!task.schedule || !task.schedule.trim()) return null;
  return parseSchedule(task.schedule);
}

export function taskNextAt(task: TaskConfig, now: Date = new Date()): string | null {
  if (task.enabled === false) return null;
  if (task.at) {
    const ms = Date.parse(task.at);
    if (!Number.isFinite(ms) || ms <= now.getTime()) return null;
    return new Date(ms).toISOString();
  }
  if (!task.schedule) return null;
  try {
    return nextFireAt(parseSchedule(task.schedule), now);
  } catch {
    return null;
  }
}

export function appendTaskRun(task: TaskConfig, run: TaskRun): void {
  task.runs = [run, ...(task.runs ?? [])].slice(0, TASK_RUN_LIMIT);
}

export function toTaskView(task: TaskConfig, now: Date = new Date()): TaskView {
  return {
    id: task.id,
    name: task.name?.trim() || task.id,
    agent: task.agent,
    schedule: task.schedule ?? "",
    at: task.at ?? null,
    enabled: task.enabled !== false,
    forked: !!task.forked,
    prompt: task.prompt,
    next: taskNextAt(task, now),
    last: task.lastRunAt ?? null,
    lastStatus: task.lastStatus ?? null,
    runs: task.runs ?? [],
  };
}

export function slugTaskId(seed: string, existing: ReadonlySet<string>): string {
  const base =
    seed
      .normalize("NFKD")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "task";
  if (!existing.has(base)) return base;
  for (let i = 2; i < 1000; i++) {
    const next = `${base}-${i}`;
    if (!existing.has(next)) return next;
  }
  return `${base}-${Date.now().toString(36)}`;
}

/**
 * Validate a task that is about to be CREATED or UPDATED (existing config load stays permissive so an old
 * hand-written config still boots; runtime errors are recorded as task history).
 */
export function validateTaskConfig(
  task: TaskConfig,
  opts: { agentIds: ReadonlySet<string>; existingIds: ReadonlySet<string>; isUpdate?: boolean },
): void {
  const id = String(task.id ?? "").trim();
  if (!id) throw new Error("task id is required");
  if (id.length > 64) throw new Error("task id must be at most 64 characters");
  if (/\s/.test(id)) throw new Error("task id must not contain whitespace");
  if (!opts.isUpdate && opts.existingIds.has(id)) throw new Error(`task "${id}" already exists`);
  if (!task.agent?.trim()) throw new Error("task agent is required");
  if (!opts.agentIds.has(task.agent.trim())) throw new Error(`unknown agent: ${task.agent}`);
  if (!String(task.prompt ?? "").trim()) throw new Error("task prompt is required");
  if (String(task.prompt).length > TASK_PROMPT_MAX)
    throw new Error(`task prompt is too long (max ${TASK_PROMPT_MAX} characters)`);
  const schedule = task.schedule?.trim() ?? "";
  const at = task.at?.trim() ?? "";
  if (schedule && at) throw new Error("give either schedule or at — not both");
  if (!schedule && !at) throw new Error("a schedule (cron / 'every Nm') or a one-shot at is required");
  if (schedule) parseSchedule(schedule);
  if (at && !Number.isFinite(Date.parse(at))) throw new Error(`at must be an ISO date/time: ${at}`);
}
