/**
 * Callback-style temp dirs: the directory NEVER escapes the callback, so a
 * test structurally cannot forget to clean up (the old trackTemp/cleanupTemp
 * registry relied on every author remembering both steps, and failures left
 * hundreds of stray dirs under /tmp).
 *
 *   await useTempDir("mytest-", async (dir) => { … });
 *   await useTempDirs(["ws-", "sess-"], async ([ws, sess]) => { … });
 *
 * Cleanup runs in a `finally`: on success, assertion failure, or throw.
 *
 * Everything lands under ONE root (`testTmpRoot()`), not directly in `os.tmpdir()`:
 * artifacts scattered across /tmp cannot be cleaned up without identifying them by
 * name, and name-based cleanup is how a tidying script deletes somebody else's data.
 */
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { mkdtempInRoot, testTmpRoot } from "./tmp-root.ts";

/** One unique temp dir under the shared test root; removed when `fn` settles. */
export async function useTempDir<T>(
  prefix: string,
  fn: (dir: string) => Promise<T> | T,
): Promise<T> {
  return useTempDirs([prefix], (dirs) => fn(dirs[0]!));
}

/** Several unique temp dirs; ALL are removed once `fn` settles. */
export async function useTempDirs<const P extends readonly string[], T>(
  prefixes: P,
  fn: (dirs: { [K in keyof P]: string }) => Promise<T> | T,
): Promise<T> {
  const dirs: string[] = [];
  try {
    for (const p of prefixes) {
      const dir = await mkdtempInRoot(p);
      dirs.push(dir);
    }
    return await fn(dirs as unknown as { [K in keyof P]: string });
  } finally {
    for (const d of dirs.reverse()) {
      // never follow a bad registration outside the root we create in
      if (!path.resolve(d).startsWith(testTmpRoot())) continue;
      // swallow removal errors — they must not mask the test's own failure
      await rm(d, { recursive: true, force: true }).catch(() => {});
    }
  }
}

/**
 * A directory that is outside EVERY root the file tools may touch (#310).
 *
 * The tools read and write under the temp dir now, so a test that asserts an escape must not use a sibling
 * under `tmpdir()` — that is allowed. `/var/tmp` on POSIX is a different tree from `/tmp`, not a naming
 * convention. (POSIX-only tests; there is no `/var/tmp` on Windows.)
 */
export async function useOutsideDir<T>(
  prefix: string,
  fn: (dir: string) => Promise<T> | T,
): Promise<T> {
  /**
   * `/var/tmp` on POSIX; the home dir on Windows, which has no `/var/tmp` — both are outside `os.tmpdir()` and `/tmp`,
   * which is all the file tools are allowed to touch.
   */
  const base = process.platform === "win32" ? os.homedir() : "/var/tmp";
  const dir = await mkdtemp(path.join(base, prefix));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
