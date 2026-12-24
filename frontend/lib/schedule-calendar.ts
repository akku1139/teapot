export interface CalendarDay {
  iso: string;
  day: number;
  today: boolean;
  marked: boolean;
}

export function dateIso(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/** "YYYY-MM" — the prefix an ISO day shares with the month it belongs to. */
export function monthKey(year: number, month0: number): string {
  return `${year}-${String(month0 + 1).padStart(2, "0")}`;
}

/**
 * A Monday-first month grid (6 weeks) with null cells for the leading / trailing blanks.
 * `marked` holds the ISO dates that have a scheduled task's next (or last) run.
 */
export function monthGrid(
  year: number,
  month0: number,
  marked: ReadonlySet<string>,
  todayIso: string,
): Array<CalendarDay | null> {
  const first = new Date(year, month0, 1);
  const lead = (first.getDay() + 6) % 7;
  const daysInMonth = new Date(year, month0 + 1, 0).getDate();
  const cells: Array<CalendarDay | null> = [];
  for (let i = 0; i < 42; i++) {
    const day = i - lead + 1;
    if (day < 1 || day > daysInMonth) {
      cells.push(null);
      continue;
    }
    const iso = dateIso(new Date(year, month0, day));
    cells.push({ iso, day, today: iso === todayIso, marked: marked.has(iso) });
  }
  return cells;
}

/** Tasks whose next or last run lands on the given ISO day. */
export function tasksOnDay<T extends { next?: string | null | undefined; last?: string | null | undefined }>(
  tasks: readonly T[],
  iso: string,
): T[] {
  const out: T[] = [];
  for (const t of tasks) {
    const hit = [t.next, t.last].some((raw) => {
      if (!raw) return false;
      const d = new Date(raw);
      return !Number.isNaN(d.getTime()) && dateIso(d) === iso;
    });
    if (hit) out.push(t);
  }
  return out;
}

/** `<input type=datetime-local>` value (local wall time, no seconds) for an ISO timestamp. */
export function isoToLocalInput(iso?: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Parse a datetime-local value into an ISO UTC timestamp; null for empty/invalid. */
export function localInputToIso(value?: string | null): string | null {
  const s = String(value ?? "").trim();
  if (!s) return null;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}
