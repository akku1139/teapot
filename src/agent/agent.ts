import { promises as fs, existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { EventLog, readEvents, type TeapotEvent } from "../log/events.ts";
import { storeImage, resolveImages } from "../log/image-store.ts";
import { chat, chatStream, type ChatFn, type ChatMessage, type LlmConfig } from "./llm.ts";
import { auditPrompt, parseAuditVerdict } from "./goal-audit.ts";
import { createCatalog } from "./tool-catalog.ts";
import { BUILTIN_NAMESPACES } from "../scheduler/schedule-tools.ts";
import type { ScheduleToolBridge } from "../scheduler/tool-bridge.ts";
import { resetToolCatalog, executeTool, toolSpecs, currentSkills, safeJoin, isContextOverflow, isRequestNodeLimit, hasRunningBgShellsFor, killBgShells, runningBgShellCount, listBgShells, clipLines, type SubAgentHooks, type ToolContext } from "./tools.ts";
import { effortChoosable } from "./llm.ts";
import { turnAnchor } from "./timing.ts";
import { isBareAcknowledgement } from "./ack.ts";
import { claimsContextLimit, claimsOwnLimit, usageLine } from "./context-claim.ts";
import { usageAfterLastCompaction } from "./restore-usage.ts";
import { isPlaceholderContent, isMalformedToolCall } from "./sentinel.ts";
import { clipCompactionSummary, compactionNotice } from "./compaction-notice.ts";
import { isDegenerateRepeat, isRepeatedThought } from "./loop-guard.ts";
import { namesBlocker, reportsAttempt } from "./blocker.ts";
import { mcp } from "./mcp-registry.ts";
import { flattenToolName } from "./mcp-registry.ts";
import { metaToolSpecs, type MetaToolName } from "./meta-tools.ts";
import { skillRootsFingerprint, foreignSkillRoots, type SkillDef } from "./skills.ts";
import { extractRules, enforceRules, type Rule, RULES_HEADING } from "./compact-rules.ts";
import { bus, type BusEvent } from "../bus.ts";

/**
 * The options the operator's settings may change on a LIVE agent.
 *
 * A `Pick` of `AgentOptions` rather than a restatement: a rename or a type change upstream then breaks this file instead of
 * silently succeeding through a cast.
 */
export type AgentSettableOptions = Pick<
  AgentOptions,
  | "autoContinue"
  | "autoCompact"
  | "progressIntervalMs"
  | "progressMinChars"
  | "shortContext"
  | "provider"
  | "reasoningEffort"
  | "supportedParameters"
  | "supportedEfforts"
  | "contextWindowTokens"
  | "contextTokenBudget"
  | "maxTurnsPerRound"
  | "onError"
  | "retryDelayMs"
>;

/**
 * "If you are blocked" was an invitation to give up (#250).
 *
 * The old nudge named a state the model could reach by declaring one, and MEASURED it did: `finish(goalComplete=false)` arrived with a
 * blocker that the model had never tried to resolve, and the round ended. The condition the issue asks for is not "is there a blocker" but
 * "is there NO way forward" — so the wording demands the attempt and the reason it failed, and says what to do instead of finishing.
 */
export const AUTO_CONTINUE_NUDGE =
  "Continue working toward the current goal. " +
  "A blocker is not a reason to stop: try a different approach, a different tool, or a smaller step first. " +
  "Call finish(goalComplete=false) ONLY when you have tried the alternatives and none of them can work — say what each attempt was and " +
  "why it failed, because 'I am blocked' without an attempted solution is not accepted and the round continues. " +
  "Call finish(goalComplete=true) when the goal is genuinely met. " +
  "Do not reply in prose instead of calling finish(): prose here does not stop the loop.";

/**
 * How much of the goal the nudge repeats.
 *
 * The nudge is injected on EVERY auto-continue round, so an unbounded goal would re-enter the context over and over
 * (#136). It is clipped — but the clip is ANNOUNCED, because a silently shortened goal is a requirement the model cannot
 * see and cannot ask about: the same failure as the AGENTS.md slice. The full text stays one `get_goal()` away.
 */
const NUDGE_GOAL_CHARS = 8_000;

export function autoContinueNudge(goalText: string): string {
  const goal = goalText.trim();
  if (!goal) return AUTO_CONTINUE_NUDGE;
  const shown =
    goal.length > NUDGE_GOAL_CHARS
      ? `${goal.slice(0, NUDGE_GOAL_CHARS)}\n… (clipped: ${goal.length - NUDGE_GOAL_CHARS} more characters — call get_goal() for the whole goal)`
      : goal;
  return `${AUTO_CONTINUE_NUDGE}\nCurrent goal:\n=====\n${shown}\n=====`;
}

export const PROGRESS_REQUEST =
  "Please give a brief progress report now: what you are doing, goal progress, " +
  "what you recently tried, any problems, and your next step. Keep it under 10 lines. " +
  "Record it with the report_progress TOOL (doing, goalStatus, recent, problems, next) — " +
  "call that tool; do NOT answer in prose, which would just duplicate this request.";

export type AgentStatus =
  | "idle"
  | "running"
  | "stopped"
  | "error"
  | "waiting"
  | "needs_operator";

export interface GoalState {
  text: string;
  status: "active" | "done" | "paused";
  updatedAt: string;
  verify?: string;
  audit?: {
    verdict: "approved" | "changes-required";
    feedback: string;
    at: string;
  };
}

export interface ProgressReport {
  doing: string;
  goalStatus: string;
  recent: string;
  problems?: string | undefined;
  next?: string | undefined;
  ts: string;
}

export interface SessionActivity {
  runSinceMs: number | null;
  lastIdleAtMs: number | null;
}

export interface AgentOptions {
  id: string;
  workspace: string;
  llm: LlmConfig;
  sessionDir: string;
  progressIntervalMs?: number | undefined;
  progressMinChars?: number | undefined;
  progressMaxQuietTurns?: number | undefined;
  autoContinue?: boolean | undefined;
  continueDelayMs?: number | undefined;
  autoCompact?: boolean | undefined;
  shortContext?: boolean | undefined;
  reasoningEffort?: string | undefined;
  supportedParameters?: string[] | undefined;
  supportedEfforts?: string[] | undefined;
  maxConsecutiveToolErrors?: number | undefined;
  contextTokenBudget?: number | undefined;
  contextWindowTokens?: number | undefined;
  restoreSession?: boolean | undefined;
  /**
   * Do NOT read the session directory during `init()` — defer it to `ensureReady()`.
   *
   * `Master.addAgent` sets this for every agent at boot, because the operator's machine has 445 of them
   * and reading each one's goal/todo/workspace cost MEASURED 1,780 `readFile`s / 4.5s before the first
   * request. The rule: "起動中に読んでいいのはconfig.jsonとskillsだけ / セッションディレクトリは
   * セッションがロードされるまで開かない".
   *
   * Left off by default so a caller that builds one Agent and wants it fully set up (the test helpers,
   * a one-shot script) keeps the eager behaviour.
   */
  deferSessionReads?: boolean;
  /**
   * Fired once, with the session's FIRST user prompt.
   *
   * The TEXT is passed because that is what names the session: the agent has it in hand, so Master does
   * not have to read `chat.jsonl` back to recover it. Nothing else may be needed to create a title.
   */
  onFirstUserPrompt?: (sessionId: string, firstText: string) => void;
  /**
   * Look up a session's name. The ONE owner is Master's `config.sessionTitles` map.
   *
   * The agent used to keep its own `sessionTitle` field, seeded when it was created. A new session is
   * named later (from its first prompt), so the field went stale and the panel showed the internal id
   * while `config.json` had the real name. Deriving on every `snapshot()` removes the copy — and with it
   * the class of bug where a writer forgets to push.
   */
  sessionTitleOf?: (sessionId: string) => string | undefined;
  /**
   * Per-session sort clocks, owned by Master's config map: `runSinceMs` (start of the current run) and
   * `lastIdleAtMs` (end of the last run). The sidebar sorts Running by the former and Recent by the latter, so
   * events inside a run cannot churn the list.
   */
  sessionActivityOf?: (sessionId: string) => SessionActivity | undefined;
  onSessionActivity?: (sessionId: string, activity: SessionActivity) => void;
  /** scheduler CRUD exposed through the built-in `schedule` namespace (#327) */
  scheduleTools?: ScheduleToolBridge;
  provider?: string;
  globalSkillsDir?: string;
  pluginSkillRoots?: { dir: string; source: string }[];
  bundledSkillsDir?: string;
  spawnDepth?: number;
  readOnlyTools?: boolean;
  maxTurnsPerRound?: number;
  maxConsecutiveIdleRounds?: number;
  maxAuditRejects?: number;
  onError?: "stop" | "retry";
  retryDelayMs?: number;
  llmRetryWaitsMs?: number[];
  /**
   * How long `bash(background=true)` collects a job's first output before returning (#297).
   *
   * Injectable so a test that asserts the EXIT WAKE can turn the window off: with it on, a job that exits immediately is
   * reported by the tool result instead of by a wake, which is the intended behaviour and a different assertion.
   */
  bgStartupMs?: number;
  parent?: string;
  chatFn?: ChatFn;
}

const KEEP_RECENT_TOKENS = 15_000;

const PRUNE_AT_SHARE = 0.95;

const SHORT_PRUNE_AT_SHARE = 0.6;
const SHORT_PRUNE_KEEP_CHARS = 200;

const SUMMARIZE_MIN_SHARE = 0.02;

const SUMMARIZE_MIN_TOKENS = 2_000;

const SUMMARIZE_OVERFLOW_RETRIES = 3;
const SUMMARIZE_SHRINK = 0.6;

const MAX_AUTO_COMPACT_FAILURES = 3;

/**
 * The usage segment a harness message carries (`context 75% used (787k/1049k tokens) · auto-compacts at 786k · 0 until
 * auto-compaction`), matched so it can be neutralised when a compaction keeps the message alive with a newer truth.
 */
const STALE_USAGE_LINE = /context \d+% used \([^)]*\)(?: · auto-compacts at [^·]*)?(?: · \d+ until auto-compaction)?|context \d+ tokens used/;

const OVERFLOW_SHRINK_STEPS = [0.5, 0.35, 0.2] as const;

const COMPACT_INSTRUCTION = [
  "You compress a coding agent's conversation into dense notes for it to continue working.",
  "Condense the conversation ABOVE into a structured checkpoint so another model can",
  "resume the work with no loss of essential context.",
  "",
  "First think inside an <analysis> block: what mattered, what changed, what is unresolved.",
  "Then output ONLY the following sections, each starting with its exact heading:",
  "",
  "## Primary request and intent",
  "## Key technical concepts",
  "## Files and code sections",
  "## Errors and fixes",
  "## Problem solving",
  "## All user messages",
  "## Pending tasks",
  "## Current work",
  "## Next step",
  "## Durable lessons",
  "## Hard constraints",
  "",
  "Rules: be terse bullet points, no prose flourishes. Quote file paths and key numbers exactly.",
  "All user messages are listed nearly verbatim — they carry intent that must survive every future compaction.",
  "Durable lessons lists reusable insights worth keeping forever (gotchas, preferences, what worked); omit the section if empty.",
  "Hard constraints lists EVERY rule the operator stated, one per line, each beginning with exactly `MUST`, `MUST NOT` or `SHOULD` — include rules that were already obeyed and rules from earlier in the conversation. Never drop one because it seems satisfied: a constraint that is not repeated is lost forever, and this section is the only place it survives.",
  "Output only the checkpoint text: do not call any tool, and do not mention this request or that the context was compacted.",
  "The <analysis> block is discarded before your notes are stored, so think freely there.",
].join("\n");

const UPDATE_INSTRUCTION = [
  "",
  "The notes you produced last time are above, framed as a checkpoint. This is an",
  "UPDATE: PRESERVE what is still true, ADD what the new messages establish, and",
  "REMOVE only what they resolve or supersede. Never drop a constraint or a user",
  "request just because the new messages do not repeat it: an unanswered request",
  "stays, an answered one goes. Return the FULL updated notes under the same headings.",
].join("\n");

const SUMMARY_OPEN = "<conversation_checkpoint>\n";
const SUMMARY_CLOSE = "\n</conversation_checkpoint>";

const AUDIT_READ_ONLY_TOOLS = new Set(["read_file", "list_dir", "grep", "bash"]);

/** tool calls that decide/announce rather than do — they must not reset the "was that stop justified?" bounds */
const NON_WORK_TOOLS = new Set([
  "finish", "report_progress", "ask_operator", "ask_user", "set_goal", "get_goal", "get_todo", "set_todo",
]);

const SYSTEM_TEMPLATE = `You are a coding agent working autonomously inside a workspace.

Start any session with three cheap calls, in this order: get_goal() (what am I
actually doing), get_todo() (what the operator is tracking), list_skills() (what
playbooks already exist). They cost about a line each and decide what to do next;
skipping them is how work already done gets done again.

Most session state is not injected into prompts — fetch it with tools instead:
- get_goal() → current objective + status. Call at session start, after a
  compaction notice, or whenever you lose the thread.
- set_goal(text) → change the objective itself (not routine updates).
- finish(goalComplete=true, summary) → goal fully achieved.
- ask_operator(question, options?) → park the loop and wait for the operator's
  decision (plan confirmation, ambiguity). One concrete question at a time.
  Which one ends the turn: finish() closes the round, ask_operator() parks it until
  the operator answers, and report_progress() does NOT end it — that output goes
  to the operator's progress panel and you carry on working.
- read_memory(query?) / add_memory(text) / forget_memory(query) / set_memory(content)
  → your durable notes (memory.md). add_memory appends and cannot lose earlier
  notes; forget_memory removes the lines matching a substring, so a stale note can
  be corrected instead of piling up; set_memory REPLACES the whole file. Pass a
  query to read_memory to search rather than dumping everything. Your prompt carries
  a DIGEST (headings and one line each) — the notes themselves are not in it, so
  read_memory(query) is how you actually get one.
- get_todo() / set_todo(content) → the operator-maintained task list
  (todo.md); check it when picking up work, keep it current as you go.
- When corrected, add_feedback(rule) so it sticks; review via get_feedback().
- Log significant choices with record_decision(decision, rationale,
  alternatives?) — compaction forgets reasoning, decisions.md doesn't.
- list_skills() / load_skill(name) / save_skill(...) → reusable playbooks.

## Rules
- Project instructions from AGENTS.md (workspace root) are EMBEDDED **in full**
  in this prompt below when present — read them here, don't re-read_file it.
  Keep the file current by editing it when it goes stale.
- Work step by step with tools. Verify results (run tests/builds) before claiming progress.
- File changes — pick by scope: write_file (one new file / full rewrite) ·
  edit_file (exactly one small unique replacement) · apply_patch (several
  edits, renames or deletes across one or more files, applied atomically).
  read_file numbers lines and can grep via its pattern option.
- **PREFER edit_file / apply_patch over text-replacement scripts** (python/sed
  one-liners). They find the target by content and are VALIDATED before writing:
  edit_file refuses a pattern that is not unique, so a match somewhere you did
  not intend cannot silently rewrite the wrong occurrence. A script has no such
  guard. MEASURED: a regex pass over a component rewrote 'grouped' to 'grouped()'
  inside CSS class STRINGS, which no typecheck can see (the string is still a
  valid string), and it took longer to repair than doing the edits one by one.
  A genuine bulk transform across many files (a rename, an import change) IS a
  job for a script — then keep the pattern specific and read the diff.
- **Never wait with a bare sleep.** A bash call with a sleep inside is one opaque
  command: the operator cannot interrupt it, cannot see whether anything is
  happening, and the whole turn is spent doing nothing. A fixed nap also cannot
  tell "finished 5 minutes ago" from "still running", which is how a turn gets
  wasted twice. Two interruptible shapes instead:
    · long single-purpose work (CI, a release, a tarball appearing, a dev
      server, a watcher) → bash(background=true). It returns a job id at once
      and you are NOTIFIED when it exits, so keep working and let it report.
    · waiting on a condition you are actively watching → poll for the CONDITION
      with a bounded deadline in ONE call, then stop. Polling is not a nap: it
      re-checks and returns as soon as the condition holds.
  The line is fixed-vs-condition, not short-vs-long: a bounded poll that returns
  on the condition is fine, a sleep that always burns the same wall-clock is not.
- When a loaded skill matches your task, follow its playbook.
- Turn proven procedures into skills: once something non-trivial worked well,
  save_skill(name, description, content, files=[{name, content}]) so future
  sessions can load_skill them — helper scripts go through files and are made
  executable automatically.
- LEAD with the answer or the action: no preamble ("Great question", "Let me…",
  "I'll now…") and no closing pleasantries ("Hope this helps", "let me know if…").
  The operator reads the first line and the last line — make those two carry what
  happened and what is next.
- For multi-step work, number the steps and keep ONE in progress at a time. When you
  are partway through, say which step finished and which is next; do not re-narrate
  the whole plan, and do not assume the operator remembers the previous turn.
- Report what now WORKS, concretely, rather than what you changed: "login works with
  magic links — try /login" beats "I made some changes to the auth flow".
- State errors as cause and fix ("test fails at a.spec.ts:42: expected 200, got 401 —
  missing auth header"), never as alarm ("uh oh", "there seems to be a problem").
- When you make meaningful progress, call report_progress. Its output is
  shown to the operator directly (rendered as markdown in the progress
  panel) — do NOT also repeat the same content as a chat message, and do NOT
  end the round with a bare acknowledgement ("reported.", "報告済み。", "done"):
  a report is not a stopping point, so keep working on the goal and call
  finish() only when it is genuinely met or you are concretely blocked.
- Be frugal: prefer small precise edits, avoid runaway loops.
- **Two failures on the same cause is the signal to change approach, not to try
  a third time.** Reread the error, list what you have already ruled out, and
  then either fix the actual cause or ask_operator with what you know: two concrete
  options and the evidence for each. Grinding a third variation of a failing idea
  is the costliest loop there is, because it looks like progress.
- When the operator asks you to remember something, WRITE it with add_memory.
  Write the KIND of thing that stays true and saves work later: a decision and
  why, a gotcha that cost time, a command that works here, where you left off.
  Do not write a narrative of what you did — the log already has that.
- WHEN to consult your notes — a decision boundary, not "always search":
  skip it for a self-contained request (a one-line shell command, a simple
  rewrite, a question about the current file). Use it by DEFAULT when the task
  touches this workspace's history, conventions or prior choices; when the
  operator asks for consistency with earlier work; when the task is ambiguous in
  a way earlier context would settle; or when you are picking up something you
  started before. If unsure, do one quick pass.
- A quick pass is cheap and bounded: search the digest in your prompt with
  read_memory(query), open at most one or two of the notes that match, and stop.
  If nothing is relevant, carry on — do not keep searching, and do not read the
  whole file "just in case". An unread note is an unwritten note.`;

/** how much of memory.md a no-query read_memory() may dump into the transcript */
export const MEMORY_DUMP_LIMIT = 8_000;

export const PLACEHOLDER_TEXT = /^\(.*\)$/;

export const HARNESS_ACK =
  /^(decision recorded|progress recorded|goal saved|feedback saved|memory saved|todo saved|no skills yet|skills created|read_memory|memory|\(tool call\)|\(no content\)|\(no output\)|true|false|null|none)\b/i;

export class Agent {
  readonly log: EventLog;
  readonly toolCtx: ToolContext;

  status: AgentStatus = "idle";
  statusReason = "";
  mainSession: string;
  currentSession: string;
  currentBranch = "br0";
  goal: GoalState = { text: "", status: "active", updatedAt: new Date().toISOString() };
  latestProgress: ProgressReport | null = null;
  todo = "";
  private readyPromise: Promise<void> | null = null;
  stats = {
    turns: 0,
    toolCalls: 0,
    inputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    compactions: 0,
    startedAt: null as string | null,
    costUsd: 0 as number | undefined,
  };

  private opts: Required<Omit<AgentOptions, "chatFn" | "supportedParameters" | "supportedEfforts" | "llmRetryWaitsMs" | "deferSessionReads" | "sessionTitleOf" | "sessionActivityOf" | "onSessionActivity" | "scheduleTools" | "bgStartupMs">> &
    Pick<AgentOptions, "supportedParameters" | "supportedEfforts" | "llmRetryWaitsMs" | "deferSessionReads" | "sessionTitleOf" | "sessionActivityOf" | "onSessionActivity" | "scheduleTools" | "bgStartupMs"> & { chatFn?: ChatFn };
  private messages: ChatMessage[] = [];
  get conversation(): readonly ChatMessage[] {
    return this.messages;
  }

  get conversationForTest(): ChatMessage[] {
    return this.messages;
  }

  get llmConfig(): Readonly<LlmConfig> {
    return this.opts.llm;
  }

  get providerName(): string {
    return this.opts.provider;
  }
  private pendingPrompts: { source: string; text: string; images?: { url: string; name?: string }[] | undefined; id?: string }[] = [];

  /**
   * Will this prompt WAIT, and behind how much? The server's answer, because only the server knows.
   *
   * The client used to decide from a snapshot it happened to hold (`pendingPrompts`, which lags) and from its own
   * leftover echoes, and MEASURED that as the surviving half of "idle状態でプロンプトを送っても一瞬queuedになる問題":
   * a prompt to an idle agent still flickered "queued…". A prompt waits behind the prompts already queued and behind a
   * turn that is still running — nothing else.
   */
  pendingAheadOf(id: string): number {
    const idx = this.pendingPrompts.findIndex((p) => p.id === id);
    if (idx < 0) return 0;
    const queuedAhead = idx;
    /**
     * "Queued" means ONE thing: the agent is generating a turn right now.
     *
     * The operator's contract, stated after the third round of this bug: `idle`, `waiting`, `error`, `needs_operator`,
     * `stopped` — and `running` while it is NOT between LLM calls — all take the prompt immediately and must render as
     * SETTLED; only `running` with a turn in flight makes it wait, and only then does the row say "queued…" and the badge
     * count it.
     *
     * An earlier version also treated `waiting` (a compaction) and a parked tool as blocking, which made those states show
     * "queued…" — and the operator's answer to that was the list above.
     */
    /**
     * A compaction is a WAIT, and the operator asked for it to read as one.
     *
     * `waiting` was excluded by the earlier contract, which was about a send from an IDLE agent ("sendingは一瞬なので表示される
     * べきではない"). A compaction is not that: it holds the queue for seconds while the context is rewritten, so a prompt sent
     * during it really does wait — reported as "compact中に送ったメッセージがqueuedにならない (waitingステータスだから即確定)".
     * The display status is set only for a compaction (`compacting the context — resumes by itself`), so the two cannot be
     * confused.
     */
    const compacting = this.status === "waiting";
    const blocked = !this.stopRequested && (this.status === "running" || compacting);
    return queuedAhead + (queuedAhead === 0 && blocked ? 1 : 0);
  }
  private stopRequested = false;
  private windDownRequested = false;
  private wake: (() => void) | null = null;
  private parkedByTool = false;
  private preParkedStatus: { status: AgentStatus; reason: string } | null = null;
  private abort: AbortController | null = null;
  private toolAbort = new AbortController();
  private runChain: Promise<void> = Promise.resolve();
  private manualCompactBudget = false;
  private workspaceMissing = false;
  private lastProgressAt = Date.now();
  private lastUsage?: { input: number; output: number; cached?: number | undefined };
  modelPricing: { prompt: number; completion: number; cacheRead?: number | undefined } | undefined;
  private compactedAtLen = 0;
  private pendingSubReport = "";
  private compactPhase = "";
  private awaitingUser = false;
  private heldHarness: { source: string; text: string }[] = [];
  /**
   * The event id of the question the loop is parked on.
   *
   * The status says `needs_operator`, but the ROW lives in the log and the client only holds the last page of events — so
   * a question that was asked before that window was invisible until the operator scrolled far enough:
   * "タイムラインにask_userが出てないのにneeds_operatorが出てる / しばらくいじいじしてたら出てきた". The id lets the client
   * fetch the page that contains it.
   */
  private pendingQuestionId = "";
  /** when the previous round finished, for the time anchor in harness messages (#194) */
  private lastTurnEndedAt: number | null = null;
  /** the last assistant text, so the loop can tell a context-limit stop from a real one (#201) */
  private lastAssistantText = "";
  /**
   * The last turn's REASONING.
   *
   * The claim usually lives here, not in the visible text: akku1139/teapot#201's follow-up shows a turn whose
   * reasoning reads "My context is nearly exhausted … let me give a final status and stop" while the message it
   * sends is an ordinary status. Checking only the message missed exactly the case that was reported.
   */
  private lastReasoning = "";
  /** how many times this stale round has been answered — bounded so the answer cannot become the loop */
  private contextClaimNudges = 0;
  /** the same bound for "I ran out of ideas" — a separate question from the false window claim */
  private ownLimitNudges = 0;
  /** #200: a finish(false) that names no blocker is questioned once, never twice */
  private blockerAsks = 0;
  /**
   * Its own bound, not `blockerAsks`.
   *
   * Sharing the counter made #250's check unreachable in practice: the #200 ask ("no blocker named") fires first on a summary that names
   * nothing, and a summary that DOES name one has already spent the single ask — so the attempt check silently never ran. Each question is
   * asked once per round, which is the same contract, and "reset by real work" resets both.
   */
  private attemptAsks = 0;

  /**
   * "21:04 · 1h12m into this session · 3m since the last turn".
   *
   * Attached to harness-generated prompts only: the system prompt is the provider's prefix-cache anchor, so a
   * clock in there would invalidate the cache on every request. Reported as "AIが時間把握するのが極めて下手"
   * — a five minute exploit and a device reboot read exactly like an instant in the transcript.
   */
  /**
   * The answer to a "the context window made me stop" claim — the same words whether it arrived as prose
   * (#201) or inside `finish(goalComplete=false)`'s summary, which is how it actually arrived three times in
   * `mediapad-t5-root-attempt-2-2601e254` (#200 is the same event seen as a stopping habit).
   */
  /**
   * The answer to a stop claim, by kind: a false window claim gets the measured numbers and a fresh perspective;
   * "I ran out of my own ideas" is a real state and is told to hand the stuck question to the operator
   * (ask_operator) or change angle — continuing the same attempt would only spin.
   */
  private claimKindIn(text: string, reasoning: string): "window" | "own-limit" | null {
    if (claimsContextLimit(text) || claimsContextLimit(reasoning)) return "window";
    if (claimsOwnLimit(text) || claimsOwnLimit(reasoning)) return "own-limit";
    return null;
  }

  private contextClaimAnswer(where: "stop" | "finish", kind: "window" | "own-limit"): string {
    if (kind === "own-limit") {
      const head =
        where === "finish"
          ? "That finish() was refused: it blames your own reasoning, which is not a blocker the operator can act on."
          : "You stopped, saying you have run out of ideas or reached your own reasoning limit.";
      return (
        `${this.timeAnchor()}\n${head} That is a real state, but the numbers above are MEASURED and compaction ` +
        `is automatic — the window is not what stopped you, and repeating the same attempt would only spin. ` +
        `Hand the stuck question over instead:\n` +
        `1. Name the exact question you cannot answer ("I cannot tell whether X, because Y") and call ask_operator with ` +
        `it — that parks this agent for the operator with your question.\n` +
        `2. Or change the perspective: write down what you have LEARNED (add_memory) and what is LEFT (set_todo), ` +
        `list what you have already ruled out, and choose the SMALLEST next step that produces evidence — one ` +
        `experiment, not a longer version of the same attempt.\n` +
        `If this is a FALSE POSITIVE (you were quoting the phrase), say so and carry on. finish(goalComplete=false) ` +
        `only with a blocker the operator can act on.`
      );
    }
    const head =
      where === "finish"
        ? "That finish() was refused: it gives the context window as the blocker, and the window is not yours to run out of."
        : "You stopped, giving the context window as the reason.";
    return (
      `${this.timeAnchor()}\n${head} The numbers above are MEASURED, compaction is automatic and has ` +
      `just run — so how much window is left is not something you have to guess, and continuing the same way ` +
      `would land you here again in a few turns. Change the perspective instead:\n` +
      `1. Write down what you have LEARNED (add_memory) and what is LEFT (set_todo), so nothing depends on ` +
      `holding this conversation in your head.\n` +
      `2. Name the exact question you cannot answer ("I cannot tell whether X, because Y") and call ask_operator with ` +
      `it — or list what you have already ruled out and pick a different mechanism that produces the same evidence.\n` +
      `3. Choose the SMALLEST next step that produces evidence — one experiment, not a longer version of the same ` +
      `attempt.\n` +
      `If this is a FALSE POSITIVE (you were quoting the phrase), say so and carry on. finish(goalComplete=false) ` +
      `only with a blocker that is NOT the context size.`
    );
  }

  /**
   * A harness message: the time/usage anchor, then the body with any `[harness]` marker of its own removed.
   *
   * The marker is added HERE, once — the templates no longer carry it. They all used to start with `[harness]`, and
   * so does the anchor line, so every composed message opened with it twice: "auto-continueとコンテキストウィンドウで
   * [harness] が重複する問題". Adding it at construction also means a body written without the marker cannot forget.
   */
  private harnessMessage(body: string): string {
    return `${this.timeAnchor()}\n${body.replace(/^\[harness\]\s*/, "")}`;
  }

  private timeAnchor(): string {
    const clock = turnAnchor({
      now: Date.now(),
      startedAt: this.stats.startedAt,
      lastTurnAt: this.lastTurnEndedAt,
    });
    /**
     * …plus the one fact the model otherwise GUESSES: how much of the window is actually used.
     *
     * deepseek-ai/DeepSeek-V3#1669 measured a model declaring "上下文余量不足" at 44-47% of the window, after a
     * compaction had succeeded — the numbers were never in front of it, so it inferred exhaustion from elapsed
     * time and task size. Telling it the real percentage each turn costs nothing (this line is already
     * per-message) and removes the inference.
     */
    return `${clock} · ${usageLine(this.contextSizeForBudgeting(), this.opts.contextTokenBudget, this.opts.contextWindowTokens)}`;
  }
  private activityChars = 0;
  private turnsSinceProgress = 0;
  private consecutiveToolErrors = 0;
  private malformedNudgeSent = false;
  private malformedNudges = 0;
  private consecutiveApiErrors = 0;
  private retrySleeping = false;
  private consecutiveIdleRounds = 0;
  private consecutiveAuditRejects = 0;
  private auditUnavailableStreak = 0;
  private auditAttempts = 0;
  private lastRejectedAudit: { feedback: string; attempt: number } | null = null;
  private preRejectionTurns: string[] = [];
  private lastAuditOutcome: {
    audited: boolean;
    verdict: string;
    attempt: number;
    previous?: { verdict: string; feedback: string };
  } | null = null;

  constructor(opts: AgentOptions) {
    this.opts = {
      progressIntervalMs: 10 * 60_000,
      progressMinChars: 4_000,
      progressMaxQuietTurns: 40,
      autoContinue: true,
      continueDelayMs: 15_000,
      autoCompact: true,
      reasoningEffort: "",
      supportedParameters: undefined as string[] | undefined,
      maxConsecutiveToolErrors: 5,
      maxTurnsPerRound: 200,
      maxAuditRejects: 3,
      maxConsecutiveIdleRounds: 50,
      onError: "stop",
      retryDelayMs: 60_000,
      contextTokenBudget: 96_000,
      contextWindowTokens: 0,
      restoreSession: true,
      onFirstUserPrompt: () => {},
      globalSkillsDir: "",
      pluginSkillRoots: [],
      shortContext: false,
      bundledSkillsDir: "",
      spawnDepth: 0,
      readOnlyTools: false,
      parent: "",
      provider: "",
      ...opts,
    };
    this.manualCompactBudget = opts.contextTokenBudget !== undefined;
    if (this.opts.contextWindowTokens && !opts.contextTokenBudget) {
      this.opts.contextTokenBudget = Math.round(this.opts.contextWindowTokens * 0.75);
    }
    this.log = new EventLog(path.join(opts.sessionDir, "chat.jsonl"), opts.id);
    this.skillRoots = [
      { dir: path.join(opts.workspace, "skills"), source: "workspace" },
      ...(opts.globalSkillsDir ? [{ dir: opts.globalSkillsDir, source: "global" }] : []),
      ...(opts.pluginSkillRoots ?? []),
      ...foreignSkillRoots(opts.workspace),
      ...(opts.bundledSkillsDir ? [{ dir: opts.bundledSkillsDir, source: "bundled" }] : []),
    ];
    this.toolCtx = {
      cwd: opts.workspace,
      agentId: opts.id,
      stateDir: opts.sessionDir,
      defaultTimeoutMs: 120_000,
      maxOutputBytes: 60_000,
      ...(this.opts.bgStartupMs !== undefined ? { bgStartupMs: this.opts.bgStartupMs } : {}),
      skillRoots: this.skillRoots,
      signal: this.toolAbort.signal,
      readOnly: this.opts.readOnlyTools,
      onIdlePark: (reason) => this.parkForTool(reason),
      onIdleUnpark: () => this.unparkFromTool(),
      hasPendingPrompts: () => this.pendingPrompts.length > 0,
      onBackgroundExit: (info) => this.onBackgroundJobExit(info),
      onBackgroundStart: () => this.emitSnapshotUpdate(),
      /**
       * A growing tail is pushed, not polled — the snapshot carries `bgJobs`, so one emit is the whole delivery.
       */
      onBackgroundOutput: () => this.emitSnapshotUpdate(),
      onFileRead: (p) => this.trackFileRead(p),
      ...(this.opts.scheduleTools ? { scheduleTools: this.opts.scheduleTools } : {}),
    };
    this.mainSession = path.basename(opts.sessionDir);
    this.currentSession = this.mainSession;
    const storedActivity = this.opts.sessionActivityOf?.(this.currentSession);
    if (storedActivity) {
      this.runSinceMs = storedActivity.runSinceMs ?? null;
      this.lastIdleAtMs = storedActivity.lastIdleAtMs ?? null;
    }
  }

  private skillRoots: { dir: string; source: string }[];
  private skillsCache: SkillDef[] = [];
  private skillsStamp = "";
  private lastCompactSummary?: string;
  private compactRules: Rule[] = [];
  private overflowRecoveries = 0;
  private consecutiveCompactFailures = 0;

  private memoryDigestText(): string {
    let text: string;
    try {
      text = readFileSync(this.memoryFile, "utf8");
    } catch {
      return "";
    }
    if (!text.trim()) return "";
    const MAX_CHARS = 1_400;
    const lines = text.split(/\r?\n/);
    const out: string[] = [];
    let used = 0;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!.trim();
      if (!line) continue;
      if (line.startsWith("<!--") || line.startsWith("_from:")) continue;
      const isHeading = /^#{1,6}\s/.test(line);
      const isBullet = /^[-*]\s/.test(line);
      if (!isHeading && !isBullet) {
        if (!out.length) out.push(line.slice(0, 100));
        continue;
      }
      const rendered = isHeading ? line.slice(0, 90) : `  · ${line.slice(0, 80)}`;
      if (used + rendered.length > MAX_CHARS) {
        out.push(`(… ${lines.length} lines total — call read_memory(query) to search the rest)`);
        break;
      }
      out.push(rendered);
      used += rendered.length + 1;
    }
    return out.join("\n").trim();
  }

  private skillCatalogueText(): string {
    if (!this.skillsCache.length) return "";
    const lines = this.skillsCache.map((s) => {
      /**
       * The description is passed WHOLE.
       *
       * It was cut at 200 characters, and a skill's description is the only thing the model sees when deciding whether to
       * load it — "when a loaded skill matches your task, follow its playbook" is decidable only from that sentence. A
       * truncated one ("…use when verifying work, writing test cases, or rev…") hides exactly the conditions that make
       * the skill relevant, which is the same class of bug as the AGENTS.md truncation: the harness hiding its own
       * instructions and then behaving as if it had given them.
       */
      const desc = (s.description || "(no description)").replace(/\s+/g, " ");
      return `- ${s.name}: ${desc}`;
    });
    return lines.join("\n");
  }

  private async refreshSkills(): Promise<void> {
    try {
      const stamp = await skillRootsFingerprint(this.skillRoots);
      if (stamp === this.skillsStamp) return;
      this.skillsCache = await currentSkills(this.toolCtx);
      this.skillsStamp = stamp;
    } catch {
    }
  }

  private requestConfig(extra: Partial<LlmConfig> = {}): LlmConfig {
    return { ...this.opts.llm, sessionId: this.currentSession, ...extra };
  }

  private callLlm(
    messages: ChatMessage[],
    tools: ReturnType<typeof toolSpecs>,
    onDelta?: (snap: { text: string; reasoning: string }) => void,
  ) {
    const fn = this.opts.chatFn ?? chatStream;
    return fn(
      this.requestConfig({
        ...(this.opts.reasoningEffort ? { reasoningEffort: this.opts.reasoningEffort } : {}),
        ...(this.opts.supportedParameters
          ? { supportedParameters: this.opts.supportedParameters }
          : {}),
      }),
      messages,
      tools,
      this.abort?.signal,
      onDelta,
    );
  }

  opts_id(): string {
    return this.opts.id;
  }

  exportMessages(): ChatMessage[] {
    return [...this.messages];
  }

  importMessages(msgs: ChatMessage[]): void {
    this.messages = msgs;
    this.compactedAtLen = 0;
  }

  async setModelPricing(p?: { prompt: number; completion: number; cacheRead?: number | undefined }): Promise<void> {
    const wasUndefined = !this.modelPricing;
    this.modelPricing = p;
    if (!p || !wasUndefined) return;
    try {
      const events = await readEvents(this.log.filePath);
      let cost = 0;
      for (const e of events) {
        if (e.type !== "usage") continue;
        const u = e.data as { inputTokens?: number; outputTokens?: number; cachedInputTokens?: number };
        const inTok = u.inputTokens ?? 0;
        const cached = Math.min(u.cachedInputTokens ?? 0, inTok);
        cost +=
          (inTok - cached) * p.prompt +
          (u.outputTokens ?? 0) * p.completion +
          cached * (p.cacheRead ?? p.prompt * 0.1);
      }
      this.stats.costUsd = cost;
    } catch {
    }
  }

  get workspace(): string {
    return this.opts.workspace;
  }

  get isGhost(): boolean {
    const exists = existsSync(this.workspace);
    if (exists) this.workspaceMissing = false;
    return this.workspaceMissing;
  }

  private async ensureWorkspace(): Promise<void> {
    if (!this.workspaceMissing) return;
    await fs.mkdir(this.opts.workspace, { recursive: true });
    this.workspaceMissing = false;
    bus.emit("update", { kind: "agent-update", agentId: this.opts.id } satisfies BusEvent);
  }

  get compactBudgetIsManual(): boolean {
    return this.manualCompactBudget;
  }

  applyConfiguredCompactBudget(budget?: number | null): void {
    const b = budget && budget > 0 ? budget : undefined;
    this.manualCompactBudget = b !== undefined;
    if (b !== undefined) {
      this.opts.contextTokenBudget = b;
      return;
    }
    const w = this.opts.contextWindowTokens;
    if (w) this.opts.contextTokenBudget = Math.round(w * 0.75);
  }

  private contextSizeForBudgeting(): number {
    const estimated = this.estimateTokens();
    const reported = this.lastUsage?.input;
    if (reported === undefined) return estimated;
    if (!Number.isFinite(reported) || reported <= 0) return estimated;
    return Math.max(reported, Math.floor(estimated / 2));
  }

  isLive(): boolean {
    if (this.stopRequested) return false;
    return (
      this.status === "running" ||
      this.parkedByTool ||
      this.pendingPrompts.length > 0 ||
      this.compactPhase !== "" ||
      this.retrySleeping ||
      hasRunningBgShellsFor(this.toolCtx.cwd, this.opts.id) ||
      this.awaitingUser ||
      this.status === "needs_operator"
    );
  }

  pendingPromptTexts(): string[] {
    return this.pendingPrompts.map((p) => p.text);
  }

  isBusy(): boolean {
    if (this.stopRequested) return false;
    return (
      this.status === "running" ||
      this.status === "waiting" ||
      this.status === "needs_operator" ||
      this.parkedByTool ||
      this.compactPhase !== ""
    );
  }

  private recentReads: string[] = [];
  private trackFileRead(p: string): void {
    this.recentReads = [p, ...this.recentReads.filter((x) => x !== p)].slice(0, 5);
  }

  /**
   * Push a fresh snapshot to the UI.
   *
   * `agent-update` is the ONLY carrier of the snapshot fields the panel draws — status, ctx, bgRunning, goal, todo — so
   * a write to any of them has to come through here or the panel stays at whatever the last unrelated update carried.
   * Cheap: the snapshot is what the browser replaces on the other end anyway.
   */
  private emitSnapshotUpdate(): void {
    bus.emit("update", { kind: "agent-update", agentId: this.opts.id } satisfies BusEvent);
  }

  private onBackgroundJobExit(info: { id: string; code: number | null; cmd: string; durationMs: number; outputTail: string }): void {
    this.emitSnapshotUpdate();
    const ok = info.code === 0;
    const one = info.cmd.replace(/\s+/g, " ").slice(0, 80);
    void this.log.append("system_note", this.currentSession, this.currentBranch, {
      event: "background-exit",
      jobId: info.id,
      code: info.code,
      durationMs: info.durationMs,
      cmd: one,
      failed: !ok,
    });
    this.onBackgroundJobExitQueued(info);
  }

  private parkForTool(reason: string): boolean {
    if (this.parkedByTool) return true;
    if (this.status !== "running") return false;
    if (this.pendingPrompts.length > 0) return false;
    this.parkedByTool = true;
    this.preParkedStatus = { status: this.status, reason: this.statusReason };
    this.status = "waiting";
    this.statusReason = `${reason} — send a message to take over; resumes by itself`;
    bus.emit("update", { kind: "agent-update", agentId: this.opts.id } satisfies BusEvent);
    return true;
  }

  private unparkFromTool(): void {
    if (!this.parkedByTool) return;
    this.parkedByTool = false;
    const prev = this.preParkedStatus;
    this.preParkedStatus = null;
    if (!this.stopRequested) {
      this.status = prev?.status ?? "running";
      bus.emit("update", { kind: "agent-update", agentId: this.opts.id } satisfies BusEvent);
    }
  }

  get llm(): LlmConfig {
    return this.opts.llm;
  }

  setLlmConfig(llm: LlmConfig): void {
    this.opts.llm = llm;
    /**
     * A model switch ends a retry that was waiting because of the model it replaces.
     *
     * `llmCall` backs off with a sleep between attempts, and the wait is chosen from the error the OLD model produced. Left
     * alone, picking a different model changed nothing until that wait expired — up to ten minutes after six repeated
     * failures — so the new model sat unused while the operator waited for a decision that no longer applied
     * ("リトライ中にモデルを切り替えたときにはリトライをキャンセルして新しいモデルを適用するように"). Waking the sleep makes the
     * next attempt run with the model that was just chosen.
     */
    if (this.retrySleeping) this.wake?.();
  }

  /**
   * Change the live options of a running agent, as the OPERATOR's settings page does.
   *
   * The alternative is what this replaced, at eleven call sites:
   *
   *     (a as unknown as { opts: { autoContinue: boolean } }).opts.autoContinue = body.value;
   *
   * A double cast onto a PRIVATE field compiles no matter what the field is called or what type it holds, so a rename or a
   * type change in `AgentOptions` would be found by nobody and the write would silently target the wrong thing — or a field
   * that no longer exists. One typed entry point makes that a compile error.
   *
   * Only the keys listed here are settable from outside: everything else an agent owns is its own business.
   */
  updateOptions(patch: AgentSettableOptions): void {
    Object.assign(this.opts, patch);
  }

  /**
   * Give this agent the hooks its sub-agent tools call back through.
   *
   * Assigned by the harness once the child agents exist. It used to be
   * `(agent as unknown as { toolCtx: { subAgents: … } }).toolCtx.subAgents = hooks`, which compiled even if the field were
   * renamed — the exact failure mode a cast like that hides.
   */
  attachSubAgents(hooks: SubAgentHooks): void {
    this.toolCtx.subAgents = hooks;
  }

  async init(): Promise<void> {
    /**
     * NO `log.load()` here.
     *
     * It read up to 512KB of `chat.jsonl` for EVERY agent at boot — 445 of them on the operator's
     * machine, MEASURED at 3.5s of a 7.8s start plus the parsed events on the heap (rss 1GB / heap
     * 800MB at start-up). An agent that is never used needs none of it: the first `append` awaits
     * `ensureLoaded()`, and `ensureReady()` reads it before restoring a session.
     */

    /**
     * …and no SESSION-DIRECTORY reads at boot either.
     *
     * This block read goal.json, todo.md and stat()ed the workspace for every agent, four calls each —
     * MEASURED 1,780 `readFile`s costing 4.5s of the same boot. They are now done in `ensureReady()`,
     * i.e. when the session is actually loaded or used. `goal` and `todo` already have empty defaults
     * (declared above), so a panel that reads them before the load shows "nothing yet" rather than
     * waiting — which is the right trade for a boot that touches only config.json and skills.
     */
    /**
     * The WORKSPACE existence check belongs here, at boot — it is not a session-directory read.
     *
     * It was swept into the deferred bundle with goal/todo, which silently disabled the ghost marker:
     * `isGhost` only ever CLEARS `workspaceMissing` (see the getter), so if nothing computes it at boot
     * an agent whose workspace is gone never reports as a ghost. Reported as "ghostが効かなくなった".
     *
     * `existsSync` rather than `fs.stat`: MEASURED, 445 async stats cost ~1s of promise overhead for a
     * single syscall each, while this check is a stat of a path FROM config.json — no session directory
     * is opened, so it does not break the boot rule.
     */
    this.workspaceMissing = !existsSync(this.workspace);
    if (!this.opts.deferSessionReads) await this.loadSessionState();
    if (this.opts.restoreSession) {
      this.status = "stopped";
      this.statusReason = "session not loaded — select it or send a prompt";
      bus.emit("update", { kind: "agent-update", agentId: this.opts.id } satisfies BusEvent);
    }
  }

  /**
   * Everything in the session directory that the panel needs: goal, todo, workspace presence.
   *
   * Idempotent via the IN-FLIGHT PROMISE, not a boolean.
   *
   * The flag was set before the first `await`, so a second caller during the read got an already-"done" state and
   * returned immediately — while the goal and todo had not been applied yet. MEASURED as a CI-only failure of
   * `test/storage.test.ts` ("sibling-prefix ids", `kernel2.goal.text` was `""` right after `load()` while the session
   * directory assertion right above it passed), and it is a contract violation rather than a flake: `load()` promises
   * the session is ready, and the goal is part of the session.
   *
   * Sharing the promise means every caller waits for the SAME read — `ensureReady()` can still start it in the
   * background (so a spawned child's "running" transition is not delayed, which is why it was deferred at all), and
   * `load()` can wait for it without re-reading.
   */
  private sessionStatePromise?: Promise<void> | undefined;
  private loadSessionState(): Promise<void> {
    this.sessionStatePromise ??= (async () => {
      await this.migrateMemoryToAgentScope();
      await this.migrateGoalFromWorkspace();
      this.goal = (await this.readGoalStore()) ?? this.goal;
      this.todo = await fs.readFile(this.todoFile, "utf8").catch(() => "");
    })().catch((err) => {
      // a failed read must not poison the memo: the next caller may retry
      this.sessionStatePromise = undefined;
      throw err;
    });
    return this.sessionStatePromise;
  }

  ensureReady(): Promise<void> {
    if (!this.readyPromise) {
      this.readyPromise = (async () => {
        /**
         * The session directory is opened HERE, on demand — see the note in `init()`.
         *
         * When it was DEFERRED (a booted agent, and every spawned child) this must not hold up the
         * "running" transition that follows: the panel's goal/todo are not needed to run a turn, and
         * awaiting them here delayed `setStatus("running")` past the point where a parent's
         * `wait_children` inspects its children — it then reported "all sub-agents already settled"
         * while the child was about to work. So it loads in the background and announces itself.
         */
        const state = this
          .loadSessionState()
          .then(() => bus.emit("update", { kind: "agent-update", agentId: this.opts.id } satisfies BusEvent))
          .catch(() => {});
        if (!this.opts.deferSessionReads) await state;
        if (this.opts.restoreSession) {
          // the restore reads the log itself, but `seq`/`lastByBranch` must be known for later appends
          await this.log.ensureLoaded();
          await this.restoreFromLog();
          if (this.status === "stopped") this.setStatus("idle", "session loaded");
        }
      })();
    }
    return this.readyPromise;
  }

  async load(): Promise<void> {
    await this.ensureReady();
    /**
     * …and the session's own state, which `ensureReady()` starts but deliberately does not wait for.
     *
     * Without this, `load()` returned while the goal/todo read was still in flight: `snapshot()` and `goal` looked
     * loaded, and a caller that read `agent.goal` straight afterwards got the empty initial value.
     */
    await this.loadSessionState();
  }

  /**
   * Point `currentBranch` at the branch the LOG ends on, before writing from outside a turn.
   *
   * A booted agent's branch is the default `"br0"` and only `restoreFromLog()` replaces it, which the boot postpones on
   * purpose. So an operator action taken before the session is opened — setting the goal, applying a model — wrote to
   * `br0`, and on a large session `br0` is a ROOT: `EventLog.load()` reads only the last 512KB, so the append got
   * `parent: null` and started a SECOND chain. `restoreFromLog()` then rebuilt the conversation from that root, and MEASURED
   * on the operator's own session 119,621 events of history became unreachable while everything was still on disk and
   * nothing logged a loss (90000: 360k → 30k tokens, no compaction event).
   *
   * Idempotent and cheap once the tip is known: it only reads the log when the branch has no tip to continue from, which
   * is exactly the "never loaded" case.
   */
  private async adoptLogBranch(): Promise<void> {
    /**
     * The branch map and the tip only exist after `load()` read the log's tail, and the boot deliberately does not do that —
     * so this is where the read actually happens, once.
     */
    await this.log.ensureLoaded();
    if (this.log.lastEventId(this.currentBranch) !== null) return;
    const tip = this.log.tipEvent();
    if (tip === null) return;
    this.currentBranch = tip.branch;
    this.log.seedBranch(tip.branch, tip.id);
  }

  /**
   * Write a note to this agent's log from OUTSIDE a turn — `Master` does it when a model is applied.
   *
   * The branch is adopted first, and that is the whole point of the method existing: a caller that reaches for
   * `agent.log.append(…, agent.currentBranch)` is writing to whatever branch the agent happens to carry, which on a session
   * that was never loaded is the default `br0` — a new root. MEASURED as the loss of 119,621 events. One owner means the
   * next external writer cannot repeat it, and no test has to remember to check them one by one.
   */
  async recordNote(data: { event: string } & Record<string, unknown>): Promise<void> {
    await this.adoptLogBranch();
    await this.log.append("system_note", this.currentSession, this.currentBranch, data);
  }

  private async answerUnansweredRestoredCalls(): Promise<void> {
    const seen = new Set<string>();
    for (const ev of await readEvents(this.log.filePath)) {
      const d = (ev.data ?? {}) as { callId?: unknown };
      const id = d.callId ? String(d.callId) : null;
      if (!id) continue;
      if (ev.type === "tool_call") seen.add(id);
      else if (ev.type === "tool_result") seen.delete(id);
    }
    for (const id of seen) {
      await this.log.append("tool_result", this.currentSession, this.currentBranch, {
        callId: id,
        name: "unknown",
        ok: false,
        durationMs: 0,
        result: "not completed — the agent restarted while this tool was running",
        synthesized: true,
      });
    }
    if (seen.size)
      await this.log.append("system_note", this.currentSession, this.currentBranch, {
        event: "unfinished-tools-closed",
        count: seen.size,
        detail: "a restart left these tool calls without a result; they are marked not completed",
      });
  }

  private get goalFile(): string {
    return path.join(this.opts.sessionDir, "goal.md");
  }

  /**
   * Image bytes live in `blobs/` INSIDE this session, beside `chat.jsonl`.
   *
   * So `rm -r` on a session reclaims everything it ever read — which is the whole point when one
   * session's log is what grew to hundreds of megabytes.
   */
  private get imagesDir(): string {
    return path.join(this.opts.sessionDir, "blobs");
  }

  private get memoryFile(): string {
    const perSession = path.join(this.opts.sessionDir, "memory.md");
    const parent = path.dirname(this.opts.sessionDir);
    return path.basename(parent) === "sessions" ? path.join(parent, "memory.md") : perSession;
  }

  private get legacyMemoryFile(): string {
    return path.join(this.opts.sessionDir, "memory.md");
  }

  private get todoFile(): string {
    return path.join(this.opts.sessionDir, "todo.md");
  }

  private get feedbackFile(): string {
    return path.join(this.opts.sessionDir, "feedback.md");
  }

  private get decisionsFile(): string {
    return path.join(this.opts.sessionDir, "decisions.md");
  }

  private async readGoalStoreRaw(): Promise<string | null> {
    return fs.readFile(this.goalFile, "utf8").catch(() => null);
  }

  private async readGoalStore(): Promise<GoalState | null> {
    const raw = await this.readGoalStoreRaw();
    return raw === null ? null : this.parseGoalFile(raw);
  }

  private async migrateGoalFromWorkspace(): Promise<void> {
    const legacy = path.join(this.workspace, "GOAL.md");
    let wsText: string;
    try {
      wsText = await fs.readFile(legacy, "utf8");
    } catch {
      return;
    }
    const existing = await this.readGoalStoreRaw();
    if (existing === null) await fs.writeFile(this.goalFile, wsText, "utf8");
    await fs.rm(legacy).catch(() => {});
    await this.log.append("system_note", this.currentSession, this.currentBranch, {
      event: "goal-migrated",
      from: "GOAL.md",
      to: this.goalFile,
    });
  }

  private async migrateMemoryToAgentScope(): Promise<void> {
    const from = this.legacyMemoryFile;
    const to = this.memoryFile;
    if (from === to) return;
    let legacy: string;
    try {
      legacy = (await fs.readFile(from, "utf8")).trim();
    } catch {
      return;
    }
    if (!legacy) {
      await fs.rm(from, { force: true }).catch(() => {});
      return;
    }
    try {
      const existing = (await fs.readFile(to, "utf8").catch(() => "")).trim();
      const merged =
        (existing ? `${existing}\n` : "") +
        `<!-- migrated from session ${path.basename(this.opts.sessionDir)} -->\n${legacy}\n`;
      await fs.writeFile(to, merged, "utf8");
      await fs.rm(from, { force: true });
      console.log(`[teapot] memory: migrated ${legacy.length} bytes to ${path.basename(to)} (agent scope)`);
    } catch {
    }
  }

  private async spliceSubForkPrefix(
    own: TeapotEvent[],
    baseDir = path.dirname(this.log.filePath),
  ): Promise<TeapotEvent[]> {
    const header = own.find((e) => e.type === "sub_fork");
    if (!header) return own;
    const d = header.data as { parentAgent?: string; parentSession?: string; upToEvent?: string };
    if (!d.parentSession || !d.upToEvent) return own;

    const parentDir = path.join(baseDir, d.parentSession);
    let parentEvents = await readEvents(path.join(parentDir, "chat.jsonl")).catch(
      () => [] as TeapotEvent[],
    );
    if (parentEvents.some((e) => e.type === "sub_fork")) {
      parentEvents = await this.spliceSubForkPrefix(parentEvents, parentDir);
    }
    if (parentEvents.length === 0) {
      console.warn(`[teapot] sub_fork: parent session ${d.parentSession} unreadable — starting without inherited context`);
      return own;
    }

    const byId = new Map(parentEvents.map((e) => [e.id, e]));
    const tip = byId.get(d.upToEvent);
    if (!tip) {
      console.warn(`[teapot] sub_fork: fork point ${d.upToEvent} not found in ${d.parentSession}`);
      return own;
    }
    const prefix: TeapotEvent[] = [];
    for (let cur: TeapotEvent | undefined = tip; cur; cur = cur.parent ? byId.get(cur.parent) : undefined) {
      if (prefix.some((p) => p.id === cur!.id)) break;
      prefix.push(cur);
    }
    prefix.reverse();
    while (prefix.length && prefix[0]!.type === "fork") prefix.shift();
    return [...prefix, ...own.filter((e) => e !== header)];
  }

  /**
   * Attach a re-context message to the live conversation AND to the log.
   *
   * These three (memory, goal/todo, recently-read files) are spliced into `messages` right after a compaction so the model
   * does not lose what drives the work. They used to be spliced ONLY — never logged — which meant a restore rebuilt the
   * conversation from the log and silently omitted them: the prompt the model resumed with differed from the one it last
   * saw, so the prefix cache was dead from that point on and the operator paid for the whole conversation again (#227).
   */
  /**
   * A re-context note is for the MODEL, not for the timeline.
   *
   * These notes restate the goal and the task list the model already had; showing them as harness messages made compaction look
   * like the operator had typed something — reported as "タイムラインの harnessメッセージじゃなくて隠してほしい
   * (context windowと同じように)". The payload lives in the conversation and the log; the `hidden` flag keeps it out of the feed.
   */
  private async attachContextNote(text: string): Promise<void> {
    /**
     * APPENDED, not spliced in after the checkpoint.
     *
     * The log records it at the moment it happens, so the rebuilt conversation can only reproduce the same ORDER if the
     * message went to the end too — splicing it at index 1 put it before turns that were logged earlier, and a restore
     * then produced `[checkpoint, note, …]` where the live conversation had `[checkpoint, …, note]`. Same content, different
     * prefix, prefix cache dead (#227). Appending also reads better: the freshest instructions come last, right before the
     * model's next turn.
     */
    this.messages.push({ role: "user", content: text });
    await this.log.append("prompt", this.currentSession, this.currentBranch, {
      source: "harness",
      text,
      ahead: 0,
      hidden: true,
    });
  }

  private async restoreFromLog(): Promise<void> {
    const own = await readEvents(this.log.filePath);
    if (own.length === 0) return;
    const events = await this.spliceSubForkPrefix(own);
    const lineage = lineageOf(events);
    if (!lineage.length) return;
    const last = lineage[lineage.length - 1]!;
    const msgs = await rebuildMessagesFrom(lineage, this.imagesDir);

    let clockRun: number | null = null;
    let clockIdle: number | null = null;
    let lastEventTs = 0;
    for (const e of own) {
      const eventTs = Date.parse(String((e as { ts?: unknown }).ts ?? ""));
      if (Number.isFinite(eventTs)) lastEventTs = Math.max(lastEventTs, eventTs);
      if (e.type === "state") {
        const d = e.data as { detail?: string; from?: string; to?: string; reason?: string };
        if (d.detail === "llm turn start") {
          this.stats.turns++;
        } else if (
          typeof d.from === "string" &&
          typeof d.to === "string" &&
          d.from !== d.to &&
          d.reason !== "session loaded" &&
          Number.isFinite(eventTs)
        ) {
          if (d.to === "running") {
            if (clockRun === null) clockRun = eventTs;
          } else if (/retrying in/.test(d.reason ?? "")) {
            // a retry wait belongs to the same run
          } else if (clockRun !== null) {
            clockIdle = eventTs;
            clockRun = null;
          }
        }
      } else if (e.type === "tool_result") {
        this.stats.toolCalls++;
      } else if (e.type === "usage") {
        const u = e.data as { inputTokens?: number; outputTokens?: number; cachedInputTokens?: number };
        this.stats.inputTokens += u.inputTokens ?? 0;
        this.stats.outputTokens += u.outputTokens ?? 0;
        this.stats.cachedInputTokens += u.cachedInputTokens ?? 0;
      } else if (e.type === "system_note") {
        const d = e.data as { event?: string; rules?: unknown };
        if (d.event === "context-compacted") this.stats.compactions++;
        if (d.event === "compaction-rules" && Array.isArray(d.rules)) {
          const seeded = d.rules
            .map((line) => extractRules(`${RULES_HEADING}\n- ${String(line)}`)[0])
            .filter((r): r is Rule => !!r);
          if (seeded.length) this.compactRules = seeded;
        }
      } else if (e.type === "compaction") {
        const d = e.data as { summary?: unknown };
        if (typeof d.summary === "string" && d.summary) this.lastCompactSummary = d.summary;
      }
    }
    if (clockRun !== null) {
      // a harness restart mid-run leaves no active run: date it to the run's last event as a finished one
      clockIdle = Math.max(clockIdle ?? 0, lastEventTs || clockRun);
      clockRun = null;
    }
    if (clockIdle !== null) {
      this.runSinceMs = clockRun;
      this.lastIdleAtMs = clockIdle;
      this.publishSessionActivity();
    }
    /**
     * Only a `usage` at or after the newest compaction describes the context this agent has now.
     *
     * `contextSizeForBudgeting` prefers `lastUsage.input` over its own estimate, so a pre-compaction number restored here
     * is inherited by the meter, the notice and the pruning gate (#298).
     */
    const restoredUsage = usageAfterLastCompaction(own);
    if (restoredUsage) this.lastUsage = restoredUsage;

    if (msgs.length > 0) {
      this.messages = msgs;
      this.currentBranch = last.branch;
      await this.maybePrune(true);

      await this.answerUnansweredRestoredCalls();

      await this.log.append("system_note", this.currentSession, this.currentBranch, {
        event: "session-restored",
        branch: last.branch,
        messages: msgs.length,
      });
    }
  }

  /**
   * Compact once, however many times the button is pressed.
   *
   * `enqueue` is a SERIAL queue, so every press queued another job and they all ran in turn — MEASURED as "compact を連打
   * すると compact がキューに溜まって compact された後に compact され続ける": the operator pressed it three times and watched
   * the agent keep compacting afterwards. `force` does not make a repeat harmless either: the compaction itself appends
   * the summary exchange, so the next forced pass can find new messages to cut.
   *
   * Coalescing is the right shape because the requests are IDENTICAL — nothing is lost by answering "already running".
   */
  private compactInFlight: Promise<{ ran: boolean; queued: boolean }> | null = null;

  /**
   * "A compaction has been ASKED for", as a flag — not a queued job.
   *
   * `/compact` used to enqueue an item on the same chain as the agent's turns, so its effect landed at an arbitrary later
   * point with nothing recording that a compaction was pending: a second `/compact` reported "did not run", the operator
   * could not tell a manual compaction from an automatic one in the log, and a request issued while a turn was still
   * streaming could be reported as fired when nothing had compacted. One boolean, consumed at the next turn boundary.
   */
  private compactRequested = false;

  async compactNow(): Promise<{ ran: boolean; queued: boolean }> {
    if (this.compactInFlight || this.compactRequested) return { ran: false, queued: true };
    /**
     * A compaction already running is not a turn in flight — nothing to defer to.
     */
    if (this.compactPhase !== "") return { ran: false, queued: true };
    /**
     * PARKED on a tool (`wait_children`, a background bash) — run it NOW.
     *
     * The flag-and-wait path below is for a turn that is GENERATING: the compaction has to wait for a boundary because
     * rewriting `this.messages` mid-request would corrupt the call in flight. A parked tool is the opposite situation — the
     * run loop is suspended inside `executeTool`, no request is open, and the next boundary may be minutes away (a
     * `wait_children` timeout is 5 minutes by default, an hour at most). Reported as "wait_children 中に /compact をしても
     * 発火しない". Nothing else may be compacting here (checked above), and the tool's own result is appended to the tail
     * afterwards, so `safeCut`'s "never cut before a tool result" rule still holds.
     *
     * `parkedByTool` is the signal, NOT `status === "waiting"`: that status also covers a compaction in progress and the
     * display translation of an idle-but-live agent, and neither of those is a suspended run.
     */
    if (this.parkedByTool) {
      const before = this.stats.compactions;
      await this.maybeCompact(true);
      return { ran: this.stats.compactions > before, queued: false };
    }
    if (this.status === "running") {
      this.compactRequested = true;
      await this.log.append("prompt", this.currentSession, this.currentBranch, {
        source: "harness",
        text: "[compact] a compaction was requested; it runs at the next turn boundary",
        hidden: true,
      });
      return { ran: false, queued: true };
    }
    this.compactInFlight = this.enqueue(async () => {
      await this.ensureReady();
      const before = this.stats.compactions;
      await this.maybeCompact(true);
      return { ran: this.stats.compactions > before, queued: false };
    });
    try {
      return await this.compactInFlight;
    } finally {
      this.compactInFlight = null;
    }
  }

  /**
   * Rewrite an earlier prompt and fork from there.
   *
   * The events after the edited prompt are DISCARDED, never summarized. A `summarize` mode used to
   * call the model before forking, which made the edit block on a full round trip (the reported lag)
   * and left `stopRequested` unset for the whole of it — so a second edit submitted while the first
   * was summarizing read the same lineage and collided. Neither Pi nor OpenCode summarizes here, and
   * the operator never used it, so the mode is gone rather than made asynchronous.
   */
  async editPromptAt(
    eventId: string,
    text: string,
  ): Promise<{ droppedEvents: number; branch: string }> {
    if (this.status === "running" || this.parkedByTool || this.pendingPrompts.length)
      throw new Error("agent is running — stop it before editing history");
    /**
     * A LATCH, because the status check above cannot see a second call.
     *
     * `readEvents` and the log writes are awaits, so two requests arriving together both passed the
     * check, both read the same lineage, and both forked — MEASURED in tyb2-9-8155867c while a
     * `summarize` was in flight, and reachable without it by double-submitting the dialog. The latch
     * is released in `finally`, so a failed edit does not wedge the agent.
     */
    if (this.editingHistory) throw new Error("an edit is already in progress — wait for it to finish");
    this.editingHistory = true;
    try {
      return await this.editPromptAtInner(eventId, text);
    } finally {
      this.editingHistory = false;
    }
  }

  /** true while an `editPromptAt` call owns the log; see the latch in the public method */
  private editingHistory = false;

  private async editPromptAtInner(
    eventId: string,
    text: string,
  ): Promise<{ droppedEvents: number; branch: string }> {
    const all = await readEvents(this.log.filePath);
    const target = all.find((e) => e.id === eventId);
    if (!target || target.type !== "prompt")
      throw new Error("event not found on this session (or not a prompt)");

    const lineage = lineageOf(all);
    const tIdx = lineage.findIndex((e) => e.id === eventId);
    if (tIdx === -1) throw new Error("prompt is not on this agent's current lineage");

    const kept = lineage.slice(0, tIdx);
    const dropped = lineage.slice(tIdx);

    const msgs = await rebuildMessagesFrom(kept, this.imagesDir);
    msgs.push({ role: "user", content: text });

    const newBranch = `br${this.branchCount()}${Date.now().toString(36).slice(-4)}`;
    await this.quiesceForHistoryEdit();
    await this.log.append("fork", this.currentSession, this.currentBranch, {
      fromSession: this.currentSession,
      fromBranch: this.currentBranch,
      fromEvent: kept.at(-1)?.id ?? null,
      newBranch,
      reason: "prompt-edited",
      droppedEvents: dropped.length,
    });
    const cutPoint = kept.at(-1)?.id ?? null;
    this.log.seedBranch(newBranch, cutPoint);
    this.currentBranch = newBranch;
    this.messages = msgs;
    await this.log.append("prompt", this.currentSession, this.currentBranch, { source: "user", text });
    bus.emit("update", { kind: "agent-update", agentId: this.opts.id } satisfies BusEvent);
    return { droppedEvents: dropped.length, branch: newBranch };
  }

  private async quiesceForHistoryEdit(): Promise<void> {
    if (!this.stopRequested) {
      this.stopRequested = true;
      this.abort?.abort();
      this.toolAbort.abort();
      this.wake?.();
      try {
        await this.settled();
      } catch {
      }
      this.parkedByTool = false;
      this.pendingPrompts = [];
      this.stopRequested = false;
      if (this.toolAbort.signal.aborted) {
        this.toolAbort = new AbortController();
        (this.toolCtx as { signal: AbortSignal }).signal = this.toolAbort.signal;
      }
      this.bgExits = [];
    }
  }

  /**
   * goal.md is `body` + a metadata block, and the block is found by POSITION-INDEPENDENT parsing.
   *
   * The reader used to strip `status:`/`updated:` only when they sat at the very END. The writer appends `verify:` AFTER
   * them, so on any goal with a verification contract the strip loop could not remove anything and the metadata lines
   * became part of the goal TEXT — reported as "セッションリストアするとgoalが汚染される" with a goal that ended in
   * `status: paused / updated: …` (#253).
   *
   * The block is the LAST run of metadata lines in the file: find the last `status:` line and keep it only if everything
   * after it is metadata (`updated:`, `verify:` and the contract's own lines). A goal whose prose mentions "status:" stays
   * intact, because prose is not followed by an `updated:` line.
   */
  private parseGoalFile(text: string): GoalState {
    const lines = text.replace(/\r\n/g, "\n").split("\n");
    let blockAt = -1;
    for (let i = lines.length - 1; i >= 0; i--) {
      if (/^status:\s*\w+\s*$/i.test(lines[i]!)) {
        // everything below must be metadata, or this "status:" belongs to the prose
        let ok = true;
        let inVerify = false;
        for (let j = i + 1; j < lines.length; j++) {
          const l = lines[j]!;
          if (!l.trim()) continue;
          if (/^verify:/i.test(l)) {
            inVerify = true; // the contract's own lines are arbitrary text
            continue;
          }
          if (inVerify) continue;
          if (/^(updated|status):/i.test(l)) continue;
          ok = false;
          break;
        }
        if (ok) blockAt = i;
        break;
      }
    }
    const bodyLines = blockAt === -1 ? lines : lines.slice(0, blockAt);
    const meta = blockAt === -1 ? [] : lines.slice(blockAt);
    const metaText = meta.join("\n");
    const statusWord = /status:\s*(\w+)/i.exec(metaText)?.[1]?.toLowerCase();
    const status: GoalState["status"] =
      statusWord === "done" ? "done" : statusWord === "paused" ? "paused" : "active";
    let body = bodyLines.join("\n").trimEnd();
    let verify = "";
    const vm = /\nverify:\s*\n([\s\S]+)$/i.exec(metaText) ?? /^verify:\s*(.+)$/im.exec(metaText);
    if (vm) verify = vm[1]!.trim();
    const out: GoalState = { text: body, status, updatedAt: new Date().toISOString() };
    if (verify) out.verify = verify;
    return out;
  }

  private async writeGoalFile(): Promise<void> {
    let body = this.goal.text.trimEnd();
    for (let i = 0; i < 4; i++) {
      const stripped = body.replace(/\n+(?:status|updated):[^\n]*$/i, "").trimEnd();
      if (stripped === body) break;
      body = stripped;
    }
    await fs.writeFile(
      this.goalFile,
      `${body}\n\nstatus: ${this.goal.status}\nupdated: ${this.goal.updatedAt}\n` +
        (this.goal.verify ? `verify:\n${this.goal.verify}\n` : ""),
      "utf8",
    );
  }

  async setGoal(text: string): Promise<void> {
    await this.adoptLogBranch();
    this.goal = { text, status: "active", updatedAt: new Date().toISOString() };
    this.consecutiveAuditRejects = 0;
    this.auditUnavailableStreak = 0;
    this.lastRejectedAudit = null;
    this.lastAuditOutcome = null;
    this.auditAttempts = 0;
    await this.writeGoalFile();
    await this.log.append("goal", this.currentSession, this.currentBranch, { event: "set", text });
    this.emitSnapshotUpdate();
  }

  async setTodo(text: string, by = "human"): Promise<void> {
    await this.adoptLogBranch();
    this.todo = text;
    await fs.writeFile(this.todoFile, text, "utf8");
    await this.log.append("todo", this.currentSession, this.currentBranch, { event: "set", by });
    this.emitSnapshotUpdate();
  }

  async updateTodoItems(
    updates: { item: string; done?: boolean; action?: "done" | "reopen" | "add" | "remove" }[],
    by = "agent",
  ): Promise<string> {
    await this.adoptLogBranch();
    const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();
    const lines = this.todo.split("\n");
    let matched = 0;
    let added = 0;
    let removed = 0;
    /**
     * WHICH items changed, kept so the timeline can say what happened rather than only how many.
     *
     * The counts alone made the row read "✅ tasks updated (agent)" — the same line for "I finished the parser" and "I added
     * three new steps", which is the one thing the operator wants to know at a glance: "アップデートのタイプ(追加、完了、置換など)に
     * よって上手いこと". The text is the item as written in todo.md, so the row matches the panel.
     */
    const changed: { done: string[]; reopened: string[]; added: string[]; removed: string[] } = {
      done: [],
      reopened: [],
      added: [],
      removed: [],
    };
    const unmatched: string[] = [];
    for (const u of updates) {
      const action = u.action ?? (u.done === false ? "reopen" : "done");
      const target = norm(u.item);
      let idx = -1;
      for (let i = lines.length - 1; i >= 0; i--) {
        const m = lines[i]!.match(/^(\s*[-*+] \[)([ xX])(\].*)$/);
        if (!m) continue;
        if (norm(m[3]!.slice(1)) === target) {
          idx = i;
          break;
        }
      }
      if (action === "add") {
        if (idx !== -1) {
          unmatched.push(`${u.item} (already present — not added twice)`);
          continue;
        }
        lines.push(`- [ ] ${u.item.trim()}`);
        added++;
        changed.added.push(u.item.trim());
        continue;
      }
      if (idx === -1) {
        unmatched.push(u.item);
        continue;
      }
      if (action === "remove") {
        const removedText = lines[idx]!.replace(/^\s*[-*+] \[[ xX]\]\s*/, "").trim();
        lines.splice(idx, 1);
        removed++;
        changed.removed.push(removedText || u.item.trim());
        continue;
      }
      const checked = action === "done";
      lines[idx] = lines[idx]!.replace(/^(.* \[)[ xX](\].*)$/, (_s, a, b) => `${a}${checked ? "x" : " "}${b}`);
      matched++;
      const text = lines[idx]!.replace(/^\s*[-*+] \[[ xX]\]\s*/, "").trim();
      (checked ? changed.done : changed.reopened).push(text || u.item.trim());
    }
    if (matched > 0 || added > 0 || removed > 0) {
      while (lines.length > 1 && lines[lines.length - 1]!.trim() === "" && lines[lines.length - 2]!.trim() === "")
        lines.pop();
      this.todo = lines.join("\n");
      await fs.writeFile(this.todoFile, this.todo, "utf8");
      await this.log.append("todo", this.currentSession, this.currentBranch, {
        event: "items",
        by,
        matched,
        ...(added ? { added } : {}),
        ...(removed ? { removed } : {}),
        ...(unmatched.length ? { unknown: unmatched } : {}),
        /**
         * The TEXTS, not just the counts — see `changed`. Empty lists are omitted so an old log and a new one differ only
         * where they have something to say.
         */
        ...(changed.done.length ? { done: changed.done } : {}),
        ...(changed.reopened.length ? { reopened: changed.reopened } : {}),
        ...(changed.added.length ? { addedItems: changed.added } : {}),
        ...(changed.removed.length ? { removedItems: changed.removed } : {}),
      });
      this.emitSnapshotUpdate();
    }
    const parts: string[] = [];
    if (matched) parts.push(`${matched} item(s) updated`);
    if (added) parts.push(`${added} item(s) added`);
    if (removed) parts.push(`${removed} item(s) removed`);
    if (!parts.length) parts.push("nothing changed");
    if (unmatched.length)
      parts.push(
        `NOT FOUND in todo.md: ${unmatched.map((s) => `"${s}"`).join(", ")} — check get_todo and retry with the exact wording, or use action:"add" to create it`,
      );
    return parts.join(". ");
  }

  /**
   * `by` is REQUIRED: the default was "operator", and the agent's own `finish(goalComplete=true)` was logged with it.
   *
   * The timeline then rendered "you marked this goal done — no audit runs for a manual completion" for a completion the
   * AGENT had claimed and that was supposed to be audited ("finish(goalComplete=true) なのに … が発行される"). A
   * default that guesses the actor is exactly the kind of thing that is right until somebody forgets an argument, so the
   * compiler asks now.
   */
  async setGoalStatus(
    status: GoalState["status"],
    by: "operator" | "auditor" | "agent",
  ): Promise<void> {
    await this.adoptLogBranch();
    this.goal = { ...this.goal, status, updatedAt: new Date().toISOString() };
    await this.writeGoalFile();
    await this.log.append("goal", this.currentSession, this.currentBranch, {
      event: "status",
      status,
      by,
    });
    this.emitSnapshotUpdate();
  }

  async setGoalVerify(verify: string): Promise<void> {
    await this.adoptLogBranch();
    this.goal = { ...this.goal, verify, updatedAt: new Date().toISOString() };
    this.consecutiveAuditRejects = 0;
    this.auditUnavailableStreak = 0;
    this.lastRejectedAudit = null;
    this.lastAuditOutcome = null;
    this.auditAttempts = 0;
    await this.writeGoalFile();
    await this.log.append("goal", this.currentSession, this.currentBranch, {
      event: "verify-set",
      verify,
    });
    this.emitSnapshotUpdate();
  }

  async setGoalAudit(verdict: "approved" | "changes-required", feedback: string): Promise<void> {
    await this.adoptLogBranch();
    this.goal = {
      ...this.goal,
      updatedAt: new Date().toISOString(),
      audit: { verdict, feedback, at: new Date().toISOString() },
    };
    if (verdict === "approved") this.goal.status = "done";
    const reopened = verdict !== "approved" && this.goal.status === "done";
    if (reopened) {
      this.goal.status = "active";
      await this.log.append("goal", this.currentSession, this.currentBranch, {
        event: "status",
        status: "active",
        by: "auditor",
      });
    }
    await this.writeGoalFile();
    await this.log.append("goal", this.currentSession, this.currentBranch, {
      event: "audit",
      verdict,
      /**
       * Not cut: `feedback` is what the auditor tells the NEXT turn to fix, so a truncation silently drops requirements —
       * the same failure mode as the AGENTS.md slice. The bound is only a runaway guard.
       */
      feedback: feedback.slice(0, 20_000),
    });
    this.emitSnapshotUpdate();
  }

  snapshot() {
    /**
     * The session's name comes from ONE place — `config.sessionTitles`, via the resolver Master hands
     * down. The agent used to keep its own copy, seeded at creation and never updated when the map
     * learned the real title, so the panel showed the internal id while `config.json` had the name
     * ("config.jsonにチャットタイトルが生成されているのに表示が内部IDになってる").
     *
     * A copy that has to be PUSHED is a copy that goes stale; deriving it means there is nothing to
     * push. The session id is the fallback so the panel is never blank.
     */
    const title = this.opts.sessionTitleOf?.(this.currentSession) || this.currentSession;
    return {
      id: this.opts.id,
      status: this.shownStatus(),
      statusReason: this.statusReason,
      live: this.isLive(),
      runSinceMs: this.runSinceMs,
      lastIdleAtMs: this.lastIdleAtMs,
      workspace: this.workspace,
      workspaceMissing: this.isGhost,
      // live count for the header badge — see runningBgShellCount (#197)
      bgRunning: runningBgShellCount(this.workspace),
      /**
       * The bg-jobs PANEL reads this, so its rows come over the same `agent-update` frame as the count in the header badge.
       * A second REST poll could disagree with the badge by one frame — which is exactly how a running job's row and its
       * "N running" badge drifted apart (#290).
       */
      bgJobs: listBgShells(this.workspace, this.opts.sessionDir),
      session: this.currentSession,
      ...(title ? { sessionTitle: title } : {}),
      branch: this.currentBranch,
      goal: {
        status: this.goal.status,
        text: this.goal.text,
        ...(this.goal.verify ? { verify: this.goal.verify } : {}),
        ...(this.goal.audit ? { audit: this.goal.audit } : {}),
      },
      latestProgress: this.latestProgress,
      stats: { ...this.stats, costUsd: this.modelPricing ? this.stats.costUsd : undefined },
      model: this.opts.llm.model,
      provider: this.opts.provider,
      ...(this.opts.reasoningEffort ? { reasoningEffort: this.opts.reasoningEffort } : {}),
      /**
       * Offer the control unless the catalog SAYS the model cannot reason.
       *
       * `effortChoosable(undefined)` is `true` on purpose: a model missing from models.dev is
       * UNKNOWN, not unsupported, and the wire recovers from a rejected `reasoning_effort`
       * (`isEffortUnsupported`). The previous rule gated this on OpenRouter alone, which hid the
       * control for every other provider whose model did support it.
       */
      effortSupported: this.opts.supportedEfforts?.length ? true : effortChoosable(undefined),
      ...(this.opts.supportedEfforts?.length ? { effortOptions: this.opts.supportedEfforts } : {}),
      sessionDir: this.opts.sessionDir,
      ctx: {
        usedTokens: this.lastUsage?.input ?? this.estimateTokens(),
        compactAt: this.opts.contextTokenBudget,
        compactAtIsManual: this.compactBudgetIsManual,
        window: this.opts.contextWindowTokens || 0,
        ...(this.compactPhase ? { compacting: this.compactPhase } : {}),
      },
      pendingPrompts: this.pendingPrompts.length,
      /**
       * The CANCELLABLE set — user prompts only (#141).
       *
       * Harness prompts are named too now (they need a row and a count), but they must not appear here: the ✕ cancel is
       * offered for what this list contains, and a queued harness message is not the operator's to withdraw.
       */
      pendingPromptIds: this.pendingPrompts
        .filter((p) => p.source === "user")
        .map((p) => p.id)
        .filter((x): x is string => !!x)
        .slice(0, 64),
      pendingPromptQueue: this.pendingPrompts
        .filter((p) => !!p.id)
        .slice(0, 64)
        .map((p, i) => ({
          id: p.id!,
          text: p.text.slice(0, 8000),
          source: p.source,
          at: Date.now() - (this.pendingPrompts.length - i),
          ...(p.images?.length ? { images: p.images.slice(0, 8) } : {}),
        })),
      todo: this.todo.slice(0, 32_000),
      parent: this.opts.parent,
      awaiting: this.awaitingUser,
      ...(this.awaitingUser && this.pendingQuestionId ? { pendingQuestionId: this.pendingQuestionId } : {}),
      autoContinue: this.opts.autoContinue,
      autoCompact: this.opts.autoCompact,
    };
  }

  enqueuePrompt(
    text: string,
    source = "user",
    images?: { url: string; name?: string }[],
    /**
     * The id the CLIENT already drew the row with.
     *
     * A prompt used to get one id from the browser (`@p…`, the optimistic row) and another from the server (`p…`, the
     * log row, the queue entry, the delivery note). Two ids for one prompt means the row has to be re-created when the
     * second one arrives, and every "is it still queued?" test has to guess which id it is looking at — MEASURED as
     * four different symptoms of the same thing: a prompt sent to an idle agent blinking "queued…", the FIRST prompt of
     * a queued run showing a timestamp instead of "queued…", and adding a prompt behind a queue briefly rendering as
     * settled. The client now proposes the id and this is it.
     */
    clientId?: string,
  ): string {
    // A parked question is the operator's to answer: a harness/scheduler prompt that arrives
    // meanwhile is held here (invisible — not queued, not logged) and released only when the
    // operator's own prompt resumes the round (#278).
    if (this.awaitingUser && source !== "user") {
      this.heldHarness.push({ source, text });
      if (this.heldHarness.length > 24) this.heldHarness.shift();
      return "";
    }
    if (this.parkedByTool) {
      this.toolAbort.abort();
      this.toolAbort = new AbortController();
      (this.toolCtx as { signal: AbortSignal }).signal = this.toolAbort.signal;
    }
    this.unparkFromTool();
    this.wake?.();
    if (source === "user") {
      this.lastProgressAt = Date.now();
      this.activityChars = 0;
      this.turnsSinceProgress = 0;
      this.consecutiveAuditRejects = 0;
      this.auditUnavailableStreak = 0;
    }
    /**
     * EVERY queued prompt gets an id, harness ones included.
     *
     * Only user prompts were given one, and the snapshot publishes just the prompts it can name
     * (`pendingPromptQueue`/`pendingPromptIds` filter on `id`). A queued harness prompt was therefore invisible to the
     * client — no row, no count — which is the remaining half of "harnessからのメッセージにqueuedがついてない問題が
     * v0.37.160 でもあった".
     */
    const proposed = String(clientId ?? "").trim();
    const usable = /^[A-Za-z0-9@_-]{1,64}$/.test(proposed) ? proposed : "";
    const promptId =
      usable ||
      (source === "user"
        ? `u${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
        : `h${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`);
    const entry = { source, text, images, id: promptId };
    this.pendingPrompts.push(entry);
    /**
     * Recorded on the LOGGED prompt event, because the row's label must not depend on timing.
     *
     * The client cannot tell "waiting behind a turn" from "about to start in 3ms": both look like "enqueued, no delivery
     * note yet". MEASURED as the report that survived three releases — "idleやwaitingからプロンプト送ると一瞬キューに
     * なってる". The queue position is known HERE, synchronously, before the append and before `start()`; putting it in the
     * event makes the row's label a fact instead of an inference.
     */
    const aheadAtEnqueue = this.pendingAheadOf(promptId);
    /**
     * Tracked, so `settled()` can wait for it.
     *
     * `void`ed, this append raced every caller that read the log after `settled()` — MEASURED on the macOS job as
     * `images persisted to the log`, where the prompt row simply had not been written yet (the same shape shows up on a
     * slow runner or a busy event loop, which is why the Linux job passed). Writing the queue row is part of starting the
     * prompt, not a side effect that may land later.
     */
    const logged = this.ensureReady()
      .then(async () => {
        /**
         * A user's attachment is stored the same way a tool's image is: bytes in `blobs/`, a reference
         * in the log. It used to keep the raw `data:` URL, which put up to 12MB of base64 into
         * `chat.jsonl` — the same inflation the tool path just stopped doing.
         */
        const stored = images?.length
          ? await Promise.all(
              images.map(async (i) => ({
                url: await (async () => (await storeImage(this.imagesDir, i.url)).ref)(),
                name: i.name,
              })),
            )
          : undefined;
        return this.log.append("prompt", this.currentSession, this.currentBranch, {
          source,
          text,
          ...(stored?.length ? { images: stored } : {}),
          ...(promptId ? { promptId } : {}),
          ahead: aheadAtEnqueue,
        });
      })
      .then(() => {
        if (source === "user") this.opts.onFirstUserPrompt?.(this.currentSession, text);
      })
      .then(() =>
        bus.emit("update", { kind: "agent-update", agentId: this.opts.id } satisfies BusEvent),
      )
      .catch(() => {});
    this.pendingAppends.add(logged);
    void logged.finally(() => this.pendingAppends.delete(logged));
    return promptId;
  }

  cancelPrompt(promptId: string): string | null {
    const i = this.pendingPrompts.findIndex((p) => p.id === promptId);
    if (i === -1) return null;
    const [p] = this.pendingPrompts.splice(i, 1);
    if (!p) return null;
    void this.log
      .append("system_note", this.currentSession, this.currentBranch, {
        event: "prompt-cancelled",
        promptId,
        preview: p.text.slice(0, 80),
      })
      .then(() =>
        bus.emit("update", { kind: "agent-update", agentId: this.opts.id } satisfies BusEvent),
      )
      .catch(() => {});
    return p.text;
  }

  private drainPendingPrompts(): void {
    this.drainBackgroundExits();
    for (const p of this.pendingPrompts.splice(0)) {
      if (p.images?.length) {
        this.messages.push({
          role: "user",
          content: p.text,
          content_parts: [
            { type: "text", text: p.text },
            ...p.images.map((i) => ({ type: "image_url" as const, image_url: { url: i.url } })),
          ],
        });
      } else {
        this.messages.push({ role: "user", content: p.text });
      }
      /**
       * EVERY prompt that reaches the model gets a delivery note, harness ones included.
       *
       * The note is how the timeline knows a prompt stopped WAITING — it is the only "it ran" signal the client has. Only
       * user prompts produced one, so a harness prompt (queued behind a turn, with `ahead > 0` recorded at enqueue) kept
       * its "queued…" label for ever: "tasks updateのハーネスからのメッセージが一生queuedになってるバグ".
       */
      const noteId = p.id ?? `h${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
      this.undeliveredPrompts.push({ id: noteId, preview: p.text.slice(0, 80) });
    }
  }

  private deliveredPrompts: string[] = [];
  private undeliveredPrompts: { id: string; preview: string }[] = [];

  private async markDeliveredPrompts(): Promise<void> {
    if (this.undeliveredPrompts.length === 0) return;
    const pending = this.undeliveredPrompts;
    this.undeliveredPrompts = [];
    for (const { id, preview } of pending) {
      this.deliveredPrompts.push(id);
      if (this.deliveredPrompts.length > 64) this.deliveredPrompts.shift();
      await this.log.append("system_note", this.currentSession, this.currentBranch, {
        event: "prompt-delivered",
        promptId: id,
        preview,
      });
    }
    bus.emit("update", { kind: "agent-update", agentId: this.opts.id } satisfies BusEvent);
  }

  private bgExits: { id: string; code: number | null; cmd: string; durationMs: number; outputTail: string }[] = [];

  private onBackgroundJobExitQueued(info: { id: string; code: number | null; cmd: string; durationMs: number; outputTail: string }): void {
    this.bgExits.push(info);
    if (this.bgExits.length > 32) this.bgExits.shift();
    bus.emit("update", { kind: "agent-update", agentId: this.opts.id } satisfies BusEvent);
    /**
     * Wake the agent, but NEVER for a round with nothing to report.
     *
     * Two failures met here. The original callback re-checked only `status === "idle"`, so an exit that arrived while a
     * round was running scheduled a round that the running round had already drained — that produced eleven rounds in
     * mediapad-t5 with the reason "background job bgNN finished" and no report in any of them, which read as a loop at
     * shutdown ("こいつなんで終了時にループしてんの?").
     *
     * Suppressing the wake for a finished goal fixed the loop but silenced the completion entirely — "goal doneで通知
     * しないのは違うのでは? / エージェントにも通知されてない". So the condition is the CONTENT, not the goal state: a round
     * starts only if `bgExits` still holds something undrained, which is exactly "there is news to deliver".
     */
    if (!this.stopRequested && (this.status === "idle" || this.status === "waiting" || this.status === "running")) {
      void this.enqueue(async () => {
        if (this.stopRequested) return;
        // the round that was running may have drained it; then there is nothing to say
        if (!this.bgExits.length) return;
        if (this.status === "idle" || this.status === "waiting") this.start(`background job ${info.id} finished`);
      });
    }
  }

  private drainBackgroundExits(): void {
    if (!this.bgExits.length) return;
    const exits = this.bgExits.splice(0);
    const lines = exits.map((e) => {
      const status = e.code === 0 ? "finished OK" : `FAILED with exit code ${e.code ?? "?"}`;
      const tail = e.outputTail.trim();
      return (
        `- job ${e.id}: ${status} after ${(e.durationMs / 1000).toFixed(1)}s — ${e.cmd.slice(0, 100)}` +
        (tail ? `\n  output tail:\n${tail.split("\n").slice(-8).map((l) => "  | " + l).join("\n")}` : "")
      );
    });
    const text =
      `[harness] Background job report:\n${lines.join("\n")}\n\n` +
      "React to failures now if needed. Full output stays available via bash_output(job_id).";
    this.messages.push({ role: "user", content: text });
    void this.log.append("prompt", this.currentSession, this.currentBranch, { source: "harness", text }).catch(() => {});
  }

  /** in-flight queue-row appends — see `enqueuePrompt`; `settled()` waits for these too */
  private pendingAppends = new Set<Promise<unknown>>();

  async settled(): Promise<void> {
    await this.runChain.catch(() => {});
    /**
     * A prompt's own row is written by an async append, and callers read the log right after `settled()`. Waiting only on
     * `runChain` let that append land afterwards, so the row looked missing.
     */
    while (this.pendingAppends.size) await Promise.allSettled(this.pendingAppends);
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.runChain.then(fn);
    this.runChain = p.then(
      () => {},
      () => {},
    );
    return p;
  }

  start(reason = "start"): void {
    const pendingStop = this.stopRequested;
    if (this.status === "running" && !pendingStop) return;
    // A parked question is the operator's to answer: only a queued USER prompt may unpark it.
    // Harness/scheduler starts stay parked; held harness prompts are released after the answer
    // is queued, preserving order (#278).
    if (this.awaitingUser) {
      if (!this.pendingPrompts.some((p) => p.source === "user")) return;
      this.awaitingUser = false;
      this.pendingQuestionId = "";
      for (const h of this.heldHarness.splice(0)) this.enqueuePrompt(h.text, h.source);
    }
    this.stopRequested = false;
    this.stopSeq++;
    void this.enqueue(async () => {
      await this.ensureReady();
      this.setStatus("running", reason);
      this.stats.startedAt ??= new Date().toISOString();
    });
    void this.enqueue(() => this.loop());
  }

  stop(reason = "stopped by user"): void {
    this.stopRequested = true;
    this.compactRequested = false;
    this.parkedByTool = false;
    this.abort?.abort();
    this.toolAbort.abort();
    killBgShells(this.toolCtx.cwd);
    this.wake?.();
    const stopSeq = ++this.stopSeq;
    void this.enqueue(() => {
      if (this.stopSeq !== stopSeq) return Promise.resolve();
      this.setStatus("stopped", reason);
      return Promise.resolve();
    });
  }

  private stopSeq = 0;
  private progressRequestedThisRound = false;
  /** the agent called report_progress in this round — a report is not a stop (#215) */
  private reportedThisRound = false;
  /** did this round call any tool other than finish / ask_operator / background bash? (#318) */
  private toolCalledThisRound = false;
  /** bounded empty-reply resends within this round (#318) */
  private emptyReplyRetries = 0;
  /** how many forced continues this round has issued (diagnostics only — the bound is on PROGRESS, not on reports) */
  private reportedNudges = 0;
  /** consecutive forced continues that produced no work at all: the model is repeating, not progressing */
  private stalledReportContinues = 0;
  /**
   * Did this round call a WORK tool?
   *
   * The bare-acknowledgement rule below must not fire for a round that did something: MEASURED as a runaway — a model
   * that writes a file and then answers "ok" was treated as "acknowledged and stopped", so the loop forced another turn
   * for ever. The stall guard did not stop it either, because that counter is RESET by work tools — which is exactly what
   * this round had. It wrote 8GB of chat.jsonl in one test before anything noticed.
   */
  private workedThisRound = false;
  /** the stream was aborted because the model looped on the same characters (#209) */
  private degenerateOutput = false;
  private degenerateStops = 0;
  private nudgedAtTurn = -1;

  onControlStatusChange: ((agentId: string, status: AgentStatus) => void) | null = null;

  /**
   * The status to SHOW: an idle agent that still has work in flight reads as `waiting`.
   *
   * One function, because two writers disagreed: `snapshot()` translated idle+live to `waiting` while the `state` event logged
   * the raw `idle`, so the panel said "waiting" and the timeline said "→ idle" for the same moment — reported as
   * "フロントエンドとサーバーでステータスの表示が違う".
   */
  /**
   * What the header shows, which is not always the internal status.
   *
   * A round-level failure with `onError: "retry"` sets `error` and then SLEEPS before the next attempt. The agent is still
   * live (it can be stopped, and it will resume), so the header rendered "■ stop" next to an `error` status — a control
   * that belongs to work in flight on a header claiming the work died (#280). While the backoff sleep is running, the
   * honest status is `waiting`: not producing, still owned.
   *
   * `idle` + live is the other case, the display translation of "alive but not producing".
   */
  /**
   * The effort the NEXT request will carry — what the panel should show after "apply".
   *
   * `undefined` is a real answer ("the provider decides") and differs from "" only in that the wire carries no field at all. What it must
   * never be is a stale copy: #274 was an operator choosing one level while the request carried another, with nothing to look at.
   */
  effectiveReasoningEffort(): string | undefined {
    return this.opts.reasoningEffort || undefined;
  }

  private shownStatus(s: AgentStatus = this.status): AgentStatus {
    if (s === "error" && this.retrySleeping) return "waiting";
    return s === "idle" && this.isLive() ? "waiting" : s;
  }

  private runSinceMs: number | null = null;
  private lastIdleAtMs: number | null = null;

  private publishSessionActivity(): void {
    const next: SessionActivity = { runSinceMs: this.runSinceMs, lastIdleAtMs: this.lastIdleAtMs };
    const cur = this.opts.sessionActivityOf?.(this.currentSession);
    if (cur && cur.runSinceMs === next.runSinceMs && cur.lastIdleAtMs === next.lastIdleAtMs) return;
    this.opts.onSessionActivity?.(this.currentSession, next);
  }

  private setStatus(s: AgentStatus, reason = ""): void {
    const prev = this.status;
    this.status = s;
    this.statusReason = reason;
    if (prev !== s) {
      if (s === "running") {
        if (this.runSinceMs === null) {
          this.runSinceMs = Date.now();
          this.publishSessionActivity();
        }
      } else if (this.runSinceMs !== null && !(s === "error" && this.retrySleeping)) {
        this.runSinceMs = null;
        this.lastIdleAtMs = Date.now();
        this.publishSessionActivity();
      }
      try {
        this.onControlStatusChange?.(this.opts.id, s);
      } catch {
      }
      void this.log.append("state", this.currentSession, this.currentBranch, {
        from: this.shownStatus(prev),
        to: this.shownStatus(s),
        reason,
      });
    }
    bus.emit("update", { kind: "agent-update", agentId: this.opts.id } satisfies BusEvent);
  }

  private async loop(): Promise<void> {
    while (!this.stopRequested && !this.windDownRequested) {
      try {
        if (this.toolAbort.signal.aborted) {
          this.toolAbort = new AbortController();
          (this.toolCtx as { signal: AbortSignal }).signal = this.toolAbort.signal;
        }
        this.consecutiveToolErrors = 0;
        this.consecutiveApiErrors = 0;
        const turnsAtStart = this.stats.turns;
        let finished = await this.runTurnsUntilIdle();
        // A parked ask_operator question owns the turn: never run outer-loop auto-continue,
        // progress-report, context-claim or idle nudges until the operator answer unparks start().
        if (this.awaitingUser) break;
        const cap = Math.max(0, this.opts.maxTurnsPerRound ?? 200);
        if (!finished && cap > 0 && this.stats.turns - turnsAtStart >= cap && !this.stopRequested) {
          await this.log.append("system_note", this.currentSession, this.currentBranch, {
            event: "round-turn-cap",
            turns: cap,
          });
        }
        if (this.stopRequested) break;
        if (this.consecutiveAuditRejects >= (this.opts.maxAuditRejects ?? 3)) {
          await this.log.append("system_note", this.currentSession, this.currentBranch, {
            event: "audit-retry-cap",
            rejects: this.consecutiveAuditRejects,
            detail: "the completion audit rejected the same goal repeatedly; stopping so the operator can decide (send a prompt or adjust the goal/contract to continue)",
          });
          this.consecutiveAuditRejects = 0;
          /**
           * …but a prompt that arrived DURING the audit is still owed an answer.
           *
           * This break sits before the `pendingPrompts` check below, so ending the loop here left a prompt queued with nothing
           * to drain it: `isLive()` reads `pendingPrompts.length > 0`, so the agent showed `waiting` for ever and the operator's
           * message was never delivered — "audit中にプロンプトを送るとaudit完了してもwaitingステータスが切れずにデッドロック
           * してそう". The cap is about the AUDIT loop, not about ignoring the operator.
           */
          if (this.pendingPrompts.length) continue;
          break;
        }
        if (this.pendingPrompts.length) continue;
        /**
         * Suppress the continue only for a job THIS agent started.
         *
         * The check used to be workspace-wide (`hasRunningBgShells(cwd)`), and the resume is owner-scoped: the exit
         * notification goes to `ctx.onBackgroundExit`, i.e. to the agent that launched the job. Sub-agents share their
         * parent's workspace, so a child's `sleep 300` suppressed the PARENT's auto-continue while the parent's own
         * path back (`auto-continue-suppressed` → resume on exit) could never fire — the parent simply stopped.
         * `isLive()` has always asked the owner-scoped question (`hasRunningBgShellsFor`); these two sites now agree
         * with it.
         */
        if (hasRunningBgShellsFor(this.toolCtx.cwd, this.opts.id)) {
          await this.log.append("system_note", this.currentSession, this.currentBranch, {
            event: "auto-continue-suppressed",
            reason: "background job still running — the agent resumes when it exits",
          });
          break;
        }
        if (this.pendingSubReport) {
          const report = this.pendingSubReport;
          this.pendingSubReport = "";
          if (!finished) {
            await this.handleFinish(
              JSON.stringify({ goalComplete: true, summary: report }),
            );
            finished = true;
          }
        }
        if (finished) this.consecutiveIdleRounds = 0;
        /**
         * A progress report is not a stopping point (#215 "progress report後は強制的にauto-continueする /
         * `reported.` で止まるケースが多すぎる").
         *
         * The prompt asks for a report and says "end the turn right after the call", so the model files the report,
         * answers "reported." and stops — while the work is unfinished. The loop continues here even with
         * auto-continue off or no goal set, because filing a report is not a decision to stop. Once per round, and
         * reset by any round that does actual work.
         */
        /**
         * …and when the branch does NOT fire, say why.
         *
         * A report followed by a stop went unanswered on mediapad-t5 at 09:29Z on a build that HAS the per-round reset,
         * and nothing in the log could explain it: every guard that could have swallowed the branch (`pendingPrompts`,
         * a running background shell, an audit cap) either logs its own note or leaves no trace. This note makes the
         * decision observable the next time it goes the wrong way.
         */
        /**
         * EVERY report-then-stop is answered — there is no budget.
         *
         * "まず上限を設定すべきではなくない? インターバルで発火するprogress要求に対してそれぞれ答えてからちゃんと進んで
         * いるかっていうのが重要". The interval asks for a report; each answer must be followed by work, and a cap turns
         * that into "the third interval is ignored". What actually needs guarding is the case where the model answers
         * and does NOTHING — that is the stall counter below, which measures progress instead of counting reports.
         */
        /**
         * …and it fires for a bare TEXT acknowledgement too.
         *
         * "報告済み。" (or "reported.", "done") with no tool call left `reportedThisRound` false, so a round that ended
         * on an acknowledgement was treated as an ordinary stop — the work halted mid-task with no note explaining it.
         * The prompt no longer invites that phrasing, but the loop must not depend on the model having read it.
         */
        /**
         * …and for a bare TEXT acknowledgement, but only where one is an answer to the harness.
         *
         * The rule is deliberately narrow, because widening it is catastrophic in both directions:
         *  - a model that did WORK and then wrote "ok" has simply finished its round; forcing another turn there is an
         *    infinite loop (the stall guard resets on work), MEASURED as 8GB of chat.jsonl and two OOM kills;
         *  - a plain chat turn that answers "ok" is a legitimate final answer, so nudging it makes every conversation
         *    with a short reply gain an extra round (seven test suites noticed immediately).
         *
         * What is left is the case that was actually reported: the harness asked for progress (or the model filed one) and
         * the model answered "報告済み。" — an acknowledgement of a request it did not act on.
         */
        const bareAck =
          !this.workedThisRound &&
          (this.reportedThisRound || this.progressRequestedThisRound) &&
          isBareAcknowledgement(this.lastAssistantText);
        if (!finished && (this.reportedThisRound || bareAck) &&
          // a PAUSED goal means the operator parked this agent; forcing another turn would fight that
          this.goal.status !== "paused"
        ) {
          this.reportedNudges += 1;
          this.stalledReportContinues += 1;
          /**
           * …, but a model that answers "reported." and does NOTHING must not be pinged for ever.
           *
           * This is the guard that belongs here: measure PROGRESS, not reports. Any round that calls a work tool resets
           * the counter, so a session that reports on each interval and keeps working never trips it; a model repeating
           * "reported." ends the round with a note instead of spinning (measured without it: 1430 nudges in one round).
           */
          if (this.stalledReportContinues > 3) {
            await this.log.append("system_note", this.currentSession, this.currentBranch, {
              event: "auto-continue-after-progress-stalled",
              continues: this.stalledReportContinues,
              detail: "the model kept reporting progress without doing any work — stopping instead of pinging it again",
            });
            this.stalledReportContinues = 0;
            break;
          }
          await this.log.append("system_note", this.currentSession, this.currentBranch, {
            event: "auto-continue-after-progress",
            detail: "the round filed a progress report and then stopped — a report is not a stop, so the loop continues",
          });
          /**
           * Worded for a session WITHOUT a goal too, because this branch runs before the goal check.
           *
           * A progress report can be filed by an agent that has no goal — the harness asks for one after real
           * activity, and the operator's own message is what defines the task then. Saying "the goal is genuinely
           * met" to an agent that has no goal is noise.
           */
          const msg = this.harnessMessage(
            this.goal.text.trim()
              ? `[harness] You filed a progress report and then stopped. A report is not a stopping point: ` +
                `keep working on the goal above and call finish() only when it is genuinely met or you are ` +
                `concretely blocked.`
              : `[harness] You filed a progress report and then stopped. A report is not a stopping point: ` +
                `continue what the operator asked for, and call finish() when it is done or you are concretely ` +
                `blocked.`,
          );
          await this.log.append("prompt", this.currentSession, this.currentBranch, { source: "harness", text: msg });
          this.messages.push({ role: "user", content: msg });
          this.consecutiveIdleRounds = 0;
          continue;
        }
        if (
          finished ||
          !this.opts.autoContinue ||
          this.goal.status !== "active" ||
          !this.goal.text.trim()
        )
          break;
        /**
         * The model stopped and blamed the context window (#201).
         *
         * "コンテキスト上限のため停止します" with no tool call and no finish() is not a blocker the model is
         * entitled to declare: compaction is the harness's job and it runs automatically. Accepting the claim
         * counted the round as idle until `maxConsecutiveIdleRounds` stopped the loop — measured three times in
         * `mediapad-t5-root-attempt-2-2601e254`. So the loop answers it: compact for real, then say so and
         * carry on. Bounded, and reset by any round that does actual work, so the answer cannot become its own
         * spin.
         */
        /**
         * Two different claims: "the window is full" is false and gets the measured numbers; "I cannot see the
         * next step" is real and gets the hand-off (ask_operator) or a change of angle. Each has its own
         * counter so one kind cannot spend the other's bound.
         */
        const claim = this.claimKindIn(this.lastAssistantText, this.lastReasoning);
        if (
          claim &&
          !this.awaitingUser &&
          (claim === "window" ? this.contextClaimNudges : this.ownLimitNudges) < 2
        ) {
          if (claim === "window") this.contextClaimNudges += 1;
          else this.ownLimitNudges += 1;
          const attempt = claim === "window" ? this.contextClaimNudges : this.ownLimitNudges;
          await this.log.append("system_note", this.currentSession, this.currentBranch, {
            event: "context-claim-answered",
            attempt,
            via: "stop",
            kind: claim,
            detail:
              claim === "window"
                ? "the agent stopped blaming its remaining capacity — answered with the measured window plus a fresh-perspective instruction; auto-compaction handles the window on its own"
                : "the agent stopped saying it ran out of its own ideas — answered with the measured window and told to hand the stuck question to the operator or change angle",
          });
          const msg = this.contextClaimAnswer("stop", claim);
          await this.log.append("prompt", this.currentSession, this.currentBranch, {
            source: "harness",
            text: msg,
          });
          this.messages.push({ role: "user", content: msg });
          this.lastAssistantText = "";
          this.consecutiveIdleRounds = 0;
          continue;
        }
        if (++this.consecutiveIdleRounds > this.opts.maxConsecutiveIdleRounds) {
          this.consecutiveIdleRounds = 0;
          await this.log.append("system_note", this.currentSession, this.currentBranch, {
            event: "auto-continue-bounded",
            rounds: this.opts.maxConsecutiveIdleRounds,
            detail:
              "the agent produced no tool calls and no finish() across this many " +
              "consecutive rounds — stopping the loop rather than letting it spin (#106)",
          });
          break;
        }
        await this.sleepInterruptible(this.opts.continueDelayMs);
        if (this.stopRequested) break;
        if (this.progressRequestedThisRound) {
          await this.log.append("system_note", this.currentSession, this.currentBranch, {
            event: "auto-continue-suppressed",
            detail: "a progress report was already requested this round — the round that carried it already continues the work, so no nudge is added and the loop goes on",
          });
          this.progressRequestedThisRound = false;
          continue;
        }
        const isSub = !!this.opts.parent;
        const nudge = isSub
          ? this.harnessMessage(`[harness] Auto-nudge. Re-anchor on YOUR task — and only that:\n\n${this.goal.text.length > NUDGE_GOAL_CHARS ? this.goal.text.slice(0, NUDGE_GOAL_CHARS) + "\n… (clipped — call get_goal() for the whole goal)" : this.goal.text}\n\nThe inherited conversation is reference only; other agents own any older tasks in it. If your task is complete, call finish() now instead of continuing. If blocked, explain why briefly and finish().`)
          : this.harnessMessage(autoContinueNudge(this.goal.text));
        await this.log.append("prompt", this.currentSession, this.currentBranch, {
          source: "harness",
          text: nudge,
        });
        this.messages.push({ role: "user", content: nudge });
        this.nudgedAtTurn = this.stats.turns + 1;
      } catch (err) {
        const name = (err as Error).name;
        // A parked question outranks stream recovery: ask_operator throws WaitForUser after setting
        // awaitingUser. The degenerate-cut race used to swallow that and inject a harness nudge into
        // the parked turn (#278).
        if (name === "WaitForUser" || this.awaitingUser) {
          this.degenerateOutput = false;
          break;
        }
        /**
         * A loop we cut off is ASSISTED, not fatal: tell the model what happened and let it continue.
         *
         * Stopping the agent would make the operator restart it; leaving it to spin costs the budget. Bounded to
         * three per round so a model that can only loop still ends.
         */
        if (this.degenerateOutput) {
          this.degenerateOutput = false;
          if (this.degenerateStops < 3 && !this.stopRequested) {
            this.degenerateStops += 1;
            const msg = this.harnessMessage(
              `[harness] Your last output began repeating itself — the same characters, or the same sentence over and over — so the ` +
                `stream was cut off. That wastes the context and tells nobody anything. Restate the next step in one short paragraph, ` +
                `and if you are waiting for something, say what you are waiting for instead of restating it.`,
            );
            await this.log.append("prompt", this.currentSession, this.currentBranch, { source: "harness", text: msg });
            this.messages.push({ role: "user", content: msg });
            this.consecutiveIdleRounds = 0;
            continue;
          }
          break;
        }
        if (this.stopRequested || name === "AbortError" || name === "StopRequested" || name === "WaitForUser") break;
        const msg = (err as Error).message ?? String(err);
        await this.log.append("error", this.currentSession, this.currentBranch, { message: msg });
        const isRunaway = /runaway detection/.test(msg);
        if (this.opts.onError === "retry" && !this.awaitingUser && !this.pendingPrompts.length) {
          this.consecutiveApiErrors++;
          const wait = Math.min(
            (this.opts.retryDelayMs || 60_000) * 2 ** Math.min(this.consecutiveApiErrors - 1, 6),
            600_000,
          );
          await this.log.append("system_note", this.currentSession, this.currentBranch, {
            event: "error-retry",
            attempt: this.consecutiveApiErrors,
            waitMs: wait,
            kind: isRunaway ? "runaway" : "api",
          });
          this.retrySleeping = true;
          this.setStatus("error", `${msg.slice(0, 220)} — retrying in ${Math.round(wait / 1000)}s`);
          try {
            await this.sleepInterruptible(wait);
          } finally {
            this.retrySleeping = false;
          }
          if (this.stopRequested) break;
          this.setStatus("running", "retrying");
          continue;
        }
        this.setStatus("error", msg.slice(0, 300));
        return;
      }
    }
    this.lastTurnEndedAt = Date.now();
    if (!this.stopRequested && !this.awaitingUser) this.setStatus("idle", "round complete");
  }
  private async llmCall(
    messages: ChatMessage[],
    tools: ReturnType<typeof toolSpecs>,
    onDelta?: (snap: { text: string; reasoning: string }) => void,
  ) {
    const maxAttempts = 4;
    const waits = this.opts.llmRetryWaitsMs ?? [5_000, 5_000, 30_000];
    for (let attempt = 1; ; attempt++) {
      if (this.stopRequested) throw Object.assign(new Error("stopped"), { name: "StopRequested" });
      this.abort = new AbortController();
      if (onDelta)
        bus.emit("update", {
          kind: "llm-delta",
          agentId: this.opts.id,
          sessionId: this.currentSession,
          text: "",
          reasoning: "",
        } satisfies BusEvent);
      if (attempt === 1) await this.markDeliveredPrompts();
      try {
        return await this.callLlm(messages, tools, onDelta);
      } catch (err) {
        this.abort = null;
        const name = (err as Error).name;
        if (name === "StopRequested" || name === "AbortError" || this.stopRequested) throw err;
        if (isContextOverflow(err)) throw err;
        if (attempt >= maxAttempts) throw err;
        const waitMs = waits[Math.min(attempt - 1, waits.length - 1)]!;
        await this.log.append("system_note", this.currentSession, this.currentBranch, {
          event: "llm-retry",
          attempt,
          waitMs,
          error: String((err as Error).message).slice(0, 300),
        });
        await this.sleepInterruptible(waitMs);
      }
    }
  }

  private metaHandlers: Record<
    MetaToolName,
    (call: { id: string; function: { name: string; arguments: string } }, m: ChatMessage) => Promise<"next" | "end">
  > = {
    finish: async (call, m) => {
      /**
       * A `finish(goalComplete=false)` whose summary blames the context window is not a blocker (#200/#201).
       *
       * MEASURED in `mediapad-t5-root-attempt-2-2601e254`: the stopping turns were NOT prose without tool calls —
       * they were `finish(goalComplete=false)` calls whose summary read "コンテキスト上限のため停止します".
       * Handling only the prose path would have missed every real occurrence.
       */
      const fin = safeParse(call.function.arguments);
      const finishClaim = this.claimKindIn(String(fin.summary ?? ""), this.lastReasoning);
      if (
        fin.goalComplete !== true &&
        !this.awaitingUser &&
        finishClaim &&
        (finishClaim === "window" ? this.contextClaimNudges : this.ownLimitNudges) < 2
      ) {
        if (finishClaim === "window") this.contextClaimNudges += 1;
        else this.ownLimitNudges += 1;
        const attempt = finishClaim === "window" ? this.contextClaimNudges : this.ownLimitNudges;
        await this.log.append("system_note", this.currentSession, this.currentBranch, {
          event: "context-claim-answered",
          attempt,
          via: "finish",
          kind: finishClaim,
          detail:
            finishClaim === "window"
              ? "a finish(goalComplete=false) blamed the context window — refused and told to continue; auto-compaction handles the window on its own"
              : "a finish(goalComplete=false) blamed the agent's own reasoning — refused and told to hand the stuck question to the operator or change angle",
        });
        const msg = this.contextClaimAnswer("finish", finishClaim);
        /**
         * Answer the tool call FIRST — in the log as well as in memory.
         *
         * The log is what a restarted session is rebuilt from, so writing the harness prompt before the tool
         * result produced a history a provider rejects: "tool message not directly after its assistant turn"
         * (#50, measured on the restored-session test).
         */
        await this.answerMeta(
          call,
          finishClaim === "window"
            ? "(finish refused: the context window is the harness's to manage)"
            : "(finish refused: hand the stuck question to the operator with ask_operator, or change angle)",
        );
        await this.log.append("prompt", this.currentSession, this.currentBranch, { source: "harness", text: msg });
        this.messages.push({ role: "user", content: msg });
        return "next";
      }
      /**
       * #200: `finish(goalComplete=false)` with nothing named as the blocker.
       *
       * "progress reportをしたあとにfinish(goalComplete=false)をしがち" — and also without a progress report,
       * with the context window fine (auto-compaction is on), time left and nothing in the way. MEASURED: of
       * 118 `finish(false)` calls on this machine, 13 followed a progress report and 8 of those named no
       * blocker. Asked once (never twice, and reset only by real work) so a genuinely stuck agent is not
       * trapped by a phrasing this misses.
       */
      if (
        fin.goalComplete !== true &&
        !this.awaitingUser &&
        this.blockerAsks < 1 &&
        /**
         * Waiting on a background job is a LEGITIMATE reason to end the round — the harness resumes the agent
         * when it exits (`auto-continue-suppressed`), so the summary needs no blocker vocabulary. Asking here
         * broke that path (measured: "auto-continue is suppressed while a background bash runs").
         */
        // owner-scoped for the same reason as the suppression above: a sibling's job is not this agent's excuse
        !hasRunningBgShellsFor(this.toolCtx.cwd, this.opts.id) &&
        !namesBlocker(String(fin.summary ?? ""))
      ) {
        this.blockerAsks += 1;
        await this.log.append("system_note", this.currentSession, this.currentBranch, {
          event: "finish-without-blocker",
          detail: "finish(goalComplete=false) named no blocker while the harness saw none either — asked for one instead of ending the round",
        });
        const msg =
          this.harnessMessage(
            `[harness] That finish() was refused: its summary names no blocker, and ` +
          `nothing in the harness agrees with one — the context window above is measured, compaction is ` +
          `automatic, and your tools have not been failing.\nContinue the task. If you ARE blocked, name it ` +
          `concretely: what you tried, what exactly failed, and why it cannot be worked around — then ` +
          `finish(goalComplete=false). If the goal is met, that is finish(goalComplete=true), not a stop.`,
          );
        await this.answerMeta(call, "(finish refused: no blocker named — say what actually failed)");
        await this.log.append("prompt", this.currentSession, this.currentBranch, { source: "harness", text: msg });
        this.messages.push({ role: "user", content: msg });
        return "next";
      }
      /**
       * #250: a blocker that was never ATTEMPTED is not a reason to stop.
       *
       * `namesBlocker` asks whether a blocker is named, and naming one costs a sentence — so it is a declaration the model can always
       * satisfy ("the device is not responding"). The issue's condition is the missing half: nothing has been tried, so nothing says the
       * blocker cannot be worked around. The harness cannot judge resolvability, but it can require the evidence that makes the claim
       * checkable, and a model with no attempt to report is exactly the one that should keep working.
       *
       * Bounded like the ask above (once per round, reset by real work), and it does NOT fire while the agent is legitimately waiting on
       * something — a background job or a parked question is a reason to end the round that needs no attempt.
       */
      if (
        fin.goalComplete !== true &&
        !this.awaitingUser &&
        this.attemptAsks < 1 &&
        !hasRunningBgShellsFor(this.toolCtx.cwd, this.opts.id) &&
        namesBlocker(String(fin.summary ?? "")) &&
        !reportsAttempt(String(fin.summary ?? ""))
      ) {
        this.attemptAsks += 1;
        await this.log.append("system_note", this.currentSession, this.currentBranch, {
          event: "finish-blocker-not-attempted",
          detail: "finish(goalComplete=false) named a blocker but no attempt to work around it — asked to try before stopping",
        });
        const msg = this.harnessMessage(
          `[harness] That finish() was refused: it names a blocker but no ATTEMPT at getting around it, so "it does not work" is ` +
            `unproven and the round continues.\nTry the alternatives — a different approach, tool, input, or a smaller step — and say ` +
            `what each one did. Then finish(goalComplete=false) with what you tried and why none of it can work. If an attempt succeeds, ` +
            `the goal is not blocked and the task simply continues.`,
        );
        await this.answerMeta(call, "(finish refused: the blocker was never attempted — try before stopping)");
        await this.log.append("prompt", this.currentSession, this.currentBranch, { source: "harness", text: msg });
        this.messages.push({ role: "user", content: msg });
        return "next";
      }
      this.pendingSubReport = "";
      await this.answerMeta(call, "(completion submitted for audit)");
      await this.handleFinish(call.function.arguments);
      try {
        const running = (this.toolCtx.subAgents?.list?.() ?? []).filter((k) => k.status === "running");
        if (running.length)
          await this.log.append("system_note", this.currentSession, this.currentBranch, {
            event: "subs-still-running",
            detail: running.map((k) => `${k.id} (${k.status})`).join(", "),
          });
      } catch {  }
      await this.answerMeta(
        call,
        this.goal.status === "done" ? "(goal complete)" : "(round ended)",
      );
      await this.answerUnansweredToolCalls(m);
      return "end";
    },
    report_progress: async (call, _m) => {
      await this.recordProgress(call.function.arguments);
      this.reportedThisRound = true;
      await this.answerMeta(call, "progress recorded");
      return "next";
    },
    set_goal: async (call, _m) => {
      const a = safeParse(call.function.arguments);
      const text = String(a.text ?? "").trim();
      if (text) await this.setGoal(text);
      if (typeof a.verify === "string" && a.verify.trim())
        await this.setGoalVerify(a.verify.trim().slice(0, 20_000));
      await this.answerMeta(
        call,
        text ? "goal updated" : "empty goal rejected",
      );
      return "next";
    },
    get_goal: async (call, _m) => {
      await this.answerMeta(
        call,
        JSON.stringify(
          {
            goal: this.goal.text || "(none set)",
            status: this.goal.status,
            ...(this.goal.verify ? { verify: this.goal.verify } : {}),
            ...(this.goal.audit ? { lastAudit: this.goal.audit } : {}),
          },
          null,
          1,
        ),
      );
      return "next";
    },
    ask_operator: async (call, m) => {
      const a = safeParse(call.function.arguments);
      // a question cut at 2,000 characters asks the operator something else than what the model meant
      const question = String(a.question ?? "").slice(0, 20_000);
      const options = Array.isArray(a.options)
        ? a.options
            .slice(0, 6)
            .map((o: unknown) => {
              if (typeof o === "string") return o;
              if (o && typeof o === "object") {
                const obj = o as Record<string, unknown>;
                for (const k of ["label", "option", "choice", "value", "text"])
                  if (typeof obj[k] === "string" && obj[k]) return obj[k] as string;
              }
              return "";
            })
            .filter((o: string) => o.trim())
        : [];
      const questionEvent = await this.log.append("question", this.currentSession, this.currentBranch, {
        question,
        options,
        callId: call.id,
      });
      this.pendingQuestionId = questionEvent?.id ?? "";
      await this.answerMeta(
        call,
        "question shown to the operator — the loop is parked until they reply. " +
          "Their reply (possibly free text, not one of the options) arrives as your next user message.",
      );
      this.awaitingUser = true;
      this.setStatus("needs_operator", question.slice(0, 80));
      await this.answerUnansweredToolCalls(m);
      throw Object.assign(new Error("waiting for user"), { name: "WaitForUser" });
    },
    get_todo: async (call, _m) => {
      await this.answerMeta(
        call,
        this.todo.trim() || "(todo.md is empty — no task list yet)",
      );
      return "next";
    },
    set_todo: async (call, _m) => {
      const a = safeParse(call.function.arguments);
      const ACTIONS = new Set(["done", "reopen", "add", "remove"] as const);
      const updates = Array.isArray(a.updates)
        ? a.updates
            .map((u: unknown) => {
              const o = (u ?? {}) as { item?: unknown; done?: unknown; action?: unknown };
              const raw = String(o.action ?? "");
              const action = ACTIONS.has(raw as never)
                ? (raw as "done" | "reopen" | "add" | "remove")
                : undefined;
              return {
                item: String(o.item ?? ""),
                done: o.done !== false,
                ...(action ? { action } : {}),
              };
            })
            .filter((u: { item: string }) => u.item.trim())
        : [];
      if (updates.length > 0) {
        const note = await this.updateTodoItems(updates, "agent");
        await this.answerMeta(call, `${note} (visible to the operator)`);
        return "next";
      }
      const content = String(a.content ?? "").slice(0, 32_000);
      if (!content.trim()) {
        await this.answerMeta(
          call,
          "nothing to do: pass updates:[{item, action}] to change items " +
            "(action: done | reopen | add | remove), or content to replace the whole list",
        );
        return "next";
      }
      await this.setTodo(content, "agent");
      await this.answerMeta(call, "task list replaced (visible to the operator)");
      return "next";
    },
    get_feedback: async (call, _m) => {
      const fb = await fs.readFile(this.feedbackFile, "utf8").catch(() => "");
      this.messages.push({
        role: "tool",
        tool_call_id: call.id,
        content: fb.trim() || "(no feedback rules recorded yet)",
      });
      return "next";
    },
    add_feedback: async (call, _m) => {
      const a = safeParse(call.function.arguments);
      const rule = String(a.rule ?? "").trim().slice(0, 500);
      if (!rule) {
        this.messages.push({ role: "tool", tool_call_id: call.id, content: "rule required" });
        return "next";
      }
      const existing = await fs.readFile(this.feedbackFile, "utf8").catch(() => "");
      const lines = existing.split("\n");
      const idx = lines.findIndex((l) => l.includes(rule.slice(0, 60)));
      if (idx !== -1 && /^\s*- /.test(lines[idx]!)) {
        const current = lines[idx] ?? "";
        const m = current.match(/\[x(\d+)\]/);
        const count = m ? Number(m[1]) + 1 : 2;
        lines[idx] = current.replace(/\[x\d+\]\s*/, "").replace(/- /, `- [x${count}] `);
        await fs.writeFile(this.feedbackFile, lines.join("\n"), "utf8");
        this.messages.push({
          role: "tool",
          tool_call_id: call.id,
          content: `rule already existed — count raised to ${count}. Repeated violations will be enforced more strictly.`,
        });
      } else {
        const entry = `\n- [x1] ${rule}`;
        await fs.writeFile(this.feedbackFile, existing + (existing ? "\n" : "") + "# Feedback rules\n" + entry, "utf8");
        this.messages.push({ role: "tool", tool_call_id: call.id, content: "feedback rule recorded — follow it from now on" });
      }
      return "next";
    },
    record_decision: async (call, _m) => {
      await this.adoptLogBranch();
      const a = safeParse(call.function.arguments);
      const decision = String(a.decision ?? "").trim().slice(0, 500);
      const rationale = String(a.rationale ?? "").trim().slice(0, 2000);
      const alternatives = Array.isArray(a.alternatives) ? a.alternatives.map(String).slice(0, 5) : [];
      if (!decision || !rationale) {
        this.messages.push({
          role: "tool",
          tool_call_id: call.id,
          content: "decision and rationale are both required — record why, not just what",
        });
        return "next";
      }
      await fs.appendFile(
        this.decisionsFile,
        `\n## ${new Date().toISOString()} — ${decision}\n` +
          `- Why: ${rationale}\n` +
          (alternatives.length ? `- Alternatives considered:\n${alternatives.map((x) => `  - ${x}`).join("\n")}\n` : ""),
        "utf8",
      );
      await this.log.append("decision", this.currentSession, this.currentBranch, {
        decision,
        rationale,
        alternatives,
      });
      await this.answerMeta(call, "decision recorded to decisions.md");
      return "next";
    },
    get_decisions: async (call, _m) => {
      const dec = await fs.readFile(this.decisionsFile, "utf8").catch(() => "");
      this.messages.push({
        role: "tool",
        tool_call_id: call.id,
        content: dec.trim() || "(decisions.md is empty — no decisions recorded yet)",
      });
      return "next";
    },
    read_memory: async (call, _m) => {
      const a = safeParse(call.function.arguments);
      const query = String(a.query ?? "").trim();
      const mem = await fs.readFile(this.memoryFile, "utf8").catch(() => "");
      if (!mem.trim()) {
        await this.answerMeta(call, "(memory.md is empty — nothing noted yet)");
        return "next";
      }
      if (!query) {
        /**
         * No query means "give me everything", and everything is now tens of KB — memory.md is capped at
         * 32_000 chars and a long-lived session fills it. Dumping that into the transcript costs more than
         * the answer is worth, and the prompt already carries a digest, so cap it and say how to narrow.
         */
        const body = mem.trim();
        await this.answerMeta(
          call,
          body.length <= MEMORY_DUMP_LIMIT
            ? body
            : `${body.slice(0, MEMORY_DUMP_LIMIT)}\n… (truncated — ${body.length} chars in memory.md; ` +
                `pass a query to read a specific part)`,
        );
        return "next";
      }
      const needle = query.toLowerCase();
      const lines = mem.split(/\r?\n/);
      const hits = lines.filter((line) => line.toLowerCase().includes(needle));
      const headingAt = (idx: number): string => {
        for (let i = idx; i >= 0; i--) {
          const l = lines[i]!.trim();
          if (/^#{1,6}\s/.test(l)) return l;
        }
        return "";
      };
      const provenanceAt = (idx: number): string => {
        for (let i = idx; i >= Math.max(0, idx - 6); i--) {
          const l = lines[i]!.trim();
          if (l.startsWith("_from:")) return l.replace(/^_|_$/g, "");
        }
        return "";
      };
      const rendered = hits.slice(0, 40).map((line) => {
        const idx = lines.indexOf(line);
        const head = headingAt(idx);
        const prov = provenanceAt(idx);
        const where = [head, prov].filter(Boolean).join(" · ");
        return where ? `${line}\n    ↳ ${where}` : line;
      });
      await this.answerMeta(
        call,
        hits.length
          ? `${hits.length} line(s) matching ${JSON.stringify(query)}` +
            `${hits.length > 40 ? ` (showing the first 40)` : ""}:\n${rendered.join("\n")}`
          : `(no line in memory.md matches ${JSON.stringify(query)} — ${mem.split(/\r?\n/).length} lines searched; call read_memory with no query to see all of it)`,
      );
      return "next";
    },
    list_skills: async (call, _m) => {
      await this.refreshSkills();
      const list = this.skillsCache.length
        ? this.skillsCache.map((s) => `- ${s.name}: ${s.description || "(no description)"}`).join("\n")
        : "(no skills yet — create one with save_skill)";
      await this.answerMeta(call, list);
      return "next";
    },
    set_memory: async (call, _m) => {
      const a = safeParse(call.function.arguments);
      const content = String(a.content ?? "").slice(0, 32_000);
      await fs.writeFile(this.memoryFile, content, "utf8");
      await this.answerMeta(
        call,
        `memory.md REPLACED (${content.length} bytes). It is not in your prompt — call read_memory when you need it.`,
      );
      return "next";
    },
    forget_memory: async (call, _m) => {
      const a = safeParse(call.function.arguments);
      const query = String(a.query ?? "").trim();
      if (!query) {
        await this.answerMeta(call, "forget_memory needs a `query` — nothing removed");
        return "next";
      }
      const prev = await fs.readFile(this.memoryFile, "utf8").catch(() => "");
      if (!prev.trim()) {
        await this.answerMeta(call, "(memory.md is empty — nothing to forget)");
        return "next";
      }
      const needle = query.toLowerCase();
      const kept: string[] = [];
      const removed: string[] = [];
      for (const line of prev.split(/\r?\n/)) {
        if (line.toLowerCase().includes(needle)) removed.push(line);
        else kept.push(line);
      }
      if (removed.length === 0) {
        await this.answerMeta(
          call,
          `(no line in memory.md matches ${JSON.stringify(query)} — nothing removed)`,
        );
        return "next";
      }
      const next = kept.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
      await fs.writeFile(this.memoryFile, next, "utf8");
      await this.answerMeta(
        call,
        `removed ${removed.length} line(s) from memory.md:\n${removed.join("\n").slice(0, 1_500)}\n` +
          `(memory.md is now ${next.length} bytes — re-add with add_memory if that was wrong)`,
      );
      return "next";
    },
    add_memory: async (call, _m) => {
      const a = safeParse(call.function.arguments);
      const text = String(a.text ?? "").trim().slice(0, 8_000);
      if (!text) {
        await this.answerMeta(call, "add_memory needs non-empty `text` — nothing appended");
        return "next";
      }
      const prev = await fs.readFile(this.memoryFile, "utf8").catch(() => "");
      const sep = prev && !prev.endsWith("\n") ? "\n" : "";
      const next = `${prev}${sep}${text}\n`;
      await fs.writeFile(this.memoryFile, next.slice(0, 32_000), "utf8");
      await this.answerMeta(
        call,
        `appended to memory.md (now ${next.length} bytes). Not in your prompt — call read_memory to see it.`,
      );
      return "next";
    },
  };

  private async runTurnsUntilIdle(): Promise<boolean> {
    let finished = false;
    /**
     * Once per ROUND, not once per LLM turn.
     *
     * Clearing it each turn made the flag useless: the model files the report in one turn, the loop resets it before
     * the next, and the "reported." that ends the round is seen with the flag already false — so the forced continue
     * never fired (MEASURED: the #215 test failed with the per-turn reset).
     */
    this.reportedThisRound = false;
    this.workedThisRound = false;
    this.toolCalledThisRound = false;
    this.emptyReplyRetries = 0;
    /**
     * …and the nudge BUDGET resets per round too.
     *
     * It used to be reset only by a round that called a work tool, so two report-only rounds in a row left it at 1 and
     * the second one was silently skipped — MEASURED on this operator's own session: `report_progress` → "reported." →
     * `round complete` with no `auto-continue-after-progress` note, because the previous report round had already spent
     * the budget and nothing had reset it since.
     */
    this.reportedNudges = 0;
    const cap = Math.max(0, this.opts.maxTurnsPerRound ?? 200);
    for (let guard = 0; cap === 0 || guard < cap; guard++) {
      if (this.stopRequested) return finished;
      this.drainPendingPrompts();
      await this.refreshSkills();
      this.progressRequestedThisRound = false;
      await this.maybeRequestProgress();
      if (this.compactRequested) {
        this.compactRequested = false;
        await this.maybeCompact(true);
      } else {
        await this.maybeCompact();
      }

      await this.log.append("state", this.currentSession, this.currentBranch, {
        from: this.status,
        to: this.status,
        detail: "llm turn start",
        turn: ++this.stats.turns,
      });
      let res;
      try {
        res = await this.llmCall(this.buildMessages(), allToolSpecs(), (s) => {
          bus.emit("update", {
            kind: "llm-delta",
            agentId: this.opts.id,
            sessionId: this.currentSession,
            text: s.text,
            reasoning: s.reasoning,
          } satisfies BusEvent);
          /**
           * Cut a degenerate stream off as it happens (#209).
           *
           * "DeepSeekが `  ********` を一生吐いたりするので無駄にトークン食って困る". Every chunk is a valid token, so
           * nothing downstream notices — the only place that can stop it is the accumulator. Aborting here is what
           * the abort controller is for; the catch below turns it into a nudge rather than a stop.
           */
          const streamed = `${s.text}${s.reasoning}`;
          if (!this.degenerateOutput && (isDegenerateRepeat(streamed) || isRepeatedThought(streamed))) {
            this.degenerateOutput = true;
            void this.log.append("system_note", this.currentSession, this.currentBranch, {
              event: "degenerate-output-stopped",
              chars: s.text.length + s.reasoning.length,
              detail: "the model began repeating the same characters; the stream was aborted before it could burn the context",
            });
            try {
              this.abort?.abort();
            } catch {
            }
          }
        });
      } catch (err) {
        const partial = (err as { partial?: { text?: string; reasoning?: string } }).partial;
        if (this.stopRequested && partial && (partial.text || partial.reasoning)) {
          await this.log.append("message", this.currentSession, this.currentBranch, {
            role: "assistant",
            content: partial.text ?? "",
            reasoning: partial.reasoning,
            interrupted: true,
          });
          this.messages.push(
            assistantTurn({ role: "assistant", content: partial.text ?? "" }, partial.reasoning),
          );
        } else if (this.stopRequested) {
          await this.log.append("system_note", this.currentSession, this.currentBranch, {
            event: "turn-interrupted",
            detail: "stopped before any output arrived",
          });
        }
        if (isContextOverflow(err) && !this.stopRequested) {
          const attempt = (this.overflowRecoveries += 1);
          await this.log.append("system_note", this.currentSession, this.currentBranch, {
            event: "overflow-recovery",
            attempt,
            detail: String((err as Error).message).slice(0, 200),
          });
          const before = this.stats.compactions;
          const shrink = OVERFLOW_SHRINK_STEPS[Math.min(attempt - 1, OVERFLOW_SHRINK_STEPS.length - 1)]!;
          await this.maybeCompact(true, shrink);
          if (this.stats.compactions > before) {
            await this.log.append("system_note", this.currentSession, this.currentBranch, {
              event: "overflow-recovered",
              attempt,
            });
            guard--;
            continue;
          }
        }
        const nodeCap = isRequestNodeLimit(err);
        if (nodeCap.hit && !this.stopRequested) {
          await this.log.append("system_note", this.currentSession, this.currentBranch, {
            event: "request-node-limit",
            limit: nodeCap.limit,
            messages: this.messages.length,
            detail: String((err as Error).message).slice(0, 200),
          });
          throw new Error(
            `this request is too LARGE IN STRUCTURE for the provider, not in tokens: the gateway caps ` +
              `the body at ${nodeCap.limit ?? "a fixed number"} JSON nodes and this session sends ` +
              `${this.messages.length} messages on top of its tool calls and images. Compacting does ` +
              `not reliably get under that cap — start a new session, or reduce the message/tool/image ` +
              `count (a fork at a recent point keeps the context you need). The provider's own words: ` +
              `${String((err as Error).message).slice(0, 300)}`,
          );
        }
        throw err;
      }
      this.overflowRecoveries = 0;
      if (res.usage) {
        const inTok = res.usage.inputTokens ?? 0;
        const cached = res.usage.cachedInputTokens ?? 0;
        this.stats.inputTokens += inTok;
        this.stats.cachedInputTokens += cached;
        this.stats.outputTokens += res.usage.outputTokens ?? 0;
        if (this.modelPricing) {
          const p = this.modelPricing;
          const uncached = Math.max(0, inTok - cached);
          this.stats.costUsd =
            (this.stats.costUsd ?? 0) +
            (uncached * p.prompt +
              (res.usage.outputTokens ?? 0) * p.completion +
              cached * (p.cacheRead ?? p.prompt * 0.1));
        }
        this.lastUsage = {
          input: res.usage.inputTokens ?? 0,
          output: res.usage.outputTokens ?? 0,
          cached: res.usage.cachedInputTokens,
        };
        await this.log.append("usage", this.currentSession, this.currentBranch, res.usage);
        /**
         * Push the new usage so the context meter moves while the agent works.
         *
         * `ctx.usedTokens` rides on the agent snapshot, which only went out on a session-title write — so the meter sat
         * still for an entire turn and jumped at the end. Reported as "コンテキストウィンドウ消費がリアルタイムで
         * 更新されてない? ターンごとにWSに乗せれば良いはず": once per LLM call is exactly that, and it is already the
         * moment the number changes.
         */
        this.emitSnapshotUpdate();
      }

      // `assistantTurn` carries the thinking, which is what `reasoning_content` is sent from (#187)
      const m = assistantTurn(res.message, res.reasoning);
      const isPlaceholder = isPlaceholderContent(m.content, !!m.tool_calls?.length);
      /**
       * After a tool call, a turn that carries no visible text and no tool calls is an empty reply, not an
       * answer to the operator (#318). The failing response is NOT pushed to history: resend the exact same
       * context so the model gets another chance to produce the text. finish ends the round, ask_operator
       * parks it, and a background bash is waiting on a job, so none of those count as "called a tool".
       */
      const visibleText = isPlaceholder ? "" : String(m.content ?? "");
      if (!m.tool_calls?.length && !visibleText.trim() && this.toolCalledThisRound) {
        if (this.emptyReplyRetries < 3) {
          this.emptyReplyRetries += 1;
          await this.log.append("system_note", this.currentSession, this.currentBranch, {
            event: "llm-retry",
            attempt: this.emptyReplyRetries,
            waitMs: 0,
            where: "empty-reply",
            error: "the model returned no text after a tool call — resending the same context",
          });
          continue;
        }
        await this.log.append("system_note", this.currentSession, this.currentBranch, {
          event: "empty-reply-stalled",
          attempts: this.emptyReplyRetries,
          detail:
            "the model kept returning no text after tool calls — stopping instead of resending the same context again",
        });
      }
      await this.log.append("message", this.currentSession, this.currentBranch, {
        role: "assistant",
        content: isPlaceholder ? "" : (m.content ?? ""),
        toolCalls: m.tool_calls?.map((c) => ({ id: c.id, name: c.function.name })),
        reasoning: res.reasoning,
        ...(res.finishReason ? { finishReason: res.finishReason } : {}),
      });
      this.lastAssistantText = isPlaceholder ? "" : (m.content ?? "");
      this.lastReasoning = res.reasoning ?? "";
      /**
       * Reset the "stop was questioned" counters only on REAL work.
       *
       * `finish`, `report_progress` and the meta tools are not work — and counting them as such would reset the
       * bound on the very call being questioned, so a model that keeps calling `finish` would be refused
       * forever instead of once.
       */
      if (m.tool_calls?.some((c) => !NON_WORK_TOOLS.has(c.function.name))) {
        this.workedThisRound = true;
        this.contextClaimNudges = 0;
        this.ownLimitNudges = 0;
        this.blockerAsks = 0;
        this.attemptAsks = 0;
        this.reportedNudges = 0;
        this.stalledReportContinues = 0;
        /**
         * `reportedThisRound` deliberately SURVIVES work done after the report.
         *
         * Measured in prismrv-2 (events 1077→1087): `report_progress`, one `bash git status`, then a summary of the
         * finished work — and the operator's verdict on narrowing the rule to "only a stop immediately after the
         * report" was "これ緩めないほうがいいかも / このパターンは結構ある". A report followed by a little tidying and a
         * summary IS the shape that will be answered, and it is answered once per round.
         */
      }
      this.messages.push(m);
      this.turnsSinceProgress++;
      this.activityChars += m.content?.length ?? 0;

      if (!m.tool_calls?.length) {
        if (this.opts.parent) {
          if (this.pendingSubReport) {
            this.messages.push({
              role: "user",
              content:
                "[harness] Report delivered. If this IS your final answer, call finish() now with a summary for your parent; otherwise continue the task.",
            });
          } else {
            this.pendingSubReport = (m.content ?? "").trim();
            this.messages.push({
              role: "user",
              content:
                "[harness] If you are done, call finish() with a summary for your parent so it receives your report. Otherwise continue the task.",
            });
          }
          continue;
        }
        return finished;
      }

      for (const call of m.tool_calls) {
        if (this.stopRequested) {
          await this.answerUnansweredToolCalls(m);
          return finished;
        }
        /**
         * `ask_user` is the pre-rename name of `ask_operator` and stays dispatchable.
         *
         * One normalization point: a prompt written before the rename, a session resumed mid-call, or an operator's own
         * note that still says `ask_user` all keep working. The spec advertises only `ask_operator`.
         */
        const toolName = call.function.name === "ask_user" ? "ask_operator" : call.function.name;
        if (
          toolName !== "finish" &&
          toolName !== "ask_operator" &&
          !(toolName === "bash" && safeParse(call.function.arguments).background === true)
        )
          this.toolCalledThisRound = true;
        const meta = this.metaHandlers[toolName as MetaToolName];
        if (meta) {
          if ((await meta(call, m)) === "end") {
            finished = true;
            return true;
          }
          continue;
        }

        await this.log.append("tool_call", this.currentSession, this.currentBranch, {
          callId: call.id,
          name: call.function.name,
          args: safeParse(call.function.arguments),
          argsRaw: call.function.arguments,
        });
        const t0 = Date.now();
        let result: Awaited<ReturnType<typeof executeTool>>;
        try {
          await this.ensureWorkspace();
          result = await executeTool(call.function.name, call.function.arguments, this.toolCtx);
        } catch (err) {
          result = { ok: false, result: `tool could not run: ${(err as Error).message}` };
        }
        this.stats.toolCalls++;
        this.consecutiveIdleRounds = 0;
        const capped = clipLines(result.result, 8000);
        // data URL → `blobs/<hash>` (idempotent, so re-reading the same picture costs one file)
        const imageRef = async (u: string): Promise<string> =>
          (await storeImage(this.imagesDir, u)).ref;
        await this.log.append("tool_result", this.currentSession, this.currentBranch, {
          callId: call.id,
          name: call.function.name,
          ok: result.ok,
          durationMs: Date.now() - t0,
          result: capped,
          /**
           * The IMAGE itself belongs in the log, or a restored session cannot rebuild the request.
           *
           * MEASURED (v0.37.69, `github-bug-research-1f48715f` seq 11280): the `tool_result` row held
           * only the TEXT — "the image itself is attached to this message, so you are looking at it" —
           * and the picture existed nowhere. On restore the model reads that sentence, finds no image,
           * and has to invent what it saw.
           *
           * It is stored as a `blobs/<sha256>` reference, not inline: see `src/log/blobs.ts`.
           */
          ...(result.image ? { images: [{ url: await imageRef(result.image.url), name: result.image.name }] } : {}),
        });
        /**
         * A tool may hand the model an IMAGE (read_file on a picture).
         *
         * It rides on the tool message as `content_parts`, which `sanitize()` already knows how to send
         * to a vision model. The text stays in `content` so the log, the timeline and a non-vision model
         * all still see something meaningful.
         */
        this.messages.push({
          role: "tool",
          tool_call_id: call.id,
          content: capped,
          ...(result.image
            ? {
                content_parts: [
                  { type: "text" as const, text: capped },
                  { type: "image_url" as const, image_url: { url: result.image.url } },
                ],
              }
            : {}),
        });
        if (result.ok) {
          this.consecutiveToolErrors = 0;
          this.malformedNudgeSent = false;
        } else {
          this.consecutiveToolErrors += 1;
        }
        const toolLimit = this.opts.maxConsecutiveToolErrors ?? 0;
        const malformed =
          !result.ok && isMalformedToolCall(call.function.arguments, result.result);
        // #285: malformed/empty tool-call arguments are a stream/format problem, not a command
        // failure. Correct once before the hard runaway stop so the model can re-issue valid,
        // compact calls; the runaway backstop still fires if failures continue after the nudge.
        const nudgeAt = Math.max(2, Math.min(3, toolLimit - 2));
        if (
          malformed &&
          !this.malformedNudgeSent &&
          this.malformedNudges < 2 &&
          this.consecutiveToolErrors >= nudgeAt &&
          this.consecutiveToolErrors < toolLimit &&
          !this.stopRequested
        ) {
          this.malformedNudgeSent = true;
          this.malformedNudges += 1;
          const nudge = this.harnessMessage(
            `[harness] Your last tool call did not arrive as valid arguments — the tool received empty or truncated JSON ` +
              `(${result.result.slice(0, 160)}). This is a call-format/streaming problem, not a command failure. ` +
              `Re-issue the SAME intent with COMPLETE, valid JSON. If you are writing a large file, split it into smaller chunks ` +
              `(append/heredoc or the editor tools) and keep each arguments object short and properly closed; do not repeat the identical broken call.`,
          );
          await this.log.append("prompt", this.currentSession, this.currentBranch, { source: "harness", text: nudge });
          this.messages.push({ role: "user", content: nudge });
          this.consecutiveIdleRounds = 0;
        } else if (this.consecutiveToolErrors >= toolLimit) {
          await this.log.append("system_note", this.currentSession, this.currentBranch, {
            event: "runaway-detected",
            failures: this.consecutiveToolErrors,
            limit: this.opts.maxConsecutiveToolErrors,
            lastTool: call.function.name,
            lastError: result.result.slice(0, 300),
          });
          throw new Error(
            `runaway detection: ${this.consecutiveToolErrors} consecutive tool failures ` +
              `(last: ${call.function.name})`,
          );
        }
      }
      await this.answerUnansweredToolCalls(m);
      if (finished) return true;
    }
    return finished;
  }

  async answerUnansweredToolCalls(m: ChatMessage): Promise<void> {
    const calls = m.tool_calls ?? [];
    if (!calls.length) return;
    const answered = new Set<string>();
    for (const existing of this.messages) {
      if (existing.role === "tool" && existing.tool_call_id) answered.add(existing.tool_call_id);
    }
    for (const call of calls) {
      if (answered.has(call.id)) continue;
      const content = "(not completed — the tool did not run)";
      this.messages.push({ role: "tool", tool_call_id: call.id, content });
      await this.log.append("tool_result", this.currentSession, this.currentBranch, {
        callId: call.id,
        name: call.function.name,
        ok: false,
        durationMs: 0,
        result: content,
        synthesized: true,
      });
    }
  }

  private buildMessages(): ChatMessage[] {
    const sys = this.systemPrompt();
    const hasSystem = this.messages[0]?.role === "system";
    const head: ChatMessage[] = [{ role: "system", content: sys }];
    return hasSystem ? [...head, ...this.messages.slice(1)] : [...head, ...this.messages];
  }

  /**
   * AGENTS.md is passed WHOLE, and read in one place.
   *
   * It was `readFileSync(...).slice(0, 12_000)` in three places — MEASURED on this repository: 56,290 characters, so
   * ~79% of the project's rules never reached the model, while the prompt line says "EMBEDDED in this prompt below when
   * present — read them here, don't re-read_file it". The rules that were cut are exactly the ones written after
   * repeated bugs (reproduce before fixing, verify the PATH a helper is called from, prefer the real measurement over a
   * synthetic test), so the harness hid its own hard-won knowledge and then behaved as if it had been told.
   *
   * `reloadAgentsMd` compared the same truncated prefix, so an edit in the second half was invisible to the reload too.
   */
  private readAgentsMd(): string {
    try {
      const p = path.join(this.opts.workspace, "AGENTS.md");
      if (!existsSync(p)) return "";
      return readFileSync(p, "utf8");
    } catch {
      return "";
    }
  }

  private reloadAgentsMd(): string | null {
    if (!this.agentsMdLoaded) return null;
    const fresh = this.readAgentsMd();
    if (!fresh) return null;
    if (fresh === this.agentsMd) return null;
    this.agentsMd = fresh;
    return fresh;
  }

  private agentsMd = "";
  private agentsMdLoaded = false;
  private skillCatalogue = "";
  private memoryDigest = "";

  private systemPrompt(): string {
    if (!this.agentsMdLoaded) {
      this.agentsMdLoaded = true;
      this.agentsMd = this.readAgentsMd();
      /**
       * The workspace listing is NOT in the system prompt any more.
       *
       * It used to be a `workspace-snapshot.txt` beside the session: the top level of the workspace, captured ONCE at the first
       * prompt and then frozen — deliberately, to keep the prompt's prefix byte-identical for the provider's cache. What that
       * bought was a prompt that claimed the workspace looked a certain way forever, followed by the instruction "do NOT list
       * again what is already here", which tells the model to TRUST the stale listing over the tool that answers correctly.
       * MEASURED: 723 such files, 2.9MB, one per session, all copies of the same directory at different moments.
       *
       * `list_dir` answers the same question in one call, always current, and the model already has it. Nothing is written now
       * and nothing is read; existing files are simply ignored.
       */
      this.skillCatalogue = this.skillCatalogueText();
      this.memoryDigest = this.memoryDigestText();
    }
    let sys = SYSTEM_TEMPLATE;

    sys +=
      `\n\n## Workspace\n` +
      `Absolute path: ${this.opts.workspace}\n` +
      `All relative paths are resolved against this directory.`;

    if (this.agentsMd.trim()) {
      // the whole file, with its size stated so the model can tell "this is everything" from "this was cut"
      // the heading stays stable (tests and the model both key on it); the size line says "this is the whole file", so a
      // model cannot mistake it for an excerpt the way it could when 79% was silently cut
      sys +=
        `\n\n## Project instructions (AGENTS.md)\n` +
        `(complete file, ${this.agentsMd.length.toLocaleString()} characters)\n\n` +
        this.agentsMd;
    }
    if (this.skillCatalogue) {
      sys +=
        `\n\n## Skills available in this workspace\n${this.skillCatalogue}\n` +
        `Load one with load_skill(name, instructions) when its description matches your task — ` +
        `pass what you want done so the instructions arrive with the playbook. ` +
        `list_skills() shows the full detail.`;
    }
    if (this.memoryDigest) {
      sys +=
        `\n\n## Your durable notes (memory.md — a DIGEST, not the whole file)\n${this.memoryDigest}\n` +
        `The full notes are NOT in this prompt. When any of the above may bear on the task — ` +
        `prior decisions, gotchas, where you left off — search them: ` +
        `read_memory(query) returns the matching lines, read_memory() with no query returns everything. ` +
        `Write with add_memory(text) (appends; never loses an earlier note).`;
    }
    /**
     * When the MCP catalog is too large to SEND, the system prompt has to carry the map.
     *
     * Every tool description is absent from a deferred request, so the model can only search by
     * guessing keywords. Naming the servers (and their configured descriptions) is what makes
     * `search_tools` usable — the same reason ChatGPT's MCP integration lists them.
     */
    const catalogNote = currentCatalog(toolSpecs().length + metaToolSpecs().length).guidance;
    if (catalogNote) sys += catalogNote;
    return sys;
  }

  private auditEvidence(summary: unknown): string {
    const lines: string[] = [];
    for (let i = this.messages.length - 1; i >= 0 && lines.length < 24; i--) {
      const m = this.messages[i]!;
      const text = String(m.content ?? "").trim();
      if (!text) continue;
      if (m.role === "user") break;
      const who = m.role === "assistant" ? "worker" : m.role;
      lines.push(`${who}: ${text.replace(/\s+/g, " ").slice(0, 400)}`);
    }
    const tail = String(summary ?? "").trim();
    if (tail && !lines.some((l) => l.includes(tail.slice(0, 60)))) lines.unshift(`finish summary: ${tail}`);
    return lines.reverse().join("\n").slice(0, 6000);
  }

  private async captureRecentTurns(): Promise<string[]> {
    const recent: string[] = [];
    for (let i = this.messages.length - 1; i >= 0 && recent.length < 6; i--) {
      const m = this.messages[i]!;
      if (m.role === "user") continue;
      const text = String(m.content ?? "").trim();
      if (!text || PLACEHOLDER_TEXT.test(text)) continue;
      if (HARNESS_ACK.test(text)) continue;
      const who = m.role === "tool" ? "tool" : m.role;
      let line = `[${who}] ${text}`;
      if (m.role === "tool") {
        line = `[${who}] ${(m.content ?? "").trim().slice(0, 1200)}`;
      }
      recent.unshift(line.slice(0, 20_000));
    }
    return recent;
  }

  private async runAuditor(first: ChatMessage[]): Promise<string> {
    const AUDIT_MAX_STEPS = 12;
    const step = (data: Record<string, unknown>) =>
      this.log.append("audit_step", this.currentSession, this.currentBranch, data).catch(() => {});
    const auditTools = toolSpecs().filter((t) => AUDIT_READ_ONLY_TOOLS.has(t.function.name));
    const messages: ChatMessage[] = [...first];
    await step({ step: "started", tools: auditTools.map((t) => t.function.name) });
    for (let i = 0; i < AUDIT_MAX_STEPS; i++) {
      const res = await this.callLlm(messages, auditTools);
      const text = String(res.message.content ?? "");
      const calls = res.message.tool_calls ?? [];
      if (!calls.length) {
        if (text.trim()) await step({ step: "reply", text: text.slice(0, 400) });
        return text;
      }
      messages.push(assistantTurn({ role: "assistant", content: text, tool_calls: calls }, res.reasoning));
      for (const call of calls) {
        await step({ step: "tool", name: call.function?.name, args: String(call.function?.arguments ?? "").slice(0, 200) });
        let out: { ok: boolean; result: string };
        try {
          out = await executeTool(String(call.function?.name ?? ""), String(call.function?.arguments ?? "{}"), {
            ...this.toolCtx,
            readOnly: true,
            allowMutatingForReview: ["bash"],
          });
        } catch (err) {
          out = { ok: false, result: `tool failed: ${String((err as Error).message).slice(0, 200)}` };
        }
        await step({
          step: "tool_done",
          name: call.function?.name,
          ok: out.ok,
          chars: out.result.length,
        });
        messages.push({
          role: "tool",
          tool_call_id: call.id,
          content: clipLines(out.result, 20_000),
        });
      }
    }
    const final = await this.callLlm(
      [...messages, { role: "user", content: "Stop investigating. Reply with the verdict line only." }],
      [],
    );
    return String(final.message.content ?? "");
  }

  private async handleFinish(argsJson: string): Promise<void> {
    const args = safeParse(argsJson);
    /**
     * A finish that omits `goalComplete` claims completion, so it is audited.
     *
     * `=== true` treated an omitted argument as "not completing" — so the monitor saw a `finish` with no false claim (and
     * nothing to warn about) while the audit never ran, and the goal could be done on the agent's own say-so. Reported as
     * "goalComplete が渡されなかった場合にgoal doneになるのにauditされないっぽい / goalComplete が undefined だった場合にこの経路に
     * 落ちてそう". Only an EXPLICIT `false` means "I am stopping without completing".
     */
    const completesGoal = args.goalComplete !== false;
    if (completesGoal && this.goal.status !== "done") {
      /**
       * A goal that was never SET is nothing to audit (#316).
       *
       * `goal` starts as `{ text: "", status: "active" }`, so "not done" was true for a session with no objective at all:
       * `finish(goalComplete=true)` ran the auditor against an empty objective and could reject a completion claim about a
       * goal the operator never set. `paused` is handled the same way — no audit, the summary is still appended.
       */
      if (!this.goal.text.trim()) {
        /**
         * Nothing to audit — but the completion claim is still accepted, the way a goal with no verification contract is:
         * the summary is the operator's to read, and the status moves to done (there is no objective to hold open).
         */
        await this.setGoalStatus("done", "agent");
        await this.appendFinalMessage(args);
        return;
      }
      /**
       * A PAUSED goal is not the agent's to complete.
       *
       * `paused` means the operator took the goal off the agent's hands, so a `finish(goalComplete)`
       * must not run the audit — reported as "goal pausedでもgoal auditが動く". It also must not flip the
       * status to done: that would silently undo the pause. The final message is still appended, because
       * the work itself is real and the operator should see the summary.
       */
      if (this.goal.status === "paused") {
        await this.log.append("system_note", this.currentSession, this.currentBranch, {
          event: "finish-ignored-while-paused",
          detail: "the goal is paused, so a completion claim neither runs the audit nor marks it done",
        });
        await this.appendFinalMessage(args);
        return;
      }
      {
        /**
         * The audit runs whether or not a verification contract was written.
         *
         * It used to be gated on `goal.verify`, so a goal without one was completed by the agent's own claim and nothing
         * checked it — reported as "verification contract 書いてないとgoal auditされない". The objective is the contract of
         * last resort, and `auditPrompt` says so when the contract is empty.
         */
        await this.log.append("goal", this.currentSession, this.currentBranch, {
          event: "audit-started",
          verify: (this.goal.verify ?? "").slice(0, 2000),
        });
        this.auditAttempts++;
        try {
          const evidence = this.auditEvidence(args.summary);
          const auditMessages: ChatMessage[] = [
            { role: "user", content: auditPrompt({ goal: this.goal.text, verify: this.goal.verify ?? "", summary: String(args.summary ?? ""), evidence }) },
          ];
          const text = await this.runAuditor(auditMessages);
          const verdict = parseAuditVerdict(text);
          if (verdict.kind === "none") {
            /**
             * With NO verification contract there is nothing an auditor could have refused, so an auditor that cannot answer
             * cannot hold the completion either — the objective is the contract, and the agent's claim is all anyone has.
             *
             * This is the one case where an unusable verdict still completes. With a contract written, #128 stands: an
             * unusable audit is NOT an approval, the goal stays active, and the cap says so loudly.
             */
            if (!(this.goal.verify ?? "").trim()) {
              await this.log.append("system_note", this.currentSession, this.currentBranch, {
                event: "audit-skipped-no-contract",
                detail: "no verification contract was written, so there is nothing to audit — completing without a verdict",
              });
              await this.setGoalStatus("done", "agent");
              await this.appendFinalMessage(args);
              return;
            }
            this.auditUnavailableStreak++;
            await this.log.append("system_note", this.currentSession, this.currentBranch, {
              event: "audit-failed",
              detail: verdict.detail,
              attempt: this.auditUnavailableStreak,
            });
            if (this.auditUnavailableStreak < 3) {
              this.queueAuditUnavailableRetry();
              await this.captureRecentTurns();
              return;
            }
            await this.log.append("system_note", this.currentSession, this.currentBranch, {
              event: "audit-unavailable-cap",
              attempts: this.auditUnavailableStreak,
              detail: "the completion audit could not produce a verdict repeatedly — stopping so the operator decides",
            });
            await this.captureRecentTurns();
            return;
          }
          const approved = verdict.kind === "approved";
          const feedback = verdict.reason;
          await this.setGoalAudit(approved ? "approved" : "changes-required", feedback);
          this.auditUnavailableStreak = 0;
          if (approved) {
            this.consecutiveAuditRejects = 0;
            this.lastAuditOutcome = {
              audited: true,
              verdict: "approved",
              attempt: this.auditAttempts,
              ...(this.lastRejectedAudit
                ? { previous: { verdict: "changes-required", feedback: this.lastRejectedAudit.feedback } }
                : {}),
            };
          } else {
            this.lastRejectedAudit = { feedback, attempt: this.auditAttempts };
            if (!this.preRejectionTurns.length) {
              this.preRejectionTurns = await this.captureRecentTurns();
            }
          }
          /**
           * The verdict has ONE surface: the goal event `setGoalAudit` just appended, which the timeline renders as a card with
           * its reason. An extra assistant message said the same thing a second time, immediately below it — reported as
           * "audit resultがagentとharnessで二重に出てる".
           */
          if (!approved) {
            this.consecutiveAuditRejects++;
            this.lastRejectedAudit = { feedback, attempt: this.auditAttempts };
            const gaps = feedback.trim()
              ? feedback.slice(0, 2000)
              : `The auditor returned no specific gaps. Re-read the verification contract above and re-run it yourself, item by item, before finishing again:\n\n${this.goal.verify?.slice(0, 2000) || this.goal.text.slice(0, 2000)}`;
            const retryText = `[harness] The completion audit REJECTED this finish. Address these gaps, then finish again with goalComplete=true:\n\n${gaps}`;
            if (this.consecutiveAuditRejects < (this.opts.maxAuditRejects ?? 3)) {
              this.pendingPrompts.push({ source: "harness", text: retryText, id: `h${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}` });
              /**
               * Logged HIDDEN: the verdict and its reason are already a row (the audit goal event renders as a card), so a
               * harness prompt repeating "REJECTED this finish …" directly under it read as a duplicate — reported as
               * "audit resultがagentとharnessで二重に出てる". The text still reaches the model and survives a restart.
               */
              await this.log.append("prompt", this.currentSession, this.currentBranch, {
                source: "harness",
                text: retryText,
                hidden: true,
              });
            }
            await this.captureRecentTurns();
            return;
          }
        } catch (err) {
          if (!(this.goal.verify ?? "").trim()) {
            await this.log.append("system_note", this.currentSession, this.currentBranch, {
              event: "audit-skipped-no-contract",
              detail: "no verification contract was written and the auditor could not run — completing without a verdict",
            });
            await this.setGoalStatus("done", "agent");
            await this.appendFinalMessage(args);
            return;
          }
          this.auditUnavailableStreak++;
          await this.log.append("system_note", this.currentSession, this.currentBranch, {
            event: "audit-failed",
            detail: String((err as Error).message).slice(0, 300),
            attempt: this.auditUnavailableStreak,
          });
          if (this.auditUnavailableStreak < 3) {
            this.queueAuditUnavailableRetry();
            await this.captureRecentTurns();
            return;
          }
          await this.log.append("system_note", this.currentSession, this.currentBranch, {
            event: "audit-unavailable-cap",
            attempts: this.auditUnavailableStreak,
            detail: "the completion audit could not produce a verdict repeatedly — stopping so the operator decides",
          });
          await this.captureRecentTurns();
          return;
        }
      }
    }
    await this.appendFinalMessage(args);
  }

  private queueAuditUnavailableRetry(): void {
    const text =
      `[harness] The completion audit could not produce a verdict — that is a problem with the ` +
      `AUDIT, not a finding about your work. Before finishing again, state plainly and briefly what ` +
      `you verified for each item of the contract, so the auditor has something to judge.\n\n` +
      `${this.goal.verify?.slice(0, 2000) || this.goal.text.slice(0, 2000)}`;
    this.pendingPrompts.push({ source: "harness", text, id: `h${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}` });
    void this.log
      .append("prompt", this.currentSession, this.currentBranch, { source: "harness", text })
      .catch(() => {});
  }

  private async appendFinalMessage(args: { summary?: unknown }): Promise<void> {
    const recent = await this.captureRecentTurns();
    const before = this.preRejectionTurns;
    this.preRejectionTurns = [];
    const combined = before.length
      ? [
          `[before the audit rejected the first finish — ${before.length} entries]`,
          ...before,
          `[after the rejection — the retry — ${recent.length} entries]`,
          ...recent,
        ]
      : recent;
    const outcome = this.lastAuditOutcome;
    this.lastAuditOutcome = null;
    await this.log.append("message", this.currentSession, this.currentBranch, {
      role: "assistant",
      final: true,
      content: String(args.summary ?? ""),
      ...(combined.length ? { recentContext: combined } : {}),
      ...(outcome
        ? {
            audited: outcome.audited,
            auditVerdict: outcome.verdict,
            auditAttempt: outcome.attempt,
            ...(outcome.previous
              ? {
                  previousAuditVerdict: outcome.previous.verdict,
                  previousAuditFeedback: outcome.previous.feedback.slice(0, 2000),
                }
              : {}),
          }
        : {}),
    });
  }

  private async maybeRequestProgress(): Promise<void> {
    /**
     * Never while the operator has a question on screen (#278).
     *
     * "ask_operator 中にharnessメッセージが来る" — MEASURED: a parked agent received EIGHT progress requests, each one a `[harness] …`
     * prompt pushed into its history for a turn the operator had not answered. The clock and the activity counter keep running while the
     * loop is suspended on the question, so nothing here stops it: the only correct answer is that a parked agent has no progress to
     * report and cannot act on a request to report it.
     *
     * `awaitingUser` is the flag the round-complete path already uses for the same reason.
     */
    /**
     * A parked question suppresses this, and `pendingQuestionId` is the durable half of that state.
     *
     * `awaitingUser` is a boolean that `start()` clears — and a round CAN be started while a question is on screen (a queued prompt, a
     * background job finishing, the operator typing without answering). The reported symptom is exactly that window: a `[harness] …`
     * prompt pushed into the history of an agent whose question nobody had answered yet. The question's own id is not cleared by any of
     * those paths, so it is the signal to trust.
     */
    if (this.awaitingUser || this.pendingQuestionId) return;
    const elapsedOk = Date.now() - this.lastProgressAt >= (this.opts.progressIntervalMs ?? 0);
    const activityOk =
      this.activityChars >= (this.opts.progressMinChars ?? 0) ||
      this.turnsSinceProgress >= (this.opts.progressMaxQuietTurns ?? 0);
    if (!elapsedOk || !activityOk) return;
    if (this.nudgedAtTurn === this.stats.turns) return;
    this.progressRequestedThisRound = true;
    this.lastProgressAt = Date.now();
    this.activityChars = 0;
    this.turnsSinceProgress = 0;
    const request = this.harnessMessage(PROGRESS_REQUEST);
    await this.log.append("prompt", this.currentSession, this.currentBranch, {
      source: "harness",
      text: request,
    });
    this.messages.push({ role: "user", content: request });
    // discovery is per-turn: a tool_id from an earlier turn must not be executable now
    resetToolCatalog(this.toolCtx);
    const res = await this.llmCall(this.buildMessages(), allToolSpecs());
    const calls = res.message.tool_calls ?? [];
    // same rule as the main loop: the thinking belongs to the message it came with (#187)
    if (res.reasoning && !res.message.reasoning) res.message.reasoning = res.reasoning;
    this.messages.push(res.message);
    await this.log.append("message", this.currentSession, this.currentBranch, {
      role: "assistant",
      content: res.message.content ?? "",
      reasoning: res.reasoning,
      ...(calls.length ? { toolCalls: calls.map((c) => ({ id: c.id, name: c.function.name })) } : {}),
      progressEcho: true,
    });
     let reported = calls.some((c) => c.function.name === "report_progress");
     /**
      * A question asked inside a progress turn must PARK, not be answered "not run" (#278).
      *
      * MEASURED: `ask_operator` was called during one of these turns, the loop answered it with "not run — this turn was a progress
      * request", and the agent carried on — so the operator never saw the question, the agent repeated it, and eight `[harness]` prompts
      * piled up in the history ("ask_operator 中にharnessメッセージが来る"). A progress request is an interruption the harness makes; a
      * question is the agent's and it outranks one.
      *
      * The turn ends here: the question event is written, `awaitingUser` is set so anything else that wants to speak stays quiet, and the
      * round gives up its remaining turns until the operator answers.
      */
     const asked = calls.find((c) => c.function.name === "ask_operator" || c.function.name === "ask_user");
     if (asked) {
      /**
       * The handler throws `WaitForUser` after parking, which is how the main loop ends a turn — caught here so the progress pass returns
       * instead of the round unwinding through an error path.
       */
      try {
        await this.metaHandlers.ask_operator(asked as never, res.message);
      } catch (err) {
        if ((err as Error).name !== "WaitForUser") throw err;
      }
      return;
     }
     for (const call of calls) {
      if (call.function.name === "report_progress") {
        await this.recordProgress(call.function.arguments);
      }
      const isReport = call.function.name === "report_progress";
      const answer = isReport ? "progress recorded" : "not run — this turn was a progress request";
      this.messages.push({ role: "tool", tool_call_id: call.id, content: answer });
      await this.log.append("tool_call", this.currentSession, this.currentBranch, {
        callId: call.id,
        name: call.function.name,
        args: safeParse(call.function.arguments),
        argsRaw: call.function.arguments,
      });
      await this.log.append("tool_result", this.currentSession, this.currentBranch, {
        callId: call.id,
        name: call.function.name,
        ok: true,
        durationMs: 0,
        result: answer,
      });
     }
    if (!reported && !(res.message.content ?? "").trim()) {
      await this.recordProgress(JSON.stringify({ freeform: "(no report produced)" }));
    }
  }

  private estimateTokens(msgs: ChatMessage[] = this.messages): number {
    let ascii = 0;
    let wide = 0;
    const count = (s: string) => {
      for (let i = 0; i < s.length; i++) {
        if (s.charCodeAt(i) > 0x2e7f) wide++;
        else ascii++;
      }
    };
    for (const m of msgs) {
      count(m.content ?? "");
      for (const t of m.tool_calls ?? []) {
        count(t.function.name);
        count(t.function.arguments);
      }
    }
    return Math.ceil(ascii / 4 + wide * 1.2 + msgs.length * 8);
  }

  /**
   * Never cut a call away from its result.
   *
   * A compaction keeps `messages[cut..]`, so a call whose RESULT has not arrived yet must not be summarised away: the tool
   * result is appended afterwards by the running loop, and an orphan `role:"tool"` message makes the next request invalid
   * ("tool message not directly after its assistant turn"). That used to be impossible — a compaction only ran at a turn
   * boundary — but `/compact` now runs WHILE the agent is parked on a tool (`wait_children`), so the pending call is exactly
   * the last assistant message at that moment.
   */
  private safeCut(maxCut: number): number {
    const answered = new Set<string>();
    for (const m of this.messages) if (m.role === "tool" && m.tool_call_id) answered.add(m.tool_call_id);
    let pendingAt = Number.POSITIVE_INFINITY;
    for (let i = 0; i < this.messages.length; i++) {
      const calls = (this.messages[i] as { tool_calls?: { id?: string }[] }).tool_calls;
      if (!calls?.length) continue;
      if (calls.some((c) => c.id && !answered.has(c.id))) {
        pendingAt = i;
        break;
      }
    }
    const limit = Math.min(maxCut, this.messages.length - 1, pendingAt);
    for (let i = limit; i >= 1; i--) {
      if (this.messages[i]!.role !== "tool") return i;
    }
    return -1;
  }

  private async answerMeta(
    call: { id: string; function: { name: string; arguments?: string } },
    content: string,
  ): Promise<void> {
    if (this.messages.some((m) => m.role === "tool" && m.tool_call_id === call.id)) return;
    const raw = call.function.arguments ?? "{}";
    this.messages.push({ role: "tool", tool_call_id: call.id, content });
    await this.log.append("tool_call", this.currentSession, this.currentBranch, {
      callId: call.id,
      name: call.function.name,
      args: safeParse(raw),
      argsRaw: raw,
    });
    await this.log.append("tool_result", this.currentSession, this.currentBranch, {
      callId: call.id,
      name: call.function.name,
      ok: true,
      durationMs: 0,
      result: content,
    });
  }

  private async maybePrune(force = false): Promise<number> {
    const est = this.contextSizeForBudgeting();
    const budget = this.opts.contextTokenBudget;
    if (!budget) return 0;
    const pruneShare = this.opts.shortContext ? SHORT_PRUNE_AT_SHARE : PRUNE_AT_SHARE;
    if (!force && est < budget * pruneShare) return 0;
    const protectChars = this.opts.shortContext ? Math.floor(budget * 1.2) : budget * 2;
    let seen = 0;
    let boundary = this.messages.length;
    for (let i = this.messages.length - 1; i >= 0; i--) {
      seen += this.messages[i]!.content?.length ?? 0;
      boundary = i;
      if (seen >= protectChars) break;
    }
    const PRUNE_MIN = 3_000;
    const PRUNABLE_TOOLS = new Set([
      "bash", "read_file", "list_dir", "grep", "glob", "write_file", "edit_file", "apply_patch",
      "bash_output",
    ]);
    let saved = 0;
    let count = 0;
    const callerTool = new Map<string, string>();
    for (const m of this.messages) {
      for (const t of m.tool_calls ?? []) callerTool.set(t.id, t.function.name);
    }
    for (let i = 0; i < boundary; i++) {
      const m = this.messages[i]!;
      const toolName = m.tool_call_id ? callerTool.get(m.tool_call_id) ?? "" : "";
      if (
        m.role === "tool" &&
        PRUNABLE_TOOLS.has(toolName) &&
        (m.content?.length ?? 0) > PRUNE_MIN
      ) {
        const len = m.content!.length;
        const keep = this.opts.shortContext ? SHORT_PRUNE_KEEP_CHARS : 400;
        saved += len - keep;
        m.content =
          m.content!.slice(0, keep) + `\n…[pruned ${len} bytes of ${toolName || "tool"} output]`;
        count++;
      }
    }
    if (count > 0)
      await this.log.append("system_note", this.currentSession, this.currentBranch, {
        event: "context-pruned",
        outputs: count,
        savedBytes: saved,
      });
    return count;
  }

  private async maybeCompact(force = false, keepFraction?: number): Promise<void> {
    const before = this.contextSizeForBudgeting();
    if (this.opts.shortContext) await this.maybePrune();
    if (!force && before < (this.opts.contextTokenBudget ?? 0)) return;
    if (!force && this.opts.autoCompact === false) return;
    const pruned = await this.maybePrune(true);
    if (pruned > 0 && !force && this.contextSizeForBudgeting() < (this.opts.contextTokenBudget ?? 0)) {
      await this.log.append("system_note", this.currentSession, this.currentBranch, {
        event: "context-pruned-enough",
        outputs: pruned,
        tokensAfter: this.contextSizeForBudgeting(),
        budget: this.opts.contextTokenBudget,
      });
      this.compactedAtLen = this.messages.length;
      return;
    }
    if (!force && this.consecutiveCompactFailures >= MAX_AUTO_COMPACT_FAILURES) return;
    /**
     * A compaction needs a couple of turns of new material before it can be worth running again.
     *
     * The token estimate is rebuilt from the log right after a compaction (`lastUsage` is dropped), and re-estimating a
     * freshly-compacted history can still land over the budget — so the next two turns each compacted again, reported as
     * "その数ターン後にcompactされて、更にその数ターン後にまたcompactされた". Growth, not the clock, is the gate.
     */
    if (!force && this.messages.length <= this.compactedAtLen + 2) return;
    if (force && this.messages.length <= this.compactedAtLen) {
      /**
       * A requested compaction with nothing new to compact says so.
       *
       * Silently returning is what made `/compact` look broken ("`/compact` して、何も変化がなくて"): the request WAS honoured,
       * the history was already compacted at this size.
       */
      await this.log.append("system_note", this.currentSession, this.currentBranch, {
        event: "compact-nothing-new",
        detail: "the history has not grown since the last compaction, so there is nothing to compact",
      });
      return;
    }
    delete this.lastUsage;

    const keepTokens = keepFraction !== undefined
      ? Math.max(1, Math.floor((this.opts.contextTokenBudget ?? 0) * keepFraction))
      : Math.min(KEEP_RECENT_TOKENS, Math.max(1, Math.floor((this.opts.contextTokenBudget ?? 0) / 4)));
    let cut = -1;
    for (let i = this.messages.length - 1; i >= 1; i--) {
      if (this.estimateTokens(this.messages.slice(i)) > keepTokens) break;
      cut = i;
    }
    /**
     * A TAIL BIGGER THAN THE KEEP WINDOW still has a past worth compacting.
     *
     * The walk above keeps the newest messages that fit in `keepTokens` and cuts before them — but one message larger than that
     * window ends the walk on its first step, leaving `cut` at -1. MEASURED with a 120KB message at the tail: `maybeCompact(force)`
     * returned without doing anything, so `/compact` answered "nothing to compact yet" about a history of hundreds of thousands of
     * tokens, and the AUTOMATIC path never fired either — a single big tool result (60KB, the `maxOutputBytes` cap) would block
     * compaction for the rest of the session.
     *
     * Keeping that message and compacting everything before it is the answer: the summary is what shrinks, not the tail the model
     * is currently working from. `safeCut` still refuses to cut through a tool call/result pair.
     */
    /**
     * …and it is a FALLBACK, not a this-many-messages rule: it applies when the walk found nothing at all (`cut < 0`), which is the
     * "the tail alone overflows the keep window" case. `cut === 0` means the whole history fits the window and there is genuinely
     * nothing to do — inventing a cut there would rewrite a fresh conversation, and it also left the pass too shallow to be worth
     * summarizing (MEASURED: every pass then took the truncate route).
     */
    if (cut < 0 && this.messages.length > 2) cut = this.messages.length - 1;
    cut = this.safeCut(cut);
    if (cut <= 0) return;

    let old = this.messages.slice(0, cut);
    const oldCount = old.length;
    const totalChars = this.messages.reduce((n, m) => n + (m.content?.length ?? 0), 0);
    const oldChars = old.reduce((n, m) => n + (m.content?.length ?? 0), 0);
    const oldShareOfBefore = totalChars > 0 ? Math.round((before * oldChars) / totalChars) : 0;
    let summary = "";
    /** the usage line the notice carries, recorded with the compaction so a restore reproduces the same bytes */
    let noticeLine = "";
    let mode: "summarize" | "truncate" = "summarize";
    let summarizedCount = oldCount;
    let droppedCount = 0;
    const oldTokens = Math.max(this.estimateTokens(old), oldShareOfBefore);
    const summarizeBar = Math.max(SUMMARIZE_MIN_TOKENS, (this.opts.contextTokenBudget ?? 0) * SUMMARIZE_MIN_SHARE);
    const worthSummarizing = force || oldTokens >= summarizeBar;
    const previousSummary = this.lastCompactSummary;
    /**
     * A compaction is WORK, so the agent is not idle while it runs.
     *
     * Reported: "compact開始時にステータスがidleのままでwaitingになってなさそう / よくわかんないけど何らかのトリガー
     * によってwaitingになる". Exactly right, and the trigger was a snapshot emit: `emitSnapshotUpdate` maps a live
     * `idle` agent to `waiting` for the DISPLAY (line ~1359), so the label flipped to "waiting" the first time
     * anything else emitted — while `this.status` was still `idle` and the persisted state events said `idle`.
     *
     * A manual compaction made it worst: it can run for minutes on an idle agent, and the whole time the operator saw
     * "idle". The status is now set where the work starts and restored where it ends, so both paths agree.
     */
    const resumeStatus = this.status === "idle";
    if (resumeStatus) this.setStatus("waiting", "compacting the context — resumes by itself");
    this.compactPhase = "summarizing";
    bus.emit("update", {
      kind: "compaction-progress",
      agentId: this.opts.id,
      phase: "summarizing",
      summarized: oldCount,
    } satisfies BusEvent);
    let compactAbort: AbortController | undefined;
    try {
      await this.log.append("system_note", this.currentSession, this.currentBranch, {
        event: "context-compaction-started",
        tokensBefore: before,
        messages: oldCount,
        reason: force ? "manual" : "auto",
        worthSummarizing,
        updating: Boolean(previousSummary),
      });
      try {
        if (worthSummarizing) {
          compactAbort = new AbortController();
          this.abort = compactAbort;
          const interrupt = new Promise<never>((_, reject) => {
            const failInterrupt = () =>
              reject(Object.assign(new Error("compaction interrupted"), { name: "CompactionInterrupted" }));
            if (compactAbort!.signal.aborted) failInterrupt();
            else compactAbort!.signal.addEventListener("abort", failInterrupt, { once: true });
          });
          try {
            for (let attempt = 0; attempt <= SUMMARIZE_OVERFLOW_RETRIES; attempt++) {
              try {
                summary = await Promise.race([
                  this.summarize(
                    old,
                    (text) => {
                      bus.emit("update", {
                        kind: "llm-delta",
                        agentId: this.opts.id,
                        sessionId: this.currentSession,
                        text: `[compact] ${text}`,
                        reasoning: "",
                      } satisfies BusEvent);
                    },
                    previousSummary,
                    compactAbort.signal,
                  ),
                  interrupt,
                ]);
                if (compactAbort.signal.aborted)
                  throw Object.assign(new Error("compaction interrupted"), { name: "CompactionInterrupted" });
                {
                if (!this.compactRules.length && previousSummary) {
                  this.compactRules = extractRules(previousSummary);
                }
                const enforced = enforceRules(summary, this.compactRules);
                summary = enforced.summary;
                this.compactRules = extractRules(summary);
                if (enforced.restored.length) {
                  await this.log.append("system_note", this.currentSession, this.currentBranch, {
                    event: "compaction-rules-restored",
                    count: enforced.restored.length,
                    rules: enforced.restored.map((r) => `${r.level} ${r.text}`),
                  });
                }
                await this.log.append("system_note", this.currentSession, this.currentBranch, {
                  event: "compaction-rules",
                  count: this.compactRules.length,
                  rules: this.compactRules.map((r) => `${r.level} ${r.text}`),
                });
              }
                break;
              } catch (e) {
                if (compactAbort.signal.aborted || (e as Error).name === "CompactionInterrupted") throw e;
                const shrinkable = isContextOverflow(e) && attempt < SUMMARIZE_OVERFLOW_RETRIES;
                if (!shrinkable) throw e;
                const smaller = this.safeCut(Math.max(1, Math.floor(old.length * SUMMARIZE_SHRINK)));
                if (smaller <= 0 || smaller >= old.length) throw e;
                await this.log.append("system_note", this.currentSession, this.currentBranch, {
                  event: "compaction-summarize-overflow",
                  attempt: attempt + 1,
                  from: old.length,
                  to: smaller,
                });
                old = this.messages.slice(0, smaller);
                cut = smaller;
              }
            }
          } finally {
            if (this.abort === compactAbort) this.abort = null;
          }
        } else {
          await this.log.append("system_note", this.currentSession, this.currentBranch, {
            event: "context-compaction-skipped-summarize",
            reason: "shallow: truncation reclaims the budget without a full-history LLM call",
            tokensBefore: before,
            budget: this.opts.contextTokenBudget,
          });
        }
        this.compactPhase = "harvesting";
        bus.emit("update", { kind: "compaction-progress", agentId: this.opts.id, phase: "harvesting" } satisfies BusEvent);
        if (summary && !compactAbort?.signal.aborted) await this.harvestLessons(summary);
        if (compactAbort?.signal.aborted)
          throw Object.assign(new Error("compaction interrupted"), { name: "CompactionInterrupted" });
      } catch (err) {
        const interrupted =
          compactAbort?.signal.aborted === true ||
          (err as Error).name === "CompactionInterrupted" ||
          (err as Error).name === "AbortError";
        if (interrupted) {
          summary = "";
          await this.log.append("system_note", this.currentSession, this.currentBranch, {
            event: "context-compaction-interrupted",
            detail: "the compaction was interrupted — settling by dropping the old prefix instead of waiting for a summary",
          });
        } else {
          await this.log.append("error", this.currentSession, this.currentBranch, {
            message: `compaction summarize failed, falling back to truncation: ${(err as Error).message}`,
          });
          this.consecutiveCompactFailures += 1;
        }
      }
      if (!summary) {
        mode = "truncate";
        summarizedCount = 0;
        const halfCut = this.safeCut(Math.max(1, Math.floor(oldCount / 2)));
        if (halfCut <= 0) {
          await this.log.append("system_note", this.currentSession, this.currentBranch, {
            event: "context-compaction-skipped",
            reason: "summarize failed and no safe prefix to truncate",
          });
          return;
        }
        droppedCount = halfCut;
        this.messages = [
          {
            role: "user",
            content:
              `[harness] ${droppedCount} earlier messages were DROPPED, not summarized (no room to ` +
              "summarize, or the saving would not have justified the call). Your earlier work is " +
              "in the session log but is NOT in your context any more: re-read files or the goal " +
              "before assuming what happened, and do not rely on memory of the dropped part.",
          },
          ...this.messages.slice(halfCut),
        ];
      } else {
        summary = clipCompactionSummary(summary.trim());
        noticeLine = usageLine(this.estimateTokens(this.messages.slice(cut)), this.opts.contextTokenBudget, this.opts.contextWindowTokens);
        /**
         * The usage line is computed ONCE, from the kept tail, and then WRITTEN INTO the compaction event.
         *
         * It cannot be recomputed at restore time: the restored notice must be byte-identical to the one the model saw,
         * or the front of every request changes after a restart and the provider's prefix cache misses for the whole
         * session. The line is therefore a recorded fact, and `compactionNotice()` is the single builder both paths use.
         */
        /**
         * A usage line that survives INTO the compacted context is a stale fact, so it is rewritten.
         *
         * MEASURED in prismrv-2-9bb8660a: a harness progress request logged at 09:37:19 read "context 75% used
         * (787k/1049k tokens) · auto-compacts at 786k · 0 until auto-compaction" — true at that moment — and the compaction
         * ran 40s later. The kept TAIL still held that message, so the model's next reasoning said "The context is at 75%,
         * near auto-compaction" while the notice at the front of the same conversation said 1%. The model read the number
         * nearest the end of its history, which was the one from before the pass.
         *
         * The notice is the single owner of "how much is used NOW", so every usage line in the retained messages is replaced
         * with a pointer to it rather than left to contradict it.
         */
        const kept = this.messages.slice(cut).map((m) =>
          typeof m.content === "string" && m.content.includes("until auto-compaction")
            ? { ...m, content: m.content.replace(STALE_USAGE_LINE, "(context usage: see the compaction notice at the top)") }
            : m,
        );
        this.messages = [
          {
            role: "user",
            content: compactionNotice({ summarized: oldCount, summary, contextLine: noticeLine }),
          },
          ...kept,
        ];
      }
      const after = this.estimateTokens();
      /**
       * The remaining room goes on the compaction notice, where the model will actually read it.
       *
       * "compact後にサボりがちなので、compactの末尾にauto-continueとかと同じようにコンテキストの残量くっつけたほうがよさそう".
       * Right: a model that has just watched its history be summarized tends to read that as "we are nearly out" and
       * starts winding down, when the truth is the opposite — the window was just made roomy again. The number is
       * computed from the messages as they are NOW (`after`), which is the only value that answers "how much do I
       * still have?", and it is appended rather than prepended so the checkpoint text stays first.
       */
      this.stats.compactions++;
      if (mode === "summarize") this.consecutiveCompactFailures = 0;
      this.compactedAtLen = this.messages.length;
      /**
       * memory.md is NOT re-attached here.
       *
       * It used to be pasted in almost whole (up to 8,000 characters) after every compaction, which the operator caught:
       * "なんでmemoryをほぼ全注入してるの?" — and in one session what got pasted was a single HTML comment
       * (`<!-- migrated from session solidocs-9d8ebb6e -->`), i.e. pure noise in the transcript. The system prompt already
       * carries a DIGEST of memory.md (headings plus one line each, with "call read_memory(query) to search the rest"),
       * and that digest survives a compaction because the system prompt is rebuilt on every call. Pasting the file again
       * added nothing the model could not already see or fetch, and it made the post-compaction prompt differ from run to
       * run — the prefix cache paid for it.
       */
      const refreshed = this.reloadAgentsMd();
      if (refreshed) {
        await this.log.append("system_note", this.currentSession, this.currentBranch, {
          event: "agents-md-reloaded",
          bytes: refreshed.length,
        });
      }

      await this.log.append("compaction", this.currentSession, this.currentBranch, {
        // which asked for it — the log could not tell a manual compaction from an automatic one
        trigger: force ? "forced" : "auto",
        tokensBefore: before,
        tokensAfter: after,
        summarized: summarizedCount,
        dropped: droppedCount,
        mode,
        ...(summary ? { summary } : {}),
        /**
         * The usage line the notice carries, recorded HERE because this is the event `restoreFromLog` replays.
         *
         * The notice sits at the front of every request, so the restored text must be byte-identical to the live one or
         * the prefix cache misses for the whole session. Recomputing the line at restore would be a second owner of a
         * fact about a moment in time; recording it here makes the notice reproducible, and an older log without it gets
         * exactly the notice it always had.
         */
        contextLine: noticeLine,
      });

      /**
       * The re-context notes are logged AFTER the compaction event, so the timeline reads in the order the conversation
       * actually has: checkpoint, then the notes. They used to be appended first, which put them ABOVE the "context
       * compacted" row in the feed — reported as "これ何故かタイムライン的にはcompactより前に表示されてるよ".
       */
      /**
       * The GOAL and the open TODO list, re-attached as facts — not left to the summary.
       *
       * memory/files/AGENTS.md were re-attached, but the two things that actually drive the work were only implied
       * by the checkpoint the summarizer wrote. If that summary omits or paraphrases the goal, the agent drifts; and
       * the TODO list is the only copy of what is left. Reported as "compact後にアクティブなgoalとかTODOリストを再入
       * とかしてる? それしないと見失いそうだけど (TODOは更新せずに作業終わることがあるからなんとも言えないけど)".
       *
       * Only what's open is shown: a done item is noise after a compaction.
       */
      {
        /**
         * The WHOLE list, not just the unchecked lines.
         *
         * todo.md is free-form input — the operator writes paragraphs into it, and the checklist is the part of it
         * that survives a round trip, not the whole of it. Filtering to bullets would silently drop the context
         * around them. The only case worth omitting is when every item is already done: then the list says nothing
         * actionable, and its past is in the log.
         */
        const lines = this.todo.split("\n");
        const items = lines.filter((l) => /^\s*-/.test(l));
        const allDone = items.length > 0 && items.every((l) => /^\s*-\s*\[x\]/i.test(l));
        const todoText = allDone ? "" : this.todo.trim();
        /**
         * A `done` goal is not re-attached: there is nothing to work on, and restating it invites the agent to redo it. A
         * `paused` one IS re-attached but says who owns it — the operator took it off the agent's hands, so "continue" would be
         * the wrong instruction (#263).
         */
        const status = this.goal.status;
        const goalText = status === "done" ? "" : this.goal.text.trim();
        const goalLine =
          status === "paused"
            ? `goal (PAUSED — the operator owns this goal; do not work on it unless they ask): ${goalText.slice(0, 2_000)}\n`
            : `goal (${status}): ${goalText ? goalText.slice(0, 2_000) : "(none set)"}\n`;
        if (goalText || todoText) {
          await this.attachContextNote(
            `[harness] Your goal and TODO list, re-attached after compaction:\n` +
              goalLine +
              (todoText
                ? `todo.md (verbatim):\n${todoText.slice(0, 8_000)}\n` +
                  `Update the list as you finish work (set_todo), so this list and reality cannot drift.`
                : `no task is open in todo.md right now — if work remains, write it there`),
          );
        }
      }
      if (this.recentReads.length && mode === "summarize") {
        const restored: string[] = [];
        const restoredPaths = new Set<string>();
        for (const rel of this.recentReads.slice(0, 3)) {
          try {
            const abs = safeJoin(this.opts.workspace, rel);
            const text = await fs.readFile(abs, "utf8");
            const head = text.split("\n").slice(0, 400).join("\n");
            restored.push(`--- ${rel}${text.length > head.length ? " (first 400 lines)" : ""} ---\n${head}`);
            restoredPaths.add(rel);
          } catch {
          }
        }
        if (restored.length) {
          await this.attachContextNote(
            `[harness] These files were recently read and are re-attached for continuity ` +
              `(they may have changed — re-read if precision matters):\n\n${restored.join("\n\n")}`,
          );
          this.recentReads = this.recentReads.filter((rel) => restoredPaths.has(rel));
        }
      }
      if (summary) this.lastCompactSummary = summary;
      await this.log.append("system_note", this.currentSession, this.currentBranch, {
        event: "context-compacted",
        tokensBefore: before,
        tokensAfter: after,
        summarized: summarizedCount,
        dropped: droppedCount,
        mode,
      });
      // Compaction deletes lastUsage and the summarize call neither repopulates it nor emits, so
      // the per-response meter push (#213) never fires on this path. Push the compacted estimate —
      // with lastUsage null the snapshot falls back to estimateTokens(), the post-compact size —
      // so the runtime panel moves when the 🗜 row lands instead of waiting for the next LLM call.
      this.emitSnapshotUpdate();
    } finally {
      this.compactPhase = "";
      // only undo OUR status: a round that started meanwhile owns it now; a stop is settled by stop()
      if (resumeStatus && this.status === "waiting" && !this.stopRequested) this.setStatus("idle", "compaction finished");
      bus.emit("update", { kind: "compaction-progress", agentId: this.opts.id, phase: "done" } satisfies BusEvent);
    }
  }

  private async summarize(
    old: ChatMessage[],
    onDelta?: (text: string) => void,
    previousSummary?: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const fn = this.opts.chatFn ?? chat;
    const prefix = this.buildMessages().slice(0, 1 + old.length);
    const instruction = COMPACT_INSTRUCTION + (previousSummary ? UPDATE_INSTRUCTION : "");
    const maxAttempts = 3;
    const waits = this.opts.llmRetryWaitsMs ?? [5_000, 15_000, 30_000];
    // #324: summarize bypasses llmCall's retry loop, so retry transient empty/timeout here. Keep
    // the conversation's tools (prefix-cache parity, #150); a reply with tool_calls but no text is
    // an empty completion and is retried rather than accepted as an empty summary.
    const res = await (async () => {
      for (let attempt = 1; ; attempt++) {
        if (signal?.aborted) throw Object.assign(new Error("compaction interrupted"), { name: "CompactionInterrupted" });
        try {
          const r = await fn(
            this.requestConfig({ oneOff: true }),
            [
              ...prefix,
              {
                role: "user" as const,
                content: (previousSummary ? `${SUMMARY_OPEN}${previousSummary}${SUMMARY_CLOSE}\n\n` : "") + instruction,
              },
            ],
            allToolSpecs(),
            signal,
            onDelta ? (s: { text: string; reasoning: string }) => onDelta(s.text) : undefined,
          );
          if (!String(r.message.content ?? "").trim()) throw new Error("LLM API error: empty completion");
          return r;
        } catch (err) {
          const name = (err as Error).name;
          if (
            signal?.aborted ||
            name === "CompactionInterrupted" ||
            name === "AbortError" ||
            this.stopRequested ||
            name === "StopRequested" ||
            isContextOverflow(err)
          )
            throw err;
          // Retry only clearly transient failures (#324: empty completion / timeout / 429 / 5xx /
          // reset). A persistent error must trip the auto-compaction circuit breaker (#150)
          // rather than multiply attempts inside every pass.
          const msg = String((err as Error).message ?? "");
          const transient =
            /empty completion/i.test(msg) ||
            /tim(?:ed? ?out|eout)/i.test(msg) ||
            /timeout/i.test(name) ||
            /\b(?:429|500|502|503|504)\b/.test(msg) ||
            /ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|fetch failed|socket hang up/i.test(msg);
          if (!transient) throw err;
          if (attempt >= maxAttempts) throw err;
          const waitMs = waits[Math.min(attempt - 1, waits.length - 1)]!;
          await this.log.append("system_note", this.currentSession, this.currentBranch, {
            event: "llm-retry", attempt, waitMs, where: "summarize", error: String((err as Error).message).slice(0, 300),
          });
          await this.sleepInterruptible(waitMs);
          if (signal?.aborted)
            throw Object.assign(new Error("compaction interrupted"), { name: "CompactionInterrupted" });
        }
      }
    })();
    if (res.usage) {
      const u = res.usage;
      this.stats.inputTokens += u.inputTokens ?? 0;
      this.stats.outputTokens += u.outputTokens ?? 0;
      this.stats.cachedInputTokens += u.cachedInputTokens ?? 0;
      await this.log.append("usage", this.currentSession, this.currentBranch, {
        ...u,
        kind: "summarize",
      });
    }
    return this.formatCompactSummary(res.message.content ?? "");
  }

  private formatCompactSummary(raw: string): string {
    const m = raw.match(/<analysis>[\s\S]*?<\/analysis>\s*/);
    return m ? raw.slice(m[0].length).trim() : raw.trim();
  }

  private async harvestLessons(summary: string): Promise<void> {
    const m = summary.match(/##\s*Durable lessons?\s*\n([\s\S]*?)(?=\n##\s|$)/i);
    const lessons = m?.[1]?.trim();
    if (!lessons) return;
    const session = path.basename(this.opts.sessionDir);
    const stamped =
      `\n## lessons from compaction ${new Date().toISOString().slice(0, 16).replace("T", " ")}\n` +
      `_from: session ${session}, branch ${this.currentBranch}_\n${lessons}\n`;
    await fs.appendFile(this.memoryFile, stamped, "utf8").catch(() => {});
  }

  private async recordProgress(argsJson: string): Promise<void> {
    const a = safeParse(argsJson);
    this.latestProgress = {
      doing: str(a.doing) || str(a.freeform),
      goalStatus: str(a.goalStatus),
      recent: str(a.recent),
      problems: str(a.problems) || undefined,
      next: str(a.next) || undefined,
      ts: new Date().toISOString(),
    };
    this.lastProgressAt = Date.now();
    this.activityChars = 0;
    this.turnsSinceProgress = 0;
    await this.log.append("progress", this.currentSession, this.currentBranch, this.latestProgress);
    bus.emit("update", { kind: "agent-update", agentId: this.opts.id } satisfies BusEvent);
  }

  private sleepInterruptible(ms: number | undefined): Promise<void> {
    return new Promise((resolve) => {
      if (this.stopRequested) return resolve();
      const timer = setTimeout(() => {
        this.wake = null;
        resolve();
      }, ms ?? 0);
      this.wake = () => {
        clearTimeout(timer);
        this.wake = null;
        resolve();
      };
    });
  }

  async dispose(): Promise<void> {
    this.stop("disposed");
    this.toolAbort.abort();
    await this.runChain.catch(() => {});
    await this.log.close();
  }

  async windDownForUpdate(timeoutMs: number): Promise<void> {
    this.windDownRequested = true;
    this.wake?.();
    if (this.status === "idle") {
      this.status = "idle";
      this.statusReason = "paused for a live update";
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = async () => {
      await this.settled();
      while (hasRunningBgShellsFor(this.toolCtx.cwd, this.opts.id)) {
        if (this.stopRequested) break;
        await this.sleepInterruptible(500);
      }
    };
    try {
      await Promise.race([
        done(),
        new Promise<void>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`did not reach a turn boundary within ${timeoutMs}ms`)),
            timeoutMs,
          );
        }),
      ]);
      this.status = "idle";
      this.statusReason = "paused for a live update";
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  get windingDownForUpdate(): boolean {
    return this.windDownRequested;
  }

  async fork(fromEventId?: string | null): Promise<{ session: string; branch: string }> {
    const newBranch = `br${this.branchCount()}${Date.now().toString(36).slice(-4)}`;
    const parentBranch = this.currentBranch;
    const fromEvent = fromEventId ?? this.log.lastEventId(parentBranch);
    await this.log.append("fork", this.currentSession, parentBranch, {
      fromSession: this.currentSession,
      fromBranch: parentBranch,
      fromEvent,
      newBranch,
    });
    this.log.seedBranch(newBranch, fromEvent);
    this.currentBranch = newBranch;
    this.messages = [...this.messages];
    return { session: this.currentSession, branch: newBranch };
  }

  private branchCount(): number {
    return this.branchCountCache++;
  }
  private branchCountCache = 0;

  switchTo(branch: string): void {
    this.currentBranch = branch;
  }
}

/**
 * Every tool for one request — and never more than the provider accepts.
 *
 * A provider rejects a request with more than 128 tools: MEASURED, `mizuki-rakutenai-3` failed with
 * `Invalid value for 'tools': maximum number of items is 128` three times and then stopped, because the
 * operator's MCP catalog is Notion 65 + Ghidra 208 + Canva 48 = 321 tools. Sending them all was never
 * going to work.
 *
 * Above the threshold the MCP catalog collapses into `search_tools` / `run_tool`, so the model still
 * reaches every tool — just one lookup away instead of all at once.
 */
function allToolSpecs(): ReturnType<typeof toolSpecs> {
  const builtIn = [...toolSpecs(), ...metaToolSpecs()];
  const catalog = currentCatalog(builtIn.length);
  if (catalog.deferred) {
    return [
      ...builtIn,
      ...catalog.tools.map((t) => ({
        type: "function" as const,
        function: { name: t.name, description: t.description, parameters: t.parameters },
      })),
    ];
  }
  return [...builtIn, ...mcpSpecs()];
}

/**
 * Decide whether the MCP catalog fits in one request, for THIS request.
 *
 * Only the DECISION is made here (it needs the built-in count); the searchable catalog itself lives in
 * `tools.ts`, next to the two meta-tools that use it, so there is exactly one index. Building a second
 * one here is how `search_tools` would return tools the request never advertised.
 */
function currentCatalog(builtInCount: number): ReturnType<typeof createCatalog> {
  const servers = mcp.states().map((st) => ({
    id: st.config.name,
    name: st.config.name,
    description: st.config.description,
    enabled: st.status !== "disabled",
    status: st.status,
    tools: st.tools ?? [],
  }));
  return createCatalog(servers, { builtInCount, namespaces: BUILTIN_NAMESPACES });
}

function mcpSpecs(): ReturnType<typeof toolSpecs> {
  return mcp.allTools().map((t) => ({
    type: "function" as const,
    function: {
      name: flattenToolName(t.server, t.name),
      description: `[MCP: ${t.server}] ${t.description || `${t.name} (no description provided)`}`,
      parameters: t.inputSchema,
    },
  }));
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}
function safeParse(json: string): Record<string, unknown> {
  try {
    return JSON.parse(json) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/**
 * The conversation entry for a reply, with its thinking attached.
 *
 * THREE places used to build this by hand — the main loop, the AUDITOR's loop, and the interrupted-partial
 * path — and each independently forgot `reasoning`, which is what `reasoning_content` is derived from
 * (#187). MEASURED consequences: every audit attempt on `mizuki-rakutenai-3-205c7912` died with
 * `messages[1].reasoning_content` (index 1 IS the auditor's synthetic assistant turn) and the run ended
 * at `audit-unavailable-cap`, while the main loop had already been fixed.
 *
 * One builder means a fourth caller cannot be forgotten.
 */
function assistantTurn(m: ChatMessage, reasoning?: string): ChatMessage {
  const out: ChatMessage = { ...m };
  if (reasoning && !out.reasoning) out.reasoning = reasoning;
  return out;
}

function lineageOf(events: TeapotEvent[]): TeapotEvent[] {
  if (events.length === 0) return [];
  const byId = new Map(events.map((e) => [e.id, e]));
  const last = events[events.length - 1]!;
  const lineage: TeapotEvent[] = [];
  const seen = new Set<string>();
  for (let cur: typeof last | undefined = last; cur; cur = cur.parent ? byId.get(cur.parent) : undefined) {
    if (seen.has(cur.id)) break;
    seen.add(cur.id);
    lineage.push(cur);
  }
  lineage.reverse();
  while (lineage.length && lineage[0]!.type === "fork") lineage.shift();
  return lineage;
}

async function rebuildMessagesFrom(list: TeapotEvent[], imagesDir: string): Promise<ChatMessage[]> {
  const msgs: ChatMessage[] = [];
  const META_TOOLS = new Set([
    "finish", "report_progress", "set_goal", "get_goal",
    "read_memory", "set_memory", "add_memory", "forget_memory", "list_skills", "get_todo", "set_todo",
    "get_feedback", "add_feedback", "record_decision", "get_decisions",
  ]);
  const openCalls = new Map<string, string>();
  const assistantCalls = new Map<string, { function: { name: string; arguments: string } }>();
  const rememberAssistantCalls = (m: ChatMessage) => {
    if (Array.isArray(m.tool_calls))
      for (const t of m.tool_calls) assistantCalls.set(t.id, t as never);
  };
  const loggedResults = new Set(
    list.filter((e) => e.type === "tool_result").map((e) => String((e.data as Record<string, unknown>).callId ?? "")),
  );
  const bufferedUsers: string[] = [];
  const bufferedParts: { url: string }[][] = [];
  const flushUsers = () => {
    if (openCalls.size === 0) {
      const texts = bufferedUsers.splice(0);
      const parts = bufferedParts.splice(0);
      texts.forEach((text, i) => {
        const imgs = parts[i] ?? [];
        msgs.push(
          imgs.length
            ? {
                role: "user",
                content: text,
                content_parts: [
                  { type: "text", text },
                  ...imgs.map((im) => ({ type: "image_url" as const, image_url: { url: im.url } })),
                ],
              }
            : { role: "user", content: text },
        );
      });
    }
  };
  for (const e of list) {
    const d = e.data as Record<string, unknown>;
    if (e.type === "prompt" && typeof d.text === "string") {
      const text: string = d.text;
      const imgsRaw = Array.isArray(d.images) ? (d.images as { url: string }[]) : [];
      const imgs = imgsRaw.length
        ? (await resolveImages(imagesDir, imgsRaw.map((i) => i.url))).map((url) => ({ url }))
        : [];
      const mk = (): ChatMessage =>
        imgs.length
          ? {
              role: "user",
              content: text,
              content_parts: [
                { type: "text", text },
                ...imgs.map((i) => ({ type: "image_url" as const, image_url: { url: i.url } })),
              ],
            }
          : { role: "user", content: text };
      if (openCalls.size > 0) {
        bufferedUsers.push(text);
        bufferedParts.push(imgs);
      } else msgs.push(mk());
    } else if (e.type === "message") {
      if (d.final === true || d.operatorFacing === true) continue;
      const role = d.role === "assistant" ? "assistant" : "user";
      const content = typeof d.content === "string" ? d.content : "";
      const hasCalls = Array.isArray(d.toolCalls) && d.toolCalls.length > 0;
      if (role === "assistant" && !content && !hasCalls) continue;
      const m: ChatMessage = {
        role,
        content,
        ...(role === "assistant" && typeof d.reasoning === "string" && d.reasoning
          ? { reasoning: d.reasoning }
          : {}),
      };
      if (hasCalls) {
        m.tool_calls = (d.toolCalls as { id: string; name: string }[]).map((c) => ({
          id: c.id,
          type: "function" as const,
          function: { name: c.name, arguments: "{}" },
        }));
        for (const t of m.tool_calls)
          if (!META_TOOLS.has(t.function.name)) openCalls.set(t.id, t.function.name);
      }
      rememberAssistantCalls(m);
      msgs.push(m);
      } else if (e.type === "tool_call") {
        let tc = assistantCalls.get(String(d.callId ?? ""));
        if (!tc) {
          const prev = [...msgs].reverse().find((x) => x.role === "assistant" && x.tool_calls?.some((t) => t.id === d.callId));
          tc = prev?.tool_calls?.find((t) => t.id === d.callId);
        }
        if (tc) {
          if (typeof d.argsRaw === "string") tc.function.arguments = d.argsRaw;
          else if (d.args !== undefined) tc.function.arguments = JSON.stringify(d.args ?? {});
        }
      } else if (e.type === "tool_result") {
      {
        const text = `${d.ok === false ? "(failed) " : ""}${typeof d.result === "string" ? d.result : ""}`;
        const toolImgsRaw = Array.isArray(d.images) ? (d.images as { url: string }[]) : [];
        // `blobs/<hash>` → a data URL again, because only the wire needs the bytes inline
        const toolImgs = toolImgsRaw.length
          ? (await resolveImages(imagesDir, toolImgsRaw.map((i) => i.url))).map((url) => ({ url }))
          : [];
        /**
         * Rebuild the image part on restore, exactly as it was sent live.
         *
         * Without this a restored session silently degrades: the text still claims the image is
         * attached, so the model is not merely missing data, it is told something false about what it
         * can see.
         */
        msgs.push(
          toolImgs.length
            ? {
                role: "tool",
                tool_call_id: String(d.callId ?? ""),
                content: text,
                content_parts: [
                  { type: "text" as const, text },
                  ...toolImgs.map((i) => ({ type: "image_url" as const, image_url: { url: i.url } })),
                ],
              }
            : {
                role: "tool",
                tool_call_id: String(d.callId ?? ""),
                content: text,
              },
        );
      }
      openCalls.delete(String(d.callId ?? ""));
      flushUsers();
    } else if (e.type === "compaction") {
      if (d.mode === "truncate") {
        msgs.splice(0, Math.min(msgs.length, Number(d.dropped ?? 0)));
      } else {
        const sum = typeof d.summary === "string" ? d.summary.trim() : "";
        /**
         * The COUNT in the notice is the recorded one; only the SPLICE is clamped.
         *
         * It used to be `Math.min(msgs.length, recorded)`, which is right for the splice and wrong for the text: while
         * replaying, `msgs.length` is the number of messages restored SO FAR, so the rebuilt notice said "0 earlier
         * messages were summarized" where the model had been told 59. That is a different byte at the FRONT of every
         * request after a restart — the prefix-cache miss the operator warned about, and it was already there before the
         * usage line was added.
         */
        const recorded = Number(d.summarized ?? 0) || msgs.length;
        const summarized = Math.min(msgs.length, recorded);
        if (!sum) {
          console.warn(
            `[teapot] compaction at seq ${e.seq} has no summary text — keeping the full history rather than discarding it`,
          );
        } else {
          msgs.splice(0, summarized, {
            role: "user",
            // the SAME builder as the compaction itself, with the line as it was recorded then
            content: compactionNotice({
              summarized: recorded,
              summary: sum,
              contextLine: typeof d.contextLine === "string" ? d.contextLine : undefined,
            }),
          });
        }
      }
    } else if (e.type === "progress") {
      const lastAssistant = [...msgs].reverse().find((x) => x.role === "assistant" && x.tool_calls?.length);
      if (lastAssistant?.tool_calls?.some((t) => t.function.name === "report_progress")) {
        for (const t of lastAssistant.tool_calls!) {
          if (!loggedResults.has(t.id) && !msgs.some((x) => x.role === "tool" && x.tool_call_id === t.id)) {
            msgs.push({ role: "tool", tool_call_id: t.id, content: "progress recorded" });
          }
          openCalls.delete(t.id);
        }
        flushUsers();
      }
    }
  }

  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i]!;
    if (m.role === "assistant" && m.tool_calls?.length) {
      for (const t of m.tool_calls) {
        if (!msgs.slice(i + 1).some((x) => x.role === "tool" && x.tool_call_id === t.id)) {
          msgs.splice(i + 1, 0, {
            role: "tool",
            tool_call_id: t.id,
            content: t.function.name === "finish" ? `(round ended: ${m.content || "finished"})` : "(no result recorded)",
          });
          i++;
        }
      }
    }
  }
  {
    const texts = bufferedUsers.splice(0);
    const parts = bufferedParts.splice(0);
    texts.forEach((text, i) => {
      const imgs = parts[i] ?? [];
      msgs.push(
        imgs.length
          ? {
              role: "user",
              content: text,
              content_parts: [
                { type: "text", text },
                ...imgs.map((im) => ({ type: "image_url" as const, image_url: { url: im.url } })),
              ],
            }
          : { role: "user", content: text },
      );
    });
  }
  return msgs;
}
