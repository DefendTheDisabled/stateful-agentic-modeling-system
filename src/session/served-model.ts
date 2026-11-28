/**
 * CP-stm-126 C2: which model did an assessed agent's work, from OpenCode's own record of the assessed session.
 *
 * Host-neutral: the core reads OpenCode only through `HostSessionReader`; the v2 native reader is the only runtime
 * adapter (src/host/v2/served-model-reader.ts) and tests use a fixture reader. The derivation reads the named session's
 * assistant replies whose `agent` is exactly the row's agent ID, created no later than the as-of instant, excluding rows
 * copied into the session from elsewhere. One provider/model is `named`; two or more are `mixed`; none (or no session,
 * or no readable host record) is `unknown` with its reason. Every recorded reply counts, whatever its token counts:
 * usage is recorded at step end and missing usage defaults to zero, so zero usage does not show a reply did no work.
 */
import { ATTRIBUTED_BASES, type ModelBasis } from '../core/served-model-schema.js';
import { NO_MODEL_KEY_ALIASES, servedModelKey, type ModelKeyAliases } from '../core/provider-routes.js';

/** Bumped when the derivation rule changes; recorded in every `model_evidence` written live. */
export const SERVED_MODEL_RULE_VERSION = 1;

/** One assistant reply as the host recorded it. */
export interface HostReply {
  readonly agent: string;
  readonly providerID: string;
  readonly modelID: string;
  /** null when the host recorded none (or recorded only an importer's normalized "default"). */
  readonly variant: string | null;
  readonly outputTokens: number | null;
  readonly reasoningTokens: number | null;
  readonly createdMs: number;
  /** A row copied into this session from elsewhere (handover copy or fork copy): not work done here. */
  readonly copied: boolean;
}

export type HostRepliesResult =
  | { readonly status: 'ok'; readonly replies: readonly HostReply[] }
  | { readonly status: 'unavailable'; readonly reason: string };

/**
 * SAMS-owned read of one session's assistant replies (CP §4.5). Not a CP-ocp-102 historical-identity API, not an
 * agent-facing query surface, and it indexes nothing.
 */
export interface HostSessionReader {
  /** Replies created no later than `upToMs`; an adapter may return later ones, which the core drops. */
  assistantReplies(sessionId: string, upToMs: number): Promise<HostRepliesResult>;
}

export interface ModelTally { messages: number; output_tokens: number }

/** The derivation's facts, without the row inputs (the writer adds `inputs`). */
export interface ServedModelDerivation {
  model: string | null;
  basis: Extract<ModelBasis, 'named' | 'mixed' | 'unknown'>;
  scope: { kind: 'named'; session: string } | { kind: 'none' };
  as_of: number;
  models: Record<string, ModelTally>;
  variants: Record<string, string[]>;
  reason?: string;
  /** Served keys mapped by `model_key_aliases` (v0.5.1): counted key -> the keys the host recorded. */
  served_as?: Record<string, string[]>;
  /** Agents with original replies in the session up to as-of, for the zero-match diagnosis. */
  agents_present?: string[];
}

export interface ModelEvidenceInputs {
  agent_id: string; session_id: string; assessed_session_id: string | null; created_at: string; notes?: string | null;
}

export interface ModelEvidence extends Omit<ServedModelDerivation, 'agents_present'> {
  v: number;
  inputs: ModelEvidenceInputs;
}

/** The served key, after the configured `model_key_aliases` (a reply recorded under an aliased key counts under its target). */
export const modelKey = (reply: Pick<HostReply, 'providerID' | 'modelID'>, aliases: ModelKeyAliases) =>
  servedModelKey(reply.providerID, reply.modelID, aliases).key;

/** Read `assessedSessionId`'s replies of exactly `agentId` up to `asOfMs` and derive the served model. */
export async function deriveServedModel(reader: HostSessionReader | null | undefined,
  input: { assessedSessionId: string | null; agentId: string; asOfMs: number; modelKeyAliases?: ModelKeyAliases }): Promise<ServedModelDerivation> {
  const { assessedSessionId, agentId, asOfMs } = input;
  const empty = { models: {}, variants: {}, as_of: asOfMs };
  if (!assessedSessionId) return { ...empty, model: null, basis: 'unknown', scope: { kind: 'none' }, reason: 'no assessed session named' };
  const scope = { kind: 'named' as const, session: assessedSessionId };
  if (!reader) return { ...empty, model: null, basis: 'unknown', scope, reason: 'host session record unavailable: no reader on this host' };
  let result: HostRepliesResult;
  try { result = await reader.assistantReplies(assessedSessionId, asOfMs); }
  catch (error) { result = { status: 'unavailable', reason: error instanceof Error ? error.message : String(error) }; }
  if (result.status !== 'ok') return { ...empty, model: null, basis: 'unknown', scope, reason: `host session record unreadable: ${result.reason}` };
  return derive(result.replies, scope, agentId, asOfMs, input.modelKeyAliases);
}

/** The pure step, shared by the live reader and any fixture or projection that yields the same reply facts. */
export function derive(replies: readonly HostReply[], scope: ServedModelDerivation['scope'], agentId: string, asOfMs: number,
  aliases: ModelKeyAliases = NO_MODEL_KEY_ALIASES): ServedModelDerivation {
  const original = replies.filter(reply => !reply.copied && reply.createdMs <= asOfMs);
  const own = original.filter(reply => reply.agent === agentId);
  const models: Record<string, ModelTally> = {};
  const variants: Record<string, Set<string>> = {};
  const renamed: Record<string, Set<string>> = {};
  for (const reply of own) {
    const { key, servedAs } = servedModelKey(reply.providerID, reply.modelID, aliases);
    const tally = models[key] ??= { messages: 0, output_tokens: 0 };
    tally.messages++;
    tally.output_tokens += reply.outputTokens ?? 0;
    (variants[key] ??= new Set()).add(reply.variant ?? 'unrecorded');
    if (servedAs) (renamed[key] ??= new Set()).add(servedAs);
  }
  const variantLists = Object.fromEntries(Object.entries(variants).map(([key, set]) => [key, [...set].sort()]));
  const keys = Object.keys(models).sort();
  const servedAsLists = Object.entries(renamed).map(([key, set]) => [key, [...set].sort()] as const);
  const base = { scope, as_of: asOfMs, models, variants: variantLists,
    ...(servedAsLists.length ? { served_as: Object.fromEntries(servedAsLists) } : {}) };
  if (keys.length === 1) return { ...base, model: keys[0], basis: 'named' };
  if (keys.length > 1) return { ...base, model: null, basis: 'mixed' };
  const session = scope.kind === 'named' ? scope.session : '';
  const present = [...new Set(original.map(reply => reply.agent))].sort();
  return { ...base, model: null, basis: 'unknown', agents_present: present,
    reason: `no replies of ${agentId} in ${session}${present.length ? `; agents there: ${present.join(', ')}` : '; no assistant replies there'}` };
}

/** The row columns attribution depends on, and its stored derivation. */
export interface AttributionRow {
  agent_id: string; session_id: string; assessed_session_id: string | null; created_at: string; notes: string | null;
  model: string | null; model_basis: string | null; model_evidence: string | null;
}

export function parseEvidence(text: string | null): ModelEvidence | null {
  if (!text) return null;
  try {
    const parsed = JSON.parse(text) as ModelEvidence;
    return parsed && typeof parsed === 'object' && parsed.inputs && typeof parsed.inputs === 'object' ? parsed : null;
  } catch { return null; }
}

/** The stored inputs that no longer describe the row (CP §4.3); `evidence` when there is none readable. */
export function changedInputs(row: AttributionRow, evidence: ModelEvidence | null = parseEvidence(row.model_evidence)): string[] {
  if (!evidence) return ['evidence'];
  const inputs = evidence.inputs;
  const changed: string[] = [];
  if (inputs.agent_id !== row.agent_id) changed.push('agent_id');
  if (inputs.session_id !== row.session_id) changed.push('session_id');
  if ((inputs.assessed_session_id ?? null) !== (row.assessed_session_id ?? null)) changed.push('assessed_session_id');
  if (inputs.created_at !== row.created_at) changed.push('created_at');
  // A named row is bound to its assessed session, not its notes; the port chose its basis from the notes first.
  if (row.model_basis !== 'named' && (inputs.notes ?? null) !== (row.notes ?? null)) changed.push('notes');
  return changed;
}

/** True when the row's stored inputs still describe the row (CP §4.3), whatever its basis. */
export function inputsCurrent(row: AttributionRow, evidence: ModelEvidence | null = parseEvidence(row.model_evidence)): boolean {
  return changedInputs(row, evidence).length === 0;
}

/**
 * CP §4.3: a row counts as attributed to its model only when its basis attributes one, a model is stored, and its stored
 * inputs still equal its current determinants. Otherwise it reads as unknown, whatever wrote the change.
 */
export function attributionValid(row: AttributionRow): boolean {
  if (row.model_basis === null || !ATTRIBUTED_BASES.has(row.model_basis) || !row.model) return false;
  return inputsCurrent(row);
}

/** `YYYY-MM-DD HH:MM:SS` (the table's `datetime('now')` form) for an instant in milliseconds. */
export function sqliteUtc(ms: number): string {
  return new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
}

/** The as-of instant a stored row was derived at: its evidence's `as_of`, else the end of its `created_at` second. */
export function rowAsOf(row: Pick<AttributionRow, 'created_at' | 'model_evidence'>): number | null {
  const evidence = parseEvidence(row.model_evidence);
  if (evidence && Number.isFinite(evidence.as_of)) return evidence.as_of;
  const ms = Date.parse(`${row.created_at.replace(' ', 'T')}Z`);
  return Number.isFinite(ms) ? ms + 999 : null;
}
