# AGENTS.md — working in this repository

Notes for AI agents (and humans) working on teapot. Read this before you
commit. Everything here is a rule that has been paid for by a real bug.

## What this project is

`teapot` is a multi-agent harness: a Node/TypeScript server (`src/`) that runs
LLM coding agents and a Solid + Vite web UI (`frontend/`) that drives them over
one WebSocket plus a small REST surface (`src/server/api.ts`).

```
src/            server: master, agent loop, tools, LLM client, log, cron, API
frontend/       web UI (Solid JSX + app.css); pure helpers live as .ts next to App.tsx
test/           node --test suites (*.test.ts), plus test/helpers/
scripts/        smoke-web.mjs (real bundle in happy-dom), run-portable-tests.mjs
skills/         bundled skills shipped with the package
docs/           design notes and surveys
```

## Non-negotiable rules

1. **Never add a `Co-Authored-By:` trailer, and never touch git config.**
   Do not modify `.gitconfig`, `user.name`, `user.email`, hooks, or remotes.
   Commit as the configured identity only. (See issue #145 — agents doing this
   introduced bogus contributors.)
2b. **A release can be blocked by sigstore, not by us.** `npm publish --provenance` registers the
   attestation in the transparency log (Rekor). When that log is down every publish fails with
   `TLOG_CREATE_ENTRY_ERROR … (500) unexpected result from transparency log` **while npm's own status
   page says "All Systems Operational"** — MEASURED: `https://rekor.sigstore.dev/api/v1/log` answered
   `{"code":500,"message":"unexpected error communicating with inactive shard"}`. Do not bump versions
   at that point hoping for luck: set the repository variable `TEAPOT_PUBLISH_PROVENANCE=off`, release,
   and remove the variable once the log answers 200 so the next release is attested again. Note that a
   tag re-run uses the workflow **at that tag**, so a workflow fix needs a new version.

2. **Never `git push --force` and never rewrite published history.**

   That includes a **release tag**. Once `Publish to npm` has succeeded for `vX.Y.Z`, that
   version is on npm **permanently** — `git tag -d` + re-tag only makes the next publish fail
   with `E409` (version already exists) while npm keeps the OLD tarball. Measured: v0.34.0 was
   tagged, its Test workflow failed on `typecheck:scripts`, and re-tagging after the fix left
   npm serving a tree without that fix. The only correct move is a NEW version (`0.34.1`) —
   a published version is never rewritten.
3. **Do not commit secrets.** `teapot.config.json` holds API keys and is
   gitignored — keep it that way. `public/` is a build output and is gitignored.
4. **Do not rewrite a file you did not read.** Prefer small, precise edits.
5. **Commit only what the task asked for.** Unrelated reformatting buries the
   real change and makes review worthless.
6. **Never run the server against the operator's real data dir to measure or
   debug.** `Master.start()`/`addAgent()` WRITE: they resolve session directories,
   write `session.json` manifests, and rewrite session pointers in
   `config.json`. Running a probe in place once reassigned 493 agents to empty
   sessions and orphaned 377 MB of history (recoverable only because each
   `chat.jsonl` carries its own `agent` field — see
   `scripts/recover-session-pointers.mjs`).

   **`--port` does NOT isolate anything.** The config path comes from the first
   CLI arg (`$TEAPOT_CONFIG`), so `teapot --port 7803` loads the REAL config and
   the REAL data dir and will rewrite it — this happened repeatedly during
   release verification. To boot safely:

   ```sh
   cp -r ~/.local/share/teapot-coding-agent/sessions /tmp/sbx/sessions
   # copy the config, set "dataDir" to /tmp/sbx, then:
   teapot /tmp/sbx/config.json --port 7831
   ```

   `scripts/measure-boot.mjs <sandbox-config>` does exactly this and reports how
   many sessions were MINTED, so a destructive boot is impossible to miss.

   Shape facts that cost time to rediscover: `dataDir` holds a `sessions/`
   subdirectory (the session dirs live UNDER it, not at `dataDir`), and
   `config.agents` is a **LIST** of `{id, workspace, provider, session}`, not an
   object — feeding it an object fails at boot with
   `this.config.agents is not iterable`. **Never invent a port**: 7788 and 7789
   are the operator's live server and an IPv4 reverse proxy onto it, and a
   sandbox on either one silently loses the bind (EADDRINUSE) while your `ss`
   reads THEIR listener. Pick a high port and confirm it is yours.

7. **Never kill by port or by a broad `pgrep -f`.** Two measured traps:

   - `pgrep -f PATTERN` matches your OWN command line, so a probe that looks for
     a process reliably finds itself.
   - killing whatever listens on a port is how you kill **the process running
     you**. That happened here: 7789 was the harness's own server, and the agent
     killed it believing it was its leftover sandbox.

   Kill by an exact PID you recorded when you started the thing, or not at all.

## Before you say "done"

Run all of these and make them pass. "It typechecks" is not one of them.

```sh
pnpm typecheck      # server
pnpm typecheck-web  # frontend
pnpm typecheck:scripts  # test/ + scripts/ — CI runs it and a local run does NOT cover it
pnpm lint           # oxlint, TYPE-AWARE (see below) — `pnpm lint:fast` skips type info
pnpm build          # required before pnpm test — the web bundle tests need it
pnpm test           # node --test test/*.test.ts
```

`typecheck` and `typecheck-web` skip `test/` and `scripts/`, so a type error in a TEST file
passes every local gate and fails CI. That happened on v0.34.0: `tsconfig.json` omits `test/`,
and the only symptom was a red Test workflow after the tag was already pushed.

`pnpm build` is **mandatory** before `pnpm test`: `test/web-bundle.test.ts`
FAILS (not skips) when `public/` is missing or older than the sources, because a
stale bundle passes its own smoke tests while exercising code you have since
changed (#75).

**To find out what failed, run `node scripts/test-failures.ts` — not `node --test test/*.test.ts | grep`.**

```sh
node scripts/test-failures.ts              # whole suite, one run, only the failures
node scripts/test-failures.ts blobs        # only files whose name matches
```

`pnpm test` prints ~1700 `✔` lines, so a failure is somewhere above the summary and the reflex is to
re-run with a grep — two 3-minute runs to learn one fact, and the grep itself can be swallowed by a
binary line (`grep: (standard input): binary file matches`), which is how a real failure reads as
"nothing found". The script keeps every result in memory and prints the summary, each failing test's
name and assertion, and the files to look at.

To only run what a platform can support (Windows CI), use
`pnpm test:portable`. POSIX-only suites opt out explicitly with
`markPosixOnly("reason")` from `test/helpers/posix-only.ts` — never by filename.

Test artifacts live under `<TMPDIR>/teapot-tests`, and **each test PROCESS gets its own directory
there** (`p<pid>-<random>`), or under `$TEAPOT_TEST_TMP` when a run wants to collect them:

```sh
pnpm test:tmp      # report what is there (dry run)
pnpm test:clean    # delete it
```

Never create a fixture with a bare `mkdtemp(path.join(os.tmpdir(), …))` — use
`mkdtempInRoot(prefix)` / `mkdtempInRootSync(prefix)` from
`test/helpers/tmp-root.ts`. Scattering artifacts across `/tmp` is what makes them
impossible to clean up without guessing by name, and guessing is how a tidying
script deletes somebody else's data (measured: 2006 stray fixture dirs, 439 MB).

- **A fixed shared root is a shared resource with no owner.** It used to be `<TMPDIR>/teapot-tests` for
  every run on the machine, so two runs (a second checkout, a CI matrix leg, an agent verifying a
  release) wrote into the same directory and one run's cleanup deleted the other's fixtures mid-test.
  MEASURED: that directory left owned by another uid at mode 700 made **752** tests fail with
  `EACCES: permission denied, mkdtemp` while the product code was fine. The parent is now minted per
  process, which also means anything still under it when the process exits was left by THIS run.

- **A leak FAILS the run.** The per-process root makes a leak invisible otherwise — nothing will ever
  look at that directory again — so the exit hook checks what is left after removing what the helpers
  own, and exits 1 naming the offenders. MEASURED on its first run it found a real one: a test that
  made a symlink BESIDE its owned directory. That is why the check runs BEFORE the cleanup (removing
  owned dirs deletes the root and takes the evidence with it) and why it ignores directories the
  helpers own (without that, every tidy run reported its own fixtures).

- **The helper REMOVES what it hands out — do not rely on `test:clean` for a normal run.**
  `mkdtempInRoot` / `mkdtempInRootSync` register each directory they create and delete it on
  process exit, which fires however the run ends (including a failing assertion). So a test
  that uses the helper leaks nothing, and `pnpm test:clean` is for the case a process was
  SIGKILLed before the hook ran.

  Why this replaced a rule: the previous text said the helper merely "puts every artifact
  under one root, but nothing deletes them unless the test does **or `pnpm test:clean`
  runs**". That reads as permission, and it was taken as such — `/tmp/teapot-tests` reached
  **2350 directories / 723 MB**, with one file writing ~1000 files per invocation and never
  deleting them (195 MB on its own). Making cleanup *possible* is not the same as making it
  *happen*; moving the responsibility into the helper is what closed it.

  MEASURED after the change: a full `pnpm test` leaves 0 directories / 0 bytes, and the leak check
  reports nothing.

  An earlier rule also asked each test file to clean up in a `finally`. Enforcing that found
  **32 offenders** — which is the wrong shape of fix, because it makes correctness depend on
  32 independent authors remembering. One owner (the helper) is better. If you genuinely need
  a directory to outlive the run, say so where you create it.
- `pnpm test:tmp` / `test:clean` are the ONLY sanctioned way to tidy test output. Do not
  `rm -rf /tmp/*` or `rm -rf /tmp/<glob>` by hand: the names are not yours alone.
- **Scratch files from agent work go in `/tmp/<something-specific>/`, and are deleted
  before you finish a task.** Backups (`*.bak`), probe scripts and captured logs left in
  `/tmp` are indistinguishable from a fixture to the next person, and they are what makes
  "clean up /tmp" a guessing game. A measured example: a session's own leftovers
  (`app.fixed.tsx`, `fx2.tsx`, `rp.ts`, `t.log`) were sitting next to 335 real test
  fixtures, with no way to tell which were safe to delete.

## The socket is a fast path, not the source of truth

A row that only exists in a socket frame is a row that can go missing. MEASURED (v0.37.161): the server emitted a
`question` frame — a raw WS client received it — the header badge updated from the agent snapshot, and the timeline
stayed empty until a reload. The client-side cause was never pinned down, and a parked `ask_operator` question is the
worst possible thing to lose.

So the rule: **whatever the timeline must show, the snapshot (or the REST payload) has to carry enough to recover it.**
`pendingQuestionId` exists for that reason — when a question is parked and its row is not in `events()`, the client
re-fetches the timeline once and, if needed, a bounded number of older pages. A WS-only delivery path has no such
recovery, so do not add one.

## Testing

- **Never assert on SOURCE TEXT.** Do not read `App.tsx` / `agent.ts` / `app.css`
  and `assert.match` a regex against it. Such a test cannot fail for a real reason:
  it pins the SPELLING of code that has to work at RUNTIME, so it breaks on
  refactors that fix bugs and stays green on changes that cause them.

  This is not hypothetical. The ▶ start / ■ stop toggle had tests asserting
  `onclick={isSelLive() ? … }` and they were GREEN while the button posted the wrong
  action (a bare expression in `onclick={…}` is evaluated once, so the handler froze
  and "▶ start" kept sending `/stop`). 250 test cases of this kind were deleted; the
  whole suite was green through a dead button the entire time.

  **It was re-broken anyway — 32 files, 217 cases — so a test now enforces the rule.**
  `test/no-source-text-tests.test.ts` fails if any test file reads implementation code
  via `readSource`, and its own vacuity is checked (planted violations must be refused).
  A rule enforced only by memory gets re-broken, and it was re-broken by the session
  that had just written it down. Two examples of what it cost, both MEASURED:

  - a test asserted `/sessionCounts/` in `master.ts`. The behaviour it "protected"
    (`archivedAgents()` counting sessions) still passed when the OLD slow implementation
    was restored, and only failed when the count was made wrong. The source test could
    not tell those two apart — which is the whole problem.
  - a test asserted `json: () => import("shiki/langs/json.mjs")` in the source. That
    passes while the loader points at a module that no longer exists; CALLING
    `highlightLangChunks` and asserting the output carries `--shiki-` does not.

  **A stylesheet is source text too, and reading it is the same defect.** This was written as "the one legitimate read"
  (`happy-dom` does no layout, so state the contract as CSS), and it was wrong in the way that matters: a selector match cannot
  fail for a real reason. MEASURED here — `.iconbtn`'s own note records a case where the helper read the FIRST matching rule while
  a LATER one won the cascade, so the assertion and the rendered page disagreed and both stayed "green"; and one of these tests
  broke the Windows job on a CRLF checkout, a cost paid for a guard that proves nothing.

  What to do instead, in order:
  - **computed style against the BUILT bundle** — `scripts/smoke-web.ts` injects the built `*.css` into happy-dom and exposes
    `getComputedStyle`, so a rename breaks the UI and the check together and the cascade is resolved. MEASURED limits: it answers
    `display`/`align-self`/`width` correctly and does NOT resolve `inherit` (it returns the inherited literal), so there is no
    `line-height: inherit` check.
  - **headless Firefox** for anything with geometry (heights, bottoms, alignment under a grown box). The numbers go in the commit
    message; they are the evidence, and a text assertion is not a substitute for them.
  - `test/no-source-text-tests.test.ts` refuses any `readFile`/`readFileSync` of a `.css` in `test/`, and
    `test/helpers/css.ts` (the selector-matching helper those tests shared) is gone with them.

  A **structural LINT** over JSX is a different thing and stays: it enforces a SHAPE the operator asked to be enforced
  (one-glyph ⇒ `.iconbtn`, no props destructuring, no inline style on a row), and it cannot be satisfied while the shape is wrong.

- **Test the behaviour instead.** Put pure logic in a `.ts` helper next to `App.tsx`
  (e.g. `frontend/session-scope.ts`) and unit-test it directly with `node --test`.
  Anything that depends on the real bundle — rendering, the drawer, the live buffer,
  the toggles, the feed — belongs in `scripts/smoke-web.mjs`, which loads the BUILT
  bundle in happy-dom and drives it. happy-dom does **no layout**, so geometry belongs in headless Firefox; the CSS itself is
  asserted as a COMPUTED style there (`getComputedStyle`), never as selector text.

  A smoke check must assert its own PRECONDITION (that the row exists, that the
  bubble has text, that the element is scrollable) or it passes vacuously, and it
  must be verified to FAIL against the pre-fix code.

- **A reproduction of a per-session bug must assert WHICH session is on screen.**
  Navigating to `/session/<id>` is not enough: the route resolves through
  `masterSessionIndex()`, so a session that no agent points at does not switch and
  the UI keeps rendering the previous one. MEASURED: a "prompting s1 while viewing s2
  leaks into s2" reproduction passed against pre-fix code with one agent and two
  session dirs — it was still viewing s1, so it proved nothing about separation. Read
  the header's `.sub` line (`model · session/branch`) and fail if it is not the
  session under test. A fixture that cannot reach the state reports the absence of a
  bug as the presence of one.

- **Do not add a test per assertion.** Prefer one test that would fail for the real
  reason over five that pin incidental strings. Delete tests that no longer protect
  anything; a suite that grows without bound gets ignored.

- **A test that fails on one platform only is usually a fixture bug**, not a product
  bug: Windows has no `/bin/bash` (mark such files POSIX-only via
  `test/helpers/posix-only.ts`) and CRLF changes byte offsets. Never `slice` source
  by a fixed width — use `blockFrom(src, anchor)`. Where a source read is genuinely
  unavoidable, use `readSource()` so CRLF checkouts behave like LF ones (#126).

- **Never wait a fixed duration for a state.** Poll for the condition — use
  `waitFor(cond, { what })` / `waitForEvent(read, match, { what })` from
  `test/helpers/wait-for.ts`, which name the condition in the failure message. A fixed
  `setTimeout` under a loaded CI runner fails as "precondition not met" with no hint
  that the test merely ran out of clock (measured: #136 on Windows, on a
  version-bump commit of otherwise identical code). Also CLEAR timers you race
  against — an abandoned 30 s timer kept a test file's process alive for 20 s of
  pure idle after its work was done.

  This rule was WRITTEN DOWN and STILL re-broken four times, because a rule in prose
  has nowhere to live: each test hand-rolled its own `setTimeout` and read the log
  once. MEASURED on v0.37.65 — `windows.yml` failed on
  `the suppression is recorded in the log (#95)` (300 ms, too short) while `test.yml`
  and `publish.yml` both passed. The other three were worse than useless:
  `delivery-marks-request-boundary` slept 900 ms and then asserted about the ORDER of
  events that might not have been written yet, so the assertion could not fail for the
  reason it claimed to test.

  A fixed wait is legitimate in exactly two shapes, and each needs a comment saying
  which it is: inside a MOCK to make a reply slow, and when the assertion is that
  something did NOT happen (`settled === false`), where time passing IS the test.

- **A port you released is not a port you own.** Asking the OS for `listen(0)` and then
  `close()`ing to learn the number leaves a window where any process on the runner can take it, so a
  fixture that does this must be able to RETRY. MEASURED: `publish.yml` went red on v0.37.52 with
  `EADDRINUSE 127.0.0.1:38529`, the version never reached npm, and the failure message —
  "the live update never started its exec" — pointed at the feature. The comment in the fixture even
  said "good enough for tests"; a failed publish is the counter-example.

  The safe shapes, in order of preference:
  - bind and HOLD a server for the whole test (`listen(0)` then read `address()`), which is what
    every other suite here does;
  - or retry the boot on a fresh port, treating `EADDRINUSE` in the child's output as "try again".

  And give any HTTP probe an `AbortSignal.timeout`: MEASURED, `fetch` to a port nobody is listening
  on did not reject — it hung until the outer timeout, so the retry loop that was meant to fix the
  race looked like the feature hanging instead.

- If production code hardcodes a delay the test must wait out, make it injectable
  instead of sleeping (`llmRetryWaitsMs` exists for exactly this). Test time is a
  real cost: it is why an over-long suite gets skipped locally and stops being run.

## Lint: a config nobody loads is not a rule

Two ways this repo's lint was silently doing nothing, both found by checking rather than assuming:

- **The config was named `oxlint.json`, and oxlint only auto-discovers `.oxlintrc.json`.** Every rule in it had never run;
  `pnpm lint` was reporting oxlint's DEFAULTS. Renaming it took the warning count from 2008 to 356 and surfaced 4 real
  errors immediately.
- **`"extends": ["oxlint:recommended"]` is not a valid value** — oxlint is not ESLint and rejects its shared configs. In a
  project config the whole file is discarded, so a typo there silently disables every rule in it. A rule you cannot see
  reported is a rule you do not have: after changing this file, run `pnpm lint` and check the count actually moved.

**An auto-fix is a code change, so read its diff.** `oxlint --fix` with `no-useless-escape` turned
`/^```.+\`\`\`/` into `/^```.+`\``/` — THREE literal backticks became TWO, so a row ending in a double backtick started
matching a closed fence. MEASURED: `"```js x `` tail"` matched after the fix and did not before. This is upstream
oxc-project/oxc#29467, fixed by #29508 ("demote useless escape fixes to suggestions", which is what ESLint does) and
shipped in **oxlint 1.94.0** — this repo was on 1.87.0, so the answer was to upgrade, not to report anything.

**Every rule that is `off` in `.oxlintrc.json` is `off` because it could not pass, and the reason is here:**

| rule | why it stays off |
|---|---|
| `unicorn/no-useless-spread` | `[...map.values()]` is a deliberate SNAPSHOT — the loop deletes from that map. Removing the spread would be a real bug. |
| `eslint/no-control-regex` | parsing ANSI escapes and control characters IS the job. |
| `eslint/no-unassigned-vars` | Solid assigns a `let x` through `ref={x}`; the compiler emits the write, so the rule cannot see it. |
| `typescript/no-floating-promises` | 29 fire-and-forget calls in event handlers; each needs a decision, not a blanket `void`. |
| `typescript/no-base-to-string` / `restrict-template-expressions` | stringifying `unknown` across the codebase; needs type guards first. |
| `typescript/no-unsafe-type-assertion` / `no-explicit-any` | the current backlog (289 / 3 at the time of writing). `--type-aware` is what makes them report at all, so the number is measurable: re-run and watch it fall. |

`pnpm lint` runs with `--type-aware` (which needs `oxlint-tsgolint`), because the rules that catch a CAST need types:
`no-unsafe-type-assertion` reports nothing at all without it. Type-aware rules are also why 4 `await`-on-a-non-promise
calls were sitting in `master.ts` (`await mkdirSync(...)`, `await enqueuePromise(...)`) — each one looked like it waited
and did nothing.

**Overrides need `**/` globs.** `files: ["**/*.test.ts"]` matches; `files: ["test/**/*.test.ts"]` silently matches NOTHING,
which is how a relaxation for tests turns into no relaxation at all or (worse) the opposite.

**A double cast onto a private field is the shape to refuse.** `(a as unknown as { opts: { autoContinue: boolean } }).opts
.autoContinue = x` compiles whatever that field is called and whatever it holds, so a rename or a type change is caught by
nobody. Eleven of these pointed at `Agent.opts`; they became `Agent.updateOptions(patch)` where the patch is a `Pick` of
`AgentOptions` (so an upstream rename breaks the compile), and `toolCtx.subAgents` became `Agent.attachSubAgents(hooks)`.
What legitimately remains: `process.execve`, which Node's types do not declare.

## A panel that watches is a panel with no refresh button

The files tree had a ⟳ button because nothing could tell it a file had appeared. Editors do not work that way, and neither does
this: `/api/agents/:id/files-watch` is a WebSocket that the server feeds from `fs.watch(workspace, { recursive: true })`
(`src/server/workspace-watch.ts`), debounced, one watcher per workspace refcounted across panels, ignoring `node_modules`/`.git`
churn. The panel refetches exactly the directories it has expanded, and `mergeKids` applies the result without disturbing
anything on screen.

Two rules that came out of building it:

- **A socket needs a reconnect even when it is a "watcher"** — a closed one does not fail, it goes quiet (see the terminal note
  above), so the panel reconnects and the server keeps a 30s ping. The token travels as a query parameter because a browser cannot
  set headers on a handshake; `wsTokenQuery()` in `lib/api.ts` is the one owner now that three sockets need it.
- **`MockWS.instances.at(-1)` is not "the app socket" any more.** The smoke harness assumed the last socket opened was the app's, so
  one component with its own socket silently redirected every frame the checks pushed. `appSocket()` asks by URL.

## A frozen listing is worse than no listing

The system prompt carried a `## Workspace snapshot (top level)` block: the workspace's top level, captured at the FIRST prompt
and then frozen on purpose (to keep the prefix byte-identical for the provider's cache) — followed by the instruction "do NOT
list again what is already here". So it told the model to trust a listing that could never be right for long, over the tool that
answers correctly. MEASURED: 723 `workspace-snapshot.txt` files, 2.9MB, one per session.

It is gone. `list_dir` answers the same question in one call, always current. Nothing writes the file and nothing reads it;
existing ones are ignored (do not migrate, and do not delete an operator's files to tidy a format).

**The general shape: a cache that is never invalidated is a lie with a timestamp.** When the prompt tells a model what the world
looks like, that claim has to be either current or marked as a past observation.

## A control row aligns on the CENTRE, and a control does not choose its parent's alignment

`go` and `↑` sat at top 37px and 44px in one 33px row — MEASURED in headless Firefox, a 7px drop on the icon button only. The
cause was `align-self: flex-end` on `.iconbtn`, added so a `stretch` parent could not pull the button into a tall strip (#44).
`flex-end` cannot stretch either, so `center` fixes #44 just as well — and the case that genuinely wanted the bottom, the maximized
composer, declares `align-items: flex-end` on `.composer form` itself.

So: a shared `.ctlrow` (`display: flex; align-items: center`) for input+button rows, and `.iconbtn { align-self: center }`.
`test/control-row-alignment.test.ts` pins all three (including that the composer keeps its bottom alignment).

**`align-self` beats the parent's `align-items` — so "the parent declares `flex-end`" does NOT reach these buttons.** That was
written here as the reason the composer was safe, and it was wrong: with a four-line draft the `📎` and `⤢` sat centred while
`send` stayed down ("添付ボタンがsendボタンと同じ行にないのでプロンプト行数が増えるとズレる"). The composer states its exception itself,
`.composer form .iconbtn { align-self: flex-end }`, and the test pins that rule rather than the container's.

## Comments

A comment says **what the code is**, and — only where the choice is genuinely non-obvious — **why it
is that way**. Nothing else.

- **History belongs in git, not in the source.** "used to", "previously", "this was measured at",
  "reported as "…"", "regression:", a bare `#123` tag: all of it is one `git blame` away, and in the
  file it is a maintenance cost that gets quoted as fact once it is stale. A BUG NARRATIVE IS NOT
  DOCUMENTATION.
- **What survives is the mechanism** a reader cannot derive: an ordering that must hold, a value
  that must not be zero, a field that only flows one way, an API that fails silently. If a future
  change would break it, the comment is earning its place.
- **An issue number may stay when the code defends against a specific, hard-won trap** — the number
  is then a pointer to the reasoning, not the reasoning itself. A number with no mechanism around it
  is noise; delete it.
- **Do not explain a bug that is already fixed.** If the shape looks easy to re-break, the answer is
  a test, not a paragraph. A comment cannot fail CI.
- **Do not leave provenance notes for moved code** ("extracted to ./x so it can be tested"). The
  import says where it lives.
- Restating the next line, restating a function's name, describing deleted code: delete.

**This rule was written down here and then violated for weeks, until 41% of `agent.ts` was comment
lines.** The rules above are not advisory; a comment that narrates an incident ("MEASURED in
tyb2-9-…", "reported as …") is the exact shape they forbid, and it propagates because each session
reads the previous one's prose as documentation. MEASURED before the purge: `agent.ts` 41%,
`master.ts` 41%, `App.tsx` 38%, one 3-line guard carrying two near-identical 12-line blocks.

So:
- **Write the story in the COMMIT MESSAGE**, where it can be read once and then is out of the way.
  The commit is reachable by `git blame`; a 12-line block in the hot path is not.
- **If a rule needs enforcing, write a test.** A paragraph cannot fail CI, and this paragraph did
  not stop anything.
- When adding a comment, ask whether a reader who has the code in front of them is missing something
  they cannot derive. If not, there is nothing to say.

The source is now comment-free (`agent.ts`, `master.ts`, `tools.ts` at 0%; `App.tsx` keeps only
directives). Keeping it that way is cheaper than another purge.

## UI / frontend conventions

### Where frontend code lives

`App.tsx` was 10,101 lines. It is now ~6,100, and the split is a rule rather than something to
re-litigate:

```
frontend/App.tsx          the app shell: state, effects, layout
frontend/components/      JSX components  (chrome, code, rows, settings-parts, ConfigModal, FilesPanel)
frontend/lib/             pure helpers, no JSX  (ansi, api, format, theme-*, timeline-*, ...)
```

A module goes in `lib/` when it has no JSX; a component goes in `components/` when it renders. The
unit tests import `lib/` directly, which is why those files must stay DOM-free where they can.

**Extract with a verified 1:1 copy, never by retyping.** The procedure that worked:

1. locate the block by its declaration line and find the end by **brace balance**, not by counting
   lines (a line-number span silently dropped closing braces and ate neighbouring code);
2. write the destination from the copied text;
3. assert the WHOLE block is present in the destination — verify more than the first line, because
   a first-line check passes on a truncated copy;
4. only then delete the original;
5. run the gates and COMMIT. Several of these steps were done twice from scratch after a bad edit,
   and the commits are what made that cheap.

Extracting a leaf component first is what makes the big one safe: `ConfigModal` (1780 lines) came
out with only five unresolved names because everything it called had already moved.

- **A `//` comment inside JSX children is not a comment — it is JSX text and it
  renders on screen.** Use `{/* … */}`. (`test/jsx-line-comment.test.ts` parses
  every `.tsx` and fails on this.)
- **Wrap an event handler in `() => …` when it decides anything from state.**
  `onclick={cond() ? a() : b()}` is evaluated ONCE, at element creation: Solid
  re-runs the tracked reads in the LABEL and `class`, but NOT the handler, so a
  button can read "▶ start" while its frozen handler posts `/stop`. That shipped —
  after a stop, the agent could never be restarted. Write
  `onclick={() => (cond() ? a() : b())()}` so the choice is made at click time.
- **A ticking readout must be computed INSIDE the template, not hoisted above it.**
  Same family as the frozen handler: a signal read in the component body runs once.
  `{fmtDur(now() - startedAt)}` in JSX is tracked and re-evaluates every tick;
  `const elapsed = now() - startedAt` above the `return` hands the template a
  finished string and the counter freezes at whatever it read on first render.

  MEASURED: the thinking timer showed "20ms" and stayed there — different values on
  different runs, which is the diagnosis, not noise (the number is the instant the
  render happened). It broke when a bounds check was added and hoisted the read; the
  guard was fine, the PLACEMENT was not. A frozen counter that still displays a value
  is a broken subscription, not a broken clock. `frontend/components/code.tsx` has
  both shapes side by side — `BashElapsed` was always a thunk (`txt()`) and never
  froze, which is how the difference went unnoticed.
- The composer is an **uncontrolled** textarea on purpose: `value={draft()}`
  writes the DOM on every keystroke, which ends an in-flight IME composition and
  discards the kana being typed. Sync the value through the gated effect in
  `frontend/composer-ime.ts`.
- **Never destructure `props`.** `const { a, b } = props` reads once, at
  creation, so the component stops updating — the same shape as the frozen
  handler above, and the reason `splitProps()` exists. Use `props.x` in the
  body (it is tracked on read), or `splitProps()` when a subset must be
  forwarded. Same for destructuring a getter's RESULT: pass the accessor down
  (`parent={() => …}`), not its value.

  A paragraph cannot fail CI, so `test/no-props-destructuring.test.ts` enforces it, backed by
  `scripts/find-props-destructuring.ts` (run it directly to see occurrences). It parses, because a pattern match cannot tell
  `const { a } = props` from `const { a } = props.x` — the supported form — or from the same text inside a string. Three
  shapes count: a declaration, a destructured PARAMETER (`function X({ a }: SomeProps)`), and an accessor's result
  (`const { a } = someProps()`). A destructure from a plain object literal is not props and is not reported.

  The parse goes through `vite`'s `parseAst` because **TypeScript 7 has no text-to-AST entry**: 7.0's main entry exports only
  `version`, and the 7.1 dev builds add a HANDLE-based AST (`typescript/ast`, whose `createSourceFile` takes node objects,
  not source text). `test/jsx-line-comment.test.ts` established the same approach for the same reason.
- **A signal WRITE is not visible to a READ in the same synchronous block.** `setSelected(id)` followed by `selected()` returns the
  OLD value (Solid defers the update), so code that keys a `Map` by a just-set signal writes under the wrong key — and silently.
  MEASURED: the composer's `saveDraft` stored each session's draft under `selected()`, so every session switch saved the NEW session's
  empty draft over the one being LEFT; an unsent prompt vanished on return and nothing logged an error. If a value must be "the one
  we are switching to", assign it to a plain `let` first and read that.

- **A control row's slots are owned by ONE component, and its props are sealed to strings.** `RowHead`
  (`frontend/components/row-head.tsx`) takes `bold`/`boldHtml` (a union, so only one of them), an optional `dim`, `elapsedSince`,
  `actor` and `glyph` — no JSX — because the flex contract is what keeps a long label from eating the tail that follows it. MEASURED:
  a bash header ellipsised its own "826ms · timeout 60s" to 71px of 114px, since both slots were `min-width: 0` items. Two copies of
  that contract (a `summary.decisionhead` of its own) is how the glyph ended up inside the `<b>`.

- **`<For>` keys on ITEM IDENTITY — `items[i] === nextItems[i]`.** A row rebuilt
  as a new object is DISPOSED and re-created, and its DOM state goes with it: an
  expanded `<details>` slams shut, text selection and inner scroll are lost, and
  the timeline flickers. This shipped twice:
  - `rowsWithPrev()` returned `{row, prev, next}` and was passed to `<For>`, so
    every row whose neighbour changed was remounted. Iterate the ROWS and pass
    neighbours as ACCESSORS.
  - `buildTimeline()` gave a queued prompt `seq = max(seq) + 1`, which moves
    whenever anything is logged — a new object per event. Anchor a derived value
    to the row's OWN data, or cache the derivation against the input row.
  A remount renders IDENTICAL HTML, so **no DOM assertion can see it**: measure
  element identity (`scripts/smoke-web.ts` `#rerender`) or pipeline identity
  (`test/timeline-identity.test.ts`). Do not reach for memoisation first — find
  which value moved.
- **`<Show when={…}>` must receive a stable value or a boolean.** `when={{a: 1}}`
  is a new object every run, so the child is torn down and rebuilt on every
  update. `keyed` changes the contract further: with it the child receives the
  VALUE (and is recreated when the value's identity changes), without it the
  child receives an ACCESSOR — and an unkeyed `<Show>` builds its children once,
  so anything derived must be a `createMemo` inside them or it freezes at the
  first snapshot (that is the `#108` gauge-stuck-at-0 bug).
- **A `createEffect` must not register `onCleanup` from a deferred callback.**
  Inside `requestAnimationFrame`/`setTimeout` the Owner is already `null` and
  `onCleanup` silently does nothing (solid.js: `if (Owner === null) ;`), so the
  effect leaks whatever it armed — this pegged a CPU core (#177).
- CSS custom properties inherit **down** the tree only. A variable set on one
  sibling cannot be read by another; publish it on their common ancestor.
- Keep the JS breakpoint (`NARROW_PX` in `App.tsx`) equal to the CSS
  `@media (max-width: …)` breakpoint — they must agree or the drawer and the
  column disagree about which mode they are in.
- Prefer `:has()`/class contracts over one-off inline styles: the tests can pin
  a class, and a class cannot drift from its twin.
- **Use the design tokens in `frontend/app.css`, do not invent a px value.**
  The UI read as "企業製ソフト" because there was no scale: MEASURED at 14
  distinct font sizes (9, 10, 11, 11.5, 12, 12.5, 13, 13.5, 14, 15, 17, 20px),
  13 spacing values and 8 radii, each picked by eye for its own rule. A font
  size comes from `--text-*`, a gap or padding from `--space-*`, a corner from
  `--radius-*`; if none fits, add a STEP to the scale rather than a one-off.
  The scales follow `sst/opencode` (four type sizes, 130/150/180% leading) and
  Misskey (`--MI-radius: 12px`, one generous radius for panels and controls —
  most of why its UI reads as friendly rather than administrative).
- Structural dividers are **1px**. A 2px rule under a title bar or beside a
  panel is the single strongest "enterprise chrome" cue; the weight only earns
  its place where it IS the signal (the added/removed bars in a diff).

## Architecture notes worth knowing

- The timeline is scoped to a **session** (one agent can own several), while
  some client state is keyed by **agent**. When adding state, decide which of
  the two it belongs to and say so in a comment; mixing them is the root of
  several long-lived bugs (#40, #146).
  - The names are the trap, so: **`agent.id` is the public SLUG** (`tyb2-9`),
    **`agent.session` is the internal session id** (also the directory name).
    `id` alone is ambiguous wherever `session` is in scope — name such a field
    `agentId` / `sessionId`. `config.json` persists the slug as `id` and MUST
    keep that key, or every config written by an earlier version breaks.
  - MEASURED cost of getting it wrong: the ⏳ badge counted `sel().pendingPrompts`
    (the SELECTED AGENT) while the feed rendered `pendingMsgs()` (the VIEWED
    SESSION), so one session showed "1 message queued" for another's queue, and
    echoes were filed under `pendingKey()` — the timeline on screen — even when
    the prompt had been sent to a different agent. The fix was to make the two
    counts come from ONE pipeline run, not to add a second check.
- The server sends authoritative snapshots over the WebSocket; REST is a
  fallback/resync path. Prefer extending the socket payload over adding a poll.
- **Every WebSocket needs BOTH a keep-alive and a reconnect — on both sides.** A
  socket without an `onclose` handler does not fail; it goes quiet. MEASURED on the
  operator's own server: three terminals open, two showing `clients: 0` with their
  panes still on screen and dead, while the one in use stayed attached — the tab
  looked open and discarded every keystroke, and nothing was logged anywhere.

  The main socket had both halves from the start (a 30s ping that reaps an
  unresponsive client, and `sock.onclose` on the client); the terminal socket had
  neither. The asymmetry is invisible while you are using the pane, because traffic
  keeps it alive — it only shows up after the operator walks away, which is exactly a
  terminal's normal life. When adding a socket, copy the main one's two lines.

  Reattaching is often cheaper than it looks: the terminal registry replays its
  backlog on attach, so the client rebuilds from the server's state rather than from
  what it missed. Check for that before designing resume logic.

  Note also that the socket handle must be MUTABLE (`let`, not `const`) if handlers
  close over it — a `const` captured by `onData` cannot be replaced, so reconnection
  is impossible without restructuring.
- **The intended timeline architecture** (and the direction to move in): every
  logged event is broadcast over the WebSocket and MERGED client-side, so REST
  is needed only when switching session and when returning from sleep, where
  the gap genuinely cannot be reconstructed locally.
  - The socket already carries the full event (`kind:"event"`, the object the log
    wrote), and `mergeEvents` dedupes by id and sorts by seq, so a socket frame
    and a REST page can arrive in either order.
  - The drift, MEASURED: with synthetic geometry and counters around `fetch`, one
    ordinary socket event costs a FULL `/events` read (the read count goes 1 → 2
    while a message is merely rendered). The event branch merges the payload and
    then schedules `runFeedRefresh`, which re-reads the whole log.
  - What that pass must keep providing, and where it already exists:
    `refreshAgents()` (the `status`/`live` that drives tool-row chrome) — every
    status transition in `src/agent/agent.ts` already emits `kind:"agent-update"`,
    and the WS route attaches a fresh snapshot to each one, so the socket can
    carry it. `catchUpAfterReconnect()` (`?after=<cursor>`) is ALREADY the
    proportional, socket-shaped path; the live branch could use the same call
    instead of a full re-read.
  - Why this is not a quick change: it is the area #54 came from, where the
    socket was made authoritative BEFORE the status path moved with it and every
    tool row broke. Do it as a measured step (count the `/events` reads before and
    after) with the tool-row closure re-verified, not as a tidy-up.
- Agent status (`status`) and "is work in flight" (`live`) are different
  things: a parked tool or a queued prompt is live while the status reads
  `idle`. Use `live`/`isBusy` for control decisions.
- Log events are append-only JSONL; the UI rebuilds state from them. Never
  rewrite history in place.

- **A line of `chat.jsonl` is `LogEvent`: `seq · ts · branch · parent · type · data`.** Nothing else is written.
  `id` (`e<seq>`), `agent` (the session's manifest) and `session` (the log's own directory) are DERIVED on read, and a
  `v` version field is gone entirely. MEASURED before the change: 1,000,000 events / 973MB where those four fields cost
  99MB (10%); a line's header shrank 188B → 119B (36.7%).

  So: **do not add a field to the line that the file already implies**, and do not read those three off a parsed line —
  `readEvents`/`readEventsTail`/`readEventsWindow` return `TeapotEvent` (the line plus the identity), and that is the only
  shape the rest of the code sees. A test that asserts an event is on disk looks for `"seq":N`, not `e.id`: the id is not in
  the file any more, and looking for it would test the format instead of the ordering.

  **NEVER MIGRATE EXISTING LOGS.** They run to gigabytes per session, so rewriting them is a disk-IO event nobody asked
  for; the only thing required is that nothing WRITES the dropped fields again and nothing READS them. An old line still
  has the extra keys — they are ignored because no reader looks at them, and the derived value is what every caller gets.
  There is no compatibility branch anywhere for them, and adding one would be the same mistake with extra steps. The
  `agent`-scraping session recovery path was deleted rather than kept for old files for exactly that reason.

- **Session ownership is `config.agents[].session`, then the directory NAME, then the manifest.** MEASURED: 774 pointers,
  none disagreeing with the directory name. The name is evidence only with its hash (`<agentId>-<hash>`, which teapot mints);
  a bare `<agentId>` directory is the agent's default dir and says nothing — trusting it let a planted
  `sessions/worker` with an `{agentId:"impostor"}` manifest be adopted on restart. The manifest is never trusted over the
  other two: it is a cache, and a bad `addAgent()` run that rewrote 813 of them once orphaned 493 agents' history.
- **A feed row that renders nothing must not stay in the feed array.** `prev` is
  taken positionally from `chatEvents()`, and `groupedWith()` keys on the row
  TYPE, so an invisible row (e.g. `state`, which is in `FEED_TYPES` but has no
  render branch) cuts a run of tool calls in half. Assert "does this type draw
  anything" rather than special-casing one type.
- `--host 0.0.0.0` binds **IPv4 only**; `::` (and a missing hostname) binds
  DUAL-STACK. On a host reachable over both families — Tailscale hands out
  `100.x` and `fd7a:…` — an IPv4-only listener is unreachable from an IPv6
  client. `dualStackHost()` in `src/server/api.ts` maps the wildcard to a
  missing hostname for this reason.
- **`bash(background=true)` collects the job's first moments, and a command that finishes inside that window is a
  FINISHED COMMAND, not a job.** Its output and exit code go into the tool result, no wake is emitted (the exit is held
  during collection), and the id is discarded — an id is a handle for `bash_output`/`kill`, neither of which applies to
  something already reported. So a test that needs a job id, a listed job, or an exit notification must pass
  `bgStartupMs: 0`; the default window is for the model, not for fixtures. Collection stops 500ms after the first output
  rather than at the full window, so a dev server that prints a banner is not delayed — but "prints, then dies" still
  lands inside the grace.

- **A `bash_output(action:"kill")` answers in its own result, and that ending is NOT announced.** The result waits for the exit
  (bounded) and names it — `stopped (signal SIGKILL)`, since a killed child reports `code: null` — and the job is dropped from the
  registry, so no `[harness] Background job report` follows. That report is a second signal for one event, and MEASURED in a long
  session it was read as ANOTHER job ending: the model went on to reason about the ids it had just stopped. The mechanism is
  `BgShell.silentExit`, the same shape as `holdExitNotify` (the exit is recorded, the announcement is the caller's to make).

- **A tool the prompt advertises must be a tool the loop can RUN.** Meta tools
  (`finish`, `set_todo`, `read_memory`, `ask_user`…) are handled by
  `runTurnsUntilIdle`, not by `executeTool`. Their specs live in
  `src/agent/meta-tools.ts` and their handlers in `metaHandlers`, typed
  `Record<MetaToolName, …>` where `MetaToolName` is derived from the table — so a
  spec without a handler is a COMPILE error. Before that, the mismatch was silent:
  the call fell through to `executeTool`, which answered **"unknown tool"** for a
  tool the same request had just described, and the model retried or gave up. A
  handler with no spec was the quieter half — unreachable code.
  - Adding one: an entry in `META_TOOLS` **and** a key in `metaHandlers`. The two
    return kinds are the old if-chain's two control flows: `"next"` is the
    `continue`, `"end"` is `finish` leaving the whole batch (#105).
- **An empty element still occupies its box.** A grouped row renders
  `<div class="avatar avghost ghosted">` as a continuation marker; `avghost` had
  no rule, so it inherited `.avatar`'s `height: 38px` + `margin-top: 2px` and every
  continuation carried 40px of INVISIBLE height. That is why a run of tool rows
  read as sparse while the embed itself was flush. Scope such a reset to the state
  that needs it (`.msg.grouped`), never to the bare class — `avghost` is on every
  row's avatar, so unscoped it collapses the icon everywhere.
- **Leave scroll anchoring to the engine; `overflow-anchor: none` is a debt you pay four times.**
  `.feed` carried `none` and, to replace it, four hand-written corrections with four staleness
  windows (`resyncAfterUnskip`, a mutation re-anchor, a box-change re-anchor, a row-height
  observer). MEASURED in a real browser with `auto` and all four removed: a tool card collapsing
  ABOVE the read position, the composer growing under a reader, the same growth while following,
  and a width change that re-wraps every row — 0px drift in all four. The condition that made
  `none` look necessary (the engine's adjustment arriving as a scroll event and being read as the
  reader leaving) is answered by the gesture latch listening to `wheel`/`touch`/`pointerdown`/
  `keydown` instead of geometry. So: keep the ENGINE's anchoring, and keep script for the
  decisions the engine does not make — the follow policy and the tail pin.

- **`content-visibility: auto` moves the scroll unless the placeholder equals the
  real height.** `contain-intrinsic-size: auto 140px` is a guess, and row heights
  here span three orders of magnitude, so `frontend/feed-reserve.ts` writes each
  row's MEASURED box back via IntersectionObserver (with a ±900px skirt, so a row
  is measured before the scroll reaches it) + ResizeObserver + MutationObserver.
  Chromium does not report a cv unskip as CLS (crbug 40733057), so this cannot be
  caught by a metric — hence `test/feed-reserve.test.ts` and the smoke check.
- **Growing a container and reading its geometry in a later frame is a race.**
  `autosizeComposer` sampled inside a rAF, which can run before the new height is
  laid out; `scrollBottom` then used the OLD maximum and left the feed above the
  tail by exactly the growth. Writing `height` does not lay out, but READING a
  geometry property does — `void el.clientHeight` forces it, then sample and act
  synchronously.
- **Third-party components get a namespace and a containment check.** MCP tools are
  exposed as `mcp__<server>__<tool>`; a plugin's servers are additionally qualified with
  the plugin name (`<plugin>:<server>`) because the registry keys by name and two
  plugins may each ship a `db`. Without the prefix a server exposing `bash` would
  shadow the local shell, and without the qualification one plugin's tools silently
  vanish behind another's.
  - A plugin (`plugin.json`, Agent Plugins spec) is third-party code arriving as a
    directory — usually an extracted archive — so **every package path is resolved with
    `realpath` and proven inside the root**. Checking the literal path misses the only
    attack that matters: a symlink pointing at `~/.ssh`. `plugin.json`, `skills/`, each
    `SKILL.md`, a stdio `command` and `cwd` are all checked, and the failure boundary is
    the NARROWEST one (bad server → that server; bad skill → that skill; bad manifest →
    the plugin).
  - `McpError` uses explicit fields, not parameter properties (`constructor(x, readonly
    y)`): Node's type-stripping loader refuses that syntax and `pnpm test` runs sources
    directly.
- **Remove vs archive vs purge are three different wishes, and conflating them loses
  data.** `removeAgent` originally deleted the agent's config entry while leaving its
  `sessions/` directory on disk: the history survived but nothing in the UI could reach
  it again — recoverable only by knowing the id and hand-editing `config.json`. The
  entry is what binds an agent to a session, so **deleting the entry orphans the
  history** just as surely as deleting the files would. `archived?: boolean` on
  `AgentConfig` is the reversible middle: stopped, hidden, entry and history kept,
  skipped at boot. `purgeAgent` is the only destructive one and deletes both.
  - Anything that "removes" a row from a config list should ask which of these three the
    operator means. A default that is destructive is the one nobody forgives.
- **A compaction must not depend on the TAIL fitting the keep window.** `maybeCompact` walks back from the end keeping messages
  that fit in `KEEP_RECENT_TOKENS` (15k) and cuts before them; ONE message larger than that ends the walk immediately, leaving
  nothing to cut, so the pass did nothing — a 60KB tool result (`maxOutputBytes`, an ordinary `bash`/`read_file` output) is
  ~15k tokens. Both the manual and the automatic path were dead, so context grew past its budget with compaction never firing
  (#288). What needs shrinking is the past, not the message the model is working from: keep the tail, compact before it.

- Compaction is ordered by **cost, not by which mechanism is best**: clip re-issuable
  tool output (free, no history rewritten) → only if that is not enough, summarize →
  only if the summarize fails, truncate. `maybePrune()` used to run unconditionally at
  the top of every turn, gated at `0.6 × budget`, and the budget is itself 75% of the
  model's window — so history was clipped at **45% of the real window** with a quarter
  of it still free. Pruning is destructive in a way compaction is not (a clipped tool
  result leaves the model's context; the log keeps it, but the model must re-issue the
  call), so it may only run once a pass is genuinely over budget.

- The web terminal resizes with `stty -F <pty-slave> rows R cols C` — an
  ioctl(TIOCSWINSZ) on the DEVICE — never by writing `stty` to the child's stdin.
  stdin belongs to whatever owns the tty, so a written command arrives as KEYS in
  vim / less / a REPL. This is what VS Code (node-pty) and Alacritty do; neither
  issues `stty` as text. `resolvePtySlave` finds the device via /proc: `script` is
  spawned with piped stdio, so ITS OWN fd 0 is our pipe, and the pty slave is on
  the shell it FORKS — reading the spawned child's fd 0 returns nothing useful and
  silently falls back to typing. macOS has no /proc, so the `ps` path answers there
  (`ps -A -o pid=,ppid=,tty=`; `-e` means "show the environment" on BSD, and "no
  terminal" prints `??` rather than `?`).

- **`script` refuses to run when its stdin is a socketpair, which is what a piped
  child gets.** Apple's `script.c` checks stdin and only tolerates ENOTTY/ENODEV:

  ```c
  if (tcgetattr(STDIN_FILENO, &tt) == -1 || ioctl(STDIN_FILENO, TIOCGWINSZ, &win) == -1) {
  #ifdef __APPLE__
      if (errno != ENOTTY && errno != ENODEV) err(1, "tcgetattr/ioctl");
  ```

  Node's `stdio: "pipe"` is a socketpair, so on macOS `script` exits 1 with
  `tcgetattr/ioctl: Operation not supported on socket` **before allocating a pty**.
  MEASURED: `DIAG probe ... bsd=1 stderr="script: tcgetattr/ioctl: Operation not
  supported on socket"` while the same argv succeeded under `stdio: "ignore"` — a
  probe that opens a pty answers "can this process run script", not "does this
  script understand this argv", so the dialect is probed by feeding it an option it
  does not have and reading stderr.

  A test that needs a real pty asks `ptyViaScriptAvailable()`
  (`test/helpers/pty-available.ts`) and skips with the host's own reason. Do not
  assert the capability: an absent one is neither a pass nor a bug.

- `script`'s argv is a DIALECT, not a platform: GNU is
  `script -qec '<command line>' <file>` with one string; BSD/macOS is
  `script [-q] <file> <command> [args…]` with the program and its arguments as
  separate entries. `scriptDialect()` probes; `scriptArgsFor(dialect, cmd, args)`
  builds. A GNU `script` on a Darwin host and a BSD one on Linux are both real, so
  `process.platform` is not the answer.

## Commits and releases

- One logical change per commit. Message: `fix(#NNN): <what was wrong>`, with a
  body explaining the **mechanism** and the evidence (a measurement, a test, a
  reproduction) — not just "fixed the bug".
- **One fix per commit, even when several fixes are ready at once.** Work through the reported
  issues one at a time and commit each separately; a batch commit covering five issues makes it
  impossible to follow which change came from which report, to revert one without the others, or
  to answer "did this release fix #262?" without reading the whole diff. A release may of course
  contain several such commits — the tag is not the unit of review, the commit is.
- Keep the trailer area clean: no `Co-Authored-By`, no generated-by lines.
- Releases are tag-driven (`.github/workflows/publish.yml`). Bumping
  `package.json` and pushing the matching `vX.Y.Z` tag publishes to npm; the
  workflow refuses a tag that disagrees with the version.
- **A green publish workflow does not mean the version is installable.** npm
  registers it, and the tarball appears on the CDN later; `dist-tags.latest` can
  even name the new version while
  `https://registry.npmjs.org/<pkg>/-/<pkg>-<v>.tgz` still 404s. Verify the
  TARBALL with a HEAD request before declaring a release done, and do not
  conclude from a 404 that it failed.
- Re-running a publish can return `E409 Cannot publish over previously staged
  version`. That means the version was **already accepted** and is awaiting
  validation — it is not a conflict to resolve. **Do not bump the version to
  "get past" it**; that ships a second, identical release. Wait for the tarball.
- `npm cache clean --force` before trusting `npm view` / `npm pack` / `npm i -g`;
  the cache served stale metadata repeatedly here.
- **Do not sit in a foreground loop waiting for the tarball.** It is one slow,
  dumb wait (MEASURED 5–20 min) and blocking the session on it wastes the whole
  turn. `scripts/wait-npm-version.ts <version>` polls the tarball, clears the
  cache, installs and verifies the INSTALLED `package.json`, then exits 0:

  ```sh
  node scripts/wait-npm-version.ts 0.29.48     # run in a BACKGROUND bash job
  ```

  Start it in the background and keep working; the notification arrives when the
  version is installed.

- **Wait for a workflow with `gh run watch`, never a fixed `sleep`.**

  ```sh
  gh run watch <run-id> --exit-status --interval 15   # exits when the run finishes
  gh run list --workflow=publish.yml --limit 1 --json databaseId -q '.[0].databaseId'
  ```

  `--exit-status` makes the exit code the run's result, so a failing job is visible without
  parsing logs. It returns immediately when the run has already completed, which is why it is
  safe to call even when unsure — a `sleep 340` cannot tell the difference between "still
  running" and "finished 5 minutes ago", and MEASURED, it wasted most of a turn on every release
  in one session. Wrap it in `timeout` so a wedged run cannot block the loop forever.

  **A `timeout` expiry is NOT a test failure — check `status` before believing it.** The `|| echo
  FAILED` idiom above reports whatever the timeout killed, so a slow runner reads as a red build.
  MEASURED on v0.37.47: the Windows job sat `in_progress` for 40+ minutes, the watch hit its 1500s
  timeout, and the loop announced `FAILED windows.yml` — while v0.37.48 (same code, later commit)
  passed the identical job. Before investigating, ask what the run itself says:

  ```sh
  gh run view <run-id> --json status,conclusion -q '"\(.status) \(.conclusion)"'
  # in_progress → nothing failed; the watch gave up. Cancel the wedged run, do not chase a ghost.
  ```

  Only `status=completed` with `conclusion=failure` is a failure worth a log dive.

- **Run release and CI monitoring as a BACKGROUND bash job, not in the foreground.**

  ```sh
  # bash(background=true) — returns a job id immediately, notifies on exit
  node scripts/wait-release.ts <version>
  ```

  It watches `test.yml`, `windows.yml` and `publish.yml`, then the npm tarball, and reports one of
  three outcomes per workflow: `success`, `FAILURE` (naming the failing step) or `STILL RUNNING`
  (a timeout, which is NOT a failure). Exit is non-zero only for a real failure, so it cannot report
  a wedged runner as a red build — the trap described above, which this script replaced.

  The hand-rolled loop it supersedes read:
  `timeout 850 gh run watch $id --exit-status || exit 1` — where `||` fires for both a failed run
  and an expired watch, which is exactly how v0.37.47 was misreported.

  Watching three workflows and then the npm tarball is 5–20 minutes of pure waiting, and in the
  FOREGROUND it costs the whole turn: nothing else can be read, fixed or measured while it runs.
  A release is the one thing here that needs no attention between "push" and "done", so it is
  exactly the work to park in the background. Measured: the same release loop consumed two
  consecutive turns foregrounded, and zero turns backgrounded.

  The same applies to any other long single-purpose wait (`pnpm test` while debugging something
  else, a bulk audit script). Foreground is for a command whose OUTPUT you are about to act on.

- **Never `sleep` to wait for something.** Not in the foreground, and not as "a quick poll".

  ```sh
  sleep 200; npm view teapot-coding-agent version    # ← NEVER
  ```

  `bash` with a `sleep` inside it is UNINTERRUPTIBLE from the operator's side: the call is one
  opaque command that runs to completion, so a 200 s sleep is 200 s in which the session cannot be
  steered, and nobody can see whether anything is happening. `wait_children` and a background job
  are both interruptible — the operator can stop them, and they report on their own.

  Waiting for a condition is a POLL with a bounded deadline, or a background job notification:

  ```sh
  # background job, notified on exit — the preferred shape for a release
  node scripts/wait-npm-version.ts <version>
  ```

  Fixed-duration sleeping is also how a test rots (#136): it passes on a fast machine and fails as
  "precondition not met" on a loaded one, with no hint that it merely ran out of clock. The same
  reasoning applies to the agent's own waiting — a `sleep` cannot tell "finished 5 minutes ago"
  from "still running".

## Live update: `process.execve`, not a supervised child

The update button replaces the process **in place** (`process.execve`, Node 22+). Do not reintroduce
a spawn-and-supervise design — that is what leaked: the old process stayed resident polling
`pidAlive(replacement)` for the ENTIRE lifetime of the new server, keeping every agent object, log
handle, `bus` listener and the 15s tick alive, and `supervise()` added three MORE signal handlers on
top of the ones `shutdown()` already had. One extra full server image per update.

`execve` also removes the daemonization problem #35 fixed by hand: the pid, the process group and the
controlling terminal are unchanged, so the operator's foreground job never ends.

Four things it gets wrong silently, each MEASURED the hard way:

1. **`args[0]` must be the executable**, not the script. `[script, "--config", …]` makes node read
   `--config` as its own option: `script: bad option: --config`, and the new image never starts.
2. **Do not forward all of `process.execArgv`.** Under `node --test` it carries the runner's flags
   (`--test-isolation=process`, dozens of tuning knobs) and the new image re-enters test mode. Filter
   to the ones that make a TS entry runnable (`--experimental-strip-types`, `--import`, …).
3. **Answer the HTTP request BEFORE exec.** `execve` does not return, so awaiting it in the handler
   means the response never flushes: the browser sees `SocketError: other side closed` and cannot
   tell a successful update from a crash. `setImmediate` the handover, return the response first.
4. **The exec releases the port** (verified), so the old `TEAPOT_RESTART_FROM` / `waitForPortFree`
   handover is dead code. Do not bring it back.

Stopping for an update is NOT `dispose()`: that aborts the in-flight LLM call and kills the running
tool, leaving a half-written file and a call whose result never arrives. `Agent.windDownForUpdate()`
lets the current round finish and waits on `settled()`, bounded, reporting agents that missed the
deadline. What to resume is written to `config.resumeAfterUpdate` at shutdown (the log cannot tell
"interrupted" from "finished" afterwards) and consumed once — and it must be in the `raw` mirror or
the clear never persists, so the NEXT update resumes the same sessions again (#67, again).

## Fixing a bug that has been "fixed" before

Some issues here (#40, #54) have been reported fixed and returned. Before
changing code for one of them:

1. **Reproduce it first, and say how.** A measurement in this repo beats a
   theory every time; the wrong conclusions logged on #40 all came from reading
   code instead of driving it.
2. **Find out how the last fix failed.** Usually the helper was right and the
   WIRING was dead, which is why the pure-helper tests were green (#75). Check
   that the code you are about to change is actually called: instrument it, or
   assert the call site, not the helper.
3. **Write the test so it fails on the old code** before you call it fixed.

## Do not patch a symptom into a condition

The tempting fix for "this one case is wrong" is one more `if` in the function that already decides.
It works, it is small, and it makes the next case impossible to reason about — because the function
was not answering one question to begin with.

**The tell:** you are adding a condition (or a third early `return`) to a function whose name
promises a single answer ("is it covered?", "is it live?", "should it render?"), and the new
condition is about a DIFFERENT subject than the existing ones. MEASURED, on `isCoveredByLog`: it
answered "does the log carry this bubble's TEXT?" and was asked, by a later report, "has the
REASONING stretch ended?" — two questions, one boolean. Patching in a `tool_start` timestamp check
made the reported case pass while leaving the shape that produced it: the next caller cannot tell
which question it just asked, and the following bug is guaranteed.

**What to do instead:**

1. **Name the questions separately and return something that carries them.** `liveBufferStatus()`
   returning `{ textCovered, reasoningStale }` makes the call site say which one it acts on. A
   function that has to answer twice should not answer in one boolean.
2. **Put the decision in the CALLER that owns the action.** The renderer is the only place that
   knows whether it is about to paint text, reasoning, or both — so it is the only place that can
   decide correctly.
3. **Make every input the question needs be a parameter.** If a rule depends on event timestamps,
   take the events; do not reach for a module-level clock or a global flag.
4. **Add the report's case as a test AND the neighbouring cases that share the mechanism.** For the
   reasoning bug: reasoning→tool (clear), reasoning→text (keep), later reasoning after the tool
   (keep). One test would have passed against a wrong patch; three pin the boundary.

A guard that refuses the whole class is worth more than a condition that satisfies one report. If
you cannot find the class, say so in the commit body rather than leaving a `if` with no explanation
of what still is not covered.

## State in a Map is state you will lose

`bgShellsByWs` is an in-memory `Map`, so a harness restart forgot every background job while the
processes kept running. MEASURED: a `nohup` sweep started at 10:28 outlived an OOM-killed harness,
kept writing for three hours, and the new instance could only answer `unknown background job …
forgotten on harness restart` — the panel showed nothing for work still in progress.

The general lesson is not "persist this Map". It is that **a restart is part of the lifecycle** and
anything that survives one has to be handled for it. Two shapes, and picking the wrong one is worse
than doing nothing:

- **The process is gone** (an in-flight LLM call, a running turn): dropping it is correct, and the
  code should say so.
- **The process outlives us** (a `nohup` shell, a dev server, a pty): dropping it is a LIE, because
  the thing is still running and something is still waiting for it. What cannot be recovered is the
  HANDLE — no fd survives the parent — so the honest contract is a record saying "pid N is alive and
  its output is no longer reachable", not silence and not a pretend re-attach.

Two refusals worth keeping, both about not acting on stale memory:

- **never signal a pid you only remember.** Pid reuse is real; a record from a previous process names
  a number, not a process you own. Drop the record and tell the operator to stop it by hand.
- **do not re-attach.** Reading a dead pipe is impossible, so an empty output box reads as "it printed
  nothing" — explain why instead.

A pty terminal has the same shape and got the same answer (`detach`, keep running, re-attach on the
next connect) — and note that THIS case is the one where `nohup` is a feature: the job survived an
OOM kill precisely because the agent had used it.

## Known-open: a stale ⏳ badge after returning to a session

**Reported, NOT reproduced.** The sequence given was: send while queued → switch to another session
→ the queue drains (message sent) → switch back → the message is there but the ⏳ badge still shows
one queued.

Three attempts against a real build, each verified to have actually switched sessions (read the
header's `.sub` line, not the URL):

- delivery via `POST /start`
- delivery at a normal turn boundary
- a switch made immediately after sending, inside the drain-then-request window

All three cleared correctly. The operator's own suspicion is a CLIENT SLEEP or a network drop, which a
local fixture cannot produce — and that fits the mechanism: while the socket is disconnected, a
`prompt-delivered` note is never delivered, so the echo survives with nothing left to clear it.

### What was tried and must NOT be repeated

A sweep that cleared other sessions' echoes using `deliveredIds`. `deliveredIds` is derived from
`events()` — the log of the session ON SCREEN — so judging a DIFFERENT session with it is evidence
about the wrong subject. MEASURED: it dropped a live echo and broke the bundle smoke test
("PENDING ECHO MISSING pending STYLE"). The correct cleaner is the `prompt-delivered` note, which
scans every key in `pendingBySession` precisely because it carries the session it belongs to.

So the repair, when this is picked up, is one of:
- make the note survive a disconnect (a resync of delivered ids on reconnect), or
- re-read that session's queue on switch and drop echoes it cannot account for — but ONLY with
  evidence belonging to THAT session.

A fixed bug found on the way is worth keeping in mind here: the badge read the server's three queue
fields as `a ?? b ?? c`, and an EMPTY ARRAY stopped the chain at 0 (`{queue: [], ids: [],
pendingPrompts: 3}` showed 0). Now `frontend/lib/queued-count.ts`, max of the three.

## A limit nobody can see is not a limit

A cap that applies silently is the same bug as no cap, plus a surprise. Two reports, one cause:

- the timeline rendered **no** timeout whenever the model omitted `timeout_ms`, because the row read
  the ARG rather than the EFFECTIVE value — while the server ran the command under a real 120s
  default. Every long command looked unlimited until it died.
- the message an agent got was `TIMEOUT after 120000ms — killed`: no unit a human reads, no mention
  that a parameter controlled it, no way out. MEASURED afterwards: an agent that never learned
  `timeout_ms` existed retried the same too-long command several times.

Rules that came out of it:

1. **Display the value that is ENFORCED, not the one that was passed.** If a default applies, the UI
   must resolve it the same way the server does. Put the default and the clamp in one function
   (`effectiveBashTimeout`) and drive both sides through it; a duplicated constant is only acceptable
   when a shared import would pull heavy code into the bundle, and then a parity TEST is mandatory.
2. **An error the model sees is a prompt.** State what the limit was, whether it was the default or
   explicit, what parameter changes it, and the escape hatch (`background=true` here). "TIMEOUT" alone
   buys another identical attempt.
3. **The parameter's own description is the first place to fix it.** `default 120000` was a number
   with no unit and no warning that the harness kills the command — cheaper to fix there than to
   handle the retries it causes.

## Debugging, and when to stop reasoning
- **When a synthetic reproduction disagrees with the real thing, believe the real
  thing.** A hand-built fixture said a `state` row did not break tool grouping;
  the actual log, replayed through the app's own filter, showed it did. The
  fixture was wrong about the filter, not the app.
- **A wire format is verified by capturing the bytes, never by reading the builder.**
  `read_file` gained image support and I checked that the picture reached the tool
  message — it did — and shipped it. The next real request 400'd
  (`Invalid input: expected string, received undefined`) because `sanitize()` had a
  `content_parts` branch returning `{ role, content }` and dropping `tool_call_id`,
  which the API needs to pair a result with its call. MEASURED fix verification:
  drive the real `chat()` against a local `http` server and `JSON.parse` the body —
  three lines, and it also shows a leaked internal field (`content_parts`) that a
  strict server rejects. `test/tool-image-wire-payload.test.ts` does exactly this
  rather than re-implementing `sanitize()`, so it fails on the bytes actually sent.
- **A claim about the MODEL's behaviour is diagnosed from `chat.jsonl`, not from the code.** "compact後にサボる" turned into
  two wrong diagnoses in a row (an estimate being shown as fact; a missing number) before the log answered it in one pass:
  `grep -l "75%" ~/.local/share/teapot-coding-agent/sessions/*/chat.jsonl`, then read the `usage`, `compaction` and `message`
  events around the hit. It showed the progress request at 09:37:19 carrying a TRUE `context 75% used (787k/1049k)`, the
  compaction at 09:37:56 (786,697 -> 24,036), and the model's next reasoning at 09:37:58 still saying 75% — while the notice in
  the same conversation said 1%. The stale fact was a message the compaction KEPT, which no amount of reading `usageLine`
  would reveal. Read the operator's session log first; it is a recording, not a hypothesis.

- **Drive the artefact, do not read it.** Dump the BUILT bundle's DOM
  (`scripts/smoke-web.mjs`) to see what a user sees. Reading `App.tsx` produced
  three plausible-and-wrong diagnoses in one session; a DOM dump produced the
  answer in one shot.
- **A user's "sometimes it works" is data, not noise.** That a bug is
  intermittent means some condition differs; find the condition (here: whether a
  turn boundary fell between two tool calls) instead of filing it as flaky.
- **A wrong guess about the OPERATOR'S setup is expensive.** Before touching
  anything that listens on a port or holds state, read what is already running
  (`ss -ltnp`) and treat an unknown listener as theirs until proven otherwise.
- When the operator corrects you, `add_feedback` the rule. Two from this session:
  never treat npm's messages as a conflict to work around (E409 = already
  accepted), and never kill a process you have not proven you started.

## Editing many files at once

**Default to `edit_file` / `apply_patch`, not a text-replacement script.** They locate the
target by content and are validated before writing, so a pattern that matches somewhere you
did not intend is REFUSED (`edit_file` demands a unique match) instead of silently rewritten.
A `python`/`sed` replace has no such guard, and MEASURED here: a regex pass over `App.tsx`
rewrote `grouped` → `grouped()` inside the CSS class STRINGS (`" grouped"` became
`" grouped()"`), which broke grouping in a way no typecheck sees — the string is still a
valid string. Repairing it cost more time than making the edits one at a time would have.

- A one-off script IS the right tool when you genuinely want a bulk transform across many
  files (a rename, a wholesale import change). The rule is "no guard rail by accident", not
  "never script": if you script a scoped edit, make the pattern specific and verify the diff.
- One-off scripts that delete or rewrite hundreds of call sites cut four files in half,
  because a brace-matching walker is confused by braces inside template literals and strings.
  Verify EACH file after the edit and revert just that file on failure
  (`node --experimental-strip-types --check <file>` catches TS parse errors that plain
  `node --check` accepts).
- Prefer many small, reviewable edits over one clever transform.
