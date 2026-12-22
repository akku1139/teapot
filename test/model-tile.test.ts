/**
 * The right panel's `current:` label names the model and the reasoning effort in force (#319).
 *
 * The DOM half (the tile really renders it from the snapshot) is asserted in `scripts/smoke-web.ts`, which drives the
 * built bundle; this covers the case the fixture cannot: an agent whose effort is unset must not grow an empty parens.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { currentModelLabel } from "../frontend/lib/model-tile.ts";

test("the label carries the effort when there is one (#319)", () => {
  assert.equal(currentModelLabel("deepseek/deepseek-v4.1-flash", "high"), "deepseek/deepseek-v4.1-flash (high)");
  assert.equal(currentModelLabel("test/big-model", "max"), "test/big-model (max)");
});

test("an unset or blank effort adds nothing (#319)", () => {
  assert.equal(currentModelLabel("test/big-model"), "test/big-model");
  assert.equal(currentModelLabel("test/big-model", ""), "test/big-model", "a session starts with an empty string");
  assert.equal(currentModelLabel("test/big-model", "  "), "test/big-model", "whitespace is not a value");
});
