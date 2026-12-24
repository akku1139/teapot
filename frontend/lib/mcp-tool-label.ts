/**
 * Read a `run_tool` id well enough to display it.
 *
 * The id is a string the MODEL wrote, and it varies: MEASURED on one session, the same tool arrived as
 * `["Ghidra","get_xrefs_to"]`, `['Ghidra', 'get_xrefs_to']`, `Ghidra/get_xrefs_to` and a bare name. The
 * timeline must not show `run_tool` (or a raw JSON blob) for any of them.
 *
 * This is display only — the server has its own, authoritative resolver. Keeping the parsing tolerant in
 * both places is deliberate: the frontend cannot ask the server what a string meant, and a label is not
 * worth a round trip.
 */
export function mcpToolLabel(raw: unknown): string | null {
  const text = String(raw ?? "").trim();
  if (!text) return null;

  if (text.startsWith("[")) {
    const pair = (() => {
      try {
        return JSON.parse(text) as unknown;
      } catch {
        try {
          return JSON.parse(text.replace(/'/g, '"')) as unknown;
        } catch {
          return undefined;
        }
      }
    })();
    if (Array.isArray(pair) && pair.length >= 2)
      return `${String(pair[0]).replace(/^builtin:/, "")}/${String(pair[1])}`;
  }

  /**
   * `Ghidra,get_xrefs_to` is a shape the model writes too.
   *
   * MEASURED in the operator's sessions: cards rendered as "Ghidra,get_function_xrefs" — a comma pair, which is what a model
   * falls back to when it wants to name server and tool together and does not remember the flat form. The server accepts the
   * same alias (see `resolveEntry`), so the label must read it as a pair rather than printing the raw string.
   */
  for (const sep of ["__", "/", "::", ","]) {
    const at = text.lastIndexOf(sep);
    if (at <= 0) continue;
    return `${text.slice(0, at).replace(/^mcp__/, "").replace(/^builtin:/, "")}/${text.slice(at + sep.length)}`;
  }
  return text;
}
