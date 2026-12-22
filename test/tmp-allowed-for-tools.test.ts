/**
 * #310 — `/tmp` is allowed alongside the workspace for the built-in file tools.
 *
 * `safeJoin` refused everything outside the workspace, so `read_file`/`write_file`/`edit_file`/`apply_patch` could not touch
 * scratch files the agent (or its bash) legitimately puts in `/tmp`. The allowance is scoped to the file tools: the HTTP file
 * routes keep the workspace as their whole world, because a file panel must not browse the whole disk.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { mkdtempInRoot } from "./helpers/tmp-root.ts";
import { useTempDir } from "./helpers/tmp.ts";
import { safeJoin, executeTool, type ToolContext } from "../src/agent/tools.ts";

async function ctxIn(dir: string): Promise<ToolContext> {
  return { cwd: dir, defaultTimeoutMs: 5_000, maxOutputBytes: 10_000 } as ToolContext;
}

test("the file tools may read and write a file under the temp dir (#310)", async () => {
  await useTempDir("t310ws-", async (ws) => {
    const scratch = await mkdtempInRoot("t310tmp-");
    const ctx = await ctxIn(ws);
    const target = path.join(scratch, "notes.txt");

    const w = await executeTool("write_file", JSON.stringify({ path: target, content: "a\nb\nc\n" }), ctx);
    assert.equal(w.ok, true, `write_file under the temp dir must be allowed: ${w.result}`);
    assert.equal(await readFile(target, "utf8"), "a\nb\nc\n");

    const r = await executeTool("read_file", JSON.stringify({ path: target }), ctx);
    assert.equal(r.ok, true, `read_file under the temp dir must be allowed: ${r.result}`);
    assert.match(r.result, /b/);

    const e = await executeTool(
      "edit_file",
      JSON.stringify({ path: target, old_text: "b", new_text: "B" }),
      ctx,
    );
    assert.equal(e.ok, true, `edit_file under the temp dir must be allowed: ${e.result}`);

    const ap = await executeTool(
      "apply_patch",
      JSON.stringify({
        patch: `*** Begin Patch\n*** Update File: ${target}\n@@\n-a\n+A\n*** End Patch`,
      }),
      ctx,
    );
    assert.equal(ap.ok, true, `apply_patch under the temp dir must be allowed: ${ap.result}`);
    assert.equal(await readFile(target, "utf8"), "A\nB\nc\n");
  });
});

test("a path outside both the workspace AND the temp dir is still refused (#310)", async () => {
  await useTempDir("t310ws2-", async (ws) => {
    const ctx = await ctxIn(ws);
    const r = await executeTool("write_file", JSON.stringify({ path: "/etc/teapot-nope.txt", content: "x" }), ctx);
    assert.equal(r.ok, false, "an absolute path outside workspace+tmp is not allowed");
    assert.match(r.result, /escapes workspace/);
  });
});

test("safeJoin itself stays workspace-only — the allowance is the FILE TOOLS' (#310)", async () => {
  /**
   * The HTTP file-tree/file routes call `safeJoin(workspace, rel)` with no extra roots and must keep refusing `/tmp`: a
   * file panel is not a disk browser. The tools pass the temp roots explicitly, so the widening cannot leak out.
   */
  const ws = await mkdtempInRoot("t310ws3-");
  const inTmp = path.join(tmpdir(), "teapot-310-probe.txt");
  assert.throws(() => safeJoin(ws, inTmp), /escapes workspace/, "safeJoin with no extra roots refuses the temp dir");
  assert.doesNotThrow(() => safeJoin(ws, inTmp, [tmpdir()]), "and accepts it when the caller opts in");
});

test("a workspace that happens to live under the temp dir still resolves relative paths (#310)", async () => {
  await useTempDir("t310ws4-", async (ws) => {
    await mkdir(path.join(ws, "sub"), { recursive: true });
    await writeFile(path.join(ws, "sub", "f.txt"), "hi", "utf8");
    const ctx = await ctxIn(ws);
    const r = await executeTool("read_file", JSON.stringify({ path: "sub/f.txt" }), ctx);
    assert.equal(r.ok, true, r.result);
    assert.match(r.result, /hi/);
  });
});
