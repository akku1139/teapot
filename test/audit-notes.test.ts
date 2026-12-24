/**
 * #326: the completion audit's stop and error notes must be VISIBLE rows.
 *
 * They were log-only `system_note` events, so after "⚠ audit: changes required" an agent that
 * stopped at the retry cap (or whose auditor API errored) left nothing on the timeline explaining
 * why the task did not continue.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { auditNote } from "../frontend/lib/audit-notes.ts";

test("the audit stop/error notes carry a visible label and a reason (#326)", () => {
  const cap = auditNote("audit-retry-cap", { rejects: 3, detail: "why it stopped" });
  assert.ok(cap, "the retry cap must render a row, not stay log-only");
  assert.equal(cap.tone, "warn");
  assert.match(cap.label, /audit rejected 3/);
  assert.equal(cap.body, "why it stopped");

  const unavailable = auditNote("audit-unavailable-cap", { attempts: 3 });
  assert.ok(unavailable, "the unavailable cap must render a row");
  assert.equal(unavailable.tone, "err");
  assert.match(unavailable.label, /audit unavailable 3/);
  assert.match(unavailable.body, /verdict/, "a default explanation is shown when the log has no detail");

  const failed = auditNote("audit-failed", { attempt: 2, detail: "LLM API error: Request timed out." });
  assert.ok(failed, "an auditor API error must not be silent");
  assert.match(failed.label, /audit unavailable \(attempt 2\)/);
  assert.match(failed.body, /Request timed out/);

  assert.equal(auditNote("prompt-delivered", {}), null, "unrelated notes stay log-only");
});
