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

const INVALID_ARGS_RE =
  /arguments were not valid JSON|not valid JSON|unexpected (?:end of JSON|token)|failed to parse|could not parse|empty (?:tool call|arguments)|invalid (?:tool call|arguments)/i;

/**
 * A failed tool call caused by malformed/empty/truncated ARGUMENTS (a model-output or stream
 * problem), not the tool running and returning a command/execution error. The mtk oversized
 * write_file corruption yielded empty `args` + truncated argsRaw and an executeTool
 * "arguments were not valid JSON" result. Valid structured arguments that merely fail at
 * runtime (a non-zero bash exit, a script printing JSON-ish text) are NOT dispatch parse failures.
 */
export function isMalformedToolCall(rawArgs: unknown, resultText: unknown): boolean {
  const raw = String(rawArgs ?? "").trim();
  if (raw) {
    try {
      const v = JSON.parse(raw);
      // transport-level parse succeeded: a runtime result mentioning JSON is an execution result
      return v === null || typeof v !== "object";
    } catch {
      return true; // truncated or garbled arguments JSON
    }
  }
  // empty arguments: malformed only when the dispatcher reported an args/parse problem
  return INVALID_ARGS_RE.test(String(resultText ?? ""));
}
