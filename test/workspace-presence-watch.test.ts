import test from "node:test";
import { mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { mkdtempInRootSync } from "./helpers/tmp-root.ts";
import { waitFor } from "./helpers/wait-for.ts";
import { markPosixOnly } from "./helpers/posix-only.ts";
import { watchWorkspacePresence } from "../src/server/workspace-watch.ts";

markPosixOnly("fs.watch workspace presence");

test("workspace presence watcher reports create, delete and recreate", async () => {
  const parent = mkdtempInRootSync("presence-");
  const ws = path.join(parent, "ws");
  const seen: boolean[] = [];
  const release = watchWorkspacePresence(ws, (exists) => seen.push(exists));
  try {
    mkdirSync(ws);
    await waitFor(() => seen.includes(true), { what: "the workspace to become present" });
    rmSync(ws, { recursive: true, force: true });
    await waitFor(() => seen.at(-1) === false, { what: "the workspace to become missing" });
    mkdirSync(ws);
    await waitFor(() => seen.at(-1) === true, { what: "the workspace to be recreated" });
  } finally {
    release();
  }
});
