/**
 * Child process for tests/plugin/signal-handling.test.ts (CP-stm-092 P4).
 *
 * Loads two physically separate copies of src/plugin/signal-registry.ts (byte copies of src/ under
 * the supervisor's isolation root, as cp079-realm-module-copies does: query-busting does not give
 * independent modules under Bun 1.3.14), registers one cleanup per copy, then delivers a signal.
 * The parent reads the printed lines and this process's exit status.
 *
 * Usage: bun signal-child.ts <SIGINT|SIGTERM> [--throw-first] [--other-listener] [--emit] [--churn]
 *                            [--foreign=<on|once|self|prepend-once>-<before|after>]
 *   --throw-first     the first cleanup throws after printing
 *   --other-listener  another listener (standing for the host) is added before the signal
 *   --emit            deliver by process.emit (the Windows entry) instead of process.kill
 *   --churn           register and deregister 50 extra entries first (instance reloads)
 *   --foreign=K-O     a foreign listener that prints 'foreign' and lets the process continue,
 *                     registered before SAMS installs its handlers (O=before) or after (O=after):
 *                     K=on persistent, once `process.once`, self removes itself when called,
 *                     prepend-once `process.prependOnceListener` (audit M1 matrix; CP-stm-092 P4)
 */

import { cpSync, existsSync, mkdtempSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const out = (line: string) => process.stdout.write(line + '\n');
const [signal, ...flags] = process.argv.slice(2) as ['SIGINT' | 'SIGTERM', ...string[]];
const has = (flag: string) => flags.includes(flag);

const isolationRoot = process.env.SAMS_TEST_ISOLATION_ROOT;
if (process.env.SAMS_TEST_PROCESS !== '1' || !isolationRoot) throw new Error('isolated fixture only');
const original = resolve(import.meta.dir, '../..');
const base = mkdtempSync(join(isolationRoot, 'signal-copies-'));
const roots = ['copy-a', 'copy-b'].map(name => join(base, name));
for (const root of roots) {
  cpSync(join(original, 'src'), join(root, 'src'), { recursive: true, filter: source => !basename(source).startsWith('.env') });
  if (!existsSync(join(root, 'src', 'plugin', 'signal-registry.ts'))) throw new Error('copy failed');
}
type Registry = typeof import('../../src/plugin/signal-registry.js');
const [a, b] = await Promise.all(roots.map(root =>
  import(pathToFileURL(join(root, 'src', 'plugin', 'signal-registry.ts')).href))) as [Registry, Registry];
out(`independent:${a.registerSignalCleanup !== b.registerSignalCleanup}`);

const foreign = flags.find(flag => flag.startsWith('--foreign='))?.slice('--foreign='.length);
const addForeign = (kind: string): void => {
  const host = () => out('foreign');
  if (kind === 'on') process.on(signal, host);
  else if (kind === 'once') process.once(signal, host);
  else if (kind === 'self') process.on(signal, function listener() { process.off(signal, listener); host(); });
  else if (kind === 'prepend-once') process.prependOnceListener(signal, host);
  else throw new Error(`unknown foreign listener kind ${kind}`);
};
const [foreignKind, foreignOrder] = foreign ? [foreign.slice(0, foreign.lastIndexOf('-')), foreign.slice(foreign.lastIndexOf('-') + 1)] : [];
if (foreignKind && foreignOrder === 'before') addForeign(foreignKind);

if (has('--churn')) {
  for (let i = 0; i < 50; i++) (i % 2 === 0 ? a : b).registerSignalCleanup(() => out('stale-cleanup'))();
}
a.registerSignalCleanup(() => {
  out('cleanup:A');
  if (has('--throw-first')) throw new Error('first cleanup fails');
});
b.registerSignalCleanup(() => out('cleanup:B'));

const record = (globalThis as unknown as Record<symbol, { entries: Set<unknown>; installed: boolean }>)[Symbol.for('dtd.sams.signal-registry.v1')]!;
out(`entries:${record.entries.size}`);
out(`listeners:${process.listenerCount(signal)}`);
if (has('--other-listener')) process.on(signal, () => out('other-listener'));
if (foreignKind && foreignOrder === 'after') addForeign(foreignKind);

setTimeout(() => { out('still-running'); process.exit(7); }, 700);
if (has('--emit')) process.emit(signal as never);
else process.kill(process.pid, signal);
