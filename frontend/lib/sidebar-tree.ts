export interface TreeAgent {
  id: string;
  parent?: string | undefined;
  workspace: string;
  workspaceMissing?: boolean;
}

export function subAgentDisplayName(id: string, personas: readonly string[] = []): string | null {
  const at = id.indexOf("-sub");
  if (at === -1) return null;
  const rest = id.slice(at + "-sub".length).replace(/^-+/, "");
  if (!rest) return null;
  const parts = rest.split("-");
  const name = personas.includes(parts[0] ?? "") ? parts.slice(1).join("-") : rest;
  return name.replace(/_/g, " ").trim() || null;
}

export function descendantsOf<T extends TreeAgent>(
  agents: readonly T[],
  agentId: string,
  seen = new Set<string>(),
): T[] {
  const out: T[] = [];
  const guard = new Set(seen);
  for (const a of agents) {
    if (a.parent !== agentId) continue;
    if (guard.has(a.id)) continue;
    guard.add(a.id);
    out.push(a, ...descendantsOf(agents, a.id, guard));
  }
  return out;
}
