/**
 * CP-063 Stage A — broker-private constants.
 *
 * Authored: Partner-Opus 2026-09-02 (CP-063 Rev 32, Stage-A ordering step 4).
 * Frozen by: CP-063 §4.8a, §4.10, §5.2, §7.2a, DD-20.
 *
 * ## PARTIAL at step 4 — what is here, and what is deliberately not yet
 *
 * §7.2a gives this module four jobs. Only the first is needed by `worker.ts`, so only the
 * first is implemented, and the rest are named rather than stubbed:
 *
 *   1. **DONE** — the numeric process value backing the broker-private `terminal_guard`
 *      exit class (§4.8a).
 *   2. Deferred to step 7 — §5.2's provisional queue quantities, which `queue.ts` consumes.
 *   3. Deferred to step 7 — read-only imports of the landed `EMBEDDING_QUERY_TIMEOUT_MS`,
 *      `EMBEDDING_DOCUMENT_TIMEOUT_MS`, `EMBEDDING_MAX_BATCH_SIZE` and
 *      `EMBEDDING_STALL_UNAVAILABLE_MS`, §4.7's affine batch-timeout formula reproduced
 *      because the provider's helper is private, and the derived conservative bound
 *      `max(query, scalar document, batchTimeout(max batch)) + stall` = 126,000 ms.
 *   4. Deferred to step 7 — the pure startup validator requiring the provisional supervisor
 *      custody deadline to be ≥ that bound, and refusing an inverted pair (§9.1 item 15).
 *
 * Writing 2–4 now would put an unexercised validator in the tree ahead of the modules that
 * give it meaning; §9.1 item 15 is mapped to the lifecycle test, which does not exist yet.
 *
 * **Root-barrel omission is deliberate** (§7.2a): `src/index.ts` re-exports `./types.js` and
 * `./constants.js`, so broker values placed there would become public API of the SAMS
 * package. Keeping them here does **not** seal package subpaths — `package.json` declares no
 * `exports` map, `files` list, or `.npmignore` — so "broker-private" means internal contract
 * and organisation at Stage A, not enforced inaccessibility. Phase D must add a package
 * boundary or narrow the claim.
 */

/**
 * The process exit code carrying the broker-private **`terminal_guard`** exit class.
 *
 * §4.8a: when the realm guard reports terminal after a null or all-null provider result, the
 * worker emits no `ok` and no ordinary-null response, stops admission, and exits nonzero
 * under this class. The supervisor maps that exit — and every outstanding request — to
 * `worker_failed`, verifies death, and applies §4.10.
 *
 * **The class is the contract; the number is incidental** (§4.8a). It is pinned here so the
 * supervisor and the tests agree on one value, and it is recorded in the Stage-A evidence
 * alongside the protocol bytes. 70 is chosen to sit clear of 0/1 (ordinary success and
 * ordinary failure) so a terminal exit is never confused with a generic crash.
 *
 * PROVISIONAL, like every Stage-A constant here.
 */
export const EXIT_TERMINAL_GUARD = 70;

/** Ordinary, deliberate worker shutdown — distinct from {@link EXIT_TERMINAL_GUARD} so the
 *  supervisor can tell a clean stop from a terminal-realm stop (§4.11.5's exit classes). */
export const EXIT_WORKER_CLEAN = 0;
