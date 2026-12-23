import { test } from "node:test";
import assert from "node:assert/strict";
import { createCatalog, BROWSE_PAGE_SIZE } from "../src/agent/tool-catalog.ts";

/**
 * `search_tools` must be able to BROWSE one MCP server at a time and page a large catalog without
 * dumping every input schema. The operator's catalog is Notion 65 + Ghidra 208 + Canva 48; the old
 * meta-tool only had free-text query + offset and interleaved every server in catalog order.
 */
const srv = (name: string, n: number, prefix: string) => ({
  id: name,
  name,
  status: "connected",
  tools: Array.from({ length: n }, (_, i) => ({
    name: `${prefix}_${i}`,
    description: `${name} ${prefix} tool number ${i}`,
    inputSchema: { type: "object", properties: { q: { type: "string" } } },
  })),
});

const big = [srv("Notion", 65, "page"), srv("Ghidra", 208, "decompile"), srv("Canva", 48, "design")];
const make = () => createCatalog(big, { builtInCount: 15 });

test("empty query browses one server, case-insensitively, with that server's total", () => {
  const c = make();
  const r = c.search("", 0, { server: "ghidra" });
  assert.equal(r.mode, "browse");
  assert.equal(r.server, "Ghidra");
  assert.equal(r.total, 208, "only Ghidra tools count");
  assert.ok(r.entries.length > 0);
  assert.ok(r.entries.every((e) => e.server === "Ghidra"), "no other server interleaves");
});

test("unknown or ambiguous server is reported with the available names and no entries", () => {
  const c = make();
  const unknown = c.search("", 0, { server: "zzzz" });
  assert.equal(unknown.serverError, "unknown");
  assert.deepEqual(unknown.servers, ["Canva", "Ghidra", "Notion"]);
  assert.equal(unknown.entries.length, 0);

  // "a" fuzzy-matches Canva and Ghidra (both contain a), not Notion -> ambiguous
  const amb = c.search("", 0, { server: "a" });
  assert.equal(amb.serverError, "ambiguous");
  assert.deepEqual(amb.servers, ["Canva", "Ghidra"]);
  assert.equal(amb.entries.length, 0);
});

test("browse pages compactly with a stable offset anchor", () => {
  const c = make();
  const p0 = c.search("", 0, { server: "Ghidra" });
  assert.equal(p0.entries.length, BROWSE_PAGE_SIZE);
  assert.equal(p0.nextOffset, BROWSE_PAGE_SIZE);

  const p1 = c.search("", BROWSE_PAGE_SIZE, { server: "Ghidra" });
  assert.equal(p1.entries.length, BROWSE_PAGE_SIZE);
  assert.notEqual(p1.entries[0]!.id, p0.entries[0]!.id, "the next page is a different slice");
  assert.equal(p1.nextOffset, BROWSE_PAGE_SIZE * 2);

  // 208 = 6*30 + 28: the last page is short and reports end-of-list
  const lastStart = BROWSE_PAGE_SIZE * 6; // 180
  const last = c.search("", lastStart, { server: "Ghidra" });
  assert.equal(last.entries.length, 28);
  assert.equal(last.nextOffset, null);

  // offset past the end is an empty page, not a throw or a negative cursor
  const beyond = c.search("", 500, { server: "Ghidra" });
  assert.equal(beyond.entries.length, 0);
  assert.equal(beyond.nextOffset, null);
  assert.equal(beyond.total, 208);
});

test("query search stays ranked/detailed and is scoped by server", () => {
  const c = make();
  const hit = c.search("decompile", 0, { server: "Ghidra" });
  assert.equal(hit.mode, "search");
  assert.ok(hit.entries.length > 0);
  assert.ok(hit.entries.every((e) => e.server === "Ghidra"));
  assert.ok(hit.entries[0]!.inputSchema, "search results carry the schema needed to run_tool");

  // a term that only exists on another server yields nothing inside the scoped server
  const cross = c.search("page", 0, { server: "Ghidra" });
  assert.equal(cross.total, 0);
  assert.equal(cross.entries.length, 0);
});
