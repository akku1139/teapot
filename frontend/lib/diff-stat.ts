/**
 * How many lines a change adds and removes — the `+3 −1` a review UI shows on the card.
 *
 * #315: "edit_file や apply_patch などは行数差分をツールカードに出す … + が緑で - が赤かな". The counts come from the
 * ARGUMENTS (what the tool was asked to change), not from the file: the card has to say it before the result lands, and a
 * failed edit still tells the reader how big the attempt was.
 */

/** Split into lines, dropping the trailing empty one a final newline produces. */
function linesOf(s: string): string[] {
  if (!s) return [];
  const lines = s.replace(/\r\n/g, "\n").split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/**
 * The `+N −M` for an `edit_file` call, by an LCS line diff — so a replacement that leaves most lines untouched counts only
 * the lines that actually changed (a plain "old had 20 lines, new has 21" would call a one-word edit +21 / −20).
 */
export function editStat(oldText: string, newText: string): { add: number; del: number } {
  const a = linesOf(oldText);
  const b = linesOf(newText);
  if (a.length === 0 && b.length === 0) return { add: 0, del: 0 };
  if (a.length === 0) return { add: b.length, del: 0 };
  if (b.length === 0) return { add: 0, del: a.length };
  /**
   * A huge block would make the LCS quadratic for a figure nobody reads at that size; past this, the coarse count is the
   * honest answer.
   */
  if (a.length * b.length > 250_000) return { add: b.length, del: a.length };
  const w = b.length + 1;
  const dp = new Int32Array((a.length + 1) * w);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      dp[i * w + j] =
        a[i] === b[j] ? dp[(i + 1) * w + j + 1]! + 1 : Math.max(dp[(i + 1) * w + j]!, dp[i * w + j + 1]!);
    }
  }
  const common = dp[0]!;
  return { add: b.length - common, del: a.length - common };
}

/** The `+N −M` for an `apply_patch` call, straight from the patch's own `+`/`-` lines. */
export function patchStat(patch: string): { add: number; del: number } {
  let add = 0;
  let del = 0;
  for (const raw of String(patch ?? "").replace(/\r\n/g, "\n").split("\n")) {
    if (raw.startsWith("+")) add++;
    else if (raw.startsWith("-")) del++;
  }
  return { add, del };
}

/** The card's text form: `+3 −1`, with only the non-zero halves. Empty when nothing changed. */
export function statLabel(stat: { add: number; del: number }): string {
  const parts: string[] = [];
  if (stat.add) parts.push(`+${stat.add}`);
  if (stat.del) parts.push(`−${stat.del}`);
  return parts.join(" ");
}
