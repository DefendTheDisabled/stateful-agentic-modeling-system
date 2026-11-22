/**
 * The v2 host's actual `setup`, with the process-wide remote-database admission it installs put back once its
 * activations are gone (release E1-C, test isolation).
 *
 * The problem: `setup` ends by installing `admitDatabase` as the process-wide remote admission
 * (src/host/v2/admission.ts: "packet policy, not activation state: peer activations retain it after this one
 * disposes"), and nothing removes it. Every later test in the same Bun process then reaches legacy and cross-project
 * opens (`openTargetDb`, `acquireTargetDb`, cross-project reads) through v2 admission, which answers
 * NEWER_SAMS_DATABASE where the migration gate alone would answer SAMS_SCHEMA_CONFLICT, TARGET_MIGRATION_FAILED or a
 * successful open. The product keeps that policy (the rollback packets pin admission.ts's source); a test world must
 * not inherit it.
 *
 * The contract:
 * - The real `setup` runs unchanged. This module only brackets it, and replaces no product function.
 * - The callback installed before the first live activation is recorded, and put back when the last live activation
 *   has been disposed or its setup has thrown. Until then the policy `setup` installed stays in force, through the
 *   actual disposal too: the restore follows the cleanup, never precedes it.
 * - Peers may dispose in any order. A per-call save and restore would drop the policy while a peer is still live and
 *   then re-install it for good; one record per outermost activation, released when the last one leaves, does not.
 * - The returned cleanup keeps the native contract (a synchronous call that returns the same promise every time) and
 *   releases exactly once, also when the disposal rejects.
 * - An activation that is never disposed keeps the policy installed, as it did before this fixture: nothing here can
 *   know such an activation is gone.
 *
 * Author: Assistant-Sonnet 2026-11-22T01:37-06:00 (ses_dfde35c9bffeg48Hit2qu0H5oq), for Partner-GPT's E1-C lane.
 */
import { setRemoteDatabaseAdmission, type RemoteDatabaseAdmission } from '../../src/core/remote-admission.js';
import { setup as nativeSetup } from '../../src/host/v2/server.js';

export type NativeSetup = typeof nativeSetup;
type NativeCleanup = Awaited<ReturnType<NativeSetup>>;

/**
 * The process-wide callback now, read without changing it: the setter returns what it replaces, so clearing it and
 * putting the result back reads it (nothing can run between the two synchronous calls).
 */
export function installedRemoteAdmission(): RemoteDatabaseAdmission | undefined {
  const installed = setRemoteDatabaseAdmission();
  setRemoteDatabaseAdmission(installed);
  return installed;
}

export interface AdmissionScope {
  /** Join with one activation. The returned release is idempotent. */
  acquire(): () => void;
  /** Activations joined and not yet released. */
  readonly live: number;
}

export function createAdmissionScope(): AdmissionScope {
  let live = 0;
  let baseline: RemoteDatabaseAdmission | undefined;
  return {
    acquire() {
      // Only the outermost activation records what was there before any of them.
      if (live === 0) baseline = installedRemoteAdmission();
      live++;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        live--;
        if (live === 0) {
          setRemoteDatabaseAdmission(baseline);
          baseline = undefined;
        }
      };
    },
    get live() { return live; },
  };
}

/** `actual` bracketed by `scope`: same arguments, same result type, same errors, and the cleanup it returned. */
export function guardSetup(actual: NativeSetup, scope: AdmissionScope): NativeSetup {
  return async (context, options) => {
    const release = scope.acquire();
    let dispose: NativeCleanup;
    try {
      dispose = await actual(context, options);
    } catch (error) {
      release();
      throw error;
    }
    let completion: Promise<void> | undefined;
    return () => completion ??= (async () => {
      try { await dispose(); } finally { release(); }
    })();
  };
}

/** One scope for every test in the process, so peers set up by different tests still release together. */
export const nativeSetupScope: AdmissionScope = createAdmissionScope();

/** The actual v2 `setup` (src/host/v2/server.ts) with its remote admission put back after disposal. */
export const setup: NativeSetup = guardSetup(nativeSetup, nativeSetupScope);
