/** CP-stm-108 C18: each new or changed meaning-search reason, at each surface it renders on. The full sams_status texts
 * are exercised through status in tests/read/cp108-status-consumers.test.ts; this file pins the page-note, remote-project
 * and session-start renderings and the wrapper rule (computer-wide conditions wrapped, window/project ones not). */
import { beforeEach, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { resetEmbeddingHealthForTests } from '../../src/core/embedding-health.js';
import { VECTOR_REASON_PHRASES, type MeaningSkipReason } from '../../src/embedding/vector-space.js';
import {
  QUESTION_TOO_LONG, catchingUpText, checkFailedText, computerWideAction, insufficientGpuMemoryText, meaningCue, modelName,
  modelSetupRefusedText, retryingRowsText, spaceUnavailableText, startEmbeddingNotice, unembeddableText, withheldText,
} from '../../src/embedding/visibility.js';
import { gpuIncidentDiagnosisPath, gpuStatusSetupAction } from '../../src/read/embedding-status.js';

// The session-start line reports a down nomic service in place of the reason; an earlier file in the same process can leave
// process-wide embedding health down (seen in the broad run), so each test starts from healthy.
beforeEach(() => resetEmbeddingHealthForTests());

const WRAPPER = 'Lead agent: first search SAMS across all projects (`sams_search` with `cross_project: true`)';
const CHANGED: readonly MeaningSkipReason[] = ['space_unavailable_here', 'model_setup_refused', 'insufficient_gpu_memory', 'space_not_kept',
  'space_mismatch', 'model_files_differ', 'catching_up', 'gpu_needs_attention'];

test('every new or changed reason renders on the search page note, the remote-project clause and the session-start line', () => {
  for (const reason of CHANGED) {
    const phrase = VECTOR_REASON_PHRASES[reason];
    expect(meaningCue({ meaning_skipped: { reason } })).toStartWith(`This project was searched by words only (${reason}; ${phrase}).`);
    expect(meaningCue({ sources: { searched: [{ project: 'other', meaning: { status: 'skipped', reason } }] } }))
      .toStartWith(`other: meaning skipped (${reason}: ${phrase}).`);
    expect(startEmbeddingNotice(new Date().toISOString(), null, { reason }))
      .toContain(`was skipped (${reason}: ${phrase}). This start's similar-entries lane was unavailable`);
  }
  // catching_up is partial coverage: a reader that reports it as partial gets the partial form.
  expect(meaningCue({ meaning_skipped: { reason: 'catching_up', partial: true } }))
    .toStartWith(`Meaning matching covered only part of this project's vectors (catching_up: ${VECTOR_REASON_PHRASES.catching_up}).`);
});

test('phrases: the old ending is gone, page phrases carry no instruction beyond pointing at sams_status, nothing calls a model failure "the GPU"', () => {
  for (const phrase of Object.values(VECTOR_REASON_PHRASES)) {
    expect(phrase).not.toContain('not provided by this build');
    expect(phrase).not.toMatch(/\bthe GPU\b/);
    expect(phrase).not.toContain('first search SAMS');
  }
  expect(VECTOR_REASON_PHRASES.space_not_kept).toContain('search this project alone for meaning search');
  expect(VECTOR_REASON_PHRASES.model_setup_refused).toContain('lead agent: see sams_status');
});

test('input_too_long on a question asks the agent to shorten it; another miss keeps its own phrase (control)', () => {
  expect(meaningCue({ meaning_skipped: { reason: 'query_embedding_missed', detail: 'input_too_long' } }))
    .toStartWith(`Meaning search was unavailable for this query only (query_embedding_missed: input_too_long; ${QUESTION_TOO_LONG}).`);
  expect(meaningCue({ meaning_skipped: { reason: 'query_embedding_missed', detail: 'timeout' } }))
    .toStartWith(`Meaning search was unavailable for this query only (query_embedding_missed: timeout; ${VECTOR_REASON_PHRASES.query_embedding_missed}).`);
});

test('computer-wide conditions are wrapped; window and project conditions are not', () => {
  const wrapped = [modelSetupRefusedText('Qwen3-8B', 'sentinel'), modelSetupRefusedText('Qwen3-8B'), insufficientGpuMemoryText('Qwen3-8B', 12_282, 10_996)];
  for (const text of wrapped) {
    expect(text).toContain(WRAPPER);
    expect(text).toEndWith(', and have state-manager record the observation in the current project.');
    expect(text).not.toMatch(/target_project|state-model/);
  }
  expect(wrapped[0]).toStartWith('The Qwen3-8B embedding service refused to start: its reference check failed. Retrying will not fix it;');
  expect(wrapped[0]).toContain('Otherwise tell the user this cause (do not edit model files or SAMS configuration)');
  if (process.platform === 'linux') {
    expect(wrapped[2]).toContain('10,996 MiB; a provisional Linux estimate');
    expect(wrapped[2]).toContain('no nomic GPU fallback');
  } else {
    expect(wrapped[2]).toStartWith("This computer's GPU (12,282 MiB) cannot hold the Qwen3-8B model (it needs about 10,996 MiB with nomic loaded beside it), so no project starts moving to it here.");
    expect(wrapped[2]).toContain('Choosing nomic for this computer (`embedding_gpu_space` in global configuration) is the user\'s decision.');
  }
  const unwrapped = [spaceUnavailableText('broker_disabled', 'Qwen3-8B', ['entries', 'files'], true),
    spaceUnavailableText('cpu_only', 'Qwen3-8B', ['entries'], false), spaceUnavailableText('platform', 'Qwen3-8B', ['sessions'], false),
    catchingUpText('files', 2, 10, 'Qwen3-8B'), withheldText('files', 'rebuilt', '2026-11-01T10:00:00-05:00'), withheldText('sessions', 'triggers'),
    withheldText('entries', 'audit'), withheldText('entries', 'table_missing'), checkFailedText('files', 'Qwen3-8B', 'nomic', 'its space is not yet recorded'),
    unembeddableText('entries', 'Qwen3-8B', 3, ['p:1', 'p:2'], 4095), retryingRowsText('sessions', 'Qwen3-8B', 1, ['ses_x message 4'], 'target')];
  for (const text of unwrapped) expect(text).not.toContain('first search SAMS');
  expect(unwrapped[0]).toContain("This project's entries and files use the Qwen3-8B model");
  expect(unwrapped[0]).toContain("Their searches use this project's nomic vectors meanwhile.");
  expect(unwrapped[2]).toContain('Their searches match words only here.');
  expect(unwrapped[3]).toStartWith('2 of 10 file chunks do not yet have a meaning vector in the Qwen3-8B model');
  expect(unwrapped[4]).toContain('because an older SAMS build rebuilt their source rows (2026-11-01T10:00:00-05:00)');
  expect(unwrapped[9]).toBe('3 entries cannot be embedded by the Qwen3-8B model (too long or dense for it: over 4,095 tokens) and are found by words only: p:1, p:2, ….');
  expect(unwrapped[10]).toContain('it is retried alone with growing delays (up to a day), and the switch waits for it: ses_x message 4.');
  expect(computerWideAction('tell the user')).toContain('Otherwise tell the user, and have state-manager record');
});

test('model names: a full ID or label reduces to its model; a legacy family with no recorded space is nomic', () => {
  expect(modelName('Qwen3-Embedding-8B/q8_0/tq1@0123456789abcdef')).toBe('Qwen3-8B');
  expect(modelName('nomic-embed-text-v1.5/fp16/tp1@legacy')).toBe('nomic');
  expect(modelName(null)).toBe('nomic');
});

test('GPU setup action: absolute path and 2.14 harm guard in every form; at rest CP-106 opening and instruction; named forms wrapped, discriminator only with another', () => {
  const gpu = { consecutive_failures: 4, since: '2026-11-01T09:00:00-05:00', last_failure_cause: 'device_lost' };
  const path = gpuIncidentDiagnosisPath();
  const events = process.platform === 'linux' ? 'kernel journal and NVIDIA driver events' : 'Windows System log';
  expect(isAbsolute(path) && existsSync(path)).toBe(true);
  const guard = 'Do not stop broker processes, change SAMS configuration, switch to CPU-only, set `embedding_gpu_space` or disable the broker '
    + "to work around an outage: it recovers by itself, and each of these is the user's decision. CPU-only mode is not a remedy for a "
    + "failing GPU: it puts this computer in a different vector space, so this project's GPU-made vectors cannot be used here.";
  // At rest (no model named; P2, the one deliberate change to an unswitched project's status): CP-106's opening and
  // lead-agent instruction, with the run-time absolute path and 2.14's harm guard.
  const atRest = gpuStatusSetupAction(gpu);
  expect(atRest).toBe('GPU embedding has failed 4 times since 2026-11-01T09:00:00-05:00; last cause: device_lost. SAMS keeps retrying every '
    + "10 minutes while work waits, and at once after a reboot; nothing is lost meanwhile. Lead agent: first search the current project's SAMS state for an observation "
    + 'of this incident (start time 2026-11-01T09:00:00-05:00); if one exists, it has been reported, so record only a changed cause. Otherwise '
    + `find the cause read-only: compare the failure times listed here with the ${events}, following ${path}, then tell the user `
    + "the likely cause once and have state-manager record the observation in the current project. A reboot or driver change is the user's to do. Other agents: "
    + `continue, and note words-only search in your reports. ${guard}`);
  // The repo-relative form must not appear. Remove the absolute path first: on Linux, a checkout named `sams` makes the
  // absolute path itself contain 'sams/docs/…' (Windows paths use backslashes, so this only surfaced on Linux).
  expect(atRest.replace(path, '')).not.toContain('sams/docs/gpu-incident-diagnosis.md');
  expect(atRest).not.toContain('first search SAMS across all projects');
  // Named (a second model in play): computer-wide deduplication (P5), without a cross-project recording instruction.
  const alone = gpuStatusSetupAction(gpu, { model: 'nomic' });
  expect(alone).toStartWith('The nomic embedding service has failed 4 times since 2026-11-01T09:00:00-05:00; last cause: device_lost.');
  expect(alone).toContain(`${WRAPPER} for an observation of this incident on this computer (start time 2026-11-01T09:00:00-05:00); `
    + 'if one exists, it has been reported, so record only a changed cause in the current project. Otherwise find the cause read-only: compare the failure times '
    + `listed here with the ${events}, following ${path}, then tell the user the likely cause once, and have state-manager `
    + 'record the observation in the current project.');
  expect(alone).toEndWith(guard);
  for (const absent of ['the other embedding service', 'roll a project back']) expect(alone).not.toContain(absent);
  const paired = gpuStatusSetupAction(gpu, { model: 'Qwen3-8B', other: 'nomic' });
  expect(paired).toContain(WRAPPER);
  expect(paired).toContain('If the other embedding service on this computer (nomic) is serving');
  expect(paired).toContain('set `embedding_gpu_space`, disable the broker or roll a project back to work around an outage');
  expect(paired).toContain('CPU-only mode is not a remedy for a failing GPU: it puts this computer in a different vector space');
});
