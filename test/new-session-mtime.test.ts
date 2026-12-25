import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { Master } from "../src/master.ts";
import { mkdtempInRootSync } from "./helpers/tmp-root.ts";
import type { LlmResult } from "../src/agent/llm.ts";

const LLM = { baseUrl: "http://x", apiKey: "k", model: "m" };
const okReply = async (): Promise<LlmResult> => ({ message: { role: "assistant", content: "ok" } });

test("a fresh session without chat.jsonl has a filesystem mtime for left-panel recency", async () => {
  const dir = mkdtempInRootSync("new-session-mtime-");
  const ws = join(dir, "ws");
  mkdirSync(ws, { recursive: true });
  const m = new Master(
    { port: 0, dataDir: dir, llm: LLM, providers: {}, agents: [] } as never,
    join(dir, "config.json"),
  );
  try {
    await m.addAgent(
      { id: "fresh", workspace: ws, provider: "p", session: "fresh", chatFn: okReply } as never,
      { persist: true, fresh: true },
    );
    const s = m.allSessions().find((x) => x.agentId === "fresh");
    assert.ok(s, "fresh session must be indexed");
    assert.ok((s?.mtimeMs ?? 0) > 0, `new session needs an mtime for sorting, got ${s?.mtimeMs}`);
  } finally {
    await m.stopAllAgents(100).catch(() => {});
  }
});
