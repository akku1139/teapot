/**
 * A reasoning effort from upstream is sent AS-IS — there is no local whitelist to reject it (#274).
 *
 * Reported twice: "設定が2ターン程度しか有効にならない", then "reasoning effort を `max` にしたのに provider default に戻った". The second report is
 * the contract mismatch, and it was entirely local:
 *
 *     UI            renders whatever models.dev's `reasoning_options` publishes → offers `max`
 *     setAgentModel `isReasoningEffort("max")` → false → effort = ""
 *     config        `reasoningEffort: ""` → undefined
 *     effortForRequest  a 4-value gate → drops it
 *     wire          no `reasoning_effort` at all → the provider's default
 *     response      200 OK → the panel says "applied"
 *
 * The whitelist is GONE rather than extended: enumerating upstream's vocabulary locally can only ever be wrong in one direction, and the
 * failure is silent because the invalid value is converted to "cleared". What remains is hygiene (a token with no whitespace) and the
 * two runtime decisions that are genuinely ours — whether the provider advertises the parameter at all, and whether a model supporting a
 * SUBSET needs a neighbour (`clampEffort`).
 *
 * Every assertion here is about the BYTES SENT, per this repo's rule that a wire format is verified by capturing the request rather than
 * by reading the builder.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { effortForRequest, clampEffort } from "../src/agent/llm.ts";
import { isReasoningEffort } from "../src/model-meta.ts";

/** Run `chat()` against a local server and return the parsed request body. */
async function capturedRequest(
  reasoningEffort: string | undefined,
  cfgExtra: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  const bodies: Record<string, unknown>[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      try {
        bodies.push(JSON.parse(raw) as Record<string, unknown>);
      } catch {
        bodies.push({});
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "x",
          object: "chat.completion",
          created: 0,
          model: "m",
          choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      );
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  try {
    const { chat } = await import("../src/agent/llm.ts");
    await chat(
      {
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: "k",
        model: "m",
        ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
        ...cfgExtra,
      } as never,
      [{ role: "user", content: "hi" }] as never,
      [] as never,
    );
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
  assert.equal(bodies.length, 1, "the server must have received exactly one request");
  return bodies[0]!;
}

test("`max` reaches the wire, exactly as the operator chose it", async () => {
  const body = await capturedRequest("max");
  assert.equal(body.reasoning_effort, "max", `the request must carry the chosen effort, got ${JSON.stringify(body.reasoning_effort)}`);
});

test("`xhigh` reaches the wire too", async () => {
  const body = await capturedRequest("xhigh");
  assert.equal(body.reasoning_effort, "xhigh");
});

test("a value nobody has heard of is still sent — upstream's vocabulary is not ours to police", async () => {
  const body = await capturedRequest("turbo");
  assert.equal(body.reasoning_effort, "turbo", "an unrecognised token must pass through, not become a silent default");
});

test("a model that supports a SUBSET gets the nearest weaker level, not a failure", async () => {
  // this is `clampEffort`, the one place a value may legitimately CHANGE — and it reports what it did
  assert.equal(clampEffort("max", ["minimal", "low", "medium", "high"]), "high");
  assert.equal(clampEffort("xhigh", ["low", "high"]), "high");
  assert.equal(clampEffort("max", ["low", "max"]), "max", "an advertised value is never moved");
  assert.equal(clampEffort("turbo", ["low", "high"]), "turbo", "and an unknown token is left alone");
});

test("a provider that does not advertise the parameter gets no field, rather than an error", () => {
  assert.deepEqual(effortForRequest({ reasoningEffort: "max", supportedParameters: ["temperature"] } as never), {});
  assert.deepEqual(
    effortForRequest({ reasoningEffort: "max", supportedParameters: ["reasoning_effort"] } as never),
    { reasoning_effort: "max" },
  );
});

test("clearing the effort sends nothing at all", () => {
  assert.deepEqual(effortForRequest({ reasoningEffort: "" } as never), {});
  assert.deepEqual(effortForRequest({} as never), {});
});

test("hygiene replaces the vocabulary: a token, not a sentence", () => {
  for (const v of ["max", "xhigh", "low/medium", "None"]) assert.equal(isReasoningEffort(v), true, v);
  for (const v of ["", "two words", "x".repeat(40), 5, null, undefined]) assert.equal(isReasoningEffort(v), false, String(v));
});
