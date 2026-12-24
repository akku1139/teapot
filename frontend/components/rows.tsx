import { For, Show, createEffect, createMemo, createSignal } from "solid-js";
import type { JSX } from "@solidjs/web";
import { AnsiText, HighlightedCode } from "./code";
import { RowHead } from "./row-head";
import { Card } from "./card";
import { CopyBtn } from "./chrome";
import { api } from "../lib/api";
import { flashHint } from "../lib/flash";
import { isSentinelText } from "../lib/placeholder-text";
import { summarizeTodo, type TodoEventData } from "../lib/todo-summary";
import { openLightbox } from "../lib/lightbox";
import { hasAnsi, stripAnsi } from "../lib/ansi";
import { fmtDur, truncate } from "../lib/format";
import { blobUrl } from "../lib/blob-url";
import { highlightMessageCode } from "../lib/highlight-message";
import { mcpToolLabel } from "../lib/mcp-tool-label";
import { goalLine } from "../lib/goal-timeline";
import { auditNote } from "../lib/audit-notes";
import { toneOf } from "../lib/timeline-row";
import { renderMarkdown } from "../md";
import { renderMarkdownCached } from "../lib/markdown";
import { groupedWith, type RowLike } from "../lib/row-grouping";
import { outcomeMarker, shellHint, shellOutcome } from "../lib/shell-outcome";
import { authorOf, fmtK, fmtTs, oneLine, oneLineFull, rawOf, type Ev } from "../lib/timeline-row";
import { langForPath } from "../lib/shiki";
import { formatToolOutput, outputLang } from "../lib/tool-output-lang";
import { effectiveBashTimeout } from "../lib/bash-timeout";
import { editStat, patchStat } from "../lib/diff-stat";

/**
 * One renderer for the timeline's small notes — a label, optionally with a card under it.
 *
 * The same kind of row was drawn four different ways (`.divider-msg`, `.embed`, `.goalline`+`<Card>`, a bare `<div>`), so a
 * made-up example like "goal and todo are the same thing" rendered as two different shapes and the audit's own steps did not
 * line up with the audit's header. Every note now comes through here: the geometry (18px inset, card surface, left border) is
 * decided ONCE.
 */
function Note(props: {
  label: string;
  body?: string | undefined;
  tone?: "ok" | "warn" | "err";
  markdown?: boolean;
  /** a one-line note with no body: a divider rather than a box */
  divider?: boolean;
}) {
  return (
    <Show
      when={!props.divider}
      fallback={<div class={"divider-msg" + (props.tone === "err" ? " err" : "")}>{props.label}</div>}
    >
      <div class={"goalline " + (props.tone ?? "")}>
        <div class="goalline-label">{props.label}</div>
        <Show when={props.body}>
          <Card
            tone={props.tone === "err" ? "warn" : props.tone ?? "tool"}
            markdown={props.markdown ?? false}
            body={props.body ?? ""}
          />
        </Show>
      </div>
    </Show>
  );
}

export function FreeTextAnswer(props: { answered: boolean; onOption?: ((t: string) => void) | undefined }) {
  const [val, setVal] = createSignal("");
  const submit = () => {
    const t = val().trim();
    if (!t || props.answered) return;
    setVal("");
    props.onOption?.(t);
  };
  return (
    <div class="qfree">
      <input
        type="text"
        placeholder={props.answered ? "answered" : "or type your own answer…"}
        disabled={props.answered}
        value={val()}
        onInput={(e) => setVal(e.currentTarget.value)}
        onKeyDown={(e: KeyboardEvent) => {
          if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); submit(); }
        }}
      />
      <button disabled={props.answered || !val().trim()} onClick={submit}>reply</button>
    </div>
  );
}

export function ToolRow(props: { e: Ev; prev?: Ev | undefined; res?: () => Ev | undefined; orphan?: boolean | undefined; agentActive?: boolean | undefined; onResize?: (() => void) | undefined; agentId?: string | undefined }) {
  const e = props.e;
  const grouped = groupedWith(props.prev as RowLike | undefined, e as RowLike);
  const resEv = createMemo(() => props.res?.(), {
    equals: (a: { id?: string } | undefined, b: { id?: string } | undefined) => a?.id === b?.id,
  });
  const res = () => resEv();

  const staleDone = () => !props.agentActive && !res();
  const d = e.data ?? {};
  const name = String(d.name ?? "tool");
  const out = () => String(res()?.data?.result ?? "");

  const argStr = (k: string) => String(d.args?.[k] ?? "");
  const cmdText = () => {
    if (name === "bash") return argStr("command");
    return argStr("path") || JSON.stringify(d.args ?? {}, null, 1);
  };
  const effTimeout = () => {
    if (name === "bash") return effectiveBashTimeout(argStr("timeout_ms"));
    if (name === "wait_children") return Number(argStr("timeout_ms")) || 300_000;
    return Number(argStr("timeout_ms")) || undefined;
  };
  /**
   * A tool's ARGUMENT text, in FULL — same rule as its output.
   *
   * It used to truncate at 1500 chars, so `write_file`'s content was cut with `…` while `bash` and
   * `edit_file` showed everything. The operator's reason for the difference being wrong is that the
   * row is ALREADY a `<details>`: opening the card is the request to see it, and `.toolbody` scrolls
   * vertically for a tall one. A second limit inside an explicit open discards what was just asked
   * for, and a `write_file` is exactly the case where the whole content is the thing under review.
   */
  const codeBlock = (text: string, _max?: number, lang?: string) => (
    <HighlightedCode text={text} lang={lang} />
  );
  /** the ARGUMENT block: same surface as the output, and JSON-highlighted when it is an object */
  const argsBlock = (value?: unknown) => (
    <HighlightedCode text={JSON.stringify(value ?? d.args ?? {}, null, 1)} lang="json" />
  );
  /**
   * The tool's output, in FULL.
   *
   * Not truncated, and not folded either: a tool row is ALREADY a `<details>`, so the operator
   * opens the card deliberately — a second fold behind the first is another gate, and a character
   * budget discards what they just asked to see.
   *
   * Measured over 91,048 real tool results: median 293 chars, p90 2,364, p99 8,000, max 8,000 —
   * the server caps a result at 8,000, so "show it all" is bounded and cheap. `.toolbody` keeps its
   * own max-height with a scrollbar for the rare tall one.
   */
  const resultBlock = () =>
    (() => {
      const r = res();
      return r ? (
      <>
        {hasAnsi(out()) ? (
          <AnsiText text={out()} />
        ) : (
          <HighlightedCode text={formatToolOutput(out())} lang={outputLang(out())} />
        )}
        {/**
          * No footer: the row is a header (label + hint) and its output, nothing else.
          *
          * The duration was printed HERE for every tool while some headers already carried it (`bash` via `shellHint`,
          * `run_tool` and `mcp__…` via `fmtDur`), so those rows said the time twice — reported as "全ツールフッターにも出てて
          * 冗長". The header is the row's summary line and the one place a figure belongs; what is left in the body is the
          * result itself.
          */}
        <ToolImages data={r.data} agentId={props.agentId} />
      </>
    ) : (
      <div class="meta">waiting for output…</div>
    );
    })();

  // this whole derivation depends on the result, so it must be a MEMO. It used to
  // run once in the component body, which is why a row created before its result
  // arrived kept the pre-result label and body for good: only the class (re-read
  // from the prop) changed. See the note on `res` above.
  /**
   * The per-tool summary AND its body, built once per RESULT.
   *
   * `body` is a JSX value, so every re-run of this memo builds a NEW element tree — and a
   * `<pre>` replaced that way loses its scroll offset even when the row element itself is
   * reused. MEASURED: a scrolled bash-output block reset whenever an unrelated message
   * arrived, with `ownerWasReused=true`.
   *
   * Two things were needed:
   *
   *  1. read `res()` through a local so the memo's dependencies are explicit;
   *  2. give `createMemo` an `equals` that compares the RESULT ID. Without it the memo's
   *     return value is a fresh `{label, hint, body}` object every run, which never equals
   *     the previous one, so Solid re-rendered the body on every `pairInfo()` recompute —
   *     and `pairInfo()` recomputes on every append, because its `resFor` Map is new even
   *     when the `Ev` inside it is the same object.
   *
   * With the `equals`, the only re-run left is a result that actually changed, which is
   * exactly when the body must be rebuilt.
   */
  const derived = createMemo(
    () => {
  let label = name;
  let hint: string | null = "";
  let stat: { add: number; del: number } | undefined;
  let body: JSX.Element = argsBlock();
  /**
   * ONE rendering for "we ran an MCP tool", whichever route got us here.
   *
   * A deferred catalog is invoked through `run_tool`, a small one through `mcp__server__tool`, but the
   * operator sees the same thing either way: which tool, on which server, with what arguments. Keeping
   * two copies meant they drifted — the direct path showed `[MCP: server]` while the deferred one
   * prefixed the name with an icon, which reads as a different kind of event.
   */
  const mcpCard = (_server: string, _tool: string, toolArgs: unknown) => {
    const bare = (toolArgs ?? {}) as Record<string, unknown>;
    const keys = Object.keys(bare);
    /**
     * The summary line is the CALL, not the tool's name again.
     *
     * The row already says `Ghidra/get_xrefs_to` in the author column, so repeating the name here wastes
     * the widest part of the header. `{ "address": "c07f58b0" } · 41ms` is what the operator proposed
     * and what a bash row does with its command: identify in the author, show the invocation in the
     * summary. A tool called with no arguments says so rather than leaving the line blank.
     */
    label = keys.length ? oneLine(JSON.stringify(bare), 120) : "(no arguments)";
    hint = res() ? fmtDur(res()!.data?.durationMs) : null;
    body = (
      <>
        {keys.length ? argsBlock(bare) : null}
        {resultBlock()}
      </>
    );
  };
  try {
    switch (name) {
      case "bash": {
        const cmd = argStr("command");
        const isBg = d.args?.background === true;
        const bgJob = isBg ? (String(out()).match(/job (bg\d+)/)?.[1] ?? "") : "";
        /**
         * The WHOLE command, never a "does it fit on one line" truncation.
         *
         * The header used to flatten the command with `oneLine(cmd, 96)`, so at narrow widths the interesting part was
         * ellipsised away and there was no way to see it at all — "「1行に収まる判定」自体を消して、常にコマンドエリアを
         * 描画すればいいだけ". Layout is CSS's job here (`.embed summary > b` wraps), and the full text is what a tool
         * card exists to show.
         */
        /**
         * The header carries the COMMAND, and the cut is left to CSS.
         *
         * `oneLine(cmd, 96)` cut by character count, so whether a command looked complete depended on its length rather than
         * on the box it was in — and at a narrow width the header wrapped to two lines instead of ellipsising, because a
         * character cut and a pixel cut have nothing to do with each other (#275). `white-space: nowrap` + `text-overflow`
         * on `.embed summary > b` is the one rule; the body always carries the whole command.
         */
        label = (isBg ? "⏳ " : "$ ") + oneLineFull(cmd);
        const timeoutMs = argStr("timeout_ms") ? Number(argStr("timeout_ms")) : undefined;
        const r = res();
        const outcome = shellOutcome(r?.data?.ok, r ? String(r.data?.result ?? "") : "");
        hint = r
          ? isBg
            ? `background job${bgJob ? ` ${bgJob}` : ""}${timeoutMs ? ` · timeout ${Math.round(timeoutMs / 1000)}s` : ""}`
            : shellHint({ outcome, durationMs: r.data?.durationMs, timeoutMs, fmtDur })
          : null;
        body = (
          <>
            {/**
              * The note is for a job that IS one — not for a command that asked for `background` and then finished inside the
              * startup window.
              *
              * The condition used to be `isBg`, i.e. the ARGUMENT. A command that exited during collection is reported by the
              * server as a finished command with no id at all (no handle to read, nothing to kill), so the row rendered
              * `bash_output(job_id="?")` — a call that can only fail — under a heading claiming it "runs in background".
              */}
            {isBg && bgJob ? (
              <div class="meta bgjob-note">
                runs in background — poll with <b>bash_output(job_id=&quot;{bgJob}&quot;)</b> · kill with <b>action="kill"</b>
              </div>
            ) : null}
            {}
            {/**
              * The shiki cmd block ALWAYS renders — the condition is what was wrong, not the header.
              *
              * It used to be drawn only when the header's label was not the whole command (`cmd !== label.slice(2)`), so a
              * command short enough to fit the summary line had no cmd area at all, and a narrow window clipped the
              * summary into an ellipsis with nothing to read it from. "ヘッダーサイズとうまく兼ね合いを取ることは難しいから
              * 本文カードでcmdの省略する条件を削除しよう" — the header stays a one-line label, the body always carries the
              * command.
              */}
            <HighlightedCode text={cmd} lang="shellscript" />
            {resultBlock()}
          </>
        );
        break;
      }
      case "read_file": {
        /**
         * A multi-file read passes `paths`, not `path`, so the label said "(no path)" for a call that read six
         * files — the header contradicted the body. Show what was actually asked for.
         */
        const paths = Array.isArray(d.args?.paths) ? (d.args.paths as unknown[]).map(String) : [];
        label =
          argStr("path") ||
          (paths.length
            ? paths.length === 1
              ? paths[0]!
              : `${paths[0]} +${paths.length - 1} more`
            : "(no path)");
        const bits: string[] = [];
        if (argStr("pattern")) bits.push(`grep /${oneLine(argStr("pattern"), 40)}/`);
        if (Number(d.args?.offset) < 0) bits.push(`last ${-Number(d.args.offset)} lines`);
        else if (d.args?.offset) bits.push(`from L${d.args.offset}`);
        if (d.args?.limit) bits.push(`≤${d.args.limit} lines`);
        hint = bits.join(" · ");
        body = resultBlock();
        break;
      }
      case "write_file": {
        const content = String(d.args?.content ?? "");
        const path = argStr("path");
        label = path || "(no path)";
        hint = `${fmtK(content.length)} bytes`;
        body = (
          <>
            {/**
              * Highlighted by the file's own extension.
              *
              * `codeBlock()` already went through `HighlightedCode`, but without a `lang` — so every `write_file` rendered
              * as a plain `<pre>` while `read_file`, bash output and message fences were coloured. The mapping already
              * existed (`langForPath`, used by message fences); this just asks it.
              */}
            {codeBlock(content, undefined, langForPath(path) ?? undefined)}
            {res() ? <div class="meta">{oneLine(out(), 160)}</div> : <div class="meta">writing…</div>}
          </>
        );
        break;
      }
      case "edit_file": {
        label = argStr("path") || "(no path)";
        hint = d.args?.replace_all === true ? "replace all" : null;
        stat = editStat(argStr("old_text"), argStr("new_text"));
        body = (
          <>
            {/* full text, for the same reason the output is: the card is already an explicit open,
                and `.toolbody` scrolls. A 900-char cut hid the exact line being reviewed. */}
            <pre class="mono toolbody del">{"- " + argStr("old_text")}</pre>
            <pre class="mono toolbody add">{"+ " + argStr("new_text")}</pre>
            {/**
             * No success footer: the diff above and the +N −M stat in the header already say what changed, and the
             * result is the bare word `edited` plus a duration — "edit成功した時はこのライン出さないで欲しい". The model
             * still receives the full result (including the CRLF/proximity notes); only the redundant timeline line is
             * hidden. A FAILURE keeps its message, because that is the one thing the operator must see here.
             */}
            {res() ? (
              res()!.data?.ok === false ? (
                <div class="meta">{oneLine(out(), 200)} · FAILED</div>
              ) : null
            ) : (
              <div class="meta">applying…</div>
            )}
          </>
        );
        break;
      }
      case "apply_patch": {
        const patchLines = argStr("patch").split("\n").filter((l) => l && !/^---$/.test(l.trim()));
        const files = patchLines
          .map((l) => l.match(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/)?.[1])
          .filter(Boolean) as string[];
        label = files.length ? `${files.length} file${files.length > 1 ? "s" : ""}: ${oneLine(files.join(", "), 80)}` : "patch";
        stat = patchStat(argStr("patch"));
        /**
         * Every line, with no per-line cut.
         *
         * This capped the body at 60 lines and each line at 240 chars, so a patch that touched several
         * files showed its beginning and then an elision note — the operator reviewing a patch is
         * exactly who needs the rest, and `.toolbody.patch` already scrolls.
         */
        body = (
          <>
            <pre class="mono toolbody patch">
              {patchLines.map((l) => {
                const cls = l.startsWith("+") ? " add" : l.startsWith("-") ? " del" : /^\*\*\*|^@@/.test(l) ? " meta" : "";
                return <div class={"pline" + cls}>{l}</div>;
              })}
            </pre>
            {/**
             * Same rule as edit_file: on success the patch body and the file/stat header are the whole story, and the
             * result's first line is the dangling label `patch applied:` (the `U …` summary lines are not rendered, so
             * only the header showed). Failures keep the error.
             */}
            {res() ? (
              res()!.data?.ok === false ? (
                <div class="meta">{oneLine(out().split("\n")[0] ?? "", 200)} · FAILED</div>
              ) : null
            ) : (
              <div class="meta">validating…</div>
            )}
          </>
        );
        break;
      }
      case "list_dir": {
        label = argStr("path") || ".";
        body = resultBlock();
        break;
      }
      case "read_url": {
        let host = argStr("url");
        try { const u = new URL(host); host = u.host + u.pathname; } catch {  }
        label = oneLine(host, 70);
        hint = "web";
        body = (
          <>
            <div class="meta">
              <Show
                when={/^https?:/i.test(argStr("url"))}
                fallback={<span class="muted">{oneLine(argStr("url"), 80)}</span>}
              >
                <a href={argStr("url")} target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">open ↗</a>
              </Show>
            </div>
            {resultBlock()}
          </>
        );
        break;
      }
      case "bash_output": {
        const action = argStr("action") || "read";
        const jobId = argStr("job_id") || "(?)";
        label = `bash_output ${jobId}`;
        hint = action;
        body = resultBlock();
        break;
      }
      case "load_skill": {
        label = `skill: ${argStr("name")}`;
        const mdBody = out().replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
        body = res() ? (
          <>
            <div class="content" innerHTML={renderMarkdown(mdBody)} />
            <div class="meta">{fmtDur(res()!.data?.durationMs)}</div>
          </>
        ) : (
          <div class="meta">loading…</div>
        );
        break;
      }
      case "save_skill": {
        label = `skill: ${argStr("name")}`;
        hint = oneLine(argStr("description"), 60);
        const files = Array.isArray(d.args?.files) ? d.args.files.map((f: unknown) => (f as { name?: unknown })?.name).filter(Boolean) : [];
        body = (
          <>
            {files.length ? <div class="meta">bundled: {files.join(", ")}</div> : null}
            {res() ? <div class="meta">{oneLine(out(), 160)} · {fmtDur(res()!.data?.durationMs)}</div> : <div class="meta">saving…</div>}
          </>
);
        break;
      }
      case "search_tools": {
        // the operator must be able to see WHICH tools were surfaced — the tool_id is opaque
        label = `🔎 ${oneLine(argStr("query") || "(browse)", 60)}`;
        const hits = (() => {
          try {
            const j = JSON.parse(out()) as { tools?: { name?: string; server?: string }[]; totalMatches?: number };
            return { names: (j.tools ?? []).map((t) => `${t.server ?? "?"}/${t.name ?? "?"}`), total: j.totalMatches ?? 0 };
          } catch {
            return { names: [] as string[], total: 0 };
          }
        })();
        hint = res() ? `${hits.total} match${hits.total === 1 ? "" : "es"}` : null;
        body = (
          <>
            {argsBlock()}
            {res() ? (
              hits.names.length ? (
                <div class="meta">found: {hits.names.join(", ")}</div>
              ) : (
                <div class="meta">no matches</div>
              )
            ) : null}
            {resultBlock()}
          </>
        );
        break;
      }
      case "run_tool": {
        /**
         * A deferred tool call renders EXACTLY like a direct one.
         *
         * The id is the model's own string, so it goes through the same tolerant parser the timeline
         * uses (`mcpToolLabel`); the arguments shown are the MCP tool's, not `{tool_id, arguments}` —
         * the envelope is our bookkeeping and means nothing to the operator.
         */
        const parts = mcpToolLabel(argStr("tool_id"));
        const slash = parts?.indexOf("/") ?? -1;
        if (parts && slash > 0) mcpCard(parts.slice(0, slash), parts.slice(slash + 1), d.args?.arguments);
        else {
          label = parts || "(no tool_id)";
          hint = res() ? fmtDur(res()!.data?.durationMs) : null;
          body = (
            <>
              {argsBlock()}
              {resultBlock()}
            </>
          );
        }
        break;
      }
      default: {
        /**
         * An MCP tool gets a row of its own, not the fallback JSON dump.
         *
         * `mcp__<server>__<tool>` is the flat name the request uses, and the operator asked for these to
         * look like ordinary tools — the raw `{...}` args block was the only thing distinguishing them,
         * which reads as "unsupported" rather than "a tool that lives elsewhere".
         */
        const mcp = /^mcp__([^_]+(?:_[^_]+)*)__(.+)$/.exec(name);
        if (mcp) {
          mcpCard(mcp[1]!, mcp[2]!, d.args);
          break;
        }
        label = name;
        hint = res() ? fmtDur(res()!.data?.durationMs) : null;
        body = (
          <>
            {argsBlock()}
            {resultBlock()}
          </>
        );
        break;
      }
    }
  } catch {
  }
    // `key` is what the memo's `equals` compares: the RESULT's identity plus the label. Two
    // runs that would build the same body must produce the same key, or the `<pre>` inside is
    // discarded and its scroll offset with it.
    return { label, hint, stat, body, key: `${res()?.id ?? "none"}|${label}|${hint ?? ""}|${stat ? `${stat.add}/${stat.del}` : ""}` };
    },
    {
      equals: (a, b) => (a as { key?: string }).key === (b as { key?: string }).key,
    },
  );

  return (
    <details
      class={"embed" + (grouped ? " grouped" : "") + (res() ? (res()!.data?.ok === false ? " fail" : " done") : staleDone() ? " done" : " running")}
      title={`${name}${derived().hint ? " — " + derived().hint : ""}`}
      onToggle={(ev: ToggleEvent) => {
        if ((ev.target as HTMLDetailsElement).open) props.onResize?.();
      }}
    >
      <summary>
        {}
        {/**
          * The caller answers ONLY "what are the two strings" — the header owns how they sit.
          *
          * A running tool has no duration yet, so it passes `elapsedSince` and the header renders the live counter; a finished one
          * passes `dim`. Everything else (a missed result, "running…") is a string the caller chooses.
          */}
        <RowHead
          bold={derived().label}
          stat={derived().stat}
          actor={e.data?.actor ? String(e.data.actor) : undefined}
          dim={res() ? derived().hint || "" : staleDone() ? "(result missed)" : name === "bash" || effTimeout() ? undefined : "running…"}
          elapsedSince={!res() && !staleDone() && (name === "bash" || !!effTimeout()) ? e.ts : undefined}
          elapsedTimeoutMs={effTimeout()}
        />
        {}
        <span class="toolcopy">
          <CopyBtn text={cmdText()} label="⧉ cmd" title={`copy the ${name} arguments`} />
          <Show when={res()}>
            <CopyBtn
              text={hasAnsi(out()) ? stripAnsi(out()) : out()}
              label="⧉ out"
              title="copy this tool's full output (escapes removed)"
            />
          </Show>
        </span>
      </summary>
      {derived().body}
    </details>
  );
}

/**
 * A rendered markdown body, with its fenced code blocks promoted to shiki.
 *
 * The body is one `innerHTML` string, so the upgrade has to happen on the DOM afterwards — see
 * `highlightMessageCode`. This wrapper exists so a message and a prompt do not each have to remember to
 * call it, which is how the two would drift apart.
 */
function MdContent(props: { html: string }) {
  let el: HTMLDivElement | undefined;
  createEffect(
    () => props.html,
    () => {
      // the attribute is written during reconciliation; the highlight reads the DOM after that
      queueMicrotask(() => highlightMessageCode(el));
    },
  );
  return <div class="content" ref={el} innerHTML={props.html} />;
}

export function MessageRow(props: { e: Ev; prev?: Ev | undefined; next?: Ev | undefined; res?: () => Ev | undefined; orphan?: boolean | undefined; showBranch?: boolean | undefined; onEdit?: (() => void) | undefined; onCancel?: (() => void) | undefined; onOption?: ((text: string) => void) | undefined; answeredIds?: (() => Set<string>) | undefined; onAnswered?: ((callId: string) => void) | undefined; agentActive?: boolean | undefined; onResize?: (() => void) | undefined; agentId?: string | undefined }) {
  const e = props.e;
  const a = authorOf(e);
  const grouped = () => groupedWith(props.prev as RowLike | undefined, e as RowLike);
  const nextGrouped = () => {
    const n = props.next;
    return !!n && groupedWith(e as RowLike, n as RowLike);
  };

  if (e.type === "fork") {
    const d = e.data ?? {};
    return (
      <div class="divider-msg">
        ⑂ forked from {String(d.fromBranch ?? "?")} → {String(d.newBranch ?? e.branch)}
      </div>
    );
  }
  if (e.type === "goal") {
    const line = goalLine(e.data ?? {});
    return (
      <div class={"goalline " + (line.tone === "err" ? "err" : line.tone === "warn" ? "warn" : "")}>
        <div class="goalline-label">{line.label}</div>
        {}
        <Show when={line.hasCard}>
          <Card
            tone={line.tone === "ok" ? "ok" : line.tone === "warn" ? "warn" : "tool"}
            markdown={line.markdown}
            body={line.detail}
          />
        </Show>
      </div>
    );
  }
  /**
   * One step of the completion audit.
   *
   * The auditor runs in its own conversation, so without these rows the timeline showed
   * `audit-started` and then only the verdict — an audit that produced NO verdict was
   * indistinguishable from one that never ran (measured: three silent audits, then an abandonment
   * that read like a provider fault). These are the auditor's own steps, attributed to it.
   */
  if (e.type === "audit_step") {
    const st = String(e.data?.step ?? "");
    const name = String(e.data?.name ?? "");
    const label =
      st === "started"
        ? "🔍️ auditor started"
        : st === "tool"
          ? `🔍️ auditor → ${name}`
          : st === "tool_done"
            ? `🔍️ auditor ← ${name} ${e.data?.ok === false ? "failed" : `${String(e.data?.chars ?? 0)} chars`}`
            : st === "reply"
              ? "🔍️ auditor replied"
              : "🔍️ auditor";
    /**
     * Only a `<details>` when there is something to expand — the same rule the compaction card follows.
     *
     * `started`, `verdict` and the audit's own bookkeeping rows carry neither `text` nor `args`, so the
     * card had a disclosure triangle that opened onto nothing and grew the row by a few pixels. MEASURED
     * as the same complaint that produced the compaction fix: "中身が空なのに展開してちょっと縦に伸びる".
     */
    const expandable = (st === "reply" && !!e.data?.text) || (st === "tool" && !!e.data?.args);
    /**
     * The SAME rendering path as a goal or audit card: `.goalline` + `<Card>`.
     *
     * These rows were `.embed`s — a different container with its own border, background and inset — so a run of "🔍️ auditor →"
     * steps did not line up with the "🔍️ completion audit started" row above them and did not share its card surface. The
     * operator's diagnosis: "auditとかgoal setとかのカードと、auditorのカードのレンダリング経路が違うからこうなってるのであって、
     * それらを統一すれば済む話". One path, so there is nothing to keep in step.
     */
    return (
      <Note
        label={label}
        body={expandable ? (st === "reply" ? String(e.data?.text ?? "") : String(e.data?.args ?? "")) : undefined}
      />
    );
  }
  if (e.type === "todo") {
    /**
     * The row says WHICH items moved, by update type — not just "tasks updated".
     *
     * A completion, an addition, a reopen and a removal all rendered as the same line, so the timeline could not answer the one
     * question it is for: what changed? `summarizeTodo` reads the event's own detail (the texts are recorded beside the counts).
     */
    const summary = summarizeTodo(e.data as TodoEventData);
    return <Note label={summary.label} body={summary.body || undefined} markdown={false} />;
  }
  if (e.type === "state") {
    if (e.data.from === e.data.to) return null;
    return (
      <div class={"divider-msg" + (e.data.to === "error" ? " err" : "")}>
        {e.data.from} → {e.data.to}{e.data.reason ? ` — ${e.data.reason}` : ""}
      </div>
    );
  }
  // system_note MUST resolve here (before the .msg wrapper): the wrapper
  // always renders an avatar + empty body, so notes handled only inside
  // SwitchContent appeared as mysterious EMPTY rows on the timeline.
  // Most notes are log-only; these few earn a visible divider/embed row.
  if (e.type === "system_note") {
    const ev = String(e.data?.event ?? "");
    const audit = auditNote(ev, (e.data ?? {}) as Record<string, unknown>);
    if (audit) return <Note tone={audit.tone} label={audit.label} body={audit.body} />;
    if (ev === "runaway-detected") {
      /**
       * The same surface as a goal card, not a full-width bar.
       *
       * A `.embed` is an inline aside inside a message body; the runaway note has no message around it, so it stretched across
       * the whole timeline and read as a different kind of thing from every other note — "タイムライン幅いっぱい、 goal set の
       * 時のカードと同じになるべき".
       */
      return (
        <Note
          tone="err"
          label={`🛑 runaway: ${String(e.data?.failures)} tool failures in a row (limit ${String(e.data?.limit)})`}
          body={`last: ${String(e.data?.lastTool)} — ${String(e.data?.lastError ?? "").slice(0, 200)}`}
        />
      );
    }
    if (ev === "error-retry") {
      return (
        <Note
          tone="warn"
          label={`↻ API error — retrying (attempt ${String(e.data?.attempt)}) in ${Math.round(Number(e.data?.waitMs) / 1000)}s…`}
        />
      );
    }
    if (ev === "background-exit") {
      const failed = e.data?.failed === true;
      const secs = Math.round(Number(e.data?.durationMs ?? 0) / 1000);
      return (
        <Note
          divider
          tone={failed ? "err" : "ok"}
          label={
            (failed ? "⚠ background job " : "✓ background job ") +
            String(e.data?.jobId ?? "?") + " " +
            (failed ? `FAILED (exit ${String(e.data?.code ?? "?")})` : `finished (${secs}s)`)
          }
        />
      );
    }
    if (ev === "context-compacted") {
      return (
        <div class="divider-msg">
          🗜 compacted: {String(e.data?.tokensBefore ?? "?")} → {String(e.data?.tokensAfter ?? "?")} tok ({String(e.data?.mode ?? "")})
        </div>
      );
    }
    // the START of the pass, logged before the (slow) summarizer runs so
    // the timeline shows the conversation being rewritten rather than going
    // quiet for the whole summarize. The completion divider above carries the
    // after-figures; this one only claims what was already known.
    if (ev === "context-compaction-started") {
      return (
        <div class="divider-msg" title="compaction is rewriting older history — the agent is not stuck">
          🗜 compacting: summarizing {String(e.data?.messages ?? "?")} earlier messages from{" "}
          {String(e.data?.tokensBefore ?? "?")} tok ({String(e.data?.reason ?? "auto")})…
        </div>
      );
    }
    return null; // log-only notes (prompt-delivered, llm-retry, …)
  }

  return (
    <div
      class={
        "msg" +
        (grouped() ? " grouped" : "") +
        (nextGrouped() ? " next-grouped" : "") +
        (e.data?.pending ? " pending" : "") +
        (e.data?.cancelled ? " withdrawn" : "") +
        // the row carries its AUTHOR's tone so a queued marker is drawn in that author's colour: a queued harness
        // message was yellow ("you"'s colour) because the pending style hard-coded `--warn` for every `.ts` in the row
        ` tone-${toneOf(a.color)}`
      }
      data-eid={e.id}
      /**
       * The session this row belongs to.
       *
       * `data-eid` alone is not an identity: ids are per-session counters (`e1`, `e2`…), so the row for `e45` in one
       * session is indistinguishable from `e45` in another. Scroll restoration queried by id alone and could land on
       * a row from the session that was on screen a frame earlier — "セッション遷移したときに遥か昔のメッセージに
       * 飛ばされる".
       */
      data-session={String((e as { session?: string }).session ?? "")}
    >
      {}
      {}
      <div
        class={`avatar avghost tone-${toneOf(a.color)}` + (grouped() ? " ghosted" : "")}
        title={grouped() ? `${fmtTs(e.ts)} · ${e.branch}` : undefined}
      >
        {grouped() ? "" : a.icon}
      </div>
      <div class="msg-body">
        {grouped() && <span class="grouptime" title={`${fmtTs(e.ts)} · ${e.branch}`} />}
        <Show when={!grouped()}>
          <div class="msg-head">
            <span class={`author tone-${toneOf(a.color)}`}>{a.name}</span>
            <Show when={e.data?.actor}>
              <span class="actor">@{String(e.data.actor)}</span>
            </Show>
            <span class="ts">
              {/**
                * Two labels, because there are two states that last long enough to read (#224).
                *
                * A prompt that WAITS says "queued…" (the badge counts exactly these); everything else shows its timestamp —
                * including the few milliseconds an idle send spends in flight, which is too short to label and used to be
                * drawn as a dim row with a ✕ cancel, i.e. as if it were queued.
                */}
              {e.data?.pending && e.data?.queued === true && !e.data?.sent
                ? "queued…"
                : e.data?.cancelled
                  ? "withdrawn"
                  : fmtTs(e.ts)}
            </span>
            {}
            <Show when={props.showBranch}>
              <span class="ts">{e.branch}</span>
            </Show>
            <Show when={props.onCancel}>
              <button
                class="editbtn"
                title="withdraw this message — it has not reached the model yet; the text goes back to the input box"
                onClick={(ev: MouseEvent) => { ev.stopPropagation(); props.onCancel!(); }}
              >✕ cancel</button>
            </Show>
            {}
            <Show when={e.type !== "tool_call"}>
              <CopyBtn text={rawOf(e)} label="⧉ copy" title="copy the RAW text of this message (no markdown rendering)" />
            </Show>
            <Show when={e.data?.final && typeof e.data?.reasoning === "string" && String(e.data.reasoning).trim()}>
              <CopyBtn
                text={String(e.data?.content ?? "")}
                label="⧉ summary"
                title="copy just the finished summary (without the reasoning above it)"
              />
            </Show>
            <Show when={props.onEdit}>
              <button
                class="editbtn"
                title="edit this prompt — forks the conversation here (later events are dropped or summarized)"
                onClick={(ev: MouseEvent) => { ev.stopPropagation(); props.onEdit!(); }}
              >✎ edit</button>
            </Show>
          </div>
        </Show>

        <SwitchContent e={e} prev={props.prev} res={props.res} orphan={props.orphan} onOption={props.onOption} answeredIds={props.answeredIds} onAnswered={props.onAnswered} agentActive={props.agentActive} onResize={props.onResize} agentId={props.agentId} />
      </div>
    </div>
  );
}

/**
 * Images a tool returned, e.g. `read_file` on a picture.
 *
 * The bytes are logged as `blobs/<sha256>` and served by `/api/agents/:id/blobs/:name`; without this
 * the timeline showed only the explanatory text ("the image itself is attached…") and the operator
 * could not see what the agent was told it was looking at.
 */
function ToolImages(props: { data?: { images?: unknown }; agentId?: string | undefined }) {
  const srcs = (): string[] =>
    (Array.isArray(props.data?.images) ? props.data!.images : [])
      .map((i: unknown) => (typeof i === "string" ? i : (i as { url?: unknown })?.url))
      .filter((u: unknown): u is string => typeof u === "string" && u.length > 0)
      .map((u: string) => blobUrl(props.agentId, u));
  return (
    <Show when={srcs().length}>
      <div class="promptimgs">
        <For each={srcs()}>
          {(src) => (
            <img
              src={src}
              class="promptimg"
              alt="tool image"
              loading="lazy"
              title="click to enlarge"
              onClick={() => openLightbox(src)}
            />
          )}
        </For>
      </div>
    </Show>
  );
}

export function SwitchContent(props: { e: Ev; prev?: Ev | undefined; res?: (() => Ev | undefined) | undefined; orphan?: boolean | undefined; onOption?: ((text: string) => void) | undefined; answeredIds?: (() => Set<string>) | undefined; onAnswered?: ((callId: string) => void) | undefined; agentActive?: boolean | undefined; onResize?: (() => void) | undefined; agentId?: string | undefined }) {
  const e = props.e;
  switch (e.type) {
    case "prompt": {
      /**
       * The log stores `{ url, name }`, not a bare URL.
       *
       * `images.map((i) => ({ url: i.url, name: i.name }))` is what `Agent.enqueuePrompt` writes, and
       * the renderer passed each entry straight to `src=` — MEASURED on a real prompt row:
       * `src="[object Object]"`, i.e. no image at all. Older entries may still be plain strings, so
       * both shapes are accepted.
       */
      const imgs: string[] = (e.data?.images ?? [])
        .map((i: unknown) => (typeof i === "string" ? i : (i as { url?: unknown })?.url))
        .filter((u: unknown): u is string => typeof u === "string" && u.length > 0)
        /**
         * `blobs/<hash>` is a stored reference, not a browser path.
         *
         * This comment said so and then passed the raw value to `src=` anyway — MEASURED on a real prompt row:
         * `<img src="blobs/36fcab….png">` resolved against `/session/blobs/…` and 404'd, so every attachment the
         * operator had ever sent rendered broken. Tool images already went through `blobUrl`; this one did not,
         * which is the same "two owners of one fact" shape as the earlier image bugs.
         */
        .map((u: string) => blobUrl(props.agentId, u));
      return (
        <>
          <MdContent html={renderMarkdownCached(String(e.data.text ?? ""))} />
          <Show when={imgs.length}>
            <div class="promptimgs">
              <For each={imgs}>
              {(src) => (
                <img src={src} class="promptimg" alt="attachment" title="click to enlarge" onClick={() => openLightbox(src)} />
              )}
            </For>
            </div>
          </Show>
        </>
      );
    }
    case "message":
      return (
        <>
          <Show when={typeof e.data.reasoning === "string" && e.data.reasoning.trim()}>
            <details class="reasoning">
              {}
              <summary>💭 thinking</summary>
              <div class="mono">{String(e.data.reasoning)}</div>
            </details>
          </Show>
          {/* a sentinel the wire needed is not a message: see placeholder-text.ts */}
          <Show when={!isSentinelText(e.data?.content)}>
            <MdContent html={renderMarkdownCached(String(e.data.content ?? ""))} />
          </Show>
          <Show when={e.data.interrupted}>
            <div class="interrupted">⚠ interrupted — partial output kept</div>
          </Show>
          {/**
            * The finish summary used to get its own copy button BELOW the message, while every other row keeps one in the
            * header next to the author — "コピー系ボタンの一貫性がない … finishのサマリー: メッセージの下" (#202). One place
            * per row now; when the message also carries reasoning, the header offers a second button that copies just the
            * summary, so the capability is kept without moving the affordance.
            */}
        </>
      );
    case "tool_call":
      // `prev` must be FORWARDED (grouping #75): without it ToolRow cannot know it
      // continues the previous actor's run, which is what made every consecutive
      // bash row render its own icon + label.
      const prevFromSwitch = props.prev;
      const resFromSwitch = props.res;
      return <ToolRow e={e} {...(prevFromSwitch !== undefined ? { prev: prevFromSwitch } : {})} {...(resFromSwitch !== undefined ? { res: resFromSwitch } : {})} orphan={props.orphan} agentActive={props.agentActive} onResize={props.onResize} agentId={props.agentId} />;
    case "tool_result": {
      const out = String(e.data.result ?? "");
      const name = String(e.data.name ?? "tool");
      const ok = e.data.ok !== false;
      return (
        <details class={"embed " + (ok ? "" : "fail")} open={props.orphan}>
          <summary>
            <span class="meta">
              {}
              {name === "bash" ? `$ (bash, call evicted)` : name}
            </span>
            <CopyBtn text={out} />
          </summary>
          {}
          <div class="mono">{out}</div>
          <div class="meta">
            {fmtDur(e.data.durationMs)}
            {name === "bash"
              ? outcomeMarker(shellOutcome(e.data.ok, out))
              : ok
                ? ""
                : " · FAILED"}
          </div>
          <Show when={props.orphan}>
            <div class="meta">its call is no longer in the loaded events — the run itself finished</div>
          </Show>
        </details>
      );
    }
    case "decision": {
      const alts = Array.isArray(e.data?.alternatives) ? (e.data.alternatives as string[]) : [];
      return (
        <details class="embed decision">
          <summary>
            <RowHead
              glyph="📌"
              boldHtml={renderMarkdownCached(String(e.data?.decision ?? ""))}
              dim="decision logged"
            />
          </summary>
          {}
          <MdContent html={renderMarkdownCached(String(e.data?.rationale ?? ""))} />
          <Show when={alts.length}>
            <div class="content muted">Rejected: {alts.join(" / ")}</div>
          </Show>
        </details>
      );
    }
    case "question": {
      const opts = Array.isArray(e.data?.options) ? (e.data.options as string[]) : [];
      const callId = e.data?.callId ? String(e.data.callId) : "";
      const answered = () => props.answeredIds?.().has(callId) ?? false;
      return (
        <div class={"embed question" + (answered() ? " answered" : "")}>
          {}
          <div class="qhead">❓️ <span class="content inline-md" innerHTML={renderMarkdownCached(String(e.data?.question ?? ""))} /></div>
          <Show when={answered()}>
            <div class="meta answerdone">✓ answered — continuing below</div>
          </Show>
          <Show when={opts.length > 0}>
            <div class="qopts">
              <For each={opts}>
                {(o) => (
                  <button
                    class="qopt"
                    disabled={answered()}
                    onClick={() => {
                      props.onAnswered?.(callId);
                      const actor = e.data?.actor;
                      if (actor) {
                        void api(`/api/agents/${encodeURIComponent(String(actor))}/prompt`, {
                          method: "POST",
                          headers: { "content-type": "application/json" },
                          body: JSON.stringify({ text: o, start: true }),
                        }).then(() => flashHint(`→ answered @${String(e.data.actor)}`)).catch(() => flashHint("answer failed"));
                      } else {
                        props.onOption?.(o);
                      }
                    }}
                  >{o}</button>
                )}
              </For>
            </div>
          </Show>
          <FreeTextAnswer answered={answered()} onOption={props.onOption} />
        </div>
      );
    }
    case "progress":
      return (
        <div class="embed progembed">
          <div class="meta copyrow">
            {/* a progress report could not be copied at all (#202) */}
            <CopyBtn
              text={[
                `doing: ${String(e.data.doing ?? "")}`,
                e.data.goalStatus ? `goal: ${String(e.data.goalStatus)}` : "",
                e.data.recent ? `recent: ${String(e.data.recent)}` : "",
                e.data.problems ? `problems: ${String(e.data.problems)}` : "",
                e.data.next ? `next: ${String(e.data.next)}` : "",
              ].filter(Boolean).join("\n")}
              label="⧉"
              title="copy this progress report"
            />
          </div>
          {}
          <div>📈 <div class="content inline-md" innerHTML={renderMarkdownCached(String(e.data.doing ?? ""))} /></div>
          <Show when={e.data.goalStatus}><div class="progrow"><b>goal</b><span>{String(e.data.goalStatus)}</span></div></Show>
          <Show when={e.data.recent}><div class="progrow"><b>recent</b><span class="content inline-md" innerHTML={renderMarkdownCached(String(e.data.recent))} /></div></Show>
          <Show when={e.data.problems}><div class="progrow warn"><b>⚠ problems</b><span class="content inline-md" innerHTML={renderMarkdownCached(String(e.data.problems))} /></div></Show>
          <Show when={e.data.next}><div class="progrow"><b>next</b><span class="content inline-md" innerHTML={renderMarkdownCached(String(e.data.next))} /></div></Show>
        </div>
      );
    case "error":
      return <div class="embed fail"><div class="mono">⚠ {String(e.data.message ?? "")}</div></div>;
    case "compaction":
      /**
       * Only a `<details>` when there is something to expand.
       *
       * A summary-pass FAILURE still logs a compaction event with no `summary`, and the disclosure
       * triangle then expanded to nothing — reported as "compactionのカードの中身が空なのにクリックで
       * 展開できるせいでちょっとだけ広がる". The row is a plain embed in that case, so there is no
       * affordance that promises content it does not have.
       */
      if (!e.data.summary)
        return (
          <div class="embed compaction">
            <b>🗜 context compacted</b>
            <span class="meta">
              {String(e.data.mode ?? "")} · {fmtK(Number(e.data.tokensBefore ?? 0))} → {fmtK(Number(e.data.tokensAfter ?? 0))} tok
              {" · "}{e.data.summarized ? `${e.data.summarized} summarized` : `${e.data.dropped} dropped`}
              {String(e.data.mode ?? "") === "truncate" ? " · older history dropped" : ""}
            </span>
            <Show when={String(e.data.mode ?? "") === "truncate"}>
              <div class="muted compactnote">
                the summary pass produced nothing, so the oldest messages were dropped instead — the
                session continues with the recent tail intact
              </div>
            </Show>
          </div>
        );
      return (
        <details class="embed compaction">
          <summary>
            <b>🗜 context compacted</b>
            <span class="meta">
              {String(e.data.mode ?? "")} · {fmtK(Number(e.data.tokensBefore ?? 0))} → {fmtK(Number(e.data.tokensAfter ?? 0))} tok
              {" · "}{e.data.summarized ? `${e.data.summarized} summarized` : `${e.data.dropped} dropped`}
            </span>
          </summary>
          <div class="meta copyrow below">
            <CopyBtn text={String(e.data.summary ?? "")} label="⧉ summary" title="copy the compaction summary" />
          </div>
          <Show when={e.data.summary}>
            <div class="vtitle compactkept">what the agent kept</div>
            <MdContent html={renderMarkdownCached(String(e.data.summary))} />
          </Show>
        </details>
      );
    default:
      return <div class="content muted">{truncate(JSON.stringify(e.data), 200)}</div>;
  }
}
