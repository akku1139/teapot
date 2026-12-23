import { test } from "node:test";
import assert from "node:assert/strict";
import { renderMarkdown } from "../frontend/md.ts";

// #325: a bare URL wrapped in bold (`**https://…**`) made the autolinker swallow the
// closing emphasis markers, which left <strong> unbalanced and bolded the rest of the message.
test("bold-wrapped bare URL keeps a balanced strong and a clean link (#325)", () => {
  const url = "https://github.com/akku1139/Meltype-Chimera/pull/new/merge/upstream-sync-2026-12";
  const html = renderMarkdown(`> **${url}**`);

  assert.match(html, /<strong><a [^>]*href="https:\/\/github\.com\/akku1139\/Meltype-Chimera\/pull\/new\/merge\/upstream-sync-2026-12"/);
  assert.match(html, /<\/a><\/strong>/);
  // the URL must not absorb the emphasis markers or a closing tag into its href/text
  assert.ok(!html.includes("**"), "no stray emphasis markers");
  assert.ok(!html.includes(`${url}</strong>`), "strong tag must not leak into the href");

  const opens = (html.match(/<strong>/g) ?? []).length;
  const closes = (html.match(/<\/strong>/g) ?? []).length;
  assert.equal(opens, closes, "strong is balanced");
});

test("text after the blockquote is not swallowed by the bold run (#325)", () => {
  const url = "https://example.com/some-pr-123";
  const full = renderMarkdown(`> **${url}**\n\nafter normal text.`);
  const closeIdx = full.indexOf("</strong>");
  const afterIdx = full.indexOf("after normal text");
  assert.ok(closeIdx >= 0 && afterIdx > closeIdx, "strong closes before the trailing paragraph");
  assert.match(full, /<p>after normal text\.?<\/p>/);
  const tail = full.slice(afterIdx);
  assert.ok(!tail.includes("<strong>"), "the trailing paragraph is not bold");
});

test("ordinary bare autolinks still linkify without trailing punctuation", () => {
  const html = renderMarkdown("see https://example.com/path.");
  assert.match(html, /<a href="https:\/\/example\.com\/path"/);
  assert.ok(html.includes("path</a>"), "trailing period stays outside the link");
});
