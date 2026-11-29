/**
 * A tab switch and a sleep recovery run the same catch-up, and only ONE of them should say "loading" (#270).
 *
 * "タブ遷移したときにsleep復帰のハンドラが走るのでloadingでタイムラインがズレて結構気になる / スリープ復帰のネットワーク復帰は時間が
 * かかるので、`conn ok` が得られた時はスリープからの復帰ではないとして表示しないようにするとか? (セッション遷移ではこの条件なしで表示)".
 *
 * So the decision is about the CONNECTION, not about which handler fired: a recovery lost it, a switch did not. The header's mark
 * asks the same question, which is why both go through `connOk` here rather than each deriving its own answer.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { connLive, connOk, connTitle, refreshNetwork, wakeNeedsBanner } from "../frontend/lib/conn.ts";

const up = { network: true, socket: true };
const noNetwork = { network: false, socket: false };

test("a switch that kept its connection shows no banner", () => {
  assert.equal(
    wakeNeedsBanner({ now: up, dropped: false }),
    false,
    "nothing was wrong, so there is nothing to announce — this is the reported annoyance",
  );
});

test("a recovery that has no connection yet shows the banner", () => {
  assert.equal(
    wakeNeedsBanner({ now: noNetwork, dropped: false }),
    true,
    "the network is not back, so the catch-up cannot be trusted to have read anything",
  );
});

test("a socket that closed while hidden is enough on its own", () => {
  /**
   * The state cannot see this one: the socket can die AND reconnect while the page is hidden, so it looks continuous by the time
   * the wake handler runs. The close itself is the evidence.
   */
  assert.equal(wakeNeedsBanner({ now: up, dropped: true }), true);
});

test("a socket over a dead network is not 'connected'", () => {
  assert.equal(
    wakeNeedsBanner({ now: { network: false, socket: true }, dropped: false }),
    true,
    "the socket is up and can deliver nothing, which is still a reason to say the timeline may be stale",
  );
});

test("the header mark says WHICH half is missing", () => {
  /**
   * One dot for two failures would make "offline" and "reconnecting…" indistinguishable, and the operator's own suggestion was to
   * read the connection rather than the handler.
   */
  assert.match(connTitle({ network: true, socket: false }), /reconnecting/);
  assert.match(connTitle({ network: false, socket: false }), /offline/);
  assert.equal(connTitle(up), "live (websocket)");
});

test("the header mark follows the SOCKET, not the pair", () => {
  /**
   * An open socket is proof the network works, so `onLine === false` beside a live socket is the browser being wrong. A red
   * "offline" dot while rows are visibly arriving would be a worse lie than the one this whole change removes.
   */
  assert.equal(connLive({ network: false, socket: true }), true);
  assert.equal(connLive({ network: true, socket: false }), false);
  assert.equal(connLive(up), true);
  assert.equal(
    connOk({ network: false, socket: true }),
    false,
    "the wake banner still needs BOTH: an unwired network means the catch-up cannot be trusted",
  );
});

test("refreshNetwork answers with what it just read, not with the stale signal", () => {
  /**
   * The composer-draft trap: a signal WRITE is not visible to a read in the same synchronous block. MEASURED in the bundle smoke —
   * the wake path asked "am I connected?" one line after `refreshNetwork()` assigned the answer and got the value from BEFORE the
   * sleep, so a wake with no network said nothing at all.
   */
  const nav = { onLine: false };
  Object.defineProperty(globalThis, "navigator", { value: nav, configurable: true, writable: true });
  try {
    assert.equal(refreshNetwork().network, false, "the call must report the offline browser it just read");
    nav.onLine = true;
    assert.equal(refreshNetwork().network, true, "and the next call reports the recovered one");
  } finally {
    Object.defineProperty(globalThis, "navigator", { value: { onLine: true }, configurable: true, writable: true });
  }
});
