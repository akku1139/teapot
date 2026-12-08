import { mkdir, mkdtemp, rm, readdir, stat } from "node:fs/promises";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/**
 * Every test artifact lives under ONE directory, so cleanup is a single `rm -rf`.
 *
 * Tests used to call `mkdtemp(path.join(os.tmpdir(), prefix))` directly — 70 call sites
 * scattered across 26 files — which spread artifacts across /tmp and made them
 * indistinguishable from anything else on the machine. `pnpm test:clean` then has to
 * guess by name, and guessing is how you delete somebody else's data (measured: /tmp
 * held 2006 teapot fixture directories, 439 MB, and telling them apart from other
 * projects' files took a walk of every candidate).
 *
 * It is ALSO a correctness fix, not just tidiness: a container or CI runner may hand the
 * process a non-/tmp `TMPDIR`, and the removal guard below (`startsWith(tmpdir())`) is
 * only meaningful relative to the root things were actually created in.
 *
 * Override with `TEAPOT_TEST_TMP` to group a run's artifacts somewhere specific — which
 * is what makes "clean up just this run" possible.
 *
 *   const root = testTmpRoot();          // <TMPDIR>/teapot-tests/…
 *   const dir  = await mkdtemp(path.join(root, prefix));
 */

/**
 * Directories handed out by the helpers, removed when the process exits.
 *
 * MEASURED before this: a full suite run left 2350 directories / 723MB in `/tmp/teapot-tests`
 * and NOTHING removed them — the shared root only made cleanup *possible*. The single largest
 * source was one file writing ~1000 files per invocation and never deleting them (195MB).
 *
 * Registering here rather than in each test is the difference between "every test must remember"
 * and "the helper owns it". A test that needs its dirs to outlive the process can pass
 * `{ keep: true }`.
 *
 * Removal runs on `exit`, which fires however the process ends, so a failing assertion does not
 * leak either. `pnpm test:clean` remains for the case where the process is SIGKILLed.
 */
const ownedDirs = new Set<string>();
let exitHookInstalled = false;
function ownDir(dir: string): void {
  ownedDirs.add(dir);
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.on("exit", () => {
    /**
     * The CHECK runs before the cleanup, because the root itself is an owned directory.
     *
     * Removing owned dirs first deletes the whole root — taking any leak inside it along — and the check then finds nothing. That
     * is how a leak check passes vacuously, and it did: MEASURED, a planted `leaked-*` fixture was reported as no leak at all.
     */
    const leftover = leakedEntries();
    for (const d of ownedDirs) {
      try {
        rmSync(d, { recursive: true, force: true });
      } catch {
        /* best effort: an exit hook cannot await, and a failure here must not mask a result */
      }
    }
    if (leftover.length) {
      /**
       * A LEAK FAILS THE PROCESS, because a per-process root makes a leak invisible otherwise.
       *
       * The root is unique to this process, so nothing else will ever look at it again: a fixture that outlives its test would
       * accumulate in `<TMPDIR>/teapot-tests/` forever, one directory per run, and the next person to notice would be reading
       * `du` output. This exit hook runs however the process ends, so it is the one place that sees every leak.
       *
       * A test that genuinely needs a directory to outlive the run says so with `{ keep: true }` on the helper.
       */
      console.error(
        `\nTEST TMP LEAK: ${leftover.length} fixture director${leftover.length === 1 ? "y" : "ies"} outlived the test ` +
          `(root ${testTmpRoot()}):\n${leftover.slice(0, 10).map((e) => `  ${e}`).join("\n")}` +
          `${leftover.length > 10 ? `\n  …and ${leftover.length - 10} more` : ""}\n` +
          `Use mkdtempInRoot/mkdtempInRootSync (they remove their own dir), or pass { keep: true } if it must survive.`,
      );
      process.exitCode = 1;
    }
    // the per-process root is ours alone, so it goes whether or not anything was left in it
    try {
      if (processRoot) rmSync(processRoot, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  });
}

/**
 * What is still under this process's root that no helper owns.
 *
 * A directory handed out by `mkdtempInRoot` is REMOVED by this same hook, so it is not a leak — only something created directly
 * under the root, which nothing but the test can clean up, is. Comparing against `ownedDirs` is what separates the two; without
 * it every tidy run reported its own fixtures as leaked (MEASURED: two fixtures, "2 fixture directories outlived the test").
 */
function leakedEntries(): string[] {
  if (!processRoot) return [];
  try {
    const owned = new Set([...ownedDirs].map((d) => path.basename(d)));
    return readdirSync(processRoot).filter((e) => !owned.has(e));
  } catch {
    return [];
  }
}

/**
 * The parent of this PROCESS's test artifacts.
 *
 * `TEAPOT_TEST_TMP` set explicitly means "group this run here" (CI collects them deliberately), so it is used as given. Otherwise
 * the parent is minted per process — one `mkdtemp` under `<TMPDIR>/teapot-tests/` — because a FIXED shared path is a shared
 * resource with no owner: two runs on one machine (a second checkout, a CI matrix leg, an agent verifying a release) write into
 * the same directory, and one run's cleanup then deletes the other's fixtures mid-test or hits EACCES on a parent another user
 * created. MEASURED: `/tmp/teapot-tests` left owned by another uid at mode 700 made **752** tests fail with
 * `EACCES: permission denied, mkdtemp` while the product code was fine.
 *
 * The per-process parent is also what makes the leak check below meaningful: anything still under it when the process exits was
 * left by THIS run.
 */
export function testTmpRoot(): string {
  const override = process.env.TEAPOT_TEST_TMP;
  if (override) return override;
  if (processRoot) return processRoot;
  const base = path.join(tmpdir(), "teapot-tests");
  mkdirSync(base, { recursive: true });
  processRoot = mkdtempSync(path.join(base, `p${process.pid}-`));
  /**
   * The hook is armed HERE, not by the first directory handed out.
   *
   * A test can create something under the root without asking a helper for it (`mkdtemp(path.join(testTmpRoot(), …))`), and that
   * is exactly the leak the check exists to catch — so waiting for `ownDir` would let the one shape nobody uses the helper for
   * go unreported. Arming here also means every exit path runs it, whether or not a fixture was ever allocated.
   */
  ownDir(processRoot);
  return processRoot;
}

let processRoot: string | null = null;

/**
 * mkdtemp under the shared root, with the root created on demand.
 *
 * A drop-in replacement for `mkdtemp(path.join(os.tmpdir(), prefix))` — same signature,
 * same uniqueness — so call sites change by one expression and keep their behaviour.
 */
export async function mkdtempInRoot(prefix: string): Promise<string> {
  const root = testTmpRoot();
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(path.join(root, prefix));
  ownDir(dir);
  return dir;
}

/** the same, synchronously — for module-level fixtures in tests that cannot await */
export function mkdtempInRootSync(prefix: string): string {
  const root = testTmpRoot();
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(path.join(root, prefix));
  ownDir(dir);
  return dir;
}

/**
 * Remove the base every per-process root lives under — for what a CRASHED run left behind.
 *
 * A normal run removes its own root in the exit hook, so this is not needed for tidiness there; a process killed with SIGKILL
 * never runs the hook, and its `p<pid>-` directory would otherwise stay forever. Two refusals:
 *
 *   - a `p<pid>-` root whose pid is still running is a LIVE test process (another checkout, a parallel leg), so it is skipped
 *     rather than deleted out from under it. A pid that has been reused is indistinguishable from a live one, and guessing
 *     wrong deletes somebody's running fixtures — the refusal costs a stale directory, which a later run removes.
 *   - with `TEAPOT_TEST_TMP` the caller owns the path, so it is removed as before.
 *
 * Reports what it freed, because "did it clean anything" is the question after a run.
 */
export async function cleanTestTmp(): Promise<{ removed: number; bytes: number }> {
  const root = testTmpRoot();
  let removed = 0;
  let bytes = 0;
  const measure = async (p: string): Promise<number> => {
    let total = 0;
    let entries: string[];
    try {
      entries = await readdir(p);
    } catch {
      return 0;
    }
    for (const e of entries) {
      const child = path.join(p, e);
      const s = await stat(child).catch(() => null);
      if (!s) continue;
      total += s.isDirectory() ? await measure(child) : s.size;
    }
    return total;
  };
  try {
    const entries = await readdir(root);
    removed = entries.length;
    bytes = await measure(root);
  } catch {
    return { removed: 0, bytes: 0 }; // nothing there: a clean run
  }
  /**
   * The guard the whole helper exists for: only ever a root this module created. Under an explicit override the caller named the
   * path, so it is theirs to remove; otherwise the base is `<TMPDIR>/teapot-tests`, and each `p<pid>-` under it is checked for a
   * live owner.
   */
  if (process.env.TEAPOT_TEST_TMP) {
    await rm(root, { recursive: true, force: true }).catch(() => {});
    return { removed, bytes };
  }
  const base = path.join(tmpdir(), "teapot-tests");
  if (path.resolve(root) !== path.resolve(base)) return { removed, bytes };
  for (const e of await readdir(base).catch(() => [] as string[])) {
    const pid = /^p(\d+)-/.exec(e)?.[1];
    if (pid && pidAlive(Number(pid))) continue;
    await rm(path.join(base, e), { recursive: true, force: true }).catch(() => {});
  }
  return { removed, bytes };
}

/** is that pid still running? `kill(pid, 0)` is the only portable answer that does not need /proc */
function pidAlive(pid: number): boolean {
  if (pid === process.pid) return true; // our own root, mid-run
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}


/**
 * A per-RUN root, so a single run's artifacts can be removed without touching another's.
 *
 * `TEAPOT_TEST_TMP` may also be set to a fixed path by CI to collect them deliberately.
 */
export async function makeRunRoot(): Promise<string> {
  const base = testTmpRoot();
  await mkdir(base, { recursive: true });
  return mkdtemp(path.join(base, "run-"));
}
