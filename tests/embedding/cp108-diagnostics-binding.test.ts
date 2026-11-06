/**
 * CP-stm-108 field fix (ISC 16072): the diagnostics record admits the llama bindings, so the 8B realm's supervisor can
 * persist its own idle retirement and the next elector stops recording that generation's end as `unknown`.
 */
import { expect, test } from 'bun:test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { appendTransition, initialDiagnostics, readDiagnostics, writeDiagnostics, type DiagnosticsRecord }
  from '../../src/embedding/broker/diagnostics.js';
import { createIsolatedTestDir } from '../fixtures/isolation-paths.js';

const root = createIsolatedTestDir('cp108-diagnostics-binding');
let ordinal = 0;
const issued = (generation: number, prior?: DiagnosticsRecord): DiagnosticsRecord => initialDiagnostics({
  runtimeDirectory: 'R', runtimeDirectoryBranch: 'supplied', endpoint: '\\\\.\\pipe\\p', supervisorGeneration: generation,
  singletonScope: 'global', nowMs: 1_000 * generation,
  ...(prior ? { priorTransitions: prior.generationTransitions, priorGeneration: prior.supervisorGeneration,
    priorWorkerExitClass: prior.lastWorkerExitClass } : {}) });
/** What a supervisor's record looks like after READY: counters filled, its worker's binding recorded. */
const served = (record: DiagnosticsRecord, workerBinding: string | null): DiagnosticsRecord => ({ ...record, writer: 'supervisor',
  workerBinding, hostLogicalProcessors: 24, stderrBytes: 0, stderrOverflow: false, lastWorkerExitClass: 'unknown',
  lastAvailabilityReason: null, connectionsAdmitted: 3, connectionsLive: 1, preHandshakeLive: 0, peakLive: 2, capRefusals: 0,
  busyFramesDelivered: 0, handshakeTimeouts: 0, framesObserved: 6 });

test('llama bindings are written and read back; malformed bindings still fail closed', () => {
  for (const binding of ['webgpu/fp16', 'cpu/q8', 'llamacpp-cuda/q8_0', 'llamacpp-cuda-linux/q8_0', 'llamacpp-vulkan/q8_0']) {
    const dir = join(root, `${++ordinal}`); mkdirSync(dir, { recursive: true });
    expect(writeDiagnostics(dir, served(issued(6), binding)).status).toBe('written');
    const read = readDiagnostics(dir);
    expect(read.status).toBe('ok');
    if (read.status === 'ok') expect(read.record.workerBinding).toBe(binding);
  }
  for (const binding of ['llamacpp cuda/q8_0', 'C:\\models/q8_0', 'a/b/c', '/q8_0', 'llamacpp-cuda/q8-0', 'LLAMACPP/q8_0', 'x/']) {
    const dir = join(root, `${++ordinal}`); mkdirSync(dir, { recursive: true });
    expect(writeDiagnostics(dir, served(issued(6), binding))).toEqual({ status: 'refused', reason: 'invalid_record', detail: 'workerBinding' });
  }
});

test('an 8B supervisor\'s idle retirement reaches the file, so the next election records it rather than unknown', () => {
  const dir = join(root, `${++ordinal}`); mkdirSync(dir, { recursive: true });
  expect(writeDiagnostics(dir, issued(6)).status).toBe('written'); // the elector's issuance, before READY
  const retiring = served(issued(6), 'llamacpp-cuda/q8_0');
  const ended = { ...retiring, generationTransitions: appendTransition(retiring.generationTransitions,
    { generation: 6, atMs: 7_000, reason: 'idle_retirement', byPid: 4242 }) };
  expect(writeDiagnostics(dir, ended).status).toBe('written'); // the teardown flush
  const prior = readDiagnostics(dir);
  expect(prior.status).toBe('ok');
  const next = issued(7, prior.status === 'ok' ? prior.record : undefined);
  const forSix = next.generationTransitions.filter(entry => entry.generation === 6).map(entry => entry.reason);
  expect(forSix).toEqual(['elected', 'idle_retirement']);
  expect(next.generationTransitions.some(entry => entry.reason === 'unknown')).toBe(false);
});
