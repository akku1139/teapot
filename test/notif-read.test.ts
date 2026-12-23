import { test } from "node:test";
import assert from "node:assert/strict";
import { arrivesRead } from "../frontend/lib/notif-read.ts";

const base = {
  notifAgentId: "a1",
  selectedAgentId: "a1",
  following: true,
  visible: true,
};

test("a watched timeline row arrives read while following its session", () => {
  assert.equal(arrivesRead({ ...base, hasTimelineRow: true }), true);
});

test("an ambient alert without a timeline row is never auto-read, even while following", () => {
  // the reported bug: background/system notifications that did not reach the timeline were
  // born dim/read because selected+following+visible was treated as "seen"
  assert.equal(arrivesRead({ ...base, hasTimelineRow: false }), false);
  assert.equal(arrivesRead({ ...base, hasTimelineRow: undefined }), true, "omitted flag keeps prior behavior");
});

test("hidden tab, other session, or not following stays unread", () => {
  assert.equal(arrivesRead({ ...base, visible: false, hasTimelineRow: true }), false);
  assert.equal(arrivesRead({ ...base, selectedAgentId: "other", hasTimelineRow: true }), false);
  assert.equal(arrivesRead({ ...base, following: false, hasTimelineRow: true }), false);
});
