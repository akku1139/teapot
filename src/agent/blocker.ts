/**
 * Does a `finish(goalComplete=false)` summary name a CONCRETE blocker?
 *
 * #200: "progress reportをしたあとにfinish(goalComplete=false)をしがち" — and per the operator, also without a
 * progress report, with the context window fine (auto-compaction is on), time left and nothing actually in the
 * way. The harness knows those facts, so a claim of being blocked can be checked instead of trusted.
 *
 * MEASURED over the sessions on this machine: of 118 `finish(goalComplete=false)` calls, 13 came within a few
 * events of a progress report and 8 of those named no blocker at all.
 *
 * This is deliberately a VOCABULARY, not a model: it looks for the words people use when something refused to
 * work. A miss costs one polite question ("what failed?"), which is why a broad list is the right shape — the
 * refusal is bounded to one per round, so a phrasing this misses cannot trap the agent.
 */
const BLOCKER_WORDS = [
  // english
  "fail", "error", "cannot", "can't", "unable", "not possible", "impossible", "block", "missing",
  "deni", "timeout", "timed out", "unreachable", "no access", "refus", "reject", "crash",
  "not found", "unsupported", "regression", "won't work", "does not work", "doesn't work",
  // "the device is not responding" was the MEASURED #250 summary, and none of the words above matched it
  "not responding", "no response", "unresponsive", "hangs", "hanging", "stuck", "dead",
  // japanese
  "失敗", "できません", "できない", "できず", "不可能", "無理", "未達", "未到達", "特定でき", "取れません",
  "取れない", "通らない", "エラー", "拒否", "権限", "見つから", "落ちる", "落ちた", "停止した",
  "応答しな", "応答がない", "反応しな", "フリーズ", "ハング", "読み込めな", "読めない", "開けな",
  // chinese
  "失败", "无法", "错误", "未能", "不能",
];

export function namesBlocker(summary: string | null | undefined): boolean {
  const s = String(summary ?? "").toLowerCase();
  if (!s.trim()) return false;
  return BLOCKER_WORDS.some((w) => s.includes(w));
}

/**
 * Does the summary show an ATTEMPT — i.e. is the blocker one the model has already tried to work around?
 *
 * #250: "finish(goalComplete=false) はブロッカーがあるだけではなく、ブロッカーが解決できないも条件にしないとモデルがサボる". Naming a blocker
 * costs one sentence, so `namesBlocker` alone is a declaration the model can always satisfy; MEASURED, `finish(false)` arrived with "the
 * device is not responding" and no sign that anything else had been tried. The harness cannot judge whether a blocker is truly
 * unresolvable, but it CAN ask for the evidence that makes the claim checkable — and a model that has not attempted anything has to say so,
 * which is the moment to keep working instead.
 *
 * Two shapes count as an attempt:
 *
 *   - an explicit report of what was tried ("I tried X", "attempted Y", "after switching to Z it still fails", "試した", "を変えても");
 *   - a statement that the alternatives are exhausted ("the only remaining option", "no other approach", "他に方法がない").
 *
 * Deliberately broad, for the same reason as `BLOCKER_WORDS`: a miss costs one question, never a trap, and the ask is bounded to one per
 * round.
 */
const ATTEMPT_WORDS = [
  // english — "I did something about it"
  "tried", "try ", "attempt", "retried", "after ", "instead", "switched", "changed", "checked",
  "verified", "tested", "rebuilt", "reinstalled", "downgraded", "upgraded", "workaround", "worked around",
  "alternative", "other approach", "no other", "only remaining", "cannot be worked around", "exhausted",
  "both ", "each ", "several", "multiple",
  // japanese
  "試し", "試した", "やってみ", "確認し", "確認した", "切り替え", "変えて", "変更し", "再実行", "他に",
  "別の", "代替", "回避", "手立て", "方法がな", "打つ手",
  // chinese
  "尝试", "试过", "切换", "替代", "没有其他",
];

export function reportsAttempt(summary: string | null | undefined): boolean {
  const s = String(summary ?? "").toLowerCase();
  if (!s.trim()) return false;
  return ATTEMPT_WORDS.some((w) => s.includes(w));
}
