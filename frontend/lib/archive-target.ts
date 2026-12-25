export function archiveClosesOpenSession(
  selectedId: string | null | undefined,
  removed: ReadonlySet<string>,
): boolean {
  return !!selectedId && removed.has(selectedId);
}
