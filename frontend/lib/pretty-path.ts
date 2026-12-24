/**
 * Directory labels for the UI: the row shows the last path component, tooltips show the full path with the
 * home prefix collapsed to `~`.
 */
export function pathBasename(p: string | null | undefined): string {
  const s = String(p ?? "").trim();
  if (!s) return "";
  const trimmed = s.replace(/[\\/]+$/, "");
  if (!trimmed) return s.startsWith("/") ? "/" : s;
  return trimmed.split(/[\\/]/).at(-1) ?? trimmed;
}

export function prettyHomePath(p: string | null | undefined, home?: string | null): string {
  const s = String(p ?? "").trim();
  if (!s) return "";
  const h = String(home ?? "").trim().replace(/[\\/]+$/, "");
  if (!h) return s;
  if (s === h) return "~";
  if (s.startsWith(`${h}/`) || s.startsWith(`${h}\\`)) {
    const rest = s.slice(h.length);
    return /^[\\/]+$/.test(rest) ? "~" : `~${rest}`;
  }
  return s;
}
