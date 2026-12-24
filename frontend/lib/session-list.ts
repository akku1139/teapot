export interface SessionClock {
  /** start of the CURRENT run; present while the session is running (Running group, oldest first) */
  runningSince?: number | undefined;
  /** end of the last run; Recent is ordered newest first by this */
  lastIdleAt?: number | undefined;
  /** a parked question / failure / unread completion — presented before Running */
  needsYou?: boolean | undefined;
}

export interface SessionRow<T> {
  a: T;
  depth: number;
  pinned: boolean;
}

/**
 * The left panel's list: top-level agents grouped as Needs you → Running → Recent, pinned first, with
 * sub-agents nested under their parent (their directory is omitted by the row itself).
 *
 * Ordering must NOT follow event timestamps: a running session emits hundreds of events and would swap
 * places continuously with other running sessions. Running is ordered by its run START (oldest first,
 * fixed until the run ends); Recent by the last run END (newest first); Loading a session does not move
 * it. A subtree aggregates its children: any needs-you child lifts the group, a running child makes the
 * group Running (earliest start wins so another child starting does not move it), and the newest finish
 * dates the group in Recent.
 */
export function sortSessionRows<T extends { id: string; parent?: string | undefined }>(args: {
  agents: readonly T[];
  pinned: ReadonlySet<string>;
  clockOf: (id: string) => SessionClock;
  collapsedSubs?: ReadonlySet<string>;
}): SessionRow<T>[] {
  const { agents, pinned, clockOf, collapsedSubs } = args;
  const ids = new Set(agents.map((a) => a.id));
  const kids = new Map<string, T[]>();
  for (const a of agents) {
    if (!a.parent || !ids.has(a.parent)) continue;
    const list = kids.get(a.parent);
    if (list) list.push(a);
    else kids.set(a.parent, [a]);
  }
  const groupClocks = new Map<string, SessionClock>();
  const groupClock = (a: T, seen: Set<string>): SessionClock => {
    const cached = groupClocks.get(a.id);
    if (cached) return cached;
    seen.add(a.id);
    const own = clockOf(a.id);
    let needsYou = !!own.needsYou;
    let runningSince = own.runningSince;
    let lastIdleAt = own.lastIdleAt;
    for (const c of kids.get(a.id) ?? []) {
      if (seen.has(c.id)) continue;
      const cc = groupClock(c, seen);
      if (cc.needsYou) needsYou = true;
      if (typeof cc.runningSince === "number")
        runningSince = typeof runningSince === "number" ? Math.min(runningSince, cc.runningSince) : cc.runningSince;
      if (typeof cc.lastIdleAt === "number")
        lastIdleAt = typeof lastIdleAt === "number" ? Math.max(lastIdleAt, cc.lastIdleAt) : cc.lastIdleAt;
    }
    const out: SessionClock = { needsYou, runningSince, lastIdleAt };
    groupClocks.set(a.id, out);
    return out;
  };
  const bucket = (c: SessionClock): number => (c.needsYou ? 0 : typeof c.runningSince === "number" ? 1 : 2);
  const top = agents.filter((a) => !a.parent || !ids.has(a.parent));
  const clocks = new Map(top.map((a) => [a.id, groupClock(a, new Set())]));
  top.sort((a, b) => {
    const pa = pinned.has(a.id) ? 1 : 0;
    const pb = pinned.has(b.id) ? 1 : 0;
    if (pa !== pb) return pb - pa;
    const ca = clocks.get(a.id)!;
    const cb = clocks.get(b.id)!;
    const ba = bucket(ca);
    const bb = bucket(cb);
    if (ba !== bb) return ba - bb;
    if (ba === 1) {
      const ra = ca.runningSince ?? Number.POSITIVE_INFINITY;
      const rb = cb.runningSince ?? Number.POSITIVE_INFINITY;
      if (ra !== rb) return ra - rb;
    } else {
      const ia = ca.lastIdleAt ?? Number.NEGATIVE_INFINITY;
      const ib = cb.lastIdleAt ?? Number.NEGATIVE_INFINITY;
      if (ia !== ib) return ib - ia;
    }
    return a.id.localeCompare(b.id);
  });
  const out: SessionRow<T>[] = [];
  const walk = (a: T, depth: number) => {
    out.push({ a, depth, pinned: depth === 0 && pinned.has(a.id) });
    if (depth === 0 && collapsedSubs?.has(a.id)) return;
    for (const c of kids.get(a.id) ?? []) walk(c, depth + 1);
  };
  for (const a of top) walk(a, 0);
  return out;
}

/**
 * Hide ghost sessions (workspaceMissing) for the toggle, without orphaning a live child:
 * a ghost parent that still has a live descendant stays in the list so the child keeps its
 * parent row (the rule the old tree grouping had).
 */
export function filterGhostAgents<
  T extends { id: string; parent?: string | undefined; workspaceMissing?: boolean | undefined },
>(agents: readonly T[], hide: boolean): readonly T[] {
  if (!hide) return agents;
  const byId = new Map(agents.map((a) => [a.id, a]));
  const keep = new Set<string>();
  for (const a of agents) {
    if (a.workspaceMissing) continue;
    keep.add(a.id);
    let cur = a.parent;
    const seen = new Set<string>();
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      keep.add(cur);
      cur = byId.get(cur)?.parent;
    }
  }
  return agents.filter((a) => keep.has(a.id));
}
