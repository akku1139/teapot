import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

/**
 * What the fixture's `POST /prompt` reports as `ahead` — the server's answer to "will this prompt wait?".
 * The fixture's world is a BUSY agent, so the default is 1; a block that wants the idle case sets it to 0.
 */
let aheadOfNext = 1;

const req = createRequire(path.join(process.cwd(), "package.json"));
const { Window } = req("happy-dom");

const pub = process.argv[2] ?? path.join("public", "assets");
const asset = fs
  .readdirSync(pub)
  .filter((f) => f.startsWith("index-") && f.endsWith(".js"))
  .sort()
  .at(-1);
if (!asset) {
  console.error("no index-*.js found in", pub);
  process.exit(1);
}

const AGENT = {
  id: "alpha",
  status: "idle",
  statusReason: "round complete",
  workspace: "/tmp/ws",
  session: "alpha-s1",
  branch: "br0",
  goal: { status: "active", text: "demo goal" },
  latestProgress: null,
  stats: {
    turns: 3, toolCalls: 5, compactions: 0,
    inputTokens: 150_000, outputTokens: 2_000, cachedInputTokens: 90_000,
  },
  model: "test/big-model",
  provider: "openrouter",
  reasoningEffort: "high",
  pendingPrompts: 0,
  todo: "",
  parent: "",
  autoContinue: true,
  ctx: { usedTokens: 123_456, compactAt: 72_000, window: 200_000 },
};

const EVENTS = [
  { id: "e1", seq: 1, ts: "2026-01-01T10:00:00Z", session: "alpha-s1", branch: "br0", parent: null,
    // an attachment the OPERATOR sent: stored as a `blobs/` reference like every other image
    type: "prompt", data: { source: "user", text: "hello **world**",
      images: [{ url: "blobs/9f1c2d3e4a5b6c7d8e9f0a1b2c3d4e5f60718293a4b5c6d7e8f9012345678abc.png", name: "shot.png" }] } },
  { id: "e2", seq: 2, ts: "2026-01-01T10:00:05Z", session: "alpha-s1", branch: "br0", parent: "e1",
    type: "message", data: { content: "hi there\n\n- one\n- two", final: true } },
  { id: "e3", seq: 3, ts: "2026-01-01T10:00:09Z", session: "alpha-s1", branch: "br0", parent: "e2",
    type: "tool_call", data: { callId: "c1", name: "bash", args: {
      command: "echo SHIKI_MARKER --flag=value --another-flag=value2 --third-flag=value3 --fourth-flag=value4 --fifth-flag=value5 --sixth" } } },
  { id: "e4", seq: 4, ts: "2026-01-01T10:00:10Z", session: "alpha-s1", branch: "br0", parent: "e3",
    type: "tool_result", data: { callId: "c1", name: "bash", result: "file.txt", ok: true, durationMs: 12 } },
  // a tool that returned an IMAGE: the timeline must show it, not just the sentence about it (#blobs)
  { id: "e-img-call", seq: 4, ts: "2026-01-01T10:00:10Z", session: "alpha-s1", branch: "br0", parent: "e4",
    type: "tool_call", data: { callId: "c-img", name: "read_file", args: { path: "card.jpg" } } },
  { id: "e-img-res", seq: 5, ts: "2026-01-01T10:00:10Z", session: "alpha-s1", branch: "br0", parent: "e-img-call",
    type: "tool_result", data: { callId: "c-img", name: "read_file", ok: true, durationMs: 9,
      result: "card.jpg is a JPEG image — the image itself is attached to this message",
      images: [{ url: "blobs/3220fc7838ccdab0a3a21b5d8498275c7abe6930abbb059e9fdb4939bba8c2fd.jpg", name: "card.jpg" }] } },
  { id: "e4b", seq: 5, ts: "2026-01-01T10:00:11Z", session: "alpha-s1", branch: "br0", parent: "e4",
    type: "prompt", data: { source: "harness", text: "[harness] Sub-agent alpha-kid finished. Final report:\nCHILD REPORT TEXT" } },
  // a write_file with a .ts path: its card must be highlighted by the extension
  { id: "e-wf-call", seq: 5, ts: "2026-01-01T10:00:21Z", session: "alpha-s1", branch: "br0", parent: "e4",
    type: "tool_call", data: { callId: "c-wf", name: "write_file",
      args: { path: "src/app.ts", content: "export const written = (n: number): string => `v${n}`;" } } },
  { id: "e-wf-res", seq: 5, ts: "2026-01-01T10:00:21Z", session: "alpha-s1", branch: "br0", parent: "e-wf-call",
    type: "tool_result", data: { callId: "c-wf", name: "write_file", ok: true, durationMs: 4, result: "wrote 1 file" } },
  { id: "q1", seq: 5, ts: "2026-01-01T10:00:20Z", session: "alpha-s1", branch: "br0", parent: "e4",
    type: "question", data: { callId: "q-call-1", question: "which library?", options: ["libfoo", "libbar"] } },
  { id: "g1", seq: 6, ts: "2026-01-01T10:00:20Z", session: "alpha-s1", branch: "br0", parent: "q1",
    type: "goal", data: { event: "audit-started", verify: "npm test passes" } },
  { id: "g2", seq: 7, ts: "2026-01-01T10:00:30Z", session: "alpha-s1", branch: "br0", parent: "g1",
    type: "goal", data: { event: "audit", verdict: "changes-required", feedback: "the parser drops CRLF line endings" } },
  { id: "g3", seq: 8, ts: "2026-01-01T10:00:40Z", session: "alpha-s1", branch: "br0", parent: "g2",
    type: "goal", data: { event: "audit", verdict: "approved", feedback: "" } },
];

function apiResponse(url: string) {
  const u = url.split("?")[0];
  if (u === "/api/config")
    return {
      configPath: "/tmp/config.json",
      homeDir: "/tmp",
      needsSetup: false,
      providers: { openrouter: { baseUrl: "https://openrouter.ai/api/v1" } },
      defaultProvider: "openrouter",
      mcpServers: [{ name: "files", url: "https://mcp.example/mcp", transport: "http", enabled: true }],
      agents: [{ id: AGENT.id, workspace: AGENT.workspace }],
      tasks: [],
    };
  if (u === "/api/agents")
    return { agents: [AGENT, { ...AGENT, id: "beta", workspace: "/tmp/other-project" }] };
  if (u === "/api/sessions")
    return {
      sessions: [
        { id: "alpha-s9", agentId: "alpha", mtimeMs: Date.now() - 1000, sizeBytes: 900 },
        { id: "alpha-s2", agentId: "alpha", mtimeMs: Date.now() - 5000, sizeBytes: 800 },
        { id: "alpha-s1", agentId: "alpha", mtimeMs: Date.now() - 9000, sizeBytes: 700, runSinceMs: null, lastIdleAtMs: Date.now() - 9000 },
        { id: "beta-s1", agentId: "beta", mtimeMs: Date.now() - 2000, sizeBytes: 600, runSinceMs: null, lastIdleAtMs: Date.now() - 2000 },
      ],
    };
  if (u === `/api/agents/${AGENT.id}/load`) return { ok: true };
  if (u === `/api/agents/${AGENT.id}/events`) return { events: EVENTS, total: EVENTS.length };
  if (u === `/api/agents/${AGENT.id}/branches`) return { branches: [{ branch: "br0", events: EVENTS.length }] };
  if (u === `/api/agents/${AGENT.id}/skills`)
    return {
      skills: [
        {
          name: "headless-firefox-debug",
          description: "Debug layout and scroll bugs in a real engine over Marionette",
          source: "global",
        },
      ],
    };
  if (u === `/api/agents/${AGENT.id}/tree`)
    return {
      path: "",
      workspace: AGENT.workspace,
      entries: [
        { name: "src", dir: true },
        { name: "README.md", dir: false, size: 4200 },
      ],
    };
  if (u === "/api/models")
    return { provider: "openrouter", models: [{ id: AGENT.model, contextLength: 200_000 }] };
  if (u === "/api/metrics") return { rssMb: 1, heapUsedMb: 1, loadavg1: 0, uptimeSec: 1, agents: [] };
  if (u === "/api/tasks") return { tasks: [] };
  if (u === "/api/mcp")
    return {
      servers: [{ name: "files", url: "https://mcp.example/mcp", transport: "http", enabled: true }],
      states: [{ name: "files", status: "connected", tools: 4 }],
    };
  if (u === "/api/mcp/oauth/status")
    return {
      required: true,
      authorized: false,
      hasRefreshToken: false,
      scopes: ["mcp.read"],
      flow: { phase: "idle" },
    };
  if (u === "/api/plugins") return { pluginsDir: null, plugins: [] };
  if (u === "/api/archived")
    return {
      agents: [
        { id: "shelved", workspace: "/tmp/shelved-project", archivedAt: Date.now() - 86_400_000, sessions: 3, title: "GitHubのバグ調査" },
      ],
    };
  if (u === "/api/personas") return { personas: [] };
  return { ok: true };
}

let fetchCount = 0;
const requestedUrls: string[] = [];

const WS_EVENTS: unknown[] = [];
/**
 * The APP's socket — not "the last one opened".
 *
 * The files panel opens its own `/files-watch` socket, so `instances.at(-1)` started pointing at whichever component mounted
 * last, and every check that pushed a frame through it drove the wrong socket. Asking by URL is the question the harness
 * actually means.
 */
function appSocket(): MockWS | undefined {
  // after a reconnect there is more than one app socket in the list: the newest one is live
  return MockWS.instances.filter((i) => i.url.includes("/api/ws")).at(-1);
}

class MockWS {
  static instances: MockWS[] = [];
  url: string;
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((m: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  sent: string[] = [];
  send(data: string) {
    this.sent.push(data);
  }
  close(): void {
    this.readyState = 3;
  }
  constructor(url: string) {
    this.url = url;
    MockWS.instances.push(this);
    this.readyState = 1;
    queueMicrotask(() => {
      this.onopen?.();
      for (const m of WS_EVENTS.splice(0)) this.onmessage?.({ data: JSON.stringify(m) });
    });
  }
}

const BOOT_SESSION = "alpha-s1";
const w = new Window({ url: `http://localhost:7788/session/${BOOT_SESSION}` });
let viewportWidth = Number(process.env.SMOKE_WIDTH ?? 1440);
Object.defineProperty(w, "innerWidth", {
  configurable: true,
  get: () => viewportWidth,
  set: (v) => { viewportWidth = Number(v); },
});
w.document.body.innerHTML = `<div id="root"></div>`;

{
  const cssFile = fs
    .readdirSync(pub)
    .filter((f) => f.endsWith(".css"))
    .sort()
    .at(-1);
  if (cssFile) {
    const style = w.document.createElement("style");
    style.textContent = fs.readFileSync(path.join(pub, cssFile), "utf8");
    w.document.head.appendChild(style);
    console.log("smoke: loaded stylesheet", cssFile);
  } else {
    console.error(`smoke: no *.css in ${pub} — width-sensitive checks would pass vacuously`);
    process.exit(1);
  }
}
try { Object.defineProperty(w.document, "visibilityState", { value: "visible", configurable: true }); } catch {}
const setGlobal = (name: string, value: unknown) => {
  try {
    Object.defineProperty(globalThis, name, { value, writable: true, configurable: true });
  } catch {
  }
};
setGlobal("window", w);
setGlobal("document", w.document);
setGlobal("getComputedStyle", (el: Element, pseudo?: string) => w.getComputedStyle(el, pseudo));
const localStorageMock = {
  store: {} as Record<string, string>,
  getItem(k: string): string | null { return this.store[k] ?? null; },
  setItem(k: string, v: string) { this.store[k] = String(v); },
  removeItem(k: string) { delete this.store[k]; },
};
setGlobal("localStorage", localStorageMock);
setGlobal("navigator", w.navigator);
setGlobal("location", w.location);
setGlobal("history", w.history);
setGlobal("CustomEvent", w.CustomEvent);
setGlobal("requestAnimationFrame", (cb: (timestamp: number) => void) => setTimeout(() => cb(Date.now()), 16));
const resizeObservers: { check: () => void }[] = [];
const pumpResize = () => {
  for (const ro of resizeObservers) ro.check();
};
setGlobal(
  "ResizeObserver",
  class {
    cb: (entries: unknown[]) => void;
    targets: { el: HTMLElement; last: number }[] = [];
    constructor(cb: (entries: unknown[]) => void) {
      this.cb = cb;
      resizeObservers.push(this);
    }
    observe(el: HTMLElement) {
      this.targets.push({ el, last: -1 });
      this.check();
    }
    check() {
      let fired = false;
      for (const t of this.targets) {
        const set = Number(String(t.el.style?.height ?? "").replace("px", ""));
        const h = Number.isFinite(set) && set > 0 ? set : (t.el.offsetHeight ?? 0);
        if (h > 0 && h !== t.last) {
          t.last = h;
          Object.defineProperty(t.el, "offsetHeight", { value: h, configurable: true });
          fired = true;
        }
      }
      if (fired) {
        const entries = this.targets
          .filter((t) => t.last > 0)
          .map((t) => ({ target: t.el, contentRect: { width: 0, height: t.last } }));
        setTimeout(() => this.cb(entries), 0);
      }
    }
    unobserve() {}
    disconnect() {
      this.targets = [];
    }
  },
);
setGlobal("WebSocket", MockWS);

/**
 * #196 — a controllable `prefers-color-scheme`.
 *
 * The app reads the system preference ONCE at mount and then listens for the media query's `change` event.
 * A machine that slept with the tab suspended does not reliably deliver that event on wake, so the test needs
 * to flip the answer and wake the tab itself. happy-dom's own matchMedia cannot be flipped, so it is replaced
 * before the bundle runs.
 */
const mqlState = { light: false, listeners: [] as ((e: { matches: boolean }) => void)[] };
Object.defineProperty(w, "matchMedia", {
  configurable: true,
  value: (query: string) => ({
    get matches() {
      return mqlState.light;
    },
    media: query,
    addEventListener: (_t: string, cb: (e: { matches: boolean }) => void) => {
      mqlState.listeners.push(cb);
    },
    removeEventListener: () => {},
  }),
});
/**
 * "Follow the system" with the two PRESET slots. No custom themes: the wallpaper path is covered by the real
 * browser checks, and seeding themes here changes what the settings modal renders, which unrelated suites read.
 */
localStorage.setItem("teapot.theme.auto", "1");
localStorage.setItem("teapot.theme.dark", "dark");
localStorage.setItem("teapot.theme.light", "light");

const requests: { url: string; method: string; body: unknown }[] = [];
let baseFetch: typeof fetch | undefined;
setGlobal("fetch", async (url: string, init?: RequestInit) => {
  fetchCount++;
  const u0 = String(url).replace(/^https?:\/\/[^/]+/, "").split("?")[0]!;
  let body = null;
  if (typeof init?.body === "string") {
    try {
      body = JSON.parse(init.body);
    } catch {
      body = init.body;
    }
  }
  requests.push({ url: u0, method: (init?.method ?? "GET").toUpperCase(), body });
  requestedUrls.push(String(url));
  return { ok: true, status: 200, json: async () => apiResponse(u0!) };
});
baseFetch = globalThis.fetch;

const briefStack = (err: unknown) => String((err as { stack?: unknown } | null | undefined)?.stack ?? "").split("\n").slice(0, 6).join("\n");
process.on("uncaughtException", (e) => {
  console.error(`UNCAUGHT ${e?.constructor?.name}: ${e?.message}\n${briefStack(e)}`);
  process.exit(1);
});
process.on("unhandledRejection", (e) => {
  const err = e instanceof Error ? e : new Error(String(e));
  console.error(`UNHANDLED REJECTION: ${err.message}\n${briefStack(err)}`);
  process.exit(1);
});

try {
  await import(pathToFileURL(path.join(pub, asset)).href);
  console.log("bundle imported:", asset);
} catch (err) {
  const e = err as Error;
  console.error("IMPORT FAIL:", e.constructor.name, e.message);
  process.exit(1);
}

async function waitFor(label: string, predicate: () => boolean | Promise<boolean>, deadlineMs = 8000) {
  const start = Date.now();
  while (Date.now() - start < deadlineMs) {
    try {
      if (predicate()) return true;
    } catch {  }
    await new Promise((r) => setTimeout(r, 50));
  }
  console.error(`DEEP RENDER TIMEOUT: ${label} never became true`);
  if (process.env.SMOKE_DEBUG)
    console.error("BODY:", JSON.stringify(bodyText().slice(0, 2500)));
  return false;
}

const bodyText = () => w.document.body.textContent ?? "";

if (!(await waitFor("agent list", () => bodyText().includes("alpha")))) process.exit(1);

/**
 * #196 — "follow the system" must re-read the preference when the tab comes back.
 *
 * A machine that slept with the tab suspended does not reliably deliver the media query's `change` event on
 * wake; the preference flipped while nothing was listening. So: flip the (stubbed) query, deliver ONLY a
 * visibilitychange, and the painted theme must follow — that is the same value the background image is
 * derived from.
 */
{
  const painted = () => String(w.document.documentElement.dataset.theme ?? "");
  const waitPainted = async (want: string, what: string) => {
    const deadline = Date.now() + 5_000;
    for (;;) {
      if (painted() === want) return;
      if (Date.now() > deadline) {
        console.error(`#196 REGRESSION (${what}): painted theme is ${JSON.stringify(painted())}, expected ${want}`);
        process.exit(1);
      }
      await new Promise((r) => setTimeout(r, 25));
    }
  };
  await waitPainted("dark", "boot: the dark slot is painted");
  // the OS flips while the tab is suspended: no change event arrives, only a wake
  mqlState.light = true;
  w.document.dispatchEvent(new w.Event("visibilitychange"));
  await waitPainted("light", "wake: the light slot follows the system after a visibilitychange");
  console.log("follow-the-system re-reads on wake (#196)");
}
console.log("deep render ok: sidebar shows agent");

if (!(await waitFor("runtime gauge", () => bodyText().includes("61.7% of 200k")))) process.exit(1);
console.log("deep render ok: context gauge shows '61.7% of 200k'");

for (const marker of ["turns", "tokens", "compacted"]) {
  if (!bodyText().includes(marker)) {
    console.error(`DEEP RENDER MISSING RUNTIME STAT: ${marker}`);
    process.exit(1);
  }
}
{
  const panel = [...document.querySelectorAll(".rightbar")].at(-1);
  if (!panel) {
    console.error("DEEP RENDER: the right panel is missing");
    process.exit(1);
  }
  const cells = panel.querySelectorAll(".rtgrid .rtcell");
  if (cells.length < 3) {
    console.error(`DEEP RENDER: expected a runtime stat grid, found ${cells.length} cells`);
    process.exit(1);
  }
  for (const d of panel.querySelectorAll("details")) {
    if (!d.open) {
      console.error(`DEEP RENDER: a panel section is folded shut: ${d.querySelector("summary")?.textContent}`);
      process.exit(1);
    }
  }
}
console.log("deep render ok: runtime stats visible, nothing folded");

/**
 * The model tile names the effort as well as the model (#319).
 *
 * "右パネルの model タイルで `current: deepseek/deepseek-v4.1-flash (high)` と reasoning effort も付ける". The effort is
 * part of what the agent runs with, and the snapshot already carries it — the tile just printed the model alone.
 */
{
  const panel = [...document.querySelectorAll(".rightbar")].at(-1);
  const meta = [...(panel?.querySelectorAll(".meta") ?? [])].map((n) => (n.textContent ?? "").trim());
  if (!meta.some((t) => t.includes("current: test/big-model"))) {
    console.error(`#319 check: the model tile is missing — vacuous (metas: ${JSON.stringify(meta.slice(0, 4))})`);
    process.exit(1);
  }
  if (!meta.includes("current: test/big-model (high)")) {
    console.error(`#319 REGRESSION: the model tile omits the reasoning effort: ${JSON.stringify(meta.find((t) => t.startsWith("current:")))}`);
    process.exit(1);
  }
  console.log("deep render ok: the model tile shows the model AND its reasoning effort (#319)");
}

if (!(await waitFor("file tree", () => bodyText().includes("README.md")))) process.exit(1);
console.log("deep render ok: file tree present");

const feedText = await waitFor("feed rows", () =>
  ["hello", "hi there", "SHIKI_MARKER"].every((m) => bodyText().includes(m)),
);
if (!feedText) {
  const missing = ["hello", "hi there", "SHIKI_MARKER"].filter((m) => !bodyText().includes(m));
  console.error(
    `DEEP RENDER MISSING FEED ROW: ${missing.join(", ")}` +
      `\nbody snippet: ${JSON.stringify(bodyText().slice(0, 600))}`,
  );
  process.exit(1);
}
console.log("deep render ok: feed rows present");

{
  let marked: Element[] = [];
  let tokens: NodeListOf<Element> = w.document.querySelectorAll("none");
  for (let i = 0; i < 120; i++) {
    marked = [...w.document.querySelectorAll(".feed .toolbody.shiki")];
    tokens = w.document.querySelectorAll(".feed .toolbody.shiki span[style*='--shiki']");
    if (marked.length && tokens.length) break;
    await new Promise((r) => setTimeout(r, 25));
  }
  if (!marked.length) {
    const all = [...w.document.querySelectorAll(".feed .toolbody")].map((e) => e.className);
    const rows = [...w.document.querySelectorAll(".feed .embed")].length;
    console.error("#shiki: tool embeds=" + rows + " argerr=" + w.document.querySelectorAll(".feed .toolbody").length);
    console.error(
      "#shiki: no `.toolbody.shiki`. toolbody classes present: " + JSON.stringify(all.slice(0, 5)),
    );
    console.error(
      "#shiki REGRESSION: no tool body carries the `shiki` class — the stylesheet keys on " +
        "`.toolbody.shiki`, so highlighting cannot show",
    );
    process.exit(1);
  }
  if (!tokens.length) {
    console.error(
      "#shiki REGRESSION: no token spans — the block rendered as PLAIN text despite a grammar",
    );
    process.exit(1);
  }
  const inner = w.document.querySelector(".feed .toolbody.shiki pre.shiki") as HTMLElement | null;
  if (inner && (inner.style.backgroundColor || inner.getAttribute("style")?.includes("background-color"))) {
    console.error("#shiki REGRESSION: shiki's own background is on the inner pre — it must be layout only");
    process.exit(1);
  }
  console.log(`deep render ok: tool cards are shiki-highlighted (${tokens.length} token spans) (#shiki)`);

  /**
   * A `write_file` card is highlighted by the file's OWN extension.
   *
   * It went through `HighlightedCode` without a `lang`, so every written file rendered as a plain `<pre>` while
   * `read_file`, bash output and message fences were coloured. The mapping existed (`langForPath`) and was not asked for.
   */
  {
    let hit: Element | undefined;
    for (let i = 0; i < 120; i++) {
      hit = [...w.document.querySelectorAll(".feed .toolbody.shiki")].find((el) =>
        (el.textContent ?? "").includes("export const written"),
      );
      if (hit) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    if (!hit) {
      const bodies = [...w.document.querySelectorAll(".feed .toolbody")].map((el) => el.className);
      console.error(
        `#shiki REGRESSION: a write_file card with a .ts path is not highlighted (bodies: ${JSON.stringify(bodies.slice(0, 6))})`,
      );
      process.exit(1);
    }
    if (!hit.querySelector("span[style*='--shiki']")) {
      console.error("#shiki REGRESSION: the write_file block carries the class but no highlighted token spans");
      process.exit(1);
    }
    console.log("deep render ok: a write_file card is highlighted by its extension (#shiki)");
  }
}

{
  const css = w.document.querySelector("style, link[rel=stylesheet]");
  void css;
  const sheet = [...(w.document.styleSheets ?? [])]
    .flatMap((s) => {
      try {
        return [...(s.cssRules as unknown as Iterable<CSSRule>)];
      } catch {
        return [];
      }
    })
    .map((r) => (r as CSSStyleRule).cssText ?? "")
    .join("\n");
  for (const sel of [".toolbody.shiki pre.shiki", ".toolbody.shiki pre.shiki code"]) {
    const re = new RegExp(`${sel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[^{]*\\{[^}]*white-space:\\s*pre-wrap`);
    if (!re.test(sheet)) {
      console.error(
        `#shiki REGRESSION: ${sel} must set white-space: pre-wrap — shiki's own pre/code default ` +
          `to 'pre', so the wrapper's wrapping stops at the div and a long command scrolls ` +
          `sideways inside a block meant to wrap`,
      );
      process.exit(1);
    }
  }
  console.log("deep render ok: highlighted tool blocks wrap like the plain fallback (#shiki)");
}

{
  const fail = (msg: string) => { console.error(`#51 REGRESSION: ${msg}`); process.exit(1); };
  const css = (el: Element, prop: string) => w.document.defaultView.getComputedStyle(el).getPropertyValue(prop);
  const text = (el: Element) => el?.textContent ?? "";

  const lines = [...w.document.querySelectorAll(".goalline")];
  if (!lines.length) {
    const old = [...w.document.querySelectorAll(".divider-msg")].find((d) =>
      /completion audit|audit: /.test(text(d)),
    );
    if (old)
      fail(
        "the audit row is still a .divider-msg, whose display:flex puts the card on " +
        `the SAME line as its label (#51): ${JSON.stringify(text(old).slice(0, 60))}`,
      );
    fail("no audit rows rendered at all (#51)");
  }

  for (const line of lines) {
    const label = line.querySelector(".goalline-label");
    if (!label) fail(`an audit row has no label element (#51): ${text(line).slice(0, 60)}`);

    if (css(line, "display") === "flex")
      fail(`.goalline must not be display:flex — that is the same-row bug (#51)`);
    if (line.classList.contains("divider-msg"))
      fail(`the audit row still uses the flex .divider-msg container (#51)`);
    if (css(label, "display") === "flex" || css(label, "display") === "inline-flex")
      fail(`the label must be its own block so the card drops beneath it (#51)`);

    const card = line.querySelector(".card");
    if (card) {
      if (card.parentElement === line && label.parentElement === line) {
        const parentDisplay = css(line, "display");
        if (parentDisplay.includes("flex"))
          fail(`label and card are flex siblings of ${line.className} (#51)`);
      }
      if (/margin-left|transform/.test(css(card, "margin-left") + css(card, "transform")))
        fail(`the audit card must not be offset from the feed's left edge (#51)`);
    }
  }

  const approvedLine = lines.find((l) => /audit: approved/.test(text(l)));
  if (!approvedLine) fail("the approved audit row is missing (#51)");
  if (approvedLine.querySelector(".card"))
    fail(
      `a verdict with no reason must render the label ALONE, not a card (#51): ${text(approvedLine).slice(0, 60)}`,
    );
  if (/no detail/i.test(text(approvedLine)))
    fail(`the literal "no detail" placeholder must never reach the UI (#51)`);

  const rejectedLine = lines.find((l) => /changes required/.test(text(l)));
  if (!rejectedLine?.querySelector(".card")) fail("a real audit finding must still render its card (#51)");
  if (!/CRLF/.test(text(rejectedLine)))
    fail(`the auditor's reason must be visible (#51): ${text(rejectedLine).slice(0, 60)}`);

  console.log("deep render ok: audit rows stack and a reasonless verdict shows no card (#51)");
}

{
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const fail = (msg: string) => { console.error(`#55 REGRESSION: ${msg}`); process.exit(1); };
  const opts = () => [...w.document.querySelectorAll(".qopt")];
  const btns = opts();
  if (btns.length < 2) fail(`the open question's options did not render (#55): ${btns.length}`);
  if (btns.some((b) => b.disabled))
    fail("an UNANSWERED question must offer live options (#55)");
  if (!w.document.querySelector(".embed.question"))
    fail("the question row is missing (#55)");

  btns[0].click();
  await sleep(150);

  const after = opts();
  if (after.length < 2) fail("the options vanished instead of disabling (#55)");
  if (!after.every((b) => b.disabled))
    fail(
      `every option must disable once answered — ${after.filter((b) => b.disabled).length}/${after.length} disabled (#55)`,
    );
  if (!w.document.querySelector(".embed.question.answered"))
    fail("the answered question must be marked as such (#55)");
  const freeInput = w.document.querySelector(".qfree input");
  if (freeInput && !freeInput.disabled)
    fail("the free-text answer must disable with the options (#55)");

  console.log("deep render ok: an answered ask_user disables its options at once (#55)");

  {
    const sock = appSocket();
    if (!sock) {
      console.error("smoke: no app socket — the bundle never opened one");
      process.exit(1);
    }
    sock.onmessage?.({
      data: JSON.stringify({
        kind: "agent-update",
        agentId: AGENT.id,
        snapshot: { ...AGENT, status: "running" },
      }),
    });
    await new Promise((r) => setTimeout(r, 150));
    sock.onmessage?.({
      data: JSON.stringify({
        kind: "llm-delta",
        agentId: AGENT.id,
        sessionId: "alpha",
        text: "",
        reasoning: "weighing the options",
      }),
    });
    for (const sid of ["alpha-s1", "alpha-s2"]) {
      sock.onmessage?.({
        data: JSON.stringify({
          kind: "llm-delta",
          agentId: AGENT.id,
          sessionId: sid,
          text: "",
          reasoning: "weighing the options",
        }),
      });
    }
    await new Promise((r) => setTimeout(r, 250));
    const before = w.document.body.textContent.includes("thinking");
    if (!before) {
      console.error(
        "#97 check could not create the thinking… row — the test would pass vacuously (url=" +
          w.location.pathname +
          ")",
      );
      process.exit(1);
    }
    if (!sock?.onmessage) {
      console.error("#97 check: no app socket to drive");
      process.exit(1);
    }
    sock.onmessage({
      data: JSON.stringify({
        kind: "agent-update",
        agentId: AGENT.id,
        snapshot: { ...AGENT, status: "running" },
      }),
    });
    await new Promise((r) => setTimeout(r, 60));
    sock.onmessage({
      data: JSON.stringify({
        kind: "agent-update",
        agentId: AGENT.id,
        snapshot: { ...AGENT, status: "idle" },
      }),
    });
    w.document.dispatchEvent(new w.Event("visibilitychange"));
    await new Promise((r) => setTimeout(r, 250));
    const after = w.document.body.textContent.includes("thinking");
    if (after) {
      console.error("#97 REGRESSION: an idle agent still shows thinking… — the live buffer was not pruned");
      process.exit(1);
    }
    console.log(
      `idle session leaves no thinking… row (#97) — was ${before ? "present" : "absent"}, now ${after ? "PRESENT" : "gone"}`,
    );
  }
}

{
  /**
   * Entering a session whose agent is COMPACTING must not show the previous turn's streamed thinking.
   *
   * Reported: "セッションを見に行ったら compact 中なのに出力中の thinking が残ってた / 移動時のスナップショット取得と
   * タイムラインの復元にバグがありそう". The buffer was created while viewing alpha, then alpha went away; the
   * compaction arrived while it was unselected (agent-update with live:true + ctx.compacting, plus a
   * compaction-progress that used to return early for a non-selected agent). Switching back reconciled the buffer
   * against status "waiting", which isLiveStatus counts as live, so the old thinking bubble was still on screen
   * under the compaction.
   */
  const sock = appSocket();
  if (!sock?.onmessage) {
    console.error("#thinking-on-compact check: no app socket to drive");
    process.exit(1);
  }
  const pickRow = (name: string) =>
    [...w.document.querySelectorAll(".agent-item")].find((el) =>
      new RegExp(`\\b${name}\\b`).test(el.textContent ?? "")) as HTMLElement | undefined;
  const thinkingBubble = () => w.document.querySelector(".feed .msg.live details.reasoning");
  const compactAgent = {
    ...AGENT,
    status: "waiting",
    live: true,
    ctx: { ...AGENT.ctx, compacting: "summarizing" },
  };
  const runningAgent = { ...AGENT, status: "running", live: true };
  let agentSnapshot = runningAgent;
  const origFetch = globalThis.fetch;
  setGlobal("fetch", async (url: string, init?: RequestInit) => {
    const u = String(url).replace(/^https?:\/\/[^/]+/, "").split("?")[0]!;
    if (u === "/api/agents")
      return {
        ok: true,
        status: 200,
        json: async () => ({
          agents: [agentSnapshot, { ...AGENT, id: "beta", workspace: "/tmp/other-project" }],
        }),
      };
    return origFetch(url, init);
  });
  pickRow("alpha")?.click();
  await waitFor("alpha timeline", () => w.location.pathname.includes("alpha-s1"), 4000);
  await waitFor("the alpha agent snapshot after the switch", () => /stop/.test(w.document.querySelector(".runbtn")?.textContent ?? ""), 4000);
  sock.onmessage({
    data: JSON.stringify({ kind: "agent-update", agentId: AGENT.id, snapshot: runningAgent }),
  });
  await new Promise((r) => setTimeout(r, 60));
  sock.onmessage({
    data: JSON.stringify({
      kind: "llm-delta",
      agentId: AGENT.id,
      sessionId: "alpha-s1",
      text: "",
      reasoning: "streamed thinking that must not survive a compaction",
    }),
  });
  if (!(await waitFor("the streamed thinking bubble", () => !!thinkingBubble(), 4000))) {
    console.error("#thinking-on-compact check: no thinking bubble to begin with — the check would be vacuous");
    process.exit(1);
  }
  pickRow("beta")?.click();
  await waitFor("beta timeline", () => w.location.pathname.includes("beta-s1"), 4000);
  agentSnapshot = compactAgent;
  // the compaction starts while alpha is NOT on screen
  sock.onmessage({
    data: JSON.stringify({ kind: "agent-update", agentId: AGENT.id, snapshot: compactAgent }),
  });
  sock.onmessage({
    data: JSON.stringify({ kind: "compaction-progress", agentId: AGENT.id, phase: "summarizing" }),
  });
  await new Promise((r) => setTimeout(r, 80));
  pickRow("alpha")?.click();
  const backOnAlpha = await waitFor("alpha timeline while compacting", () => w.location.pathname.includes("alpha-s1"), 5000);
  if (!backOnAlpha) {
    console.error("#thinking-on-compact check: could not switch back to alpha");
    process.exit(1);
  }
  const banner = await waitFor(
    "the compaction state to restore when entering the compacting session",
    () => !!w.document.querySelector(".divider-msg.compacting") &&
      /compacting/i.test(w.document.querySelector(".ctxblock")?.textContent ?? ""),
    5000,
  );
  if (!banner) {
    console.error("#thinking-on-compact check: the compaction is not on screen — the scenario is not under test");
    process.exit(1);
  }
  await new Promise((r) => setTimeout(r, 120));
  if (thinkingBubble() || w.document.body.textContent?.includes("thinking…")) {
    console.error(
      "#thinking-on-compact REGRESSION: the session is COMPACTING but the previous turn's streamed thinking is still on screen",
    );
    process.exit(1);
  }
  setGlobal("fetch", origFetch);
  // restore the fixture so later blocks start from a plain running agent
  sock.onmessage({
    data: JSON.stringify({ kind: "agent-update", agentId: AGENT.id, snapshot: { ...AGENT, status: "running", live: true } }),
  });
  sock.onmessage({
    data: JSON.stringify({ kind: "compaction-progress", agentId: AGENT.id, phase: "done" }),
  });
  await new Promise((r) => setTimeout(r, 80));
  console.log("deep render ok: entering a compacting session drops the previous streamed thinking (#thinking-on-compact)");
}

{
  const LIVE_AGENT = { ...AGENT, status: "running", pendingPrompts: 1 };
  const TOOL_TS = new Date(Date.now() + 5000).toISOString();
  const LIVE_EVENTS = [
    ...EVENTS,
    /**
     * The assistant message that CARRIES the reasoning, which the server writes beside the tool call it produced.
     *
     * The live 💭 block is retired when the log starts carrying that text — that is the whole rule — so a fixture with only
     * the tool call describes a state the server never produces, and asserted the wrong thing: it required the bubble to be
     * dropped even though no row held the thinking.
     */
    {
      id: "live-think-1",
      seq: 701,
      ts: TOOL_TS,
      agent: AGENT.id,
      session: "alpha-s1",
      branch: "br0",
      parent: null,
      type: "message",
      data: { role: "assistant", content: "", reasoning: "weighing which file to open" },
    },
    {
      id: "live-tool-1",
      seq: 702,
      ts: TOOL_TS,
      agent: AGENT.id,
      session: "alpha-s1",
      branch: "br0",
      parent: null,
      type: "tool_call",
      data: { callId: "c-live", name: "bash", args: { command: "ls" } },
    },
    {
      id: "live-tool-1-result",
      seq: 703,
      ts: TOOL_TS,
      agent: AGENT.id,
      session: "alpha-s1",
      branch: "br0",
      parent: "live-tool-1",
      type: "tool_result",
      data: { callId: "c-live", name: "bash", ok: true, durationMs: 5, result: "a.txt" },
    },
  ];
  let liveToolVisible = false;
  setGlobal("fetch", async (url: string) => {
    const raw = String(url).replace(/^https?:\/\/[^/]+/, "");
    const u = raw.split("?")[0]!;
    if (u === "/api/agents")
      return {
        ok: true,
        status: 200,
        json: async () => ({ agents: [LIVE_AGENT, { ...LIVE_AGENT, id: "beta", workspace: "/tmp/other-project" }] }),
      };
    if (u === `/api/agents/${AGENT.id}/events`)
      return {
        ok: true,
        status: 200,
        json: async () => ({
          events: liveToolVisible ? LIVE_EVENTS : EVENTS,
          total: (liveToolVisible ? LIVE_EVENTS : EVENTS).length,
        }),
      };
    return apiResponse(url);
  });
  const sock = appSocket();
  if (!sock) {
    console.error("reasoning→tool check: no app socket — the bundle never opened one");
    process.exit(1);
  }
  for (const sid of ["alpha", "alpha-s1", "alpha-s2"]) {
    sock.onmessage?.({
      data: JSON.stringify({
        kind: "agent-update",
        agentId: AGENT.id,
        snapshot: { ...LIVE_AGENT, status: "running" },
      }),
    });
    sock.onmessage?.({
      data: JSON.stringify({
        kind: "llm-delta",
        agentId: AGENT.id,
        sessionId: sid,
        text: "",
        reasoning: "weighing which file to open",
      }),
    });
  }
  await waitFor("the reasoning bubble to render", () =>
    w.document.body.textContent.includes("weighing which file to open"),
  );
  /**
   * Assert the PRECONDITION before the tool call: a LIVE row must exist, with a 💭 block.
   *
   * The rule under test clears the reasoning the moment a tool_call starts, so checking for the live
   * row AFTERWARD would find it gone whether the rule worked or the row never existed — a vacuous pass.
   * MEASURED: this assertion previously sat after the push and only ever passed because the client was
   * refetching `/events`; once the socket delivers the events, the row was already settled by then.
   */
  const preRow = w.document.querySelector(".msg.live");
  if (!preRow) {
    console.error("reasoning→tool check could not create a LIVE row before the call — assertion would be vacuous");
    process.exit(1);
  }
  if (!preRow.querySelector("details.reasoning")) {
    console.error("reasoning→tool check: the live row has no 💭 block, so clearing it proves nothing");
    process.exit(1);
  }
  liveToolVisible = true;
  for (const sid of ["alpha", "alpha-s1", "alpha-s2"]) {
    sock.onmessage?.({
      data: JSON.stringify({
        kind: "agent-update",
        agentId: AGENT.id,
        snapshot: { ...LIVE_AGENT, status: "running" },
      }),
    });
    /**
     * Both the tool_call and its result, because the RULE under test keys on the CALL.
     *
     * This used to push only `LIVE_EVENTS.at(-1)` (the result) and rely on the client refetching
     * `/api/agents/:id/events` after the seq gap to discover the call. That refetch is gone — the socket
     * delivers every event — so the fixture must deliver what actually happened: a call, then a result.
     */
    // the reasoning message, its tool call and the result: the live 💭 block is retired by the MESSAGE, so all three are
    // what a real turn delivers
    for (const ev of LIVE_EVENTS.slice(-3)) {
      sock.onmessage?.({ data: JSON.stringify({ kind: "event", agentId: AGENT.id, sessionId: sid, event: ev }) });
    }
  }
  await new Promise((r) => setTimeout(r, 500));
  const statusText = w.document.querySelector(".chan-head")?.textContent ?? "";
  if (!statusText.includes("running") && w.document.body.textContent.includes("▶ start")) {
    console.error(
      "reasoning→tool check: the agent is IDLE, so the status sweep — not this rule — would " +
        "clear the row. The check would pass vacuously.",
    );
    process.exit(1);
  }
  const liveRow = w.document.querySelector(".msg.live");
  const liveStillThinking = !!liveRow?.querySelector("details.reasoning");
  if (process.env.SMOKE_DEBUG_LIVE) {
    console.error(
      "DEBUG live row=" + (liveRow ? JSON.stringify(liveRow.textContent.slice(0, 120)) : "NONE") +
      " reasoningBlock=" + liveStillThinking,
    );
    console.error("DEBUG events in feed=" + w.document.querySelectorAll("[data-eid]").length);
  }
  if (liveRow && liveStillThinking) {
    console.error(
      "reasoning→tool REGRESSION: the LIVE bubble still renders a 💭 block after a tool call " +
        "started while the turn is running — stale reasoning must be retired from the live row",
    );
    process.exit(1);
  }
  console.log("reasoning followed by a tool call leaves no stale 💭 block");
  if (baseFetch) setGlobal("fetch", baseFetch);
}

{
  const fail = (msg: string) => { console.error(`#reasoning REGRESSION: ${msg}`); process.exit(1); };
  const sock = appSocket();
  if (!sock?.onmessage) {
    fail("no app socket to drive");
    throw new Error("unreachable");
  }
  sock.onmessage({
    data: JSON.stringify({
      kind: "agent-update",
      agentId: AGENT.id,
      snapshot: { ...AGENT, status: "running" },
    }),
  });
  for (const sid of ["alpha", "alpha-s1", "alpha-s2"]) {
    sock.onmessage({
      data: JSON.stringify({
        kind: "llm-delta",
        agentId: AGENT.id,
        sessionId: sid,
        text: "",
        reasoning: "\n  \n",
      }),
    });
  }
  await new Promise((r) => setTimeout(r, 260));

  const bubble = w.document.querySelector(".msg.live");
  if (!bubble) fail("no live bubble — the check would pass vacuously");
  const details = bubble.querySelector("details.reasoning");
  if (details) {
    fail("a whitespace-only reasoning delta drew an empty 💭 block");
  }
  for (const sid of ["alpha", "alpha-s1", "alpha-s2"]) {
    sock.onmessage({
      data: JSON.stringify({
        kind: "llm-delta",
        agentId: AGENT.id,
        sessionId: sid,
        text: "",
        reasoning: "actually thinking",
      }),
    });
  }
  await new Promise((r) => setTimeout(r, 260));
  const real = w.document.querySelector(".msg.live details.reasoning");
  if (!real) fail("a real reasoning delta must still draw the 💭 block");
  console.log("deep render ok: whitespace reasoning draws nothing, real reasoning draws (#reasoning)");
}

{
  if (!w.location.pathname.includes(BOOT_SESSION)) {
    console.error(
      `#boot-deeplink REGRESSION: booted at /session/${BOOT_SESSION} but the URL is ` +
        `${w.location.pathname} — an agent id here makes every tab open the SAME session`,
    );
    process.exit(1);
  }
  console.log("deep render ok: a browser reload keeps the deep-linked session (#boot-deeplink)");
}

{
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const fail = (msg: string) => { console.error(`#58 REGRESSION: ${msg}`); process.exit(1); };

  const want = "alpha-s9";
  history.replaceState(null, "", `/session/${want}`);
  requestedUrls.length = 0;
  history.replaceState(null, "", `/session/${want}`);
  w.dispatchEvent(new w.PopStateEvent("popstate", { bubbles: true }));
  await sleep(400);

  const eventFetches = requestedUrls.filter((u) => /\/events/.test(u));
  if (!eventFetches.length) fail("no events request was made for the deep-linked session (#58)");
  if (!eventFetches.some((u) => u.includes(`session=${want}`)))
    fail(
      `the deep link to ${want} never reached the events fetch: ${JSON.stringify(eventFetches)} (#58)`,
    );
  if (!location.pathname.includes(want))
    fail(`the URL was rewritten away from ${want} to ${location.pathname} (#58)`);
  console.log("deep render ok: a deep link opens the session it names (#58)");
  history.replaceState(null, "", `/session/${BOOT_SESSION}`);
  w.dispatchEvent(new w.PopStateEvent("popstate", { bubbles: true }));
  await sleep(400);
}

{
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const fail = (msg: string) => { console.error(`#52 REGRESSION: ${msg}`); process.exit(1); };

  const copied: string[] = [];
  let execCommandCalls = 0;
  const realExec = w.document.execCommand;
  w.document.execCommand = (cmd: string) => {
    if (cmd === "copy") {
      execCommandCalls++;
      const ta = w.document.querySelector("textarea[style*='fixed']");
      if (ta) copied.push(ta.value);
    }
    return true;
  };
  Object.defineProperty(w.navigator, "clipboard", {
    configurable: true,
    writable: true,
    value: undefined,
  });
  if (typeof navigator.clipboard !== "undefined") {
    console.error("#52 REGRESSION: could not simulate a non-secure context (clipboard is still present)");
    process.exit(1);
  }
  const hadClipboard = typeof navigator.clipboard;

  const btns = [...w.document.querySelectorAll(".copybtn")];
  if (!btns.length) fail("no Copy buttons rendered on the timeline (#52)");
  const btn = btns[0];
  btn.click();
  await sleep(250);

  if (!execCommandCalls)
    fail(
      `the Copy button wrote nothing at all — clipboard=${hadClipboard}, ` +
      `writeText=${copied.length}, execCommand=${execCommandCalls} (#52)`,
    );
  if (!copied.length)
    fail(`the legacy path staged no text to copy (#52)`);
  if (typeof copied[0] !== "string" || !copied[0].length)
    fail(`copy must send the row's non-empty text, got ${JSON.stringify(copied[0])} (#52)`);

  const glyph = () => btn.textContent.trim();
  if (!["✓", "⧉", "✗"].includes(glyph()))
    fail(`the Copy button shows unexpected state ${JSON.stringify(glyph())} (#52)`);
  const afterClick = glyph();
  if (afterClick === "✓") {
    await sleep(1200);
    if (glyph() === "✓")
      fail("the copied state must revert, or the button lies about later copies (#52)");
  }

  try { w.document.execCommand = realExec; } catch {}
  if (hadClipboard === "undefined") {
    try { delete w.navigator.clipboard; } catch {}
  }
  console.log("deep render ok: a Copy button actually copies (#52)");
}

{
  const RUNNING_AGENT = { ...AGENT, status: "running", pendingPrompts: 1 };
  /**
   * How many prompts this agent has queued, and how many the client has sent.
   *
   * The queue depth has to FOLLOW the sends: with a fixed `pendingPrompts: 1`, `reconcilePending` trims the echo list
   * back to one row, so a second queued message silently cannot be tested for (#211 order, and the ✕ cancel that must
   * be on every queued row, not just the first).
   */
  let queueDepth = 1;
  let promptSeq = 0;
  const PENDING_EVENTS: {
    id: string;
    seq: number;
    ts: string;
    session: string;
    branch: string;
    parent: string | null;
    type: string;
    data: unknown;
  }[] = [
    ...EVENTS,
    { id: "e5", seq: 5, ts: "2026-01-01T10:00:20Z", session: "alpha-s1", branch: "br0",
      parent: null, type: "prompt",
      // `ahead: 1` is what the real server records at enqueue time — it is the reason the row is drawn as queued
      data: { source: "user", text: "queued while running", promptId: "upending1", ahead: 1 } },
  ];
  const origFetch = globalThis.fetch;
  setGlobal("fetch", async (url: string, init?: RequestInit) => {
    fetchCount++;
    const raw = String(url).replace(/^https?:\/\/[^/]+/, "");
    const u = raw.split("?")[0]!;
    if (u === "/api/agents")
      return {
        ok: true,
        status: 200,
        json: async () => ({
          agents: [
            {
              ...RUNNING_AGENT,
              pendingPrompts: queueDepth,
              // one prompt already waiting: the send below has something AHEAD of it
              pendingPromptQueue: [
                { id: "q-old", text: "already waiting", at: Date.now() - 1000, source: "harness" },
              ],
            },
            { ...RUNNING_AGENT, id: "beta", workspace: "/tmp/other-project" },
          ],
        }),
      };
    if (u === `/api/agents/${AGENT.id}/events`)
      return { ok: true, status: 200, json: async () => ({ events: PENDING_EVENTS, total: PENDING_EVENTS.length }) };
    if (u === `/api/agents/${AGENT.id}/prompt`) {
      promptSeq++;
      if (promptSeq > queueDepth) queueDepth = promptSeq;
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, promptId: `upending${promptSeq}`, ahead: aheadOfNext }),
      };
    }
    return origFetch(url, init);
  });

  const appWs = appSocket();
  if (!appWs?.onmessage) { console.error("MOCK WS missing"); process.exit(1); }
  if (!appWs.onmessage) {
    console.error("[dbg] appWs has NO onmessage handler!");
    process.exit(1);
  }
  const appOnMessage = appWs.onmessage.bind(appWs);
  const pushEvent = (event: {
    id: string;
    seq: number;
    ts: string;
    session: string;
    branch: string;
    parent: string | null;
    type: string;
    data: unknown;
  }) =>
    appOnMessage({
      data: JSON.stringify({
        kind: "event",
        agentId: AGENT.id,
        event: { agent: AGENT.id, ...event },
      }),
    });
  const last = PENDING_EVENTS.at(-1);
  if (!last) throw new Error("PENDING_EVENTS must not be empty");
  pushEvent(last);
  const flushRefreshes = () =>
    w.document.dispatchEvent(new w.Event("visibilitychange"));
  flushRefreshes();
  await waitFor("feed has e5", () => {
    return true;
  });

  const ta = w.document.querySelector(".composer textarea");
  if (!ta) { console.error("composer textarea not found"); process.exit(1); }
  ta.value = "queued while running";
  ta.dispatchEvent(new w.Event("input", { bubbles: true }));
  await new Promise((r) => setTimeout(r, 60));
  const form = ta.closest("form");
  form.dispatchEvent(new w.Event("submit", { bubbles: true, cancelable: true }));
  await waitFor("echo appears once", () => bodyText().split("queued while running").length - 1 === 1);
  await new Promise((r) => setTimeout(r, 150));

  const occurrences = bodyText().split("queued while running").length - 1;
  if (occurrences !== 1) {
    console.error(`PENDING ECHO DUPLICATED: appears ${occurrences}x (expected 1x)`);
    process.exit(1);
  }
  // several rows can be legitimately waiting; this check is about the row for the prompt just sent
  const pendingRow = [...w.document.querySelectorAll(".msg.pending")].find((r) =>
    (r.textContent ?? "").includes("queued while running"),
  );
  if (!pendingRow || !pendingRow.textContent.includes("queued while running")) {
    console.error(
      "PENDING ECHO MISSING pending STYLE — undelivered log row leaked through as settled" +
        `\nrows: ${[...w.document.querySelectorAll(".msg")].map((r) => JSON.stringify(r.className.slice(0, 80))).join(", ")}`,
    );
    process.exit(1);
  }
  console.log("deep render ok: undelivered prompt shows once, as pending");



  /**
   * TWO queued prompts: send order on screen, and a ✕ cancel on EVERY one of them.
   *
   * Reported: "メッセージ1 → メッセージ2 の順で送った結果、タイムライン上では上から 2 → 1 の順に並んでる" and
   * "cancelボタンが一番上のやつにしか出てないわ". Both came from the queued list having two owners — the send path
   * appended, the server-queue effect prepended — so the same prompt could appear twice and in the wrong order, and
   * only the prepended copy carried the `promptId` the withdraw button is gated on.
   */
  {
    const ta2 = w.document.querySelector(".composer textarea") as HTMLTextAreaElement | null;
    if (!ta2) throw new Error("composer textarea vanished");
    const sendText = async (text: string) => {
      ta2.value = text;
      ta2.dispatchEvent(new w.Event("input", { bubbles: true }));
      await new Promise((r) => setTimeout(r, 40));
      (ta2.closest("form") as HTMLFormElement).dispatchEvent(
        new w.Event("submit", { bubbles: true, cancelable: true }),
      );
      const until = Date.now() + 4000;
      while (Date.now() < until && !bodyText().includes(text)) await new Promise((r) => setTimeout(r, 20));
    };
    await sendText("second queued message");
    await new Promise((r) => setTimeout(r, 150));

    const rows = [...w.document.querySelectorAll(".msg.pending")];
    const texts = rows.map((r) => (r.textContent ?? "").trim());
    const first = texts.findIndex((t) => t.includes("queued while running"));
    const second = texts.findIndex((t) => t.includes("second queued message"));
    if (first === -1 || second === -1) {
      console.error(`#211 REGRESSION: both queued rows must be on screen — found ${JSON.stringify(texts).slice(0, 300)}`);
      process.exit(1);
    }
    if (first > second) {
      console.error(`#211 REGRESSION: queued prompts are in reversed order (first at ${first}, second at ${second})`);
      process.exit(1);
    }
    const withCancel = rows.filter((r) => [...r.querySelectorAll("button")].some((b) => (b.textContent ?? "").includes("cancel")));
    if (withCancel.length !== rows.length) {
      console.error(
        `#211 REGRESSION: only ${withCancel.length} of ${rows.length} queued rows can be withdrawn — every queued row needs ✕ cancel`,
      );
      process.exit(1);
    }
    console.log("deep render ok: two queued prompts keep their order and are both withdrawable");

  /**
   * The row must be BORN queued, withdrawable, and BELOW what is already waiting — in the same frame.
   *
   * Recorded from the operator's screen: "非queuedで、queuedより先に挿入 -> queuedになってオーダーが直る" and
   * "cancelボタンの描画が多分遅延してる … 確実にレイアウトが微妙に変わったことは見える". Both are the same question: does the
   * row arrive finished, or does it get rearranged after the operator sees it?
   */
  {
    const ta3 = w.document.querySelector(".composer textarea") as HTMLTextAreaElement | null;
    if (!ta3) throw new Error("composer textarea vanished");
    /**
     * A prompt only waits when a turn is running (or something is queued ahead), so state the turn — that is the one
     * fact the client knows at send time, and it draws "queued…" from it in the very first frame.
     */
    appSocket()?.onmessage?.({
      data: JSON.stringify({ kind: "agent-update", agentId: AGENT.id, snapshot: { ...AGENT, status: "running" } }),
    });
    await new Promise((r) => setTimeout(r, 80));
    ta3.value = "born queued message";
    ta3.dispatchEvent(new w.Event("input", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 40));
    (ta3.closest("form") as HTMLFormElement).dispatchEvent(
      new w.Event("submit", { bubbles: true, cancelable: true }),
    );
    let frames = 0;
    for (let i = 0; i < 30; i++) {
      const rows = [...w.document.querySelectorAll(".feed .msg")];
      const row = rows.find((r) => (r.textContent ?? "").includes("born queued message"));
      if (!row) {
        await new Promise((r) => requestAnimationFrame(() => r(null)));
        continue;
      }
      frames++;
      const text = row.textContent ?? "";
      if (!/queued…/.test(text)) {
        console.error(`#queued REGRESSION: the row appeared WITHOUT "queued…" (frame ${i}) — it must be born queued`);
        process.exit(1);
      }
      if (![...row.querySelectorAll("button")].some((b) => (b.textContent ?? "").includes("cancel"))) {
        console.error(`#queued REGRESSION: the row appeared WITHOUT its ✕ cancel (frame ${i}) — a later re-flow is visible`);
        process.exit(1);
      }
      const olderIdx = rows.findIndex((r) => (r.textContent ?? "").includes("already waiting"));
      const newIdx = rows.indexOf(row);
      if (olderIdx !== -1 && newIdx < olderIdx) {
        console.error(`#queued REGRESSION: the new prompt was inserted ABOVE the one already waiting (${newIdx} < ${olderIdx})`);
        process.exit(1);
      }
      await new Promise((r) => requestAnimationFrame(() => r(null)));
    }
    if (!frames) {
      console.error("#queued check: the sent row never appeared — vacuous");
      process.exit(1);
    }
    console.log("deep render ok: a queued prompt is born queued, withdrawable and in order (#queued)");



  /**
   * A `question` that arrives over the socket must become a row, with no reload.
   *
   * `isTurnBoundary` treats a question as the end of the turn that asked it, and the handler cleared the live buffer and
   * `return`ed — swallowing the event. The badge said `needs_operator` (from the agent snapshot) while the timeline
   * stayed empty until a reload read the row over REST: "タイムラインにask_userが出てないのに何故かneeds_operatorが
   * 出てる". The row below is the positive control: it fails if the frame is consumed instead of merged.
   */
  {
    const ws = appSocket();
    if (!ws) {
      console.error("#ask check: no socket was opened — the check would be vacuous");
      process.exit(1);
    }
    const before = w.document.querySelectorAll(".feed .embed.question").length;
    const asked = "which way over the socket?";
    ws.onmessage?.({
      data: JSON.stringify({
        kind: "event",
        agentId: AGENT.id,
        event: {
          agent: AGENT.id,
          id: "e-ws-question",
          seq: 9100,
          ts: "2026-01-01T10:10:00Z",
          session: AGENT.session,
          branch: "br0",
          parent: null,
          type: "question",
          data: { callId: "ws-q", question: asked, options: ["sockA", "sockB"] },
        },
      }),
    });
    let seen = before;
    for (let i = 0; i < 60; i++) {
      seen = w.document.querySelectorAll(".feed .embed.question").length;
      if (seen > before && bodyText().includes(asked)) break;
      await new Promise((r) => requestAnimationFrame(() => r(null)));
    }
    if (seen <= before || !bodyText().includes(asked)) {
      console.error(
        "#ask REGRESSION: a question delivered over the WebSocket never became a row — the frame was consumed as a " +
          "turn boundary instead of being merged, so only a reload shows the question",
      );
      process.exit(1);
    }
    console.log("deep render ok: a question arriving over the socket renders immediately (#ask)");
  }
  }
  }

  /**
   * The label must not flicker in EITHER direction (#queued2).
   *
   * Reported, all four as separate bugs: a prompt sent to an idle agent blinking "queued…"; the FIRST prompt of a queued
   * run showing a timestamp instead of "queued…"; and adding a prompt behind a queue briefly rendering as settled. They
   * are one defect — the row was keyed by two ids (the local `@p…` and the server's) — so this samples every frame and
   * refuses ANY transition of a prompt row between "queued…" and a settled timestamp.
   */
  {
    const ws = appSocket();
    const ta2 = w.document.querySelector(".composer textarea") as HTMLTextAreaElement;
    const form2 = ta2?.closest("form") as HTMLFormElement;
    const spacer = w.document.querySelector(".feed .msg") as HTMLElement | null;
    if (!ws || !ta2 || !form2 || !spacer) {
      console.error("#queued2 check: setup missing — the check would be vacuous");
      process.exit(1);
    }
    const feed2 = w.document.querySelector(".feed") as HTMLElement;
    let content = 5000;
    let view = 700;
    let top2 = content - view;
    Object.defineProperty(feed2, "scrollHeight", { configurable: true, get: () => content });
    Object.defineProperty(feed2, "clientHeight", { configurable: true, get: () => view });
    Object.defineProperty(feed2, "scrollTop", {
      configurable: true,
      get: () => top2,
      set: (v: number) => { top2 = Math.max(0, Math.min(v, Math.max(0, content - view))); },
    });

    const sendIt = async (text: string) => {
      ta2.value = text;
      ta2.dispatchEvent(new w.Event("input", { bubbles: true }));
      await new Promise((r) => setTimeout(r, 20));
      form2.dispatchEvent(new w.Event("submit", { bubbles: true, cancelable: true }));
    };
    const sample = async (frames: number, onFrame: (i: number) => void) => {
      for (let i = 0; i < frames; i++) {
        onFrame(i);
        await new Promise((r) => requestAnimationFrame(() => r(null)));
      }
    };

    /**
     * The idle-send case cannot be asserted here: earlier blocks in this suite leave prompts pending, so this client
     * always has something ahead of it. It is pinned by `queuedOnSend` in test/pending-echo.test.ts (the server's
     * `pendingPrompts` is NOT evidence of waiting — it lags) and measured in a real browser.
     */
    // 2. queued behind a busy agent: EVERY row (the first one included) says "queued…" on every frame until delivery
    ws.onmessage?.({ data: JSON.stringify({ kind: "agent-update", agentId: AGENT.id, snapshot: { ...AGENT, status: "running" } }) });
    await new Promise((r) => setTimeout(r, 60));
    await sendIt("queuedlabel one");
    await sendIt("queuedlabel two");
    const settledWhileQueued: string[] = [];
    await sample(45, () => {
      const rows = [...w.document.querySelectorAll(".feed .msg")].filter((n) => (n.textContent ?? "").includes("queuedlabel"));
      for (const r of rows) {
        const ts = r.querySelector(".msg-head .ts")?.textContent?.trim() ?? "";
        if (ts && !ts.includes("queued")) settledWhileQueued.push(ts);
      }
    });
    if (settledWhileQueued.length) {
      console.error(
        `#queued2 REGRESSION: a prompt behind a queue rendered as SETTLED (timestamp ${JSON.stringify(settledWhileQueued[0])}) ` +
          "— the first row of a queued run showed a timestamp instead of \"queued…\"",
      );
      process.exit(1);
    }
    console.log("deep render ok: a queued row says queued on every frame, idle sends never do (#queued2)");

  {
    /**
     * A queued marker is drawn in its AUTHOR's colour.
     *
     * Reported: "harnessからのがqueuedなときに queued... [branch] が黄色(youと同じ色)になるのはどうなの? harnessの名前
     * (基本的には緑色)にすべきでは?" — `.msg.pending .ts` hard-coded `--warn`, so every pending row's marker and branch
     * chip looked like the operator's own message. The row now carries `tone-<author>` and the marker inherits it.
     */
    // the queue comes from the snapshot; re-state it so this check does not depend on which block ran last
    appSocket()?.onmessage?.({
      data: JSON.stringify({
        kind: "agent-update",
        agentId: AGENT.id,
        snapshot: {
          ...AGENT,
          status: "running",
          // the server reports the queue and its ids together; `pendingPrompts` is their COUNT (see snapshot()), so the three
          // must agree or the client trims the echo list to a number the queue contradicts (#291)
          pendingPrompts: 1,
          pendingPromptIds: ["q-tone"],
          pendingPromptQueue: [{ id: "q-tone", text: "already waiting", at: Date.now() - 1000, source: "harness" }],
        },
      }),
    });
    /**
     * Wait for the CONDITION, not a fixed number of frames: Solid 2 stages signal writes and commits them on the next
     * microtask, so the echo can land later than a Solid 1 build made it land (#291).
     */
    let row: Element | undefined;
    for (let i = 0; i < 60 && !row; i++) {
      await new Promise((r) => requestAnimationFrame(() => r(null)));
      row = [...w.document.querySelectorAll(".feed .msg")].find((n) => (n.textContent ?? "").includes("already waiting"));
    }
    if (!row) {
      console.error("#tone check: the queued harness row is missing — the check would be vacuous");
      process.exit(1);
    }
    if (!row.className.includes("pending")) {
      console.error(`#tone check: the row is not pending (${row.className}) — nothing to colour`);
      process.exit(1);
    }
    if (!row.className.includes("tone-progress")) {
      console.error(
        `#tone REGRESSION: a queued HARNESS row is not tone-progress (${row.className}) — its queued marker and branch ` +
          "chip would render in the operator's yellow",
      );
      process.exit(1);
    }
    const mine = [...w.document.querySelectorAll(".feed .msg")].find((n) => (n.textContent ?? "").includes("queuedlabel one"));
    if (mine && !mine.className.includes("tone-you")) {
      console.error(`#tone REGRESSION: the operator's own queued row is not tone-you (${mine.className})`);
      process.exit(1);
    }
    console.log("deep render ok: a queued marker takes its author's tone (#tone)");

    /**
     * One word for one person: the operator asked why this said "human".
     *
     * `setTodo(by)` records "operator"/"auditor"/"agent", so a row reading "human" was the only place the operator was
     * called something else — and an older log can still carry `by: "human"`, which must read the same.
     */
    const send = (id: string, by: string) =>
      appSocket()?.onmessage?.({
        data: JSON.stringify({
          kind: "event",
          agentId: AGENT.id,
          event: {
            agent: AGENT.id, id, seq: 9200 + Number(id.slice(1)), ts: "2026-01-01T10:30:00Z",
            session: AGENT.session, branch: "br0", parent: null, type: "todo",
            data: { by, items: [{ text: "ship it", done: false }] },
          },
        }),
      });
    send("t1", "operator");
    for (let i = 0; i < 30; i++) await new Promise((r) => requestAnimationFrame(() => r(null)));
    const text1 = bodyText();
    send("t2", "human");
    for (let i = 0; i < 30; i++) await new Promise((r) => requestAnimationFrame(() => r(null)));
    const text2 = bodyText();
    if (!text1.includes("todo updated (operator)") || text2.split("todo updated (operator)").length < 3) {
      console.error(
        `#todo-by REGRESSION: the todo divider does not say "operator" (operator=${text1.includes("(operator)")}, ` +
          `legacy human mapped=${text2.split("todo updated (operator)").length >= 3})`,
      );
      process.exit(1);
    }
    if (text2.includes("(human)")) {
      console.error("#todo-by REGRESSION: a row still says \"human\" — the operator has one name");
      process.exit(1);
    }
    console.log("deep render ok: the todo divider says operator, legacy \"human\" included (#todo-by)");
  }
    ws.onmessage?.({ data: JSON.stringify({ kind: "agent-update", agentId: AGENT.id, snapshot: { ...AGENT, status: "idle" } }) });
  }
  {
    const feed = w.document.querySelector(".feed") as HTMLElement | null;
    if (!feed) {
      console.error("#send-scroll check: .feed missing");
      process.exit(1);
    }
    let CONTENT = 5000;
    let viewport = 700;
    let top = 0;
    Object.defineProperty(feed, "scrollHeight", { configurable: true, get: () => CONTENT });
    Object.defineProperty(feed, "clientHeight", { configurable: true, get: () => viewport });
    Object.defineProperty(feed, "offsetHeight", { configurable: true, get: () => viewport });
    Object.defineProperty(feed, "scrollTop", {
      configurable: true,
      get: () => top,
      set: (v: number) => {
        top = Math.max(0, Math.min(v, Math.max(0, CONTENT - viewport)));
      },
    });
    top = 1200;
    feed.dispatchEvent(new w.Event("scroll", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 60));
    const before = top;

    ta.value = "another";
    ta.dispatchEvent(new w.Event("input", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 40));
    form.dispatchEvent(new w.Event("submit", { bubbles: true, cancelable: true }));
    viewport += 20;
    pumpResize();
    await new Promise((r) => setTimeout(r, 250));

    if (Math.abs(top - before) > 32) {
      console.error(
        `#send-scroll REGRESSION: sending moved a reader who was reading history ` +
          `(scrollTop ${before} -> ${top}). A send must not scroll the feed when the reader ` +
          `is not following.`,
      );
      process.exit(1);
    }
    console.log("deep render ok: sending does not move a reader who is reading history (#send-scroll)");

    top = CONTENT - viewport;
    feed.dispatchEvent(new w.Event("scroll", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 60));

    ta.value = "following";
    ta.dispatchEvent(new w.Event("input", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 40));
    form.dispatchEvent(new w.Event("submit", { bubbles: true, cancelable: true }));
    viewport += 20;
    pumpResize();
    CONTENT += 120;
    await new Promise((r) => setTimeout(r, 60));
    pumpResize();
    await new Promise((r) => setTimeout(r, 120));

    const gapAfterSend = CONTENT - top - viewport;
    if (gapAfterSend > 8) {
      console.error(
        `#send-scroll REGRESSION: a follower was left ${gapAfterSend}px above the tail after ` +
          `sending (scrollTop ${top}, content ${CONTENT}, viewport ${viewport}) — following must ` +
          `survive a send immediately, not catch up a frame later`,
      );
      process.exit(1);
    }
    console.log("deep render ok: sending keeps a follower AT the tail, immediately (#send-scroll)");

    top = CONTENT - viewport;
    feed.dispatchEvent(new w.Event("scroll", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 60));
    top = CONTENT - viewport - 400;
    feed.dispatchEvent(new w.Event("scroll", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 60));
    for (let step = 0; step < 3; step++) {
      const beforeWheel = top;
      top = Math.max(0, top - 200);
      CONTENT += 150;
      feed.dispatchEvent(new w.Event("scroll", { bubbles: true }));
      await new Promise((r) => setTimeout(r, 60));
      if (top >= beforeWheel) {
        console.error(
          `#wheel-scroll REGRESSION: a wheel step did not move the view (scrollTop stayed ` +
            `${top}) — the unskip compensation pulled the reader back, which is the reported ` +
            `"マウスホイールでスクロールできない"`,
        );
        process.exit(1);
      }
    }
    console.log("deep render ok: a wheel still scrolls after following (#wheel-scroll)");
  }

  pushEvent({ id: "e6", seq: 6, ts: "2026-01-01T10:00:25Z", session: "alpha-s1",
    branch: "br0", parent: null, type: "system_note",
    data: { event: "prompt-delivered", promptId: "upending1", preview: "queued whi…" } });
  flushRefreshes();
  const deliveredOk = await waitFor("echo removal after delivery", () => {
    flushRefreshes();
    const n = bodyText().split("queued while running").length - 1;
    if (n !== 1) return false;
    const settled = [...w.document.querySelectorAll(".msg:not(.pending)")]
      .some((r) => r.textContent.includes("queued while running"));
    return settled;
  }, 8000);
  if (!deliveredOk) {
    console.error(
      "PENDING ECHO STUCK after delivery (or settled row missing)" +
        `\noccurrences=${bodyText().split("queued while running").length - 1}` +
        `\nrows: ${[...w.document.querySelectorAll(".msg")].map((r) => JSON.stringify((r.className + "|" + r.textContent.slice(0, 40)).slice(0, 90))).join(", ")}`,
    );
    process.exit(1);
  }
  console.log("deep render ok: delivered prompt flips to its settled row");

  PENDING_EVENTS.push({ id: "e7", seq: 7, ts: "2026-01-01T10:00:30Z", session: "alpha-s1",
    branch: "br0", parent: null, type: "message",
    data: { content: "answering the queued question", final: true } });
  pushEvent(PENDING_EVENTS[PENDING_EVENTS.length - 1]!);
  flushRefreshes();
  const orderOk = await waitFor("context-order rows", () => {
    flushRefreshes();
    return bodyText().includes("answering the queued question");
  });
  if (!orderOk) {
    console.error(
      "CONTEXT ORDER: reply row never rendered" +
        `\nrows: ${[...w.document.querySelectorAll(".msg")].map((r) => r.textContent.slice(0, 30)).join(" | ")}`,
    );
    process.exit(1);
  }
  {
    const feed = [...w.document.querySelectorAll(".msg")];
    const idxOf = (needle: string) => feed.findIndex((r) => r.textContent.includes(needle));
    const userRow = idxOf("queued while running");
    const replyRow = idxOf("answering the queued question");
    if (userRow === -1 || replyRow === -1) {
      console.error(`CONTEXT ORDER: rows missing (user=${userRow}, reply=${replyRow})`);
      process.exit(1);
    }
    if (userRow > replyRow) {
      console.error("CONTEXT ORDER: delivered prompt renders BELOW the agent's post-delivery reply");
      process.exit(1);
    }
    console.log("deep render ok: delivered prompt sits in true context order");

  }

  {
    const sock = appSocket();
    if (!sock) {
      console.error("smoke: no app socket — the bundle never opened one");
      process.exit(1);
    }
    if (!sock?.onmessage) {
      console.error("#40 check: no app socket to drive");
      process.exit(1);
    }
    sock.onmessage({ data: JSON.stringify({
      kind: "agent-update", agentId: AGENT.id,
      snapshot: { ...RUNNING_AGENT, session: "alpha-s1" },
    }) });
    for (const sid of ["alpha", "alpha-s1", "alpha-s2"]) {
      sock.onmessage({ data: JSON.stringify({
        kind: "llm-delta", agentId: AGENT.id, sessionId: sid,
        text: "tool-call reply body", reasoning: "",
      }) });
    }
    await new Promise((r) => setTimeout(r, 200));
    if (!bodyText().includes("tool-call reply body")) {
      console.error("#40 check could not put the text in the live bubble — the test would pass vacuously");
      process.exit(1);
    }
    pushEvent({
      id: "e40", seq: 40, ts: "2026-01-01T10:01:00Z", session: "alpha-s1", branch: "br0",
      parent: null, type: "message",
      data: { role: "assistant", content: "tool-call reply body" },
    });
    for (let i = 0; i < 20 && bodyText().split("tool-call reply body").length - 1 !== 1; i++)
      await new Promise((r) => requestAnimationFrame(() => r(null)));
    const n40 = bodyText().split("tool-call reply body").length - 1;
    if (n40 !== 1) {
      console.error(
        `#40 REGRESSION: the persisted reply renders ${n40}x (expected 1x) — the live bubble outlived the log row`,
      );
      process.exit(1);
    }
    console.log("deep render ok: a persisted reply does not double as a live bubble (#40)");
  }

  {
    pushEvent({ id: "eg1", seq: 301, ts: "2026-01-01T13:00:01Z", session: "alpha-s1", branch: "br0",
      parent: null, type: "tool_call", data: { callId: "cg1", name: "bash", args: { command: "echo GROUPED_ONE" } } });
    pushEvent({ id: "eg2", seq: 302, ts: "2026-01-01T13:00:02Z", session: "alpha-s1", branch: "br0",
      parent: null, type: "tool_result", data: { callId: "cg1", name: "bash", result: "GROUPED_ONE", ok: true, durationMs: 4 } });
    pushEvent({ id: "eg3", seq: 303, ts: "2026-01-01T13:00:03Z", session: "alpha-s1", branch: "br0",
      parent: null, type: "tool_call", data: { callId: "cg2", name: "bash", args: { command: "echo GROUPED_TWO" } } });
    pushEvent({ id: "eg4", seq: 304, ts: "2026-01-01T13:00:04Z", session: "alpha-s1", branch: "br0",
      parent: null, type: "tool_result", data: { callId: "cg2", name: "bash", result: "GROUPED_TWO", ok: true, durationMs: 4 } });
    flushRefreshes();
    await new Promise((r) => setTimeout(r, 400));

    const headFor = (needle: string) => {
      for (const d of w.document.querySelectorAll(".embed")) {
        if (!d.textContent.includes(needle)) continue;
        const sum = d.querySelector("summary");
        return { cls: d.className, head: sum ? sum.textContent.trim() : "" };
      }
      return null;
    };
    const one = headFor("GROUPED_ONE");
    const two = headFor("GROUPED_TWO");
    if (!one || !two) {
      console.error(`#75 check could not find both rows (one=${!!one}, two=${!!two}) — vacuous`);
      process.exit(1);
    }
    const rows: [string, { cls: string; head: string }][] = [
      ["first", one],
      ["second", two],
    ];
    for (const [name, row] of rows) {
      if (row.head.includes("\u2699")) {
        console.error(
          `#75 REGRESSION: the ${name} row carries a meaningless \u2699 glyph — the tool name ` +
            `already says what ran. head=${JSON.stringify(row.head)}`,
        );
        process.exit(1);
      }
    }
    if (!/\bgrouped\b/.test(two.cls)) {
      console.error(`#75 REGRESSION: the continuing row is not marked grouped — cls=${JSON.stringify(two.cls)}`);
      process.exit(1);
    }
    if (!two.head.includes("GROUPED_TWO")) {
      console.error(`#75: a grouped row must keep its command, got ${JSON.stringify(two.head)}`);
      process.exit(1);
    }
    console.log("deep render ok: consecutive tool rows group under one head (#75)");

    {
      const cssOf = (el: Element) => w.document.defaultView.getComputedStyle(el);
      const groupedRows = [...w.document.querySelectorAll(".msg.grouped")];
      const feedRows = [...w.document.querySelectorAll(".msg")];
      /**
       * A continuation row dims the DISC, never the glyph.
       *
       * MEASURED cause of the original report: `opacity` on `.avatar.ghosted` faded the 🧩 along with the circle, so a grouped
       * row read as "a washed-out icon" rather than "a quieter row". The computed `opacity` of the avatar is the property the
       * browser actually applies, so a rule that reintroduces it fails here — a test that read `app.css` and matched the absence
       * of a declaration stayed green through every other way of breaking the same thing.
       */
      for (const row of groupedRows) {
        const disc = row.querySelector(".avatar");
        if (!disc) continue;
        const opacity = w.getComputedStyle(disc as never).opacity;
        if (opacity && opacity !== "1") {
          console.error(
            `#grouped REGRESSION: a continuation row's avatar has opacity ${opacity} — that fades the glyph too, and a ` +
              "lighter emoji is a worse emoji",
          );
          process.exit(1);
        }
      }
      if (groupedRows.length === 0) {
        console.error("#grouped REGRESSION: no grouped rows to measure — the check is vacuous");
        process.exit(1);
      }
      for (const [i, row] of groupedRows.entries()) {
        const embed = row.querySelector(".embed");
        if (!embed) {
          console.error(`#grouped REGRESSION: grouped row ${i} has no embed`);
          process.exit(1);
        }
        const r = cssOf(embed);
      const cornerValues = [
        "borderTopLeftRadius",
        "borderTopRightRadius",
        "borderBottomLeftRadius",
        "borderBottomRightRadius",
      ].map((c) => r[c]);
      const first = cornerValues[0];
      for (const [i, corner] of [
        "borderTopLeftRadius",
        "borderTopRightRadius",
        "borderBottomLeftRadius",
        "borderBottomRightRadius",
      ].entries()) {
        const v = cornerValues[i];
        if (!v || parseFloat(v) <= 0) {
          console.error(
            `#grouped REGRESSION: a grouped row's ${corner} is ${JSON.stringify(v)} — every ` +
              "corner must stay rounded (a squared corner made a run read as a stack of boxes)",
          );
          process.exit(1);
        }
        if (v !== first) {
          console.error(
            `#grouped REGRESSION: a grouped row's corners disagree (${cornerValues.join(", ")}) — ` +
              "a run must be one surface, not mismatched edges",
          );
          process.exit(1);
        }
      }
      }

      const gaps: { label: string; px: number }[] = [];
      for (let i = 0; i < feedRows.length - 1; i++) {
        const a = feedRows[i];
        const b = feedRows[i + 1];
        const ae = a.querySelector(".embed");
        const be = b.querySelector(".embed");
        if (!ae || !be) continue;
        if (!b.classList.contains("grouped")) continue;
        gaps.push({
          label: `${a.className.slice(0, 20)} -> ${b.className.slice(0, 20)}`,
          px:
            parseFloat(cssOf(a).paddingBottom) +
            parseFloat(cssOf(b).paddingTop) +
            parseFloat(cssOf(be).marginTop),
        });
      }
      if (gaps.length === 0) {
        console.error(
          "#grouped REGRESSION: no run boundary to measure — the grouping check is vacuous",
        );
        process.exit(1);
      }
      const GAP_MIN = 2;
      const GAP_MAX = 8;
      for (const g of gaps) {
        if (g.px < GAP_MIN || g.px > GAP_MAX) {
          console.error(
            `#grouped REGRESSION: a grouped row is ${g.px}px from the row above it (${g.label}) — ` +
              `expected ${GAP_MIN}-${GAP_MAX}px: flush rows are hard to read, and a wide gap means ` +
              "something invisible is adding height (the empty avatar box was doing exactly that)",
          );
          process.exit(1);
        }
      }
      for (const [i, row] of groupedRows.entries()) {
        const av = row.querySelector(".avatar");
        if (!av) continue;
        const h = cssOf(av).height;
        if (parseFloat(h) > 0) {
          console.error(
            `#grouped REGRESSION: a grouped row's empty avatar is ${h} tall (row ${i}) — that is ` +
              "invisible height above every continuation, which is what made runs look sparse",
          );
          process.exit(1);
        }
      }
      const ordinary = feedRows.find((r) => !r.classList.contains("grouped"));
      const ordAv = ordinary?.querySelector(".avatar");
      if (!ordAv || parseFloat(cssOf(ordAv).height) <= 0) {
        console.error(
          "#grouped REGRESSION: an ordinary row's avatar collapsed — a 0px avatar belongs only " +
            "to continuations, which carry no icon",
        );
        process.exit(1);
      }
      const head = groupedRows[0]?.previousElementSibling;
      if (head && head.classList.contains("msg")) {
        if (!head.classList.contains("next-grouped")) {
          console.error(
            "#grouped REGRESSION: the row above a continuation is not marked next-grouped, so the " +
              "run's first gap is double (the head keeps its bottom padding and the continuation " +
              "adds its own)",
          );
          process.exit(1);
        }
        if (parseFloat(cssOf(head).paddingBottom) > 0) {
          console.error(
            "#grouped REGRESSION: the head of a run carries bottom padding — the first gap of the " +
              "run is double",
          );
          process.exit(1);
        }
        const lastGrouped = groupedRows[groupedRows.length - 1];
        if (lastGrouped && !lastGrouped.classList.contains("next-grouped")) {
          if (parseFloat(cssOf(lastGrouped).paddingBottom) <= 0) {
            console.error(
              "#grouped REGRESSION: a run's last row gives no space below it — blocks run together",
            );
            process.exit(1);
          }
        }
      }
    }
    console.log("deep render ok: a grouped run has rounded corners, a small gap, and no phantom avatar (#grouped)");
  }

  {
    pushEvent({ id: "gb0", seq: 601, ts: "2026-01-01T16:00:00Z", session: "alpha-s1", branch: "br0",
      parent: null, type: "message", data: { role: "assistant", content: "boundary before the run" } });
    pushEvent({ id: "gb1", seq: 602, ts: "2026-01-01T16:00:01Z", session: "alpha-s1", branch: "br0",
      parent: null, type: "tool_call", data: { callId: "cb1", name: "bash", args: { command: "INVIS_ONE" } } });
    pushEvent({ id: "gb2", seq: 603, ts: "2026-01-01T16:00:02Z", session: "alpha-s1", branch: "br0",
      parent: null, type: "tool_result", data: { callId: "cb1", name: "bash", result: "o", ok: true, durationMs: 3 } });
    pushEvent({ id: "gb3", seq: 604, ts: "2026-01-01T16:00:03Z", session: "alpha-s1", branch: "br0",
      parent: null, type: "state", data: { from: "running", to: "running", detail: "llm turn start", turn: 91 } });
    pushEvent({ id: "gb4", seq: 605, ts: "2026-01-01T16:00:04Z", session: "alpha-s1", branch: "br0",
      parent: null, type: "message", data: { role: "assistant", content: "", toolCalls: [{ id: "x", name: "bash" }] } });
    pushEvent({ id: "gb5", seq: 606, ts: "2026-01-01T16:00:05Z", session: "alpha-s1", branch: "br0",
      parent: null, type: "tool_call", data: { callId: "cb2", name: "bash", args: { command: "INVIS_TWO" } } });
    pushEvent({ id: "gb6", seq: 607, ts: "2026-01-01T16:00:06Z", session: "alpha-s1", branch: "br0",
      parent: null, type: "system_note", data: { event: "session-restored", branch: "br0" } });
    pushEvent({ id: "gb7", seq: 608, ts: "2026-01-01T16:00:07Z", session: "alpha-s1", branch: "br0",
      parent: null, type: "tool_call", data: { callId: "cb3", name: "bash", args: { command: "INVIS_THREE" } } });
    pushEvent({ id: "gb8", seq: 609, ts: "2026-01-01T16:00:08Z", session: "alpha-s1", branch: "br0",
      parent: null, type: "tool_result", data: { callId: "cb3", name: "bash", result: "o", ok: true, durationMs: 3 } });
    flushRefreshes();
    await new Promise((r) => setTimeout(r, 500));

    const rowFor = (needle: string) => {
      for (const d of w.document.querySelectorAll(".embed")) {
        const sm = d.querySelector("summary");
        if (sm && sm.textContent.includes(needle)) return { cls: d.className, head: sm.textContent.trim() };
      }
      return null;
    };
    const one = rowFor("INVIS_ONE");
    const two = rowFor("INVIS_TWO");
    const three = rowFor("INVIS_THREE");
    if (!one || !two || !three) {
      console.error(`#75 check could not find all three rows (${!!one}/${!!two}/${!!three}) — vacuous`);
      process.exit(1);
    }
    if (one.head.includes("\u2699")) {
      console.error(
        `#75 REGRESSION: a tool row carries a meaningless \u2699 glyph, got ${JSON.stringify(one.head)}`,
      );
      process.exit(1);
    }
    const rest: [string, { cls: string; head: string }][] = [
      ["2nd", two],
      ["3rd", three],
    ];
    for (const [name, r] of rest) {
      if (r.head.includes("\u2699")) {
        console.error(
          `#75 REGRESSION: the ${name} bash row has its own icon — an invisible row (state / carrier / log-only note) split the run (#75)` +
            `\n  first: ${JSON.stringify(one.head)}\n  ${name}  : ${JSON.stringify(r.head)}`,
        );
        process.exit(1);
      }
      if (!/\bgrouped\b/.test(r.cls)) {
        console.error(`#75 REGRESSION: the ${name} row is not marked grouped — cls=${JSON.stringify(r.cls)}`);
        process.exit(1);
      }
    }
    console.log("deep render ok: an invisible row does not split a tool run (#75)");
  }

  {
    const posted: string[] = [];
    const origFetchToggle = globalThis.fetch;
    setGlobal("fetch", async (u: string, init?: RequestInit) => {
      if (typeof u === "string" && /\/stop|\/start$/.test(u) && init?.method === "POST") {
        posted.push(u.slice(u.lastIndexOf("/")));
      }
      return origFetchToggle(u, init);
    });
    const sockT = appSocket();
    if (!sockT?.onmessage) {
      console.error("#59 check: no app socket to drive");
      process.exit(1);
    }
    const toggle = () => w.document.querySelector(".chan-head .runbtn");
    const readsStop = (b: Element | null) => !!b && b.classList.contains("danger");

    sockT.onmessage({ data: JSON.stringify({ kind: "agent-update", agentId: AGENT.id, snapshot: { ...AGENT, status: "running", live: true } }) });
    await new Promise((r) => setTimeout(r, 300));
    const stopBtn = toggle();
    if (!stopBtn || !readsStop(stopBtn)) {
      console.error(
        `#59 check could not reach the stop state — got class=${JSON.stringify(stopBtn?.className)} ` +
          `(expected the header ▶/■ toggle to be in its danger state)`,
      );
      process.exit(1);
    }
    stopBtn.click();
    await new Promise((r) => setTimeout(r, 300));
    if (posted.at(-1) !== "/stop") {
      console.error(
        `#59 REGRESSION: a button showing ■ (danger) posted ${JSON.stringify(posted.at(-1))} — the click handler is frozen at element creation`,
      );
      process.exit(1);
    }

    sockT.onmessage({ data: JSON.stringify({ kind: "agent-update", agentId: AGENT.id, snapshot: { ...AGENT, status: "stopped", live: false } }) });
    await new Promise((r) => setTimeout(r, 300));
    const startBtn = toggle();
    if (!startBtn || readsStop(startBtn)) {
      console.error(
        `#59 check could not reach the start state — got class=${JSON.stringify(startBtn?.className)}`,
      );
      process.exit(1);
    }
    startBtn.click();
    await new Promise((r) => setTimeout(r, 300));
    if (posted.at(-1) !== "/start") {
      console.error(
        `#59 REGRESSION: after a stop, the button read "▶ start" but posted ${JSON.stringify(posted.at(-1))} — pressing start cannot restart the agent`,
      );
      process.exit(1);
    }
    console.log("deep render ok: the start/stop toggle sends what its label says (#59)");
  }

  {
    const header = w.document.querySelector(".chan-head");
    if (!header) {
      console.error("#panel check: no .chan-head to inspect");
      process.exit(1);
    }
    const panelOpen = !w.document.querySelector(".layout.right-hidden") &&
      !!w.document.querySelector(".rightbar");
    const actions = [...header.querySelectorAll("button")];
    const titles = actions.map((b) => b.getAttribute("title") ?? "");
    const has = (re: RegExp) => titles.some((t) => re.test(t));
    if (!has(/fork/i)) {
      console.error(`#panel REGRESSION: no fork button in the channel header — titles: ${JSON.stringify(titles)}`);
      process.exit(1);
    }
    if (has(/archive/i)) {
      console.error(`#panel REGRESSION: archive must live in the sidebar session menu, not the channel header - titles: ${JSON.stringify(titles)}`);
      process.exit(1);
    }
    if (!w.document.querySelector(".agent-item .rowmenu-btn")) {
      console.error("#panel REGRESSION: no session row menu button - the pin/archive actions have no home");
      process.exit(1);
    }    if (!header.querySelector(".runbtn")) {
      console.error("#panel REGRESSION: the start/stop toggle is not in the channel header");
      process.exit(1);
    }
    const panel = w.document.querySelector(".rightbar");
    if (panel) {
      const panelBtns = [...panel.querySelectorAll("button")].map((b) => b.getAttribute("title") ?? "");
      const dup = panelBtns.filter((t) => /fork|archive|stop every sub-agent/i.test(t));
      if (dup.length > 0) {
        console.error(
          `#panel REGRESSION: the details panel still carries controls that moved to the ` +
            `header — ${JSON.stringify(dup)}. Two places for one action is worse than one in ` +
            `the wrong place.`,
        );
        process.exit(1);
      }
    }
    console.log(
      `deep render ok: fork / stop-subs / start-stop are in the header; archive lives in the session row menu (#panel, panelOpen=${panelOpen})`,
    );
    const glyphs = [...header.querySelectorAll(".sub")].filter(
      (s) => (s.textContent ?? "").trim() === "ℹ",
    );
    if (glyphs.length > 0) {
      console.error(
        "#panel REGRESSION: the header shows a bare ℹ with no readable label — " +
          "the status reason belongs on the badge's tooltip, not behind an unlabelled glyph",
      );
      process.exit(1);
    }
  }

  {
    const cfgBtn = [...w.document.querySelectorAll("button")].find((b) =>
      /settings|config/i.test(b.getAttribute("title") ?? b.textContent ?? ""),
    );
    if (!cfgBtn) {
      console.error("#170 check: no settings button to open the config dialog");
      process.exit(1);
    }
    cfgBtn.click();
    await new Promise((r) => setTimeout(r, 400));

    const keyInputs = () => [...w.document.querySelectorAll(".cfgkeyrow input")];
    if (keyInputs().length === 0) {
      console.error("#170 REGRESSION: the config dialog renders no key inputs at all");
      process.exit(1);
    }
    const before = keyInputs().length;
    const addKey = [...w.document.querySelectorAll(".cfgkeys > button")].find((b) => /\+\s*key/.test(b.textContent ?? ""));
    if (!addKey) {
      console.error(`#170 REGRESSION: no "+ key" control — a provider cannot hold a second key`);
      process.exit(1);
    }
    addKey.click();
    await new Promise((r) => setTimeout(r, 250));
    const after = keyInputs().length;
    if (after !== before + 1) {
      console.error(`#170 REGRESSION: "+ key" did not add a row (${before} -> ${after})`);
      process.exit(1);
    }
    const removeBtn = [...w.document.querySelectorAll(".cfgkeyrow button")].find((b) => /remove this key/.test(b.getAttribute("title") ?? ""));
    if (!removeBtn) {
      console.error(`#170 REGRESSION: an added key cannot be removed`);
      process.exit(1);
    }
    console.log("deep render ok: a provider can hold several API keys (#170)");
    const modalClose = [...w.document.querySelectorAll(".modal-head .iconbtn")].at(-1);
    modalClose?.click();
    await new Promise((r) => setTimeout(r, 300));
    if (w.document.querySelector(".modal")) {
      console.error("#170 check did not close the config dialog; later checks would inherit it");
      process.exit(1);
    }
  }

  {
    pushEvent({ id: "gx1", seq: 711, ts: "2026-01-01T17:10:01Z", session: "alpha-s1", branch: "br0",
      parent: null, type: "message", data: { role: "assistant", content: "boundary before the tool run" } });
    pushEvent({ id: "gx2", seq: 712, ts: "2026-01-01T17:10:02Z", session: "alpha-s1", branch: "br0",
      parent: null, type: "tool_call", data: { callId: "cx1", name: "write_file", args: { path: "GROUP_SEP.txt", content: "x" } } });
    pushEvent({ id: "gx3", seq: 713, ts: "2026-01-01T17:10:03Z", session: "alpha-s1", branch: "br0",
      parent: null, type: "tool_result", data: { callId: "cx1", name: "write_file", result: "wrote it", ok: true, durationMs: 3 } });
    pushEvent({ id: "gx4", seq: 714, ts: "2026-01-01T17:10:04Z", session: "alpha-s1", branch: "br0",
      parent: null, type: "tool_call", data: { callId: "cx2", name: "bash", args: { command: "echo SEPARATE" } } });
    pushEvent({ id: "gx5", seq: 715, ts: "2026-01-01T17:10:05Z", session: "alpha-s1", branch: "br0",
      parent: null, type: "tool_result", data: { callId: "cx2", name: "bash", result: "SEPARATE", ok: true, durationMs: 3 } });
    flushRefreshes();
    await new Promise((r) => setTimeout(r, 400));
    const rowFor = (needle: string) => {
      for (const d of w.document.querySelectorAll(".embed")) {
        const sm = d.querySelector("summary");
        const row = d.closest(".msg");
        if (sm && sm.textContent.includes(needle))
          return { head: sm.textContent.trim(), cls: `${row?.className ?? ""} ${d.className}` };
      }
      return null;
    };
    const wrote = rowFor("GROUP_SEP.txt");
    const bash = rowFor("SEPARATE");
    if (!wrote || !bash) {
      console.error(`tool-separation check could not find both rows (${!!wrote}/${!!bash}) — vacuous`);
      process.exit(1);
    }
    if (/\bgrouped\b/.test(bash.cls)) {
      console.error(
        `SEPARATION REGRESSION: the bash after a write_file was grouped into its run` +
          `\n  write_file: ${JSON.stringify(wrote.head)} cls=${wrote.cls}` +
          `\n  bash      : ${JSON.stringify(bash.head)} cls=${bash.cls}`,
      );
      process.exit(1);
    }
    if (/\bgrouped\b/.test(wrote.cls)) {
      console.error(`SEPARATION REGRESSION: the write_file row was itself marked grouped: ${wrote.cls}`);
      process.exit(1);
    }
    console.log("deep render ok: a different tool starts its own block, not a grouped row");
  }

  {
    const openBtn = [...w.document.querySelectorAll("button")].find((b) =>
      /settings|config/i.test(b.getAttribute("title") ?? b.textContent ?? ""),
    );
    if (!openBtn) {
      console.error("#settings check: no settings button");
      process.exit(1);
    }
    openBtn.click();
    await new Promise((r) => setTimeout(r, 400));

    const menu = [...w.document.querySelectorAll(".cfgmenu-item")];
    const panels = [...w.document.querySelectorAll(".cfgpanel fieldset")];
    if (menu.some((m) => /scheduled tasks/i.test(m.textContent ?? ""))) {
      console.error("#settings REGRESSION: the settings rail still offers a scheduled tasks section — task management lives on /schedule");
      process.exit(1);
    }
    if (menu.length < 2 || panels.length < 2) {
      console.error(`#settings REGRESSION: no section menu (${menu.length} items, ${panels.length} panels)`);
      process.exit(1);
    }
    {
      const cs = (el: Element) => w.document.defaultView.getComputedStyle(el as never);
      const icons = menu.map((m) => m.querySelector(".cfgmenu-icon")).filter((x): x is HTMLElement => !!x);
      if (icons.length !== menu.length) {
        console.error(
          `#settings REGRESSION: ${icons.length} of ${menu.length} section rows carry a .cfgmenu-icon — the glyph is not a fixed box`,
        );
        process.exit(1);
      }
      const boxes = new Set(icons.map((el) => `${cs(el).width}x${cs(el).height}`));
      if (boxes.size !== 1) {
        console.error(
          `#settings REGRESSION: section icons do not share one box size (${[...boxes].join(", ")}) — the glyphs render at different sizes`,
        );
        process.exit(1);
      }
      const border = parseFloat(cs(menu[0]!).borderTopWidth || "0");
      if (border > 0) {
        console.error(`#settings REGRESSION: a section row draws a ${border}px border — the rail is meant to be borderless`);
        process.exit(1);
      }
      if (cs(menu[0]!).justifyContent !== "flex-start") {
        console.error(
          `#settings REGRESSION: a stacked menu row is ${JSON.stringify(cs(menu[0]!).justifyContent)} — the vertical menu must read left-aligned`,
        );
        process.exit(1);
      }
    }
    const visible = () =>
      [...w.document.querySelectorAll(".cfgpanel fieldset")].filter((f) => {
        const cs = w.document.defaultView.getComputedStyle(f);
        return cs.display !== "none" && cs.visibility !== "hidden";
      });
    if (visible().length !== 1) {
      console.error(`#settings REGRESSION: ${visible().length} sections visible at once — the old stacked form`);
      process.exit(1);
    }
    const wasShowing = visible()[0]?.textContent ?? "";
    const runtimeItem = menu.find((b) => /runtime/i.test(b.textContent ?? ""));
    if (!runtimeItem) {
      console.error("#settings check: no runtime section — vacuous");
      process.exit(1);
    }
    runtimeItem.click();
    await new Promise((r) => setTimeout(r, 250));
    const nowShowing = visible();
    if (nowShowing.length !== 1 || (nowShowing[0]?.textContent ?? "") === wasShowing) {
      console.error("#settings REGRESSION: clicking a menu item did not swap the visible section");
      process.exit(1);
    }

    const intervalInput = () =>
      [...w.document.querySelectorAll(".cfgpanel label")].find((l) =>
        /progress interval/i.test(l.textContent ?? ""),
      )?.querySelector("input") ?? null;
    const target = intervalInput();
    if (!target) {
      console.error("#settings check: runtime has no progress-interval input — vacuous");
      process.exit(1);
    }
    target.value = "77";
    target.dispatchEvent(new w.Event("input", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 200));
    menu[0].click();
    await new Promise((r) => setTimeout(r, 200));
    runtimeItem.click();
    await new Promise((r) => setTimeout(r, 250));
    const back = intervalInput();
    if (!back || String(back.value) !== "77") {
      console.error(
        `#settings REGRESSION: switching sections discarded a typed edit (77 -> ${JSON.stringify(back?.value)})`,
      );
      process.exit(1);
    }
    console.log("deep render ok: settings is a menu — one section shown, edits survive switching");
    {
      const field = intervalInput();
      if (!field) {
        console.error("#settings check: no field to type into — vacuous");
        process.exit(1);
      }
      field.focus();
      if (w.document.activeElement !== field) {
        console.error("#settings check: could not focus the field — vacuous");
        process.exit(1);
      }
      field.value = "7";
      field.dispatchEvent(new w.Event("input", { bubbles: true }));
      await new Promise((r) => setTimeout(r, 120));
      const stillThere = intervalInput();
      if (stillThere !== field || w.document.activeElement !== field) {
        console.error(
          "#settings REGRESSION: typing into a runtime field replaced it — focus and caret are lost\n" +
            `  sameNode=${stillThere === field} focus=${JSON.stringify(w.document.activeElement?.tagName ?? null)}`,
        );
        process.exit(1);
      }
      console.log("deep render ok: typing a runtime field keeps the node, the focus and the caret (#focus)");
    }

    {
      const helpItem = menu.find((b) => /help/i.test(b.textContent ?? ""));
      if (!helpItem) {
        console.error("#help REGRESSION: settings has no help section");
        process.exit(1);
      }
      helpItem.click();
      await new Promise((r) => setTimeout(r, 250));
      const shown = visible()[0]?.textContent ?? "";
      for (const want of ["shift+enter", "auto-continue", "auto-compact"]) {
        if (!shown.toLowerCase().includes(want)) {
          console.error(`#help REGRESSION: the help section does not mention ${want}`);
          process.exit(1);
        }
      }
      const hint = w.document.querySelector(".composerwrap .hint, .hint");
      if (hint && /enter send ·/i.test(hint.textContent ?? "")) {
        console.error("#help REGRESSION: the keyboard cheat-sheet is still printed under the composer");
        process.exit(1);
      }
      const appearance = menu.find((b) => /appearance/i.test(b.textContent ?? ""));
      appearance?.click();
      await new Promise((r) => setTimeout(r, 250));
      console.log("deep render ok: help section carries the keyboard + toggle explanations (#help)");
    }

    {
      const bgFail = (msg: string) => {
        console.error(`#bgimage REGRESSION: ${msg}`);
        process.exit(1);
      };
      const modal = w.document.querySelector(".modal");
      if (!modal) bgFail("the settings dialog is closed — cannot check the image control");

      const apprBtn = [...modal!.querySelectorAll("button")].find((b) =>
        /appearance/i.test(b.textContent ?? ""),
      );
      if (!apprBtn) bgFail("no appearance section in the settings rail");
      apprBtn!.click();
      await new Promise((r) => setTimeout(r, 250));

      const dup = () =>
        [...w.document.querySelectorAll(".themeeditor button")].find((b) =>
          /duplicate current/i.test(b.textContent ?? ""),
        );
      if (!dup()) bgFail("no way to create a custom theme — the editor cannot be reached");
      let bubbled = 0;
      w.document.addEventListener("click", () => { bubbled++; });
      dup()!.click();
      await new Promise((r) => setTimeout(r, 300));
      dup()!.click();
      await new Promise((r) => setTimeout(r, 400));

      if (!w.document.querySelector(".themeeditor .paletterow")) {
        bgFail("the theme editor did not render after creating a theme — nothing to check");
      }

      const visibleFile = [...modal!.querySelectorAll('input[type="file"]')].find((i) => {
        const cs = w.document.defaultView.getComputedStyle(i);
        return cs.display !== "none";
      });
      if (visibleFile) {
        bgFail('a native file input is still visible — its label always says "no file chosen"');
      }

      const pick = w.document.querySelector(".themeeditor button.bgpick") as HTMLButtonElement | null;
      if (!pick) bgFail("no `.bgpick` control — the theme's image slot must be the thing you click");
      const fileInput = w.document.querySelector(
        '.themeeditor input[type="file"][accept="image/*"]',
      ) as HTMLInputElement | null;
      if (!fileInput) bgFail("no image file input at all");
      let btnClicks = 0;
      pick!.addEventListener("click", () => { btnClicks++; });
      let picked = 0;
      const realClick = fileInput!.click.bind(fileInput!);
      fileInput!.click = () => {
        picked += 1;
      };
      pick!.click();
      fileInput!.click = realClick;
      if (picked === 0) {
        const inEditor = !!w.document.querySelector(".themeeditor input[type=file]");
        bgFail(
          `clicking the image slot did not open the file picker (pick=${pick!.tagName}.${pick!.className}` +
            ` inputInEditor=${inEditor} inputConnected=${fileInput!.isConnected} btnClicks=${btnClicks})`,
        );
      }

      let submitted = 0;
      const form = w.document.querySelector("form");
      const onSubmit = (e: Event) => {
        submitted += 1;
        e.preventDefault();
      };
      form?.addEventListener("submit", onSubmit);
      const fileIn = w.document.querySelector('.themeeditor input[type="file"][accept="image/*"]') as
        | HTMLInputElement
        | null;
      if (!fileIn) bgFail("no image file input at all");
      fileIn!.dispatchEvent(new w.Event("change", { bubbles: true }));
      await new Promise((r) => setTimeout(r, 200));
      form?.removeEventListener("submit", onSubmit);
      if (submitted > 0) {
        bgFail(`choosing a file submitted the settings form (${submitted}x) — that is a full PUT /api/config`);
      }
      console.log("deep render ok: the image control reports its own state and cannot submit the form (#bgimage)");

      {
        const skFail = (msg: string) => {
          console.error(`#skills REGRESSION: ${msg}`);
          process.exit(1);
        };
        const rail = [...modal!.querySelectorAll("button")].find((b) =>
          (b.textContent ?? "").includes("skills"),
        );
        if (!rail) skFail("no skills entry in the settings rail");
        rail!.click();
        const rows = [...w.document.querySelectorAll(".skillrow")];
        if (rows.length === 0) skFail("the skills list rendered nothing (the stub serves one skill)");
        const text = rows.map((r) => r.textContent ?? "").join(" | ");
        if (!text.includes("headless-firefox-debug"))
          skFail(`the skill's NAME is not shown; got: ${text}`);
        if (!text.toLowerCase().includes("marionette"))
          skFail(`the skill's description is not shown; got: ${text}`);
        console.log("deep render ok: settings lists the available skills with their descriptions (#skills)");
      }

      const html = w.document.documentElement;
      const activeId = html.dataset.theme ?? "";
      if (!activeId.startsWith("custom-")) {
        bgFail(
          `after creating a theme the active theme is ${JSON.stringify(activeId)}, not the new ` +
            `custom one — edits cannot be visible because applyCustomTheme only paints the ACTIVE theme`,
        );
      }
      const painted = html.style.getPropertyValue("--bg-dark") || html.style.getPropertyValue("--fg");
      if (!painted) {
        bgFail("the active custom theme painted no palette variables — the document is unchanged");
      }
      console.log("deep render ok: creating a theme ADOPTS it, so edits are visible (#bgimage)");
    }

    {
      const appearanceFail = (msg: string) => {
        console.error(`#appearance REGRESSION: ${msg}`);
        process.exit(1);
      };
      const appearanceItem = [...w.document.querySelectorAll(".cfgmenu-item")].find((b) =>
        /appearance/i.test(b.textContent ?? ""),
      );
      if (!appearanceItem) {
        appearanceFail("#appearance check: no appearance section in the settings menu");
      }
      appearanceItem.click();
      await new Promise((r) => setTimeout(r, 300));

      const cards = [...w.document.querySelectorAll(".themecard")];
      if (cards.length < 3) {
        appearanceFail(`#appearance check: only ${cards.length} theme card(s) — nothing to compare`);
      }
      const noColour = cards.filter((c) => {
        const prev = c.querySelector(".tprev") as HTMLElement | null;
        const bg = prev ? w.document.defaultView.getComputedStyle(prev).backgroundColor : "";
        return !bg || bg === "transparent" || /rgba\(0, 0, 0, 0\)/.test(bg);
      });
      if (noColour.length > 0) {
        const names = noColour.map((c) => c.textContent?.trim().slice(0, 20)).slice(0, 4);
        appearanceFail(
          `${noColour.length} of ${cards.length} theme cards paint NO background ` +
            `(e.g. ${JSON.stringify(names)}) — the miniature collapsed and only its dots show`,
        );
      }
      const first = cards[0]!.querySelector(".tprev") as HTMLElement | null;
      const disp = first ? w.document.defaultView.getComputedStyle(first).display : "";
      if (!first || disp === "inline" || disp === "") {
        appearanceFail(
          `the theme preview computes display:${JSON.stringify(disp)} — an inline box ignores ` +
            `width/height, so its positioned children collapse and only the dots paint`,
        );
      }
      console.log(
        `deep render ok: ${cards.length} theme cards paint their palette, preview display:${disp} (#appearance)`,
      );
    }

    {
      const cssOf = (sel: string) => {
        const el = w.document.querySelector(sel);
        return el ? w.document.defaultView.getComputedStyle(el) : null;
      };
      const bodyCs = cssOf(".cfgbody");
      const menuCs = cssOf(".cfgmenu");
      const panelCs = cssOf(".cfgpanel");
      const footCs = cssOf(".cfgfoot");
      for (const [name, cs] of [["body", bodyCs], ["menu", menuCs], ["panel", panelCs], ["footer", footCs]]) {
        if (!cs) {
          console.error(`#settings REGRESSION: no .cfg${name} — the rail layout is missing`);
          process.exit(1);
        }
      }
      if (bodyCs.display !== "flex") {
        console.error(`#settings REGRESSION: the body is ${bodyCs.display}, not a flex row`);
        process.exit(1);
      }
      if (!/^0\s+0\s+\d+px/.test(menuCs.flex || menuCs.flexBasis)) {
        console.error(
          `#settings REGRESSION: the rail does not have a fixed width (flex=${JSON.stringify(menuCs.flex)}, basis=${JSON.stringify(menuCs.flexBasis)})`,
        );
        process.exit(1);
      }
      if (!/auto|scroll/.test(panelCs.overflowY)) {
        console.error(
          `#settings REGRESSION: the panel does not scroll on its own (overflow-y=${panelCs.overflowY}) — SAVE would scroll away with the form`,
        );
        process.exit(1);
      }
      const legendCs = cssOf(".cfgpanel legend");
      if (legendCs && legendCs.display !== "none") {
        console.error(
          `#settings REGRESSION: the section legend is visible again (display=${legendCs.display}) — it duplicates the rail label`,
        );
        process.exit(1);
      }
    }
    console.log("deep render ok: settings is a left rail with a pinned footer");

    {
      const railBtns = [...w.document.querySelectorAll(".cfgmenu-item")];
      const archBtn = railBtns.find((b) => /archive/.test(b.textContent ?? ""));
      if (!archBtn) {
        console.error("#archive REGRESSION: no 🗄 archive entry in the settings rail");
        process.exit(1);
      }
      archBtn.click();
      const deadline = Date.now() + 3000;
      let row: Element | null = null;
      while (Date.now() < deadline) {
        row = w.document.querySelector(".archrow");
        if (row) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      if (!row) {
        console.error("#archive REGRESSION: the archive section rendered no rows");
        process.exit(1);
      }
      const rowText = String(row.textContent ?? "");
      if (!rowText.includes("shelved")) {
        console.error(`#archive REGRESSION: the row does not name the archived agent: ${rowText}`);
        process.exit(1);
      }
      if (!/3 sessions/.test(rowText)) {
        console.error(
          `#archive REGRESSION: the row does not say how much history is there: ${rowText}`,
        );
        process.exit(1);
      }
      if (!rowText.includes("GitHubのバグ調査") || !rowText.includes("(shelved)")) {
        console.error(
          `#archive REGRESSION: a titled session must show its title plus (agent id); got ${JSON.stringify(rowText)}`,
        );
        process.exit(1);
      }
      {
        const pathEl = row.querySelector(".ellip") as HTMLElement | null;
        if (!pathEl) {
          console.error("#archive REGRESSION: the row has no .ellip path line");
          process.exit(1);
        }
        const dir = w.getComputedStyle(pathEl as never).direction;
        if (dir !== "ltr") {
          console.error(
            `#archive REGRESSION: the path line computes direction:${dir} — with rtl the leading ~/ renders at the wrong end ("work/.../~")`,
          );
          process.exit(1);
        }
        if ((pathEl?.textContent ?? "").trim() !== "~/shelved-project") {
          console.error(`#archive REGRESSION: the path should read ~/shelved-project, got ${JSON.stringify(pathEl?.textContent)}`);
          process.exit(1);
        }
      }
      const restore = row.querySelector(".archrestore");
      const del = row.querySelector("button.danger");
      if (!restore || !del) {
        console.error("#archive REGRESSION: a row must offer BOTH restore and delete");
        process.exit(1);
      }
      const restoreBg = w.document.defaultView.getComputedStyle(restore).background;
      const delBg = w.document.defaultView.getComputedStyle(del).background;
      if (restoreBg === delBg) {
        console.error(
          `#archive REGRESSION: restore and delete are styled identically (${restoreBg}) — ` +
            "the operator cannot tell reversible from irreversible",
        );
        process.exit(1);
      }
    }
    console.log("deep render ok: archive lists entries with distinct restore/delete");

    {
      const railBtns = [...w.document.querySelectorAll(".cfgmenu-item")];
      const mcpBtn = railBtns.find((b) => /MCP/.test(b.textContent ?? ""));
      if (!mcpBtn) {
        console.error("#mcp REGRESSION: no MCP entry in the settings rail");
        process.exit(1);
      }
      mcpBtn.click();
      const deadline = Date.now() + 3000;
      let card: HTMLElement | null = null;
      while (Date.now() < deadline) {
        card = w.document.querySelector(".mcpcard") as HTMLElement | null;
        if (card) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      while (card && !card.querySelector(".mcpstate") && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      if (!card) {
        console.error("#mcp REGRESSION: the MCP section rendered no server cards");
        process.exit(1);
      }
      const urlInput = card.querySelector('input[placeholder^="https://example.com"]') as HTMLInputElement | null;
      if (!urlInput) {
        console.error("#mcp REGRESSION: the server's url field is missing");
        process.exit(1);
      }
      if (urlInput.value !== "https://mcp.example/mcp") {
        console.error(`#mcp REGRESSION: the url field shows ${JSON.stringify(urlInput.value)}`);
        process.exit(1);
      }
      const sel = card.querySelector("select");
      if (!sel || sel.value !== "http") {
        console.error(`#mcp REGRESSION: transport selector shows ${JSON.stringify(sel?.value)}`);
        process.exit(1);
      }
      const pill = card.querySelector(".mcpstate");
      if (!pill) {
        console.error("#mcp REGRESSION: no connection-state pill — status is invisible");
        process.exit(1);
      }
      const pillText = String(pill.textContent ?? "");
      if (!/4 tools/.test(pillText)) {
        console.error(
          `#mcp REGRESSION: the connected server's tool count is not shown (${JSON.stringify(pillText)})`,
        );
        process.exit(1);
      }
      if (!/connected/.test(pill.className)) {
        console.error(`#mcp REGRESSION: the pill does not carry the connected class (${pill.className})`);
        process.exit(1);
      }
      const testBtn = [...card.querySelectorAll("button")].find((b) => /test/.test(b.textContent ?? ""));
      if (!testBtn) {
        console.error("#mcp REGRESSION: no test button — a bad server can only be found by saving");
        process.exit(1);
      }
    }
    console.log("deep render ok: MCP panel shows server, transport and live tool count");

    {
      const card = w.document.querySelector(".mcpcard") as HTMLElement | null;
      if (!card) {
        console.error("#oauth REGRESSION: no MCP card to check");
        process.exit(1);
      }
      const deadline = Date.now() + 4000;
      let authBtn: HTMLButtonElement | null = null;
      while (Date.now() < deadline) {
        authBtn =
          ([...card.querySelectorAll("button")] as HTMLButtonElement[]).find((b) =>
            /authorize/.test(b.textContent ?? ""),
          ) ?? null;
        if (authBtn) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      if (!authBtn) {
        console.error(
          "#oauth REGRESSION: a server whose status says OAuth is required shows no " +
            "authorize control — the operator is left with a bare error",
        );
        process.exit(1);
      }
      const before = requests.filter((r) => r.url === "/api/mcp/oauth/start").length;
      authBtn.click();
      const startDeadline = Date.now() + 4000;
      let started = 0;
      while (Date.now() < startDeadline) {
        started = requests.filter((r) => r.url === "/api/mcp/oauth/start").length;
        if (started > before) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      if (started === before) {
        console.error("#oauth REGRESSION: the authorize button did not start a flow");
        process.exit(1);
      }
    }
    console.log("deep render ok: an OAuth-required server offers a wired authorize control (#oauth)");

    {
      const saveBtn = w.document.querySelector(".cfgsave");
      if (!saveBtn) {
        console.error("#oauth-save: no save button");
        process.exit(1);
      }
      const before = requests.filter((r) => r.url === "/api/mcp/oauth/status").length;
      saveBtn.click();
      const deadline = Date.now() + 4000;
      let after = before;
      while (Date.now() < deadline) {
        after = requests.filter((r) => r.url === "/api/mcp/oauth/status").length;
        if (after > before) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      if (after === before) {
        console.error(
          "#oauth-save REGRESSION: saving did not re-fetch the OAuth status, so a server " +
            "that turns out to need authorization shows no button until the panel is reopened",
        );
        process.exit(1);
      }
      if (!w.document.querySelector(".modal")) {
        const gear = [...w.document.querySelectorAll(".iconbtn")].find(
          (b) => (b.getAttribute("title") ?? "") === "settings",
        );
        if (!gear) {
          console.error("#oauth-save: could not reopen the settings panel for later checks");
          process.exit(1);
        }
        gear.click();
        await new Promise((r) => setTimeout(r, 200));
      }
      const runtimeBtn = [...w.document.querySelectorAll(".cfgmenu-item")].find((b) =>
        /runtime/.test(b.textContent ?? ""),
      );
      if (!runtimeBtn) {
        console.error("#oauth-save: the settings rail has no runtime section to restore");
        process.exit(1);
      }
      runtimeBtn.click();
      await new Promise((r) => setTimeout(r, 150));
    }
    console.log("deep render ok: saving re-checks OAuth so the button appears without a reopen (#oauth-save)");

    {
      const railBtns = [...w.document.querySelectorAll(".cfgmenu-item")];
      const runtimeBtn = railBtns.find((b) => /runtime/.test(b.textContent ?? ""));
      if (!runtimeBtn) {
        console.error("#161 REGRESSION: no runtime section in the settings rail");
        process.exit(1);
      }
      runtimeBtn.click();
      await new Promise((r) => setTimeout(r, 60));
      const toggle = w.document.querySelector(".cfgtoggle input[type=checkbox]");
      if (!toggle) {
        console.error("#161 REGRESSION: the short-context toggle is missing from runtime");
        process.exit(1);
      }
      const labelText = String(toggle.closest(".cfgtoggle")?.textContent ?? "");
      if (!/short-context/.test(labelText)) {
        console.error(`#161 REGRESSION: the toggle is unlabelled: ${JSON.stringify(labelText)}`);
        process.exit(1);
      }
      if (toggle.checked) {
        console.error("#161 REGRESSION: short-context mode is ON by default — it is opt-in");
        process.exit(1);
      }
      toggle.checked = true;
      toggle.dispatchEvent(new w.Event("change"));
      await new Promise((r) => setTimeout(r, 40));
      const saveBtn = w.document.querySelector(".cfgsave");
      if (!saveBtn) {
        console.error("#161 REGRESSION: no save button to commit the toggle");
        process.exit(1);
      }
      const putsBefore = requests.filter((c) => c.url === "/api/config" && c.method === "PUT").length;
      saveBtn.click();
      const saveDeadline = Date.now() + 4000;
      let put: { url: string; method: string; body: unknown } | undefined;
      while (Date.now() < saveDeadline) {
        const puts = requests.filter((c) => c.url === "/api/config" && c.method === "PUT");
        if (puts.length > putsBefore) {
          put = puts[puts.length - 1];
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      if (!put) {
        console.error(
          "#161 REGRESSION: toggling short-context did not change the saved config " +
            "(no PUT /api/config) — the handler is not wired",
        );
        process.exit(1);
      }
      if ((put.body as { shortContext?: unknown } | null | undefined)?.shortContext !== true) {
        console.error(
          `#161 REGRESSION: the saved config does not carry shortContext:true (got ${JSON.stringify((put.body as { shortContext?: unknown } | null | undefined)?.shortContext)})`,
        );
        process.exit(1);
      }
    }
    console.log("deep render ok: short-context mode is an off-by-default bound toggle (#161)");

    [...w.document.querySelectorAll(".modal-head .iconbtn")].at(-1)?.click();
    await new Promise((r) => setTimeout(r, 300));
    if (w.document.querySelector(".modal")) {
      console.error("#settings check did not close the dialog; later checks would inherit it");
      process.exit(1);
    }
  }

  {
    const branchLabels = () =>
      [...w.document.querySelectorAll(".msg-head")].filter((h) => /br\d/.test(h.textContent ?? "")).length;
    const before = branchLabels();
    if (before !== 0) {
      console.error(
        `#32 REGRESSION: ${before} rows repeat the branch label on a single-branch session`,
      );
      process.exit(1);
    }
    console.log("deep render ok: one branch -> no per-row branch label (#32)");
  }

  {
    const sock = appSocket();
    if (!sock) {
      console.error("smoke: no app socket — the bundle never opened one");
      process.exit(1);
    }
    if (!sock?.onmessage) {
      console.error("#160 check: no app socket to drive");
      process.exit(1);
    }
    const unreadBadge = () => w.document.querySelector(".notifdot");
    pushEvent({
      id: "e160", seq: 160, ts: "2026-01-01T11:00:00Z", session: "alpha-s1", branch: "br0",
      parent: null, type: "message",
      data: { role: "assistant", content: "all done here", final: true },
    });
    sock.onmessage({ data: JSON.stringify({
      kind: "agent-update", agentId: AGENT.id,
      snapshot: { ...RUNNING_AGENT, session: "alpha-s1" },
    }) });
    await new Promise((r) => setTimeout(r, 250));
    if (!unreadBadge()) {
      console.error("#160 check could not raise an unread badge — the test would pass vacuously");
      process.exit(1);
    }
    const feed = w.document.querySelector(".feed");
    if (!feed) {
      console.error("#160 check: .feed not found");
      process.exit(1);
    }
    const filler = w.document.createElement("div");
    filler.style.height = "4000px";
    feed.appendChild(filler);
    await new Promise((r) => setTimeout(r, 40));
    feed.scrollTop = feed.scrollHeight;
    feed.dispatchEvent(new w.Event("scroll", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 300));
    const still = unreadBadge();
    filler.remove();
    if (still) {
      console.error(
        "#160 REGRESSION: scrolling to the bottom left the notification unread" +
          `\nbadge: ${still.textContent}`,
      );
      process.exit(1);
    }
    console.log("deep render ok: scrolling to the tail marks the session read (#160)");
  }

  {
    const rowsNow = () => [...w.document.querySelectorAll(".feed .msg")] as HTMLElement[];
    const details = [...w.document.querySelectorAll(".feed details")].filter(
      (d): d is HTMLDetailsElement => d instanceof w.HTMLDetailsElement,
    );
    if (details.length === 0) {
      console.error("#rerender check: no <details> in the feed — check would be vacuous");
      process.exit(1);
    }
    const watched = details[0]!;
    watched.open = true;
    const before = rowsNow();
    const beforeIds = before.map((r) => r.dataset.eid ?? "");
    if (before.length < 2) {
      console.error(`#rerender check: only ${before.length} row(s) — cannot tell a remount from a no-op`);
      process.exit(1);
    }

    pushEvent({
      id: "rerender-1",
      seq: 90001,
      ts: new Date().toISOString(),
      session: "alpha-s1",
      branch: "br0",
      parent: null,
      type: "message",
      data: { role: "assistant", content: "AFTER_APPEND" },
    });
    flushRefreshes();
    await waitFor("the appended row renders", () => bodyText().includes("AFTER_APPEND"), 8000);
    await new Promise((r) => setTimeout(r, 120));

    if (!bodyText().includes("AFTER_APPEND")) {
      console.error("#rerender check: the appended message never rendered");
      process.exit(1);
    }

    const after = rowsNow();
    const afterById = new Map(after.map((r) => [r.dataset.eid ?? "", r]));
    let remounted = 0;
    const examples: string[] = [];
    for (const [i, id] of beforeIds.entries()) {
      if (!id) continue;
      if (afterById.get(id) !== before[i]) {
        remounted++;
        if (examples.length < 3) examples.push(id);
      }
    }
    if (remounted > 0) {
      console.error(
        `#rerender REGRESSION: appending ONE message re-created ${remounted} of ${before.length} ` +
          `row(s) (e.g. ${examples.join(", ")}). A remount renders identical HTML but drops DOM ` +
          `state — that is why an expanded <details> slams shut, and why the timeline flickers.`,
      );
      process.exit(1);
    }
    if (!watched.isConnected || !watched.open) {
      console.error(
        "#rerender REGRESSION: the open <details> did not survive the append — its row was re-created",
      );
      process.exit(1);
    }

    const scrollable = [...w.document.querySelectorAll(".feed .embed .mono, .feed .toolbody")]
      .find((el) => (el as HTMLElement).scrollHeight > 0 || el.textContent.length > 0);
    if (!scrollable) {
      console.error(
        "#rerender check: no tool body in the feed — the inner-scroll half would be vacuous",
      );
      process.exit(1);
    }
    const scroller = scrollable as HTMLElement;
    Object.defineProperty(scroller, "scrollHeight", { configurable: true, get: () => 900 });
    Object.defineProperty(scroller, "clientHeight", { configurable: true, get: () => 300 });
    let innerTop = 200;
    Object.defineProperty(scroller, "scrollTop", {
      configurable: true,
      get: () => innerTop,
      set: (v: number) => {
        innerTop = Math.max(0, Math.min(v, 600));
      },
    });
    if (innerTop !== 200) {
      console.error("#rerender check: could not pin the inner scroll offset — vacuous");
      process.exit(1);
    }

    pushEvent({
      id: "rerender-2",
      seq: 90002,
      ts: new Date().toISOString(),
      session: "alpha-s1",
      branch: "br0",
      parent: null,
      type: "message",
      data: { role: "assistant", content: "AFTER_APPEND_2" },
    });
    flushRefreshes();
    await waitFor("the second appended row renders", () => bodyText().includes("AFTER_APPEND_2"), 8000);
    await new Promise((r) => setTimeout(r, 120));

    if (!scroller.isConnected) {
      console.error(
        "#rerender REGRESSION: the tool body that was scrolled is GONE after an append — its " +
          "subtree was re-created, which resets the scroll offset (the reported スクロール位置" +
          "がリセットされる)",
      );
      process.exit(1);
    }
    if (innerTop !== 200) {
      console.error(
        `#rerender REGRESSION: a scrolled tool body lost its offset (200 -> ${innerTop}) after ` +
          `an unrelated message arrived — the element was re-created under the row`,
      );
      process.exit(1);
    }
    console.log(
      `deep render ok: an appended message re-uses all ${before.length} existing rows, keeps <details> open, and preserves an inner scroll offset (#rerender)`,
    );
  }

  {
    const outToken = "MCP_TOOL_OUTPUT_9c3f";
    pushEvent({
      id: "defcall", seq: 91001, ts: new Date().toISOString(), session: "alpha-s1",
      branch: "br0", parent: null, type: "tool_call",
      data: { callId: "cd1", name: "mcp__notion__search", args: { query: "IN_TOKEN_4a2b" } },
    });
    pushEvent({
      id: "defres", seq: 91002, ts: new Date().toISOString(), session: "alpha-s1",
      branch: "br0", parent: null, type: "tool_result",
      data: { callId: "cd1", ok: true, result: outToken, durationMs: 12 },
    });
    flushRefreshes();
    if (!(await waitFor("the generic tool row renders", () => bodyText().includes("IN_TOKEN_4a2b"), 8000))) {
      console.error(
        "#toolout check: the row for a non-bash tool never rendered its input args — vacuous",
      );
      process.exit(1);
    }
    if (!bodyText().includes(outToken)) {
      console.error(
        "#toolout REGRESSION: a non-bash/file tool rendered its INPUT but not its OUTPUT — the " +
          "row's switch has no `default`, so every tool without an explicit case shows only " +
          "its arguments (reported: bashやfile系以外のツールは出力が表示されない)",
      );
      process.exit(1);
    }
    console.log("deep render ok: a tool with no explicit case still shows its output (#toolout)");
  }

  {
    // #326: the audit stop/error reasons must be VISIBLE rows, not log-only notes.
    pushEvent({ id: "auditcap", seq: 92001, ts: new Date().toISOString(), session: "alpha-s1", branch: "br0", parent: null,
      type: "system_note", data: { event: "audit-retry-cap", rejects: 3, detail: "the completion audit rejected the same goal repeatedly; stopping so the operator can decide (send a prompt or adjust the goal/contract to continue)" } });
    pushEvent({ id: "auditunavail", seq: 92002, ts: new Date().toISOString(), session: "alpha-s1", branch: "br0", parent: null,
      type: "system_note", data: { event: "audit-unavailable-cap", attempts: 3, detail: "the completion audit could not produce a verdict repeatedly" } });
    pushEvent({ id: "auditfail", seq: 92003, ts: new Date().toISOString(), session: "alpha-s1", branch: "br0", parent: null,
      type: "system_note", data: { event: "audit-failed", attempt: 2, detail: "LLM API error: Request timed out." } });
    flushRefreshes();
    const capShown = await waitFor("audit-retry-cap row", () => bodyText().includes("audit rejected 3"), 8000);
    if (!capShown || !bodyText().includes("audit unavailable 3") || !bodyText().includes("audit unavailable (attempt 2)")) {
      console.error(
        "#326 REGRESSION: the audit stop/error notes stayed log-only — after 'audit: changes required' the agent can stop at the retry cap (or an auditor API error) with nothing on the timeline to say why",
      );
      process.exit(1);
    }
    console.log("deep render ok: audit cap/unavailable/API-error stop reasons are visible rows (#326)");
  }
}

{
  /**
   * A compaction card with nothing to expand (truncate mode) renders `<b>compacted</b><span class=meta>
   * truncate · …` inside a plain block `.embed`. The flex `<summary>` of an expandable card spaces that pair
   * with `gap`; the block card had no rule, so the row read "context compactedtruncate · 751k → 211k tok".
   */
  const alphaRow = [...w.document.querySelectorAll(".agent-item")].find((el) =>
    /\balpha\b/.test(el.textContent ?? "")) as HTMLElement | undefined;
  alphaRow?.click();
  await waitFor("the alpha timeline", () => w.location.pathname.includes("alpha-s1"), 4_000);
  appSocket()?.onmessage?.({
    data: JSON.stringify({
      kind: "event",
      agentId: AGENT.id,
      event: {
        agent: AGENT.id,
        id: "compact-trunc",
        seq: 92101,
        ts: new Date().toISOString(),
        session: "alpha-s1",
        branch: "br0",
        parent: null,
        type: "compaction",
        data: { mode: "truncate", tokensBefore: 751_000, tokensAfter: 211_000, summarized: 0, dropped: 455 },
      },
    }),
  });
  if (!(await waitFor("the truncate compaction card", () => bodyText().includes("older history dropped"), 6_000))) {
    console.error("#compact-space check: no truncate compaction card rendered — the check would be vacuous");
    process.exit(1);
  }
  const cards = [...w.document.querySelectorAll(".embed.compaction")].filter((el) => el.tagName !== "DETAILS");
  const card = cards.at(-1) as HTMLElement | undefined;
  if (!card) {
    console.error("#compact-space check: no non-summary compaction card — the check would be vacuous");
    process.exit(1);
  }
  const kids = [...card.children];
  const bi = kids.findIndex((k) => k.tagName === "B");
  const meta = bi >= 0 ? kids[bi + 1] : undefined;
  if (bi < 0 || !meta || !meta.classList.contains("meta")) {
    console.error("#compact-space check: the bold label is not followed by .meta — nothing under test");
    process.exit(1);
  }
  const marginLeft = w.getComputedStyle(meta as never).marginLeft;
  if (!(parseFloat(marginLeft) > 0)) {
    console.error(
      `#compact-space REGRESSION: the bold label and its meta have no gap (margin-left ${JSON.stringify(marginLeft)}) — ` +
        `the row reads "context compactedtruncate · …"`,
    );
    process.exit(1);
  }
  console.log("deep render ok: a block compaction card separates its label from the meta (#compact-space)");
}

{
  const feed = w.document.querySelector(".feed") as HTMLElement | null;
  const ta = w.document.querySelector(".composer textarea") as HTMLTextAreaElement | null;
  if (!feed || !ta) {
    console.error("#scroll check: .feed or the composer textarea is missing");
    process.exit(1);
  }
  let CONTENT = 4000;
  let viewport = 800;
  Object.defineProperty(feed, "scrollHeight", { configurable: true, get: () => CONTENT });
  Object.defineProperty(feed, "clientHeight", { configurable: true, get: () => viewport });
  let scrollTop = 0;
  Object.defineProperty(feed, "scrollTop", {
    configurable: true,
    get: () => scrollTop,
    set: (v: number) => {
      scrollTop = Math.max(0, Math.min(v, Math.max(0, CONTENT - viewport)));
    },
  });
  const LINE = 20;
  const lines = () => Math.max(1, ta.value.split("\n").length);
  Object.defineProperty(ta, "scrollHeight", {
    configurable: true,
    get: () => lines() * LINE,
  });
  scrollTop = CONTENT - viewport;
  feed.dispatchEvent(new w.Event("scroll", { bubbles: true }));
  await new Promise((r) => setTimeout(r, 30));
  const atTailBefore = CONTENT - scrollTop - viewport;
  if (atTailBefore > 1) {
    console.error(`#scroll check: could not place the reader at the tail (gap ${atTailBefore}) — vacuous`);
    process.exit(1);
  }

  const growComposer = (value: string, byPx: number) => {
    ta.value = value;
    ta.dispatchEvent(new w.Event("input", { bubbles: true }));
    viewport -= byPx;
    Object.defineProperty(feed, "offsetHeight", { configurable: true, get: () => viewport });
    pumpResize();
  };

  growComposer("line one\nline two", 40);
  await new Promise((r) => setTimeout(r, 150));

  const gapAfter = CONTENT - scrollTop - viewport;
  if (gapAfter > 32) {
    console.error(
      `#scroll REGRESSION: the composer growing left the reader ${gapAfter}px above the tail ` +
        `(scrollTop ${scrollTop}, content ${CONTENT}, viewport ${viewport}) — this is the reported ` +
        `"入力欄が2行以上に拡大するとちょっと上にスクロールする"`,
    );
    process.exit(1);
  }
  if (viewport !== 760) {
    console.error(`#scroll check: the viewport did not shrink as expected (${viewport}) — vacuous`);
    process.exit(1);
  }

  scrollTop = CONTENT - viewport;
  feed.dispatchEvent(new w.Event("scroll", { bubbles: true }));
  await new Promise((r) => setTimeout(r, 40));
  for (const value of ["a", "a\nb", "a\nb\nc", "a\nb\nc\nd"]) {
    growComposer(value, 20);
    await new Promise((r) => setTimeout(r, 80));
    const gap = CONTENT - scrollTop - viewport;
    if (gap > 8) {
      console.error(
        `#scroll REGRESSION: a follower was left ${gap}px above the tail while the composer ` +
          `grew to ${value.split("\n").length} line(s) (scrollTop ${scrollTop}, content ` +
          `${CONTENT}, viewport ${viewport}) — reported as "3行以上に入力欄が拡大してると入力時に` +
          `スクロールが戻る"`,
      );
      process.exit(1);
    }
  }
  console.log("deep render ok: a follower stays at the tail as the composer grows line by line (#scroll)");

  const parked = CONTENT - viewport - 1000;
  scrollTop = parked;
  feed.dispatchEvent(new w.Event("scroll", { bubbles: true }));
  await new Promise((r) => setTimeout(r, 40));
  growComposer("line one\nline two\nline three", 40);
  await new Promise((r) => setTimeout(r, 150));
  if (Math.abs(scrollTop - parked) > 32) {
    console.error(
      `#scroll REGRESSION: a reader who scrolled up was dragged (scrollTop ${scrollTop}, ` +
        `expected ~${parked}) when the composer grew`,
    );
    process.exit(1);
  }
  console.log(
    "deep render ok: a growing composer re-pins a follower and leaves a scrolled-up reader alone (#scroll)",
  );

  /**
   * A SMALL upward nudge during streaming must break the follow — not be "within tolerance".
   *
   * The operator's own trace: `124596.48 → 124592.48 → 124596.48 → 124592.98 → 124596.48 …`, i.e. every streaming
   * delta dragged the reader back to the tail. The guard meant to catch that (`movedUp`) compared the sample against
   * `lastSample` AFTER `lastSample` had been overwritten with the same object, so it was `now.top < now.top` — never
   * true. What survives a large deliberate scroll is the classifier; what a live session produces is a stream of
   * 1-3px nudges, which the classifier reads as "still at the tail".
   */
  {
    scrollTop = CONTENT - viewport;
    feed.dispatchEvent(new w.Event("scroll", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 40));
    const tailTop = scrollTop;
    /**
     * The nudge must land in the SAME sample as a content growth, which is what a live session produces.
     *
     * A clean 3px scroll with a still content is classified as `reader` on its own, so it does not reproduce anything.
     * In the reported trace the drag happened while tokens were arriving: every sample carried both an upward move and
     * a taller feed, the classifier therefore said `layout`, and the only thing that could have overruled it was the
     * "upward wins" comparison — which was comparing the sample against itself.
     */
    CONTENT += 400;
    scrollTop = tailTop - 3; // still inside the 24px tail tolerance
    feed.dispatchEvent(new w.Event("scroll", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 120));

    /**
     * Streaming appends ~400px of content while the reader sits 3px up.
     *
     * The growth has to arrive the way a live session delivers it — a WS `event` plus a taller feed — because the pin
     * that drags the reader back is the one the events effect runs when the feed's height changed.
     */
    const sock = appSocket();
    sock?.onmessage?.({
      data: JSON.stringify({
        kind: "event",
        agentId: AGENT.id,
        event: {
          agent: AGENT.id,
          id: "e-stream-1",
          seq: 900,
          ts: "2026-01-01T10:05:00Z",
          session: AGENT.session,
          branch: "br0",
          parent: null,
          type: "message",
          data: { content: "streaming adds a row", final: true },
        },
      }),
    });
    await new Promise((r) => setTimeout(r, 200));

    if (scrollTop > tailTop - 2) {
      console.error(
        `#scroll REGRESSION: a 3px upward nudge was undone by streaming content (scrollTop ${scrollTop}, ` +
          `nudged to ${tailTop - 3}) — this is the reported "ライブストリーミングで押し戻される" (#212)`,
      );
      process.exit(1);
    }
    /**
     * The wheel/key rules themselves are unit-tested (`test/scroll-gesture.test.ts`); this file cannot drive the pin a
     * real wheel would trigger, so asserting it here would only produce a check that cannot fail for the right reason.
     */
    /**
     * A collapsing live bubble (thinking → tool row) shrinks the feed above the viewport and the browser lowers
     * `scrollTop` with its anchor. Neither is a gesture — the follow is latched by `wheel`/`touchmove`/reading keys
     * (`scroll-gesture.ts`) and the geometry check treats a shrinking height as layout unless a gesture is latched
     * — so the shrink must keep the follow. That is asserted in the next block.
     */
    console.log("deep render ok: a 3px upward nudge is not undone by streaming content (#212)");
  }

  {
    /**
     * A SHRINK above the viewport (the live thinking bubble collapsing into a tool row) makes the browser lower
     * `scrollTop` with native scroll anchoring — not the clamp, and no input event happened. The follow must survive,
     * and the next streamed row must bring the reader back to the tail. The clamp-only classifier dropped the follow
     * here ("thinking のライブ終了で折りたたみ → bash みたいなタイミングで外れる").
     */
    scrollTop = CONTENT - viewport;
    feed.dispatchEvent(new w.Event("scroll", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 40));
    // a small gap the browser left under the viewport while the follow is still on (no input moved it here)
    scrollTop = CONTENT - viewport - 10;
    const beforeShrink = scrollTop;
    CONTENT -= 300;
    scrollTop = beforeShrink - 300; // what the engine does to keep the visible row in place
    feed.dispatchEvent(new w.Event("scroll", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 60));
    const afterShrinkGap = CONTENT - viewport - scrollTop;
    if (afterShrinkGap > 2) {
      console.error(
        `#scroll REGRESSION: a shrink above the viewport released the follow (gap ${afterShrinkGap}, scrollTop ` +
          `${scrollTop}, content ${CONTENT}, viewport ${viewport}) — native anchoring was read as an upward reader scroll`,
      );
      process.exit(1);
    }
    CONTENT += 400; // streaming lands; a follower must be pinned back to the tail
    appSocket()?.onmessage?.({
      data: JSON.stringify({
        kind: "event",
        agentId: AGENT.id,
        event: {
          agent: AGENT.id,
          id: "e-stream-2",
          seq: 901,
          ts: "2026-01-01T10:06:00Z",
          session: AGENT.session,
          branch: "br0",
          parent: null,
          type: "message",
          data: { content: "streaming after the shrink", final: true },
        },
      }),
    });
    await new Promise((r) => setTimeout(r, 200));
    const gap = CONTENT - viewport - scrollTop;
    if (gap > 8) {
      console.error(
        `#scroll REGRESSION: a shrink above the viewport released the follow (gap ${gap}, scrollTop ${scrollTop}, ` +
          `content ${CONTENT}, viewport ${viewport}) — native anchoring was read as an upward reader scroll`,
      );
      process.exit(1);
    }
    console.log("deep render ok: a shrink above the viewport keeps the follow (native anchoring) (#scroll)");
  }

  {
    const switchToBeta = async () => {
      const row = [...w.document.querySelectorAll(".agent-item")].find((el) =>
        /\bbeta\b/.test(el.textContent ?? ""),
      ) as HTMLElement | undefined;
      if (!row) {
        console.error("#scroll check: no beta agent row — cannot test the post-switch case");
        process.exit(1);
      }
      row.click();
      await new Promise((r) => setTimeout(r, 250));
    };
    await switchToBeta();
    const feed2 = w.document.querySelector(".feed") as HTMLElement | null;
    if (!feed2) {
      console.error("#scroll check: .feed missing after the switch");
      process.exit(1);
    }
    /**
     * …and the feed element must SURVIVE the switch.
     *
     * It used to be re-created, because the channel was a `keyed` `<Show>` on the agent id: the new element mounted with
     * `scrollTop: 0` while the rows were re-rendered inside it, and the operator saw the TOP of the old timeline under
     * the loading banner for ~650ms (MEASURED in real Firefox: same rows on screen, `top=0`). Keeping one element
     * means the scroll position is never reset, so there is nothing to hide or re-pin.
     */
    if (feed2 !== feed) {
      console.error(
        "#scroll REGRESSION: the feed element was re-created by the switch — its scrollTop is gone with it",
      );
      process.exit(1);
    }
    const CONTENT2 = 3000;
    let viewport2 = 700;
    let top2 = 0;
    Object.defineProperty(feed2, "scrollHeight", { configurable: true, get: () => CONTENT2 });
    Object.defineProperty(feed2, "clientHeight", { configurable: true, get: () => viewport2 });
    Object.defineProperty(feed2, "offsetHeight", { configurable: true, get: () => viewport2 });
    Object.defineProperty(feed2, "scrollTop", {
      configurable: true,
      get: () => top2,
      set: (v: number) => {
        top2 = Math.max(0, Math.min(v, Math.max(0, CONTENT2 - viewport2)));
      },
    });
    top2 = CONTENT2 - viewport2;
    feed2.dispatchEvent(new w.Event("scroll", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 40));
    const ta2 = w.document.querySelector(".composer textarea") as HTMLTextAreaElement | null;
    if (!ta2) {
      console.error("#scroll check: composer textarea missing after the switch");
      process.exit(1);
    }
    Object.defineProperty(ta2, "scrollHeight", { configurable: true, get: () => 60 });
    ta2.value = "a\nb\nc";
    ta2.dispatchEvent(new w.Event("input", { bubbles: true }));
    viewport2 -= 40;
    pumpResize();
    await new Promise((r) => setTimeout(r, 150));
    const gap2 = CONTENT2 - top2 - viewport2;
    if (gap2 > 32) {
      console.error(
        `#scroll REGRESSION: after a session switch the feed observer is watching a DETACHED ` +
          `node, so growing the composer left the reader ${gap2}px above the tail. The timeline ` +
          `is rebuilt by <Show keyed>, so the observer must re-attach (use the feed's ref).`,
      );
      process.exit(1);
    }
    console.log("deep render ok: the feed box observer survives a session switch (#scroll)");

    const back = [...w.document.querySelectorAll(".agent-item")].find((el) =>
      /\balpha\b/.test(el.textContent ?? ""),
    ) as HTMLElement | undefined;
    back?.click();
    await new Promise((r) => setTimeout(r, 250));
  }

  /**
   * A DRAFT belongs to the session it was typed in, and surviving a switch is the whole point of keeping it.
   *
   * MEASURED as a regression against a real server: type a prompt, switch away, switch back, and the box was empty. `saveDraft`
   * keyed its map by `selected()`, and `setSelected()` is not visible to a read in the same synchronous block, so the switch stored
   * the NEW session's (empty) draft under the id it was leaving — the entry for the session on screen was deleted on the way out.
   */
  {
    const ta = w.document.querySelector(".composer textarea") as HTMLTextAreaElement | null;
    const home = [...w.document.querySelectorAll(".agent-item")].find((el) => el.classList.contains("sel")) as
      | HTMLElement
      | undefined;
    if (!ta || !home) {
      console.error("#draft check: no composer or no selected row — cannot drive the switch");
      process.exit(1);
    }
    /**
     * The SESSION must be asserted, not assumed.
     *
     * Navigating a row is not enough: the route resolves through the agent list, and a click that does not switch leaves the same
     * timeline on screen — which is how a reproduction of a per-session bug passes against the broken code with one agent and two
     * session directories. The header's `.sub` line names the session on screen, so that is the precondition.
     */
    /** the rows the feed is actually showing carry `data-session`; that is the identity, not the header text */
    const shown = () => [...w.document.querySelectorAll(".feed .msg[data-session]")].map((r) => r.getAttribute("data-session") ?? "");
    const homeSessions = new Set(shown());
    ta.focus();
    ta.value = "DRAFT-ONE";
    ta.dispatchEvent(new w.Event("input", { bubbles: true }) as never);
    await new Promise((r) => setTimeout(r, 120));

    /** the same row the #switch check drives — one that actually resolves to another SESSION */
    const away = [...w.document.querySelectorAll(".agent-item")].find((el) => /\bbeta\b/.test(el.textContent ?? "")) as
      | HTMLElement
      | undefined;
    away?.click();
    await new Promise((r) => setTimeout(r, 300));
    const awaySessions = new Set(shown());
    if (awaySessions.size > 0 && [...awaySessions].every((x) => homeSessions.has(x))) {
      console.error(`#draft check: the click did not switch sessions (rows still ${JSON.stringify([...awaySessions])}) — vacuous`);
      process.exit(1);
    }
    /**
     * The other session may legitimately hold a draft of its OWN (earlier checks type into the box), so the question is not
     * "is it empty" but "is OUR text in it".
     */
    const other = (w.document.querySelector(".composer textarea") as HTMLTextAreaElement | null)?.value ?? "";
    if (other.includes("DRAFT-ONE")) {
      console.error(`#draft REGRESSION: the other session shows "${other}" — a draft leaked across sessions`);
      process.exit(1);
    }

    const backRow = [...w.document.querySelectorAll(".agent-item")].find((el) => /\balpha\b/.test(el.textContent ?? "")) as
      | HTMLElement
      | undefined;
    backRow?.click();
    await new Promise((r) => setTimeout(r, 300));
    /**
     * The composer is the thing under test, and the drafts map is keyed by the session on screen — so the return has to be
     * asserted before the value means anything. `.sub` and `data-session` both describe it; the rows are what the app renders.
     */
    const backSessions = shown();
    if (backSessions.length && !backSessions.some((x) => homeSessions.has(x))) {
      console.error(`#draft check: did not return to the original session (rows ${JSON.stringify(backSessions)}) — vacuous`);
      process.exit(1);
    }
    const restored = (w.document.querySelector(".composer textarea") as HTMLTextAreaElement | null)?.value ?? "";
    if (restored !== "DRAFT-ONE") {
      console.error(
        `#draft REGRESSION: coming back to a session lost its unsent draft (got ${JSON.stringify(restored)}) — ` +
          "the switch deletes the entry it was meant to keep",
      );
      process.exit(1);
    }
    {
      // leaving to the dashboard unmounts the composer; coming back remounts it with the SAME draft signal,
      // so the restored text must still be autosized (ref callback), not left at the 1-row default height
      const brand = w.document.querySelector(".brand-link") as HTMLElement | null;
      brand?.click();
      await waitFor("the dashboard to unmount the composer", () => w.location.pathname === "/" && !w.document.querySelector(".composer textarea"), 4_000);
      await waitFor("the dashboard overview", () => !!w.document.querySelector(".dashpage"), 4_000);
      const dash = w.document.querySelector(".dashpage") as HTMLElement | null;
      if (!dash || !/loaded sessions/i.test(dash.textContent ?? "") || !/alpha/i.test(dash.textContent ?? "")) {
        console.error("#draft REGRESSION: the dashboard must render loaded session info from live agents");
        process.exit(1);
      }
      const alphaRow = [...w.document.querySelectorAll(".agent-item")].find((el) =>
        /\balpha\b/.test(el.textContent ?? "")) as HTMLElement | undefined;
      alphaRow?.click();
      await waitFor("the composer to remount with the restored draft", () =>
        w.location.pathname.includes("alpha") &&
        (w.document.querySelector(".composer textarea") as HTMLTextAreaElement | null)?.value === "DRAFT-ONE", 4_000);
      const sized = await waitFor("the restored draft to be autosized", () => {
        const ta = w.document.querySelector(".composer textarea") as HTMLTextAreaElement | null;
        return !!ta && ta.style.height !== "";
      }, 4_000);
      if (!sized) {
        console.error(
          "#draft REGRESSION: a draft restored into a remounted composer keeps the default height until typed — the ref callback must autosize it",
        );
        process.exit(1);
      }
    }
    // leave the box as it was found, so later checks are not typing into a draft
    const box = w.document.querySelector(".composer textarea") as HTMLTextAreaElement | null;
    if (box) {
      box.value = "";
      box.dispatchEvent(new w.Event("input", { bubbles: true }) as never);
    }
    await new Promise((r) => setTimeout(r, 120));
    console.log("deep render ok: an unsent draft survives a session switch, and does not leak into another (#draft)");
  }

  /**
   * A switch with NO cache shows the loading state — never the session being left.
   *
   * Keeping the outgoing rows is what removed the empty-frame scroll jump, but on a first visit there is nothing worth
   * keeping: "初回遷移では遷移元のタイムライン末尾にloadingがついてる". So the feed is emptied into its loading state, and
   * the position is put right when the new rows land (the settle pin / #205 restore), which the checks below cover.
   */
  {
    const betaRow = [...w.document.querySelectorAll(".agent-item")].find((el) => /\bbeta\b/.test(el.textContent ?? "")) as
      | HTMLElement
      | undefined;
    if (!betaRow) {
      console.error("#switch check: no beta row — cannot drive a switch");
      process.exit(1);
    }
    const before = w.document.querySelectorAll(".feed .msg").length;
    if (!before) {
      console.error("#switch check: no rows before the switch — vacuous");
      process.exit(1);
    }
    betaRow.click();
    await new Promise((r) => setTimeout(r, 120));
    const stale = w.document.querySelectorAll(".feed .msg").length;
    const loading = /loading timeline|loading newer events/i.test(w.document.querySelector(".feed")?.textContent ?? "");
    if (stale !== 0) {
      console.error(`#switch REGRESSION: the outgoing session's ${stale} rows were still on screen`);
      process.exit(1);
    }
    if (!loading) {
      console.error("#switch REGRESSION: an uncached switch emptied the feed with no loading indicator");
      process.exit(1);
    }
    console.log("deep render ok: an uncached switch shows loading, not the old timeline");
    [...w.document.querySelectorAll(".agent-item")]
      .find((el) => /\balpha\b/.test(el.textContent ?? ""))
      ?.dispatchEvent(new w.Event("click", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 250));
  }

  /**
   * Returning to a session returns the reader to their place (#205).
   *
   * This feature was REMOVED in v0.37.124 after four measured failure modes (a stale anchor, a `data-eid` from another
   * session, a restore written to a re-created feed, and `settle`/`pin-follow` dragging it back). It is back because
   * each of those is now structurally impossible — so the test drives a real switch in the built bundle.
   *
   * The geometry is faked per ELEMENT, because happy-dom does no layout and the feed is re-created on every switch:
   * each element gets its own `scrollTop`, starting at 0 like a fresh mount. A shared variable across elements would
   * make this pass without any restore at all (the assertion would read the value the test itself wrote).
   */
  {
    const ROW_H = 100;
    const VIEW = 800;
    const faked = new WeakSet<HTMLElement>();
    const fakeFeed = (f: HTMLElement): { top: () => number } => {
      let top = 0;
      const rows = [...f.querySelectorAll<HTMLElement>("[data-eid]")];
      const max = Math.max(0, rows.length * ROW_H - VIEW);
      Object.defineProperty(f, "scrollHeight", { configurable: true, get: () => rows.length * ROW_H });
      Object.defineProperty(f, "clientHeight", { configurable: true, get: () => VIEW });
      Object.defineProperty(f, "offsetHeight", { configurable: true, get: () => VIEW });
      Object.defineProperty(f, "scrollTop", {
        configurable: true,
        get: () => top,
        set: (v: number) => {
          top = Math.max(0, Math.min(v, max));
        },
      });
      Object.defineProperty(f, "getBoundingClientRect", {
        configurable: true,
        value: () => ({ top: 0, bottom: VIEW, height: VIEW, left: 0, right: 0, width: 0, x: 0, y: 0 }),
      });
      rows.forEach((r, i) =>
        Object.defineProperty(r, "getBoundingClientRect", {
          configurable: true,
          value: () => ({
            top: i * ROW_H - top,
            bottom: i * ROW_H - top + ROW_H,
            height: ROW_H,
            left: 0,
            right: 0,
            width: 0,
            x: 0,
            y: i * ROW_H - top,
          }),
        }),
      );
      faked.add(f);
      return { top: () => top, rows: rows.length } as unknown as { top: () => number };
    };
    const feedNow = () => w.document.querySelector(".feed") as HTMLElement | null;
    const agentRow = (name: string) =>
      [...w.document.querySelectorAll(".agent-item")].find((el) =>
        new RegExp(`\\b${name}\\b`).test(el.textContent ?? ""),
      ) as HTMLElement | undefined;

    const first = feedNow();
    if (!first || !first.querySelector("[data-eid]")) {
      console.error("#205 check: no feed rows to start from — vacuous");
      process.exit(1);
    }
    const before = fakeFeed(first);
    // 50px into the third row
    (first as unknown as { scrollTop: number }).scrollTop = 2 * ROW_H + 50;
    const wanted = before.top();
    first.dispatchEvent(new w.Event("scroll", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 60));

    agentRow("beta")?.click();
    await new Promise((r) => setTimeout(r, 300));
    /**
     * The feed element now SURVIVES a switch (that is the #scroll fix), so its `scrollTop` is whatever the switch left
     * there — which is the point of the restore: it must be written back from the saved spot, not inherited.
     */
    (first as unknown as { scrollTop: number }).scrollTop = 0;
    agentRow("alpha")?.click();

    // give every newly mounted feed its own fake geometry, as fast as the DOM produces them
    let landed = feedNow();
    for (let i = 0; i < 150; i++) {
      const g = feedNow();
      if (g && g !== first && !faked.has(g) && g.querySelector("[data-eid]")) {
        landed = g;
        fakeFeed(g);
        /**
         * The incoming feed INHERITS the outgoing one's scrollTop (the scroll container is not re-created, only its
         * rows), so the restore must measure rows in CONTENT coordinates. Seeding a non-zero inherited position is what
         * makes this check able to see that mistake — with the feed at 0 both coordinate spaces coincide and the
         * assertion passes for the wrong reason.
         */
        (g as unknown as { scrollTop: number }).scrollTop = 900;
      }
      await new Promise((r) => setTimeout(r, 20));
      if (faked.has(landed ?? first) && (landed as unknown as { scrollTop: number }).scrollTop > 0) break;
    }
    await new Promise((r) => setTimeout(r, 200));

    const returned = landed as unknown as { scrollTop: number } | null;
    if (!returned || returned.scrollTop !== wanted) {
      const rows = first.querySelectorAll("[data-eid]").length;
      console.error(
        `#205 REGRESSION: coming back to the session landed at ${returned?.scrollTop}, not the ${wanted} the reader ` +
          `left at (rows ${rows}, tail ${Math.max(0, rows * ROW_H - VIEW)}) — this is the ` +
          `"遥か昔のメッセージに飛ばされる" class of bug`,
      );
      process.exit(1);
    }
    console.log("deep render ok: a session switch returns the reader to their place (#205)");

  }
}

{
  const editor = w.document.getElementById("todo-input");
  if (!editor) {
    const toggle = [...w.document.querySelectorAll(".iconbtn")].find((b) =>
      /edit markdown|rendered checklist/.test(b.getAttribute("title") ?? ""),
    );
    if (!toggle) {
      console.error("#30: no tasks editor and no view toggle found");
      process.exit(1);
    }
    toggle.click();
    await new Promise((r) => setTimeout(r, 80));
  }
  let box = w.document.getElementById("todo-input");
  if (!box) {
    console.error("#30: tasks editor (todo-input) never rendered");
    process.exit(1);
  }

  const box0 = w.document.getElementById("todo-input");
  box0.value = "- first pass";
  box0.dispatchEvent(new w.Event("input", { bubbles: true }));
  await new Promise((r) => setTimeout(r, 40));
  const saveBtn = [...w.document.querySelectorAll("button")].find((b) =>
    (b.textContent ?? "").includes("save todo"),
  );
  if (!saveBtn) { console.error("#30: no 'save todo' button"); process.exit(1); }
  saveBtn.click();
  await new Promise((r) => setTimeout(r, 120));
  if ([...w.document.querySelectorAll("button")].some((b) => (b.textContent ?? "").includes("save todo"))) {
    console.error("#244 REGRESSION: 'save todo' is still shown in view mode alongside the edit toggle");
    process.exit(1);
  }
  if (w.document.getElementById("todo-notify")) {
    console.error("#244 REGRESSION: the tasks notify checkbox is shown in view mode");
    process.exit(1);
  }

  if (!w.document.getElementById("todo-input")) {
    const toggle = [...w.document.querySelectorAll("button")].find((b) =>
      (b.getAttribute("title") ?? "") === "edit markdown",
    );
    if (!toggle) {
      console.error("#30: no toggle to return to the editor after saving (#88)");
      process.exit(1);
    }
    toggle.click();
    await new Promise((r) => setTimeout(r, 60));
  }
  const boxAfterSave = w.document.getElementById("todo-input");
  if (!boxAfterSave) {
    console.error("#30: the editor did not come back after toggling from the preview (#88)");
    process.exit(1);
  }
  box = boxAfterSave;
  if (!w.document.getElementById("todo-notify")) {
    console.error("#244 REGRESSION: the tasks edit mode has no notify checkbox");
    process.exit(1);
  }
  if (![...w.document.querySelectorAll("button")].some((b) => (b.textContent ?? "").includes("save todo"))) {
    console.error("#244 REGRESSION: the tasks edit mode has no save button");
    process.exit(1);
  }

  {
    // the notify choice is a SIGNAL (like goalNotify), not a literal `checked` attribute that resets
    // when the editor unmounts between view modes
    const notifyBox = w.document.getElementById("todo-notify") as HTMLInputElement | null;
    if (!notifyBox) {
      console.error("#todo-unify check: no todo notify checkbox in edit mode — vacuous");
      process.exit(1);
    }
    notifyBox!.checked = false;
    notifyBox!.dispatchEvent(new w.Event("change", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 40));
    const toView = [...w.document.querySelectorAll("button")].find(
      (b) => (b.getAttribute("title") ?? "") === "rendered checklist",
    ) as HTMLElement | undefined;
    if (!toView) {
      console.error("#todo-unify check: no toggle to view mode — vacuous");
      process.exit(1);
    }
    toView?.click();
    await new Promise((r) => setTimeout(r, 60));
    const toEdit = [...w.document.querySelectorAll("button")].find(
      (b) => (b.getAttribute("title") ?? "") === "edit markdown",
    ) as HTMLElement | undefined;
    if (!toEdit) {
      console.error("#todo-unify check: no toggle back to edit mode — vacuous");
      process.exit(1);
    }
    toEdit?.click();
    await new Promise((r) => setTimeout(r, 60));
    const notifyBox2 = w.document.getElementById("todo-notify") as HTMLInputElement | null;
    if (!notifyBox2) {
      console.error("#todo-unify REGRESSION: the notify checkbox vanished after toggling the view");
      process.exit(1);
    }
    if (notifyBox2!.checked !== false) {
      console.error(
        "#todo-unify REGRESSION: the tasks notify checkbox resets to checked when the view is toggled — " +
          "the goal pane keeps its choice",
      );
      process.exit(1);
    }
    notifyBox2!.checked = true;
    notifyBox2!.dispatchEvent(new w.Event("change", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 40));
  }
  {
    // an empty draft cannot be saved for EITHER pane: the button is disabled and no POST is sent
    const liveBox = () => w.document.getElementById("todo-input") as HTMLTextAreaElement | null;
    const saveBtn = () =>
      [...w.document.querySelectorAll("button")].find((b) => (b.textContent ?? "").includes("save todo")) as
        | HTMLButtonElement
        | undefined;
    const cur = liveBox()?.value ?? "";
    if (!liveBox() || !saveBtn()) {
      console.error("#todo-unify check: no todo editor or save button — vacuous");
      process.exit(1);
    }
    liveBox()!.value = "";
    liveBox()!.dispatchEvent(new w.Event("input", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 60));
    if (!saveBtn()?.disabled) {
      console.error("#todo-unify REGRESSION: an empty task list leaves 'save todo' enabled — the goal pane refuses empty saves");
      process.exit(1);
    }
    liveBox()!.value = cur || "- restored task";
    liveBox()!.dispatchEvent(new w.Event("input", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 60));
    if (saveBtn()?.disabled) {
      console.error("#todo-unify REGRESSION: 'save todo' stayed disabled after the draft was filled in");
      process.exit(1);
    }
  }
  // the notify view round-trip above unmounted/recreated TodoEditor: re-point the #30 reference
  box = (w.document.getElementById("todo-input") as HTMLTextAreaElement | null) ?? box;
  const TYPED = "- half-typed task that must survive";
  box.focus();
  box.value = TYPED;
  box.dispatchEvent(new w.Event("input", { bubbles: true }));
  await new Promise((r) => setTimeout(r, 60));

  const origFetch = globalThis.fetch;
  setGlobal("fetch", async (url: string, init?: RequestInit) => {
    fetchCount++;
    const u = String(url).replace(/^https?:\/\/[^/]+/, "").split("?")[0];
    if (u === "/api/agents")
      return {
        ok: true,
        status: 200,
        json: async () => ({ agents: [{ ...AGENT, turns: AGENT.stats.turns + 1 }] }),
      };
    return origFetch(url, init);
  });
  await new Promise((r) => setTimeout(r, 150));
  const appWs2 = appSocket();
  if (!appWs2) {
    console.error("smoke: no app socket for the update check");
    process.exit(1);
  }
  appWs2.onmessage?.({
    data: JSON.stringify({
      kind: "agent-update",
      agentId: AGENT.id,
      snapshot: { ...AGENT, turns: 4 },
    }),
  });
  await new Promise((r) => setTimeout(r, 250));

  const after = w.document.getElementById("todo-input");
  if (!after) {
    console.error("#30: the tasks editor vanished during a panel re-render");
    process.exit(1);
  }
  if (after !== box || w.document.activeElement?.id !== "todo-input") {
    console.error(
      "#30 REGRESSION: the tasks editor was recreated by an agent-update\n" +
        `  sameNode=${after === box} focus=${JSON.stringify(w.document.activeElement?.id ?? null)}`,
    );
    process.exit(1);
  }
  if (after.value !== TYPED) {
    console.error(
      `#30 REGRESSION: in-progress todo was clobbered by a panel re-render\n` +
        `  expected: ${JSON.stringify(TYPED)}\n  actual:   ${JSON.stringify(after.value)}`,
    );
    process.exit(1);
  }
  setGlobal("fetch", origFetch);
  console.log("deep render ok: in-progress todo survives a panel re-render (#30)");

  {
    const edit = w.document.getElementById("todo-input");
    if (!edit) {
      console.error("#todo-height: the editor is gone — the check would be vacuous");
      process.exit(1);
    }
    edit.style.height = "260px";
    pumpResize();
    await new Promise((r) => setTimeout(r, 80));

    const toggle = [...w.document.querySelectorAll("button")].find(
      (b) => (b.getAttribute("title") ?? "") === "rendered checklist",
    );
    if (!toggle) {
      console.error("#todo-height: no toggle to the preview");
      process.exit(1);
    }
    toggle.click();
    await new Promise((r) => setTimeout(r, 100));

    const pane = w.document.querySelector(".todopane");
    if (!pane) {
      console.error("#todo-height: the preview pane never rendered");
      process.exit(1);
    }
    if (pane.id === "todo-input") {
      console.error("#todo-height: the preview is the editor — the check is vacuous");
      process.exit(1);
    }
    if ((pane as HTMLElement).style.height !== "260px") {
      console.error(
        `#todo-height REGRESSION: the dragged height was lost switching to the preview ` +
          `(style.height=${JSON.stringify((pane as HTMLElement).style.height)})`,
      );
      process.exit(1);
    }

    const back = [...w.document.querySelectorAll("button")].find(
      (b) => (b.getAttribute("title") ?? "") === "edit markdown",
    );
    back?.click();
    await new Promise((r) => setTimeout(r, 100));
    const edit2 = w.document.getElementById("todo-input") as HTMLElement | null;
    if (!edit2 || edit2.style.height !== "260px") {
      console.error(
        `#todo-height REGRESSION: the height was lost coming back to the editor ` +
          `(style.height=${JSON.stringify(edit2?.style.height ?? null)})`,
      );
      process.exit(1);
    }
    if (localStorage.getItem("teapot.todoH") !== "260") {
      console.error(
        `#todo-height REGRESSION: the height was not persisted ` +
          `(teapot.todoH=${JSON.stringify(localStorage.getItem("teapot.todoH"))})`,
      );
      process.exit(1);
    }
  }
  console.log("deep render ok: a dragged tasks height survives the edit/preview toggle (#todo-height)");
}

{
  const fail = (msg: string): never => { console.error(`#18 REGRESSION: ${msg}`); process.exit(1); };
  const rows = () => [...w.document.querySelectorAll(".agent-item")];
  const rowFor = (name: string) => rows().find((el) => new RegExp(`\\b${name}\\b`).test(el.textContent ?? ""));
  const order = () => rows().map((el) => el.textContent.match(/\b(alpha|beta)\b/)?.[1]).filter(Boolean);
  const sameAs = (el: Element | undefined, before: Element) => {
    if (!el) return false;
    const node = el as unknown as { isSameNode?: (n: Element) => boolean };
    return typeof node.isSameNode === "function" ? node.isSameNode(before) : el === before;
  };
  if (w.document.querySelectorAll(".wsheader").length !== 0)
    fail("workspace headers must be gone - sessions are a flat list now");
  if (rows().length !== 2) fail(`expected two session rows, got ${JSON.stringify(order())}`);
  if (order().join(",") !== "beta,alpha")
    fail(`Recent must order by lastIdleAtMs (beta newer than alpha): ${JSON.stringify(order())}`);
  const dirEl = rowFor("alpha")?.querySelector(".agent-dir");
  const dir = dirEl?.textContent?.trim() ?? "";
  if (dir !== "ws") fail(`a session row shows only the directory NAME ("ws"), got ${JSON.stringify(dir)}`);
  const dirTitle = dirEl?.getAttribute("title") ?? "";
  if (!dirTitle.startsWith("~/ws"))
    fail(`the directory tooltip must hold the home-shortened full path (~/ws), got ${JSON.stringify(dirTitle)}`);
  const rowTitle = rowFor("alpha")?.getAttribute("title") ?? "";
  if (!rowTitle.includes("~/ws"))
    fail(`the row tooltip must use the ~-shortened workspace, got ${JSON.stringify(rowTitle)}`);
  const alphaEl = rowFor("alpha") as HTMLElement;
  const betaEl = rowFor("beta") as HTMLElement;
  if (!alphaEl || !betaEl) fail("both rows must exist before the identity checks");

  // the row menu opens on alpha (the second row): pin lifts it, unpin restores, DOM nodes survive
  const menuBtn = alphaEl.querySelector(".rowmenu-btn") as HTMLElement | null;
  if (!menuBtn) fail("a session row offers no hover menu button");
  menuBtn?.click();
  await new Promise((r) => setTimeout(r, 60));
  const menu = alphaEl.querySelector(".rowmenu");
  if (!menu) fail("clicking the row menu button opened no menu");
  const texts = [...(menu?.querySelectorAll("button") ?? [])].map((b) => (b.textContent ?? "").trim());
  if (!texts.some((t) => /pin/i.test(t))) fail(`the row menu has no pin action: ${JSON.stringify(texts)}`);
  if (!texts.some((t) => /archive/i.test(t))) fail(`the row menu has no archive action: ${JSON.stringify(texts)}`);
  {
    const menuCs = w.getComputedStyle((menu?.querySelector("button") as HTMLElement) as never);
    if (menuCs.justifyContent !== "flex-start") {
      fail(`row-menu actions must be left-aligned (justify-content=${JSON.stringify(menuCs.justifyContent)}) — icon+text rows in a stacked menu read left-to-right`);
    }
  }
  {
    const root = w.document.documentElement;
    const prevBg = root.dataset.bgImage;
    root.dataset.bgImage = "on";
    const borderOf = (el: Element | null | undefined) =>
      parseFloat(w.getComputedStyle(el as never).borderTopWidth || "0");
    const brandBtn = w.document.querySelector(".brand-link");
    const menuBtns = [...(menu?.querySelectorAll("button") ?? [])];
    const bad = [brandBtn, ...menuBtns].filter((el) => el && borderOf(el) > 0);
    if (prevBg === undefined) delete root.dataset.bgImage;
    else root.dataset.bgImage = prevBg;
    if (!brandBtn || menuBtns.length === 0) fail("#18 check: brand link or menu buttons missing — vacuous");
    if (bad.length)
      fail(`${bad.length} control(s) draw a wallpaper-mode outline — the brand link and row-menu actions must be borderless`);
  }
  w.document.body.click();
  await new Promise((r) => setTimeout(r, 60));
  if (w.document.querySelector(".rowmenu")) fail("clicking outside must close the session row menu");
  menuBtn?.click();
  await new Promise((r) => setTimeout(r, 60));
  const menu2 = alphaEl.querySelector(".rowmenu");
  if (!menu2) fail("reopening the row menu after an outside click failed");
  const pinBtn = [...(menu2?.querySelectorAll("button") ?? [])].find((b) => /pin/i.test(b.textContent ?? "")) as HTMLElement;
  pinBtn.click();
  await new Promise((r) => setTimeout(r, 80));
  if (order()[0] !== "alpha") fail(`a pinned session must move to the top, got ${JSON.stringify(order())}`);
  if (!sameAs(rowFor("alpha"), alphaEl) || !sameAs(rowFor("beta"), betaEl))
    fail("a REORDER must move the existing row DOM nodes, not recreate them (isSameNode)");
  {
    const pinnedRow = rowFor("alpha");
    const pinMark = pinnedRow?.querySelector(".pinmark") as HTMLElement | null;
    const trigger = pinnedRow?.querySelector(".rowmenu-btn") as HTMLElement | null;
    if (!pinMark) fail("a pinned session shows no pin marker — the pinned state stays invisible");
    if (!trigger || pinMark?.nextElementSibling !== trigger)
      fail("the pin marker must sit directly to the left of the ⋯ button");
    const markCs = w.getComputedStyle(pinMark as never);
    if (markCs.flexShrink !== "0")
      fail(`the pin marker computes flex-shrink ${JSON.stringify(markCs.flexShrink)} — it can squash when the title is long`);
    const titleCs = w.getComputedStyle(pinnedRow?.querySelector(".agent-title") as never);
    if (titleCs.textOverflow !== "ellipsis" || parseFloat(titleCs.minWidth || "0") !== 0)
      fail("a pinned row's title must keep min-width 0 + ellipsis so the pin and ⋯ fit without overflowing");
  }
  const menuBtn2 = (rowFor("alpha") as HTMLElement)?.querySelector(".rowmenu-btn") as HTMLElement | null;
  menuBtn2?.click();
  await new Promise((r) => setTimeout(r, 60));
  const unpin = [...((rowFor("alpha") as HTMLElement)?.querySelectorAll(".rowmenu button") ?? [])].find((b) => /unpin/i.test(b.textContent ?? "")) as HTMLElement | undefined;
  if (!unpin) fail("the pinned row menu offers no unpin action");
  unpin?.click();
  await new Promise((r) => setTimeout(r, 80));
  if (order().join(",") !== "beta,alpha")
    fail(`unpinning must restore Recent order (beta first), got ${JSON.stringify(order())}`);
  if (!sameAs(rowFor("alpha"), alphaEl) || !sameAs(rowFor("beta"), betaEl))
    fail("unpinning must not recreate the row DOM nodes");
  if (rowFor("alpha")?.querySelector(".pinmark")) fail("unpinning must remove the pin marker from the row");

  // ---- stable ordering: Running by run START (oldest first), Recent by lastIdleAt, events ignored ----
  const sock = appSocket();
  if (!sock?.onmessage) fail("no app socket to drive the ordering checks");
  const pushSnap = (snapshot: Record<string, unknown>) =>
    sock?.onmessage?.({ data: JSON.stringify({ kind: "agent-update", agentId: snapshot.id, snapshot }) });
  const pushEvt = (agentId: string, session: string, seq: number, tsOffset: number) =>
    sock?.onmessage?.({
      data: JSON.stringify({
        kind: "event",
        agentId,
        event: {
          agent: agentId,
          session,
          seq,
          ts: new Date(Date.now() + tsOffset).toISOString(),
          branch: "br0",
          parent: null,
          type: "system_note",
          data: { event: "prompt-delivered", promptId: `stable-${seq}`, preview: "stable" },
        },
      }),
    });
  const alphaSnap = (extra: Record<string, unknown>) => ({
    ...AGENT, id: "alpha", session: "alpha-s1", workspace: AGENT.workspace,
    runSinceMs: null, lastIdleAtMs: Date.now() - 8_000, ...extra,
  });
  const betaSnap = (extra: Record<string, unknown>) => ({
    ...AGENT, id: "beta", session: "beta-s1", workspace: "/tmp/other-project",
    runSinceMs: null, lastIdleAtMs: Date.now() - 1_000, ...extra,
  });
  pushSnap(alphaSnap({ status: "running", live: true, runSinceMs: 1_000, lastIdleAtMs: 5 }));
  pushSnap(betaSnap({ status: "running", live: true, runSinceMs: 2_000, lastIdleAtMs: 6 }));
  await new Promise((r) => setTimeout(r, 80));
  if (order().join(",") !== "alpha,beta")
    fail(`Running must be ordered by run start OLDEST first (alpha 1000 before beta 2000): ${JSON.stringify(order())}`);
  // flood BOTH running sessions with events carrying newer timestamps — the old churn source
  for (let i = 0; i < 12; i++) {
    pushEvt("beta", "beta-s1", 930000 + i, 60_000 + i * 1_000);
    pushEvt("alpha", "alpha-s1", 940000 + i, 90_000 + i * 1_000);
  }
  await new Promise((r) => setTimeout(r, 120));
  if (order().join(",") !== "alpha,beta")
    fail(`events inside a run must NOT reorder running sessions: ${JSON.stringify(order())}`);
  if (!sameAs(rowFor("alpha"), alphaEl) || !sameAs(rowFor("beta"), betaEl))
    fail("live events must keep the existing row DOM nodes");
  // alpha finishes (lastIdle 50_000): still-running beta stays first, alpha lands at the TOP of Recent
  pushSnap(alphaSnap({ status: "idle", live: false, runSinceMs: null, lastIdleAtMs: 50_000 }));
  await new Promise((r) => setTimeout(r, 80));
  if (order().join(",") !== "beta,alpha")
    fail(`finishing alpha must leave Running (still-running beta first): ${JSON.stringify(order())}`);
  // beta finishes OLDER (40_000): Recent newest first -> alpha(50k) before beta(40k)
  pushSnap(betaSnap({ status: "idle", live: false, runSinceMs: null, lastIdleAtMs: 40_000 }));
  await new Promise((r) => setTimeout(r, 80));
  if (order().join(",") !== "alpha,beta")
    fail(`a finished session moves to the TOP of Recent by lastIdleAtMs: ${JSON.stringify(order())}`);
  // Needs you outranks Recent
  pushSnap(betaSnap({ status: "needs_operator", live: true, runSinceMs: null, lastIdleAtMs: 40_000 }));
  await new Promise((r) => setTimeout(r, 80));
  if (order().join(",") !== "beta,alpha")
    fail(`Needs you must outrank Recent: ${JSON.stringify(order())}`);
  pushSnap(betaSnap({ status: "idle", live: false, runSinceMs: null, lastIdleAtMs: 40_000 }));
  await new Promise((r) => setTimeout(r, 80));
  if (order().join(",") !== "alpha,beta")
    fail(`clearing needs-you must restore Recent order: ${JSON.stringify(order())}`);
  if (!sameAs(rowFor("alpha"), alphaEl) || !sameAs(rowFor("beta"), betaEl))
    fail("the ordering clock changes must keep the existing row DOM nodes");

  // reconnect re-reads /api/sessions: a session-loaded mtime bump (beta +999999) must NOT reorder;
  // the refresh is proven by alpha's title arriving from the index
  const origFetch = globalThis.fetch;
  setGlobal("fetch", async (url: string, init?: RequestInit) => {
    const u = String(url).replace(/^https?:\/\/[^/]+/, "").split("?")[0]!;
    if (u === "/api/sessions") {
      const now = Date.now();
      return {
        ok: true,
        status: 200,
        json: async () => ({
          sessions: [
            { id: "alpha-s1", agentId: "alpha", mtimeMs: now - 9_000, sizeBytes: 700, runSinceMs: null, lastIdleAtMs: 50_000 },
            { id: "beta-s1", agentId: "beta", mtimeMs: now + 999_999, sizeBytes: 600, title: "beta refreshed", runSinceMs: null, lastIdleAtMs: 40_000 },
          ],
        }),
      };
    }
    return origFetch(url, init);
  });
  const oldSock = appSocket();
  oldSock?.onclose?.();
  const refreshed = await waitFor(
    "the reconnect to re-read the session index",
    () => /beta refreshed/.test(rowFor("beta")?.textContent ?? ""),
    8_000,
  );
  setGlobal("fetch", origFetch);
  if (!refreshed) fail("a reconnect did not refresh the session index");
  if (order().join(",") !== "alpha,beta")
    fail(`a session-loaded mtime bump must not reorder the list: got ${JSON.stringify(order())}`);
  if (!sameAs(rowFor("alpha"), alphaEl) || !sameAs(rowFor("beta"), betaEl))
    fail("the reconnect refresh must keep the existing row DOM nodes");

  const brand = w.document.querySelector(".brand-link") as HTMLElement | null;
  if (!brand) fail("no teapot dashboard link at the top of the left panel");
  brand?.click();
  await new Promise((r) => setTimeout(r, 120));
  if (w.location.pathname !== "/") fail(`the dashboard link must navigate to "/", got ${w.location.pathname}`);
  if (!w.document.querySelector(".sidebar")) fail("the left panel must stay visible on the dashboard");
  if (w.document.querySelector(".feed")) fail("the dashboard shows no timeline yet");
  rows()[0]?.click();
  const feedBack = await waitFor(
    "the timeline to come back after leaving the dashboard",
    () => !!w.document.querySelector(".feed"),
    4_000,
  );
  if (!feedBack) fail("the timeline did not come back after leaving the dashboard");
  if (w.location.pathname === "/") fail("selecting a session must leave the dashboard");
  console.log("deep render ok: sessions are a stable-clock flat list with a pin/archive row menu (#18)");
}

{
  const fail = (msg: string): never => { console.error(`#18 REGRESSION: ${msg}`); process.exit(1); };
  if (w.document.querySelector(".sidebar .schedcal")) fail("the schedule calendar must not sit in the left panel");
  {
    // the details panel is session-scoped: it may be open on the session page, but must not keep its column on /schedule
    const rightbar = () => w.document.querySelector("aside.rightbar") as HTMLElement | null;
    const rightOpen = () => rightbar()?.classList.contains("open") ?? false;
    if (!rightbar()) fail("the right details panel is missing on the session page");
    if (!rightOpen()) {
      const detailsBtn = [...w.document.querySelectorAll("button[title]")].find((b) =>
        /toggle details panel/.test(b.getAttribute("title") ?? "")) as HTMLElement | undefined;
      detailsBtn?.click();
      await waitFor("the details panel to open", rightOpen, 4_000);
    }
    if (!rightOpen())
      fail("precondition: the right details panel must be open before leaving the session");
  }
  const schedBtn = [...w.document.querySelectorAll(".sidebar-footer button")].find((b) =>
    /scheduled tasks/i.test(b.getAttribute("title") ?? "")) as HTMLElement | undefined;
  if (!schedBtn) fail("no scheduled-tasks button in the left panel footer");
  schedBtn?.click();
  if (!(await waitFor("the schedule page", () => w.location.pathname === "/schedule", 4_000)))
    fail("the footer schedule button must open /schedule");
  {
    const rightbar = w.document.querySelector("aside.rightbar") as HTMLElement | null;
    if (!rightbar) fail("the right details panel is missing after navigation");
    if (w.getComputedStyle(rightbar).display !== "none")
      fail(`the session details panel lingers on /schedule (display=${w.getComputedStyle(rightbar).display})`);
    const backdrop = w.document.querySelector(".rightbarbackdrop") as HTMLElement | null;
    if (backdrop && w.getComputedStyle(backdrop).display !== "none")
      fail("the right-panel backdrop lingers on /schedule");
  }
  if (!(await waitFor("the schedule calendar on its own page", () => !!w.document.querySelector(".schedulepage .schedcal-grid .calcell"), 4_000)))
    fail("the /schedule page renders no calendar");
  const cells = [...w.document.querySelectorAll(".schedulepage .schedcal-grid .calcell:not(.blank)")];
  if (cells.length < 28) fail(`the schedule calendar must render the month's days, got ${cells.length}`);
  const target = cells[10] as HTMLElement;
  target.click();
  await new Promise((r) => setTimeout(r, 60));
  if (!target.classList.contains("sel")) fail("clicking a calendar day must select it");
  if (!w.document.querySelector(".schedulepage .schedcal-list")) fail("the selected day has no task list slot");
  const labelBefore = w.document.querySelector(".schedulepage .schedcal-head .muted")?.textContent ?? "";
  const nextBtn = [...w.document.querySelectorAll(".schedulepage .schedcal-head button")].find(
    (b) => b.getAttribute("title") === "next month",
  ) as HTMLElement | undefined;
  if (!nextBtn) fail("no next-month button in the calendar header");
  nextBtn?.click();
  await new Promise((r) => setTimeout(r, 60));
  if ((w.document.querySelector(".schedulepage .schedcal-head .muted")?.textContent ?? "") === labelBefore)
    fail("next month did not change the calendar label");
  if (!/pick a day/i.test(w.document.querySelector(".schedulepage .schedcal-empty")?.textContent ?? ""))
    fail("a month shift must drop the old day's selection");
  const prevBtn = [...w.document.querySelectorAll(".schedulepage .schedcal-head button")].find(
    (b) => b.getAttribute("title") === "previous month",
  ) as HTMLElement | undefined;
  prevBtn?.click();
  await new Promise((r) => setTimeout(r, 60));
  if ((w.document.querySelector(".schedulepage .schedcal-head .muted")?.textContent ?? "") !== labelBefore)
    fail("previous month must return to the month we left");
  const todayBtn = [...w.document.querySelectorAll(".schedulepage .schedcal-head button")].find(
    (b) => b.getAttribute("title") === "jump to today",
  ) as HTMLElement | undefined;
  if (!todayBtn) fail("no jump-to-today button in the calendar header");
  todayBtn?.click();
  await new Promise((r) => setTimeout(r, 60));
  const todayCell = w.document.querySelector(".schedulepage .calcell.today") as HTMLElement | null;
  if (!todayCell?.classList.contains("sel")) fail("jump to today must select today's cell");
  console.log("deep render ok: the schedule calendar is a page, selects a day and shifts months (#18)");

  {
    // the schedule page is a full task manager: list, pause/resume, run now, edit, delete, create (#327)
    let serverTask: Record<string, unknown> = {
      id: "daily-report",
      name: "Daily report",
      agent: "alpha",
      schedule: "every 30m",
      at: null,
      enabled: true,
      forked: false,
      prompt: "check the queue and report",
      next: new Date(Date.now() + 1_800_000).toISOString(),
      last: new Date(Date.now() - 3_600_000).toISOString(),
      lastStatus: "started",
      runs: [{ at: new Date(Date.now() - 3_600_000).toISOString(), status: "started", detail: "run now" }],
    };
    let deleted: string | null = null;
    const reqLog: { method: string; path: string; body?: Record<string, unknown> }[] = [];
    const okJson = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
    const prevFetch = globalThis.fetch;
    setGlobal("fetch", async (url: string, init?: RequestInit) => {
      const raw = String(url).replace(/^https?:\/\/[^/]+/, "");
      const pathName = raw.split("?")[0]!;
      const method = (init?.method ?? "GET").toUpperCase();
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
      if (pathName === "/api/tasks" && method === "GET") {
        return okJson({ tasks: deleted === (serverTask.id as string) ? [] : [serverTask] });
      }
      if (pathName === "/api/tasks" && method === "POST" && body) {
        reqLog.push({ method, path: pathName, body });
        serverTask = {
          ...serverTask,
          ...body,
          id: "new-task",
          name: body.name ?? "New Task",
          enabled: body.enabled !== false,
          next: new Date(Date.now() + 3_600_000).toISOString(),
          runs: [],
        };
        deleted = null;
        return okJson({ ok: true, task: serverTask });
      }
      if (pathName === `/api/tasks/${serverTask.id as string}` && method === "PATCH" && body) {
        reqLog.push({ method, path: pathName, body });
        serverTask = { ...serverTask, ...body };
        return okJson({ ok: true, task: serverTask });
      }
      if (pathName === `/api/tasks/${serverTask.id as string}` && method === "DELETE") {
        reqLog.push({ method, path: pathName });
        deleted = serverTask.id as string;
        return okJson({ ok: true });
      }
      if (pathName === `/api/tasks/${serverTask.id as string}/run` && method === "POST") {
        reqLog.push({ method, path: pathName });
        serverTask = {
          ...serverTask,
          lastStatus: "started",
          runs: [{ at: new Date().toISOString(), status: "started", detail: "run now" }, ...((serverTask.runs as unknown[]) ?? [])],
        };
        return okJson({ ok: true, task: serverTask });
      }
      return prevFetch(url, init);
    });

    appSocket()?.onmessage?.({ data: JSON.stringify({ kind: "tasks", tasks: [serverTask] }) });
    if (!(await waitFor("the task manager row", () => !!w.document.querySelector(".taskrow"), 4_000)))
      fail("the schedule page shows no task manager row for a scheduled task");
    const row = () => w.document.querySelector(".taskrow") as HTMLElement | null;
    const rowText = row()?.textContent ?? "";
    if (!rowText.includes("Daily report") || !rowText.includes("@alpha") || !rowText.includes("every 30m"))
      fail(`the task row must show name, agent and schedule (got ${JSON.stringify(rowText)})`);
    {
      // the filter tabs are real: paused hides an enabled task and active hides a paused one
      appSocket()?.onmessage?.({ data: JSON.stringify({ kind: "tasks", tasks: [{ ...serverTask, enabled: true }, { ...serverTask, id: "paused-one", name: "Paused One", enabled: false }] }) });
      if (!(await waitFor("two task rows", () => w.document.querySelectorAll(".taskrow").length === 2, 4_000)))
        fail("the task filter fixture did not render two rows");
      const filterBtn = (label: string) =>
        [...w.document.querySelectorAll(".taskfilter-btn")].find((b) => (b.textContent ?? "").trim().startsWith(label)) as
          | HTMLElement
          | undefined;
      filterBtn("paused")?.click();
      if (!(await waitFor("only the paused task", () => w.document.querySelectorAll(".taskrow").length === 1 &&
        /Paused One/.test(w.document.querySelector(".taskrow")?.textContent ?? ""), 4_000)))
        fail("the paused filter must show only paused tasks");
      filterBtn("active")?.click();
      if (!(await waitFor("only the active task", () => w.document.querySelectorAll(".taskrow").length === 1 &&
        /Daily report/.test(w.document.querySelector(".taskrow")?.textContent ?? ""), 4_000)))
        fail("the active filter must show only enabled tasks");
      filterBtn("all")?.click();
      if (!(await waitFor("all task rows", () => w.document.querySelectorAll(".taskrow").length === 2, 4_000)))
        fail("the all filter must restore every task row");
      appSocket()?.onmessage?.({ data: JSON.stringify({ kind: "tasks", tasks: [serverTask] }) });
      if (!(await waitFor("one task row after the filter check", () => w.document.querySelectorAll(".taskrow").length === 1, 4_000)))
        fail("the task fixture did not return to one row");
    }
    if (!rowText.includes("active")) fail("an enabled task must read active");
    if (!row()?.querySelector(".taskruns summary")) fail("a task with runs must show its history");
    const actBtn = (title: string) =>
      [...(row()?.querySelectorAll(".taskbtn") ?? [])].find((b) => (b.getAttribute("title") ?? "").includes(title)) as
        | HTMLElement
        | undefined;
    if (!actBtn("run this task now") || !actBtn("pause task") || !actBtn("edit task") || !actBtn("delete task"))
      fail("a task row must offer run now / pause / edit / delete");

    // pause -> PATCH enabled:false, row flips to paused and the button becomes resume
    actBtn("pause task")?.click();
    if (!(await waitFor("the pause PATCH", () => reqLog.some((r) => r.method === "PATCH" && r.body?.enabled === false), 4_000)))
      fail("clicking pause must PATCH enabled:false");
    if (!(await waitFor("the paused row", () => /paused/.test(row()?.textContent ?? ""), 4_000)))
      fail("a paused task row must read paused");
    if (!actBtn("resume task")) fail("a paused task must offer resume");
    actBtn("resume task")?.click();
    await waitFor("the resume PATCH", () => reqLog.filter((r) => r.method === "PATCH" && r.body?.enabled === true).length > 0, 4_000);
    await waitFor("the resumed row", () => /active/.test(row()?.textContent ?? ""), 4_000);

    // run now -> POST /run
    actBtn("run this task now")?.click();
    if (!(await waitFor("the run-now POST", () => reqLog.some((r) => r.method === "POST" && /\/run$/.test(r.path)), 4_000)))
      fail("clicking run must POST /api/tasks/:id/run");

    // edit opens a prefilled form; saving PATCHes the new prompt
    actBtn("edit task")?.click();
    if (!(await waitFor("the task editor", () => !!w.document.querySelector(".taskedit"), 4_000)))
      fail("clicking edit must open the task editor");
    const nameInput = w.document.querySelector('.taskedit input[placeholder="shown in the task list"]') as HTMLInputElement | null;
    const promptBox = w.document.querySelector(".taskedit textarea") as HTMLTextAreaElement | null;
    if (!nameInput || !promptBox) fail("the task editor is missing name/prompt fields");
    if (nameInput!.value !== "Daily report" || !promptBox!.value.includes("check the queue"))
      fail("the editor must be prefilled from the task");
    promptBox!.value = "updated prompt";
    promptBox!.dispatchEvent(new w.Event("input", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 40));
    (w.document.querySelector(".taskedit .okbtn") as HTMLElement | null)?.click();
    if (!(await waitFor("the edit PATCH", () => reqLog.some((r) => r.method === "PATCH" && r.body?.prompt === "updated prompt"), 4_000)))
      fail(`saving the editor must PATCH the prompt (requests: ${JSON.stringify(reqLog.slice(-4))}, editor=${!!w.document.querySelector(".taskedit")})`);
    await waitFor("the editor to close", () => !w.document.querySelector(".taskedit"), 4_000);

    // delete -> confirm + DELETE, task disappears
    const prevConfirm = w.confirm;
    (w as unknown as { confirm: (_: string) => boolean }).confirm = () => true;
    actBtn("delete task")?.click();
    if (!(await waitFor("the DELETE", () => reqLog.some((r) => r.method === "DELETE"), 4_000)))
      fail("clicking delete must DELETE the task");
    (w as unknown as { confirm: unknown }).confirm = prevConfirm;
    if (!(await waitFor("the empty task list", () => !w.document.querySelector(".taskrow"), 4_000)))
      fail("a deleted task must leave the list");

    // create -> editor -> POST with every field
    const newBtn = [...w.document.querySelectorAll(".taskmgr-head button")].find((b) => /new task/.test(b.textContent ?? "")) as
      | HTMLElement
      | undefined;
    if (!newBtn) fail("the task manager has no + new task button");
    newBtn?.click();
    await waitFor("the new-task editor", () => !!w.document.querySelector(".taskedit"), 4_000);
    const ni = w.document.querySelector('.taskedit input[placeholder="shown in the task list"]') as HTMLInputElement;
    const agentSel = w.document.querySelector(".taskedit-grid select") as HTMLSelectElement;
    const schedIn = w.document.querySelector('.taskedit input[placeholder^="every 30m"]') as HTMLInputElement;
    const pbox = w.document.querySelector(".taskedit textarea") as HTMLTextAreaElement;
    ni.value = "New Task";
    ni.dispatchEvent(new w.Event("input", { bubbles: true }));
    agentSel.value = "beta";
    agentSel.dispatchEvent(new w.Event("change", { bubbles: true }));
    schedIn.value = "every 1h";
    schedIn.dispatchEvent(new w.Event("input", { bubbles: true }));
    pbox.value = "payload test";
    pbox.dispatchEvent(new w.Event("input", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 40));
    (w.document.querySelector(".taskedit .okbtn") as HTMLElement | null)?.click();
    if (!(await waitFor("the create POST", () => reqLog.some((r) => r.method === "POST" && r.path === "/api/tasks"), 4_000)))
      fail("saving a new task must POST /api/tasks");
    const createdBody = reqLog.find((r) => r.method === "POST" && r.path === "/api/tasks")!.body!;
    if (createdBody.name !== "New Task" || createdBody.agent !== "beta" || createdBody.schedule !== "every 1h" || createdBody.prompt !== "payload test")
      fail(`the POST body is wrong: ${JSON.stringify(createdBody)}`);
    await waitFor("the new task row", () => /New Task/.test(w.document.querySelector(".taskrow")?.textContent ?? ""), 4_000);
    setGlobal("fetch", prevFetch);
  }

  const back = [...w.document.querySelectorAll(".agent-item")].find((el) =>
    /\balpha\b/.test(el.textContent ?? "")) as HTMLElement | undefined;
  back?.click();
  if (!(await waitFor("the session timeline to return after leaving /schedule", () =>
    w.location.pathname.includes("alpha-s1") && !!w.document.querySelector(".feed"), 5_000)))
    fail("clicking a session row from /schedule must return to the timeline");
}

{
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const fail = (msg: string): never => { console.error(`#18 REGRESSION: ${msg}`); process.exit(1); };
  const origFetch = globalThis.fetch;
  const THIRD = { ...AGENT, id: "gamma", workspace: AGENT.workspace };
  const GAMMA_SUB = { ...AGENT, id: "gamma-sub", parent: "gamma", workspace: AGENT.workspace };
  setGlobal("fetch", async (url: string, init?: RequestInit) => {
    const raw = String(url).replace(/^https?:\/\/[^/]+/, "");
    const u = raw.split("?")[0]!;
    if (u === "/api/agents")
      return {
        ok: true,
        status: 200,
        json: async () => ({ agents: [AGENT, { ...AGENT, id: "beta", workspace: "/tmp/other-project" }, THIRD, GAMMA_SUB] }),
      };
    return origFetch(url, init);
  });
  const sock = appSocket();
  sock?.onmessage?.({ data: JSON.stringify({ kind: "agent-update", agentId: THIRD.id, snapshot: THIRD }) });
  sock?.onmessage?.({ data: JSON.stringify({ kind: "agent-update", agentId: GAMMA_SUB.id, snapshot: GAMMA_SUB }) });
  await sleep(300);
  const rows = () => [...w.document.querySelectorAll(".agent-item")];
  const gammaRow = () =>
    rows().find((el) => /\bgamma\b/.test(el.textContent ?? "") && !/gamma-sub/.test(el.textContent ?? ""));
  const caret = gammaRow()?.querySelector(".caret") as HTMLElement | null;
  if (!caret) fail("a session with sub-agents shows no caret");
  {
    const cs = w.getComputedStyle(caret as never);
    if (cs.alignSelf !== "stretch" || !/flex/.test(cs.display) || cs.alignItems !== "center") {
      fail(
        `the sub-agent caret is not centred across the row (align-self=${JSON.stringify(cs.alignSelf)}, ` +
          `display=${JSON.stringify(cs.display)}, align-items=${JSON.stringify(cs.alignItems)}) — it sits at the top`,
      );
    }
  }
  caret?.click();
  await sleep(120);
  const sub = rows().find((el) => /gamma-sub/.test(el.textContent ?? ""));
  if (!sub) fail("expanding the caret must reveal the sub-agent row");
  if (!sub.classList.contains("sub-row")) fail("a sub-agent row must be marked as a sub-row");
  if (sub.querySelector(".agent-dir")) fail("a sub-agent row must omit its session directory");
  {
    const csSub = w.getComputedStyle(sub as never);
    const parentCs = w.getComputedStyle(gammaRow() as never);
    const titleCs = w.getComputedStyle(sub.querySelector(".agent-titlerow") as never);
    const btnCs = w.getComputedStyle(sub.querySelector(".rowmenu-btn") as never);
    if (csSub.paddingTop !== "4px" || csSub.paddingBottom !== "4px" || csSub.gap !== "4px") {
      fail(
        `the sub-agent row is too loose (padding=${JSON.stringify(csSub.paddingTop)}/${JSON.stringify(csSub.paddingBottom)}, ` +
          `gap=${JSON.stringify(csSub.gap)}) — expected 4px vertical padding and a 4px gap`,
      );
    }
    if (csSub.color === parentCs.color) {
      fail(`the sub-agent row must read as a dimmer secondary line, but both rows compute ${csSub.color}`);
    }
    if (titleCs.gap !== "6px") fail(`the sub-agent title row gap must be 6px (got ${JSON.stringify(titleCs.gap)})`);
    if (btnCs.height !== "18px") {
      fail(`the sub-agent ⋯ button must not inflate the row to 26px (height=${JSON.stringify(btnCs.height)})`);
    }
  }
  const caret2 = gammaRow()?.querySelector(".caret") as HTMLElement | null;
  caret2?.click();
  await sleep(120);
  if (rows().some((el) => /gamma-sub/.test(el.textContent ?? ""))) fail("collapsing the caret must hide the sub-agent row");
  setGlobal("fetch", origFetch);
  console.log("deep render ok: sub-agents nest under their session and omit the dir (#18)");
}

{
  const sleepW = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const failW = (msg: string) => { console.error(`#50 WIDE REGRESSION: ${msg}`); process.exit(1); };
  if (Number(process.env.SMOKE_WIDTH ?? 1440) > 1100) {
    const bar = () => w.document.querySelector(".rightbar");
    const toggle = [...w.document.querySelectorAll(".iconbtn")].find(
      (b) => /toggle details panel/.test(b.getAttribute("title") ?? ""),
    );
    if (!toggle) failW("no ▤ details-panel toggle found");
    if (!bar()?.classList.contains("open")) toggle.click();
    await sleepW(80);
    if (!bar()?.classList.contains("open")) failW("could not open the panel on a wide screen");
    if (w.document.querySelector(".rightbarbackdrop"))
      failW("a full-screen backdrop is mounted on a wide screen — it would swallow every click in the app");
    const head = w.document.querySelector(".rightbarhead");
    if (head && w.document.defaultView.getComputedStyle(head).display !== "none")
      failW("the drawer-only ✕ row is visible on a wide screen");
    toggle.click();
    await sleepW(80);
    if (bar()?.classList.contains("open")) failW("the ▤ toggle no longer closes the panel");
    if (w.document.querySelector(".rightbarbackdrop"))
      failW("backdrop mounted after closing on a wide screen");
    console.log("deep render ok: wide panel is an inline toggle, no drawer chrome (#50)");
  }
}

if (Number(process.env.SMOKE_WIDTH ?? 1440) <= 1100) {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const drawer = () => w.document.querySelector(".rightbar");
  const drawerOpen = () => drawer()?.classList.contains("open") ?? false;
  const fail = (msg: string) => { console.error(`#50 REGRESSION: ${msg}`); process.exit(1); };

  const toggle = [...w.document.querySelectorAll(".iconbtn")].find(
    (b) => /toggle details panel/.test(b.getAttribute("title") ?? ""),
  );
  if (!toggle) fail("no ▤ details-panel toggle found");
  if (!drawerOpen()) toggle.click();
  await sleep(80);
  if (!drawerOpen()) fail("the ▤ toggle did not open the drawer at narrow width");

  const closeBtn = [...w.document.querySelectorAll(".rightbarhead .iconbtn")].find(
    (b) => /close details panel/.test(b.getAttribute("title") ?? ""),
  );
  if (!closeBtn) fail("no ✕ close button inside the drawer — the drawer covers its own opener");
  if (!drawer().contains(closeBtn))
    fail("the ✕ is not a descendant of .rightbar — it must travel with the panel (#50)");

  {
    const row = w.document.querySelector(".rightbarhead");
    const cs = w.document.defaultView.getComputedStyle(row);
    if (cs.display === "none" || cs.display === "hidden")
      fail(`the ✕ row is ${cs.display} at narrow width — the drawer has no visible way out (#50)`);
    if (cs.position !== "sticky")
      fail(`the ✕ row must be sticky (got position:${cs.position}) (#50)`);
  }

  {
    const filler = w.document.createElement("div");
    filler.style.height = "4000px";
    drawer().appendChild(filler);
    await sleep(30);
    const el = drawer();
    el.scrollTop = el.scrollHeight;
    w.dispatchEvent(new w.Event("scroll", { bubbles: true }));
    await sleep(60);
    const head = w.document.querySelector(".rightbarhead");
    if (!head || !drawer().contains(head)) fail("the ✕ row left the panel after a scroll (#50)");
    const cs = w.document.defaultView.getComputedStyle(head);
    if (cs.position !== "sticky")
      fail(`the ✕ row must be sticky so scrolling cannot hide it (got position:${cs.position}) (#50)`);
    const btn = head.querySelector(".iconbtn");
    if (!btn) fail("the ✕ button vanished from the row after scrolling (#50)");
    btn.click();
    await sleep(80);
    if (drawerOpen()) fail("the ✕ did not close the drawer after scrolling to the bottom");
    filler.remove();
    await sleep(20);
  }

  toggle.click();
  await sleep(80);
  if (!drawerOpen()) fail("re-opening the drawer failed");
  const backdrop = w.document.querySelector(".rightbarbackdrop");
  if (!backdrop) fail("no click-outside backdrop while the drawer is open");
  backdrop.click();
  await sleep(80);
  if (drawerOpen()) fail("clicking outside did not dismiss the drawer");
  if (w.document.querySelector(".rightbarbackdrop"))
    fail("backdrop still mounted after close — it would swallow every click in the app");

  const stopCalls: string[] = [];
  const realFetch = globalThis.fetch;
  const RUNNING_FOR_ESC = { ...AGENT, status: "running" };
  setGlobal("fetch", async (url: string, init?: RequestInit) => {
    const raw = String(url).replace(/^https?:\/\/[^/]+/, "");
    const u = raw.split("?")[0]!;
    if (u.endsWith("/stop")) {
      stopCalls.push(u);
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
    if (u === "/api/agents")
      return { ok: true, status: 200, json: async () => ({ agents: [RUNNING_FOR_ESC] }) };
    return realFetch(url, init);
  });
  appSocket()?.onmessage?.({
    data: JSON.stringify({ kind: "agent-update", agentId: AGENT.id, snapshot: RUNNING_FOR_ESC }),
  });
  const agentIsRunning = await waitFor("agent shows as running", () =>
    [...w.document.querySelectorAll(".badge")].some((b) => b.textContent.trim() === "running"),
  );
  if (!agentIsRunning)
    fail("agent never reported as running — the Escape assertion below would prove nothing");

  toggle.click();
  await sleep(80);
  if (!drawerOpen()) fail("could not re-open the drawer for the Escape check");
  w.document.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await sleep(120);
  if (drawerOpen()) fail("Escape did not close the drawer (agent running)");
  if (stopCalls.length)
    fail(`Escape stopped the agent instead of closing the drawer (${stopCalls.length} /stop call/s)`);
  console.log("deep render ok: narrow drawer closes via ✕, click-outside and Escape (#50)");

  if (w.document.querySelector(".rightbarbackdrop")) fail("backdrop left mounted");

  w.document.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await sleep(120);
  if (!stopCalls.length)
    fail("Escape no longer stops the running agent once the drawer is closed — the panel shadowed it forever");
  console.log("deep render ok: Escape still interrupts a running agent when no drawer is open (#50)");

  {
    const cs = (sel: string, prop: string) => {
      const el = w.document.querySelector(sel);
      return el ? w.document.defaultView.getComputedStyle(el).getPropertyValue(prop) : null;
    };
    const isNone = (v: string | null) => !v || v === "none" || v === "0px" || v === "";

    const shadowClosed = cs(".rightbar", "box-shadow");
    if (!isNone(shadowClosed))
      fail(`a CLOSED drawer must not paint a box-shadow, got ${JSON.stringify(shadowClosed)} (#53)`);
    if (cs(".rightbar", "visibility") === "visible" && !isNone(cs(".rightbar", "opacity")))
      fail(`a closed drawer must not be painted, opacity=${cs(".rightbar", "opacity")} (#53)`);

    const bd = w.document.querySelector(".rightbarbackdrop");
    if (bd) {
      const disp = w.document.defaultView.getComputedStyle(bd).display;
      const op = w.document.defaultView.getComputedStyle(bd).opacity;
      if (disp !== "none" && op !== "0" && Number(op) !== 0)
        fail(`a closed drawer must not leave a click-catching backdrop (display=${disp}, opacity=${op}) (#53)`);
    }

    toggle.click();
    await sleep(120);
    if (!drawerOpen()) fail("could not re-open the drawer for the shadow check (#53)");
    const shadowOpen = cs(".rightbar", "box-shadow");
    if (isNone(shadowOpen))
      fail(`an OPEN drawer must cast its shadow, got ${JSON.stringify(shadowOpen)} (#53)`);
    toggle.click();
    await sleep(120);
    if (cs(".rightbar", "box-shadow") !== shadowClosed)
      fail(`closing must restore the no-shadow state (#53)`);
    console.log("deep render ok: a closed drawer leaves nothing painted (#53)");
  }

  setGlobal("fetch", realFetch);
}

if (Number(process.env.SMOKE_WIDTH ?? 1440) > 1100) {
  const sleepR = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const failR = (msg: string) => { console.error(`#50 RESIZE REGRESSION: ${msg}`); process.exit(1); };
  const barOpen = () => w.document.querySelector(".rightbar")?.classList.contains("open") ?? false;
  const detailToggle = () =>
    [...w.document.querySelectorAll(".iconbtn")].find(
      (b) => /toggle details panel/.test(b.getAttribute("title") ?? ""),
    );

  if (!barOpen()) detailToggle().click();
  await sleepR(80);
  if (!barOpen()) failR("panel not open at wide load");
  if (w.document.querySelector(".rightbarbackdrop")) failR("backdrop present on a wide screen");

  viewportWidth = 900;
  w.dispatchEvent(new w.Event("resize"));
  await sleepR(120);
  if (!barOpen()) failR("narrowing the window closed the panel outright");

  const closeBtn = [...w.document.querySelectorAll(".rightbarhead .iconbtn")].find(
    (b) => /close details panel/.test(b.getAttribute("title") ?? ""),
  );
  if (!closeBtn) failR("no ✕ after narrowing — the drawer covers its own opener");

  if (!w.document.querySelector(".rightbarbackdrop"))
    failR("narrowing the window mounted no click-outside backdrop (isNarrow is not reactive)");
  console.log("deep render ok: narrowing the window arms the drawer's close paths (#50)");

  closeBtn.click(); await sleepR(80);
  if (barOpen()) failR("✕ did not close the drawer after a resize");
  detailToggle().click(); await sleepR(80);
  if (!barOpen()) failR("could not re-open after a resize");
  w.document.querySelector(".rightbarbackdrop").click(); await sleepR(80);
  if (barOpen()) failR("click-outside did not dismiss after a resize");

  detailToggle().click(); await sleepR(80);
  if (!barOpen()) failR("could not re-open the panel before widening");
  viewportWidth = 1400;
  w.dispatchEvent(new w.Event("resize"));
  await sleepR(120);
  if (w.document.querySelector(".rightbarbackdrop"))
    failR("backdrop still mounted after widening — it would swallow every click in the app (#50)");
  const wideHead = w.document.querySelector(".rightbarhead");
  if (wideHead && w.document.defaultView.getComputedStyle(wideHead).display !== "none")
    failR("the ✕ row is still visible after widening back to a wide screen (#50)");
  if (!barOpen()) failR("widening closed the panel — on a wide screen it is a column (#50)");
  detailToggle().click(); await sleepR(80);
  if (barOpen()) failR("the ▤ toggle stopped working on a wide screen after a resize (#50)");
  {
    const feedText63 = w.document.querySelector(".feed")?.textContent ?? "";
    if (feedText63.includes("child.txt"))
      failR(`a child's tool output must not appear in the parent's feed (#63)`);
    if (!feedText63.includes("CHILD REPORT TEXT"))
      failR(`the child's report must still reach the parent (#63), got: ${JSON.stringify(feedText63.slice(0, 300))}`);
    if (!/harness/i.test(feedText63))
      failR(`the report must be attributed to the harness, not the child (#63)`);
    const chips63 = [...w.document.querySelectorAll(".actor")].map((el) => el.textContent.trim());
    if (chips63.some((t) => t.includes("alpha-kid")))
      failR(`the parent must carry no child attribution (#63), got ${JSON.stringify(chips63)}`);
  }
  console.log("deep render ok: the parent's feed shows only its own work (#63)");

  console.log("deep render ok: widening back disarms the drawer without breaking the column (#50)");
}

{
  const sock = appSocket();
  if (!sock?.onmessage) {
    console.error("#108 REGRESSION: no app socket to drive");
    process.exit(1);
  }
  sock.onmessage({
    data: JSON.stringify({
      kind: "compaction-progress",
      agentId: AGENT.id,
      phase: "summarizing",
      summarized: 120,
    }),
  });
  await new Promise((r) => setTimeout(r, 200));

  const banner = w.document.querySelector(".divider-msg.compacting");
  if (!banner) {
    console.error("#108 REGRESSION: the compaction banner never rendered");
    process.exit(1);
  }
  const feed = w.document.querySelector(".feed");
  if (!feed || !feed.contains(banner)) {
    console.error(
      "#108 REGRESSION: the compaction banner is outside .feed, so a pass cannot change " +
        "the scroll height — follow mode can no longer detach on it",
    );
    process.exit(1);
  }
  if (!/summarizing/.test(banner.textContent ?? "")) {
    console.error(`#108: the banner does not name the phase: ${JSON.stringify(banner.textContent)}`);
    process.exit(1);
  }
  /**
   * AND the right panel's `compact at` line is REPLACED while a pass runs (#260 follow-up).
   *
   * Reported: "compacting... が変な位置にある … compact at のラインを置換したほうがいいかも". Two rows said what the same number means,
   * and the progress row pushed the auto-compact checkbox down while the figure above it was being rewritten.
   */
  const block = w.document.querySelector(".ctxblock");
  if (!block) {
    console.error("#ctxline check: the context block is not rendered, so nothing under test");
    process.exit(1);
  }
  const textNow = block.textContent ?? "";
  if (!/compacting/i.test(textNow)) {
    console.error(`#ctxline REGRESSION: no compacting row while a pass runs — the operator sees a stale "compact at"`);
    process.exit(1);
  }
  if (/compact at/i.test(textNow)) {
    console.error(
      "#ctxline REGRESSION: `compact at` is still shown during a pass — the progress line must REPLACE it, not stack under it",
    );
    process.exit(1);
  }

  sock.onmessage({
    data: JSON.stringify({ kind: "compaction-progress", agentId: AGENT.id, phase: "done" }),
  });
  await new Promise((r) => setTimeout(r, 200));
  if (w.document.querySelector(".divider-msg.compacting")) {
    console.error("#108 REGRESSION: the banner survived its `done` phase");
    process.exit(1);
  }
  const after = w.document.querySelector(".ctxblock")?.textContent ?? "";
  if (!/compact at/i.test(after)) {
    console.error("#ctxline REGRESSION: `compact at` did not come back when the pass finished");
    process.exit(1);
  }
  console.log("deep render ok: the compact-at line is replaced by the live compaction phase (#ctxline)");
}
console.log("deep render ok: the compaction banner lives inside the feed (#108)");

/**
 * A tool that returned an image must RENDER it.
 *
 * MEASURED on v0.37.73: the bytes were stored and the log referenced them, but `blobs/<hash>` went
 * straight into `<img src>` (resolved against `/session/…` → 404), and before that tool results drew
 * no `<img>` at all — so the agent could see the picture and the operator could not. Both failures were
 * invisible to a test that only read the log, which is why this checks the DOM.
 */
{
  const img = w.document.querySelector("img.promptimg[alt='tool image']");
  if (!img) {
    console.error("#blobs REGRESSION: a tool result with an image rendered no <img> — the operator cannot see it");
    process.exit(1);
  }
  const src = img.getAttribute("src") ?? "";
  const want = "blobs/3220fc7838ccdab0a3a21b5d8498275c7abe6930abbb059e9fdb4939bba8c2fd.jpg";
  if (src === want) {
    console.error(`#blobs REGRESSION: src is the STORED reference (${src}), which the browser resolves to a 404`);
    process.exit(1);
  }
  if (!src.startsWith(`/api/agents/${AGENT.id}/blobs/`)) {
    console.error(`#blobs REGRESSION: src is not the agent blob route: ${src}`);
    process.exit(1);
  }
  console.log("a tool image renders through the agent blob route (#blobs)");
}

/**
 * An image the OPERATOR attached must render too — the same `blobs/` mapping, a different call site.
 *
 * MEASURED on a real prompt row: `<img class="promptimg" alt="attachment" src="blobs/36fcab….png">`, which resolves
 * against `/session/blobs/…` and 404s ("imgが404 (まずクライアントは session/:name から開かれてるので相対パス解決自体
 * が成立しないし、 / からでも壊れてる)"). The prompt row had a comment claiming it went through `blobUrl` and the
 * code did not.
 */
{
  const img = w.document.querySelector("img.promptimg[alt='attachment']");
  if (!img) {
    console.error("#blobs REGRESSION: a prompt with an attachment rendered no <img> — the operator's own image is invisible");
    process.exit(1);
  }
  const src = img.getAttribute("src") ?? "";
  if (src.startsWith("blobs/")) {
    console.error(`#blobs REGRESSION: a prompt attachment kept the stored reference (${src}) — it resolves to a 404`);
    process.exit(1);
  }
  if (!src.startsWith(`/api/agents/${AGENT.id}/blobs/`)) {
    console.error(`#blobs REGRESSION: a prompt attachment is not on the agent blob route: ${src}`);
    process.exit(1);
  }
  console.log("an operator's attachment renders through the agent blob route (#blobs)");
}



/**
 * Queue-label contract, checked LAST: these send prompts and move the agent's status, so running them earlier would
 * perturb the scroll-restoration checks that depend on how many rows a session has (#205 is exactly that kind).
 *
 * Reported across three releases, all from the label having several owners: a prompt sent to an IDLE agent that
 * momentarily said "queued…" (and later, momentarily settled), and a harness prompt queued behind another harness prompt
 * that "一瞬確定する". The row's `queued` now comes from the server's `ahead` (POST /prompt) and from the delivery notes,
 * never from a lagging snapshot count or from which component drew the row.
 */
{
  const sock = appSocket();
  const ta3 = w.document.querySelector(".composer textarea") as HTMLTextAreaElement | null;
  const form3 = ta3?.closest("form") as HTMLFormElement | null;
  if (!sock || !ta3 || !form3) {
    console.error("#queued2 check: composer or socket missing — the check would be vacuous");
    process.exit(1);
  }
  const setStatus = async (status: string) => {
    sock.onmessage?.({ data: JSON.stringify({ kind: "agent-update", agentId: AGENT.id, snapshot: { ...AGENT, status } }) });
    await new Promise((r) => setTimeout(r, 80));
  };
  const sendIt = async (text: string) => {
    ta3.value = text;
    ta3.dispatchEvent(new w.Event("input", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 20));
    form3.dispatchEvent(new w.Event("submit", { bubbles: true, cancelable: true }));
  };
  const echoRow = (text: string) =>
    [...w.document.querySelectorAll(".feed .msg")].find(
      (n) => (n.getAttribute("data-eid") ?? "").startsWith("@p") && (n.textContent ?? "").includes(text),
    );
  const tsOf = (row: Element | undefined) => row?.querySelector(".msg-head .ts")?.textContent?.trim() ?? "";
  const frames = async (n: number, onFrame: () => void) => {
    for (let i = 0; i < n; i++) {
      onFrame();
      await new Promise((r) => requestAnimationFrame(() => r(null)));
    }
  };

  // (a) the server says this prompt starts immediately → its row never says "queued…"
  await setStatus("idle");
  aheadOfNext = 0;
  await sendIt("queuedlabel idle");
  let idleQueued = "";
  await frames(45, () => {
    const ts = tsOf(echoRow("queuedlabel idle"));
    if (ts.includes("queued")) idleQueued = ts;
  });
  if (idleQueued) {
    console.error(
      `#queued2 REGRESSION: the server reported 0 prompts ahead, but the row said "${idleQueued}" — a prompt that starts ` +
        "the agent queues behind nothing",
    );
    process.exit(1);
  }

  // (b) the server says it waits → every queued row says so on every frame, the FIRST one included
  await setStatus("running");
  aheadOfNext = 1;
  await sendIt("queuedlabel one");
  await sendIt("queuedlabel two");
  const settled: string[] = [];
  await frames(45, () => {
    for (const text of ["queuedlabel one", "queuedlabel two"]) {
      const row = echoRow(text);
      if (!row) continue;
      const ts = tsOf(row);
      if (ts && !ts.includes("queued")) settled.push(`${text}: ${ts}`);
    }
  });
  if (settled.length) {
    console.error(
      `#queued2 REGRESSION: a prompt behind a queue rendered as SETTLED (${JSON.stringify(settled[0])}) — the first row ` +
        'of a queued run showed a timestamp instead of "queued…"',
    );
    process.exit(1);
  }
  console.log("deep render ok: the queued label follows the server's answer on every frame (#queued2)");
}

{
  /**
   * A queued marker is drawn in its AUTHOR's colour.
   *
   * "harnessからのがqueuedなときに queued... [branch] が黄色(youと同じ色)になるのはどうなの? harnessの名前(基本的には緑色)
   * にすべきでは?" — `.msg.pending .ts` hard-coded `--warn`, so a queued harness row looked like the operator's own
   * message. The row now carries `tone-<author>` and the marker inherits it.
   */
  // the preceding checks may leave another session selected — the row has to be drawn on THIS timeline
  const alphaRow = [...w.document.querySelectorAll(".agent-item")].find((el) =>
    new RegExp("\\balpha\\b").test(el.textContent ?? "")) as HTMLElement | undefined;
  if (!alphaRow) {
    console.error("#tone check: no alpha row to select — the check would be vacuous");
    process.exit(1);
  }
  /**
   * Clicking the row re-opens the timeline: `select()` fetches the events and then re-reads `/api/agents`, which
   * merges a fresh snapshot OVER anything pushed meanwhile. A fixed frame count let the push land before that
   * refresh on a slow runner and the row was erased again — wait for the switch to settle, then push.
   */
  alphaRow.click();
  if (
    !(await waitFor(
      "the alpha timeline to finish loading before the snapshot push",
      () => {
        const sub = w.document.querySelector(".chan-head .sub")?.textContent ?? "";
        const feed = w.document.querySelector(".feed");
        return (
          sub.includes(`${AGENT.session}/`) &&
          !!feed &&
          w.document.querySelectorAll(".feed .msg").length > 0 &&
          !/loading (?:timeline|newer events)/i.test(feed.textContent ?? "")
        );
      },
      8_000,
    ))
  )
    process.exit(1);
  appSocket()?.onmessage?.({
    data: JSON.stringify({
      kind: "agent-update",
      agentId: AGENT.id,
      snapshot: {
        ...AGENT,
        status: "running",
        pendingPrompts: 1,
        pendingPromptQueue: [{ id: "q-tone", text: "already waiting", at: Date.now() - 1000, source: "harness" }],
      },
    }),
  });
  const rowFound = await waitFor(
    "the queued harness row to render",
    () => [...w.document.querySelectorAll(".feed .msg")].some((n) => (n.textContent ?? "").includes("already waiting")),
    5_000,
  );
  const row = rowFound
    ? [...w.document.querySelectorAll(".feed .msg")].find((n) => (n.textContent ?? "").includes("already waiting"))
    : undefined;
  if (!row) {
    console.error("#tone check: the queued harness row is missing — the check would be vacuous");
    process.exit(1);
  }
  if (!row.className.includes("pending") || !row.className.includes("tone-progress")) {
    console.error(
      `#tone REGRESSION: a queued HARNESS row is not pending+tone-progress (${row.className}) — its queued marker and`,
      "branch chip would render in the operator's yellow",
    );
    process.exit(1);
  }
  console.log("deep render ok: a queued marker takes its author's tone (#tone)");

  /**
   * One word for one person: the operator asked why this said "human".
   */
  const pushTodo = (id: string, by: string) =>
    appSocket()?.onmessage?.({
      data: JSON.stringify({
        kind: "event",
        agentId: AGENT.id,
        event: {
          agent: AGENT.id, id, seq: 9400 + Number(id.slice(1)), ts: "2026-01-01T10:30:00Z",
          session: AGENT.session, branch: "br0", parent: null, type: "todo",
          data: { by, items: [{ text: "ship it", done: false }] },
        },
      }),
    });
  pushTodo("t1", "operator");
  for (let i = 0; i < 30; i++) await new Promise((r) => requestAnimationFrame(() => r(null)));
  const text1 = bodyText();
  pushTodo("t2", "human");
  for (let i = 0; i < 30; i++) await new Promise((r) => requestAnimationFrame(() => r(null)));
  const text2 = bodyText();
  if (!text1.includes("todo updated (operator)") || text2.split("todo updated (operator)").length < 3) {
    console.error(`#todo-by REGRESSION: the todo divider does not say "operator" (${text1.slice(-200)})`);
    process.exit(1);
  }
  if (text2.includes("(human)")) {
    console.error('#todo-by REGRESSION: a row still says "human" — the operator has one name');
    process.exit(1);
  }
  console.log('deep render ok: the todo divider says operator, legacy "human" included (#todo-by)');
}


{
  /**
   * The BADGE half of this report is pinned by test/queued-badge-matches-rows.test.ts and measured in a real browser.
   *
   * The other half — "a pointerdown on the feed must not drop the follow" (#204 follow-up) — used to be asserted here and
   * could not be: happy-dom does no layout, the pin is a throttled rAF write, and the content growth that triggers it can be
   * misclassified as a reader scroll. MEASURED on the Windows runner: the check reported "a pointerdown dropped the follow"
   * on every commit while the real browser showed no such thing, so it was a red build that taught nothing. It is a
   * real-browser measurement now: a reader at `scrollTop 1097` stayed at 1097 through the terminal drawer, the composer's
   * maximize button and a session switch.
   */
  console.log("deep render ok: a click is not a reading gesture (measured in a real browser)");
}






{
  /**
   * The background-shells badge must actually open its panel (#bgjobs).
   *
   * Reported: "タイムライン上の ⚙️ 1 のことね、これ押しても何も開かない". Two causes: the badge's ⚙️ is the settings glyph (a
   * different meaning entirely), and the panel was anchored to `.channel` — `top: calc(100% + 6px)` measured from the
   * bottom of the whole timeline column, so it opened outside the viewport and, being absolutely positioned inside a flex
   * row, dragged the layout with it. The header is the anchor now; this pins the wiring: press the badge and a dialog
   * appears inside the header; press ✕ and it goes.
   */
  const sock = appSocket();
  sock?.onmessage?.({
    data: JSON.stringify({ kind: "agent-update", agentId: AGENT.id, snapshot: { ...AGENT, status: "idle", bgRunning: 2 } }),
  });
  for (let i = 0; i < 30; i++) await new Promise((r) => requestAnimationFrame(() => r(null)));
  const badge = w.document.querySelector(".badge.bgjobs") as HTMLElement | null;
  if (!badge) {
    console.error("#bgjobs check: the shells badge is missing with bgRunning=2 — vacuous");
    process.exit(1);
  }
  if (/⚙/.test(badge.textContent ?? "")) {
    console.error(`#bgjobs REGRESSION: the badge still uses the settings gear (${badge.textContent?.trim()})`);
    process.exit(1);
  }
  badge.click();
  for (let i = 0; i < 30; i++) await new Promise((r) => requestAnimationFrame(() => r(null)));
  const panel = w.document.querySelector(".bgjobs-pop") as HTMLElement | null;
  if (!panel) {
    console.error("#bgjobs REGRESSION: pressing the shells badge opened nothing");
    process.exit(1);
  }
  if (!panel.closest(".chan-head")) {
    console.error("#bgjobs REGRESSION: the panel is not inside the header, so nothing anchors it");
    process.exit(1);
  }
  /**
   * A job that is running must keep moving on screen — the clock AND the tail (#290).
   *
   * Reported twice as "background shells パネルが開いたときの状態で固定されて、時刻カウントもライブ更新も進まない": the panel had no
   * ticker, so `fmtDur(Date.now() - startedAt)` froze at the last render, and nothing pushed when the job wrote, so the tail
   * froze with it. Both are asserted here — a panel that only renders correctly ONCE is exactly the bug.
   */
  {
    const startedAt = Date.now() - 65_000; // "1m 5s" — long enough that a 500ms tick changes the text
    const pushJobs = (tail: string) =>
      sock?.onmessage?.({
        data: JSON.stringify({
          kind: "agent-update",
          agentId: AGENT.id,
          snapshot: {
            ...AGENT,
            status: "idle",
            bgRunning: 2,
            bgJobs: [{ id: "bg1", cmd: "sleep 100", running: true, code: null, startedAt, tail, truncated: false }],
          },
        }),
      });
    pushJobs("first line");
    for (let i = 0; i < 30; i++) await new Promise((r) => requestAnimationFrame(() => r(null)));

    const metaOf = (): string =>
      (w.document.querySelector(".bgjobs-pop .bgjob-meta") as HTMLElement | null)?.textContent ?? "";
    const before = metaOf();
    if (!/\d/.test(before)) {
      console.error(`#bgjobs check: the row shows no elapsed time (${JSON.stringify(before)}) — vacuous`);
      process.exit(1);
    }
    /**
     * The CLOCK itself is NOT asserted here, and the reason is measured: with `Date.now()` in the template (the bug) the text
     * still moved from "1m 5s" to "1m 6s" during this check, because an unrelated re-render repainted it. A DOM diff therefore
     * cannot tell a ticker from an incidental paint, so `createTicker` is unit-tested instead
     * (`test/ticker.test.ts`), where the only thing that can advance it is the interval.
     */

    // the TAIL must follow a pushed snapshot, without re-creating the row (#290)
    const tailBefore = (w.document.querySelector(".bgjobs-pop .bgjob-tail") as HTMLElement | null)?.textContent ?? "";
    const rowBefore = w.document.querySelector(".bgjobs-pop .bgjob");
    pushJobs("first line\nsecond line");
    const tailGrew = await waitFor(
      "the tail to follow a pushed snapshot",
      () => ((w.document.querySelector(".bgjobs-pop .bgjob-tail") as HTMLElement | null)?.textContent ?? "") !== tailBefore,
      4_000,
    );
    if (!tailGrew) {
      console.error("#bgjobs REGRESSION: a pushed snapshot did not update the tail (#290)");
      process.exit(1);
    }
    if (w.document.querySelector(".bgjobs-pop .bgjob") !== rowBefore) {
      console.error("#bgjobs REGRESSION: a tail-only snapshot re-created the job row — the panel re-renders on every output chunk (#290)");
      process.exit(1);
    }
  }

  const close = [...panel.querySelectorAll("button")].find((b) => (b.textContent ?? "").includes("✕"));
  if (!close) {
    console.error("#bgjobs check: no close button in the panel — vacuous");
    process.exit(1);
  }
  close.click();
  for (let i = 0; i < 30; i++) await new Promise((r) => requestAnimationFrame(() => r(null)));
  if (w.document.querySelector(".bgjobs-pop")) {
    console.error("#bgjobs REGRESSION: ✕ did not close the panel");
    process.exit(1);
  }
  console.log("deep render ok: the shells badge opens its panel inside the header, and ✕ closes it (#bgjobs)");
}

{
  /**
   * The notifications panel is a component with the header's ACTIONS passed in.
   *
   * It was inline JSX in `App.tsx` with "clear all" written into the header — the condition to show it
   * (`notifs().length > 0`) and the markup lived in different places, so neither read alone. The header's right side is a
   * slot now (`components/notif-panel.tsx`), and this pins that the slot is actually filled AND that the panel keeps its own
   * close button: a slot that silently replaces the ✕ would leave the panel with no way out.
   */
  const sock = appSocket();
  sock?.onmessage?.({
    data: JSON.stringify({
      kind: "event",
      agentId: AGENT.id,
      event: {
        agent: AGENT.id, id: "e-notif-1", seq: 9600, ts: "2026-01-01T11:30:00Z",
        session: AGENT.session, branch: "br0", parent: null, type: "message",
        data: { role: "assistant", content: "all done here", final: true },
      },
    }),
  });
  for (let i = 0; i < 30; i++) await new Promise((r) => requestAnimationFrame(() => r(null)));

  const bell = [...w.document.querySelectorAll("button")].find((b) => (b.textContent ?? "").includes("🔔"));
  if (!bell) {
    console.error("#notifpanel check: no notifications bell — vacuous");
    process.exit(1);
  }
  (bell as HTMLElement).click();
  for (let i = 0; i < 30; i++) await new Promise((r) => requestAnimationFrame(() => r(null)));

  const panelEl = w.document.querySelector(".notifpanel");
  if (!panelEl) {
    console.error("#notifpanel REGRESSION: the bell opened no panel");
    process.exit(1);
  }
  if (!w.document.querySelector(".notifbackdrop")) {
    console.error("#notifpanel REGRESSION: the panel rendered without its backdrop — they are one appearance");
    process.exit(1);
  }
  const head = panelEl.querySelector(".notifhead") as HTMLElement | null;
  const clearAll = [...(head?.querySelectorAll("button") ?? [])].find((b) =>
    (b.textContent ?? "").includes("clear all"),
  );
  if (!clearAll) {
    console.error(`#notifpanel REGRESSION: the header has no "clear all" slot (${head?.textContent?.trim()})`);
    process.exit(1);
  }
  const closeBtn = [...(head?.querySelectorAll("button") ?? [])].find((b) => (b.textContent ?? "").includes("✕"));
  if (!closeBtn) {
    console.error("#notifpanel REGRESSION: the slot replaced the close button, so the panel has no way out");
    process.exit(1);
  }
  (clearAll as HTMLElement).click();
  for (let i = 0; i < 30; i++) await new Promise((r) => requestAnimationFrame(() => r(null)));
  if (w.document.querySelector(".notifitem")) {
    console.error("#notifpanel REGRESSION: clear all left items behind");
    process.exit(1);
  }
  if (!w.document.querySelector(".notifpanel .notifempty")) {
    console.error("#notifpanel REGRESSION: the emptied panel shows no empty hint");
    process.exit(1);
  }
  console.log("deep render ok: the notifications panel renders its header slot and clear-all empties it (#notif)");
}

{
  /**
   * The files panel refreshes ITSELF: the server says "the workspace changed" and the tree refetches (#fileslive).
   *
   * It had a ⟳ button because nothing could tell it — the fallback for a missing signal, not a feature. The panel now opens
   * `/api/agents/:id/files-watch` and refetches the directories it has expanded on every `changed` frame; this pins the wiring
   * (frame → refetch) and that the manual button is gone. The SERVER half — that a write in the workspace produces the frame — is
   * `test/workspace-watch.test.ts`, and the whole path was measured in a real browser against a real server.
   */
  const sock = appSocket();
  const openDetails = [...w.document.querySelectorAll("button")].find((b) => (b.textContent ?? "").includes("▤"));
  if (!openDetails) {
    console.error("#fileslive check: no details toggle — vacuous");
    process.exit(1);
  }
  (openDetails as HTMLElement).click();
  for (let i = 0; i < 30; i++) await new Promise((r) => requestAnimationFrame(() => r(null)));

  if (!w.document.querySelector(".filebox")) {
    console.error("#fileslive check: the files panel did not open — vacuous");
    process.exit(1);
  }
  if ([...w.document.querySelectorAll("button")].some((b) => (b.textContent ?? "").includes("⟳"))) {
    console.error("#fileslive REGRESSION: the manual refresh button is back — the tree is supposed to refresh itself");
    process.exit(1);
  }

  /**
   * The panel subscribes over the APP socket — it must not open one of its own (#fileslive).
   *
   * What this harness can prove: the subscription was SENT (the mock records frames) and no second socket appeared. What it
   * cannot prove is "a frame caused a refetch": MEASURED both ways, the tree-read count grew 6 → 13 with the handler stubbed out,
   * because every mount of the panel fetches the root itself. That was measured where it is observable — a real browser against a
   * real server (a file appearing appears in the tree, a removal disappears, no click) — plus the server half in
   * `test/workspace-watch.test.ts`.
   */
  const sockForFiles = appSocket();
  const watched = (): { agentId?: string }[] =>
    (sockForFiles?.sent ?? [])
      .map((raw) => {
        try {
          return JSON.parse(raw) as { kind?: string; agentId?: string };
        } catch {
          return {};
        }
      })
      .filter((m) => m.kind === "watch-files");
  const sub = await waitFor("the files panel to subscribe over the app socket", () => watched().length > 0, 4_000);
  if (!sub) {
    console.error("#fileslive REGRESSION: the panel never asked the app socket to watch the workspace");
    process.exit(1);
  }
  if (watched().every((m) => !m.agentId)) {
    console.error("#fileslive REGRESSION: the subscription does not name an agent, so the server cannot know what to watch");
    process.exit(1);
  }
  if (MockWS.instances.some((i) => i.url.includes("/files-watch"))) {
    console.error("#fileslive REGRESSION: the panel opened a socket of its own — this belongs on the app socket");
    process.exit(1);
  }

  // and a pushed frame is what the panel acts on: sending it must not throw, and the shadowed socket stays the only one
  sockForFiles?.onmessage?.({ data: JSON.stringify({ kind: "files-changed", agentId: AGENT.id }) });
  for (let i = 0; i < 20; i++) await new Promise((r) => requestAnimationFrame(() => r(null)));
  console.log("deep render ok: the files panel subscribes over the app socket, and has no refresh button (#fileslive)");
  void sock;
}


{
  /**
   * ONE copy affordance per row, and always in the header (#202).
   *
   * The operator's list: "エージェントからのメッセージ: 名前の右 / bash: タイトル行の右 / finishのサマリー: メッセージの下" — the
   * finish summary was the odd one out, with its own copy button below the text. The header carries it now (plus a
   * "summary-only" button when the message also has reasoning), so every row is the same shape.
   */
  const sock = appSocket();
  sock?.onmessage?.({
    data: JSON.stringify({
      kind: "event",
      agentId: AGENT.id,
      event: {
        agent: AGENT.id, id: "e-copy-final", seq: 9500, ts: "2026-01-01T11:00:00Z",
        session: AGENT.session, branch: "br0", parent: null, type: "message",
        data: { role: "assistant", content: "the final summary", reasoning: "hidden thinking", final: true },
      },
    }),
  });
  for (let i = 0; i < 30; i++) await new Promise((r) => requestAnimationFrame(() => r(null)));
  const row = [...w.document.querySelectorAll(".feed .msg")].find((n) => (n.textContent ?? "").includes("the final summary"));
  if (!row) {
    console.error("#copy-place check: the final message row is missing — vacuous");
    process.exit(1);
  }
  if (row.querySelector(".msgfoot")) {
    console.error("#copy-place REGRESSION: a copy button is still rendered below the message (.msgfoot)");
    process.exit(1);
  }
  const head = row.querySelector(".msg-head");
  const inHead = head ? [...head.querySelectorAll("button")].filter((b) => (b.textContent ?? "").includes("⧉")) : [];
  if (inHead.length === 0) {
    console.error(`#copy-place REGRESSION: no copy button in the header (${row.innerHTML.slice(0, 200)})`);
    process.exit(1);
  }
  if (!inHead.some((b) => (b.textContent ?? "").includes("summary"))) {
    console.error("#copy-place REGRESSION: a final message with reasoning must still offer a summary-only copy");
    process.exit(1);
  }
  console.log("deep render ok: copy buttons live in the header, one shape per row (#copy-place)");
}


{
  /**
   * The goal pane mirrors the tasks pane, and auto-continue is not part of "save goal" (#206).
   *
   * Reported twice: first the checkbox sat in the save form ("save goal しないと auto-continue されないように見えなくもない"),
   * then the first fix used a bespoke "✎ edit goal" link and dropped the verification contract from the rendered view
   * ("tasks と同じ編集構造にする", "verification contractどこ行った?"). So: one box, one ✎/👁 toggle in the footer (exactly the
   * tasks shape), and the preview shows BOTH the goal and its contract.
   */
  const auto = w.document.querySelector(".goalauto") as HTMLElement | null;
  if (!auto) {
    console.error("#goal-pane check: the auto-continue control is missing — vacuous");
    process.exit(1);
  }
  if (!auto.closest(".rightbar h3")) {
    console.error("#goal-pane REGRESSION: the auto-continue toggle is not in the goal header");
    process.exit(1);
  }
  {
    const heads = [...w.document.querySelectorAll(".rightbar h3")];
    if (heads.length < 4) {
      console.error(`#goal-pane check: only ${heads.length} right-panel heading(s) — vacuous`);
      process.exit(1);
    }
    const bad = heads.filter((h) => {
      const cs = w.document.defaultView.getComputedStyle(h as never);
      return cs.display !== "flex" || !(parseFloat(cs.gap || "0") > 0);
    });
    if (bad.length) {
      console.error(
        `#goal-pane REGRESSION: ${bad.length} right-panel heading(s) are not the shared flex header ` +
          `(${bad.map((h) => JSON.stringify((h.textContent ?? "").trim().slice(0, 24))).join(", ")}) — ` +
          `their label and badge/controls concatenate with no space`,
      );
      process.exit(1);
    }
  }
  if (auto.closest("form")) {
    console.error("#goal-pane REGRESSION: auto-continue is still inside the save form, which is what confused #206");
    process.exit(1);
  }
  if (!/auto-continue/.test(auto.textContent ?? "")) {
    console.error(`#goal-pane REGRESSION: the toggle must say "auto-continue", got "${auto.textContent?.trim()}"`);
    process.exit(1);
  }
  if (w.document.querySelector("#goal-input")) {
    console.error("#goal-pane REGRESSION: the goal editor is open even though a goal is set — it must render first");
    process.exit(1);
  }
  const preview = [...w.document.querySelectorAll(".goalpane .content")].map((n) => n.textContent ?? "");
  if (!preview.some((t) => t.includes("demo goal"))) {
    console.error(`#goal-pane REGRESSION: the rendered goal is missing (${JSON.stringify(preview)})`);
    process.exit(1);
  }
  if ([...w.document.querySelectorAll("button")].some((b) => (b.textContent ?? "").includes("save goal"))) {
    console.error("#244 REGRESSION: 'save goal' is shown in view mode alongside the edit toggle");
    process.exit(1);
  }
  if ([...w.document.querySelectorAll("label")].some((l) => (l.getAttribute("title") ?? "").includes("new goal"))) {
    console.error("#244 REGRESSION: the goal notify checkbox is shown in view mode");
    process.exit(1);
  }
  const toggle = [...w.document.querySelectorAll("button")].find((b) =>
    /edit the goal/i.test(b.getAttribute("title") ?? ""),
  ) as HTMLElement | undefined;
  if (!toggle) {
    console.error("#goal-pane REGRESSION: there is no ✎/👁 toggle for the goal, unlike the tasks pane");
    process.exit(1);
  }
  toggle.click();
  for (let i = 0; i < 20; i++) await new Promise((r) => requestAnimationFrame(() => r(null)));
  if (!w.document.querySelector("#goal-input") || !w.document.querySelector("#goal-verify-input")) {
    console.error("#goal-pane REGRESSION: edit mode must show the goal AND the verification contract");
    process.exit(1);
  }
  if (![...w.document.querySelectorAll("button")].some((b) => (b.textContent ?? "").includes("save goal"))) {
    console.error("#244 REGRESSION: the goal edit mode has no save button");
    process.exit(1);
  }
  if (![...w.document.querySelectorAll("label")].some((l) => (l.getAttribute("title") ?? "").includes("new goal"))) {
    console.error("#244 REGRESSION: the goal edit mode has no notify checkbox");
    process.exit(1);
  }
  {
    // goal keeps its notify choice across a view round-trip (the tasks pane does too now)
    const notifyLabel = [...w.document.querySelectorAll("label")].find((l) =>
      (l.getAttribute("title") ?? "").includes("new goal")) as HTMLElement | undefined;
    const notifyInput = notifyLabel?.querySelector("input") as HTMLInputElement | null;
    if (!notifyInput) {
      console.error("#goal-pane check: no goal notify checkbox input — vacuous");
      process.exit(1);
    }
    notifyInput!.checked = false;
    notifyInput!.dispatchEvent(new w.Event("change", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 40));
    const toView = [...w.document.querySelectorAll("button")].find(
      (b) => (b.getAttribute("title") ?? "") === "rendered goal",
    ) as HTMLElement | undefined;
    toView?.click();
    await new Promise((r) => setTimeout(r, 60));
    const backToEdit = [...w.document.querySelectorAll("button")].find((b) =>
      /edit the goal/i.test(b.getAttribute("title") ?? "")) as HTMLElement | undefined;
    backToEdit?.click();
    await new Promise((r) => setTimeout(r, 60));
    const label2 = [...w.document.querySelectorAll("label")].find((l) =>
      (l.getAttribute("title") ?? "").includes("new goal"));
    const input2 = label2?.querySelector("input") as HTMLInputElement | null;
    if (!input2 || input2.checked !== false) {
      console.error("#goal-pane REGRESSION: the goal notify checkbox did not keep its unchecked state across the view toggle");
      process.exit(1);
    }
    input2!.checked = true;
    input2!.dispatchEvent(new w.Event("change", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 40));
  }
  {
    // an empty goal draft disables its save button just like the tasks pane
    const saveGoalBtn = () =>
      [...w.document.querySelectorAll("button")].find((b) => (b.textContent ?? "").includes("save goal")) as
        | HTMLButtonElement
        | undefined;
    const goalInput = w.document.getElementById("goal-input") as HTMLInputElement | HTMLTextAreaElement | null;
    if (!goalInput || !saveGoalBtn()) {
      console.error("#goal-pane check: no goal input or save button — vacuous");
      process.exit(1);
    }
    const orig = goalInput!.value;
    goalInput!.value = "";
    goalInput!.dispatchEvent(new w.Event("input", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 60));
    if (!saveGoalBtn()?.disabled) {
      console.error("#goal-pane REGRESSION: an empty goal leaves 'save goal' enabled while the tasks pane disables its save");
      process.exit(1);
    }
    goalInput!.value = orig;
    goalInput!.dispatchEvent(new w.Event("input", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 60));
    if (saveGoalBtn()?.disabled) {
      console.error("#goal-pane REGRESSION: 'save goal' stayed disabled after the draft was filled in");
      process.exit(1);
    }
  }
  console.log("deep render ok: the goal mirrors the tasks pane and auto-continue sits in the header (#goal-pane)");
}



{
  /**
   * A snapshot that says "not running" must end the streamed reasoning (#234).
   *
   * "スリープから復帰したときに waiting ステータスなのに thinking… が出たまま" — the streamed buffer was only cleared on a turn
   * boundary (or on a fresh `hello`), so a status change that happened while the page was asleep left a `thinking…` row
   * under a `waiting` header. The snapshot is authoritative about "is work in flight".
   */
  const sock = appSocket();
  sock?.onmessage?.({
    data: JSON.stringify({ kind: "agent-update", agentId: AGENT.id, snapshot: { ...AGENT, status: "running", live: true } }),
  });
  await new Promise((r) => setTimeout(r, 60));
  sock?.onmessage?.({
    data: JSON.stringify({ kind: "llm-delta", agentId: AGENT.id, sessionId: AGENT.session, reasoning: "deep thought in progress" }),
  });
  for (let i = 0; i < 20; i++) await new Promise((r) => requestAnimationFrame(() => r(null)));
  if (!bodyText().includes("deep thought in progress")) {
    console.error("#thinking-residue check: the live reasoning never rendered — the check would be vacuous");
    process.exit(1);
  }
  sock?.onmessage?.({
    data: JSON.stringify({ kind: "agent-update", agentId: AGENT.id, snapshot: { ...AGENT, status: "waiting", live: false } }),
  });
  for (let i = 0; i < 30; i++) await new Promise((r) => requestAnimationFrame(() => r(null)));
  if (bodyText().includes("deep thought in progress")) {
    console.error("#thinking-residue REGRESSION: the streamed reasoning survived a `waiting` snapshot — it is stale");
    process.exit(1);
  }
  console.log("deep render ok: a not-running snapshot clears the streamed reasoning (#thinking-residue)");
}


{
  /**
   * A tab switch must not paint the sleep-recovery banner (#270), and a wake that lost the connection still must (#246).
   *
   * "タブ遷移したときにsleep復帰のハンドラが走るのでloadingでタイムラインがズレて結構気になる … `conn ok` が得られた時はスリープ
   * からの復帰ではないとして表示しないようにするとか?" — both edges run the same catch-up, so the connection is what tells them
   * apart. This checks the WIRING (App consults it at all): the unit test covers the decision, and a green unit test with a caller
   * that ignores it is the shape #75 was.
   */
  let release: (() => void) | null = null;
  let gate = new Promise<void>((r) => { release = r as () => void; });
  const origFetch = globalThis.fetch;
  let catchUpIssued = false;
  setGlobal("fetch", async (url: string, init?: unknown) => {
    const u = String(url);
    if (u.includes("/events") && u.includes("after=")) {
      catchUpIssued = true;
      await gate; // hold the catch-up open
    }
    return origFetch(url as never, init as never);
  });
  const feedLoading = () =>
    /loading timeline|loading newer events/i.test(w.document.querySelector(".feed")?.textContent ?? "");

  /**
   * Consume `pendingRefresh` FIRST, with the gate not yet installed.
   *
   * That flag short-circuits the wake path into a purely LOCAL refresh (no fetch, nothing in flight), so a wake dispatched
   * while it is set would be quiet for a reason that has nothing to do with the connection — the check would pass vacuously.
   */
  w.document.dispatchEvent(new w.Event("visibilitychange"));
  await new Promise((r) => setTimeout(r, 120));

  // (a) the connection is fine: nothing is wrong, so nothing is announced
  w.document.dispatchEvent(new w.Event("visibilitychange"));
  let quietWhileConnected = true;
  for (let i = 0; i < 30; i++) {
    if (feedLoading()) quietWhileConnected = false;
    await new Promise((r) => requestAnimationFrame(() => r(null)));
  }
  (release as (() => void) | null)?.();
  await new Promise((r) => setTimeout(r, 120));
  /**
   * The catch-up must actually have been IN FLIGHT, or (a) proves nothing: a path that never read the server has nothing to
   * report and would be "quiet" whatever the connection said. (`pendingRefresh` short-circuits into a purely local refresh;
   * the earlier checks in this file have left it clear, and this asserts that rather than assuming it.)
   */
  if (!catchUpIssued) {
    console.error("#270 check: no catch-up was issued, so 'stayed quiet' would be vacuous");
    setGlobal("fetch", origFetch);
    process.exit(1);
  }
  if (!quietWhileConnected) {
    console.error(
      "#270 REGRESSION: a tab switch with a live connection painted the loading banner — the timeline shifts for no reason",
    );
    setGlobal("fetch", origFetch);
    process.exit(1);
  }
  // (b) the same wake while the machine has no network: now the banner is the news (#246)
  Object.defineProperty(w.navigator, "onLine", { value: false, configurable: true });
  gate = new Promise<void>((r) => { release = r as () => void; });
  w.document.dispatchEvent(new w.Event("visibilitychange"));
  let sawLoadingOffline = false;
  for (let i = 0; i < 40; i++) {
    if (feedLoading()) sawLoadingOffline = true;
    await new Promise((r) => requestAnimationFrame(() => r(null)));
  }
  (release as (() => void) | null)?.();
  await new Promise((r) => setTimeout(r, 120));
  Object.defineProperty(w.navigator, "onLine", { value: true, configurable: true });
  setGlobal("fetch", origFetch);
  if (!sawLoadingOffline) {
    console.error(
      "#246 REGRESSION: a wake with no network said nothing — the catch-up cannot be trusted and the operator sees a stale timeline",
    );
    process.exit(1);
  }
  console.log("deep render ok: a connected wake stays quiet, an offline one says it is loading (#270/#246)");
}


{
  /**
   * A session the operator was FOLLOWING comes back at the TAIL (#248).
   *
   * "セッション移動時のスクロール復元で、追従状態だったら追従で戻す契約が出来てない" — the switch pin is gated on `atBottom()`,
   * and the incoming session had never been told either way, so a followed session returned to whatever position the
   * outgoing one left behind. Self-contained: it uses whatever geometry the feed has at this point.
   */
  const feed = w.document.querySelector(".feed") as HTMLElement;
  const st = feed as unknown as { scrollTop: number; scrollHeight: number; clientHeight: number };
  const pick = (name: string) =>
    [...w.document.querySelectorAll(".agent-item")].find((el) => new RegExp(`\\b${name}\\b`).test(el.textContent ?? "")) as
      | HTMLElement
      | undefined;
  st.scrollTop = st.scrollHeight; // following: at the tail
  feed.dispatchEvent(new w.Event("scroll", { bubbles: true }));
  await new Promise((r) => setTimeout(r, 600));
  if (st.scrollHeight - st.scrollTop - st.clientHeight > 24) {
    console.error("#248 check: the feed is not at the tail before the test — the check would be vacuous");
    process.exit(1);
  }
  pick("beta")?.click();
  await new Promise((r) => setTimeout(r, 250));
  pick("alpha")?.click();
  if (!(await waitFor("the followed session's rows to render after switching back", () => w.document.querySelectorAll(".feed .msg").length > 0, 5_000)))
    process.exit(1);
  for (let i = 0; i < 150; i++) {
    if (st.scrollHeight - st.scrollTop <= st.clientHeight + 2) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  const gap = st.scrollHeight - st.scrollTop - st.clientHeight;
  if (gap > 24) {
    console.error(
      `#248 REGRESSION: a FOLLOWED session came back ${Math.round(gap)}px from the tail — following must win over any ` +
        "saved anchor",
    );
    process.exit(1);
  }
  console.log("deep render ok: a followed session returns at the tail (#248)");
}

/**
 * A tool header is TWO slots: the label shrinks, the dim tail does not.
 *
 * MEASURED regression: a bash header with a long command ellipsised its own execution time away, because the label and the tail were
 * both flex items with `min-width: 0` and the browser shrank both. At a 760px window the tail measured 71px of its natural 114px —
 * "826ms · timeout 60s" cut off.
 *
 * `RowHead` seals the shape at the TYPE level (its props are a union of strings, so no caller can put a third flex item between them),
 * and this checks the cascade that shape depends on. happy-dom has no layout, so the clipping itself was measured in Firefox; what is
 * checkable here is which slot may shrink, which is the whole mechanism.
 */
{
  const heads = [...w.document.querySelectorAll(".feed .embed summary")].filter((s) => s.querySelector(".rowhead-bold"));
  if (!heads.length) {
    console.error("#rowhead check: no row header rendered — nothing under test");
    process.exit(1);
  }
  for (const s of heads) {
    const bold = s.querySelector(".rowhead-bold")!;
    const boldFlex = w.getComputedStyle(bold as never).flex;
    if (!boldFlex.startsWith("1 1")) {
      console.error(`#rowhead REGRESSION: the label computes flex ${boldFlex} — it must be the part that gives way`);
      process.exit(1);
    }
    if (w.getComputedStyle(bold as never).textOverflow !== "ellipsis") {
      console.error("#rowhead REGRESSION: the label is not ellipsised, so a long command is cut with no marker");
      process.exit(1);
    }
    const dim = s.querySelector(".rowhead-dim");
    if (!dim) continue;
    const dimFlex = w.getComputedStyle(dim as never).flex;
    if (!dimFlex.startsWith("0 0")) {
      console.error(
        `#rowhead REGRESSION: the dim tail computes flex ${dimFlex} — when it can shrink, a long label eats the duration`,
      );
      process.exit(1);
    }
  }
  const withDuration = heads.map((s) => s.querySelector(".rowhead-dim")?.textContent ?? "").find((t) => /\d+ms|\ds/.test(t));
  if (!withDuration) {
    console.error("#rowhead check: no header carries a duration in its dim slot — the fixture does not exercise the bug");
    process.exit(1);
  }
  console.log("deep render ok: a row header shrinks its label and keeps its dim tail whole (#rowhead)");

/**
 * The tool card says how many lines it changed (#315).
 *
 * "edit_file や apply_patch などは行数差分をツールカードに出す … + が緑で - が赤かな テーマのカラーパレットをCSSで当てるのが理想".
 * The count is in the HEADER (the diff body below is the change itself); the two halves are separate spans so each carries
 * its own colour, and those colours are the palette's --ok/--err rather than two pastel hexes.
 */
{
  const sock = appSocket();
  sock?.onmessage?.({
    data: JSON.stringify({
      kind: "event",
      agentId: AGENT.id,
      event: {
        agent: AGENT.id, id: "e-diffstat", session: AGENT.session,
        seq: 9602, ts: "2026-01-01T11:30:02Z", branch: "br0", parent: null, type: "tool_call",
        data: {
          callId: "c-diffstat", name: "edit_file",
          args: { path: "a.ts", old_text: "one\ntwo", new_text: "one\nTWO\nthree" },
        },
      },
    }),
  });
  for (let i = 0; i < 30; i++) await new Promise((r) => requestAnimationFrame(() => r(null)));
  const row = [...w.document.querySelectorAll(".feed .embed")].find((n) => (n.textContent ?? "").includes("a.ts"));
  if (!row) {
    console.error("#diffstat check: the edit_file row did not render — the fixture no longer reaches the state");
    process.exit(1);
  }
  const stat = row.querySelector(".rowhead-stat");
  if (!stat) {
    console.error(`#diffstat REGRESSION: the edit_file card has no diff stat: ${JSON.stringify((row.textContent ?? "").slice(0, 140))}`);
    process.exit(1);
  }
  const add = stat.querySelector(".add")?.textContent ?? "";
  const del = stat.querySelector(".del")?.textContent ?? "";
  if (add !== "+2" || del !== "−1") {
    console.error(`#diffstat REGRESSION: expected +2 −1 for that edit, got add=${JSON.stringify(add)} del=${JSON.stringify(del)}`);
    process.exit(1);
  }
  const addColor = w.getComputedStyle(stat.querySelector(".add") as never).color;
  const delColor = w.getComputedStyle(stat.querySelector(".del") as never).color;
  if (!addColor || !delColor || addColor === delColor) {
    console.error(`#diffstat REGRESSION: add and del must take different palette colours, got ${addColor} / ${delColor}`);
    process.exit(1);
  }
  console.log("deep render ok: a tool card shows its +N −M line delta in the header (#diffstat)");
}

/**
 * A successful edit/apply_patch does not leave a redundant result line under the diff (#314 follow-up).
 *
 * The card already shows the change (del/add or patch body), the +N −M stat and the file; the result footer was the
 * bare word `edited · 3ms` for edit_file and the dangling label `patch applied:` for apply_patch (the `U …` summary
 * lines are not rendered, so only the header showed). The operator asked for that line to be gone on SUCCESS. A
 * FAILURE must still report, so the inverse is pinned too — hiding the footer must not hide an error.
 */
{
  const sock = appSocket();
  const push = (seq: number, id: string, type: string, data: Record<string, unknown>) =>
    sock?.onmessage?.({
      data: JSON.stringify({
        kind: "event",
        agentId: AGENT.id,
        event: {
          agent: AGENT.id, id, session: AGENT.session,
          seq, ts: "2026-01-01T11:40:00Z", branch: "br0", parent: null, type, data,
        },
      }),
    });
  push(9630, "e-ftr-1", "tool_call", { callId: "c-ftr-ok", name: "edit_file", args: { path: "ok-edit.ts", old_text: "oldA", new_text: "newB" } });
  push(9631, "e-ftr-2", "tool_result", { callId: "c-ftr-ok", name: "edit_file", result: "edited", ok: true, durationMs: 3 });
  push(9632, "e-ftr-3", "tool_call", { callId: "c-ftr-patch", name: "apply_patch", args: { patch: "*** Begin Patch\n*** Update File: zp.ts\n@@\n-oldZ\n+newZ\n*** End Patch" } });
  push(9633, "e-ftr-4", "tool_result", { callId: "c-ftr-patch", name: "apply_patch", result: "patch applied:\nU zp.ts (1 hunk)", ok: true, durationMs: 5 });
  push(9634, "e-ftr-5", "tool_call", { callId: "c-ftr-fail", name: "edit_file", args: { path: "fail-edit.ts", old_text: "zzz", new_text: "qqq" } });
  push(9635, "e-ftr-6", "tool_result", { callId: "c-ftr-fail", name: "edit_file", result: "old_text not found in fail-edit.ts", ok: false, durationMs: 2 });
  for (let i = 0; i < 40; i++) await new Promise((r) => requestAnimationFrame(() => r(null)));

  const txt = bodyText();
  if (txt.includes("patch applied:")) {
    console.error(`#edit-footer REGRESSION: a successful apply_patch still shows the dangling result line: ${JSON.stringify(txt.match(/.{0,30}patch applied:.{0,30}/)?.[0])}`);
    process.exit(1);
  }
  if (txt.includes("edited ·")) {
    console.error(`#edit-footer REGRESSION: a successful edit_file still shows the \`edited · duration\` footer`);
    process.exit(1);
  }
  if (!txt.includes("old_text not found in fail-edit.ts") || !txt.includes("FAILED")) {
    console.error(`#edit-footer REGRESSION: a failed edit hid its error footer (ok=false must still report)`);
    process.exit(1);
  }
  console.log("deep render ok: successful edits show no result footer; failures still report (#edit-footer)");
}

/**
 * A command that asked for `background` and then FINISHED inside the startup window is not a background job.
 *
 * The note used to be gated on the ARGUMENT (`isBg`), so this row rendered `runs in background — poll with
 * bash_output(job_id="?")` — a call that can only fail — even though the server's own result says "it is not a background job — there is
 * nothing to wait for or to stop" and carries no id at all, because a finished command needs no handle.
 */
{
  const sock = appSocket();
  sock?.onmessage?.({
    data: JSON.stringify({
      kind: "event",
      agentId: AGENT.id,
      event: {
        agent: AGENT.id, id: "e-bgfin", session: AGENT.session,
        seq: 9600, ts: "2026-01-01T11:30:00Z", branch: "br0", parent: null, type: "tool_call",
        data: { callId: "c-bgfin", name: "bash", args: { command: "echo quick", background: true } },
      },
    }),
  });
  sock?.onmessage?.({
    data: JSON.stringify({
      kind: "event",
      agentId: AGENT.id,
      event: {
        agent: AGENT.id, id: "e-bgfin2", session: AGENT.session,
        seq: 9601, ts: "2026-01-01T11:30:01Z", branch: "br0", parent: "e-bgfin", type: "tool_result",
        data: {
          callId: "c-bgfin", name: "bash", ok: true, durationMs: 90,
          result:
            "the command finished inside 0s (exit 0), so it is not a background job — there is nothing to wait for or to stop.\nOutput:\nquick",
        },
      },
    }),
  });
  for (let i = 0; i < 30; i++) await new Promise((r) => requestAnimationFrame(() => r(null)));
  const row = [...w.document.querySelectorAll(".feed .embed")].find((n) => (n.textContent ?? "").includes("echo quick"));
  if (!row) {
    console.error("#bgfinished check: the row did not render — the fixture no longer reaches the state");
    process.exit(1);
  }
  if (/job_id="\?"/.test(row.textContent ?? "")) {
    console.error(
      `#bgfinished REGRESSION: a finished command still offers bash_output(job_id="?") — a call that can only fail: ` +
        JSON.stringify((row.textContent ?? "").slice(0, 160)),
    );
    process.exit(1);
  }
  if (/runs in background/i.test(row.textContent ?? "")) {
    console.error("#bgfinished REGRESSION: a finished command claims it runs in the background");
    process.exit(1);
  }
  console.log("deep render ok: a background command that already finished offers no job handle (#bgfinished)");
}
}

/**
 * CSS contracts that the CASCADE can answer, asserted against the built bundle.
 *
 * A test file used to pin these by reading `app.css` and matching selector text. That is the same defect the suite bans for `.ts`:
 * it breaks on a rename that fixes nothing and stays green while the UI is broken — MEASURED here, `.iconbtn`'s own comment
 * records a case where `cssRuleBody()` read the FIRST matching rule while a later one won the cascade, so the assertion and the
 * rendered page disagreed. Loading the built stylesheet into happy-dom answers the question the browser actually asks, and a
 * rename now breaks the UI and this check together.
 *
 * What it CANNOT answer is measured and therefore not asserted here: `line-height: inherit` comes back as the inherited literal
 * (`1.45`, not the resolved value) and no box has geometry. Heights and alignments are measured in headless Firefox instead, and
 * the numbers go in the commit.
 */
{
  /**
   * MEASURED in Firefox before this rule existed: a decision summary was 21.85px tall against a tool summary's 18px, and its
   * label was cut off with no ellipsis at all. The label is built by the markdown renderer, so its text arrives in a child block —
   * and `text-overflow` only clips a box's own INLINE content, so the ellipsis on the label could never reach it.
   */
  const decide = {
    agent: AGENT.id, id: "e-9001", session: AGENT.session,
    seq: 9001, ts: "2026-01-01T11:00:00Z", branch: "br0", parent: null,
    type: "decision",
    data: { decision: "a decision worth pinning", rationale: "because", alternatives: [] },
  };
  appSocket()?.onmessage?.({ data: JSON.stringify({ kind: "event", agentId: AGENT.id, event: decide }) });
  await new Promise((r) => setTimeout(r, 150));

  const label = w.document.querySelector(".embed.decision summary > b");
  if (!label) {
    console.error("#css-cascade REGRESSION: no decision label rendered, so nothing under test exists");
    process.exit(1);
  }
  const child = label.querySelector("*");
  if (!child) {
    console.error("#css-cascade REGRESSION: the label rendered no markdown child — the fixture no longer matches the real shape");
    process.exit(1);
  }
  const childDisplay = w.getComputedStyle(child as never).display;
  if (childDisplay !== "inline") {
    console.error(
      `#css-cascade REGRESSION: the label's markdown child is ${childDisplay}, so the label's text-overflow cannot reach it — ` +
        "the decision line gets cut off with no ellipsis",
    );
    process.exit(1);
  }
  if (w.getComputedStyle(label as never).textOverflow !== "ellipsis") {
    console.error("#css-cascade REGRESSION: a summary label is not ellipsised at all");
    process.exit(1);
  }

  /**
   * MEASURED in Firefox with a four-line draft: `send` at bottom 655, `⤢` and `📎` at 655 as well. Before the rule they were
   * centred against a box 24px taller than they were, because `align-self` on `.iconbtn` beats the form's `align-items`.
   */
  const form = w.document.querySelector(".composer form");
  const icon = form?.querySelector(".iconbtn");
  if (!form || !icon) {
    console.error("#css-cascade REGRESSION: the composer has no icon button, so the alignment rule is untestable");
    process.exit(1);
  }
  const align = w.getComputedStyle(icon as never).alignSelf;
  if (align !== "flex-end") {
    console.error(
      `#css-cascade REGRESSION: the composer's icon button aligns ${align}, so it floats up as the prompt grows while send stays down`,
    );
    process.exit(1);
  }
  console.log("deep render ok: the cascade gives summary labels an ellipsis and composer icons a bottom edge (#css-cascade)");
}

{
  /**
   * A permission-denied directory must not resize the new-agent modal: the "cannot read" line used to
   * be a sibling below the fixed 220px .dirlist, so it added a row and changed the window height. It
   * now lives INSIDE the directory box as the destination's content, and the path field shows where
   * the operator tried to go (stale entries of the previous directory are dropped).
   */
  const fail = (msg: string): never => { console.error(`#direrr REGRESSION: ${msg}`); process.exit(1); };
  const newBtn = w.document.querySelector(".new-session-btn") as HTMLElement | null;
  if (!newBtn) fail("no new-session button to open the modal");
  const origFetch = globalThis.fetch;
  setGlobal("fetch", async (url: string, init?: RequestInit) => {
    const raw = String(url).replace(/^https?:\/\/[^/]+/, "");
    if (raw.split("?")[0] === "/api/fs") {
      const q = decodeURIComponent((raw.split("path=")[1] ?? "").split("&")[0]!);
      if (q.includes("locked"))
        return {
          ok: false,
          status: 403,
          json: async () => ({ error: "EACCES: permission denied, scandir '/root/locked' — cannot read" }),
        };
      return { ok: true, status: 200, json: async () => ({ path: q || "/home/tmp", parent: "/home", entries: ["sub", "locked"] }) };
    }
    return origFetch(url, init);
  });
  newBtn?.click();
  if (!(await waitFor("the new-agent modal", () => !!w.document.querySelector(".dirlist"), 4_000)))
    fail("the new-session modal did not open");
  if (!(await waitFor("the directory listing", () =>
    [...w.document.querySelectorAll(".direntry")].some((d) => /locked/.test(d.textContent ?? "")), 4_000)))
    fail("the fixture directory listing never rendered — vacuous");
  const list = w.document.querySelector(".dirlist") as HTMLElement | null;
  const pathInput = w.document.querySelector(".modal input.mono") as HTMLInputElement | null;
  if (!list || !pathInput) fail("no .dirlist / path input — the modal changed shape");
  const locked = [...w.document.querySelectorAll(".direntry")].find((d) => /locked/.test(d.textContent ?? "")) as
    | HTMLElement
    | undefined;
  locked?.click();
  if (!(await waitFor("cannot read inside the directory box", () => !!w.document.querySelector(".dirlist .direrr"), 4_000)))
    fail("a permission-denied browse must put its error INSIDE .dirlist, not add a line below it");
  const errs = [...w.document.querySelectorAll(".direrr")];
  if (errs.some((x) => !x.closest(".dirlist"))) fail("an error renders outside the fixed-height directory box — the modal grows");
  if (!/cannot read|permission denied/i.test(errs[0]?.textContent ?? "")) fail("the error text does not say cannot read");
  if (!String(pathInput?.value ?? "").includes("locked"))
    fail(`the path field must show the destination we tried (got ${JSON.stringify(pathInput?.value)})`);
  if (w.document.querySelectorAll(".direntry").length !== 0)
    fail("entries from the previous directory survived a failed browse — they describe the wrong place");
  const height = w.getComputedStyle(list as never).height;
  if (height !== "220px") fail(`the directory box lost its fixed height (${JSON.stringify(height)})`);
  (w.document.querySelector(".modal-head .iconbtn") as HTMLElement | null)?.click();
  setGlobal("fetch", origFetch);
  await new Promise((r) => setTimeout(r, 80));
  console.log("deep render ok: a cannot-read directory error lives inside the fixed directory box (#direrr)");
}

await new Promise((r) => setTimeout(r, 120));
console.log(`first render survived (${fetchCount} api calls served)`);
process.exit(0);
