export type TailSample = Viewport;

export interface Viewport {
  top: number;
  height: number;
  viewport: number;
}

export const AT_TAIL_PX = 24;

export const STICKY_PX = 64;

export function floorOf(v: Viewport): number {
  return Math.max(0, v.height - v.viewport);
}

/**
 * How far the viewport is from the tail, in CSS pixels.
 *
 * CAN BE NEGATIVE in one direction only, which is why it is clamped rather than trusted: MEASURED on the
 * operator's live session, `scrollHeight - scrollTop - clientHeight` came out as **-0.25** because
 * `scrollTop` is fractional while `scrollHeight` and `clientHeight` are integers rounded to the nearest
 * pixel. A caller that compared this to 0 with `>` would then think the viewport was flush when it was
 * a quarter-pixel past, and one that used the raw value as a distance would pin in the wrong direction.
 */
export function distanceToTail(v: Viewport | null | undefined): number {
  if (!v) return Number.POSITIVE_INFINITY;
  return Math.max(0, v.height - v.top - v.viewport);
}

/** is the viewport already flush, allowing for the sub-pixel rounding `scrollTop` can overshoot by? */
export function isFlush(v: Viewport | null | undefined, epsilon = 0.5): boolean {
  if (!v) return false;
  return Math.abs(v.height - v.top - v.viewport) <= epsilon;
}

export function atTail(v: Viewport | null | undefined, tolerance = AT_TAIL_PX): boolean {
  if (!v) return false;
  return distanceToTail(v) <= tolerance;
}

export type ScrollCause = "reader" | "programmatic" | "layout";

/**
 * Did the BOX move under the reader, rather than the reader moving it?
 *
 * Both halves matter, and asking only one of them is what released a follow. A shrinking content clamps `scrollTop`
 * down; so does a GROWING viewport, and the two arrive as separate samples — MEASURED (#294), one composer shrink gave
 * `[top 62702, height 63152, viewport 450]` then `[top 62606, height 63152, viewport 546]`. The second has an unchanged
 * `height`, so a height-only test called the 96px `top` drop a reader gesture.
 *
 * One function for one question, because two copies drift: `classifyScroll` and the follow decision both ask it.
 */
export function layoutChanged(
  now: Viewport,
  lastHeight: number | undefined,
  lastViewport: number | undefined,
  epsilon = 0.5,
): boolean {
  if (lastHeight !== undefined && Math.abs(now.height - lastHeight) > epsilon) return true;
  if (lastViewport !== undefined && Math.abs(now.viewport - lastViewport) > epsilon) return true;
  return false;
}

/**
 * Could the BOX change have produced this `scrollTop` on its own?
 *
 * "did the box change?" is the wrong question: a growing feed and an upward nudge arrive in the SAME sample on a live
 * session (tokens land while the reader moves), so refusing to believe any upward move that coincides with a layout
 * change lets a 3px gesture be undone by the next pin (#212).
 *
 * What a layout change can do is CLAMP the position: `min(previousTop, height - viewport)`. A viewport that grew pulls
 * the maximum down (the composer shrank); a content that shrank lowers it too. Anywhere else the reader is the only
 * thing that could have moved it.
 */
export function layoutExplainsScroll(now: Viewport, previousTop: number | undefined, epsilon = 0.5): boolean {
  if (previousTop === undefined) return false;
  const newMax = Math.max(0, now.height - now.viewport);
  return Math.abs(now.top - Math.min(previousTop, newMax)) <= epsilon;
}

/**
 * Was this upward `scrollTop` move the READER, or the box changing under them?
 *
 * `layoutExplainsScroll` only knows the clamp `min(previousTop, height - viewport)`. With native scroll anchoring
 * (`overflow-anchor: auto`) the browser also lowers `scrollTop` when content ABOVE the visible row shrinks, keeping
 * that row in place — a position that is not the clamp: e.g. 10px from the tail before, content above shrinks 300px,
 * `scrollTop` drops 300 and the reader is still 10px from the tail. Clamp-only called that an upward scroll and dropped
 * the follow ("スクロール追従が thinking のライブ終了で折りたたみ → bash みたいなタイミングで外れる").
 *
 * Gestures are authoritative: `readerUntil` is set by wheel-up/touchmove/PageUp, so a latched gesture wins even when
 * the box also changed (that is #212 — a 3px upward nudge while streaming must release the follow). Without a gesture
 * a clamp explains the move, and while the content SHRINKS any upward move is anchoring/clamp (the reader has no way
 * to shrink it). A stable-height upward move is the reader (a scrollbar drag the gesture latch cannot see).
 */
export function upwardMoveIsReader(input: {
  now: Viewport;
  previousTop: number | undefined;
  previousHeight?: number | undefined;
  gestureActive: boolean;
  epsilon?: number;
}): boolean {
  const eps = input.epsilon ?? 0.5;
  const { now, previousTop, gestureActive } = input;
  if (previousTop === undefined) return false;
  if (!(now.top < previousTop - eps)) return false;
  if (gestureActive) return true;
  if (layoutExplainsScroll(now, previousTop, eps)) return false;
  const prevHeight = input.previousHeight;
  if (prevHeight !== undefined && now.height < prevHeight - eps) return false;
  return true;
}

export function classifyScroll(
  now: Viewport,
  ledger: { top: number; height: number } | null,
  lastHeight: number | undefined,
  lastViewport?: number,
): ScrollCause {
  if (layoutChanged(now, lastHeight, lastViewport)) return "layout";
  if (ledger) {
    const expected = Math.min(ledger.top, floorOf(now));
    if (Math.abs(now.top - expected) <= 0.5) return "programmatic";
  }
  return "reader";
}

export function shouldPin(following: boolean, v: Viewport): boolean {
  if (!following) return false;
  return distanceToTail(v) <= STICKY_PX;
}

/**
 * Should we keep following the tail after this scroll event?
 *
 * A `reader` gesture is the operator's own hand, and it wins: if they scrolled UP even by 2px, follow
 * must stop, or the next `pinToTail()` shoves them back. MEASURED, this was the report —
 * "生成中に上側に人力でスクロールしようとすると押し戻される" (#188): the old rule returned
 * `atTail(v)`, and `atTail` allows 24px of slack, so every small upward scroll inside that window kept
 * `following` true and the tail re-pinned underneath them.
 *
 * So the reader case needs BOTH: still at the very bottom, AND not moving away from it. `previousTop`
 * is what makes "moving away" observable — a `Viewport` alone cannot say which way they went.
 */
export function nextFollowing(
  following: boolean,
  cause: ScrollCause,
  v: Viewport,
  previousTop?: number,
): boolean {
  if (cause !== "reader") {
    return following || atTail(v);
  }
  const movedUp = previousTop !== undefined && v.top < previousTop - 0.5;
  if (movedUp) return false;
  return atTail(v);
}

/**
 * Should the settle pass re-assert the pin?
 *
 * `scrollTop = scrollHeight` lands on the exact fractional maximum, but the layout can move afterwards
 * — a scrollbar appearing, the composer growing, a font or image finishing — leaving the viewport a
 * fraction short. Reported as "1秒後に1pxくらいスクロールが戻される" (#188 follow-up).
 *
 * The threshold is HALF A PIXEL, not the 24px used for "is the reader at the tail": that tolerance is
 * about intent, this one is about arithmetic. And it is gated on `following`, so a reader who scrolled
 * up is never pulled back.
 */
export function needsSettlePin(following: boolean, v: Viewport, epsilon = 0.5): boolean {
  if (!following) return false;
  return distanceToTail(v) > epsilon;
}

export function shouldShowJumpToPresent(following: boolean, v: Viewport): boolean {
  return !following && !atTail(v);
}

export const gapToTail = distanceToTail;

/**
 * May a layout correction be applied right now?
 *
 * Corrections work from a saved anchor, and the anchor is only meaningful while the reader is holding still.
 * During a gesture the saved anchor is one or two frames old, so correcting toward it moves the viewport by
 * however far the content travelled since — measured on a RUNNING session (live tokens mutate the feed every
 * frame, which is what schedules a correction) as backward jumps of +154, +188, +407 and +656 px while an
 * upward scroll was in progress. An IDLE session never showed them, because nothing schedules a correction.
 *
 * The window is generous because a wheel gesture does not fire a scroll event every frame; it only needs to
 * cover "the operator is moving" versus "they stopped".
 */
export function correctionAllowed(now: number, lastScrollAt: number, quietMs = 200): boolean {
  if (!lastScrollAt) return true;
  return now - lastScrollAt >= quietMs;
}
