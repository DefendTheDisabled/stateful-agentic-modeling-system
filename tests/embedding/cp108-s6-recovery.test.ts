/** CP-stm-108 S6 (a): the user's game scenario on the 8B realm, through the real elector and providerForSpace.
 * The 8B was idle-retired; a game holds GPU memory; each admitted search's attempt fails as CP-106's
 * out-of-memory incident (gpu_context_lost marker). No timer, no probe, no operator act: once CP-106's
 * deadline is due, the next search is admitted and starts the attempt — before AND after "needs attention".
 * When the game exits, the first search at or after the pending deadline recovers the realm.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { elect, type ElectionDependencies } from '../../src/embedding/broker/election.js';
import { initialGenerations, loadGpuRecoverySnapshot, machineBootEpochMs, readGpuRecovery, writeGenerations, writeSupervisorExit }
  from '../../src/embedding/broker/failure-record.js';
import { spaceRuntimeDirectory } from '../../src/embedding/broker/space-broker.js';
import { __resetEmbeddingBrokerSlotForTests } from '../../src/embedding/broker/realm-slot.js';
import { resetSpaceHealthForTests, spaceAvailabilityHooks, spaceHealth } from '../../src/embedding/space-health.js';
import { registerSpaceContext, spaceProviders } from '../../src/embedding/space-query.js';
import { QWEN3_8B_SPACE } from '../../src/embedding/vector-space.js';
import type { EmbeddingProvider } from '../../src/types.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';

afterEach(() => { resetSpaceHealthForTests(); __resetEmbeddingBrokerSlotForTests(); });

describe('CP108 S6 (a): OOM incidents on the 8B realm retry automatically, search-triggered', () => {
  test.skipIf(process.platform !== 'win32')('game holds memory through five attempts, then exits: recovery at the next search after the pending deadline', async () => {
    const R = join(createIsolatedTestDir('cp108-s6'), 'R'); mkdirSync(R, { recursive: true });
    const tool = { embeddingMode: 'gpu', modelId: 'n', dimensions: 768 } as unknown as EmbeddingProvider;
    registerSpaceContext([tool], { embeddingMode: 'gpu', runtimeRoot: R, realmShared: true });
    const dir = spaceRuntimeDirectory(R, QWEN3_8B_SPACE); mkdirSync(dir, { recursive: true });
    let now = Date.now();
    const boot = machineBootEpochMs(); // the machine's, fixed; simulated time moves only `now`
    const spawns: string[] = [];
    const deps: ElectionDependencies = { lock: { tryAcquire: async () => ({ release: async () => {} }) },
      liveness: { recordedSupervisor: async () => ({ liveness: 'dead', detail: 'synthetic dead tree' }) },
      spawn: async request => { spawns.push(request.executionProvider); },
      failureBound: { threshold: 5, windowMs: 600_000, cooldownMs: 300_000 }, nowMs: () => now, bootEpochMs: () => boot };
    const request = { runtimeDirectory: dir, executionProvider: 'llamacpp-cuda' as const, lockWaitMs: 1 };
    const hooks = spaceAvailabilityHooks(QWEN3_8B_SPACE.spaceId);
    const id = QWEN3_8B_SPACE.spaceId;
    /** One admitted search's attempt failing as an OOM incident: its supervisor exits gpu_context_lost. */
    const oom = (generation: number) => {
      writeGenerations(dir, { ...initialGenerations(), generationsOpened: generation, generationsClosed: generation - 1 });
      writeSupervisorExit(dir, 'gpu_context_lost');
      hooks.enterUnavailable('broker_unavailable', 1, 1);
    };

    // Cold after idle retirement: not an outage, the search is served without a recovery attempt.
    const cold = spaceProviders(tool, id, now);
    expect(cold.foreground).not.toBeNull(); expect('attempt' in cold).toBe(false);

    const trace: { k: number; delayMs: number; beforeDue: string; atDue: string }[] = [];
    for (let k = 1; k <= 5; k++) {
      oom(k);
      // The next admitted attempt's elector counts the failure and refuses until the deadline (CP-106, unchanged).
      expect((await elect(request, deps)).status).toBe('gpu_blocked');
      const read = readGpuRecovery(dir); if (read.status !== 'ok') throw new Error('schedule absent');
      expect(read.record.consecutiveFailures).toBe(k);
      const due = read.record.nextAttemptAtMs;
      const before = spaceProviders(tool, id, due - 1);
      const at = spaceProviders(tool, id, due);
      trace.push({ k, delayMs: due - now, beforeDue: 'reason' in before ? before.reason : 'admitted',
        atDue: 'attempt' in at && at.attempt ? at.attempt : 'not admitted' });
      // The search at the deadline is admitted; its election is a real GPU election (no CPU, no operator).
      now = due;
      expect((await elect(request, deps)).status).toBe('elected');
    }
    expect(trace).toEqual([
      { k: 1, delayMs: 30_000, beforeDue: 'gpu_recovering', atDue: 'recovery' },
      { k: 2, delayMs: 120_000, beforeDue: 'gpu_recovering', atDue: 'recovery' },
      { k: 3, delayMs: 600_000, beforeDue: 'gpu_recovering', atDue: 'recovery' },
      { k: 4, delayMs: 600_000, beforeDue: 'gpu_needs_attention', atDue: 'recovery' },
      { k: 5, delayMs: 600_000, beforeDue: 'gpu_needs_attention', atDue: 'recovery' },
    ]);
    expect(spawns).toEqual(['llamacpp-cuda', 'llamacpp-cuda', 'llamacpp-cuda', 'llamacpp-cuda', 'llamacpp-cuda']);

    // The game has exited; the fifth deadline's search was admitted and its attempt loads the 8B. Its first
    // real vector clears the realm through the mirror's keyed success: ordinary service, no attempt marker.
    expect(hooks.clearUnavailable(1, 1)).toBe(true);
    expect(spaceHealth(id).state).toBe('ready');
    const served = spaceProviders(tool, id, now + 1);
    expect(served.foreground).not.toBeNull(); expect('attempt' in served).toBe(false);
    // The recovered election closed the incident: no deadline remains for the next failure to inherit.
    expect(loadGpuRecoverySnapshot(dir, { nowMs: now + 1, bootEpochMs: boot }).state).toBe('not_started');
  });
});
