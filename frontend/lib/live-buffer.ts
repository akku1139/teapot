export interface LiveBuf {
  text: string;
  reasoning: string;
  at: number;
}

export function applyDelta(
  prev: Map<string, LiveBuf>,
  agentId: string,
  patch: { text?: string; reasoning?: string },
  now = Date.now(),
): Map<string, LiveBuf> {
  const m = new Map(prev);
  m.set(agentId, {
    text: patch.text ?? "",
    reasoning: patch.reasoning ?? "",
    at: now,
  });
  return m;
}

export function clearLive(prev: Map<string, LiveBuf>, agentId: string): Map<string, LiveBuf> {
  if (!prev.has(agentId)) return prev;
  const m = new Map(prev);
  m.delete(agentId);
  return m;
}

export function isTurnBoundary(ev: unknown): boolean {
  const e = ev as { type?: string; data?: { detail?: string } } | null;
  if (e?.type === "state" && e.data?.detail === "llm turn start") return true;
  /**
   * A `question` event is ask_user PARKING the loop, which is the end of the LLM turn that produced it.
   *
   * The reasoning of that turn is stale from this moment on, and nothing else will clear it: the assistant
   * message that carries the same reasoning was logged a moment earlier, so the "covered by the log" check
   * compares the streamed delta against the final string and can miss on whitespace alone, and
   * `startedToolCallSince` looks for `type: "tool_call"` — which ask_user never logs, it logs a `question`
   * instead. Measured shape of the report: "スリープから復帰したときにask_userが発行されているとreasoningが
   * 残留する" — the buffer was still live under `needs_operator` status and nothing had dropped it.
   */
  return e?.type === "question";
}

export function isLiveStatus(status: string | undefined): boolean {
  return status === "running" || status === "waiting" || status === "needs_operator";
}

/**
 * Does this SNAPSHOT prove the token stream is over?
 *
 * `live` is a CONTROL flag (offer stop, the agent holds work) and is `true` for a compaction
 * (`compactPhase`), a parked question (`needs_operator`) and queued prompts — none of which produces tokens.
 * A compaction snapshot therefore kept the previous turn's streamed reasoning on screen ("compact中なのに
 * 出力中の thinking が残ってた"). Only `running` streams, `needs_operator` is a parked question, and
 * `ctx.compacting` is a compaction; a transient `idle`/`waiting` that still reports live is left to the
 * 2s grace in pruneDeadLiveBuffers so a prompt send does not blank an in-flight stream.
 */
export function liveStreamEndedBy(snap: {
  status?: string | undefined;
  live?: boolean | undefined;
  ctx?: { compacting?: unknown } | undefined;
}): boolean {
  if (snap.ctx?.compacting) return true;
  if (snap.status === "needs_operator") return true;
  const alive = snap.live ?? snap.status === "running";
  return !alive;
}

/**
 * The status `pruneDeadLiveBuffers` should see for an agent list entry: a compaction or a parked
 * question is not producing tokens, so its stale buffer is dead exactly like `stopped`.
 */
export function bufferStatusOf(
  agent: { status?: string | undefined; ctx?: { compacting?: unknown } | undefined } | undefined,
): string | undefined {
  if (!agent) return undefined;
  if (agent.ctx?.compacting || agent.status === "needs_operator") return "stopped";
  return agent.status;
}

/**
 * Is this agent doing (or holding) work? — asked of a SNAPSHOT, never of a bare status string.
 *
 * The server already answers it: `Agent.snapshot()` sends `live: isLive()`, decided where the flags live (`parkedByTool`, pending
 * prompts, a queued compaction), and `status` is the already-translated `shownStatus()`. This module used to re-derive the same thing
 * from the status STRING in four places (`a.live ?? (a.status === "running" || …)`) — a second rule for one question, which is exactly
 * how the panel and the timeline drifted apart in #260. The string list stays only as the fallback for a frame that predates the field.
 */
export function agentIsLive(a: { status?: string | undefined; live?: boolean | undefined } | undefined): boolean {
  if (!a) return false;
  return a.live ?? isLiveStatus(a.status);
}

export interface LiveBufferStatus {
  textCovered: boolean;
  reasoningStale: boolean;
}

export function liveBufferStatus(
  buf: LiveBuf,
  events: { type?: string; ts?: string; data?: { role?: string; content?: string } }[],
  _status?: string,
): LiveBufferStatus {
  const text = buf.text.trim();
  const assistant = assistantTexts(events);
  return {
    textCovered: !text || assistant.has(text),
    /**
     * The reasoning is stale when the LOG carries it, and only then.
     *
     * A tool call starting after the buffer did is NOT the same fact: the assistant message holding that thinking belongs to
     * the same turn and is written beside it, so a `tool_call` that arrives first (or whose message is still in flight) made
     * the buffer drop the thinking with nothing to render it — "thinking -> tool call ってしたときにタイムラインからthinkingの
     * 内容が消える". `loggedReasoning` is the question that actually decides it.
     */
    reasoningStale: !buf.reasoning.trim() || loggedReasoning(events).has(buf.reasoning.trim()),
  };
}

export function liveBufferRemainder(
  buf: LiveBuf,
  events: { type?: string; ts?: string; data?: { role?: string; content?: string } }[],
  status: string | undefined,
): { text: string; reasoning: string; live: boolean; empty: boolean } {
  const st = liveBufferStatus(buf, events, status);
  const text = st.textCovered ? "" : buf.text;
  const reasoning = st.reasoningStale ? "" : buf.reasoning;
  const live = isLiveStatus(status);
  const nothingPending = !text.trim() && !reasoning.trim();
  const sawContent = !!buf.text.trim() || !!buf.reasoning.trim();
  return { text, reasoning, live, empty: nothingPending && (!live || sawContent) };
}

export function isCoveredByLog(
  buf: LiveBuf | null | undefined,
  events: { type?: string; ts?: string; data?: { role?: string; content?: string } }[],
  status: string | undefined,
): boolean {
  if (!buf) return false;
  return liveBufferRemainder(buf, events, status).empty;
}

function loggedReasoning(
  events: { data?: { reasoning?: unknown } }[] | readonly { data?: unknown }[],
): Set<string> {
  const out = new Set<string>();
  for (const e of events) {
    const r = String((e.data as { reasoning?: unknown } | undefined)?.reasoning ?? "").trim();
    if (r) out.add(r);
  }
  return out;
}

function assistantTexts(events: { type?: string; data?: { role?: string; content?: string } }[]): Set<string> {
  const out = new Set<string>();
  for (const e of events) {
    if (e.type === "message" && e.data?.role === "assistant") out.add(String(e.data.content ?? "").trim());
  }
  return out;
}

export function isOwnLiveWork(row: { data?: { actor?: unknown } } | null | undefined): boolean {
  if (!row) return false;
  const actor = row.data?.actor;
  return !(typeof actor === "string" && actor.length > 0);
}

/**
 * Is this status TERMINAL for the purposes of a live buffer?
 *
 * Only a stopped/errored agent — or one that is no longer in the list — proves no more deltas are coming. A plain
 * `idle` does not: every prompt send re-reads the agent snapshot, and a transient `idle` between `running` states used
 * to DELETE the buffer, so the streaming bubble vanished for a moment and reappeared on the next delta.
 * Reported as "キューなメッセージ送信した瞬間一瞬agentの thinking... だけ書かれてるメッセージが消える".
 *
 * The display already gates the bubble on `isTimelineLive()`, and the real end of a turn is a turn boundary or a
 * reconcile against the log — so keeping a buffer for an idle agent hides nothing and loses nothing.
 */
const TERMINAL_STATUS = new Set(["stopped", "error"]);

/**
 * How long an `idle` buffer survives without a fresh delta.
 *
 * Both rules below are real bugs, so neither can simply win:
 *   - #40 "agent2's message shows agent1's content, with a writing cursor": an idle agent's buffer must go, because a
 *     turn boundary lost across a reconnect left stale text on screen;
 *   - "キューなメッセージ送信した瞬間一瞬agentの thinking... だけ書かれてるメッセージが消える": every prompt send re-reads
 *     the agent snapshot, and a one-snapshot `idle` deleted the buffer of a turn that was still streaming.
 *
 * A live stream refreshes `at` on every delta, so "idle AND untouched for a moment" separates the two: the stale one
 * is minutes old, the blipped one is milliseconds old.
 */
const IDLE_GRACE_MS = 2000;

export function pruneDeadLiveBuffers<T>(
  buffers: ReadonlyMap<string, T>,
  statusOf: (agentId: string) => string | undefined,
  now = Date.now(),
): Map<string, T> {
  const doomed: string[] = [];
  for (const [id, buf] of buffers) {
    const st = statusOf(id);
    // absence of evidence is not evidence of completion: a snapshot we have not received yet must not prune (#40)
    if (st === undefined) continue;
    if (!TERMINAL_STATUS.has(st)) {
      if (isLiveStatus(st)) continue;
      const at = Number((buf as { at?: unknown } | undefined)?.at ?? 0);
      if (now - at <= IDLE_GRACE_MS) continue;
    }
    doomed.push(id);
  }
  if (doomed.length === 0) return buffers as Map<string, T>;
  const out = new Map(buffers);
  for (const id of doomed) out.delete(id);
  return out;
}

export function reconcileLiveBuffer(
  buf: LiveBuf | null | undefined,
  events: { type?: string; ts?: string; data?: { role?: string; content?: string } }[],
  status: string | undefined,
): LiveBuf | null {
  if (!buf) return null;
  const rest = liveBufferRemainder(buf, events, status);
  if (rest.empty) return null;
  if (rest.text === buf.text && rest.reasoning === buf.reasoning) return buf;
  return { text: rest.text, reasoning: rest.reasoning, at: buf.at };
}

export function clearThinkClockIfDone(
  startedAt: number,
  agents: readonly { id: string; status?: string; session?: string }[],
  selected: string | null | undefined,
  live: { text: string; reasoning: string } | null | undefined,
): number {
  if (!startedAt) return 0;
  if (live) return startedAt;
  if (!selected) return 0;
  if (agentIsLive(agents.find((x) => x.id === selected))) return startedAt;
  return 0;
}
