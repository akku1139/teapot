import { createSignal } from "solid-js";

/**
 * ONE connection state, read by the header mark and by the wake path.
 *
 * Two sources answer different questions: `navigator.onLine` says whether the browser has a network at all (a machine that
 * slept reports false until something asks it again), and the socket says whether THIS page is still attached. Either alone
 * would let the header claim "live" while nothing can arrive, so both feed one value.
 */
export type ConnState = { network: boolean; socket: boolean };

/** Both halves: what "the connection survived" means, and what the wake banner asks. */
export const connOk = (s: ConnState): boolean => s.network && s.socket;

/**
 * The header's mark follows the SOCKET, not the pair.
 *
 * An open socket is proof the network works, so `navigator.onLine === false` beside a live socket is the browser being
 * wrong — and a red "offline" dot while events are visibly arriving is worse than no mark. `onLine` stays useful for the
 * wake decision, where "was it gone?" is the question and the socket has often already recovered.
 */
export const connLive = (s: ConnState): boolean => s.socket;

export function connTitle(s: ConnState): string {
  if (s.socket) return "live (websocket)";
  return s.network ? "reconnecting…" : "offline — no network connection";
}

/**
 * Does coming back to the tab earn the "loading timeline…" banner?
 *
 * A tab switch and a sleep recovery run the same catch-up, so the banner is the only thing that tells them apart — and on a
 * switch it is pure damage: it shifts the rows under whoever is reading, for a wait that had nothing wrong with it (#270).
 * What separates the two is the CONNECTION, which is the operator's own suggestion: a recovery loses it and takes a while to
 * get it back, a switch does not.
 *
 * `dropped` is the socket's own close while the tab was hidden, which no snapshot of the state can see — it can die and
 * reconnect before this is asked, leaving a state that looks continuous.
 */
export function wakeNeedsBanner(o: { now: ConnState; dropped: boolean }): boolean {
  return o.dropped || !connOk(o.now);
}

function readNetwork(): boolean {
  const n = (globalThis as { navigator?: { onLine?: boolean } }).navigator;
  return n?.onLine !== false;
}

const [network, setNetwork] = createSignal(readNetwork());
const [socket, setSocket] = createSignal(false);

export const connState = (): ConnState => ({ network: network(), socket: socket() });
export const connLiveNow = (): boolean => connLive(connState());
export const connTitleNow = (): string => connTitle(connState());

export function setSocketUp(up: boolean): void {
  if (socket() !== up) setSocket(up);
}

/**
 * Re-read the browser's own answer, and assign it.
 *
 * A sleeping machine does not reliably deliver `offline`/`online`, so a tab that wakes up reading the signal would get what
 * was true before the sleep. The wake path calls this BEFORE deciding what to show.
 */
export function refreshNetwork(): ConnState {
  const up = readNetwork();
  if (network() !== up) setNetwork(up);
  /**
   * The answer is built from `up`, not read back from the signal.
   *
   * A signal WRITE is not visible to a read in the same synchronous block, so `connState()` here would return the value from
   * BEFORE this call — MEASURED in the bundle smoke: the wake path asked "am I connected?" one line after assigning the answer
   * and was told yes, so a wake with no network stayed silent.
   */
  return { network: up, socket: socket() };
}

/** Keep the state following the browser. Returns its own stopper. */
export function watchNetwork(): () => void {
  if (typeof window === "undefined" || typeof window.addEventListener !== "function") return () => {};
  const on = () => setNetwork(true);
  const off = () => setNetwork(false);
  window.addEventListener("online", on);
  window.addEventListener("offline", off);
  return () => {
    window.removeEventListener("online", on);
    window.removeEventListener("offline", off);
  };
}
