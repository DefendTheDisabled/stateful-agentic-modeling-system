// Author: Partner-GPT 2026-10-25T03:02-05:00 — bounded module/realm observation only.
// Template: materialized beneath packet/src without changing baseline SAMS source.
import { appendFileSync } from 'node:fs';

type Realm = {
  id: string;
  sequence: number;
  evaluations: number;
  active: Map<string, string>;
};
const key = Symbol.for('dtd.sams.cp107.p0.spike.v1');
const globals = globalThis as unknown as Record<symbol, Realm>;
export const realm = globals[key] ??= {
  id: crypto.randomUUID(), sequence: 0, evaluations: 0, active: new Map(),
};
export function record(type: string, fields: Record<string, unknown> = {}) {
  const event = {
    type, seq: ++realm.sequence, at: new Date().toISOString(), pid: process.pid,
    realm: realm.id, ...fields,
  };
  const sink = process.env.SAMS_SPIKE_EVENTS;
  if (!sink) throw new Error('SAMS_SPIKE_EVENTS must be an owned scratch file');
  appendFileSync(sink, JSON.stringify(event) + '\n');
  return event;
}
export const moduleEvaluation = ++realm.evaluations;
record('module-evaluation', { file: import.meta.url, evaluation: moduleEvaluation });
