/** CP-stm-079 C-A1: actual global sharing, not module-cache sharing. No client connects. */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { EMBEDDING_MODEL_ID } from '../../src/constants.js';
import { composeProductionBroker } from '../../src/embedding/broker/production.js';
import { __resetEmbeddingBrokerSlotForTests } from '../../src/embedding/broker/realm-slot.js';
import { bindingForProvider, modelClosureFor } from '../../src/embedding/broker/execution-profile.js';
import { buildIsolatedProcessEnvironment, createIsolationLayout } from '../isolation/harness.js';

const SLOT = Symbol.for('dtd.sams.embedding-broker');
const realm = globalThis as unknown as Record<symbol, unknown>;
afterEach(() => { __resetEmbeddingBrokerSlotForTests(); });

function modelCache(): string {
  const root = mkdtempSync(join(tmpdir(), 'cp079-slot-model-'));
  const closure = new Set([
    ...modelClosureFor(bindingForProvider('cpu')!), ...modelClosureFor(bindingForProvider('webgpu')!),
    'tokenizer.json', 'tokenizer_config.json',
  ]);
  for (const relative of closure) {
    const absolute = join(root, ...EMBEDDING_MODEL_ID.split('/'), ...relative.split('/'));
    mkdirSync(dirname(absolute), { recursive: true }); writeFileSync(absolute, `fabricated ${relative}`);
  }
  return root;
}
const options = (modelsRoot: string, realmShared = true) => ({ executionProvider: 'cpu' as const, embeddingMode: 'cpu_only' as const, idleShutdownMs: 300_000, modelsRoot, realmShared });

describe('CP-stm-079 C-A1 — compatible realm slot and calibrated conflicts', () => {
  test('T-A1: independent module specifiers reuse the same entire composition and client', async () => {
    // Dynamic file-URL query suffixes alias under Bun 1.3.14, even in a fresh
    // process. Use two physical, byte-identical source trees in one child realm,
    // asserting both production AND slot modules are independently evaluated.
    const layout = createIsolationLayout(mkdtempSync(join(tmpdir(), 'cp079-module-copies-')));
    const child = Bun.spawn([process.execPath, '--no-env-file', join(import.meta.dir, '../fixtures/embedding-broker/cp079-realm-module-copies.ts')], {
      env: buildIsolatedProcessEnvironment(layout), stdout: 'pipe', stderr: 'pipe',
    });
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect({ code, stderr }).toEqual({ code: 0, stderr: '' });
    expect(JSON.parse(stdout)).toEqual({ independentlyLoaded: true, shared: true, bypassDistinct: true });
  });
  test('T-A1 bypass negative: false never reads or writes the slot and constructs two clients', () => {
    const cache = modelCache();
    realm[SLOT] = { foreign: true };
    const original = realm[SLOT];
    const first = composeProductionBroker(options(cache, false));
    const second = composeProductionBroker(options(cache, false));
    expect(first.ok).toBe(true); expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) throw new Error('bypass refused');
    expect(first.composition.client).not.toBe(second.composition.client);
    expect(realm[SLOT]).toBe(original);
  });
  test('tokenizer and execution-binding differences conflict, never cross-binding follow or overwrite', () => {
    const cache = modelCache();
    expect(composeProductionBroker(options(cache)).ok).toBe(true);
    const original = realm[SLOT];
    const providerConflict = composeProductionBroker({ ...options(cache), executionProvider: 'webgpu', embeddingMode: 'gpu' });
    expect(providerConflict).toMatchObject({ ok: false, conflict: 'realm_composition_conflict', diagnostic: 'expected_profile_mismatch' });
    const tokenizer = join(cache, ...EMBEDDING_MODEL_ID.split('/'), 'tokenizer.json');
    writeFileSync(tokenizer, 'different tokenizer bytes');
    expect(composeProductionBroker(options(cache))).toMatchObject({ ok: false, conflict: 'realm_composition_conflict', diagnostic: 'expected_profile_mismatch' });
    expect(realm[SLOT]).toBe(original);
  });
  test('malformed/foreign/accessor occupants fail closed without replacement or getter invocation', () => {
    const cache = modelCache();
    for (const value of [null, 1, {}, { schema: 2 }]) {
      realm[SLOT] = value;
      expect(composeProductionBroker(options(cache))).toMatchObject({ ok: false, conflict: 'realm_composition_conflict', diagnostic: 'invalid_slot' });
      expect(realm[SLOT]).toBe(value);
    }
    let reads = 0;
    Object.defineProperty(realm, SLOT, { configurable: true, get() { reads++; throw new Error('foreign getter'); } });
    expect(composeProductionBroker(options(cache))).toMatchObject({ ok: false, conflict: 'realm_composition_conflict', diagnostic: 'invalid_slot' });
    expect(reads).toBe(0);
  });
  test('protocol/runtime mismatches are conflicts; policy-only differences retain the first composition', () => {
    const cache = modelCache();
    const first = composeProductionBroker(options(cache));
    if (!first.ok) throw new Error('first composition refused');
    expect(composeProductionBroker({ ...options(cache), idleShutdownMs: 60_000, userAuthorizedGpu: true })).toEqual(first);
    const original = realm[SLOT] as Record<string, unknown>;
    realm[SLOT] = { ...original, protocolVersion: 'other' };
    expect(composeProductionBroker(options(cache))).toMatchObject({ diagnostic: 'protocol_mismatch' });
    realm[SLOT] = { ...original, runtimeDirectory: 'different', composition: { ...first.composition, runtimeDirectory: 'different' } };
    expect(composeProductionBroker(options(cache))).toMatchObject({ diagnostic: 'runtime_directory_mismatch' });
  });
  test('refusal installs no slot; default provider conflict is local and does not raise/clear realm health', async () => {
    const empty = mkdtempSync(join(tmpdir(), 'cp079-slot-empty-'));
    expect(composeProductionBroker(options(empty))).toMatchObject({ ok: false, reason: 'model_artifacts_absent' });
    expect(Object.getOwnPropertyDescriptor(realm, SLOT)).toBeUndefined();
    // A child owns a fresh default models root; it cannot overwrite real model bytes staged
    // by another full-suite test in the shared cache, and never attempts a broker request.
    const layout = createIsolationLayout(mkdtempSync(join(tmpdir(), 'cp079-default-provider-')));
    const child = Bun.spawn([process.execPath, '--no-env-file', join(import.meta.dir, '../fixtures/embedding-broker/cp079-realm-provider.ts')], {
      env: buildIsolatedProcessEnvironment(layout), stdout: 'pipe', stderr: 'pipe',
    });
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect({ code, stderr }).toEqual({ code: 0, stderr: '' });
    expect(JSON.parse(stdout)).toEqual({ reused: true, local: true, healthyUnchanged: true, unavailableUnchanged: true });
  });
});
