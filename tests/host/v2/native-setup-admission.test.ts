/**
 * Release E1-C test isolation: the fixture that brackets the actual v2 `setup` (tests/fixtures/native-setup.ts), and
 * the order it exists for. Real v2 setup, then its cleanup, then a legacy open of another project's database, on a
 * synthetic world and against the real admission predicate (nothing below stands in for it).
 *
 * Author: Assistant-Sonnet 2026-11-22T01:37-06:00 (ses_dfde35c9bffeg48Hit2qu0H5oq), for Partner-GPT's E1-C lane.
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { openTargetDb } from '../../../src/core/federation.js';
import { setRemoteDatabaseAdmission, type RemoteDatabaseAdmission } from '../../../src/core/remote-admission.js';
import type { Cleanup } from '../../../src/host/v2/activation.js';
import { admitDatabase } from '../../../src/host/v2/admission.js';
import { setup as nativeSetup, type SetupOptions } from '../../../src/host/v2/server.js';
import { createAdmissionScope, guardSetup, installedRemoteAdmission, nativeSetupScope, setup,
  type NativeSetup } from '../../fixtures/native-setup.js';
import { fakeHost } from './fake-host.js';
import { fixture } from './p1-fixtures.js';

// Compile time, checked by `tsc`: the fixture's setup is the native setup's own type, parameters and cleanup result included.
type Same<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
const typedSurface: [Same<typeof setup, typeof nativeSetup>, Same<Awaited<ReturnType<typeof setup>>, Cleanup>] = [true, true];
void typedSurface;

let saved: RemoteDatabaseAdmission | undefined;
// Every case starts from an empty process-wide policy, whatever earlier files left, and leaves it as it found it.
beforeEach(() => { saved = setRemoteDatabaseAdmission(); });
afterEach(() => { setRemoteDatabaseAdmission(saved); });

const host = fakeHost('/e1c-native-setup');
/** Stands for the policy a real setup installs. A distinct function, so identity says which policy is in force. */
const POLICY: RemoteDatabaseAdmission = () => {};
const distinct = (): RemoteDatabaseAdmission => () => {};

/** A setup that installs POLICY as `admitStoredSchemas` does, and records what it was given and how it was disposed. */
function fakeSetup(behavior: { setupFails?: Error; cleanupFails?: Error } = {}) {
  const seen = { calls: [] as Array<{ context: unknown; options: unknown }>, disposed: 0,
    policyDuringDisposal: [] as Array<RemoteDatabaseAdmission | undefined> };
  const actual: NativeSetup = async (context, options) => {
    seen.calls.push({ context, options });
    setRemoteDatabaseAdmission(POLICY); // installed before anything later in setup can fail
    if (behavior.setupFails) throw behavior.setupFails;
    return async () => {
      seen.disposed++;
      seen.policyDuringDisposal.push(installedRemoteAdmission());
      await Promise.resolve();
      if (behavior.cleanupFails) throw behavior.cleanupFails;
    };
  };
  return { actual, seen };
}

/** The per-call save and restore this fixture replaces. Kept as a control that the out-of-order case discriminates. */
function perCallRestore(actual: NativeSetup): NativeSetup {
  return async (context, options) => {
    const before = installedRemoteAdmission();
    const dispose = await actual(context, options);
    return async () => { try { await dispose(); } finally { setRemoteDatabaseAdmission(before); } };
  };
}

test('E1-C admission scope: a non-empty prior comes back after cleanup, and the policy stays installed until disposal is done', async () => {
  const prior = distinct();
  setRemoteDatabaseAdmission(prior);
  const scope = createAdmissionScope();
  const { actual, seen } = fakeSetup();
  const cleanup = await guardSetup(actual, scope)(host);
  expect(installedRemoteAdmission()).toBe(POLICY);
  expect(scope.live).toBe(1);
  await cleanup();
  expect(seen.policyDuringDisposal).toHaveLength(1);
  expect(seen.policyDuringDisposal[0]).toBe(POLICY); // still in force while the real cleanup ran
  expect(installedRemoteAdmission()).toBe(prior);    // put back only after it
  expect(scope.live).toBe(0);
});

test('E1-C admission scope: an empty prior is restored as empty', async () => {
  const scope = createAdmissionScope();
  const cleanup = await guardSetup(fakeSetup().actual, scope)(host);
  expect(installedRemoteAdmission()).toBe(POLICY);
  await cleanup();
  expect(installedRemoteAdmission()).toBeUndefined();
});

test('E1-C admission scope: a setup that throws after installing its policy puts the prior back and rethrows the same error', async () => {
  const prior = distinct();
  setRemoteDatabaseAdmission(prior);
  const failure = new Error('e1c: setup failed after installing its policy');
  const scope = createAdmissionScope();
  const { actual, seen } = fakeSetup({ setupFails: failure });
  await expect(guardSetup(actual, scope)(host)).rejects.toBe(failure);
  expect(seen.calls).toHaveLength(1);
  expect(installedRemoteAdmission()).toBe(prior);
  expect(scope.live).toBe(0);
});

test('E1-C admission scope: a cleanup that rejects still puts the prior back, with the same error every time', async () => {
  const prior = distinct();
  setRemoteDatabaseAdmission(prior);
  const failure = new Error('e1c: disposal failed');
  const scope = createAdmissionScope();
  const cleanup = await guardSetup(fakeSetup({ cleanupFails: failure }).actual, scope)(host);
  const first = cleanup();
  await expect(first).rejects.toBe(failure);
  expect(cleanup()).toBe(first); // the rejection is memoized like any other result
  expect(installedRemoteAdmission()).toBe(prior);
  expect(scope.live).toBe(0);
});

test('E1-C admission scope: a repeated cleanup is the same promise and releases once, so a live peer keeps the policy', async () => {
  const prior = distinct();
  setRemoteDatabaseAdmission(prior);
  const scope = createAdmissionScope();
  const { actual, seen } = fakeSetup();
  const guarded = guardSetup(actual, scope);
  const a = await guarded(host), b = await guarded(host);
  const first = a();
  expect(a()).toBe(first); // the native contract: a synchronous call that returns the same promise every time
  await first;
  await a();
  expect(seen.disposed).toBe(1);
  expect(scope.live).toBe(1);
  expect(installedRemoteAdmission()).toBe(POLICY);
  await b();
  expect(installedRemoteAdmission()).toBe(prior);
  expect(scope.live).toBe(0);
});

test('E1-C admission scope: peers disposed out of order keep the policy until the last one leaves [control: per-call restore]', async () => {
  const prior = distinct();
  const disposeFirstPeerFirst = async (wrap: (actual: NativeSetup) => NativeSetup) => {
    setRemoteDatabaseAdmission(prior);
    const guarded = wrap(fakeSetup().actual);
    const a = await guarded(host), b = await guarded(host);
    await a(); // not last in, first out
    const whileBIsLive = installedRemoteAdmission();
    await b();
    return { whileBIsLive, afterLast: installedRemoteAdmission() };
  };
  const scoped = await disposeFirstPeerFirst(actual => guardSetup(actual, createAdmissionScope()));
  expect(scoped.whileBIsLive).toBe(POLICY);
  expect(scoped.afterLast).toBe(prior);
  // The same sequence through a per-call save and restore drops the policy under the live peer, then installs it for good.
  const perCall = await disposeFirstPeerFirst(perCallRestore);
  expect(perCall.whileBIsLive).toBe(prior);
  expect(perCall.afterLast).toBe(POLICY);
});

test('E1-C admission scope: peers disposed last-in first-out end at the same prior', async () => {
  const prior = distinct();
  setRemoteDatabaseAdmission(prior);
  const scope = createAdmissionScope();
  const guarded = guardSetup(fakeSetup().actual, scope);
  const a = await guarded(host), b = await guarded(host);
  expect(scope.live).toBe(2);
  await b();
  expect(installedRemoteAdmission()).toBe(POLICY);
  await a();
  expect(installedRemoteAdmission()).toBe(prior);
  expect(scope.live).toBe(0);
});

test('E1-C admission scope: each outermost activation records its own prior', async () => {
  const scope = createAdmissionScope();
  const guarded = guardSetup(fakeSetup().actual, scope);
  for (const prior of [distinct(), distinct(), undefined]) {
    setRemoteDatabaseAdmission(prior);
    const cleanup = await guarded(host);
    expect(installedRemoteAdmission()).toBe(POLICY);
    await cleanup();
    expect(installedRemoteAdmission()).toBe(prior);
  }
});

test('E1-C admission scope: it forwards the context and options it was given, once per call, and keeps the native call surface', async () => {
  const scope = createAdmissionScope();
  const { actual, seen } = fakeSetup();
  const guarded = guardSetup(actual, scope);
  const options: SetupOptions = { environment: {}, embeddingProvider: null };
  const withOptions = await guarded(host, options);
  const without = await guarded(host);
  expect(seen.calls).toHaveLength(2);
  expect(seen.calls[0]!.context).toBe(host);
  expect(seen.calls[0]!.options).toBe(options);   // the same object, not a copy
  expect(seen.calls[1]!.options).toBeUndefined(); // an absent argument stays absent, so setup's own default applies
  expect(scope.live).toBe(2);
  await withOptions(); await without();
  expect(seen.disposed).toBe(2);
  expect(scope.live).toBe(0);
});

test('E1-C admission scope: the exported setup is the actual v2 setup, joined to the shared scope', async () => {
  const f = fixture('e1c-shared-scope');
  const before = nativeSetupScope.live; // relative: another file's leaked activation must not fail this case
  const cleanup = await setup(fakeHost(f.directory), { environment: f.environment, embeddingProvider: null });
  try {
    expect(nativeSetupScope.live).toBe(before + 1);
    expect(installedRemoteAdmission()).toBe(admitDatabase);
  } finally { await cleanup(); }
  expect(nativeSetupScope.live).toBe(before);
});

/** Another project's database with one stamp that is not this build's name for its slot: the migration gate and v2 admission answer it differently. */
function foreignStampedDatabase(root: string): string {
  const folder = join(root, 'legacy-target', '.state');
  mkdirSync(folder, { recursive: true });
  const path = join(folder, 'sams.db');
  const db = new Database(path, { create: true });
  try {
    db.exec(`CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL,
      applied_at TEXT NOT NULL DEFAULT (datetime('now')), checksum TEXT) STRICT;
      INSERT INTO schema_migrations (version, name) VALUES (1, 'fixture-foreign-name');`);
  } finally { db.close(); }
  return path;
}

/** A legacy open has no per-caller binding, so only the process-wide policy applies. Returns the refusal's code, or 'opened'. */
function legacyOpen(path: string): string {
  try { openTargetDb(path).close(); return 'opened'; } catch (error) { return (error as { code?: string }).code ?? String(error); }
}

test('E1-C order: real v2 setup, then cleanup, then a legacy open: the real predicate holds during the activation and is gone after it', async () => {
  const f = fixture('e1c-order');
  const legacy = foreignStampedDatabase(f.root);
  const guarded = guardSetup(nativeSetup, createAdmissionScope());
  // With no policy installed the migration gate's own refusal is what a legacy caller meets.
  expect(legacyOpen(legacy)).toBe('SAMS_SCHEMA_CONFLICT');
  const cleanup = await guarded(fakeHost(f.directory), { environment: f.environment, embeddingProvider: null });
  try {
    // The policy in force is the real predicate that real setup installed, not a stand-in, and it is not bypassed.
    expect(installedRemoteAdmission()).toBe(admitDatabase);
    expect(legacyOpen(legacy)).toBe('NEWER_SAMS_DATABASE');
  } finally { await cleanup(); }
  expect(installedRemoteAdmission()).toBeUndefined();
  expect(legacyOpen(legacy)).toBe('SAMS_SCHEMA_CONFLICT');
});

test('E1-C order [control]: the unguarded native setup leaves its policy installed, so the same legacy open is refused after cleanup', async () => {
  const f = fixture('e1c-order-control');
  const legacy = foreignStampedDatabase(f.root);
  expect(legacyOpen(legacy)).toBe('SAMS_SCHEMA_CONFLICT');
  const cleanup = await nativeSetup(fakeHost(f.directory), { environment: f.environment, embeddingProvider: null });
  await cleanup();
  // Packet policy, not activation state (src/host/v2/admission.ts): the design the fixture compensates for. If the product
  // ever withdraws the policy itself, this control fails and the fixture is no longer needed.
  expect(installedRemoteAdmission()).toBe(admitDatabase);
  expect(legacyOpen(legacy)).toBe('NEWER_SAMS_DATABASE');
});
