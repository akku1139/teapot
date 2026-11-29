import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { useTempDirs } from "./helpers/tmp.ts";
import { Master } from "../src/master.ts";
import type { LlmConfig } from "../src/agent/llm.ts";

const LLM = { baseUrl: "http://127.0.0.1:9", apiKey: "k", model: "cfg-model" };

test("applying a provider switch preserves the provider's key pool", async () => {
  await useTempDirs(["ms-root-", "ms-ws-"], async ([dataDir, ws]) => {
    const master = new Master(
      {
        port: 0,
        dataDir,
        llm: LLM,
        providers: {
          p: {
            baseUrl: "http://127.0.0.1:9",
            apiKeys: ["k1", "k2"],
            model: "prov-model",
          },
        },
        defaultProvider: "p",
        agents: [],
      },
      `${dataDir}/config.json`,
    );
    const agent = await master.addAgent({ id: "alpha", workspace: ws }, { fresh: true });
    assert.equal(agent.llm.model, "prov-model");

    await master.setAgentModel("alpha", "p", "switched-model");
    const llm = agent.llm as LlmConfig;
    assert.equal(llm.model, "switched-model");
    assert.deepEqual(
      llm.keyPool?.keys,
      ["k1", "k2"],
      "the applied provider switch must carry the key pool, or a 429 cannot rotate",
    );
    assert.equal(llm.apiKey, "k1", "the pool's current key is used, not the raw first key");

    await master.setAgentModel("alpha", "p");
    assert.equal(
      (agent.llm as LlmConfig).model,
      "prov-model",
      "no model argument: the provider default applies, not the previous agent model",
    );
    const pool = (agent.llm as LlmConfig).keyPool;
    assert.deepEqual(pool?.keys, ["k1", "k2"]);

    await master.setAgentModel("alpha", undefined, "model-only");
    const llmOnly = agent.llm as LlmConfig;
    assert.equal(llmOnly.model, "model-only");
    assert.deepEqual(
      llmOnly.keyPool?.keys,
      ["k1", "k2"],
      "a model-only switch must keep the pool that was already in use",
    );

    await agent.dispose();
  });
});

/**
 * An effort the model publishes is APPLIED, and an unusable one is REFUSED (#274).
 *
 * The reported symptom was "reasoning effort を `max` にしたのに provider default に戻った": `setAgentModel` validated against a 4-value
 * whitelist, and a value it did not know became `""` — then `undefined` in `config.json` — while the response was a plain success, so the
 * panel said "applied". A silent conversion is worse than a refusal: the operator cannot tell it happened.
 *
 * What is asserted here is the CONFIG and the live agent options, because those are what survive a restart and what the next request is
 * built from. The bytes on the wire are `test/reasoning-effort-wire.test.ts`.
 */
test("`max` and `xhigh` apply and persist; an unusable value is refused", async () => {
  await useTempDirs(["ms274-", "ms274w-"], async ([dataDir, ws]) => {
    const master = new Master(
      {
        port: 0,
        dataDir,
        llm: LLM,
        providers: { p: { baseUrl: "http://127.0.0.1:9", apiKeys: ["k1"], model: "prov-model" } },
        defaultProvider: "p",
        agents: [],
      },
      `${dataDir}/config.json`,
    );
    /**
     * `persist: true` is what puts an entry in `config.json` at all — without it there is nothing to persist INTO and the assertion below
     * would be about a missing row rather than about the effort.
     */
    const agent = await master.addAgent({ id: "eff", workspace: ws }, { fresh: true, persist: true });
    try {
      for (const effort of ["max", "xhigh"]) {
        await master.setAgentModel("eff", "p", "prov-model", undefined, effort);
        assert.equal(
          (agent as unknown as { opts: { reasoningEffort?: string } }).opts.reasoningEffort,
          effort,
          `${effort} must reach the live agent options, or the next request uses the provider default`,
        );
        const entry = (master.config.agents as { id: string; reasoningEffort?: string }[]).find((a) => a.id === "eff");
        assert.equal(entry?.reasoningEffort, effort, `${effort} must persist in config.json, or a restart loses it`);
      }

      // an explicit clear still works: "" means "no effort", which is a legitimate request
      await master.setAgentModel("eff", "p", "prov-model", undefined, "");
      const cleared = (master.config.agents as { id: string; reasoningEffort?: string }[]).find((a) => a.id === "eff");
      assert.equal(cleared?.reasoningEffort, undefined, 'an empty string CLEARS the setting rather than storing ""');

      // …and a value that is not even a token is refused, not converted
      await assert.rejects(
        () => master.setAgentModel("eff", "p", "prov-model", undefined, "two words"),
        /not usable/,
        "an unusable effort must be an error — silently falling back to the provider default is what made #274 invisible",
      );
    } finally {
      await agent.dispose();
    }
  });
});

/**
 * The effort survives a RESTART, and a running command does not eat it (#274).
 *
 * Two of the operator's follow-up suspicions, and they are different mechanisms: a value that only lives in `Agent.opts` is gone after a
 * reload, and a switch applied while a bash call is in flight must land on the NEXT request rather than being overwritten by whatever the
 * agent was doing.
 */
test("the applied effort is still there after a reload, and a running tool does not clear it", async () => {
  await useTempDirs(["ms274r-", "ms274rw-"], async ([dataDir, ws]) => {
    const cfg = {
      port: 0,
      dataDir,
      llm: LLM,
      providers: { p: { baseUrl: "http://127.0.0.1:9", apiKeys: ["k1"], model: "prov-model" } },
      defaultProvider: "p",
      agents: [] as unknown[],
    };
    const one = new Master(cfg as never, `${dataDir}/config.json`);
    const agent = await one.addAgent({ id: "reload", workspace: ws }, { fresh: true, persist: true });
    await one.setAgentModel("reload", "p", "prov-model", undefined, "max");
    /**
     * A command is "running" from the agent's point of view while `status` says so; the effort lives in `opts` and the next request re-reads
     * it, so this must not disturb it. (Set through the status field the run loop owns — the point is that nothing about the apply path
     * touches it.)
     */
    (agent as unknown as { status: string }).status = "running";
    assert.equal(agent.effectiveReasoningEffort(), "max", "a running tool must not clear the applied effort");
    (agent as unknown as { status: string }).status = "idle";
    await agent.dispose();

    /**
     * A restart means reading the FILE, not reusing the object: `Master` takes a config value, so passing the same object back would let a
     * value that never reached disk look persisted. The assertion is only interesting if the bytes are what a new process would find.
     */
    /**
     * `dataDir` is not in `saveConfig()`'s mirror list (it is answered by the CLI arg / `TEAPOT_DATA_DIR`), so a freshly written file has no
     * `dataDir` — the real one on disk always does. Put it back so the second Master resolves sessions the way a real process would.
     */
    const onDisk = { ...(JSON.parse(readFileSync(`${dataDir}/config.json`, "utf8")) as typeof cfg), dataDir };
    const two = new Master(onDisk as never, `${dataDir}/config.json`);
    /**
     * Boot hands `addAgent` the CONFIG ENTRY, not a hand-built `{id, workspace}` — which is how the effort gets back into the Agent. Passing
     * a fresh literal here would test nothing about persistence, because the value would never be looked at.
     */
    const entry = (onDisk.agents as { id: string }[]).find((a) => a.id === "reload");
    assert.ok(entry, "the agent's config entry must be on disk for a restart to find it");
    const reloaded = await two.addAgent(entry as never, { fresh: false });
    try {
      assert.equal(
        reloaded.effectiveReasoningEffort(),
        "max",
        "an effort that lives only in Agent.opts is lost on reload — it has to come back from config.json",
      );
    } finally {
      await reloaded.dispose();
    }
  });
});
