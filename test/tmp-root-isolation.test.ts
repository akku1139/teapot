/**
 * The test tmp root is PER PROCESS, and a leak FAILS the run.
 *
 * Both halves are one design: a per-process root means nothing else will ever look at this run's directory again, so a fixture
 * that outlives its test would accumulate forever — one directory per run — and the next person to notice would be reading `du`
 * output. The check is what makes the isolation safe rather than merely tidy.
 *
 * MEASURED, before either existed: `/tmp/teapot-tests` left owned by another uid at mode 700 made **752** tests fail with
 * `EACCES: permission denied, mkdtemp` while the product code was fine — a shared path is a shared resource with no owner.
 *
 * The leak check itself is exercised as a subprocess, because it is an `exit` hook: it can only be observed by watching a
 * process end, and a test that asserts "this process will exit 1" cannot also pass.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { mkdtempInRootSync, testTmpRoot } from "./helpers/tmp-root.ts";

/**
 * The helper's location as a FILE URL, not a path.
 *
 * `import` of a bare Windows path fails with `ERR_UNSUPPORTED_ESM_URL_SCHEME … Received protocol 'd:'` — the runner read
 * `D:\…` as a URL whose scheme is the drive letter. MEASURED as three Windows-only failures of this file.
 */
const HELPER = pathToFileURL(path.resolve(import.meta.dirname, "helpers", "tmp-root.ts")).href;
const BASE = path.join(tmpdir(), "teapot-tests");

/** run a snippet in a child whose tmp root is whatever the helper gives it */
function child(body: string) {
  const src = `import { testTmpRoot, mkdtempInRoot, mkdtempInRootSync } from ${JSON.stringify(HELPER)};
const root = testTmpRoot();
${body}
`;
  const file = path.join(mkdtempInRootSync("leakcheck-"), "run.ts");
  writeFileSync(file, src, "utf8");
  return spawnSync(process.execPath, [file], { encoding: "utf8", env: { ...process.env, TEAPOT_TEST_TMP: "" } });
}

test("the root is unique per process and lives under the shared base", () => {
  const root = testTmpRoot();
  assert.equal(path.dirname(root), BASE, "one base, so a human can find every run's artifacts");
  assert.match(path.basename(root), new RegExp(`^p${process.pid}-`), "named by pid, so `cleanTestTmp` can tell a live run from a dead one");
  assert.equal(testTmpRoot(), root, "and it is stable within the process");
});

test("a run that cleans up after itself leaves nothing behind and exits 0", () => {
  const r = child(`
await mkdtempInRoot("tidy-");
mkdtempInRootSync("tidy-sync-");
`);
  assert.equal(r.status, 0, `a tidy run must not be reported as a leak:\n${r.stderr}`);
  assert.doesNotMatch(r.stderr, /TEST TMP LEAK/);
});

test("a fixture dropped straight into the root FAILS the run, and is named", () => {
  /**
   * This is the shape the check exists for: a test that creates under the root without asking a helper, so nothing removes it.
   * A suite that only made it possible to clean up (`pnpm test:clean`) is what let 723MB accumulate.
   */
  const r = child(`
import { mkdtempSync } from "node:fs";
import path from "node:path";
mkdtempSync(path.join(root, "forgotten-"));
`);
  assert.notEqual(r.status, 0, "a leak must not read as success");
  assert.match(r.stderr, /TEST TMP LEAK/);
  assert.match(r.stderr, /forgotten-/, "and it must name what was left, not just count it");
});

test("the child roots are gone afterwards — the check does not trade a leak for a pile of empty directories", () => {
  const before = new Set(readdirSync(BASE));
  const r = child(`import { mkdtempSync } from "node:fs";\nimport path from "node:path";\nmkdtempSync(path.join(root, "forgotten-"));`);
  assert.notEqual(r.status, 0, "precondition: the leaky child failed");
  const left = readdirSync(BASE).filter((e) => !before.has(e) && e.startsWith("p"));
  assert.deepEqual(left, [], `the per-process root is ours alone, so it goes even when it held a leak (found ${left.join(", ")})`);
});

test("TEAPOT_TEST_TMP is used as given, for a run that collects artifacts deliberately", () => {
  const mine = mkdtempSync(path.join(tmpdir(), "declared-"));
  const r = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", `import { testTmpRoot } from ${JSON.stringify(HELPER)}; console.log(testTmpRoot());`],
    { encoding: "utf8", env: { ...process.env, TEAPOT_TEST_TMP: mine } },
  );
  assert.equal(r.stdout.trim(), mine, "an explicit root is the caller's, not replaced by a per-process one");
});
