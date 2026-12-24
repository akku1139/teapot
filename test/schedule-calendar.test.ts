import { test } from "node:test";
import assert from "node:assert/strict";
import { dateIso, isoToLocalInput, localInputToIso, monthGrid, monthKey, tasksOnDay } from "../frontend/lib/schedule-calendar.ts";

test("monthGrid lays out a Monday-first month with marks and today", () => {
  // 2026-01-01 is a Thursday -> 3 leading blanks (Mon, Tue, Wed)
  const cells = monthGrid(2026, 0, new Set(["2026-01-05"]), "2026-01-02");
  assert.equal(cells.length, 42, "a fixed 6-week grid");
  assert.equal(cells[0], null);
  assert.equal(cells[2], null);
  assert.equal(cells[3]?.day, 1);
  assert.equal(cells[3]?.iso, "2026-01-01");
  assert.equal(cells[4]?.today, true, "the todayIso cell is marked");
  assert.equal(cells[7]?.day, 5);
  assert.equal(cells[7]?.marked, true, "a date with a task is marked");
  assert.equal(cells.filter((c) => c === null).length, 42 - 31, "only January days are filled");
  assert.equal(cells.filter((c) => c?.day === 31).length, 1);
});

test("dateIso uses local calendar fields, zero-padded", () => {
  assert.equal(dateIso(new Date(2026, 0, 9)), "2026-01-09");
  assert.equal(dateIso(new Date(2026, 11, 31)), "2026-12-31");
  assert.equal(monthKey(2026, 0), "2026-01");
  assert.equal(monthKey(2026, 11), "2026-12");
});

test("tasksOnDay picks tasks whose next or last run lands on the day", () => {
  const tasks = [
    { id: "a", next: new Date(2026, 0, 5, 9, 0).toISOString() },
    { id: "b", last: new Date(2026, 0, 5, 18, 0).toISOString() },
    { id: "c", next: new Date(2026, 0, 6, 9, 0).toISOString() },
    { id: "d", next: "not a date" },
    { id: "e" },
  ];
  assert.deepEqual(tasksOnDay(tasks, "2026-01-05").map((t) => t.id), ["a", "b"]);
  assert.deepEqual(tasksOnDay(tasks, "2026-01-07").map((t) => t.id), []);
});

test("isoToLocalInput / localInputToIso round-trip local wall time and reject junk", () => {
  const local = new Date(2026, 0, 5, 9, 30);
  const iso = local.toISOString();
  assert.equal(isoToLocalInput(iso), "2026-01-05T09:30");
  assert.equal(localInputToIso("2026-01-05T09:30"), iso);
  assert.equal(isoToLocalInput(""), "");
  assert.equal(isoToLocalInput("not a date"), "");
  assert.equal(localInputToIso(""), null);
  assert.equal(localInputToIso("nonsense"), null);
});
