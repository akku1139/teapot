/**
 * Keep a background-job row's identity across snapshots (#290).
 *
 * A snapshot is rebuilt on EVERY output chunk while a job runs (onBackgroundOutput → emitSnapshotUpdate → bgJobs
 * listBgShells, whose `tail` is live output). `<For>` keys on item identity, so a row object that changes on each
 * chunk is disposed and recreated — the panel visibly re-renders and the `<pre>` tail loses selection/scroll.
 * So the tail is CONTENT, not identity: it is delivered separately (`bgJobTails` → the panel's `tailOf`) and a
 * tail-only snapshot keeps every previous row object and array.
 */
export interface BgJobLike {
  id: string;
  cmd: string;
  running: boolean;
  detached?: boolean | undefined;
  pid?: number | null | undefined;
  code?: number | null | undefined;
  startedAt: number;
  tail: string;
  truncated?: boolean | undefined;
}

function sameJob(a: BgJobLike, b: BgJobLike): boolean {
  return (
    a.cmd === b.cmd &&
    a.running === b.running &&
    a.detached === b.detached &&
    a.pid === b.pid &&
    a.code === b.code &&
    a.startedAt === b.startedAt &&
    a.truncated === b.truncated
  );
}

export function mergeBgJobs<T extends BgJobLike>(prev: readonly T[], next: readonly T[]): readonly T[] {
  const before = new Map(prev.map((j) => [j.id, j]));
  let same = prev.length === next.length;
  const merged = next.map((j): T => {
    const old = before.get(j.id);
    if (old && sameJob(old, j)) return old as T;
    same = false;
    return j;
  });
  return same ? prev : merged;
}

/** The live tail per job id — rendered by the row without replacing the row itself. */
export function bgJobTails(jobs: readonly BgJobLike[]): Map<string, string> {
  return new Map(jobs.map((j) => [j.id, j.tail]));
}
