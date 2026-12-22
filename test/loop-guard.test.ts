import assert from "node:assert/strict";
import test from "node:test";
import { isDegenerateRepeat, isRepeatedThought } from "../src/agent/loop-guard.ts";

test("a runaway repetition is recognised (#209)", () => {
  /**
   * "DeepSeekが `  ********` を一生吐いたりするので無駄にトークン食って困る".
   */
  assert.equal(isDegenerateRepeat("thinking" + "  ********".repeat(60)), true, "the reported shape");
  assert.equal(isDegenerateRepeat("*".repeat(200)), true, "one character forever");
  assert.equal(isDegenerateRepeat("abc".repeat(80)), true, "a short phrase on a loop");
  assert.equal(isDegenerateRepeat("x".repeat(39) + "y"), false, "under the threshold");
});

test("ordinary formatting is not a loop (#209)", () => {
  // these must never abort a stream: they are how documents look
  assert.equal(isDegenerateRepeat("---"), false);
  assert.equal(isDegenerateRepeat("```ts\nconst a = 1;\n```"), false);
  assert.equal(isDegenerateRepeat("| a | b |\n|---|---|\n| 1 | 2 |"), false);
  assert.equal(isDegenerateRepeat("a".repeat(30)), false, "a short run is still fine");
  assert.equal(isDegenerateRepeat(""), false);
  assert.equal(isDegenerateRepeat(null), false);
});

test("only the tail is judged (a long answer that ends with prose is fine)", () => {
  const body = "x".repeat(500) + " and then the actual conclusion follows here.";
  assert.equal(isDegenerateRepeat(body), false);
});

/**
 * A model looping on THOUGHTS, not characters (#209).
 *
 * The character rule catches `  ********` forever. The reported sessions also loop on a whole line — re-deriving one conclusion, or
 * re-emitting a sentence with the punctuation changed — and that passes the character rule completely: every line is distinct text and no
 * character repeats 40 times. The cost is identical, so the guard has to see both shapes.
 */
test("a line repeated over and over is a loop", () => {
  const line = "Let me wait for the result and then decide what to do.";
  assert.equal(isRepeatedThought(Array(8).fill(line).join("\n")), true, "the reported shape");
  // a heading repeated is not: a document can legitimately repeat a short label, so the threshold is high
  assert.equal(isRepeatedThought(Array(3).fill("## Notes").join("\n")), false, "3 lines is under the threshold");
});

test("a phrase repeated inside ONE line is a loop", () => {
  const unit = "I should probably check the log again ";
  assert.equal(isRepeatedThought("thinking…\n" + unit.repeat(6)), true);
});

test("ordinary prose, lists and tables are not loops", () => {
  const prose =
    "The first thing to check is the log.\nThe log shows a request that never completed.\n" +
    "A request that never completes points at the client, so I will read the client next.\n" +
    "Reading the client means opening the fetch wrapper.\nThe wrapper sets a timeout.\n" +
    "That timeout is the likely cause, so the fix is in the wrapper.";
  assert.equal(isRepeatedThought(prose), false, "six different lines of reasoning");
  assert.equal(isRepeatedThought("- one\n- two\n- three\n- four\n- five\n- six"), false, "a list of different items");
  assert.equal(isRepeatedThought("| a | b |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |"), false);
  assert.equal(isRepeatedThought(""), false);
  assert.equal(isRepeatedThought(null), false);
  /**
   * A 200-character run of one letter is NOT prose — it is exactly what `isDegenerateRepeat` exists for, and the two rules are meant to
   * overlap. This line used to assert `false` here, which would have been the thought-rule claiming a run of "x" is a sentence.
   */
  assert.equal(isRepeatedThought("The cache. The cache is cold. " + "x".repeat(200)), true);
  assert.equal(isDegenerateRepeat("The cache. The cache is cold. " + "x".repeat(200)), true);
  // a phrase used twice in an ordinary sentence is prose, and neither rule may fire on it
  assert.equal(isRepeatedThought("The cache is cold, and the cache is what makes the first request slow here."), false);
});

test("a repeated multi-line block is a loop too (#209 comment)", () => {
  /**
   * The reported sample: the model re-emitted one ~200-character XML-ish parameter block 68 times inside its reasoning.
   *
   * Two lines per block is what makes it a GAP: six single identical lines would already trip the line rule, and a unit of
   * 30..120 characters was all the char rule looked at. A ~199-character block alternating with its call line slipped
   * through both.
   */
  const block = [
    '</rfl:parameter>call">',
    'cd /home/ai-agent/work/project && dotnet test --filter "FullyQualifiedName~X" 2>&1 | grep -A25 "DIAG:" | head -40',
  ].join("\n");
  assert.ok(block.length > 120, `precondition: the block is longer than the 120 band (${block.length})`);
  assert.equal(isRepeatedThought(Array(6).fill(block).join("\n")), true);
  // and prose still is not: the same block twice is a quotation, not a loop
  assert.equal(isRepeatedThought(Array(2).fill(block).join("\n")), false);
});
