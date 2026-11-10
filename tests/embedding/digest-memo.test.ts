/** Author: Partner-GPT 2026-11-10T10:55-06:00 — CP-stm-107 e; no client connects or child/model starts. */
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { EMBEDDING_MODEL_ID } from '../../src/constants.js';
import { composeProductionBroker } from '../../src/embedding/broker/production.js';
import { __resetEmbeddingBrokerSlotForTests } from '../../src/embedding/broker/realm-slot.js';
import * as profile from '../../src/embedding/broker/execution-profile.js';

const realm = globalThis as unknown as Record<symbol, any>, SLOT = Symbol.for('dtd.sams.embedding-broker');
const roots: string[] = [], restores: Array<() => void> = [];
afterEach(() => { for (const restore of restores.splice(0).reverse()) restore(); __resetEmbeddingBrokerSlotForTests(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function cache() {
  const root = mkdtempSync(join(tmpdir(), 'cp107-digest-memo-')); roots.push(root);
  writeFileSync(join(root, 'OWNER.json'), JSON.stringify({ pid: process.pid, purpose: 'fabricated hash-only models, no embedding' }));
  const base = join(root, ...EMBEDDING_MODEL_ID.split('/'));
  for (const file of new Set([...profile.modelClosureFor(profile.bindingForProvider('cpu')!), ...profile.modelClosureFor(profile.bindingForProvider('webgpu')!), 'tokenizer.json', 'tokenizer_config.json'])) {
    const path = join(base, file); mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, `fabricated ${file}`);
  }
  return { root, base, model: join(base, profile.modelClosureFor(profile.bindingForProvider('cpu')!)[1]!) };
}
const options = (modelsRoot: string, realmShared = true) => ({ modelsRoot, realmShared, embeddingMode: 'cpu_only' as const, executionProvider: 'cpu' as const, idleShutdownMs: 300_000 });
function counted() {
  const original = profile.closureDigest, spy = spyOn(profile, 'closureDigest').mockImplementation(original);
  restores.push(() => spy.mockRestore()); return spy;
}
const compose = (root: string) => { const result = composeProductionBroker(options(root)); if (!result.ok) throw Error(JSON.stringify(result)); return result.composition; };

describe('CP-stm-107 e — unchanged closures hash once in the existing service slot', () => {
  test('sixteen compositions hash exactly twice total and preserve slot, clients and providers', () => {
    const c = cache(), hashes = counted(), first = compose(c.root), slot = realm[SLOT];
    expect(hashes).toHaveBeenCalledTimes(2); // Calibrates the actual imported digest call path.
    for (let i = 0; i < 15; i++) { const next = compose(c.root); expect(next).toBe(first); expect(next.client).toBe(first.client); expect(realm[SLOT]).toBe(slot); }
    expect(hashes).toHaveBeenCalledTimes(2);
    const key = JSON.parse(slot.closureKey);
    expect(key).toHaveLength(4); expect(key.every((row: string[]) => row.length === 6 && row.every(value => typeof value === 'string'))).toBe(true);
  });
  test('mtime-only change rehashes, then refreshes the memo without replacing a compatible slot', () => {
    const c = cache(), hashes = counted(), first = compose(c.root), slot = realm[SLOT], before = slot.closureKey;
    const stat = statSync(c.model); utimesSync(c.model, stat.atime, (stat.mtimeMs + 2000) / 1000);
    expect(compose(c.root)).toBe(first); expect(hashes).toHaveBeenCalledTimes(4); expect(slot.closureKey).not.toBe(before);
    expect(compose(c.root)).toBe(first); expect(hashes).toHaveBeenCalledTimes(4); expect(realm[SLOT]).toBe(slot);
  });
  test('changed same-size bytes are never borrowed through the memo; the incumbent stays untouched', () => {
    const c = cache(), hashes = counted(), first = compose(c.root), slot = realm[SLOT], stat = statSync(c.model);
    const bytes = readFileSync(c.model); bytes[0] = bytes[0]! ^ 1; writeFileSync(c.model, bytes); utimesSync(c.model, stat.atime, (stat.mtimeMs + 2000) / 1000);
    expect(composeProductionBroker(options(c.root))).toMatchObject({ ok: false, conflict: 'realm_composition_conflict', diagnostic: 'expected_profile_mismatch' });
    expect(hashes).toHaveBeenCalledTimes(4); expect(realm[SLOT]).toBe(slot); expect(slot.composition.client).toBe(first.client);
  });
  test('replacement with size and mtime preserved still rehashes; inode is read without number truncation', () => {
    const c = cache(), hashes = counted(); compose(c.root); const before = statSync(c.model, { bigint: true }), bytes = readFileSync(c.model);
    renameSync(c.model, `${c.model}.old`); bytes[0] = bytes[0]! ^ 1; writeFileSync(c.model, bytes);
    utimesSync(c.model, Number(before.atimeMs) / 1000, Number(before.mtimeMs) / 1000);
    expect(statSync(c.model, { bigint: true }).ino).not.toBe(before.ino);
    expect(composeProductionBroker(options(c.root))).toMatchObject({ diagnostic: 'expected_profile_mismatch' }); expect(hashes).toHaveBeenCalledTimes(4);
  });
  test('same-file content changes with restored mtime still change the ctime fingerprint', () => {
    const c = cache(), hashes = counted(); compose(c.root); const before = statSync(c.model, { bigint: true }), bytes = readFileSync(c.model);
    bytes[0] = bytes[0]! ^ 1; writeFileSync(c.model, bytes); utimesSync(c.model, Number(before.atimeMs) / 1000, Number(before.mtimeMs) / 1000);
    expect(statSync(c.model, { bigint: true }).ctimeNs).not.toBe(before.ctimeNs);
    expect(composeProductionBroker(options(c.root))).toMatchObject({ diagnostic: 'expected_profile_mismatch' }); expect(hashes).toHaveBeenCalledTimes(4);
  });
  test('different real paths with identical bytes rehash, then memoize the compatible result', () => {
    const a = cache(), b = cache(), hashes = counted(), first = compose(a.root);
    expect(compose(b.root)).toBe(first); expect(hashes).toHaveBeenCalledTimes(4);
    expect(compose(b.root)).toBe(first); expect(hashes).toHaveBeenCalledTimes(4);
  });
  test('a memo hit does not bypass dependency-version or binding equality', () => {
    const c = cache(), hashes = counted(); compose(c.root);
    const original = profile.readDependencyVersion, versions = spyOn(profile, 'readDependencyVersion').mockImplementation((...args) => { const value = original(...args); return value === null ? null : `${value}-changed`; });
    restores.push(() => versions.mockRestore());
    expect(composeProductionBroker(options(c.root))).toMatchObject({ diagnostic: 'expected_profile_mismatch' }); expect(versions).toHaveBeenCalledTimes(2); expect(hashes).toHaveBeenCalledTimes(2);
    versions.mockRestore();
    expect(composeProductionBroker({ ...options(c.root), executionProvider: 'webgpu', embeddingMode: 'gpu' })).toMatchObject({ diagnostic: 'expected_profile_mismatch' }); expect(hashes).toHaveBeenCalledTimes(4);
  });
  test('missing files refuse before a memo can be borrowed; bypass remains unshared', () => {
    const c = cache(), hashes = counted(); compose(c.root); const slot = realm[SLOT]; rmSync(c.model);
    expect(composeProductionBroker(options(c.root))).toMatchObject({ ok: false, reason: 'model_artifacts_absent' }); expect(hashes).toHaveBeenCalledTimes(2); expect(realm[SLOT]).toBe(slot);
    const other = cache(), a = composeProductionBroker(options(other.root, false)), b = composeProductionBroker(options(other.root, false));
    expect(a.ok && b.ok && a.composition.client !== b.composition.client).toBe(true); expect(realm[SLOT]).toBe(slot); expect(hashes).toHaveBeenCalledTimes(6);
  });
  test('dependency refusal still precedes a simultaneously missing model, before hash or memo I/O', () => {
    const c = cache(), hashes = counted(); rmSync(c.model);
    const versions = spyOn(profile, 'readDependencyVersion').mockReturnValue(null); restores.push(() => versions.mockRestore());
    expect(composeProductionBroker(options(c.root))).toMatchObject({ ok: false, reason: 'dependency_manifest_unreadable' }); expect(hashes).toHaveBeenCalledTimes(0);
    expect(realm[SLOT]).toBeUndefined();
  });
  test('accessor memo keys are not invoked and frozen older slots remain correct without a refresh', () => {
    const c = cache(), hashes = counted(), first = compose(c.root), slot = realm[SLOT]; let reads = 0;
    Object.defineProperty(slot, 'closureKey', { configurable: true, get() { reads++; throw Error('foreign memo getter'); } });
    expect(compose(c.root)).toBe(first); expect(reads).toBe(0); expect(hashes).toHaveBeenCalledTimes(4);
    Object.freeze(slot); const stat = statSync(c.model); utimesSync(c.model, stat.atime, (stat.mtimeMs + 2000) / 1000);
    expect(compose(c.root)).toBe(first); expect(compose(c.root)).toBe(first); expect(hashes).toHaveBeenCalledTimes(8); expect(realm[SLOT]).toBe(slot);
  });
});
