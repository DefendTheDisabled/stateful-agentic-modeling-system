/** Core watches Location roots non-recursively. Bun shares that handle with later
 * recursive fs.watch calls, retaining the first call's recursion mode. Keep the
 * root watch and acquire recursion at each selected top-level directory instead.
 * No host process authority, polling, dependency, or standalone/v1 change. */
import { lstatSync, readdirSync, watch, type FSWatcher } from 'node:fs';
import { join } from 'node:path';
import type { FileScope } from '../../files/scope.js';
import type { FileWatchFactory } from '../../files/watcher.js';
import type { Diagnostic } from './settlement.js';

export function watchProjectFiles(project: string, scope: FileScope, events: Parameters<FileWatchFactory>[2],
  record: Diagnostic = () => {}): ReturnType<FileWatchFactory> {
  const children = new Map<string, { watcher: FSWatcher; dev: number; ino: number }>();
  let stopped = false;
  const failed = (path: string, error: unknown) => {
    try { record('file-watcher-failed', { path, error: String(error) }); } catch { /* diagnostics cannot own the watcher lifetime */ }
  };
  const closeChild = (name: string) => {
    const child = children.get(name);
    if (!child) return;
    children.delete(name);
    child.watcher.close();
  };
  // A directory and its files commonly arrive in the same synchronous save/copy.
  // Subscribe first, then catch up that new subtree once through the same scope.
  const catchUp = async (prefix: string) => {
    const dirs = [prefix];
    let units = 0;
    while (dirs.length && !stopped) {
      const dir = dirs.pop()!;
      let entries;
      try { entries = readdirSync(join(project, dir), { withFileTypes: true }); }
      catch (error) { failed(dir, error); continue; }
      for (const entry of entries) {
        if (++units % 128 === 0) await new Promise<void>(resolve => setTimeout(resolve, 0));
        if (stopped) return;
        const path = `${dir}/${entry.name}`;
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) { if (scope.classify(path, true).selected) dirs.push(path); }
        else if (entry.isFile() && scope.classify(path).selected) events.changed(path, 'change');
      }
    }
  };
  const refresh = (name: string, catchExisting: boolean) => {
    if (stopped || !name || name.includes('/') || name.includes('\\')) return;
    const previous = children.get(name);
    let stat;
    try {
      if (!scope.inspect(project, name, true).selected) {
        if (previous) { closeChild(name); events.removedDirectory(name); }
        return;
      }
      stat = lstatSync(join(project, name));
    } catch (error) {
      if (previous) { closeChild(name); events.removedDirectory(name); }
      if (!['ENOENT', 'ENOTDIR'].includes(String((error as NodeJS.ErrnoException).code))) failed(name, error);
      return;
    }
    if (previous?.dev === stat.dev && previous.ino === stat.ino) return;
    if (previous) { closeChild(name); events.removedDirectory(name); }
    try {
      const watcher = watch(join(project, name), { recursive: true }, (event, filename) => {
        if (!stopped && filename) events.changed(`${name}/${filename}`, event);
      });
      children.set(name, { watcher, dev: stat.dev, ino: stat.ino });
      watcher.on('error', error => {
        failed(name, error);
        if (children.get(name)?.watcher === watcher) {
          closeChild(name); events.removedDirectory(name);
          // Release item L (K-13): nothing re-arms this subtree until a root event for it or the next start.
          if (!stopped) events.lost?.('child_watch_error');
        }
      });
      if (catchExisting) void catchUp(name).catch(error => failed(name, error));
    } catch (error) { failed(name, error); if (!stopped) events.lost?.('child_watch_failed'); }
  };
  const scanTopLevel = (catchExisting: boolean) => {
    for (const entry of readdirSync(project, { withFileTypes: true })) {
      if (entry.isDirectory() && !entry.isSymbolicLink()) refresh(entry.name, catchExisting);
    }
  };
  const root = watch(project, { recursive: false }, (event, filename) => {
    if (stopped || !filename) return;
    const name = filename.replaceAll('\\', '/'), known = children.has(name);
    refresh(name, true);
    // Bun 1.3 Windows reports only the old name of a renamed directory. Discover
    // its destination from that disappearance, not from a periodic project scan.
    if (event === 'rename' && known && !children.has(name)) {
      try { scanTopLevel(true); } catch (error) { failed(project, error); }
    }
    events.changed(filename, event);
  });
  const closeRoot = root.close.bind(root);
  const close = () => {
    if (stopped) return;
    stopped = true;
    closeRoot();
    for (const name of [...children.keys()]) closeChild(name);
  };
  // Preserve the real root FSWatcher/EventEmitter used by the co-tenancy probe.
  root.close = close;
  // K-13: a root error closes every watch; coverage must not stay marked complete.
  root.on('error', error => { failed(project, error); if (!stopped) events.lost?.('root_watch_error'); close(); });
  try { scanTopLevel(false); } catch (error) { close(); throw error; }
  return root;
}
