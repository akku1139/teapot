/**
 * A write to a session that was never loaded must not start a NEW ROOT.
 *
 * The invariant is the one #69 established, applied to a caller OUTSIDE a turn:
 *
 *     LIVE MESSAGES === RESTORED MESSAGES
 *
 * MEASURED on the operator's own session (teapot-10-16854917, v0.37.238): 119,621 events on `br03q9u`, then
 *
 *     e119621 br03q9u  state   {from:"idle", to:"stopped", reason:"disposed"}
 *     e119622 br0      system_note {event:"model-changed"}   parent: null   ← a second root
 *     e119625 br0      prompt  {text:"#270 をいい感じに実装して"}
 *     e119629 br0      usage   {inputTokens:30813}           360k → 30k, and no compaction event anywhere
 *
 * `restoreFromLog()` walks the lineage of the NEWEST event, so the next load rebuilt the conversation from that root:
 * ninety thousand events of history were still on disk and unreachable, and the operator lost the context mid-task with
 * the harness reporting nothing wrong.
 *
 * Why the branch was stale: a booted agent's `currentBranch` is the default `"br0"`, and only `restoreFromLog()` replaces it
 * with the branch the log actually ends on — which the boot deliberately postpones ("touch only config.json and skills").
 * `EventLog.load()` reads the last 512KB, so on a big session `br0` is not even in `lastByBranch` any more: the append got
 * `parent: null`, which is the chain's way of saying "this is the beginning of the log".
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { useTempDirs } from "./helpers/tmp.ts";
import { Agent } from "../src/agent/agent.ts";

function mk(ws: string, sd: string): Agent {
  return new Agent({
    id: "t",
    workspace: ws,
    sessionDir: sd,
    llm: { baseUrl: "http://x", apiKey: "k", model: "m" } as any,
    chatFn: async () => ({ message: { role: "assistant" as const, content: "reply" } }),
    autoContinue: false,
  } as any);
}

const texts = (a: Agent) => (a.conversation as readonly { content?: string }[]).map((m) => m.content ?? "").filter(Boolean);

test("a goal set on a never-loaded session keeps its history", async () => {
  await useTempDirs(["nr-ws-", "nr-sd-"], async ([ws, sd]) => {
    const a = mk(ws!, sd!);
    await a.init();
    for (const p of ["Q1", "Q2"]) {
      a.enqueuePrompt(p, "user");
      a.start("t");
      await a.settled();
    }
    await a.fork();
    const live = texts(a);
    /**
     * Push the log past `EventLog.LOAD_TAIL_BYTES` (512KB) on the FORKED branch.
     *
     * This is the half of the mechanism that makes it destructive: `load()` reads only the tail, so once the session is big
     * the default `br0` is not in `lastByBranch` any more and an append there gets `parent: null` — a new root. Without the
     * padding the whole file is read, `br0` is still known, and the write merely lands on an older point in the chain.
     */
    for (let i = 0; i < 7000; i++)
      await a.log.append("usage", a.currentSession, a.currentBranch, { inputTokens: 0, outputTokens: 0 });
    await a.dispose();
    assert.deepEqual(live, ["Q1", "reply", "Q2", "reply"], "precondition: the fork kept the whole history");

    /**
     * The operator's shape: a FRESH process edits the goal (or applies a model) before anything loads the session. That is
     * the write that used to land on the default `br0` and become a second root.
     */
    const b = mk(ws!, sd!);
    await b.init();
    await b.setGoal("a goal set before the session was loaded");
    await b.dispose();

    const c = mk(ws!, sd!);
    await c.init();
    await c.load();
    const restored = texts(c);
    await c.dispose();

    assert.deepEqual(
      restored,
      live,
      "the history must still be reachable — a write onto a stale branch severs it and nothing reports the loss",
    );
  });
});

test("the write lands on the branch the log ends on, not on the default one", async () => {
  await useTempDirs(["nr-ws2-", "nr-sd2-"], async ([ws, sd]) => {
    const a = mk(ws!, sd!);
    await a.init();
    a.enqueuePrompt("Q1", "user");
    a.start("t");
    await a.settled();
    await a.fork();
    const forkedBranch = a.currentBranch;
    for (let i = 0; i < 7000; i++)
      await a.log.append("usage", a.currentSession, a.currentBranch, { inputTokens: 0, outputTokens: 0 });
    await a.dispose();

    const b = mk(ws!, sd!);
    await b.init();
    assert.equal(b.currentBranch, "br0", "precondition: a freshly booted agent carries the default branch");
    await b.setTodo("- [ ] something the operator typed");
    await b.dispose();

    const { readEvents } = await import("../src/log/events.ts");
    const events = await readEvents(`${sd}/chat.jsonl`);
    const written = events.find((e) => e.type === "todo")!;
    assert.ok(written, "precondition: the todo write reached the log");
    assert.equal(
      written.branch,
      forkedBranch,
      "the write must continue the log's own branch — a different branch with `parent: null` is a second chain",
    );
    assert.ok(written.parent, "and it must have a parent: a root is what made the history unreachable");
  });
});

test("the model-changed note lands on the log's branch — the write that was actually measured", async () => {
  /**
   * The measured trigger, not an analogous one: `e119622 br0 system_note {event:"model-changed"} parent: null` is what severed
   * the operator's session, and it came from `Master` writing through `agent.log.append(…, agent.currentBranch)`.
   *
   * The note now goes through `agent.recordNote()`, which adopts the branch first — so this asserts the OWNER, not a copy of
   * the boot, because a fixture that drives three Masters to prove it took 68s and still could not reach the state.
   */
  await useTempDirs(["nr-m-ws-", "nr-m-sd-"], async ([ws, sd]) => {
    const a = mk(ws!, sd!);
    await a.init();
    a.enqueuePrompt("Q1", "user");
    a.start("t");
    await a.settled();
    await a.fork();
    const forkedBranch = a.currentBranch;
    for (let i = 0; i < 7000; i++)
      await a.log.append("usage", a.currentSession, a.currentBranch, { inputTokens: 0, outputTokens: 0 });
    await a.dispose();

    const b = mk(ws!, sd!);
    await b.init();
    assert.equal(b.currentBranch, "br0", "precondition: a booted agent carries the default branch");
    await b.recordNote({ event: "model-changed", provider: "p", model: "m2" });
    await b.dispose();

    const { readEvents } = await import("../src/log/events.ts");
    const events = await readEvents(`${sd}/chat.jsonl`);
    const note = events.find((e) => (e.data as { event?: string }).event === "model-changed")!;
    assert.ok(note, "precondition: the note reached the log");
    assert.equal(note.branch, forkedBranch, "the note must continue the log's own branch, not start a second chain");
    assert.ok(note.parent, "and it must have a parent — `parent: null` is the second root that orphaned the history");
  });
});
