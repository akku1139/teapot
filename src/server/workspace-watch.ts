import { promises as fs, statSync, watch, type FSWatcher } from "node:fs";
import path from "node:path";

/**
 * Tell a connected panel that a workspace changed, instead of making it poll.
 *
 * The files panel had a ⟳ button because nothing could tell it. VS Code and every other editor watch the tree and refresh the
 * parts already on screen; a manual button is the fallback for when you cannot.
 *
 * ONE WATCHER PER WORKSPACE, refcounted: several panels can be open (two agents in one repo, or the same agent in two tabs) and
 * `fs.watch` holds a real inotify/FSEvents handle each time it is armed.
 *
 * Two things this deliberately does NOT do:
 *
 *  - report WHAT changed. The client already knows which directories it has expanded and refetches exactly those
 *    (`refreshTree`), and a path list would be redundant state to keep in step;
 *  - fire per event. A `pnpm install` writes thousands of files in a burst, so notifications are debounced — the panel needs to
 *    know "something moved", not to replay the syscall log.
 */

/** Directories whose churn says nothing about the operator's files. */
const IGNORED = /(^|\/)(node_modules|\.git|dist|public\/assets|\.cache|__pycache__)(\/|$)/;

/** Quiet period after the last event; a burst collapses into one notification. */
const DEBOUNCE_MS = 300;

interface Entry {
  watcher: FSWatcher;
  clients: Set<(changedPath: string) => void>;
  timer: ReturnType<typeof setTimeout> | undefined;
}

const watching = new Map<string, Entry>();

/**
 * Watch `root` and call every subscriber once the changes settle.
 *
 * Returns a release function; the last release closes the watcher. `fs.watch` with `recursive: true` is supported on Linux and
 * macOS (the platforms this runs as a product); where it throws — Windows — the caller simply gets no live update, and the tree
 * still loads by fetching, which is the same as before this existed.
 */
export function watchWorkspace(root: string, onChange: (changedPath: string) => void): () => void {
  const key = path.resolve(root);
  // what the last event named — reported to the subscriber so a platform that names nothing is visible
  let lastName = "";
  let entry = watching.get(key);
  if (!entry) {
    let watcher: FSWatcher;
    try {
      watcher = watch(key, { recursive: true });
      watcher.unref?.();
    } catch {
      // no recursive watch here (Windows): report a no-op release rather than throwing at the caller
      return () => {};
    }
    const fresh: Entry = { watcher, clients: new Set(), timer: undefined };
    watcher.on("error", () => {
      // a watch can die with the directory (a removed workspace); drop it so a later open re-arms
      fresh.watcher.close();
      watching.delete(key);
    });
    watcher.on("change", (_event, filename) => {
      const rel = typeof filename === "string" ? filename : filename?.toString() ?? "";
      if (rel && IGNORED.test(rel.replace(/\\/g, "/"))) return;
      lastName = rel;
      if (fresh.timer) clearTimeout(fresh.timer);
      fresh.timer = setTimeout(() => {
        fresh.timer = undefined;
        for (const notify of fresh.clients) {
          try {
            notify(lastName);
          } catch {
          }
        }
      }, DEBOUNCE_MS);
      // a pending timer must not hold the process open at shutdown
      fresh.timer.unref?.();
    });
    watching.set(key, fresh);
    entry = fresh;
  }
  entry.clients.add(onChange);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    entry!.clients.delete(onChange);
    if (entry!.clients.size === 0) {
      if (entry!.timer) clearTimeout(entry!.timer);
      entry!.watcher.close();
      watching.delete(key);
    }
  };
}

/** How many workspaces are watched right now (a test asserts the refcount closes it). */
export function watchedWorkspaces(): string[] {
  return [...watching.keys()];
}

interface PresenceEntry {
  root: string;
  clients: Set<(exists: boolean) => void>;
  watcher: FSWatcher | undefined;
  watchedDir: string | undefined;
  timer: ReturnType<typeof setTimeout> | undefined;
  lastExists: boolean | undefined;
}

const presenceWatching = new Map<string, PresenceEntry>();

function nearestExistingDir(dir: string): string | undefined {
  let cur = path.resolve(dir);
  for (;;) {
    try {
      if (statSync(cur).isDirectory()) return cur;
    } catch {
    }
    const parent = path.dirname(cur);
    if (parent === cur) return undefined;
    cur = parent;
  }
}

function closePresenceWatcher(entry: PresenceEntry): void {
  if (entry.timer) clearTimeout(entry.timer);
  entry.timer = undefined;
  try {
    entry.watcher?.close();
  } catch {
  }
  entry.watcher = undefined;
  entry.watchedDir = undefined;
}

async function checkPresence(entry: PresenceEntry): Promise<void> {
  const exists = await fs
    .stat(entry.root)
    .then((st) => st.isDirectory())
    .catch(() => false);
  if (exists !== entry.lastExists) {
    entry.lastExists = exists;
    for (const notify of entry.clients) {
      try {
        notify(exists);
      } catch {
      }
    }
  }
  const want =
    nearestExistingDir(path.dirname(entry.root)) ?? nearestExistingDir(entry.root);
  if (want && want !== entry.watchedDir) {
    closePresenceWatcher(entry);
    armPresenceWatcher(entry);
  }
}

function schedulePresenceCheck(entry: PresenceEntry): void {
  if (entry.timer) clearTimeout(entry.timer);
  entry.timer = setTimeout(() => {
    entry.timer = undefined;
    void checkPresence(entry);
  }, DEBOUNCE_MS);
  entry.timer.unref?.();
}

function armPresenceWatcher(entry: PresenceEntry): void {
  const watchDir =
    nearestExistingDir(path.dirname(entry.root)) ?? nearestExistingDir(entry.root);
  if (!watchDir) return;
  try {
    const watcher = watch(watchDir, { recursive: false });
    watcher.unref?.();
    entry.watcher = watcher;
    entry.watchedDir = watchDir;
    watcher.on("change", () => schedulePresenceCheck(entry));
    watcher.on("error", () => {
      closePresenceWatcher(entry);
      schedulePresenceCheck(entry);
    });
  } catch {
  }
}

/**
 * Watch whether a workspace path exists. Unlike watchWorkspace, a missing workspace must still
 * notify when its directory is recreated, so this watches the nearest existing parent
 * non-recursively and reports only existence transitions.
 */
export function watchWorkspacePresence(
  root: string,
  onChange: (exists: boolean) => void,
): () => void {
  const key = path.resolve(root);
  let entry = presenceWatching.get(key);
  if (!entry) {
    entry = {
      root: key,
      clients: new Set(),
      watcher: undefined,
      watchedDir: undefined,
      timer: undefined,
      lastExists: undefined,
    };
    armPresenceWatcher(entry);
    presenceWatching.set(key, entry);
  }
  entry.clients.add(onChange);
  if (entry.lastExists !== undefined) {
    try {
      onChange(entry.lastExists);
    } catch {
    }
  } else {
    void checkPresence(entry);
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const current = presenceWatching.get(key);
    if (!current) return;
    current.clients.delete(onChange);
    if (current.clients.size === 0) {
      closePresenceWatcher(current);
      presenceWatching.delete(key);
    }
  };
}
