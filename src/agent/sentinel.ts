/**
 * Wire placeholder tokens the provider boundary inserts for empty tool-call turns.
 *
 * `sanitize()` fills an empty assistant content with a sentinel so strict providers do not 400.
 * The clean exact values are stripped from the log/client (#279). A corrupted or truncated stream
 * can instead ECHO the token back as malformed fragments — `(tool call)["`, `(tool call):`,
 * `(tool call)\n…`, or punctuation debris like `")` alongside empty/invalid tool-call arguments.
 * Those are the same non-content and must not be persisted or shown as model prose.
 */
const PREFIX_RE = /^\s*\((?:tool call|no content)\)/i;
// only brackets/quotes/parens/commas/whitespace — the debris a truncated sentinel leaves behind
const DEBRIS_RE = new RegExp("^[\\s()\\[\\]\"'`:,]+$");

export function isPlaceholderContent(content: unknown, hasToolCalls = false): boolean {
  const t = String(content ?? "").trim();
  if (!t) return false;
  // exact sentinel, or a malformed-stream echo that starts with the sentinel prefix
  if (t === "(tool call)" || t === "(no content)" || PREFIX_RE.test(t)) return true;
  // truncated punctuation fragments only make sense as debris on a broken tool-call turn;
  // without tool calls a 1-4 char bracket-only message could be real, so do not eat it.
  if (hasToolCalls && t.length <= 4 && DEBRIS_RE.test(t)) return true;
  return false;
}
