export type AuditNoteTone = "warn" | "err";

export interface AuditNote {
  label: string;
  body: string;
  tone: AuditNoteTone;
}

/**
 * The visible row for the completion audit's non-verdict notes (#326).
 *
 * These were `system_note` events only the log carried — not in RENDERED_NOTE_EVENTS and with no
 * row in rows.tsx — so after "audit: changes required" an agent could stop at the retry cap (or an
 * auditor API error) with nothing on the timeline saying why, and the operator read it as a task
 * that silently stopped.
 */
export function auditNote(event: string, data: Record<string, unknown>): AuditNote | null {
  if (event === "audit-retry-cap") {
    const rejects = Number(data.rejects ?? 0);
    return {
      tone: "warn",
      label: `⚠ audit rejected ${rejects}× — auto-retry stopped`,
      body:
        String(data.detail ?? "").trim() ||
        "the completion audit rejected the same goal repeatedly; send a prompt or adjust the goal/contract to continue",
    };
  }
  if (event === "audit-unavailable-cap") {
    const attempts = Number(data.attempts ?? 0);
    return {
      tone: "err",
      label: `🔍️ audit unavailable ${attempts}× — stopped for the operator`,
      body:
        String(data.detail ?? "").trim() ||
        "the auditor could not produce a verdict repeatedly; check the auditor's provider/model, then send a prompt to try again",
    };
  }
  if (event === "audit-failed") {
    const attempt = Number(data.attempt ?? 0);
    return {
      tone: "err",
      label: `🔍️ audit unavailable (attempt ${attempt})`,
      body: String(data.detail ?? "").trim() || "the auditor could not be reached",
    };
  }
  return null;
}
