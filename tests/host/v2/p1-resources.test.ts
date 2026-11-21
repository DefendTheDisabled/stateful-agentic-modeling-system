import { afterEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { Activation } from '../../../src/host/v2/activation.js';
import { capabilities } from '../../../src/host/v2/capabilities.js';
import { settlementRegistry } from '../../../src/host/v2/settlement.js';
import { backfillStateEntryEmbeddings } from '../../../src/lifecycle/state-entry-backfill.js';
import { launchBackupJob, defaultBackupWorkerFactory } from '../../../src/lifecycle/backup-launcher.js';
import { getDefaultBackupConfig, sourceLocation } from '../../../src/lifecycle/backup.js';
import { onSingleFlightRelease, singleFlightHolder } from '../../../src/core/single-flight-registry.js';
import { fixture, start, deferred, gatedProvider } from './p1-fixtures.js';

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

/** Pending host permission fixture, with a real admission/reply/cancellation state. */
function permissions() {
  const pending = new Map<string, (allow: boolean) => void>();
  return {
    pending,
    request(id: string, signal: AbortSignal): Promise<void> {
      return new Promise((resolve, reject) => {
        const abort = () => { pending.delete(id); reject(signal.reason); };
        pending.set(id, allow => {
          signal.removeEventListener('abort', abort); pending.delete(id);
          if (allow) resolve(); else reject(new Error('denied'));
        });
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) abort();
      });
    },
  };
}

test('P1-T4: physical tool/permission/event/backfill effects cancel before DB close [control: remove-cancellation]', async () => {
  const f = fixture('cp107-cooperative-effects');
  const events: Array<{ event: string; at: number; detail: Record<string, unknown> }> = [];
  const p = start(f, null, (event, detail) => events.push({ event, at: performance.now(), detail }), 80);
  cleanups.push(p.activation.cleanup);
  p.db.exec(`CREATE TABLE cp107_effects (kind TEXT);
    INSERT INTO state_entries(entry_id,type,title,content,actor_type,embedding_status)
    VALUES ('cp107-cooperative','observation','cooperative','content','agent','pending')`);
  const consent = permissions();
  const toolResponse = permissions();
  const settlements: Array<{ kind: string; at: number }> = [];
  const work: Promise<unknown>[] = [];
  const run = (kind: string, body: () => Promise<unknown>) => {
    const done = p.activation.run(kind, body).catch(() => {}).then(() => { settlements.push({ kind, at: performance.now() }); });
    work.push(done);
  };
  run('tool-across-await', async () => {
    await toolResponse.request('tool-response', p.activation.abort.signal);
    p.db.exec("INSERT INTO cp107_effects VALUES ('tool')");
  });
  run('maintenance-permission', async () => {
    await consent.request('maintenance', p.activation.abort.signal);
    p.db.exec("INSERT INTO cp107_effects VALUES ('permission')");
  });
  const handlerEntered = deferred();
  const eventReply = permissions();
  // An actual stream delivery, followed by an admitted asynchronous handler with a SQL effect.
  const stream = (async function* () { yield { type: 'state.changed', directory: f.directory }; })();
  run('event-handler', async () => {
    for await (const event of stream) {
      expect(event.directory).toBe(f.directory); handlerEntered.resolve();
      await eventReply.request('handler-io', p.activation.abort.signal);
      p.db.exec("INSERT INTO cp107_effects VALUES ('event')");
    }
  });
  const { provider, entered, gate } = gatedProvider(p.activation.abort.signal);
  cleanups.push(() => gate.resolve());
  run('backfill-await', () => backfillStateEntryEmbeddings(p.db, provider, 1, { signal: p.activation.abort.signal, claim: p.host.claim }));
  await Promise.all([entered.promise, handlerEntered.promise]);
  expect(consent.pending.size).toBe(1);
  let rowsBeforeClose = -1;
  p.activation.own('physical-close-witness', () => {
    rowsBeforeClose = (p.db.query('SELECT count(*) AS n FROM cp107_effects').get() as { n: number }).n;
    expect(settlements).toHaveLength(4);
  });
  const began = performance.now();
  await p.activation.cleanup();
  try {
    expect(consent.pending.size).toBe(0);
    expect(rowsBeforeClose).toBe(0);
    expect(settlements).toHaveLength(4);
    expect(Math.max(...settlements.map(s => s.at)) - began).toBeLessThan(p.activation.drainMs);
    expect(events.some(e => e.event === 'incomplete-drain')).toBe(false);
    expect([...settlementRegistry().residuals.values()].filter(r => r.owner === p.activation.owner)).toHaveLength(0);
    await expect(p.activation.run('late-tool', () => p.db.exec('SELECT 1'))).rejects.toThrow('closing');
    console.log('P1-T4 settlement-ms', JSON.stringify(settlements.map(s => ({ kind: s.kind, ms: s.at - began }))));
  } finally {
    // Also drains the deliberately broken cancellation control without leaving a fixture alive.
    if (!p.activation.abort.signal.aborted) p.activation.abort.abort(new Error('control fixture cleanup'));
    gate.resolve(); await Promise.allSettled(work);
  }
});

test('P1-T4b Worker: real backup result/Worker close precedes DB-path lease release [control: release-before-worker-close]', async () => {
  const f = fixture('cp107-real-backup-worker');
  const p = start(f, null, () => {}, 2000);
  cleanups.push(p.activation.cleanup);
  p.db.exec("UPDATE project_meta SET value='1' WHERE key='backup_change_counter'");
  let closed = false;
  let releasedBeforeClose: boolean | undefined;
  let resultSeen = false;
  const unsubscribe = onSingleFlightRelease('backup', p.state.dbPath, () => { releasedBeforeClose = !closed; });
  cleanups.push(unsubscribe);
  const launch = launchBackupJob({ db: p.db, owner: p.activation.owner, signal: p.activation.abort.signal,
    lifetime: capabilities(p.activation, () => {}).backupLifetime,
    config: getDefaultBackupConfig(), project: { dbPath: p.state.dbPath, projectRoot: f.directory, sessionIndex: 1, force: true, vecAvailable: p.state.vecAvailable,
      source: sourceLocation(p.state.dbPath) },
    workerFactory: () => {
      const worker = defaultBackupWorkerFactory();
      worker.addEventListener('message', event => { resultSeen = Boolean(event.data?.jobId); });
      worker.addEventListener('close', () => { closed = true; });
      return worker;
    },
  });
  expect(launch.status).toBe('started');
  expect(singleFlightHolder('backup', p.state.dbPath)).toBe(p.activation.owner);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([launch.done, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('real backup Worker did not close')), 4000);
    })]);
    expect(resultSeen).toBe(true);
    expect(result?.status).toBe('succeeded');
    expect(result?.result?.project?.status).toBe('created');
    expect(closed).toBe(true);
    expect(releasedBeforeClose).toBe(false);
    expect(singleFlightHolder('backup', p.state.dbPath)).toBeNull();
  } finally { clearTimeout(timer); await p.activation.cleanup(); }
}, 6000);
