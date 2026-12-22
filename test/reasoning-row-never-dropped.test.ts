/**
 * A message that carries THINKING must never be filtered out of the timeline.
 *
 * The reasoning is the only copy of that turn's thinking, so a filter written to hide a redundant MESSAGE also hides the
 * thinking with it. Two filters did (#314, "しばらく前のコミットで直したと思うけど v0.38.1 でも直ってない"):
 *
 *   - `progressEcho`: the assistant message a progress request produces. The report text is already in the `progress`
 *     embed, so the row was hidden — and its thinking with it;
 *   - the wire's `(tool call)` placeholder: a message whose content is that sentinel was hidden whole, thinking included
 *     (the sentinel itself is already hidden at display time by `isSentinelText`, so hiding the row is redundant).
 *
 * MEASURED on the operator's own session log: 21 progress echoes and 19 placeholder rows carried reasoning that never
 * reached the timeline — the survival rule below takes that number to 0.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { feedCandidates, type TimelineEvent } from "../frontend/lib/timeline.ts";

const FEED = new Set(["prompt", "message", "tool_call", "tool_result", "progress", "system_note"]);
const RENDERED = new Set(["prompt", "message", "tool_call", "tool_result", "progress"]);

let n = 0;
const ev = (type: string, data: Record<string, unknown> = {}): TimelineEvent => ({
  id: `e${++n}`,
  seq: n,
  type,
  data,
});

function run(events: TimelineEvent[]): TimelineEvent[] {
  return feedCandidates({
    events,
    consumed: new Set<string>(),
    pending: [],
    echo: () => ev("prompt", {}),
    feedTypes: FEED,
    renderedTypes: RENDERED,
    renderedNoteEvents: new Set<string>(),
  });
}

const hasReasoning = (e: TimelineEvent) => String(e.data?.reasoning ?? "").trim() !== "";

test("a progress echo that carries thinking keeps its row, and a bare one stays hidden (#314)", () => {
  const events = [
    ev("message", { role: "assistant", content: "", reasoning: "Let me report progress concisely.", progressEcho: true }),
    ev("progress", { doing: "working on it" }),
    ev("message", { role: "assistant", content: "the report text", progressEcho: true }),
    ev("progress", { doing: "the report text" }),
  ];
  // PRECONDITION: the fixture really holds both shapes
  assert.equal(events.filter(hasReasoning).length, 1, "one echo carries thinking, one does not");

  const out = run(events);
  const kept = out.filter((e) => e.type === "message");
  assert.equal(kept.length, 1, "only the echo with thinking is a row");
  assert.equal(kept[0]?.data?.reasoning, "Let me report progress concisely.", "and its thinking rides with it");
});

test("a placeholder-content message with thinking is a row too (#314)", () => {
  const events = [
    ev("message", { role: "assistant", content: "(tool call)", reasoning: "I should read the parser first" }),
    ev("message", { role: "assistant", content: "(tool call)" }),
  ];
  const out = run(events).filter((e) => e.type === "message");
  assert.equal(out.length, 1, "the placeholder without thinking stays hidden");
  assert.equal(out[0]?.data?.reasoning, "I should read the parser first");
});

test("the ordinary message shapes are unchanged (#314)", () => {
  const events = [
    ev("message", { role: "assistant", content: "a real answer" }),
    ev("message", { role: "assistant", content: "", reasoning: "thinking only" }),
    ev("message", { role: "assistant", content: "", reasoning: "" }),
  ];
  const out = run(events).filter((e) => e.type === "message");
  assert.deepEqual(
    out.map((e) => [e.data?.content, e.data?.reasoning]),
    [
      ["a real answer", undefined],
      ["", "thinking only"],
    ],
    "prose and thinking-only survive; a message with neither is still not a row",
  );
});
