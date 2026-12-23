import { test } from "node:test";
import assert from "node:assert/strict";
import { isPlaceholderContent } from "../src/agent/sentinel.ts";

test("exact and echoed sentinel fragments are placeholder content", () => {
  for (const s of [
    "(tool call)",
    "(no content)",
    '(tool call)["',
    "(tool call):",
    "(tool call)\n\nThe write_file invokes came through empty",
    "(no content) xyz",
  ]) {
    assert.equal(isPlaceholderContent(s, true), true, JSON.stringify(s));
  }
});

test("short bracket debris counts only on a broken tool-call turn", () => {
  assert.equal(isPlaceholderContent('")', true), true);
  assert.equal(isPlaceholderContent("[", true), true);
  assert.equal(isPlaceholderContent(":", true), true);
  // no tool calls: do not swallow a real (if terse) user/model message
  assert.equal(isPlaceholderContent('")', false), false);
  assert.equal(isPlaceholderContent("ok", true), false);
  assert.equal(isPlaceholderContent("", true), false);
});

test("normal prose is never placeholder content", () => {
  assert.equal(isPlaceholderContent("The large file-write calls were emitted empty and failed.", true), false);
  assert.equal(isPlaceholderContent("fix the parser and re-run the tests", false), false);
  assert.equal(isPlaceholderContent("(note: this parenthesised sentence is real prose)", false), false);
});
