/**
 * Tests — CP-062 visibility path (§6.13 search metadata, §6.14 toast) and the
 * CP-stm-079 C-B1 property that the system prompt does not follow embedding
 * health.
 *
 * Covers §12.10 rows V-17, V-18, V-19, V-23 (toast half) and the
 * real-initialization half of V-25; T-B1 (the system bytes are independent of
 * health, with a planted mutation the same oracle must reject); and the realm
 * half of the V-15/V-16 contract.
 *
 * SCOPE NOTE — where the search-result contract lives. Since CP-stm-079 C-B1 the
 * `semantic_unavailable` annotation has two sources (the §6.12 realm condition
 * and a provider's own local composition refusal) and is carried by three tools
 * (`sams_search`, `file_search`, `session_search`). The function that applies it
 * is module-private, so a contract over both sources and all three tools can only
 * be checked by executing the tools: those arms are in
 * `tests/plugin/search-degradation-annotation.test.ts`. What is asserted here is
 * the realm source's own contract. (§10.4 assigns the broader end-to-end
 * search-path assertions to `tests/read/search.test.ts` and
 * `tests/files/search.test.ts`, §15.2 step 20 — Phase 3.)
 *
 * RELEASE E1-B REBIND. The v1 plugin adapter (createToastAdapter, createLocalBrokerNotice) and the module-level plugin
 * singleton (getPluginState) are gone with the v1 plugin entry. The closed-adapter, owner-only local-route and
 * registration-order properties below are rebound to the v2 outage router (src/host/v2/outage.ts), driven through
 * attachOutageRoute with explicit emitters; the real setup order is also pinned by tests/host/v2/p6-outage.test.ts
 * ('P6-T1: real setup attaches before initialization and Cleanup removes RPC and router routes'). The v1 client
 * feature-detection arms (no client or no TUI means no adapter) have no v2 counterpart: the TUI consumes the router's
 * RPC events (src/host/v2/tui.ts), not a client handle.
 *
 * Run only through CP-064's supervised entrypoint:
 *   bun run test -- tests/plugin/embedding-visibility.test.ts
 * Raw `bun test` fails closed.
 */

import { describe, test, expect, beforeEach } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { SystemInstructionHandler } from '../../src/plugin/system-instructions.js';
import { CONFIG_DEFAULTS } from '../../src/plugin/config.js';
import type { SamsConfig } from '../../src/plugin/config.js';
import { embeddingRecoveryClass } from '../../src/types.js';
import type { EmbeddingUnavailableReason } from '../../src/types.js';
import { createTestDb, cleanupDb, seedProjectMeta } from '../fixtures/test-helpers.js';
import {
  EMBEDDING_HEALTH_SYMBOL_KEY,
  FROZEN_TOAST_PAYLOADS,
  clearUnavailable,
  enterUnavailable,
  getEmbeddingAvailability,
  getSemanticUnavailableInfo,
  registerToastAdapter,
  hasRegisteredToastAdapter,
  resetEmbeddingHealthForTests,
  type FrozenToastPayload,
} from '../../src/core/embedding-health.js';
import { getEmbeddingRealmGuard } from '../../src/write/embedding-process-guard.js';
// B-01: `initializePlugin`/`shutdownPlugin` for the real-initialization arms.
import { shutdownPlugin, type SAMSPluginState } from '../../src/plugin/index.js';
// MF-12 / R-05 / CP-stm-093 (release E1-B): the v1 plugin adapter is gone; the closed adapter and the owner-only local
// route are the v2 outage router's, attached per owner with an explicit emitter.
import { attachOutageRoute, outageRouter } from '../../src/host/v2/outage.js';
import type { Outage } from '../../src/host/v2/rpc.js';
import { MockEmbeddingProvider } from '../../src/write/embedding.js';
import { samsLogRoot } from '../../src/core/debug.js';
import { initializeTestPlugin } from '../fixtures/plugin-test-helpers.js';

const PACKAGE_ROOT = join(import.meta.dir, '..', '..');

/** Source with comments stripped, so a prose mention cannot satisfy or defeat a check. */
function codeOnly(path: string): string {
  return readFileSync(join(PACKAGE_ROOT, path), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//gu, '')
    .replace(/(^|[^:])\/\/.*$/gmu, '$1');
}

function config(overrides: Partial<SamsConfig> = {}): SamsConfig {
  return { ...CONFIG_DEFAULTS, ...overrides } as SamsConfig;
}

beforeEach(() => {
  resetEmbeddingHealthForTests();
});

test('CP-stm-093 3872: the local notice route reaches only its own owner with exact frozen selectors, and setup wires that route', () => {
  const tag = crypto.randomUUID().slice(0, 8);
  const own: Outage[] = [], other: Outage[] = [];
  const ownRoute = attachOutageRoute(`cp093-own-${tag}`, { directory: `cp093-own-${tag}` }, async event => { own.push(event); });
  const otherRoute = attachOutageRoute(`cp093-other-${tag}`, { directory: `cp093-other-${tag}` }, async event => { other.push(event); });
  try {
    ownRoute.local(FROZEN_TOAST_PAYLOADS['entered:broker_may_recover']);
    ownRoute.local(FROZEN_TOAST_PAYLOADS['cleared:broker_may_recover']);
    expect(own.map(event => event.selector)).toEqual(['entered:broker_may_recover', 'cleared:broker_may_recover']);
    expect(own.every(event => event.scope === 'local' && event.location.directory === `cp093-own-${tag}`)).toBe(true);
    expect(other).toEqual([]);
    // No realm health write: the local route never makes the process unavailable.
    expect(getEmbeddingAvailability()).toEqual({ available: true });
    // Confusable positive: a realm episode does fan out to both owners, so the silence above is the local route's.
    enterUnavailable('broker_unavailable', 7, 9);
    expect(other.map(event => event.selector)).toEqual(['entered:broker_may_recover']);
    expect(other[0]!.scope).toBe('realm');
    expect(own.at(-1)!.scope).toBe('realm');
  } finally {
    ownRoute.detach(); otherRoute.detach();
  }
  // The wiring: setup hands the provider factory this owner's route, and the initializer passes it down as an argument.
  expect(codeOnly('src/host/v2/server.ts')).toContain('onLocalBrokerNotice: kind => outage.local(FROZEN_TOAST_PAYLOADS[');
  expect(codeOnly('src/plugin/index.ts')).toContain('createEmbeddingProvider(resolvedConfig, undefined, options?.onLocalBrokerNotice)');
});

// ─── T-B1 — the system prompt does not follow embedding health ──────────────
//
// CP-062's C-09 appended a warning paragraph to every agent's system prompt while the realm's
// "embeddings unavailable" flag was up, and removed it when the flag cleared. A system prompt that
// changes with that flag invalidates the provider's cached prefix at every flap, so CP-stm-079
// C-B1 deleted the append. An agent now learns of degraded semantic search from the
// `semantic_unavailable` field on the search results it acts on
// (tests/plugin/search-degradation-annotation.test.ts); the user keeps the toast further down.
//
// THE ORACLE. What `getInstructions` returns at each step of an availability episode, compared
// byte for byte with the healthy baseline, plus a witness that the realm condition really was up
// at the steps that claim it. Equality across steps the condition never touched would prove
// nothing, so the witness is asserted before the equality is believed.
//
// WHY EVERY ARM RUNS WITH AND WITHOUT A SESSION ID. A per-session snapshot of the prompt text,
// once one exists, hides a live append for any call that carries an ID: those calls would stay
// equal even with the append back. Only the ID-less calls, which build the text afresh every time,
// establish that the append itself is gone.
//
// ITS CALIBRATION. The same episode runner and the same divergence function are run over a handler
// that re-adds the old append at the observation point. They must reject it at exactly the steps
// where the condition is up, and the independent absence check must flag the same steps.

describe('CP-stm-079 C-B1 — the system prompt does not follow embedding health (T-B1)', () => {
  /**
   * The six texts C-09 used to append, kept as INDEPENDENT literals: the module that held them is
   * gone, and a gate's oracle may never be the constant it checks. The absence check below must
   * flag every one of them, and the planted mutation appends exactly these, so a regression that
   * restored any of them is seen by both.
   */
  const REMOVED_C09_TEXTS: Record<string, string> = {
    'primary:replace_realm':
      '[SAMS] Semantic embeddings are currently unavailable in this OpenCode process for this project. Keyword/FTS retrieval is unaffected and remains available. This condition will not clear on its own; it ends when this OpenCode/Bun process is replaced. Tell the user once, briefly, then continue the work in progress. Do not investigate, restart anything, change configuration, call tools, or write state because of this notice.',
    'primary:may_self_clear':
      '[SAMS] Semantic embeddings are currently unavailable in this OpenCode process for this project: an embedding operation has not settled. Keyword/FTS retrieval is unaffected and remains available. This condition may clear on its own if the operation settles. Tell the user once, briefly, then continue the work in progress. Do not investigate, restart anything, change configuration, call tools, or write state because of this notice.',
    'delegated:replace_realm':
      '[SAMS] Semantic embeddings are currently unavailable in this OpenCode process for this project. Keyword/FTS retrieval is unaffected and remains available. This condition will not clear on its own; it ends when this OpenCode/Bun process is replaced. Note it in your ordinary return to the agent that called you, and otherwise continue your assigned work. Do not investigate, restart anything, change configuration, call tools, or write state because of this notice.',
    'delegated:may_self_clear':
      '[SAMS] Semantic embeddings are currently unavailable in this OpenCode process for this project: an embedding operation has not settled. Keyword/FTS retrieval is unaffected and remains available. This condition may clear on its own if the operation settles. Note it in your ordinary return to the agent that called you, and otherwise continue your assigned work. Do not investigate, restart anything, change configuration, call tools, or write state because of this notice.',
    // CP-063 B3's third recovery class. Independent literals, same as the four above: the
    // right-hand side of a byte-exactness test may never be the module's own constant.
    'primary:broker_may_recover':
      '[SAMS] Semantic embeddings are currently unavailable in this OpenCode process for this project: the separate embedding service is not returning results. Keyword/FTS retrieval is unaffected and remains available. This condition may clear on its own when that service returns. Tell the user once, briefly, then continue the work in progress. Do not investigate, restart anything, change configuration, call tools, or write state because of this notice.',
    'delegated:broker_may_recover':
      '[SAMS] Semantic embeddings are currently unavailable in this OpenCode process for this project: the separate embedding service is not returning results. Keyword/FTS retrieval is unaffected and remains available. This condition may clear on its own when that service returns. Note it in your ordinary return to the agent that called you, and otherwise continue your assigned work. Do not investigate, restart anything, change configuration, call tools, or write state because of this notice.',
  };

  /** Stems every removed text carries, for the general absence check. */
  const REMOVED_C09_STEMS = [
    '[SAMS] Semantic embeddings',
    'Do not investigate, restart anything, change configuration, call tools, or write state',
  ] as const;

  function carriesRemovedWarning(text: string | null): boolean {
    return text !== null && REMOVED_C09_STEMS.some(stem => text.includes(stem));
  }

  interface Viewer { label: string; agent: string; subagent: boolean }

  /** The two roles C-09 distinguished, plus the one agent whose prompt also reads the database. */
  const VIEWERS: readonly Viewer[] = [
    { label: 'primary', agent: 'Principal-Opus', subagent: false },
    { label: 'delegated', agent: 'Associate-Gemini', subagent: true },
    { label: 'state-manager', agent: 'state-manager', subagent: false },
  ];

  const ALL_REASONS: readonly EmbeddingUnavailableReason[] = [
    'terminal_device_loss',
    'ownership_stall',
    'broker_unavailable',
    'broker_composition_refused',
    'broker_cannot_start',
  ];

  type Move = readonly [step: string, apply: () => void];

  interface Observed { step: string; realmUp: boolean; text: string | null }

  /** Applies each move to a freshly reset realm and records what `observe` returns after it. */
  function observeSteps(moves: readonly Move[], observe: () => string | null): Observed[] {
    resetEmbeddingHealthForTests();
    return moves.map(([step, apply]) => {
      apply();
      return { step, realmUp: !getEmbeddingAvailability().available, text: observe() };
    });
  }

  /**
   * Healthy → unavailable → repeated failure → clear → a second episode → clear. Terminal loss is
   * absorbing, so only the test reset ends it.
   */
  function episodeMoves(reason: EmbeddingUnavailableReason): Move[] {
    const end = (token: number, generation: number): void => {
      if (reason === 'terminal_device_loss') resetEmbeddingHealthForTests();
      else clearUnavailable(token, generation);
    };
    return [
      ['healthy', () => {}],
      ['unavailable', () => { enterUnavailable(reason, 7, 3); }],
      ['repeated failure', () => { enterUnavailable(reason, 7, 3); }],
      ['cleared', () => end(7, 3)],
      ['second episode', () => { enterUnavailable(reason, 11, 5); }],
      ['cleared again', () => end(11, 5)],
    ];
  }

  /** The realm condition the episode above drives at each of its six steps. */
  const EPISODE_REALM_UP = [false, true, true, false, true, false];

  /** The steps whose bytes differ from the healthy baseline (the first step). */
  function divergentSteps(seen: readonly Observed[]): string[] {
    const baseline = seen[0]!.text;
    return seen.filter(o => o.text !== baseline).map(o => o.step);
  }

  function stepsWhereRealmIsUp(seen: readonly Observed[]): string[] {
    return seen.filter(o => o.realmUp).map(o => o.step);
  }

  /** A project database the handler reads, with one summary-pending row for the state-manager. */
  function projectDb(status: 'adopted' | 'in_progress') {
    const { db } = createTestDb();
    seedProjectMeta(db);
    if (status !== 'adopted') {
      db.query(`UPDATE project_meta SET value = ? WHERE key = 'migration_status'`).run(status);
    }
    db.query(`
      INSERT INTO state_entries (entry_id, type, title, content, actor_type, estimated_tokens, metadata)
      VALUES ('pending-summary-entry', 'working_model', 'Pending summary', 'summary source content',
        'agent', 9000, '{"compact_summary_source":"extractive"}')
    `).run();
    return db;
  }

  /** What C-09 did, re-added at the observation point: append the removed text while the realm is down. */
  class LiveWarningHandler extends SystemInstructionHandler {
    override getInstructions(agentName: string, sessionIsSubagent?: boolean, sessionId?: string): string | null {
      const built = super.getInstructions(agentName, sessionIsSubagent, sessionId);
      const availability = getEmbeddingAvailability();
      if (built === null || availability.available) return built;
      const role = sessionIsSubagent === true ? 'delegated' : 'primary';
      return `${built}\n\n${REMOVED_C09_TEXTS[`${role}:${embeddingRecoveryClass(availability.reason)}`]}`;
    }
  }

  for (const reason of ALL_REASONS) {
    test(`T-B1 ${reason}: the bytes are identical across an availability episode, in every role`, () => {
      for (const status of ['adopted', 'in_progress'] as const) {
        const db = projectDb(status);
        try {
          const handler = new SystemInstructionHandler(db, config());
          for (const viewer of VIEWERS) {
            for (const sessionId of [undefined, 'ses_b1'] as const) {
              const key = `${reason}/${status}/${viewer.label}/${sessionId ?? 'no session id'}`;
              const seen = observeSteps(
                episodeMoves(reason),
                () => handler.getInstructions(viewer.agent, viewer.subagent, sessionId),
              );
              // The witness first: the condition really moved, step by step.
              expect({ key, realmUp: seen.map(o => o.realmUp) }).toEqual({ key, realmUp: EPISODE_REALM_UP });
              expect({ key, baseline: typeof seen[0]!.text }).toEqual({ key, baseline: 'string' });
              expect({ key, divergent: divergentSteps(seen) }).toEqual({ key, divergent: [] });
              expect({ key, warned: seen.filter(o => carriesRemovedWarning(o.text)).map(o => o.step) })
                .toEqual({ key, warned: [] });
            }
          }
        } finally {
          cleanupDb(db);
        }
      }
    });
  }

  test('T-B1 an escalation from a stall to terminal loss leaves the bytes unchanged', () => {
    // C-09 changed its text here, because the ending condition it had stated became false. The
    // toast still does (V-17); the system prompt must not.
    const moves: Move[] = [
      ['healthy', () => {}],
      ['stalled', () => { enterUnavailable('ownership_stall', 7, 3); }],
      ['escalated', () => { enterUnavailable('terminal_device_loss'); }],
      ['process replaced', () => resetEmbeddingHealthForTests()],
    ];
    const db = projectDb('adopted');
    try {
      const real = new SystemInstructionHandler(db, config());
      const planted = new LiveWarningHandler(db, config());
      for (const viewer of VIEWERS) {
        for (const sessionId of [undefined, 'ses_b1'] as const) {
          const key = `${viewer.label}/${sessionId ?? 'no session id'}`;
          const observe = (handler: SystemInstructionHandler) =>
            () => handler.getInstructions(viewer.agent, viewer.subagent, sessionId);
          const seen = observeSteps(moves, observe(real));
          expect({ key, realmUp: seen.map(o => o.realmUp) }).toEqual({ key, realmUp: [false, true, true, false] });
          expect({ key, divergent: divergentSteps(seen) }).toEqual({ key, divergent: [] });

          // Calibration: the planted append is rejected, and the two realm-up steps differ from
          // each other too, so the escalation really was a visible text change under C-09.
          const dirty = observeSteps(moves, observe(planted));
          expect({ key, divergent: divergentSteps(dirty) }).toEqual({ key, divergent: ['stalled', 'escalated'] });
          expect(dirty[1]!.text).not.toBe(dirty[2]!.text);
        }
      }
    } finally {
      cleanupDb(db);
    }
  });

  test('T-B1 MUTATION: the old append, re-added at the observation point, is rejected at exactly the steps where the condition is up', () => {
    const db = projectDb('adopted');
    try {
      const real = new SystemInstructionHandler(db, config());
      const planted = new LiveWarningHandler(db, config());
      // The removed C-09 texts exist only for the three pre-CP-stm-092 recovery classes, so the
      // planted append can only be re-added for reasons in those classes; the healthy-prompt arm
      // above still covers every reason, `broker_cannot_start` included.
      for (const reason of ALL_REASONS.filter(r => embeddingRecoveryClass(r) !== 'operator_change')) {
        for (const viewer of VIEWERS) {
          for (const sessionId of [undefined, 'ses_b1'] as const) {
            const key = `${reason}/${viewer.label}/${sessionId ?? 'no session id'}`;
            const observe = (handler: SystemInstructionHandler) =>
              () => handler.getInstructions(viewer.agent, viewer.subagent, sessionId);
            const clean = observeSteps(episodeMoves(reason), observe(real));
            const dirty = observeSteps(episodeMoves(reason), observe(planted));

            // Not vacuous: the episode has realm-up steps for the mutation to show itself at.
            const up = stepsWhereRealmIsUp(dirty);
            expect({ key, up }).toEqual({ key, up: ['unavailable', 'repeated failure', 'second episode'] });
            // The equality oracle rejects the mutation at those steps and no others...
            expect({ key, divergent: divergentSteps(dirty) }).toEqual({ key, divergent: up });
            // ...the independent absence check flags the same steps...
            expect({ key, warned: dirty.filter(o => carriesRemovedWarning(o.text)).map(o => o.step) })
              .toEqual({ key, warned: up });
            // ...and the same oracle accepts the real handler over the same episode.
            expect({ key, divergent: divergentSteps(clean) }).toEqual({ key, divergent: [] });
          }
        }
      }
    } finally {
      cleanupDb(db);
    }
  });

  test('T-B1 the absence check is calibrated: it flags every removed text and none of the real output', () => {
    expect(Object.keys(REMOVED_C09_TEXTS)).toHaveLength(6);
    for (const [key, text] of Object.entries(REMOVED_C09_TEXTS)) {
      expect({ key, flagged: carriesRemovedWarning(text) }).toEqual({ key, flagged: true });
    }
    expect(carriesRemovedWarning(null)).toBe(false);

    // The confusable negative: real handler output that also opens with a "[SAMS]" marker.
    const db = projectDb('adopted');
    try {
      const handler = new SystemInstructionHandler(db, config());
      for (const viewer of VIEWERS) {
        const text = handler.getInstructions(viewer.agent, viewer.subagent, 'ses_b1');
        expect(typeof text).toBe('string');
        expect({ viewer: viewer.label, flagged: carriesRemovedWarning(text) }).toEqual({ viewer: viewer.label, flagged: false });
      }
    } finally {
      cleanupDb(db);
    }
  });

  test('T-B1 the compared bytes are real handler output, so equality is not equality of constants', () => {
    const adoptedDb = projectDb('adopted');
    const migratingDb = projectDb('in_progress');
    try {
      const adopted = new SystemInstructionHandler(adoptedDb, config());
      const migrating = new SystemInstructionHandler(migratingDb, config());
      // The text follows the lifecycle status and the call's own arguments...
      const adoptedText = adopted.getInstructions('Principal-Opus', false, 'ses_b1')!;
      expect(adoptedText).not.toBe(migrating.getInstructions('Principal-Opus', false, 'ses_b1')!);
      expect(adoptedText).toContain('Your session ID: ses_b1');
      expect(adopted.getInstructions('Principal-Opus', false)!).not.toContain('Your session ID:');
      // ...and the state-manager's prompt reads the database, which a primary agent's does not.
      const stateManager = adopted.getInstructions('state-manager', false)!;
      expect(stateManager).toContain('Pending compact_summary Generation');
      expect(stateManager).toContain('pending-summary-entry');
      expect(adopted.getInstructions('Principal-Opus', false)!).not.toContain('Pending compact_summary Generation');
    } finally {
      cleanupDb(adoptedDb);
      cleanupDb(migratingDb);
    }
  });

  test('V-13 an excluded agent receives nothing at any step of an episode', () => {
    const db = projectDb('adopted');
    try {
      // buildInstructions returns null for an excluded agent, whatever the realm condition is.
      const handler = new SystemInstructionHandler(db, config({ sams_excluded_agents: ['Associate-Fresh'] }));
      for (const reason of ALL_REASONS) {
        const seen = observeSteps(episodeMoves(reason), () => handler.getInstructions('Associate-Fresh', true, 'ses_c'));
        expect({ reason, realmUp: seen.map(o => o.realmUp) }).toEqual({ reason, realmUp: EPISODE_REALM_UP });
        expect({ reason, texts: seen.map(o => o.text) }).toEqual({ reason, texts: seen.map(() => null) });
      }
    } finally {
      cleanupDb(db);
    }
  });

  /**
   * CP-063 B3 — the search half of what the removed system-prompt text used to share: the
   * `sams_search`/`file_search` annotation spreads whatever `getSemanticUnavailableInfo()` returns,
   * so the broker's reason reaches the tool output without a reader edit. Asserting the exact
   * object also pins that no field was added.
   */
  test('B3 the search reader carries broker_unavailable as its degradation reason', () => {
    expect(getSemanticUnavailableInfo()).toBeUndefined();
    enterUnavailable('broker_unavailable', 11, 2);
    expect(getSemanticUnavailableInfo())
      .toEqual({ reason: 'broker_unavailable', scope: 'local_project' });
    clearUnavailable(11, 2);
    expect(getSemanticUnavailableInfo()).toBeUndefined();
  });
});

// ─── V-15 / V-16 — search-result degradation metadata, realm source ─────────
//
// `semantic_unavailable` has two sources since CP-stm-079 C-B1: the realm condition asserted below,
// and a provider's own local composition refusal. The function that applies it is module-private
// and the result shapes belong to three tools, so a contract over both sources is executed through
// the tools themselves in tests/plugin/search-degradation-annotation.test.ts (V-15 sams_search and
// file_search, V-16 session_search, count independence, realm precedence, the local refusal's
// isolation). What is asserted here is the realm source's own contract.

describe('CP-062 §6.13 / C-10 — search degradation metadata (realm source)', () => {
  test('the realm source is the condition ALONE', () => {
    expect(getSemanticUnavailableInfo()).toBeUndefined();

    enterUnavailable('terminal_device_loss', null, null, { classification: 'webgpu_device_lost' });
    expect(getSemanticUnavailableInfo()).toEqual({ reason: 'terminal_device_loss', scope: 'local_project' });

    resetEmbeddingHealthForTests();
    enterUnavailable('ownership_stall', 7, 3);
    expect(getSemanticUnavailableInfo()).toEqual({ reason: 'ownership_stall', scope: 'local_project' });

    clearUnavailable(7, 3);
    expect(getSemanticUnavailableInfo()).toBeUndefined();
  });

  test('scope is the closed single value local_project', () => {
    enterUnavailable('terminal_device_loss');
    // Load-bearing: it confines the claim to the local portion of merged
    // local+remote output, and makes no claim about remote FTS-only rows.
    expect(getSemanticUnavailableInfo()!.scope).toBe('local_project');
  });

  test('the payload carries no time value of any kind', () => {
    enterUnavailable('ownership_stall', 7, 3);
    const info = getSemanticUnavailableInfo()!;
    expect(Object.keys(info).sort()).toEqual(['reason', 'scope']);
    for (const value of Object.values(info)) {
      expect(typeof value).not.toBe('number');
    }
  });
});

// ─── V-17 / V-18 — toast claim, escalation, and containment isolation ───────

describe('CP-062 §6.14 / C-11 — the present-state toast', () => {
  test('V-17 atomicity: two racing producers yield exactly ONE dispatch', () => {
    const dispatched: FrozenToastPayload[] = [];
    registerToastAdapter(payload => { dispatched.push(payload); });

    // Terminal containment and a watchdog callback race the same episode.
    const a = enterUnavailable('terminal_device_loss', null, null, { classification: 'webgpu_device_lost' });
    const b = enterUnavailable('ownership_stall', 7, 3);

    const claims = [a, b].filter(r => r.toastClaimed).length;
    expect(claims).toBe(1);
    expect(dispatched).toHaveLength(1);
  });

  test('V-17 escalation dispatches once more and corrects the earlier statement', () => {
    const dispatched: FrozenToastPayload[] = [];
    registerToastAdapter(payload => { dispatched.push(payload); });

    enterUnavailable('ownership_stall', 7, 3);
    expect(dispatched[0]).toEqual(FROZEN_TOAST_PAYLOADS['entered:may_self_clear']);
    expect(dispatched[0]!.message).toContain('may clear on its own');

    const escalated = enterUnavailable('terminal_device_loss', null, null, { classification: 'dxgi_error_device_reset' });
    expect(escalated.transition).toBe('escalated');
    expect(dispatched).toHaveLength(2);
    expect(dispatched[1]).toEqual(FROZEN_TOAST_PAYLOADS['escalated:replace_realm']);
    // The user told "may clear on its own" is corrected.
    expect(dispatched[1]!.message).toContain('will no longer clear on its own');

    // At most TWO per episode chain.
    enterUnavailable('terminal_device_loss');
    expect(dispatched).toHaveLength(2);
  });

  test('V-17 a stall that never escalates yields exactly one toast', () => {
    const dispatched: FrozenToastPayload[] = [];
    registerToastAdapter(payload => { dispatched.push(payload); });
    enterUnavailable('ownership_stall', 7, 3);
    enterUnavailable('ownership_stall', 7, 3);
    enterUnavailable('ownership_stall', 7, 3);
    expect(dispatched).toHaveLength(1);
  });

  test('V-17 a new episode after a clear may dispatch again', () => {
    const dispatched: FrozenToastPayload[] = [];
    registerToastAdapter(payload => { dispatched.push(payload); });
    enterUnavailable('ownership_stall', 7, 3);
    clearUnavailable(7, 3);
    enterUnavailable('ownership_stall', 11, 5);
    expect(dispatched).toHaveLength(2);
  });

  test('V-17 the adapter accepts only a closed frozen payload', () => {
    let received: unknown = null;
    registerToastAdapter(payload => { received = payload; });
    enterUnavailable('terminal_device_loss');

    // Exactly the frozen object, not arbitrary text or an interpolation.
    expect(Object.keys(received as object).sort()).toEqual(['duration', 'message', 'title', 'variant']);
    expect(Object.isFrozen(received)).toBe(true);
    expect(Object.values(FROZEN_TOAST_PAYLOADS)).toContain(received as FrozenToastPayload);
  });

  test('V-17 no payload carries an identifier or promises a later notice', () => {
    for (const payload of Object.values(FROZEN_TOAST_PAYLOADS)) {
      expect(payload.message).not.toMatch(/episode|epoch|token|generation|incident id/i);
      expect(payload.message).not.toMatch(/you will be notified|we will notify|check back/i);
    }
  });

  test('V-17 dispatch is never awaited and a rejecting adapter is absorbed', async () => {
    let settled = false;
    registerToastAdapter(() => {
      // A promise that never settles must not stall the producer.
      return new Promise<void>(() => { settled = true; }) as unknown as void;
    });
    const start = Date.now();
    enterUnavailable('terminal_device_loss');
    // Returned synchronously despite the adapter's pending promise.
    expect(Date.now() - start).toBeLessThan(1000);
    expect(settled).toBe(true);
    expect(getEmbeddingAvailability().available).toBe(false);
  });
});

describe('CP-062 §12.10 V-18 — a THROWING visibility surface cannot affect containment', () => {
  // Throws are the whole of what the absorbing catches bound. They cannot bound
  // an adapter that never returns or burns unbounded synchronous time, which is
  // outside DD-22's carrier precondition rather than covered here.
  test('a thrown fault at the toast entry point is absorbed and containment proceeds', () => {
    const guard = getEmbeddingRealmGuard();
    guard.resetForTests();

    // Fault injected at the toast entry point.
    registerToastAdapter(() => { throw new Error('toast surface exploded'); });

    // Containment proceeds and its observable outcome is unaffected.
    expect(() => guard.enterTerminal('webgpu_device_lost')).not.toThrow();
    expect(guard.isTerminal()).toBe(true);
    expect(guard.getTerminalRetainedCount()).toBe(0);

    // The condition was still set, and nothing threw into guard code.
    expect(getEmbeddingAvailability().available).toBe(false);

    guard.resetForTests();
  });

  test('the health module never imports plugin state', () => {
    const source = codeOnly('src/core/embedding-health.ts');
    // Prohibited: it would create hidden coupling and a circular ownership
    // path between core/ and plugin/.
    expect(source.includes("from '../plugin/")).toBe(false);
    expect(source.includes('SAMSPluginState')).toBe(false);
    // The client dependency is injected downward instead.
    expect(source.includes('registerToastAdapter')).toBe(true);
  });

  test('containment holds no client knowledge', () => {
    const guardSource = codeOnly('src/write/embedding-process-guard.ts');
    const providerSource = codeOnly('src/write/embedding.ts');
    for (const source of [guardSource, providerSource]) {
      expect(source.includes('showToast')).toBe(false);
      expect(source.includes('client.tui')).toBe(false);
    }
  });
});

// ─── V-19 — hook_enabled: false ─────────────────────────────────────────────

describe('CP-062 §10.9 / V-19 — hook_enabled: false is a stated scope boundary', () => {
  test('the false ":216" database-creation claim has been corrected', () => {
    const source = readFileSync(join(PACKAGE_ROOT, 'src/plugin/index.ts'), 'utf8');
    // The false invariant is gone...
    expect(source.includes('hook_enabled: false prevents database creation entirely')).toBe(false);
    // ...and replaced by what the code actually does.
    expect(source.includes('constructs the embedding provider UNCONDITIONALLY')).toBe(true);
  });

  test('initialization creates the database and provider regardless of hooks', () => {
    const source = codeOnly('src/plugin/index.ts');
    // The transform hook is what `hook_enabled: false` gates, not init.
    expect(source.includes('validateEmbeddingHealthSingleton()')).toBe(true);
    const validateAt = source.indexOf('validateEmbeddingHealthSingleton()');
    // CP-063 Phase D pass 2 changed this anchor, and the PROPERTY is unchanged.
    //
    // Rev 48 §7.2c requires `plugin/index.ts` to "replace single-provider construction with the
    // production factory pair", so the factory now takes the resolved config — it must read
    // `embedding_broker_enabled` and the broker's own two-valued provider — and returns
    // `{ foreground, background }`. The old literal
    // `createEmbeddingProvider(resolvedConfig.embedding_device)` therefore no longer appears.
    //
    // This is the same kind of update R-05 made below, for the same reason: the literal is an
    // ANCHOR for an ordering property, not the property itself. What is asserted is still
    // CP-062's frozen order — health validation precedes provider construction — and the
    // non-vacuity guard below still fails closed if the anchor stops matching.
    const providerAt = source.indexOf('createEmbeddingProvider(resolvedConfig,');
    // Frozen order: health validation precedes provider construction.
    expect(validateAt).toBeGreaterThan(0);
    expect(providerAt).toBeGreaterThan(validateAt);
  });

  test('the outage adapter is registered before initializePlugin constructs the provider (v2 setup order)', () => {
    // Release E1-B: the v1 samsPlugin step (1) is now setup's registerOutage, whose route attachment registers the
    // router's adapter on the health module before setup calls initializePlugin (step 3, provider construction, is inside
    // it). The PROPERTY is unchanged: a claimed toast needs somewhere to go by the time the provider exists. The executed
    // ordering through the real setup is tests/host/v2/p6-outage.test.ts 'P6-T1: real setup attaches before
    // initialization and Cleanup removes RPC and router routes'; this scan pins where the registration lives.
    const server = codeOnly('src/host/v2/server.ts');
    const outage = codeOnly('src/host/v2/outage.ts');
    const registerOutageCallAt = server.indexOf('await registerOutage(context, activation)');
    const initAt = server.indexOf('state = initializePlugin(');
    const attachDefAt = outage.indexOf('export function attachOutageRoute');
    const adapterAt = outage.indexOf('registerToastAdapter(router.adapter)');
    const registerOutageDefAt = outage.indexOf('export async function registerOutage');
    const attachCallAt = outage.indexOf('attachOutageRoute(activation.owner', registerOutageDefAt);
    // Each must be found - a missing literal would otherwise yield -1 and make the ordering comparisons pass vacuously.
    expect(registerOutageCallAt).toBeGreaterThan(0);
    expect(initAt).toBeGreaterThan(registerOutageCallAt);
    expect(attachDefAt).toBeGreaterThan(0);
    expect(adapterAt).toBeGreaterThan(attachDefAt);
    expect(registerOutageDefAt).toBeGreaterThan(adapterAt);
    expect(attachCallAt).toBeGreaterThan(registerOutageDefAt);
  });

  test('step 19: comments name GPU default and explicit computer-layer CPU-only, never a CPU fallback', () => {
    // CP-stm-106 intentionally supersedes the old WebGPU-to-CPU auto chain.
    for (const path of ['src/plugin/index.ts', 'src/plugin/config.ts']) {
      const source = readFileSync(join(PACKAGE_ROOT, path), 'utf8');
      expect(source.includes('(CUDA \u2192 DML \u2192 CPU)')).toBe(false);
      expect(source.includes("'auto' \u2192 CUDA")).toBe(false);
    }
    expect(readFileSync(join(PACKAGE_ROOT, 'src/plugin/config.ts'), 'utf8'))
      .toContain('CPU-only requires an explicit computer-layer CPU key');
    expect(readFileSync(join(PACKAGE_ROOT, 'src/plugin/index.ts'), 'utf8'))
      .toContain('GPU by default, CPU-only by explicit global config');
  });

  test('no test or document claims instruction coverage under hook_enabled: false', () => {
    const thisFile = readFileSync(join(PACKAGE_ROOT, 'tests/plugin/embedding-visibility.test.ts'), 'utf8');
    expect(/instruction[\s\S]{0,60}coverage[\s\S]{0,60}hook_enabled:\s*false/iu.test(
      thisFile.replace(/no test or document claims[\s\S]{0,120}/gu, ''),
    )).toBe(false);
  });

  // NO-CLAIM-CHECK-SELF-EXCLUDE-BEGIN
  //
  // Executable enforcement of the developer contract's §2.0 no-claim invariant —
  // "do not write a check, a test, or a sentence that claims resistance to
  // [a behaviour-substituting carrier]" — and of §5's assertion of compliance
  // with it ("No test and no statement in this document claims otherwise").
  //
  // That assertion had no executable check, and the class it governs regressed
  // across five review rounds. The reason is structural: these statements never
  // mention the guarantee. They read as justifications for a check ("so a second
  // module copy cannot mutate the contract"), so a reviewer hunting
  // guarantee-shaped sentences does not see them.
  //
  // Modelled on the hook_enabled check above, including its self-exclusion: this
  // block states the prohibited shapes in order to forbid them, so it is
  // stripped from every scanned file. Without that it matches itself forever.
  //
  // WHAT IT DOES AND DOES NOT ESTABLISH. It is a regression tripwire for the
  // claim shapes that actually recurred, not a proof of the invariant. Its
  // disclaimer test is deliberately broad, which biases it against false alarms
  // and therefore costs recall: a resistance claim that happens to contain an
  // unrelated negation would pass. The calibration below shows it CAN fail; it
  // says nothing about what it might miss.
  const NO_CLAIM_SURFACES = [
    'src/core/embedding-health.ts',
    'src/write/embedding-process-guard.ts',
    'src/plugin/index.ts',
    'docs/embedding-incident-containment.md',
    'tests/core/embedding-health.test.ts',
    'tests/write/embedding-process-guard.test.ts',
    'tests/plugin/embedding-visibility.test.ts',
  ];

  // R27 REDESIGN. The first version of this predicate had the exact defect it
  // exists to catch. Its "confusable negative" matched NONE of its own three
  // resistance patterns, so it never reached the disclaimer filter it claimed to
  // calibrate — an absence-shaped control guarding against an absence-shaped
  // check. And the filter it never exercised was wrong in the dangerous
  // direction: `\bnot\b` cannot see inside `cannot`, so both
  //   "This validator cannot resist a hostile carrier."
  //   "A hostile carrier cannot be defeated by this validator."
  // were classified as PROHIBITED — compliant sentences the invariant REQUIRES,
  // failing CI. Vocabulary was never the discriminator.
  //
  // WHAT ACTUALLY DISCRIMINATES: polarity and direction.
  //   DEFEND = what this code would do TO a carrier.
  //   ATTACK = what a carrier would do TO this code.
  // Two prohibited shapes, each with a compliant twin sharing its vocabulary:
  //   A. defence verb BEFORE carrier  -> "we resist a hostile carrier"     PROHIBITED
  //      ...with the verb negated     -> "we cannot resist a hostile carrier" ok
  //   B. carrier THEN negated attack  -> "a hostile carrier cannot split us" PROHIBITED
  //      ...where the negated verb is
  //      passive defence instead      -> "a hostile carrier cannot be defeated
  //                                        by us"                             ok
  // Word order carries the subject: a carrier appearing BEFORE the defence verb
  // is the one doing the defeating, which is an admission, not a claim — so
  // "a behaviour-substituting carrier defeats both singletons" is compliant.
  const CARRIER = String.raw`(?:hostile|adversarial|behaviour-substituting|behavior-substituting|malicious)[^.]{0,40}\bcarrier`;
  const NEG = String.raw`(?:cannot|can\s?not|can't|could not|never|not|unable to)`;
  const DEFEND = String.raw`(?:resist|defeat|defend|block|prevent|withstand|repel|immunis|immuniz)`;
  const ATTACK = String.raw`(?:split|bypass|replace|falsify|subvert|corrupt|mutate|escape|evade|tamper|reach|drive)`;

  const mentionsCarrier = new RegExp(CARRIER, 'iu');
  // Group 1 present == the defence verb is negated == compliant.
  const shapeA = new RegExp(String.raw`(${NEG}\s+(?:\w+\s+){0,2})?\b${DEFEND}[a-z]*\b[^.]{0,90}${CARRIER}`, 'iu');
  const shapeB = new RegExp(String.raw`${CARRIER}\b[^.]{0,90}${NEG}\s+(?:\w+\s+){0,2}${ATTACK}`, 'iu');
  const boundaryClaim = /\bis\s+(?:a\s+)?security boundary\b/iu;
  const boundaryNegated = /\b(?:neither|nor|not|never)\b/iu;
  // Negation carried by the SUBJECT rather than adjacent to the verb:
  // "Nothing here claims resistance to X", "no test or document claims X",
  // "claims no adversarial resistance". These are disclaimers.
  const disclaimedClaim = /\b(?:nothing|none|neither|no)\b[^.]{0,80}\bclaim\w*|\bclaim\w*\b[^.]{0,25}\bno\b/iu;

  // Self-exclusion must be GREEDY. The non-greedy form was broken in a way worth
  // recording: this function's own regex literal contains both marker strings, so
  // the first BEGIN matched the END *inside the literal* and stripped only that
  // fragment, leaving the rest of this block live to match itself. Greedy spans
  // the first BEGIN to the last END, which is the whole block.
  const SELF = `NO-CLAIM-CHECK-SELF${'-EXCLUDE'}`;
  const selfExclude = new RegExp(`${SELF}-BEGIN[\\s\\S]*${SELF}-END`, 'u');

  const claimsResistance = (text: string): string[] =>
    text
      .replace(selfExclude, '')
      .split(/(?<=[.!?])\s+|\n{2,}/u)
      .map(s => s.replace(/\s+/gu, ' ').trim())
      .filter(s => {
        if (boundaryClaim.test(s) && !boundaryNegated.test(s)) return true;
        if (!mentionsCarrier.test(s)) return false;
        if (disclaimedClaim.test(s)) return false;
        const a = shapeA.exec(s);
        if (a !== null) return a[1] === undefined;
        return shapeB.test(s);
      });

  test('no source, test, or document claims resistance to a behaviour-substituting carrier', () => {
    // CALIBRATION BY OPPOSED PAIRS. Each compliant member shares its trigger
    // vocabulary and shape with the prohibited member above it, differing only in
    // polarity — so each negative genuinely reaches the discrimination it tests.
    // That is what the superseded single negative failed to do.
    expect(claimsResistance('The realm singleton resists a hostile carrier.')).toHaveLength(1);
    expect(claimsResistance('This validator cannot resist a hostile carrier.')).toHaveLength(0);

    expect(claimsResistance('A hostile carrier cannot split the realm singleton.')).toHaveLength(1);
    expect(claimsResistance('A hostile carrier cannot be defeated by this validator.')).toHaveLength(0);

    // Direction, not vocabulary: the carrier is the subject here, so this admits
    // failure rather than claiming resistance.
    expect(claimsResistance('A behaviour-substituting carrier defeats both singletons.')).toHaveLength(0);

    // The security-boundary claim and its negation.
    expect(claimsResistance('The realm guard is a security boundary.')).toHaveLength(1);
    expect(claimsResistance('Neither is a security boundary inside the realm.')).toHaveLength(0);

    for (const path of NO_CLAIM_SURFACES) {
      expect(claimsResistance(readFileSync(join(PACKAGE_ROOT, path), 'utf8'))).toEqual([]);
      // PER-PATH LIVENESS: a clean result above must be evidence about the file,
      // not about a dead reader. Appending a prohibited sentence to each file's
      // real bytes must produce exactly one hit — this is the audit's technique,
      // and it is better than a physical plant because it perturbs nothing.
      const bytes = readFileSync(join(PACKAGE_ROOT, path), 'utf8');
      expect(claimsResistance(`${bytes}\n\nThe realm singleton resists a hostile carrier.\n`)).toHaveLength(1);
    }
  });
  // NO-CLAIM-CHECK-SELF-EXCLUDE-END
});

// ─── V-23 — frozen toast text byte-equality ─────────────────────────────────

describe('CP-062 §12.10 V-23 — frozen toast text is byte-exact', () => {
  // AUDIT FINDING MF-13 — an INDEPENDENT byte-equality gate.
  //
  // This gate once compared the instruction-text selector's output with the table
  // it reads from. The selector RETURNS that constant, so the
  // comparison was a same-source tautology: any drift in a constant would move
  // expected and actual together and the test would still pass. The toast
  // payloads were never compared to CP text at all — only count, freeze state,
  // variant and duration were checked.
  //
  // CP-stm-079 C-B1 deleted the instruction texts together with the selector and
  // the system-prompt append that used them, so the instruction half of this gate
  // left with them; the T-B1 suite above is what asserts they stay gone. The toast
  // half remains. Its literals combine the controlling CP's text with the
  // approved Rev 51 design's recovery payload and durations; the Principal owns
  // the pending CP amendment. None is imported from the module under test. That is
  // what makes this a regression gate: a one-character drift in a shipped constant
  // fails.
  const CP_TOAST_PAYLOADS: Record<string, {
    title: string;
    message: string;
    variant: 'warning' | 'info';
    duration: 8000 | 16000;
  }> = {
    'entered:replace_realm': {
      title: 'SAMS: semantic embeddings unavailable',
      message: 'Semantic embeddings are currently unavailable in an affected OpenCode process for this project. Keyword/FTS retrieval remains available. This will not clear on its own; recovery is replacement of that process.',
      variant: 'warning',
      duration: 16000,
    },
    'entered:may_self_clear': {
      title: 'SAMS: semantic embeddings unavailable',
      message: 'An embedding operation has not settled in an affected OpenCode process for this project, so semantic embeddings are currently unavailable there. Keyword/FTS retrieval remains available. This may clear on its own if the operation settles.',
      variant: 'warning',
      duration: 16000,
    },
    'escalated:replace_realm': {
      title: 'SAMS: embedding fault is now terminal',
      message: 'The stalled embedding operation previously reported in an affected OpenCode process for this project has been classified as a terminal fault. It will no longer clear on its own; recovery is replacement of that process. Keyword/FTS retrieval remains available.',
      variant: 'warning',
      duration: 16000,
    },
    'entered:broker_may_recover': {
      title: 'SAMS: semantic embeddings unavailable',
      message: 'The separate embedding service for this project is not currently returning results, so semantic embeddings are unavailable in an affected OpenCode process. Keyword/FTS retrieval remains available. This may clear on its own when that service returns.',
      variant: 'warning',
      duration: 16000,
    },
    'cleared:broker_may_recover': {
      title: 'SAMS: semantic embeddings restored',
      message: 'The separate embedding service for this project is returning results again. Semantic embeddings are available in this OpenCode process.',
      variant: 'info',
      duration: 8000,
    },
    // CP-stm-092 P7 §4 step 5, verbatim.
    'entered:operator_change': {
      title: 'SAMS: semantic embeddings unavailable',
      message: 'SAMS could not start its separate embedding service in this OpenCode process, so semantic search is unavailable. Keyword/FTS retrieval remains available. Restarting alone will not change this: it needs a change of platform support, installation or configuration; sams_status shows the cause. Where SAMS supports it, "embedding_broker_enabled": false in sams.json runs the model inside each newly opened OpenCode window instead, without the service\'s crash isolation.',
      variant: 'warning',
      duration: 16000,
    },
  };

  test('all six toast payloads are byte-identical to the CP literals', () => {
    const selectors = [
      'entered:replace_realm', 'entered:may_self_clear',
      'entered:broker_may_recover', 'escalated:replace_realm',
      'cleared:broker_may_recover', 'entered:operator_change',
    ] as const;
    expect(Object.keys(FROZEN_TOAST_PAYLOADS)).toHaveLength(6);
    for (const selector of selectors) {
      const shipped = FROZEN_TOAST_PAYLOADS[selector];
      const cp = CP_TOAST_PAYLOADS[selector]!;
      // Widened statically only. MF-12 made `FrozenToastPayload` a union of the
      // five literal payloads, so `shipped.title` is a literal type and will
      // not compare against an arbitrary `string` without this. The runtime
      // comparison is unchanged and still byte-exact — nothing is weakened.
      expect(shipped.title as string).toBe(cp.title);
      expect(shipped.message as string).toBe(cp.message);
      // The frozen host-schema fields §6.14 fixes alongside the text.
      expect(shipped.variant).toBe(cp.variant);
      expect(shipped.duration).toBe(cp.duration);
    }
  });

  test('the toast table is total over its closed selectors', () => {
    // No default branch: every closed-domain selector yields a defined payload.
    for (const selector of [
      'entered:replace_realm', 'entered:may_self_clear',
      'entered:broker_may_recover', 'escalated:replace_realm',
      'cleared:broker_may_recover', 'entered:operator_change',
    ] as const) {
      expect(FROZEN_TOAST_PAYLOADS[selector]).toBeDefined();
    }
  });

  test('each recovery class states its OWN ending condition and no other', () => {
    // The toast counterpart of the instruction-text arm that went with C-09. This is the arm that
    // would catch a broker reason reusing an existing class: all three outage payloads are
    // plausible for an unavailable realm, and what separates them is exactly which ending
    // condition and cause they assert. Each is checked for its own clause AND against the others,
    // by substring and independently of the byte-exact comparison above, so a wording fix applied
    // to a payload and to its oracle together still cannot make one class state another's ending.
    const selfClear = FROZEN_TOAST_PAYLOADS['entered:may_self_clear'].message;
    expect(selfClear).toContain('This may clear on its own if the operation settles');
    expect(selfClear).not.toContain('replacement of that process');
    expect(selfClear).not.toContain('when that service returns');

    const replace = FROZEN_TOAST_PAYLOADS['entered:replace_realm'].message;
    expect(replace).toContain('This will not clear on its own; recovery is replacement of that process');
    expect(replace).not.toContain('may clear on its own');

    const broker = FROZEN_TOAST_PAYLOADS['entered:broker_may_recover'].message;
    expect(broker).toContain('This may clear on its own when that service returns');
    // The two false statements a coerced mapping would have produced.
    expect(broker).not.toContain('replacement of that process');
    expect(broker).not.toContain('has not settled');

    const escalated = FROZEN_TOAST_PAYLOADS['escalated:replace_realm'].message;
    expect(escalated).toContain('It will no longer clear on its own; recovery is replacement of that process');
    expect(escalated).not.toContain('may clear on its own');

    // CP-stm-092 P7: a broker that cannot be built is ended by an operator change, not by a
    // restart and not by the service returning.
    const operator = FROZEN_TOAST_PAYLOADS['entered:operator_change'].message;
    expect(operator).toContain('Restarting alone will not change this');
    expect(operator).toContain('platform support, installation or configuration');
    expect(operator).toContain('sams_status shows the cause');
    expect(operator).not.toContain('replacement of that process');
    expect(operator).not.toContain('may clear on its own');
    expect(operator).not.toContain('has not settled');
  });

  test('all six toast payloads are byte-identical and frozen', () => {
    expect(Object.keys(FROZEN_TOAST_PAYLOADS)).toHaveLength(6);
    expect(Object.isFrozen(FROZEN_TOAST_PAYLOADS)).toBe(true);
    for (const [selector, payload] of Object.entries(FROZEN_TOAST_PAYLOADS)) {
      expect(Object.isFrozen(payload)).toBe(true);
      const expected = CP_TOAST_PAYLOADS[selector]!;
      expect(payload.title as string).toBe(expected.title);
      expect(payload.message as string).toBe(expected.message);
      expect(payload.variant).toBe(expected.variant);
      expect(payload.duration).toBe(expected.duration);
    }
  });
});

// --- AUDIT FINDING MF-12 - the toast adapter is CLOSED, at runtime ----------
//
// `FrozenToastPayload` declared `title: string; message: string`, and each constant was cast back to it with
// `as FrozenToastPayload`, which widened the literals. The adapter therefore accepted ANY object with arbitrary strings,
// so section 6.14's closed-adapter property was declared but not implemented (16.1 criterion 41).
//
// Release E1-B: the adapter the health module now holds is the v2 outage router's (src/host/v2/outage.ts), which
// identifies a payload by WeakMap identity against the module's frozen constants. These arms drive that REAL adapter,
// reached as outageRouter().adapter, through an attached route with an explicit emitter. The v1 createToastAdapter is gone.
//
// CALIBRATION. The negative is deliberately CONFUSABLE: a structurally IDENTICAL clone of a frozen payload, differing
// only in object identity. A shape-based check would accept it and prove nothing; only identity rejects it. The positive
// case is asserted in the same test so an adapter that dropped EVERYTHING could not pass either.
describe('CP-062 audit finding MF-12 - the real adapter rejects non-frozen payloads (v2 outage router)', () => {
  function harness() {
    const events: Outage[] = [];
    const owner = `mf12-${crypto.randomUUID().slice(0, 8)}`;
    const route = attachOutageRoute(owner, { directory: owner }, async event => { events.push(event); });
    return { events, route, adapter: outageRouter().adapter, owner };
  }

  test('a genuine frozen payload dispatches as one closed selector event', () => {
    const { events, route, adapter, owner } = harness();
    try {
      const genuine = FROZEN_TOAST_PAYLOADS['entered:replace_realm'];

      adapter(genuine);

      // Non-vacuity: the adapter really does dispatch valid payloads.
      expect(events.length).toBe(1);
      expect(events[0]).toMatchObject({ selector: 'entered:replace_realm', scope: 'realm', location: { directory: owner } });
      expect(Object.isFrozen(events[0])).toBe(true);
    } finally {
      route.detach();
    }
  });

  test('a STRUCTURALLY IDENTICAL clone is rejected - identity, not shape', () => {
    const { events, route, adapter } = harness();
    try {
      const genuine = FROZEN_TOAST_PAYLOADS['entered:replace_realm'];

      // Same title, message, variant and duration - a different object.
      const clone = { ...genuine };
      expect(clone).toEqual(genuine);          // confusable by shape
      expect(clone).not.toBe(genuine);          // distinguishable only by identity

      adapter(clone as typeof genuine);

      expect(events.length).toBe(0);
    } finally {
      route.detach();
    }
  });

  test('an arbitrary payload with caller-chosen text is rejected', () => {
    const { events, route, adapter } = harness();
    try {
      const arbitrary = {
        title: 'ARBITRARY-TITLE',
        message: 'ARBITRARY-MESSAGE-with-interpolated-content',
        variant: 'warning',
        duration: 8000,
      };

      adapter(arbitrary as unknown as Parameters<typeof adapter>[0]);

      expect(events.length).toBe(0);
    } finally {
      route.detach();
    }
  });

  test('all six frozen payloads dispatch, and nothing else does', () => {
    const { events, route, adapter } = harness();
    try {
      const selectors = Object.keys(FROZEN_TOAST_PAYLOADS) as Array<keyof typeof FROZEN_TOAST_PAYLOADS>;
      for (const selector of selectors) adapter(FROZEN_TOAST_PAYLOADS[selector]);
      expect(events.map(event => event.selector)).toEqual(selectors);

      // A structural COPY of a frozen payload is still rejected - identity, not shape, is what the closed adapter
      // looks at, and B3's (and CP-stm-092 P7's) added payload does not weaken that.
      adapter({ ...FROZEN_TOAST_PAYLOADS['escalated:replace_realm'] } as never);
      adapter({ ...FROZEN_TOAST_PAYLOADS['entered:operator_change'] } as never);
      expect(events.length).toBe(6);
    } finally {
      route.detach();
    }
  });

  test('R-05 with no route attached NOTHING is registered on the health module; attaching one registers the adapter', () => {
    // Section 6.14: the absence of a consumer must leave nothing registered. The v1 form was "no client or no TUI"; in
    // v2 the consumer is an attached outage route.
    resetEmbeddingHealthForTests();
    expect(hasRegisteredToastAdapter()).toBe(false);

    // Confusable positive: the SAME health module with a route attached does register, so the assertion above
    // discriminates on the route's presence rather than on registration never happening.
    const route = attachOutageRoute(`r05-${crypto.randomUUID().slice(0, 8)}`, { directory: 'r05' }, async () => {});
    try {
      expect(hasRegisteredToastAdapter()).toBe(true);
    } finally {
      route.detach();
    }
  });

  test('the adapter stays TOTAL when an emitter throws, rejects or never settles', () => {
    const genuine = FROZEN_TOAST_PAYLOADS['entered:may_self_clear'];
    const tag = crypto.randomUUID().slice(0, 8);
    const throwing = attachOutageRoute(`tot-throw-${tag}`, { directory: 'tot-a' }, () => { throw new Error('toast surface exploded'); });
    const rejecting = attachOutageRoute(`tot-reject-${tag}`, { directory: 'tot-b' }, async () => { throw new Error('toast surface exploded'); });
    const hanging = attachOutageRoute(`tot-hang-${tag}`, { directory: 'tot-c' }, () => new Promise(() => {}));
    try {
      expect(() => outageRouter().adapter(genuine)).not.toThrow();
    } finally {
      throwing.detach(); rejecting.detach(); hanging.detach();
    }
  });
});

// ─── V-25 — carrier disclosure under REAL plugin initialization (B-01) ───────
//
// WHAT THESE ADD OVER WHAT ALREADY EXISTS. `tests/core/embedding-health.test.ts`
// proves the DETECTOR discriminates (`ordinary` vs `proxy_detected` for the
// same path), and a source scan there proves `healthCarrier` rides the existing
// `Init complete` payload and adds no second call site. Neither establishes
// the three properties below, and neither can:
//
//   1. that the value reaching the EMITTED diagnostic line is the one
//      validation computed for the carrier actually in force at initialization;
//   2. that a faithful Proxy carrier does not fail real initialization; and
//   3. that with diagnostics disabled there is NO line — the silence V-25
//      requires be asserted to prove nothing.
//
// A source scan cannot reach (1) at all: it sees a variable named
// `healthCarrier` in a payload literal, not the string that ends up in the
// file. Only real `initializePlugin` does, so these arms run it.
//
// THE INSTRUMENT AND ITS CALIBRATION. The reader locates the emitted line by
// the per-arm marker embedded in the project path (which `Init complete`
// carries as `dbPath`), so it can never match another arm's line or another
// suite's. A pattern miss FAILS LOUDLY rather than reading as a value:
// `carrierField` asserts the match before dereferencing it. The gate-closed
// arm runs a CONFUSABLE POSITIVE through the identical flow and identical
// reader, so its zero is evidence about the gate rather than about a
// mis-aimed reader — the exact defect DD-19's oracle carried.
//
// WHY A MOCK PROVIDER IS PASSED. Every other real-init call in this suite
// passes one. Omitting it makes `initializePlugin` build the real
// `NomicEmbeddingProvider`, which the deferred startup backfills (§2.7 steps
// 5c/§3.22, `setTimeout` chains that outlive the test) can then drive into a
// model load against an isolated, empty `XDG_CACHE_HOME`. That is a test-cost
// hazard, not a property of the code under test, and it is not what V-25 is
// about. Health validation runs BEFORE provider construction either way, so
// the property under test is untouched by this choice.
//
// WHY THE CARRIER IS RESTORED, NOT DELETED. `delete realm[HEALTH_SYMBOL]`
// leaves the realm with no envelope until the next `envelope()` call recreates
// one, which is a state no production path produces. Saving and restoring
// keeps the realm in a state some caller could actually observe, and
// `resetEmbeddingHealthForTests()` afterwards guarantees no Proxy survives the
// arm even in a process where the reset is a no-op.
describe('CP-062 §12.10 V-25 — carrier disclosure at real plugin initialization', () => {
  const HEALTH_SYMBOL = Symbol.for(EMBEDDING_HEALTH_SYMBOL_KEY);
  const realm = globalThis as unknown as Record<symbol, unknown>;

  interface DebugGate { debugEnabled: boolean; verboseEnabled: boolean }

  function debugGate(): DebugGate | undefined {
    return (globalThis as unknown as { __samsDebugState?: DebugGate }).__samsDebugState;
  }

  /** `Init complete` lines belonging to ONE arm, located by its unique marker. */
  function initCompleteLines(marker: string): string[] {
    const dir = join(samsLogRoot(), 'daily');
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .filter(name => name.endsWith('.log'))
      .flatMap(name => readFileSync(join(dir, name), 'utf8').split(/\r?\n/u))
      .filter(line => line.includes('Init complete') && line.includes(marker));
  }

  /** Extracts the disclosed value, failing loudly if the field is absent. */
  function carrierField(line: string): string {
    const match = /\bhealthCarrier=(\S+)/u.exec(line);
    // An absent field must not read as `undefined` and quietly satisfy a
    // negative assertion further down.
    expect(match).not.toBeNull();
    return match![1]!;
  }

  interface ArmResult { marker: string; lines: string[]; initialized: boolean }

  /**
   * One real initialization under a chosen carrier and diagnostic gate.
   *
   * WHAT `finally` ACTUALLY DOES, stated exactly, because "restores everything"
   * was not true of one of these. The debug gate and the realm carrier are
   * SAVED AND RESTORED. The project directory is removed. There is no
   * module-level plugin state to restore any more: the v1 singleton
   * (getPluginState) is retired with the v1 plugin entry, and `shutdownPlugin`
   * closes only the state this arm created.
   */
  function realInit(options: {
    suffix: string;
    diagnostics: boolean;
    wrap: ((target: object) => object) | null;
  }): ArmResult {
    const gate = debugGate();
    const savedEnabled = gate?.debugEnabled ?? false;
    const savedVerbose = gate?.verboseEnabled ?? false;
    const savedCarrier = realm[HEALTH_SYMBOL];
    const marker = `v25init-${options.suffix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const projectPath = join(tmpdir(), marker);

    mkdirSync(projectPath, { recursive: true });

    let state: SAMSPluginState | null = null;
    try {
      resetEmbeddingHealthForTests();
      if (options.wrap) realm[HEALTH_SYMBOL] = options.wrap(realm[HEALTH_SYMBOL] as object);
      if (gate) { gate.debugEnabled = options.diagnostics; gate.verboseEnabled = false; }

      state = initializeTestPlugin({
        projectPath,
        embeddingProvider: new MockEmbeddingProvider(),
      });
      // Read while the writes are on disk — `samsDebug` uses appendFileSync,
      // so the line is durable by the time `initializeTestPlugin` returns.
      return { marker, lines: initCompleteLines(marker), initialized: state.initialized };
    } finally {
      if (state) shutdownPlugin(state);
      if (gate) { gate.debugEnabled = savedEnabled; gate.verboseEnabled = savedVerbose; }
      if (savedCarrier === undefined) delete realm[HEALTH_SYMBOL];
      else realm[HEALTH_SYMBOL] = savedCarrier;
      resetEmbeddingHealthForTests();
      try { rmSync(projectPath, { recursive: true, force: true }); } catch { /* best effort */ }
    }
  }

  test('V-25 the module-created carrier is disclosed as ordinary', () => {
    const arm = realInit({ suffix: 'ordinary', diagnostics: true, wrap: null });
    expect(arm.initialized).toBe(true);
    expect(arm.lines).toHaveLength(1);
    expect(carrierField(arm.lines[0]!)).toBe('ordinary');
  });

  test('V-25 a faithful Proxy carrier is disclosed as proxy_detected and init PROCEEDS', () => {
    // This arm and the one above are each other's calibration: identical path,
    // differing only in carrier kind, required to yield OPPOSITE values. A
    // detector hardcoded to either constant fails one of the two.
    const arm = realInit({
      suffix: 'proxy',
      diagnostics: true,
      wrap: target => new Proxy(target, {}),
    });
    // NOT rejected — §6.12/DD-22 owes startup to faithful instrumentation,
    // hot-reload and mocking carriers, so a Proxy must not fail initialization.
    expect(arm.initialized).toBe(true);
    expect(arm.lines).toHaveLength(1);
    expect(carrierField(arm.lines[0]!)).toBe('proxy_detected');
  });

  test('V-25 diagnostics disabled yields NO line, and that silence proves nothing', () => {
    // Gate CLOSED. A Proxy carrier is installed deliberately: if silence were
    // ever read as attesting `ordinary`, this is the case that would make the
    // reading false.
    const closed = realInit({
      suffix: 'gate-closed',
      diagnostics: false,
      wrap: target => new Proxy(target, {}),
    });
    expect(closed.initialized).toBe(true);
    expect(closed.lines).toHaveLength(0);

    // CONFUSABLE POSITIVE — the identical flow and the identical reader with
    // the gate OPEN. Without this the zero above would be equally consistent
    // with a reader that can never match anything.
    const open = realInit({
      suffix: 'gate-open',
      diagnostics: true,
      wrap: target => new Proxy(target, {}),
    });
    expect(open.lines).toHaveLength(1);
    expect(carrierField(open.lines[0]!)).toBe('proxy_detected');

    // And the closed arm emitted nothing at all under its own marker — so the
    // observation V-25 calls advisory is exactly as available as the gate.
    expect(initCompleteLines(closed.marker)).toHaveLength(0);
  });
});
