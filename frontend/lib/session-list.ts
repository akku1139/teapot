export interface SessionRow<T> {
  a: T;
  depth: number;
  pinned: boolean;
  lastEventMs: number;
}

/**
 * The left panel's list: top-level sessions sorted by their latest event, pinned first, with
 * sub-agents nested under their parent (their directory is omitted by the row itself).
 *
 * Previously the list was grouped by workspace directory; a flat list ordered by recent activity
 * puts the session the operator is most likely to open back at the top.
 */
export function sortSessionRows<T extends { id: string; parent?: string | undefined }>(args: {
  agents: readonly T[];
  pinned: ReadonlySet<string>;
  lastEventOf: (id: string) => number;
  collapsedSubs?: ReadonlySet<string>;
}): SessionRow<T>[] {
  const { agents, pinned, lastEventOf, collapsedSubs } = args;
  const ids = new Set(agents.map((a) => a.id));
  const kids = new Map<string, T[]>();
  for (const a of agents) {
    if (!a.parent || !ids.has(a.parent)) continue;
    const list = kids.get(a.parent);
    if (list) list.push(a);
    else kids.set(a.parent, [a]);
  }
  const top = agents.filter((a) => !a.parent || !ids.has(a.parent));
  top.sort((a, b) => {
    const pa = pinned.has(a.id) ? 1 : 0;
    const pb = pinned.has(b.id) ? 1 : 0;
    if (pa !== pb) return pb - pa;
    const la = lastEventOf(a.id);
    const lb = lastEventOf(b.id);
    if (la !== lb) return lb - la;
    return a.id.localeCompare(b.id);
  });
  const out: SessionRow<T>[] = [];
  const walk = (a: T, depth: number) => {
    out.push({ a, depth, pinned: depth === 0 && pinned.has(a.id), lastEventMs: lastEventOf(a.id) });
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

/**
 * The newest event time in an agent's subtree (itself + descendants).
 * A sub-agent's activity dates the parent group, so the group rises with its child.
 */
export function subtreeLastEvent<T extends { id: string; parent?: string | undefined }>(
  agents: readonly T[],
  agentId: string,
  direct: (id: string) => number,
): number {
  let max = direct(agentId);
  const stack = [agentId];
  const seen = new Set<string>([agentId]);
  while (stack.length) {
    const cur = stack.pop()!;
    for (const a of agents) {
      if (a.parent !== cur || seen.has(a.id)) continue;
      seen.add(a.id);
      max = Math.max(max, direct(a.id));
      stack.push(a.id);
    }
  }
  return max;
}
