import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { Activation } from '../../../src/host/v2/activation.js';
import { settlementRegistry } from '../../../src/host/v2/settlement.js';
import { tryAcquireSingleFlight } from '../../../src/core/single-flight-registry.js';

describe('CP107 P1 lifecycle', () => {
  test('P1-T1: synchronous Cleanup, idempotent Promise, drain before closes; eviction uses the same disposer', async () => {
    const activation = new Activation('one');
    let settle!: () => void;
    let closed = false;
    activation.own('handle', () => { closed = true; });
    const running = activation.run('tool', () => new Promise<void>(resolve => { settle = resolve; }));
    await Promise.resolve();
    const cleanup = activation.cleanup;
    expect(typeof cleanup).toBe('function');
    const first = cleanup();
    expect(first).toBeInstanceOf(Promise);
    expect(cleanup()).toBe(first);
    expect(closed).toBe(false);
    settle();
    await running;
    await first;
    expect(closed).toBe(true);
    await expect(activation.run('new-tool', () => {})).rejects.toThrow('closing');
  });

  test('P1-T4: cancellation precedes a cooperative tool/permission/event/backfill join', async () => {
    const activation = new Activation('cooperative', () => {}, 100);
    const order: string[] = [];
    activation.own('db', () => { order.push('close'); });
    for (const kind of ['tool', 'permission', 'event', 'backfill']) {
      void activation.run(kind, () => new Promise<void>(resolve => {
        activation.abort.signal.addEventListener('abort', () => { order.push(kind); resolve(); }, { once: true });
      }));
    }
    await Promise.resolve();
    await activation.cleanup();
    expect(order).toEqual(['tool', 'permission', 'event', 'backfill', 'close']);
    expect([...settlementRegistry().residuals.values()].filter(item => item.owner === activation.owner)).toHaveLength(0);
  });

  test('P1-T4b: past-bound operation retains usable DB and both exclusivity leases until actual settlement', async () => {
    const events: string[] = [];
    const activation = new Activation('residual', event => events.push(event), 5);
    const db = new Database(':memory:');
    const path = `test-${activation.owner}`;
    const single = tryAcquireSingleFlight('session-index-run', path, activation.owner)!;
    const backup = tryAcquireSingleFlight('backup', path, activation.owner)!;
    activation.own('db', () => { db.close(); });
    activation.own(single.key, () => { single.release(); });
    activation.own(backup.key, () => { backup.release(); });
    let settle!: () => void;
    const running = activation.run('uncooperative', () => new Promise<void>(resolve => { settle = resolve; }), ['claim:1']);
    await Promise.resolve();
    await activation.cleanup();
    expect(events).toContain('incomplete-drain');
    expect(db.query('SELECT 1 AS n').get()).toEqual({ n: 1 });
    expect(single.held).toBe(true);
    expect(backup.held).toBe(true);
    expect(tryAcquireSingleFlight('session-index-run', path, 'successor')).toBeNull();
    expect(tryAcquireSingleFlight('backup', path, 'successor')).toBeNull();
    expect(settlementRegistry().held('claim:1')).toBe(true);
    settle();
    await running;
    await Bun.sleep(5);
    expect(() => db.query('SELECT 1').get()).toThrow();
    expect(single.held).toBe(false);
    expect(backup.held).toBe(false);
    expect(events).toContain('residual-complete');
    tryAcquireSingleFlight('session-index-run', path, 'successor')!.release();
    tryAcquireSingleFlight('backup', path, 'successor')!.release();
  });
});
