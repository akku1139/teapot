/**
 * A blocker nobody TRIED to work around is not a reason to stop (#250).
 *
 * "finish(goalComplete=false) はブロッカーがあるだけではなく、ブロッカーが解決できないも条件にしないとモデルがサボる / goal通知で、`If you are
 * blocked` よりも、ブロッカーの解決策がないを指示すべき".
 *
 * `namesBlocker` (#200) asks whether a blocker is NAMED, which costs one sentence and is therefore always satisfiable — MEASURED, a
 * `finish(false)` arrived saying "the device is not responding" with nothing tried. The harness cannot decide whether a blocker is truly
 * unresolvable; it can require the attempt that makes the claim checkable, and a model with nothing to report is the one that should keep
 * working.
 *
 * These tests are about the VOCABULARY's two directions, because that is where a guard like this fails: too narrow and a genuine stop is
 * nagged, too broad and the condition is free to satisfy.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { namesBlocker, reportsAttempt } from "../src/agent/blocker.ts";

test("a bare complaint names a blocker but reports no attempt", () => {
  for (const bare of [
    "the device is not responding",
    "the kernel module fails to load",
    "cannot open /dev/mali0",
    "デバイスが応答しない",
    "モジュールが読み込めない",
  ]) {
    assert.equal(namesBlocker(bare), true, `must be recognised as a blocker: ${bare}`);
    assert.equal(reportsAttempt(bare), false, `nothing was tried here, so the finish must be refused: ${bare}`);
  }
});

test("a summary that says what was tried is accepted", () => {
  for (const attempted of [
    "tried the vendor kernel and mainline, both fail on probe",
    "after switching to the 4.19 branch the probe still times out",
    "checked the permission, changed it, rebuilt, and the load still fails",
    "no other approach is left: the register is write-only",
    "試したが、どちらのカーネルでも失敗した",
    "別の手段を試しても取得できない",
  ]) {
    assert.equal(reportsAttempt(attempted), true, `an attempt must be recognised: ${attempted}`);
  }
});

test("the two conditions are independent — the second only applies when the first holds", () => {
  // no blocker at all: the #200 gate refuses this, not the attempt gate
  assert.equal(namesBlocker("done for now"), false);
  // an attempt WITHOUT a blocker word is a plain report, and neither gate fires
  assert.equal(reportsAttempt("I tried three approaches and settled on the second"), true);
  assert.equal(namesBlocker("I tried three approaches and settled on the second"), false);
});
