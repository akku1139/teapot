/**
 * apply_patch rollback correctness (review findings on the edit-tool rollback path).
 *
 * The old commit phase deleted files in a loop and, when a later delete failed, tried to
 * restore the earlier ones by READING THEM BACK — after they had already been removed, so the
 * restore silently did nothing while the tool answered "rolled back (no files changed)".
 * It also wrote through a temp file + rename with the default mode (losing an executable bit),
 * left created parent directories behind, swallowed restore errors, and never noticed a file
 * changing between hunk validation and the rename.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { promises as fsp } from "node:fs";
import { existsSync } from "node:fs";
import path from "node:path";
import { executeTool, type ToolContext } from "../src/agent/tools.ts";
import { useTempDir } from "./helpers/tmp.ts";
import { markPosixOnly } from "./helpers/posix-only.ts";

markPosixOnly("chmod-based commit failures and POSIX file modes");

async function withCtx(fn: (ctx: ToolContext) => Promise<void>): Promise<void> {
  await useTempDir("teapot-aprb-", async (dir) => {
    await fn({ cwd: dir, defaultTimeoutMs: 5_000, maxOutputBytes: 10_000, skillRoots: [] });
  });
}

const runPatch = (ctx: ToolContext, patch: string) =>
  executeTool("apply_patch", JSON.stringify({ patch }), ctx);

/** make `dir` read-only so unlink inside it fails with EACCES */
async function lockDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  await chmod(dir, 0o555);
}

test("a failed delete restores the files deleted before it (delete-phase rollback)", async () => {
  await withCtx(async (ctx) => {
    await writeFile(path.join(ctx.cwd, "one.txt"), "one\n");
    const locked = path.join(ctx.cwd, "locked");
    await lockDir(locked);
    await chmod(locked, 0o755);
    await writeFile(path.join(locked, "two.txt"), "two\n");
    await chmod(locked, 0o555);
    try {
      const r = await runPatch(
        ctx,
        `*** Begin Patch
*** Delete File: one.txt
*** Delete File: locked/two.txt
*** End Patch`,
      );
      assert.equal(r.ok, false, `expected the second delete to fail, got: ${r.result}`);
      assert.match(r.result, /rolled back/);
      assert.doesNotMatch(r.result, /INCOMPLETE|inconsistent/i);
      assert.equal(
        await readFile(path.join(ctx.cwd, "one.txt"), "utf8"),
        "one\n",
        "the first delete must be restored from its snapshot, not read back after removal",
      );
      assert.equal(await readFile(path.join(locked, "two.txt"), "utf8"), "two\n");
    } finally {
      await chmod(locked, 0o755);
    }
  });
});

test("a Move whose source delete fails restores the destination and an earlier delete", async () => {
  await withCtx(async (ctx) => {
    await writeFile(path.join(ctx.cwd, "keep.txt"), "keep\n");
    const locked = path.join(ctx.cwd, "locked");
    await lockDir(locked);
    await chmod(locked, 0o755);
    await writeFile(path.join(locked, "src.txt"), "src old\n");
    await chmod(locked, 0o555);
    try {
      const r = await runPatch(
        ctx,
        `*** Begin Patch
*** Delete File: keep.txt
*** Update File: locked/src.txt
*** Move to: moved.txt
@@
-src old
+src new
*** End Patch`,
      );
      assert.equal(r.ok, false, `expected the move's source delete to fail, got: ${r.result}`);
      assert.match(r.result, /rolled back/);
      assert.equal(existsSync(path.join(ctx.cwd, "moved.txt")), false, "the destination write must be undone");
      assert.equal(await readFile(path.join(ctx.cwd, "keep.txt"), "utf8"), "keep\n", "the earlier delete must be restored");
      assert.equal(await readFile(path.join(locked, "src.txt"), "utf8"), "src old\n", "the move source stays untouched");
    } finally {
      await chmod(locked, 0o755);
    }
  });
});

test("created parent directories are removed when a commit is rolled back", async () => {
  await withCtx(async (ctx) => {
    const locked = path.join(ctx.cwd, "locked");
    await lockDir(locked);
    await chmod(locked, 0o755);
    await writeFile(path.join(locked, "gone.txt"), "gone\n");
    await chmod(locked, 0o555);
    try {
      const r = await runPatch(
        ctx,
        `*** Begin Patch
*** Add File: newdir/sub/added.txt
+x
*** Delete File: locked/gone.txt
*** End Patch`,
      );
      assert.equal(r.ok, false, `expected the delete to fail, got: ${r.result}`);
      assert.match(r.result, /rolled back/);
      assert.equal(existsSync(path.join(ctx.cwd, "newdir")), false, "the directories the patch created must be removed");
      assert.equal(await readFile(path.join(locked, "gone.txt"), "utf8"), "gone\n");
    } finally {
      await chmod(locked, 0o755);
    }
  });
});

test("an executable file keeps its mode through an update and a move", async () => {
  await withCtx(async (ctx) => {
    const script = path.join(ctx.cwd, "run.sh");
    await writeFile(script, "echo one\n");
    await chmod(script, 0o755);
    const r = await runPatch(
      ctx,
      `*** Begin Patch
*** Update File: run.sh
@@
-echo one
+echo two
*** End Patch`,
    );
    assert.ok(r.ok, r.result);
    assert.equal((await stat(script)).mode & 0o777, 0o755, "the update must not drop the executable bit");

    await writeFile(path.join(ctx.cwd, "old.sh"), "echo m\n");
    await chmod(path.join(ctx.cwd, "old.sh"), 0o755);
    const mv = await runPatch(
      ctx,
      `*** Begin Patch
*** Update File: old.sh
*** Move to: new.sh
@@
-echo m
+echo moved
*** End Patch`,
    );
    assert.ok(mv.ok, mv.result);
    assert.equal((await stat(path.join(ctx.cwd, "new.sh"))).mode & 0o777, 0o755, "a move must keep the source's mode");
  });
});

test("rollback itself failing is reported as INCOMPLETE, never as 'no files changed'", async () => {
  await withCtx(async (ctx) => {
    await writeFile(path.join(ctx.cwd, "a.txt"), "original\n");
    const locked = path.join(ctx.cwd, "locked");
    await lockDir(locked);
    await chmod(locked, 0o755);
    await writeFile(path.join(locked, "gone.txt"), "gone\n");
    await chmod(locked, 0o555);
    const origWrite = fsp.writeFile;
    const target = path.join(ctx.cwd, "a.txt");
    // make ONLY the restore write fail (it stages as <target>.teapot-restore-...tmp); the patch's
    // own staging temp is <target>.teapot-patch-...tmp and stays writable
    (fsp as unknown as { writeFile: (...a: unknown[]) => Promise<void> }).writeFile = (async (
      p: unknown,
      data: unknown,
      options?: unknown,
    ) => {
      if (String(p).includes(".teapot-restore-")) throw Object.assign(new Error("disk I/O error"), { code: "EIO" });
      return origWrite(p as never, data as never, options as never);
    }) as unknown as typeof fsp.writeFile;
    try {
      const r = await runPatch(
        ctx,
        `*** Begin Patch
*** Delete File: a.txt
*** Delete File: locked/gone.txt
*** End Patch`,
      );
      assert.equal(r.ok, false);
      assert.match(r.result, /INCOMPLETE/);
      assert.match(r.result, /a\.txt/, "the path that could not be restored must be named");
      assert.doesNotMatch(r.result, /no files changed/, "an incomplete rollback must not claim nothing changed");
    } finally {
      (fsp as unknown as { writeFile: typeof origWrite }).writeFile = origWrite;
      await chmod(locked, 0o755);
    }
  });
});

test("an update is refused when the file changed after its hunks were validated", async () => {
  await withCtx(async (ctx) => {
    const file = path.join(ctx.cwd, "s.txt");
    await writeFile(file, "old\n");
    const origRead = fsp.readFile;
    // the hunks read utf8; the pre-commit snapshot re-reads the bytes — make the second read differ
    (fsp as unknown as { readFile: (...a: unknown[]) => Promise<unknown> }).readFile = (async (
      p: unknown,
      options?: unknown,
    ) => {
      if (String(p) === file) {
        if (options === "utf8") return "old\n";
        return Buffer.from("changed by someone else\n");
      }
      return origRead(p as never, options as never);
    }) as unknown as typeof fsp.readFile;
    try {
      const r = await runPatch(
        ctx,
        `*** Begin Patch
*** Update File: s.txt
@@
-old
+new
*** End Patch`,
      );
      assert.equal(r.ok, false, "a stale update must be refused");
      assert.match(r.result, /changed while the patch was being prepared/);
      assert.equal(await readFile(file, "utf8"), "old\n", "the stale write must not overwrite the other change");
    } finally {
      (fsp as unknown as { readFile: typeof origRead }).readFile = origRead;
    }
  });
});

test("Delete File on a directory is rejected before any change", async () => {
  await withCtx(async (ctx) => {
    const dir = path.join(ctx.cwd, "d");
    await mkdir(dir, { recursive: true });
    const r = await runPatch(
      ctx,
      `*** Begin Patch
*** Delete File: d
*** End Patch`,
    );
    assert.equal(r.ok, false);
    assert.match(r.result, /is a directory/);
    assert.equal(existsSync(dir), true);
  });
});
