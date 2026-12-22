/**
 * Is the model stuck repeating itself?
 *
 * "DeepSeekが `  ********` を一生吐いたりするので無駄にトークン食って困る" (#209). A degenerate stream is not just ugly — it
 * burns the context budget and the operator's money, and nothing downstream notices because every chunk is a valid
 * token.
 *
 * The rule is deliberately crude and deliberately LOUD: a unit of 1–12 characters repeated at least 40 times in a
 * row at the end of the output. Legitimate text contains short runs of `-`, `=`, `*` and spaces (a markdown rule is
 * a dozen characters; a code fence is three), so the threshold has to be far above them — 40 repetitions of a
 * multi-character unit is not something a model writes on purpose.
 */
export function isDegenerateRepeat(text: string | null | undefined, minRepeats = 40): boolean {
  const t = String(text ?? "");
  if (t.length < minRepeats) return false;
  // only the tail matters, and it keeps the check O(1) per chunk
  const tail = t.slice(-Math.min(t.length, minRepeats * 12 + 24));
  for (let unit = 1; unit <= 12; unit++) {
    // how many times does the last `unit` characters repeat backwards without a break?
    let repeats = 1;
    for (let i = tail.length - unit * 2; i >= 0; i -= unit) {
      if (tail.slice(i, i + unit) !== tail.slice(i + unit, i + unit * 2)) break;
      repeats++;
      if (repeats >= minRepeats) return true;
    }
  }
  return false;
}

/**
 * Is the model looping on THOUGHTS rather than characters?
 *
 * The character rule above catches `  ********` forever, but the reported #209 sessions also loop on a whole LINE — a model that keeps
 * re-deriving the same conclusion ("Let me wait for the result. Let me wait for the result. …"), or re-emitting one sentence with a
 * different punctuation. Every chunk is a valid token, so nothing downstream notices, and the cost is the same: the context budget and
 * the operator's money.
 *
 * Two shapes, both measured on real runaway sessions:
 *
 *   - the SAME line (after trimming and case folding) repeated `minRepeats` times or more, which ordinary prose never does;
 *   - the same `unit`-word phrase repeated back-to-back, which is what a decoder stuck on one thought produces.
 *
 * Deliberately conservative: a document with a repeated heading, a table, or a bulleted list of the same lead-in does not hit either
 * threshold, and a false positive ABORTS a stream (the caller marks the turn degenerate), so the counts are high on purpose.
 */
export function isRepeatedThought(text: string | null | undefined, minLineRepeats = 6): boolean {
  const raw = String(text ?? "");
  if (raw.length < 80) return false;
  const lines = raw
    .slice(-4000)
    .split("\n")
    .map((l) => l.trim().toLowerCase())
    .filter((l) => l.length > 0);
  if (lines.length >= minLineRepeats) {
    // count how many of the LAST `minLineRepeats` lines are identical — a heading plus prose never is
    const tail = lines.slice(-minLineRepeats);
    if (tail.every((l) => l === tail[0])) return true;
  }
  /**
   * A repeated phrase INSIDE the text: the tail ends with the same block over and over.
   *
   * Judged on a TRIMMED, whitespace-collapsed tail so a streaming chunk boundary cannot hide the repetition — and on CHARACTER blocks
   * rather than word arrays, because a phrase repeated with its trailing space ("… again I should probably check the log again ") splits
   * into word lists that never line up. Only the tail is examined: a long answer that mentions a term twice is not a loop.
   */
  const tail = raw.slice(-1200).replace(/\s+/g, " ").trim();
  /**
   * The thresholds are set from the FAILURE that matters: a false positive aborts a live answer, so a repetition has to be longer and
   * more insistent than anything prose produces. MEASURED against dense technical prose (which shares many short phrases with itself): a
   * 24-character block appears three times by coincidence, a 60-character block does not, so the short-block rule requires FIVE repeats
   * and the long-block rule three.
   *
   * The bands run to 240 characters because a reported runaway re-emitted a ~199-character block (an XML-ish parameter line plus its
   * call line) 68 times, which the 30..120 bands could not see at all. A longer unit still needs three repeats — 12,124 messages from a
   * real session, scanned with the extra band in place, produced no hit.
   */
  for (const [minLen, need] of [
    [30, 5],
    [60, 3],
    [120, 3],
  ] as const) {
    if (tail.length < minLen * need) continue;
    for (let len = minLen; len <= minLen * 2; len++) {
      if (tail.length < len * need) break;
      const unit = tail.slice(-len);
      let repeats = 1;
      let i = tail.length - len * 2;
      while (i >= 0 && tail.slice(i, i + len) === unit) {
        repeats++;
        i -= len;
        if (repeats >= need) return true;
      }
    }
  }
  return false;
}
