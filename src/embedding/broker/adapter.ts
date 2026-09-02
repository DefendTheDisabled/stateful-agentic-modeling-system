/**
 * CP-063 Stage A — the platform adapter boundary and its dispatch.
 *
 * Authored: Partner-Opus 2026-09-01 (CP-063 Rev 31, Stage-A ordering step 2).
 * Frozen by: CP-063 §4.2 (the six bounded items), §4.3, §4.11.
 *
 * ## The boundary is BOUNDED, and that is the point
 *
 * §4.2 fixes exactly six responsibilities at this seam. Everything else about the broker —
 * protocol, framing, queueing, profile comparison, worker residency — is platform-neutral
 * and lives elsewhere. Keeping this list closed is what stops the adapter becoming a
 * second home for logic that belongs in the common core.
 *
 *   1. Resolve and create the current user's private runtime directory, with
 *      current-user-only permissions **applied and verified**.
 *   2. Create the local channel endpoint and restrict it to the current OS account.
 *      On Unix/macOS this follows from the directory; **on Windows it does not** — a named
 *      pipe does not inherit the directory's ACL, which §4.3 makes a proof obligation
 *      rather than an inherited property. Remove the endpoint on teardown.
 *   3. Elect exactly one supervisor per runtime directory, so racing clients converge
 *      **before any candidate imports ORT**.
 *   4. Own the process tree; terminate it and verify every descendant dead.
 *   5. Expose the platform's peer-identity check, so an accepting endpoint can confirm the
 *      connecting process runs as the same OS account (§4.3 mechanism 2).
 *   6. Receive logoff/shutdown notification where the platform exposes it.
 *
 * ## Why this file splits the boundary in two
 *
 * Items 3 and 4 are **process custody** and are expressed by `CustodyBackend`, which
 * §7.2a requires to be free of binding representation so the §1.3a Node-API substitution
 * stays a substitution. Items 1, 2 and 5 are the **channel and its account boundary** —
 * a different concern with a different proof obligation (§9.1 items 9 and 10) and, on
 * Windows, a different binding surface (`advapi32` security APIs rather than job objects).
 *
 * They are therefore separate interfaces composed into one {@link PlatformAdapter}, rather
 * than one interface an implementation must satisfy all at once. That split is what lets
 * custody land and be proven on its own evidence without a channel implementation existing
 * yet — and it keeps a stubbed account-boundary member from ever being something a test
 * could pass against.
 *
 * ## Item 6, deliberately absent
 *
 * Logoff/shutdown notification is declared optional and is **not implemented at Stage A**.
 * §9.3 records it Unproven on every platform and §9.1 carries no Stage-A obligation for
 * it. Declaring a shape for it now, unproven and unexercised, would be the same error
 * §7.2a's step 0 exists to prevent — so it is named as owed and left unbuilt.
 */

import type { CustodyBackend } from './custody-backend.js';

/* ------------------------------------------------------------------------- */
/* Channel and account boundary (§4.2 items 1, 2, 5)                          */
/* ------------------------------------------------------------------------- */

/**
 * The identity of a connected peer, as the platform reports it at accept time.
 *
 * Deliberately opaque: a Windows SID string and a POSIX uid are not the same kind of
 * thing, and the only question this interface asks is whether the peer is the same
 * principal as the current process.
 */
export interface PeerIdentity {
  readonly principal: string;
  readonly sameAsCurrentUser: boolean;
}

/**
 * A security-descriptor comparison result for §9.1 item 9's **structural** account-boundary
 * proof: the endpoint must grant *the same principals or fewer* than a same-user file the
 * plugin already relies on (`sams.db`).
 *
 * Compared on **owner, granted-principal set, and mandatory integrity label** — not on an
 * SDDL string, since NPFS and NTFS access masks are not comparable term-by-term and
 * "who can reach this" is a question about principals.
 */
export interface DescriptorComparison {
  readonly ownerMatches: boolean;
  readonly grantsSamePrincipalsOrFewer: boolean;
  readonly mandatoryLabelMatches: boolean;
  /** Recorded in evidence so a weaker-than-expected bar is visible rather than quietly met. */
  readonly referentPrincipals: readonly string[];
  readonly endpointPrincipals: readonly string[];
}

export interface ChannelAdapter {
  /** §4.2 item 1 — create the private runtime directory and **verify**, never assume,
   *  current-user-only permissions. */
  ensureRuntimeDirectory(path: string): Promise<{ ok: boolean; reason?: string }>;

  /** §4.2 item 2 — create the endpoint, then restrict it. On Windows the restriction is a
   *  separate act after `listen()`, because the pipe does not inherit the directory ACL. */
  createRestrictedEndpoint(runtimeDirectory: string): Promise<{ ok: boolean; endpoint?: string; reason?: string }>;

  /** Remove the endpoint on teardown. On Windows there is nothing to remove — the kernel
   *  destroys the pipe on last handle close (§4.11.4) — so this is a no-op there by
   *  design, not an omission. */
  removeEndpoint(endpoint: string): Promise<void>;

  /** §9.1 item 9 primary proof — structural descriptor parity against a referent file. */
  compareEndpointDescriptor(endpoint: string, referentFile: string): Promise<DescriptorComparison>;

  /** §4.2 item 5 / §4.3 mechanism 2 — the MANDATORY per-accept peer-identity check.
   *  A descriptor governs who may *open next* and cannot revoke an already-granted
   *  handle, which is exactly why this check is mandatory rather than belt-and-braces. */
  identifyPeer(connection: unknown): Promise<PeerIdentity>;
}

/* ------------------------------------------------------------------------- */
/* The composed adapter                                                       */
/* ------------------------------------------------------------------------- */

export interface PlatformAdapter {
  readonly platform: 'win32';
  /** §4.2 items 3 and 4. */
  readonly custody: CustodyBackend;
  /** §4.2 items 1, 2 and 5. */
  readonly channel: ChannelAdapter;
  /** §4.2 item 6 — optional because the platform may not expose it, and **absent at
   *  Stage A on every platform** (§9.3). */
  readonly onSessionEnd?: (handler: () => void) => void;
}

/* ------------------------------------------------------------------------- */
/* Dispatch                                                                   */
/* ------------------------------------------------------------------------- */

export type AdapterSelection<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: 'platform_unsupported'; readonly detail: string };

/**
 * **Stage A is Windows-only, and this dispatch fails closed off Windows.**
 *
 * That is a real scope narrowing, not a placeholder: POSIX singleton election has **no
 * named mechanism at all** — no public `flock`/`fcntl` surface in the installed Bun or
 * Node declarations, and SAMS declares no locking dependency — and macOS parent-death
 * custody needs native kqueue `EVFILT_PROC`/`NOTE_EXIT`. §7.2a therefore removed
 * `adapter-posix.ts` from the Stage-A set entirely, and a Stage-A PASS carries **no**
 * Linux or macOS implication (§9.3 keeps both rows Unproven).
 *
 * Returning a typed refusal rather than throwing keeps the caller's fallback path
 * ordinary: an unavailable broker means FTS/null/pending, which is the degradation path
 * §11 preserves.
 */
export function selectCustodyBackend(
  make: () => CustodyBackend,
  platform: NodeJS.Platform = process.platform,
): AdapterSelection<CustodyBackend> {
  if (platform !== 'win32') {
    return {
      ok: false,
      reason: 'platform_unsupported',
      detail: `CP-063 Stage A is Windows-only; no custody backend exists for ${platform}. `
        + 'POSIX adapters require a separately authorized platform slice (§7.2a).',
    };
  }
  return { ok: true, value: make() };
}
