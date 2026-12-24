/**
 * A compaction summary is data the model wrote and the next turn reads, so the log must not shave it.
 *
 * The `compaction` event carried `summary.slice(0, 20_000)`, while the live notice carried the whole
 * summary. A summary over 20k was therefore cut twice: the log lost the tail, and a restart rebuilt the
 * notice from that shorter text, so the restored conversation differed at the FRONT of every request
 * (a prefix-cache miss) and the model lost requirements the summary had recorded. Only an absurdly
 * long summary (over 80k characters) is clipped now, with the clip stated in the text itself, and the
 * SAME clipped string is used for the live notice, the log and the restore.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { useTempDirs } from "./helpers/tmp.ts";
import { isSummarizerRequest } from "./helpers/summarizer-request.ts";
import { Agent } from "../src/agent/agent.ts";
import { readEvents } from "../src/log/events.ts";
import { clipCompactionSummary, COMPACT_SUMMARY_MAX_CHARS } from "../src/agent/compaction-notice.ts";
import type { LlmResult } from "../src/agent/llm.ts";

const reply = (content: string): LlmResult => ({ message: { role: "assistant" as const, content } });
const dataOf = (e: { data?: unknown }) => (e.data ?? {}) as Record<string, unknown>;

const history = (n: number) => {
  const msgs: { role: "user" | "assistant"; content: string }[] = [];
  for (let i = 0; i < n; i++) msgs.push({ role: i % 2 ? "assistant" : "user", content: `msg ${i} ${"z".repeat(3000)}` });
  return msgs;
};

const make = (ws: string, sd: string, summary: string) =>
  new Agent({
    id: "c",
    workspace: ws,
    sessionDir: sd,
    llm: { baseUrl: "http://x", apiKey: "k", model: "m" } as never,
    chatFn: async (_c: unknown, messages: any): Promise<LlmResult> =>
      isSummarizerRequest(messages) ? reply(summary) : reply("ok"),
    autoContinue: false,
    contextTokenBudget: 4_000,
  } as never) as InstanceType<typeof Agent>;

const noticeOf = (a: unknown) =>
  String((a as { messages: { content?: string }[] }).messages[0]?.content ?? "");

test("clipCompactionSummary keeps the whole text up to the ceiling and clips above it, announced", () => {
  const exact = "x".repeat(COMPACT_SUMMARY_MAX_CHARS);
  assert.equal(clipCompactionSummary("short summary"), "short summary");
  assert.equal(clipCompactionSummary(exact), exact, "at the ceiling there is nothing to drop");

  const over = clipCompactionSummary("y".repeat(COMPACT_SUMMARY_MAX_CHARS + 500));
  assert.ok(over.length <= COMPACT_SUMMARY_MAX_CHARS, `the clip must respect its own ceiling, got ${over.length}`);
  assert.match(over, new RegExp(`compaction summary clipped: \\d+ more characters`));
  assert.match(over, /clipped: \d+ more characters/);
});

test("a 30k compaction summary reaches the log, the notice and the restore whole", async () => {
  await useTempDirs(["csc-a-", "csc-b-"], async ([ws, sd]) => {
    const summary = "s".repeat(30_000) + "\n## Hard constraints\n- MUST keep the tail marker END_OF_SUMMARY";
    const a = make(ws!, sd!, summary);
    await a.init();
    (a as unknown as { messages: unknown[] }).messages = history(60);
    await a.compactNow();
    const live = noticeOf(a);
    assert.ok(live.includes("END_OF_SUMMARY"), "the live notice must carry the whole summary");
    const events = await readEvents(`${sd}/chat.jsonl`);
    const comp = events.filter((e) => e.type === "compaction").at(-1);
    assert.ok(comp, "precondition: the compaction is logged");
    assert.equal(dataOf(comp).mode, "summarize", "precondition: this compaction summarized");
    const stored = String(dataOf(comp).summary ?? "");
    assert.ok(stored.length > 20_000, `the logged summary must not be sliced at 20k, got ${stored.length}`);
    assert.ok(stored.includes("END_OF_SUMMARY"), "the logged summary must keep the tail of a 30k summary");
    await a.dispose();

    const b = make(ws!, sd!, summary);
    await b.init();
    await b.load();
    assert.equal(noticeOf(b), live, "the restored notice must be the same bytes as the live one");
    await b.dispose();
  });
});

test("a summary over the ceiling is clipped once, with the clip stated, and restores identically", async () => {
  await useTempDirs(["csc-c-", "csc-d-"], async ([ws, sd]) => {
    const summary = "a".repeat(COMPACT_SUMMARY_MAX_CHARS + 5_000);
    const a = make(ws!, sd!, summary);
    await a.init();
    (a as unknown as { messages: unknown[] }).messages = history(60);
    await a.compactNow();
    const live = noticeOf(a);
    assert.match(live, /compaction summary clipped: \d+ more characters/, "the clip must be visible in the notice");
    const events = await readEvents(`${sd}/chat.jsonl`);
    const comp = events.filter((e) => e.type === "compaction").at(-1);
    assert.ok(comp, "precondition: the compaction is logged");
    const stored = String(dataOf(comp!).summary ?? "");
    assert.ok(stored.length > 0 && stored.length <= COMPACT_SUMMARY_MAX_CHARS, `stored length ${stored.length}`);
    assert.ok(live.includes(stored), "the live notice must be built from the SAME clipped string the log holds");
    await a.dispose();

    const b = make(ws!, sd!, summary);
    await b.init();
    await b.load();
    assert.equal(noticeOf(b), live, "the restored notice must be the same bytes as the live one");
    await b.dispose();
  });
});
