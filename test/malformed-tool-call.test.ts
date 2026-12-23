import { test } from "node:test";
import assert from "node:assert/strict";
import { isMalformedToolCall } from "../src/agent/sentinel.ts";

test("truncated/garbled arguments JSON is a malformed tool call", () => {
  // the mtk oversized write_file corruption: partial argsRaw + executeTool invalid-JSON result
  assert.equal(
    isMalformedToolCall('{"path": "scripts/parse_pmic.p', "bash: arguments were not valid JSON"),
    true,
  );
  assert.equal(isMalformedToolCall("not json at all", ""), true);
  // empty arguments with the dispatcher's parse complaint
  assert.equal(
    isMalformedToolCall("", "bash: arguments were not valid JSON: Unexpected end of JSON input"),
    true,
  );
});

test("valid structured args with a normal runtime error are not a dispatch parse failure", () => {
  assert.equal(isMalformedToolCall('{"command":"ls"}', "ls: cannot access 'x': No such file or directory"), false);
  assert.equal(isMalformedToolCall('{"path":"a.ts"}', ""), false);
  assert.equal(isMalformedToolCall("{}", "exit code 1"), false);
  // even if the command's own output mentions JSON, the arguments parsed fine
  assert.equal(isMalformedToolCall('{"script":"parse"}', "SyntaxError: Unexpected token in JSON.parse"), false);
});
