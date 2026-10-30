/**
 * CP-063 Stage A — the runtime directory `R`, the paired record read, and discovery.
 *
 * Authored: Partner-Opus 2026-09-02 (CP-063 Rev 34, Stage-A ordering step 8).
 * Frozen by: §4.3 (derivation, paired read, probe-not-error-code, admission equation),
 * §4.7 (the bounded retry budget), §4.11.4 (no stale endpoint on Windows), §4.11.5
 * (fail-closed record contract).
 *
 * ## §4.3's formula is assigned here and stated NOWHERE in the CP — recorded, not invented
 *
 * §4.3 says *"Every participant derives the same **pinned-provisional** per-user runtime
 * directory `R`"* and *"The frozen formula names `R`, not the pipe."* §7.2a's row for this
 * module then assigns *"the pinned-provisional per-user `R` derivation formula"* to it. **The
 * CP never writes the formula down.** It is written here, its exact value is recorded in the
 * Stage-A evidence report, and the gap is queued for Rev 35 — because §4.3 also states the
 * consequence of getting it wrong: *"Two instances deriving different `R` values still fork
 * the singleton and fail §2.2."* A formula that lives only in code is one refactor away from
 * being two formulas.
 *
 * **The shape mirrors SAMS's established precedent** (`write/embedding.ts:193-195`,
 * `worker.ts:99-101`), including the `||` rather than `??`, so an **empty** environment
 * value falls through instead of being adopted as a root. That is not stylistic: `??` would
 * accept `XDG_STATE_HOME=""` and resolve `R` to a relative path under the process's working
 * directory, which differs per instance — the exact singleton fork §4.3 forbids.
 *
 * `XDG_STATE_HOME` is the chosen category. `R` holds transient operational records — the
 * generation token, the endpoint name, the cross-generation counters — which are state
 * rather than cache: losing the cache costs a re-download, whereas losing `R` mid-generation
 * makes a live supervisor undiscoverable. On Windows both categories resolve beneath
 * `LOCALAPPDATA` regardless, so the distinction is about correctness of intent on POSIX,
 * where the POSIX slice is separately authorized.
 *
 * ## The security property this module must not overstate
 *
 * Reading `R/token` yields `T`. `T`'s confidentiality rests entirely on the **DACL on `R`**
 * (§4.3's admission equation), never on how carefully this code holds the bytes. The
 * zeroing in {@link withGenerationPair} is hygiene that bounds the lifetime of one copy; it
 * is **not** a control, because the runtime may have copied the buffer during GC and a
 * same-account adversary is outside F4's promise anyway. It is done because a long-lived
 * `T` reference is how "never cache `T` across attempts" quietly stops being true, and the
 * structural form is what keeps it true.
 */

import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import type { AclVerifier, EndpointRecord, TokenRecord } from './failure-record.js';
import { readEndpoint, readToken, tokenBytes } from './failure-record.js';
import type { HealthObject } from './protocol.js';

/* ------------------------------------------------------------------------- */
/* §4.3 — the `R` derivation formula, pinned-provisional                      */
/* ------------------------------------------------------------------------- */

/** The application segments beneath the platform base. Stage A is Windows-only (§7.2a). */
export const RUNTIME_DIRECTORY_SEGMENTS = ['sams', 'broker'] as const;

export interface RuntimeDirectoryEnvironment {
  readonly XDG_STATE_HOME?: string | undefined;
  readonly LOCALAPPDATA?: string | undefined;
  /** Present so `process.env` is assignable. The two keys above are the only ones read;
   *  they are named rather than left to the index signature so the formula's inputs are
   *  visible in the type. */
  readonly [key: string]: string | undefined;
}

/**
 * Which input produced `R`'s base — the fact that makes a forked singleton diagnosable.
 *
 * §4.3 states the consequence of divergence in its own words: *"Two instances deriving
 * different `R` values still fork the singleton and fail §2.2."* Every mechanism in the design
 * is keyed to `R` — the outer job name is `sha256(normalize(R))`, the election lock is
 * `Global\<base>-<SID>-election` (Stage A's `Local\<base>-election` on a diagnosed
 * fallback), the records are `R/token`, `R/endpoint`, `R/generations` — and
 * **nothing anywhere establishes that two participants derived the same one.** Two instances
 * under different `XDG_STATE_HOME` settings produce two supervisors, two resident models, and
 * every custody, election and liveness check reporting correctly, because each is the true
 * singleton of its own realm. It is the one invariant failure in the design with no detector
 * at any layer, and this environment makes it reachable rather than hypothetical: the harness
 * launcher redirects `XDG_STATE_HOME`, so an instance under it and one without derive
 * different `R`.
 *
 * Returning the branch does not *fix* that — nothing here can, since the divergent instances
 * never meet — but it converts "two models are resident and I cannot tell why" into a fact an
 * operator can read off two record sets.
 */
export type RuntimeDirectoryBranch = 'xdg_state_home' | 'localappdata' | 'home_appdata_local' | 'home_local_state';

export interface ResolvedRuntimeDirectory {
  readonly path: string;
  readonly branch: RuntimeDirectoryBranch;
}

/**
 * Derive `R`, and report which branch produced it. Deterministic for one user on one machine,
 * which is the property the singleton depends on.
 *
 * The environment, platform and home directory are parameters rather than ambient reads so
 * the formula is testable at its branches — a formula that can only be exercised through
 * whatever the host happens to be set to is a formula with untested branches.
 *
 * **This is the single formula.** {@link resolveRuntimeDirectory} delegates to it rather than
 * repeating the `||` chain, so the reported branch cannot drift from the path it describes —
 * a second copy would be a label that is right until someone edits one of the two.
 */
export function resolveRuntimeDirectoryWithBranch(
  env: RuntimeDirectoryEnvironment = process.env,
  platform: string = process.platform,
  home: string = homedir(),
): ResolvedRuntimeDirectory {
  // `||` deliberately, not `??` — see the header. An empty value must fall through.
  let base: string;
  let branch: RuntimeDirectoryBranch;
  if (env.XDG_STATE_HOME) {
    base = env.XDG_STATE_HOME;
    branch = 'xdg_state_home';
  } else if (platform === 'win32') {
    if (env.LOCALAPPDATA) {
      base = env.LOCALAPPDATA;
      branch = 'localappdata';
    } else {
      base = join(home, 'AppData', 'Local');
      branch = 'home_appdata_local';
    }
  } else {
    base = join(home, '.local', 'state');
    branch = 'home_local_state';
  }
  return { path: join(base, ...RUNTIME_DIRECTORY_SEGMENTS), branch };
}

/** Derive `R`. See {@link resolveRuntimeDirectoryWithBranch}, which owns the formula. */
export function resolveRuntimeDirectory(
  env: RuntimeDirectoryEnvironment = process.env,
  platform: string = process.platform,
  home: string = homedir(),
): string {
  return resolveRuntimeDirectoryWithBranch(env, platform, home).path;
}

/**
 * A stable, namespace-safe identity token derived from `R`.
 *
 * §4.11.1a and §4.11.2 require the **outer Job Object name** to be *"derived from the runtime
 * directory"*, and §4.11.3's election lock needs the same stable per-`R` name. A raw path
 * cannot be used: Win32 object names forbid `\` (it is the namespace separator) and are
 * length-bounded, so a path would either be rejected or silently truncated into a collision
 * between two different users' directories.
 *
 * The digest is over the **case-folded** path because Windows paths are case-insensitive:
 * two instances that spell `LOCALAPPDATA` with different casing must reach the same object,
 * or they fork the singleton while both believing they hold it.
 */
export function runtimeDirectoryIdentity(runtimeDirectory: string, platform: NodeJS.Platform = process.platform): string {
  return createHash('sha256').update(platform === 'win32' ? runtimeDirectory.toLowerCase() : runtimeDirectory, 'utf8').digest('hex').slice(0, 32);
}

/* ------------------------------------------------------------------------- */
/* §4.3 — the paired, fail-closed read of `R/token` + `R/endpoint`            */
/* ------------------------------------------------------------------------- */

/**
 * Three-way, mirroring `failure-record.ts` and for the same reason: a nullable pair invites
 * an optimistic call site.
 *
 * The distinction between `absent` and `malformed` is **load-bearing and not cosmetic**:
 *   - `absent` (BOTH records missing) means *no supervisor generation exists* — the ordinary
 *     cold-start path, which §4.3 answers by electing and starting one.
 *   - `malformed` covers corruption, stale schema, overbroad ACL, **and a torn pair** (one
 *     record present, the other missing). A torn pair is §4.11.5's half-rotated state: it
 *     *"matches neither generation and is left for the next lock holder to clear
 *     unconditionally."* It is not `absent`, because something is mid-rotation or wrong, and
 *     treating it as a clean cold start would race a live election.
 *
 * Both outcomes are not-connectable. They differ in what the caller may then do.
 */
export type GenerationPairRead =
  | { readonly status: 'ok'; readonly token: TokenRecord; readonly endpoint: EndpointRecord }
  | { readonly status: 'absent' }
  | { readonly status: 'malformed'; readonly detail: string };

/**
 * §4.3: *"reads `R/endpoint` and `R/token` **together** immediately before **each**
 * connection attempt."*
 *
 * "Together" is the best available approximation, and its limit is stated rather than
 * hidden: the two files are individually atomic but **are not one cross-file transaction**,
 * so an election rotating between the two reads yields a mismatched pair. §4.3 accepts that
 * and answers it with §4.7's one paired re-read — this function's job is to make the torn
 * case *visible* rather than to pretend it cannot happen.
 */
export function readGenerationPair(runtimeDirectory: string, verifyAcl?: AclVerifier): GenerationPairRead {
  const token = readToken(runtimeDirectory, verifyAcl);
  const endpoint = readEndpoint(runtimeDirectory, verifyAcl);

  if (token.status === 'absent' && endpoint.status === 'absent') return { status: 'absent' };
  if (token.status === 'malformed') return { status: 'malformed', detail: `token: ${token.detail}` };
  if (endpoint.status === 'malformed') return { status: 'malformed', detail: `endpoint: ${endpoint.detail}` };
  if (token.status === 'absent') return { status: 'malformed', detail: 'torn pair: token absent, endpoint present' };
  if (endpoint.status === 'absent') return { status: 'malformed', detail: 'torn pair: endpoint absent, token present' };

  return { status: 'ok', token: token.record, endpoint: endpoint.record };
}

/**
 * Read the pair, hand `T`'s raw bytes to one attempt, then zero them.
 *
 * This is the structural form of §4.3's *"A client never caches `T` across attempts or idle
 * gaps."* Expressed as a comment it decays; expressed as a scope it does not — there is no
 * value for a caller to retain, because the bytes are wiped when the callback returns.
 *
 * See the header for what this does and does not claim: lifetime hygiene, not a control.
 */
export async function withGenerationPair<T>(
  runtimeDirectory: string,
  fn: (pair: { token: Uint8Array; endpoint: string; tokenHex: string }) => Promise<T>,
  verifyAcl?: AclVerifier,
): Promise<
  // The failure branch structurally cannot carry an `ok` read, and saying so here is what
  // lets `discover` narrow to `absent` vs `malformed` without a cast at the call site.
  { ok: true; value: T } | { ok: false; read: Exclude<GenerationPairRead, { status: 'ok' }> }
> {
  const read = readGenerationPair(runtimeDirectory, verifyAcl);
  if (read.status !== 'ok') return { ok: false, read };

  const raw = tokenBytes(read.token);
  try {
    return { ok: true, value: await fn({ token: raw, endpoint: read.endpoint.endpoint, tokenHex: read.token.token }) };
  } finally {
    raw.fill(0);
  }
}

/* ------------------------------------------------------------------------- */
/* §4.3 / §4.11.4 — discovery is read-record then PROBE, never an error code  */
/* ------------------------------------------------------------------------- */

/**
 * What one connect-and-handshake attempt produced.
 *
 * **`proof_failed` is deliberately distinct from `unreachable`.** §4.11.3 makes a peer that
 * writes syntactically valid bytes but cannot produce a valid `proof_s` *unresponsive* —
 * *"otherwise an endpoint squatter could answer forever and make election repair
 * unreachable"* — while §4.11.4 adds that *"bytes on a socket are neither proof nor
 * health."* Collapsing the two would either make a squatter immortal or make an ordinary
 * connection refusal look like an attack.
 */
export type ProbeOutcome =
  | { readonly status: 'healthy'; readonly health: HealthObject }
  /** Connected and completed proof, but the supervisor is not serving (starting/draining). */
  | { readonly status: 'not_ready'; readonly health: HealthObject }
  /** Nothing accepted the connection. On Windows this is also what a destroyed pipe looks
   *  like — §4.11.4: the kernel removes it on last handle close, so there is no stale file. */
  | { readonly status: 'unreachable'; readonly detail: string }
  /**
   * The peer answered the §4.4 **capacity refusal** before the handshake began: it is
   * listening and healthy, and cannot take another pre-handshake connection right now.
   *
   * **Distinct from `unreachable`, and the distinction is the whole reason the frame exists.**
   * Accept-then-destroy at the cap reaches this method as a peer close — indistinguishable
   * from a dead endpoint — and `endpoint_unreachable` is a DD-10 repair trigger. A live
   * supervisor at its cap was therefore repair-eligible, and the repair actor could terminate
   * it. See {@link isSupervisorBusy} for the exact-shape rule that keeps this classification
   * out of a squatter's reach.
   */
  | { readonly status: 'busy'; readonly detail: string }
  /**
   * The **connect did not resolve** within its bound, and was abandoned before a handshake
   * could begin. Nothing was learned about the peer at all.
   *
   * **Distinct from `unreachable`, and the distinction is what keeps this out of repair.**
   * §4.4's handshake deadline arms only *after* connect resolves, so before this member a
   * caller could sit inside one connect for as long as the platform's own connect bound —
   * measured at **30,005 ms** on Windows (evidence §b6 §2) — past every foreground budget on
   * `webgpu/fp16` and every scalar budget on CPU/q8 (evidence §b8 §4). The bound that produces
   * this member is `BrokerClient.connectWithin`'s.
   *
   * What the platform reports when it *does* give up is `unreachable`, and that must stay
   * `unreachable`: on Windows the 30,005 ms `ECONNREFUSED` means thirty seconds with no free
   * pipe instance, which is a listener that is not accepting — the DD-10 case §13.5.1 exists
   * to repair (evidence §b6 §1(2)). Abandoning *our own* wait proves nothing of the kind: no
   * instance freed within five seconds is overload or a slow start, not a wedge.
   */
  | { readonly status: 'connect_timeout'; readonly detail: string }
  /** Server possession proof succeeded, then the peer closed or our outbound write failed.
   * A live-peer refusal, never evidence licensing destructive repair. */
  | { readonly status: 'proven_peer_closed'; readonly detail: string }
  /** Answered, but failed the §4.4 possession proof, or violated the handshake schema. */
  | { readonly status: 'proof_failed'; readonly detail: string };

export type ProbeFn = (endpoint: string, token: Uint8Array) => Promise<ProbeOutcome>;

/**
 * Why discovery did not yield a serving supervisor. Each maps to a different next action,
 * which is the whole reason discovery does not return a boolean.
 */
export type DiscoveryFailure =
  /** No generation records — nothing has ever started, or the last one tore down cleanly. */
  | { readonly status: 'no_supervisor' }
  /** Records exist but fail closed (§4.11.5). Not a cold start. */
  | { readonly status: 'records_unusable'; readonly detail: string }
  /** Records read, endpoint did not accept. Auto-start is the §4.3 answer. */
  | { readonly status: 'endpoint_unreachable'; readonly detail: string }
  /**
   * Records read, the endpoint answered the §4.4 capacity refusal. A LIVE peer, at its
   * pre-handshake cap.
   *
   * **Never repair-eligible** (`monitor.ts`'s triage refuses it as `peer_busy`), for the same
   * reason `supervisor_starting` is refused: the peer told us it is working, and terminating
   * a supervisor for being busy is the inverse of what the monitor exists to do. It is
   * retried under §4.7's shared budget below, and treated as *still coming up* by a client
   * inside a post-election bounded wait.
   */
  | { readonly status: 'endpoint_busy'; readonly detail: string }
  /**
   * Records read, and the **connect never resolved** within its bound (see
   * {@link ProbeOutcome}'s `connect_timeout`). Nothing answered, and nothing refused.
   *
   * **Never repair-eligible** (`monitor.ts`'s triage refuses it as `connect_timeout`), and the
   * reason is the inverse of `endpoint_busy`'s. `endpoint_busy` is refused because the peer
   * affirmatively said it is alive; this is refused because *nothing was learned* — a connect
   * we abandoned after five seconds is evidence about our own patience, not about the peer.
   * Terminating a supervisor on it would repair on an absence of evidence, which is precisely
   * what §4.11.3's under-lock sequence exists to prevent.
   *
   * **It must not be folded into `endpoint_unreachable` either**, because that member IS
   * repair-eligible: on Windows the platform's own connect refusal arrives only after thirty
   * seconds with no free instance, which is a listener that is not accepting. Folding the two
   * would make an overloaded-but-healthy supervisor a repair candidate at five seconds
   * (evidence §b6 §1(2), §b7 §8).
   *
   * Retried like a `starting` peer inside §4.7's bounded wait — see
   * `BrokerClient.stillStarting` — because the condition it names is transient by
   * construction: a saturated listener frees instances as its accept loop runs.
   */
  | { readonly status: 'endpoint_connect_timeout'; readonly detail: string }
  /** Closed after server proof; retry on the next call, never repair within this one. */
  | { readonly status: 'proven_peer_closed'; readonly detail: string }
  /** Answered but unproven, after the retry budget was spent. §4.11.3 may now classify it
   *  unresponsive — subject to that section's own final under-lock re-probe. */
  | { readonly status: 'unproven_peer'; readonly detail: string }
  /** Proven and reachable, but not serving. Ordinary unavailability; never repair-eligible. */
  | { readonly status: 'not_ready'; readonly health: HealthObject };

export type DiscoveryResult =
  | { readonly status: 'connected'; readonly health: HealthObject; readonly endpoint: string; readonly reconnectsUsed: number }
  | (DiscoveryFailure & { readonly reconnectsUsed: number });

/**
 * §4.7's retry budget, and the clause an implementer would otherwise get wrong.
 *
 * *"That reread is distinct from but **not additive to** the connect-and-start retry: **one
 * call performs at most one reconnect in total**."*
 *
 * So the budget is **one shared allowance**, not one per cause. Two separate counters would
 * satisfy each sentence individually and permit two reconnects, which is precisely the
 * reading §4.7 wrote that clause to exclude. It is modelled as a single decrementing budget
 * so the shared-ness is structural rather than a rule someone has to remember.
 */
export const MAX_RECONNECTS_PER_CALL = 1;

/**
 * Discovery: read the records, probe by handshake, and spend at most one reconnect.
 *
 * The probe is injected so this logic is testable without a live pipe — the same discipline
 * `failure-record.ts` applies to its ACL verifier, and for the same reason: the decision
 * logic and the platform mechanism fail differently and should be provable apart.
 *
 * **Bind/connect failures are never classified by error code** (§4.11.4). A0 measured that
 * Bun reports named-pipe bind contention as `ERR_INVALID_ARG_TYPE`, so an `EADDRINUSE`
 * branch will not fire, and `ERR_INVALID_ARG_TYPE` is unsafe to substitute because it is a
 * generic Node code that also means a genuinely malformed argument. The discriminator is the
 * probe.
 */
export async function discover(
  runtimeDirectory: string,
  probe: ProbeFn,
  verifyAcl?: AclVerifier,
): Promise<DiscoveryResult> {
  let reconnectsUsed = 0;

  for (;;) {
    const attempt = await withGenerationPair(
      runtimeDirectory,
      async ({ token, endpoint }) => ({ outcome: await probe(endpoint, token), endpoint }),
      verifyAcl,
    );

    if (!attempt.ok) {
      const read = attempt.read;
      if (read.status === 'absent') return { status: 'no_supervisor', reconnectsUsed };

      // A malformed/torn pair may be the observable slice between the token
      // and endpoint atomic replaces. Spend the same one shared §4.7 allowance
      // used by probe retries, then re-read both records fresh. A second bad
      // pair is durable evidence and fails closed as records_unusable.
      if (reconnectsUsed >= MAX_RECONNECTS_PER_CALL) {
        return { status: 'records_unusable', detail: read.detail, reconnectsUsed };
      }
      reconnectsUsed += 1;
      continue;
    }

    const { outcome, endpoint } = attempt.value;

    if (outcome.status === 'healthy') {
      return { status: 'connected', health: outcome.health, endpoint, reconnectsUsed };
    }
    if (outcome.status === 'not_ready') {
      // Proven, reachable, not serving. §4.11.4: a mutually proven responsive endpoint is
      // NOT repaired by a monitor, so this must not fall through to the unproven branch.
      return { status: 'not_ready', health: outcome.health, reconnectsUsed };
    }

    // `unreachable`, `busy`, `connect_timeout` and `proof_failed` all consume the SAME budget
    // (§4.7). `connect_timeout` joins them rather than getting its own allowance for the same
    // reason `busy` does — and the case is stronger here, because its bound is already a wait:
    // a second free allowance would let one call spend two full connect deadlines before
    // reporting anything, which is the stall this member exists to bound.
    //
    // `busy` shares it deliberately rather than getting its own: §4.7 freezes *"one call
    // performs at most one reconnect in total"*, and a second allowance would let a peer that
    // answers `busy` extend one call's connect count — the exact reading that clause excludes.
    // A cap is transient by construction (it clears as pre-handshake connections are admitted
    // or time out), so one re-read plus one reconnect is the proportionate answer; a client
    // that needs longer is inside `awaitStartedSupervisor`'s bounded poll, which treats a busy
    // peer as still coming up.
    // A post-proof refusal can last for the lifetime of another admitted connection.
    // It shares the call's budget, but spends no reconnect merely to meet it again.
    if (outcome.status === 'proven_peer_closed' || reconnectsUsed >= MAX_RECONNECTS_PER_CALL) {
      // **Every member is written out, and the `never` binding is why.** Through Rev 45 this
      // switch ended in a `default` that mapped everything left to `endpoint_unreachable` —
      // which is the most consequential classification in the file, since it is the one DD-10
      // repairs on. A `default` makes *adding* a probe outcome silently repair-eligible: the
      // compiler flags nothing, and the new member inherits a licence to terminate a
      // supervisor. `connect_timeout` is exactly such a member, so the shape is changed with
      // it rather than left for the next one to discover.
      switch (outcome.status) {
        case 'proven_peer_closed':
          return { status: 'proven_peer_closed', detail: outcome.detail, reconnectsUsed };
        case 'proof_failed':
          return { status: 'unproven_peer', detail: outcome.detail, reconnectsUsed };
        case 'busy':
          return { status: 'endpoint_busy', detail: outcome.detail, reconnectsUsed };
        case 'connect_timeout':
          return { status: 'endpoint_connect_timeout', detail: outcome.detail, reconnectsUsed };
        case 'unreachable':
          return { status: 'endpoint_unreachable', detail: outcome.detail, reconnectsUsed };
        default: {
          const exhaustive: never = outcome;
          void exhaustive;
          // Unreachable while the union is exhausted above. Fails CLOSED — a member nobody
          // classified is not handed the repair-eligible status by default.
          return { status: 'records_unusable', detail: 'unclassified probe outcome', reconnectsUsed };
        }
      }
    }
    reconnectsUsed += 1;
    // Loop: the re-read is a FRESH paired read, because an idle-exit or election may have
    // rotated either record between discovery and proof (§4.7). Re-probing the same cached
    // endpoint would defeat the point of reading them again.
  }
}
