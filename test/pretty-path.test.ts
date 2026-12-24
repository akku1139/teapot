import { test } from "node:test";
import assert from "node:assert/strict";
import { pathBasename, prettyHomePath } from "../frontend/lib/pretty-path.ts";

test("pathBasename returns the last component for POSIX and Windows paths (#dir-label)", () => {
  assert.equal(pathBasename("/home/u/projects/teapot"), "teapot");
  assert.equal(pathBasename("/home/u/projects/teapot/"), "teapot");
  assert.equal(pathBasename("C:\\Users\\u\\work\\teapot"), "teapot");
  assert.equal(pathBasename("/"), "/");
  assert.equal(pathBasename(""), "");
  assert.equal(pathBasename(undefined), "");
});

test("prettyHomePath collapses only a real home prefix to ~ (#dir-label)", () => {
  assert.equal(prettyHomePath("/home/u/work/teapot", "/home/u"), "~/work/teapot");
  assert.equal(prettyHomePath("/home/u", "/home/u"), "~");
  assert.equal(prettyHomePath("/home/u/", "/home/u/"), "~");
  assert.equal(prettyHomePath("/home/other/teapot", "/home/u"), "/home/other/teapot", "no prefix match");
  assert.equal(prettyHomePath("/home/user2/x", "/home/u"), "/home/user2/x", "a sibling name is not the home dir");
  assert.equal(prettyHomePath("/tmp/ws", ""), "/tmp/ws", "without a home value the path is unchanged");
  assert.equal(prettyHomePath("", "/home/u"), "");
  assert.equal(prettyHomePath("C:\\Users\\u\\proj", "C:\\Users\\u"), "~\\proj");
});
