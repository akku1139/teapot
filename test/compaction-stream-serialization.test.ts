import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { chatStream, type ChatMessage } from "../src/agent/llm.ts";

function sseResponse(res: http.ServerResponse, text: string) {
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
  });
  const chunk = (delta: Record<string, unknown>, finishReason: string | null) =>
    `data: ${JSON.stringify({
      id: "chatcmpl-test",
      object: "chat.completion.chunk",
      created: 1,
      model: "m",
      choices: [{ index: 0, delta, finish_reason: finishReason }],
      usage: {
        prompt_tokens: 11,
        completion_tokens: 3,
        prompt_tokens_details: { cached_tokens: 9 },
      },
    })}\n\n`;
  res.write(chunk({ content: text }, null));
  res.write(chunk({}, "stop"));
  res.write("data: [DONE]\n\n");
  res.end();
}

test("summarize uses streaming and keeps the serialized prefix/tools identical", async () => {
  const requests: { url: string; body: any }[] = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      try {
        requests.push({ url: req.url ?? "", body: JSON.parse(raw) });
      } catch {
        requests.push({ url: req.url ?? "", body: { raw } });
      }
      sseResponse(res, "summary");
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as { port: number }).port;
  const cfg = {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    apiKey: "k",
    model: "m",
    timeoutMs: 5_000,
  };
  const tools = [
    {
      type: "function",
      function: { name: "read_file", description: "read", parameters: { type: "object", properties: {} } },
    },
  ];
  const messages: ChatMessage[] = [
    { role: "system", content: "sys" },
    { role: "user", content: "hello" },
    { role: "assistant", content: "hi" },
  ];

  try {
    const normal = await chatStream(cfg as never, messages, tools as never);
    const summarizeMessages: ChatMessage[] = [
      ...messages,
      { role: "user", content: "summarize this conversation" },
    ];
    const summarized = await chatStream({ ...cfg, oneOff: true } as never, summarizeMessages, tools as never);

    assert.equal(normal.message.content, "summary");
    assert.equal(summarized.message.content, "summary");
    assert.equal(requests.length, 2);
    const first = requests.at(0);
    const second = requests.at(1);
    assert.ok(first, "first request was captured");
    assert.ok(second, "second request was captured");
    for (const req of [first, second]) {
      assert.equal(req.body.stream, true);
      assert.equal(req.body.stream_options.include_usage, true);
      assert.equal(req.body.model, "m");
      assert.deepEqual(req.body.tools, tools);
    }
    assert.equal(first.body.messages.length, messages.length);
    assert.deepEqual(second.body.messages.slice(0, first.body.messages.length), first.body.messages);
    assert.equal(second.body.messages.at(-1).content, "summarize this conversation");
    assert.equal(first.url, second.url);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
