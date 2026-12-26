import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { createCatalog } from "../src/agent/tool-catalog.ts";
import { BUILTIN_NAMESPACES } from "../src/agent/builtin-namespaces.ts";
import { executeTool, toolSpecs } from "../src/agent/tools.ts";
import { metaToolSpecs } from "../src/agent/meta-tools.ts";
import { useTempDirs } from "./helpers/tmp.ts";

test("skill namespace is advertised while legacy tool names stay dispatchable", async () => {
  const c = createCatalog([], { builtInCount: 0, namespaces: BUILTIN_NAMESPACES });
  assert.equal(c.resolve("skill/list")?.name, "list");
  assert.equal(c.resolve('["builtin:skill","load"]')?.name, "load");
  assert.equal(c.resolve("skill/save")?.name, "save");
  assert.equal(toolSpecs().some((t) => t.function.name === "load_skill"), false, "load_skill is not advertised");
  assert.equal(toolSpecs().some((t) => t.function.name === "save_skill"), false, "save_skill is not advertised");
  assert.equal(metaToolSpecs().some((s) => s.function.name === "list_skills"), false, "list_skills is not advertised");

  await useTempDirs(["skn-", "skns-"], async ([ws]) => {
    const root = path.join(ws!, "skills");
    mkdirSync(root, { recursive: true });
    const ctx = {
      cwd: ws,
      maxOutputBytes: 100_000,
      skillRoots: [{ dir: root, source: "global" }],
    } as never;

    const saved = await executeTool(
      "run_tool",
      JSON.stringify({
        tool_id: "skill/save",
        arguments: { name: "deploy", description: "deploy notes", content: "# Deploy playbook" },
      }),
      ctx,
    );
    assert.equal(saved.ok, true, saved.result);

    const listed = await executeTool(
      "run_tool",
      JSON.stringify({ tool_id: "skill/list", arguments: {} }),
      ctx,
    );
    assert.equal(listed.ok, true, listed.result);
    assert.match(listed.result, /deploy/);

    const loaded = await executeTool(
      "run_tool",
      JSON.stringify({ tool_id: "skill/load", arguments: { name: "deploy" } }),
      ctx,
    );
    assert.equal(loaded.ok, true, loaded.result);
    assert.match(loaded.result, /# Deploy playbook/);

    const legacy = await executeTool("load_skill", JSON.stringify({ name: "deploy" }), ctx);
    assert.equal(legacy.ok, true, "the old load_skill name still dispatches");
    assert.match(legacy.result, /# Deploy playbook/);
  });
});
