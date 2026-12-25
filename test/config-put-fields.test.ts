/**
 * PUT /api/config が schema を通ったフィールドを捨てている。
 *
 * ConfigPatchSchema は contextWindowTokens / maxTurnsPerRound / onError /
 * retryDelayMs を「有効」と判定して 200 を返すが、route は updateConfig に
 * それらを渡していない（updateConfig の型に contextWindowTokens 自体がない）。
 * 「保存しました」の後も GET /api/config は旧値 — 設定画面の context window
 * は永遠に反映されない。
 *
 * Required: PUT で入れた 4 フィールドが master.config と GET /api/config に
 * 反映され、config ファイルに persist されること。null で contextWindowTokens
 * を解除できること（contextTokenBudget と同じ契約）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { mkdirSync, readFileSync } from "node:fs";
import { Master } from "../src/master.ts";
import { buildApp, serveApp } from "../src/server/api.ts";
import { freePort } from "./helpers/free-port.ts";
import { mkdtempInRootSync } from "./helpers/tmp-root.ts";

const LLM = { baseUrl: "http://x", apiKey: "k", model: "m" };

function call(port: number, method: string, p: string, body?: unknown): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: "127.0.0.1", port, path: p, method, headers: { "content-type": "application/json" } },
      (res) => {
        let buf = "";
        res.on("data", (c) => (buf += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, json: (() => { try { return JSON.parse(buf); } catch { return buf; } })() }));
      },
    );
    req.on("error", reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
}

test("PUT /api/config persists the fields it validates (context window, rounds, error policy)", async () => {
  const dataDir = mkdtempInRootSync("cfg1-");
  const m = new Master({ port: 0, dataDir, llm: LLM, providers: {}, agents: [] }, `${dataDir}/config.json`);
  const app = buildApp(m);
  const port = await freePort();
  const server = serveApp(app, port, "127.0.0.1");
  try {
    const put = await call(port, "PUT", "/api/config", {
      contextWindowTokens: 200_000,
      maxTurnsPerRound: 7,
      onError: "retry",
      retryDelayMs: 2_000,
    });
    assert.equal(put.status, 200, `PUT must succeed: ${JSON.stringify(put.json)}`);

    // the running config actually changed
    const cfg = m.config as unknown as Record<string, unknown>;
    assert.equal(cfg.contextWindowTokens, 200_000, "contextWindowTokens must reach the config (was dropped)");
    assert.equal(cfg.maxTurnsPerRound, 7, "maxTurnsPerRound must reach the config (was dropped by the route)");
    assert.equal(cfg.onError, "retry", "onError must reach the config (was dropped by the route)");
    assert.equal(cfg.retryDelayMs, 2_000, "retryDelayMs must reach the config (was dropped by the route)");

    // and the GET the settings modal re-reads shows them
    const get = await call(port, "GET", "/api/config");
    assert.equal(get.json.contextWindowTokens, 200_000, "GET must show the saved window");

    // and the file was persisted
    const raw = JSON.parse(readFileSync(`${dataDir}/config.json`, "utf8"));
    assert.equal(raw.contextWindowTokens, 200_000, "the value survives a restart");
  } finally {
    await server.close();
  }
});

test("updateConfig applies runtime settings to live agents without a restart", async () => {
  const dataDir = mkdtempInRootSync("cfg-live-");
  const ws = `${dataDir}/ws`;
  mkdirSync(ws, { recursive: true });
  const okReply = async () => ({ message: { role: "assistant" as const, content: "ok" } });
  const m = new Master(
    {
      port: 0,
      dataDir,
      llm: LLM,
      providers: {},
      agents: [{ id: "a1", workspace: ws, provider: "p", session: "a1", chatFn: okReply }],
    } as never,
    `${dataDir}/config.json`,
  );
  await m.addAgent({ id: "a1", workspace: ws, session: "a1", chatFn: okReply } as never);
  try {
    const a = m.agents.get("a1")!;
    assert.equal(a.snapshot().ctx.compactAtIsManual, false, "precondition: derived budget");

    m.updateConfig({
      contextWindowTokens: 200_000,
      contextTokenBudget: 50_000,
      maxTurnsPerRound: 9,
      onError: "retry" as const,
      retryDelayMs: 1_234,
    });

    const ctx = a.snapshot().ctx;
    assert.equal(ctx.window, 200_000, "context window must reach the live agent");
    assert.equal(ctx.compactAt, 50_000, "configured compact budget must reach the live agent");
    assert.equal(ctx.compactAtIsManual, true, "an explicit budget is manual");

    const opts = (a as unknown as {
      opts: { maxTurnsPerRound?: number; onError?: string; retryDelayMs?: number };
    }).opts;
    assert.equal(opts.maxTurnsPerRound, 9, "maxTurnsPerRound must reach the live agent");
    assert.equal(opts.onError, "retry", "onError must reach the live agent");
    assert.equal(opts.retryDelayMs, 1_234, "retryDelayMs must reach the live agent");

    m.updateConfig({ contextTokenBudget: null });
    const cleared = a.snapshot().ctx;
    assert.equal(cleared.compactAtIsManual, false, "clearing the budget returns to derived mode");
    assert.equal(cleared.compactAt, 150_000, "cleared budget re-derives from the live window");
  } finally {
    await m.stopAllAgents(100).catch(() => {});
  }
});

test("contextWindowTokens: null clears the pin (same contract as contextTokenBudget)", async () => {
  const dataDir = mkdtempInRootSync("cfg2-");
  const m = new Master({ port: 0, dataDir, llm: LLM, providers: {}, agents: [] }, `${dataDir}/config.json`);
  const app = buildApp(m);
  const port = await freePort();
  const server = serveApp(app, port, "127.0.0.1");
  try {
    await call(port, "PUT", "/api/config", { contextWindowTokens: 200_000 });
    await call(port, "PUT", "/api/config", { contextWindowTokens: null });
    assert.equal(
      (m.config as unknown as Record<string, unknown>).contextWindowTokens,
      undefined,
      "an explicit null must return to per-model inference",
    );
  } finally {
    await server.close();
  }
});

test("PUT /api/config persists the whole apiKeys pool, not just the first key (#170)", async () => {
  /**
   * Same class as the four fields above: the schema VALIDATED `apiKeys`, answered 200, and the
   * route built a provider with `apiKey` only — so every key after the first was discarded on
   * save. The operator could register three credentials for rotation (the UI has + add key, and
   * says the pool fails over), watch it accept them, and the config kept one.
   *
   * GET was complicit: it masked only `apiKey`, so the settings dialog was handed a single masked
   * key and no pool at all — it could not even show what it was editing.
   */
  const dataDir = mkdtempInRootSync("cfg-keys-");
  const m = new Master({ port: 0, dataDir, llm: LLM, providers: {}, agents: [] }, `${dataDir}/config.json`);
  const app = buildApp(m);
  const port = await freePort();
  const server = serveApp(app, port, "127.0.0.1");
  try {
    const pool = ["key-AAA", "key-BBB", "key-CCC"];
    const put = await call(port, "PUT", "/api/config", {
      providers: { probe: { baseUrl: "https://example.test/v1", apiKeys: pool, model: "m1" } },
    });
    assert.equal(put.status, 200, `PUT must succeed: ${JSON.stringify(put.json)}`);

    const raw = JSON.parse(readFileSync(`${dataDir}/config.json`, "utf8"));
    assert.deepEqual(
      raw.providers.probe.apiKeys,
      pool,
      "all three keys must persist — dropping them is how 'I added 3 keys but it still " +
        "rate-limits' happens (#170)",
    );
    assert.equal(raw.providers.probe.apiKey, "key-AAA", "the legacy field stays in step with [0]");

    // GET must hand the dialog EVERY key, masked — otherwise it cannot render the pool
    const get = await call(port, "GET", "/api/config");
    const shown = get.json.providers.probe;
    assert.equal(shown.apiKeys?.length, 3, "GET must return the pool it is asking the UI to edit (#170)");
    for (const [i, k] of shown.apiKeys.entries()) {
      assert.match(
        k,
        /^•••/,
        `key ${i} must be masked — the UI must never receive a plaintext credential`,
      );
      assert.ok(k.endsWith((pool[i] ?? "").slice(-3)), `key ${i} must still identify WHICH stored key it is`);
    }

    // saving that masked view back UNCHANGED must keep the real values
    await call(port, "PUT", "/api/config", {
      providers: { probe: { baseUrl: shown.baseUrl, apiKey: shown.apiKey, apiKeys: shown.apiKeys, model: shown.model } },
    });
    assert.deepEqual(
      JSON.parse(readFileSync(`${dataDir}/config.json`, "utf8")).providers.probe.apiKeys,
      pool,
      "an untouched masked pool means 'the stored values' — a round trip must not corrupt them (#170)",
    );

    // …and replacing only the SECOND entry must not disturb the others
    const edited = [...shown.apiKeys];
    edited[1] = "key-NEW";
    await call(port, "PUT", "/api/config", {
      providers: { probe: { baseUrl: shown.baseUrl, apiKeys: edited, model: shown.model } },
    });
    assert.deepEqual(
      JSON.parse(readFileSync(`${dataDir}/config.json`, "utf8")).providers.probe.apiKeys,
      ["key-AAA", "key-NEW", "key-CCC"],
      "a mask must resolve POSITIONALLY, or editing one key rewrites the rest (#170)",
    );
  } finally {
    await server.close();
  }
});
