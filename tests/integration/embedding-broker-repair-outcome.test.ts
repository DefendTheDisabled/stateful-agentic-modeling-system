/** CP-stm-093 A1: a completed tree repair is not necessarily an elected successor. */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ElectionOutcome } from '../../src/embedding/broker/election.js';
import {
  GENERATIONS_FILE, initialGenerations, writeEndpoint, writeGenerations, writeToken,
} from '../../src/embedding/broker/failure-record.js';
import {
  enteredRepair, monitor, repairSuccessorOutcome, type MonitorStep,
} from '../../src/embedding/broker/monitor.js';
import { refusingLiveness } from '../fixtures/broker-liveness-fixtures.js';

let root: string;
beforeAll(() => { root = mkdtempSync(join(tmpdir(), 'cp093-a1-')); });
afterAll(() => { rmSync(root, { recursive: true, force: true }); });

describe('CP-stm-093 A1 — elected-only repair result', () => {
  const defensive: Exclude<ElectionOutcome, { status: 'elected' }>[] = [
    { status: 'blocked', reason: 'cooldown_active' },
    { status: 'gpu_blocked' },
    { status: 'records_unusable', detail: 'fixture' },
    { status: 'spawn_failed', detail: 'fixture' },
    { status: 'liveness_unanswerable', detail: 'fixture' },
    { status: 'lost_race', reason: 'lock_unavailable' },
  ];
  for (const successor of defensive) {
    test(`${successor.status} is never repaired, but did enter repair`, () => {
      const result = repairSuccessorOutcome(true, successor);
      expect(result).toEqual({ status: 'successor_not_started', terminated: true, successor });
      expect(enteredRepair(result)).toBe(true);
    });
  }
  test('elected is the confusable positive; already-dead does not imply termination', () => {
    const successor: Extract<ElectionOutcome, { status: 'elected' }> = {
      status: 'elected', endpoint: 'fixture', generationsOpened: 1, priorClass: 'none',
    };
    expect(repairSuccessorOutcome(false, successor)).toEqual({ status: 'repaired', terminated: false, successor });
  });

  for (const arm of ['elected', 'blocked', 'records_unusable', 'spawn_failed'] as const) {
    test(`real monitor/elect ${arm}: tree operation, correct trace, one released lease`, async () => {
      const dir = join(root, arm);
      mkdirSync(dir, { mode: 0o700 });
      writeToken(dir, new Uint8Array(32).fill(10));
      writeEndpoint(dir, 'fixture-endpoint');
      let killed = 0;
      let released = 0;
      let spawned = 0;
      const steps: MonitorStep[] = [];
      const lock = { tryAcquire: async () => ({ release: async () => { released++; } }) };
      const outcome = await monitor({
        runtimeDirectory: dir,
        trigger: { status: 'unproven_peer', detail: 'fixture' },
        executionProvider: 'cpu', lockWaitMs: 1,
        triageContext: { drainingForMs: null, stuckDrainingAfterMs: 75_000 },
      }, {
        lock, probe: async () => ({ status: 'proof_failed', detail: 'fixture' }),
        sleep: async () => {}, note: step => { steps.push(step); },
        tree: {
          treeLiveness: async () => 'alive',
          terminateTree: async () => {
            killed++;
            // These failures occur after M-3, not as an early triage refusal.
            if (arm === 'records_unusable') writeFileSync(join(dir, GENERATIONS_FILE), 'malformed');
            if (arm === 'blocked') writeGenerations(dir, {
              ...initialGenerations(), failureCount: 5, failureWindowStartedAtMs: 1_000,
            });
            return { terminated: true, deathVerified: true };
          },
        },
        election: {
          lock, liveness: refusingLiveness(), nowMs: () => 1_000,
          failureBound: { threshold: 5, windowMs: 600_000, cooldownMs: 300_000 },
          spawn: async () => { spawned++; if (arm === 'spawn_failed') throw new Error('fixture'); },
        },
      });
      expect(killed).toBe(1);
      expect(released).toBe(1);
      expect(enteredRepair(outcome)).toBe(true);
      expect(outcome.status).toBe(arm === 'elected' ? 'repaired' : 'successor_not_started');
      if (outcome.status === 'repaired' || outcome.status === 'successor_not_started') {
        expect(outcome.successor.status).toBe(arm);
      }
      expect(steps).toContain('repair_tree_terminated');
      expect(steps).toContain(arm === 'elected' ? 'repair_successor_elected' : 'repair_successor_not_started');
      expect(steps).not.toContain(arm === 'elected' ? 'repair_successor_not_started' : 'repair_successor_elected');
      expect(spawned).toBe(arm === 'elected' || arm === 'spawn_failed' ? 1 : 0);
    });
  }
});
