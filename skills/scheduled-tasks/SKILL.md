---
name: scheduled-tasks
description: Schedule recurring or one-shot prompts for an agent through teapot's built-in `schedule` namespace — use when asked to create, edit, pause/resume, run now, delete, or inspect scheduled tasks (reminders, daily reports, recurring checks, automations).
---

# Scheduled tasks (`schedule` namespace)

Teapot can deliver a prompt to an agent on a cron/interval schedule or once at a future time.
The task-management tools are **not** in the default tool list: they live in the built-in
`schedule` namespace, hidden behind the same discovery tools as MCP servers.

## How to reach the tools

1. Load the schemas:

   ```json
   search_tools({ "server": "schedule", "query": "" })
   ```

   (or `search_tools({ "query": "schedule create" })`). The result lists tool_ids such as
   `["builtin:schedule","create"]` and their input schemas.
2. Run one with `run_tool`:

   ```json
   run_tool({
     "tool_id": "[\"builtin:schedule\",\"create\"]",
     "arguments": { "name": "Morning report", "schedule": "0 9 * * 1-5", "prompt": "Check open PRs and report blockers." }
   })
   ```

   `schedule/create` also resolves as a tool_id spelling, but copying the returned id is safest.

## Available actions

| tool | what it does |
|---|---|
| `schedule/list` | all tasks with id, name, agent, schedule/at, enabled, next/last run, lastStatus, runs |
| `schedule/create` | create a task: `prompt` required; exactly one of `schedule` or `at`; `agent` defaults to the calling agent |
| `schedule/update` | change fields by `id`; `enabled: false` pauses, `true` resumes; providing `schedule` or `at` replaces the other kind |
| `schedule/remove` | delete by `id` |
| `schedule/run` | run now (does not wait for the next fire; works even when paused) |
| `schedule/history` | recent runs of a task (`started`, `error`, `missed`) newest first |

## Schedules

- **Recurring cron**: 5 fields `minute hour day-of-month month day-of-week` (0–7, 7 = Sunday).
  Examples: `0 9 * * 1-5` weekdays 09:00; `*/30 * * * *` every 30 minutes; `0 3 1 * *` monthly.
- **Recurring interval**: `every 30m`, `every 2h` (seconds round to minutes).
- **One-shot**: `at` = ISO datetime in the future (e.g. `2026-12-31T09:00:00Z`). It fires once
  (within a 60s grace), then the task disables itself. If the harness was stopped at the time, the
  task is marked `missed` and disabled — it is not replayed.
- Times are evaluated in the harness's local timezone. Use cron for exact wall-clock times;
  `every N` recalculates from the fire time.

## What the prompt should say

- The prompt is sent to the target agent as a scheduler prompt (`scheduler:<task id>`); it runs in
  that agent's normal session with its context, and the result lands in that agent's timeline /
  completion notifications. There is no separate chat delivery to configure.
- **Make it self-contained.** Do not rely on the chat where the task was requested. Say what to
  check, how often, and whether to notify only when something is wrong (e.g. "Only report if a
  storm warning is in effect; otherwise reply with no findings.").
- `forked: true` forks the agent's branch before sending the prompt — use it when each run should
  be isolated from the ongoing conversation.
- `agent` defaults to **you** (the calling agent). Set `agent` to another agent id only when the
  operator asks to schedule work for a different agent.

## Typical flow

1. `schedule/list` first if the operator refers to an existing task ("my daily report", "pause it").
2. Create or update, then report the task id, schedule, and next fire time back to the operator.
3. To change a schedule: `update` with `id` + the new `schedule`/`at`; to pause: `update` with
   `enabled: false`.
4. To test immediately: `run` with `id` (it dispatches the prompt now).
5. Inspect `history` (or `list`'s last/lastStatus) when a task did not seem to fire.

Do not edit `config.json` or `tasks` by hand; the namespace keeps validation, persistence, and the
live scheduler in sync.
