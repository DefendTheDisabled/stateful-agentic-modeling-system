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
 *   1. Resolve and create the current user's private runtime directory `R` with a
 *      **protected, inheritance-blocked DACL granting only the current user's SID**, and
 *      **read it back on every supervisor start**. SYSTEM and `BUILTIN\Administrators` must
 *      be absent from the granted set. Any create, protection, ownership, grant-set,
 *      mandatory-label or readback failure is **enforce-or-refuse**.
 *   2. Create the local channel endpoint and restrict it to the current OS account.
 *      On Unix/macOS this follows from the directory; **on Windows it does not** — a named
 *      pipe does not inherit the directory's ACL, which §4.3 makes a proof obligation
 *      rather than an inherited property. Remove the endpoint on teardown.
 *   3. Elect exactly one supervisor per runtime directory, so racing clients converge
 *      **before any candidate imports ORT**.
 *   4. Own the process tree; terminate it and verify every descendant dead.
 *   5. Support the **account-boundary artifacts the common protocol consumes**: lock-holder
 *      issuance and atomic replacement of `R/token` and `R/endpoint`, live descriptor
 *      readback, and fail-closed token/endpoint reads. HMAC construction and verification
 *      remain common protocol code; **the adapter does not authenticate a peer identity.**
 *   6. Receive logoff/shutdown notification where the platform exposes it.
 *
 * ## Rev 33 retired per-accept peer identity — this file was stale and is corrected
 *
 * Authored at Rev 31, this interface declared `identifyPeer()` and `PeerIdentity` as *"the
 * MANDATORY per-accept peer-identity check (§4.3 mechanism 2)."* **Rev 33 retired exactly
 * that**, after Stage-A pass 2B measured the mechanism unimplementable: an accepted Bun
 * `net` connection exposes no pipe `HANDLE` (`_handle.fd = -1`, `socket.fd` undefined), and
 * Bun refuses to adopt a valid FFI-created `FILE_FLAG_OVERLAPPED` pipe (`EINVAL: "Bun does
 * not support listening on a file descriptor"`). §4.3 now reads *"the peer-identity
 * token-query symbols leave the design"* and §7.2a's `adapter-win32.ts` row requires **"no
 * per-accept peer-identity path."** Admission is decided by §4.4's possession proof.
 *
 * Leaving the member declared would have been worse than a dead stub: it is a *mandatory*
 * check in its own docstring, so an implementer would have built the FFI that Rev 33 removed
 * from the design, and a reviewer would have read its presence as a live obligation.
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

import type { CustodyBackend, LinuxCustodyBackend } from './custody-backend.js';

/* ------------------------------------------------------------------------- */
/* Channel and account boundary (§4.2 items 1, 2, 5)                          */
/* ------------------------------------------------------------------------- */

/**
 * A security descriptor reduced to the three things §9.1 item 9 compares.
 *
 * Compared on **owner, granted-principal set, and mandatory integrity label** — never on an
 * SDDL string, since NPFS and NTFS access masks are not comparable term-by-term and "who can
 * reach this" is a question about principals. SDDL is a legitimate *source* for these fields;
 * it is not the comparison.
 */
export interface SecurityDescriptorFacts {
  readonly ownerSid: string;
  /** Every principal granted by an allow ACE, as SID strings. */
  readonly grantedPrincipals: readonly string[];
  /** `null` when the object carries no mandatory label, which is itself a recordable fact. */
  readonly mandatoryLabel: string | null;
}

/**
 * §9.1 item 9's comparison result.
 *
 * **Two different predicates, deliberately not merged.** `R` and `R/token` must grant *only*
 * the current user (`rawSetIsCurrentUserOnly`), while the NPFS endpoint is compared with
 * SYSTEM and `BUILTIN\Administrators` normalized out of **both** sides
 * (`normalizedSameOrNarrower`) — they are the two DACL-override principals §4.3 places
 * outside F4 on both sides of the referent. Collapsing them would either fail `R` for an
 * ACE it does not have, or silently let the endpoint keep one it must not.
 */
export interface DescriptorComparison {
  readonly ownerMatches: boolean;
  readonly mandatoryLabelMatches: boolean;
  readonly normalizedSameOrNarrower: boolean;
  readonly rawSetIsCurrentUserOnly: boolean;
  /** Recorded in evidence so a weaker-than-expected bar is visible rather than quietly met. */
  readonly referent: SecurityDescriptorFacts;
  readonly subject: SecurityDescriptorFacts;
}

/**
 * A bound, restricted, read-back endpoint — an **owned resource**, like `SupervisorCustody`.
 *
 * Rev-31's interface had `createRestrictedEndpoint` return a name and a separate
 * `removeEndpoint(name)` erase it. That shape cannot express what actually holds the
 * endpoint open: on Windows the pipe exists exactly as long as a handle to it does
 * (§4.11.4 — *"the kernel destroys a named pipe when the last handle closes"*), so
 * "removing" a name you do not hold is not an operation. Owning the listener and closing it
 * is. The pair is replaced by one owned object for the same reason §4.11.1a made custody
 * transactional: a resource with no owner has no defined disposal point.
 */
export interface RestrictedEndpoint {
  readonly endpoint: string;
  /** The **post-restriction** descriptor, read back on a fresh handle. Recorded so §9.1
   *  item 9's endpoint arm compares what the adapter actually produced, not what it meant. */
  readonly facts: SecurityDescriptorFacts;
  /**
   * Connections refused because they arrived while the descriptor was still provably
   * permissive — **including the adapter's own**, since reading or writing an NPFS
   * descriptor means opening the pipe by name, and that is a client connection the server
   * sees (§16.5 residual 2, measured).
   *
   * Surfaced rather than hidden because those opens are a real cost: each would otherwise
   * occupy one of §4.4's 16 pre-handshake slots until the 5,000 ms deadline closed it.
   *
   * **This is hygiene, not the TOCTOU closure, and must not be read as one.** §4.3 accepts
   * the window explicitly — *"a handle obtained while the Bun pipe still has its permissive
   * descriptor keeps the access granted at open"* — and moves the closure to the handshake:
   * *"A window-holder can reach the handshake but cannot complete it without `T`."* Refusing
   * here only avoids serving a peer we know connected under the wrong descriptor.
   */
  readonly refusedDuringRestriction: number;
  close(): Promise<void>;
}

export interface ChannelAdapter {
  /**
   * The current OS account's SID — the terminal term of §4.3's admission equation
   * `admission-set = read-set(R) = { current-user SID }`.
   *
   * `null` when it cannot be determined, which is **enforce-or-refuse** input rather than a
   * recoverable condition: without it there is no principal to grant and no predicate to
   * check against.
   */
  currentUserSid(): string | null;

  /**
   * §4.2 item 1 — create `R` with a protected, inheritance-blocked, current-user-only DACL
   * and **verify it**, never assume it. Called on **every supervisor start**, not once at
   * creation: the DACL is the sole thing keeping `T` out of other principals' reach, and a
   * directory that was correct when created can be changed afterwards.
   *
   * **SAMS-01: the DACL is set only on a folder this call creates.** An `R` that already
   * exists is verified and never re-permissioned: it is used only if it already qualifies,
   * and otherwise refused unchanged. The election calls this too, before it reads or writes
   * any record in `R` (`ElectionDependencies.qualifyRuntimeDirectory`).
   *
   * **Enforce-or-refuse**: a false result means no endpoint starts.
   *
   * `childRecords` are the record names inside `R` whose *inherited* descriptors must also be
   * verified — `R/token` above all, since it holds `T`. It is a **required** parameter rather
   * than an optional one or an adapter-internal constant, for two reasons. The adapter
   * expresses platform semantics and should not carry SAMS record filenames; and an optional
   * child list is a check a call site can silently omit, which is the failure shape where an
   * assertion passes without being evidence of the property it names. A caller that means
   * "no children yet" says so by passing an empty list.
   */
  ensureRuntimeDirectory(
    path: string,
    childRecords: readonly string[],
  ): Promise<{ ok: boolean; reason?: string; facts?: SecurityDescriptorFacts }>;

  /**
   * §4.2 item 2 — bind the endpoint the election lock holder recorded in `R/endpoint`, then
   * restrict it. On Windows the restriction is a separate act after `listen()`, because the
   * pipe does not inherit the directory ACL.
   *
   * **The name is a parameter, not generated here.** §4.11.5's issuance order has the lock
   * holder write `R/endpoint` *before* spawning the supervisor, so by the time this runs the
   * name is already published and every participant has read it.
   *
   * `referentPath` is the same-user object the post-restriction descriptor is compared
   * against on **owner and mandatory label** as well as principals (§9.1 item 9). In
   * production it is the runtime directory, which `ensureRuntimeDirectory` has already
   * refused-or-validated earlier in the same start — so the comparison is against a checked
   * referent rather than against whatever was on disk. Required for the same reason
   * `childRecords` is: a comparison a caller can omit is one that silently degrades to the
   * weaker grant-set-only check that this parameter exists to replace.
   */
  createRestrictedEndpoint(params: {
    endpoint: string;
    referentPath: string;
    onConnection: (socket: NodeJS.ReadWriteStream & { destroy(): void }) => void;
  }): Promise<{ ok: true; value: RestrictedEndpoint } | { ok: false; reason: string }>;

  /**
   * Read an object's descriptor facts. One method serves the directory, the two records and
   * the endpoint, because §9.1 item 9 compares all four against one validated referent and
   * a per-object-kind method would let their comparators drift apart.
   *
   * **Measured route for an NPFS endpoint (Stage-A pass 3), because the obvious one does
   * not work.** §4.3 says *"`SetSecurityInfo` removes Everyone and Anonymous from the
   * Bun-created pipe"*, but `Get/SetSecurityInfo` take a HANDLE and Bun exposes none
   * (`listenerFd: -1`). `GetNamedSecurityInfoW` was measured to reject every name form —
   * `\\.\pipe\…` and `\\?\pipe\…` with `SE_FILE_OBJECT` return **87**
   * (`ERROR_INVALID_PARAMETER`) and `SE_KERNEL_OBJECT` returns **161**
   * (`ERROR_BAD_PATHNAME`) — against a directory positive control returning 0. The route
   * that works is `CreateFileW(name, READ_CONTROL|WRITE_DAC, OPEN_EXISTING)` and then
   * `Get`/`SetSecurityInfo(SE_KERNEL_OBJECT)` on that handle.
   */
  readDescriptorFacts(target: { kind: 'path' | 'endpoint'; value: string }): Promise<SecurityDescriptorFacts | null>;

  /** §9.1 item 9 — structural parity of a subject against the validated referent. */
  compareDescriptor(
    subject: { kind: 'path' | 'endpoint'; value: string },
    referentFile: string,
  ): Promise<DescriptorComparison>;
}

/* ------------------------------------------------------------------------- */
/* The comparator — pure, so it can be calibrated without an OS object        */
/* ------------------------------------------------------------------------- */

/**
 * §9.1 item 9's comparison, as a **pure function of two fact records**.
 *
 * It is pure for a specific reason: the descriptor *reader* and the descriptor *comparator*
 * are two instruments that fail differently, and a suite that can only exercise them
 * together cannot tell which one a green result is about. Separated, the comparator can be
 * fed hand-built fact pairs that differ in exactly one field and be required to fail — which
 * is the only way to know it discriminates on that field at all. The label predicate needs
 * this most: on this host both sides are ordinarily `null`, so `mandatoryLabelMatches` is
 * satisfied by two absences and would report `true` forever even if it compared nothing.
 *
 * `overridePrincipals` are the DACL-override principals §4.3 places outside F4 on **both**
 * sides of the referent — SYSTEM and `BUILTIN\Administrators` on Windows. They are a
 * parameter rather than a constant so this module stays platform-neutral and so the
 * normalization is visible at the call site instead of buried in a comparison.
 */
export function compareDescriptorFacts(
  subject: SecurityDescriptorFacts,
  referent: SecurityDescriptorFacts,
  overridePrincipals: readonly string[],
): DescriptorComparison {
  const overrides = new Set(overridePrincipals);
  const normalize = (set: readonly string[]): Set<string> => new Set(set.filter((sid) => !overrides.has(sid)));

  const subjectNormalized = normalize(subject.grantedPrincipals);
  const referentNormalized = normalize(referent.grantedPrincipals);

  return {
    ownerMatches: subject.ownerSid === referent.ownerSid,
    mandatoryLabelMatches: subject.mandatoryLabel === referent.mandatoryLabel,
    // "same or fewer": every principal the subject grants must already be granted by the
    // referent. A subject granting FEWER is narrower and passes — the bar is *no more
    // reachable than*, not *identical to*.
    normalizedSameOrNarrower: [...subjectNormalized].every((sid) => referentNormalized.has(sid)),
    rawSetIsCurrentUserOnly:
      subject.grantedPrincipals.length === 1 && subject.grantedPrincipals[0] === referent.ownerSid,
    referent,
    subject,
  };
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

/** Linux account restriction is UID/type/mode, not SID/SDDL/mandatory label. */
export interface LinuxPathFacts {
  readonly platform: 'linux';
  readonly ownerUid: number;
  readonly mode: number;
  readonly pathType: 'directory' | 'socket';
}
export interface LinuxRestrictedEndpoint {
  readonly endpoint: string;
  readonly facts: LinuxPathFacts;
  readonly refusedDuringRestriction: number;
  close(): Promise<void>;
}
export interface LinuxChannelAdapter {
  readonly platform: 'linux';
  freshEndpointName(): string;
  ensureRuntimeDirectory(path: string, childRecords: readonly string[]): Promise<{
    readonly ok: boolean; readonly reason?: string; readonly facts?: LinuxPathFacts;
  }>;
  createRestrictedEndpoint(params: {
    endpoint: string; referentPath: string;
    onConnection: (socket: NodeJS.ReadWriteStream & { destroy(): void }) => void;
  }): Promise<{ readonly ok: true; readonly value: LinuxRestrictedEndpoint } | { readonly ok: false; readonly reason: string }>;
}
export type BrokerChannelAdapter = ChannelAdapter | LinuxChannelAdapter;
export type BrokerRestrictedEndpoint = RestrictedEndpoint | LinuxRestrictedEndpoint;
export type BrokerPlatformAdapter = PlatformAdapter | {
  readonly platform: 'linux'; readonly custody: LinuxCustodyBackend; readonly channel: LinuxChannelAdapter;
};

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
