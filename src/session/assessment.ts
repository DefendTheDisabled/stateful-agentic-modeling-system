/**
 * CP-stm-126 C3: `sams_assessment`, state-manager's typed writer of `session_agents` assessment rows. It records,
 * corrects and deletes rows; for each it reads OpenCode's record of the named assessed session (C2) and stores the
 * served model, its basis and the inputs it was derived from. Ordinary `sams_sql` writes no longer reach the table.
 *
 * One call: validate every item; take one clock reading; read the host BEFORE the SAMS write lock (a slow host read
 * must not hold SAMS's writer); then one IMMEDIATE transaction holds the four-part dedup, the writes and one
 * tool_write_log row. Any error rolls back the whole call.
 */
import type { Database } from 'bun:sqlite';
import { ATTRIBUTED_BASES } from '../core/served-model-schema.js';
import { attributionValid, changedInputs, deriveServedModel, inputsCurrent, parseEvidence, rowAsOf, sqliteUtc, SERVED_MODEL_RULE_VERSION,
  type HostRepliesResult, type HostSessionReader, type ModelEvidence, type ServedModelDerivation } from './served-model.js';
import type { ModelKeyAliases } from '../core/provider-routes.js';

export const ASSESSMENT_AGENT_ROLES = ['principal', 'partner', 'associate', 'assistant', 'state-manager', 'acf-explorer'] as const;
export const ASSESSMENT_QUALITY_RATINGS = ['exceptional', 'excellent', 'high', 'good-high', 'good', 'medium-high', 'medium', 'low'] as const;
export const ASSESSMENT_MAX_ITEMS = 20;

export interface AssessmentItem {
  session_id: string; agent_id: string; agent_role?: string | null; task_type?: string | null;
  task_description?: string | null; quality_rating?: string | null; notes?: string | null; assessed_session_id?: string | null;
}
/** Correctable fields. `session_id` and `created_at` are not: delete and record again instead. */
export const CORRECTABLE_FIELDS = ['agent_id', 'agent_role', 'task_type', 'task_description', 'quality_rating', 'notes', 'assessed_session_id'] as const;
type Correctable = typeof CORRECTABLE_FIELDS[number];

export interface AssessmentArgs extends Partial<Record<Correctable, string | null>> {
  action: 'record' | 'correct' | 'delete';
  assessments?: AssessmentItem[];
  id?: number;
  reason?: string;
}

export interface AssessmentCaller { session_id: string; agent: string; now?: () => number }

/** Settings the derivation reads: the home's `model_key_aliases` (plugin/config.ts); absent, no key is aliased. */
export interface AssessmentOptions { modelKeyAliases?: ModelKeyAliases }

export interface SessionAgentRow {
  id: number; session_id: string; agent_id: string; agent_role: string | null; task_type: string | null;
  task_description: string | null; quality_rating: string | null; notes: string | null; created_at: string;
  assessed_session_id: string | null; model: string | null; model_basis: string | null; model_evidence: string | null;
}

export interface AssessmentOutcome {
  row: number; outcome: 'recorded' | 'duplicate' | 'corrected' | 'deleted';
  agent_id: string; model: string | null; model_basis: string | null; line: string;
}

export interface AssessmentResult { action: AssessmentArgs['action']; outcomes: AssessmentOutcome[]; text: string }

/** A refusal the caller can act on; nothing was written. */
export class AssessmentRefusedError extends Error {
  constructor(message: string) { super(message); this.name = 'AssessmentRefusedError'; }
}

const ROW_COLUMNS = 'id, session_id, agent_id, agent_role, task_type, task_description, quality_rating, notes, created_at, '
  + 'assessed_session_id, model, model_basis, model_evidence';

const refuse = (message: string): never => { throw new AssessmentRefusedError(message); };
const nonempty = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;

function optionalText(value: unknown, field: string, where: string): void {
  if (value !== undefined && value !== null && typeof value !== 'string') refuse(`${where}: ${field} must be text`);
}
function enumValue(value: unknown, allowed: readonly string[], field: string, where: string): void {
  if (value !== undefined && value !== null && !allowed.includes(value as string)) {
    refuse(`${where}: ${field} ${JSON.stringify(value)} is not one of ${allowed.join(', ')}`);
  }
}
function checkFields(fields: Partial<Record<Correctable, unknown>>, where: string): void {
  if (fields.agent_id !== undefined && !nonempty(fields.agent_id)) refuse(`${where}: agent_id must be the exact agent ID that ran in the assessed session`);
  enumValue(fields.agent_role, ASSESSMENT_AGENT_ROLES, 'agent_role', where);
  enumValue(fields.quality_rating, ASSESSMENT_QUALITY_RATINGS, 'quality_rating', where);
  for (const field of ['task_type', 'task_description', 'notes'] as const) optionalText(fields[field], field, where);
  if (fields.assessed_session_id !== undefined && fields.assessed_session_id !== null && !nonempty(fields.assessed_session_id)) {
    refuse(`${where}: assessed_session_id, when given, must name a session`);
  }
}

/** Step 1: every item is checked before any read or write. */
export function validateAssessmentArgs(args: AssessmentArgs): void {
  if (args.action === 'record') {
    const items = args.assessments;
    if (!Array.isArray(items) || items.length < 1 || items.length > ASSESSMENT_MAX_ITEMS) {
      refuse(`record takes 1-${ASSESSMENT_MAX_ITEMS} assessments`);
    }
    items!.forEach((item, index) => {
      const where = `assessments[${index}]`;
      if (!item || typeof item !== 'object') refuse(`${where}: not an object`);
      if (!nonempty(item.session_id)) refuse(`${where}: session_id (the director's session) is required`);
      if (!nonempty(item.agent_id)) refuse(`${where}: agent_id is required`);
      checkFields(item, where);
    });
    for (const field of [...CORRECTABLE_FIELDS, 'id', 'reason'] as const) {
      if (args[field] !== undefined) refuse(`record takes its fields inside assessments; ${field} is not a record argument`);
    }
    return;
  }
  if (args.action !== 'correct' && args.action !== 'delete') refuse(`action must be record, correct or delete`);
  if (!Number.isSafeInteger(args.id) || args.id! <= 0) refuse(`${args.action} needs the row id`);
  if (!nonempty(args.reason)) refuse(`${args.action} needs a reason`);
  if (args.assessments !== undefined) refuse(`${args.action} takes no assessments array`);
  if (args.action === 'delete') {
    for (const field of CORRECTABLE_FIELDS) if (args[field] !== undefined) refuse(`delete takes only id and reason`);
    return;
  }
  checkFields(args, 'correct');
  if (args.agent_id === null) refuse('correct: agent_id cannot be cleared');
}

/** Memoizes one host read per assessed session within a call (one clock reading, so one as-of per session). */
function memoReader(reader: HostSessionReader | null | undefined): HostSessionReader | null {
  if (!reader) return null;
  const reads = new Map<string, Promise<HostRepliesResult>>();
  return { assistantReplies: (sessionId, upToMs) => {
    const key = `${sessionId}\u0000${upToMs}`;
    let read = reads.get(key);
    if (!read) { read = reader.assistantReplies(sessionId, upToMs); reads.set(key, read); }
    return read;
  } };
}

function evidenceJson(derivation: ServedModelDerivation, inputs: ModelEvidence['inputs']): string {
  const { agents_present: _present, ...facts } = derivation;
  const evidence: ModelEvidence & { rule: number } = { v: 1, rule: SERVED_MODEL_RULE_VERSION, inputs, ...facts };
  return JSON.stringify(evidence);
}

/** The model part of a result line. */
export function describeModel(row: Pick<SessionAgentRow, 'model' | 'model_basis' | 'model_evidence'>): string {
  const evidence = parseEvidence(row.model_evidence);
  if (row.model_basis === null) return 'not derived';
  if (row.model_basis === 'unknown') return `unknown (${evidence?.reason ?? 'nothing attributable'})`;
  if (row.model_basis === 'mixed') return `mixed (${Object.keys(evidence?.models ?? {}).sort().join(', ') || 'several models'})`;
  const tally = row.model ? evidence?.models?.[row.model] : undefined;
  const variants = (row.model ? evidence?.variants?.[row.model] ?? [] : []).filter(variant => variant !== 'unrecorded');
  const detail = [row.model_basis, ...(tally ? [`${tally.messages} ${tally.messages === 1 ? 'reply' : 'replies'}`] : [])].join(', ');
  const variant = variants.length === 1 ? `; variant ${variants[0]}` : variants.length > 1 ? `; variants ${variants.join(', ')}` : '';
  return `${row.model} (${detail}${variant})`;
}

interface EffectiveModel { model: string | null; model_basis: string | null; description: string; stale: boolean }

/**
 * What a reader takes from the row (CP §4.3): its stored attribution only while the stored inputs still describe it.
 * A stale one is reported as unknown, naming the stored attribution as history, never as the row's current model.
 */
export function effectiveModel(row: SessionAgentRow): EffectiveModel {
  if (row.model_basis !== null && ATTRIBUTED_BASES.has(row.model_basis) && !attributionValid(row)) {
    const why = row.model ? `${changedInputs(row).join(', ')} changed since it was derived` : 'no model is stored';
    const recovery = row.assessed_session_id ? 'correct it with only its id to derive it again'
      : 'supply assessed_session_id to derive it';
    return { model: null, model_basis: 'unknown', stale: true,
      description: `unknown (stored ${row.model_basis} attribution${row.model ? ` to ${row.model}` : ''} no longer applies: ${why}; ${recovery})` };
  }
  return { model: row.model, model_basis: row.model_basis, description: describeModel(row), stale: false };
}

const keyOf = (row: Pick<SessionAgentRow, 'session_id' | 'agent_id' | 'task_type' | 'assessed_session_id'>) =>
  [row.session_id, row.agent_id, row.task_type, row.assessed_session_id] as const;

function findByKey(db: Database, key: ReturnType<typeof keyOf>, except?: number): SessionAgentRow | null {
  return db.query<SessionAgentRow, [string, string, string | null, string | null, number]>(
    `SELECT ${ROW_COLUMNS} FROM session_agents WHERE session_id = ? AND agent_id = ? AND task_type IS ? AND assessed_session_id IS ?
       AND id != ? ORDER BY id LIMIT 1`).get(key[0], key[1], key[2], key[3], except ?? -1) ?? null;
}

function readRow(db: Database, id: number): SessionAgentRow | null {
  return db.query<SessionAgentRow, [number]>(`SELECT ${ROW_COLUMNS} FROM session_agents WHERE id = ?`).get(id) ?? null;
}

function audit(db: Database, caller: AssessmentCaller, kind: 'INSERT' | 'UPDATE' | 'DELETE', reason: string | null,
  params: unknown, rows: number): void {
  db.query(`INSERT INTO tool_write_log (tool_name, statement_kind, target_table, reason, actor_type, actor_id, session_id, params_json, rows_affected)
    VALUES ('sams_assessment', ?, 'session_agents', ?, 'agent', ?, ?, ?, ?)`)
    .run(kind, reason, caller.agent, caller.session_id, JSON.stringify(params), rows);
}

function transaction<T>(db: Database, work: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* keep the original error */ }
    if (error instanceof Error && /FOREIGN KEY constraint failed/i.test(error.message)) {
      refuse('a session_id is absent from this project\'s sessions table; nothing was written. Verify the director session and project, then retry.');
    }
    throw error;
  }
}

export async function executeAssessment(db: Database, reader: HostSessionReader | null | undefined,
  args: AssessmentArgs, caller: AssessmentCaller, options: AssessmentOptions = {}): Promise<AssessmentResult> {
  validateAssessmentArgs(args);
  const t = Math.floor((caller.now ?? Date.now)());
  const aliases = options.modelKeyAliases;
  if (args.action === 'record') return record(db, memoReader(reader), args.assessments!, caller, t, aliases);
  if (args.action === 'correct') return correct(db, memoReader(reader), args, caller, aliases);
  return remove(db, args, caller);
}

async function record(db: Database, reader: HostSessionReader | null, items: AssessmentItem[], caller: AssessmentCaller,
  t: number, aliases: ModelKeyAliases | undefined): Promise<AssessmentResult> {
  const createdAt = sqliteUtc(t);
  // Step 2: host reads, before the lock.
  const derivations = await Promise.all(items.map(item => deriveServedModel(reader,
    { assessedSessionId: item.assessed_session_id ?? null, agentId: item.agent_id, asOfMs: t, modelKeyAliases: aliases })));
  const outcomes = transaction(db, () => {
    const results: AssessmentOutcome[] = [];
    const insert = db.query(`INSERT INTO session_agents (session_id, agent_id, agent_role, task_type, task_description,
      quality_rating, notes, created_at, assessed_session_id, model, model_basis, model_evidence)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    items.forEach((item, index) => {
      const row = { session_id: item.session_id, agent_id: item.agent_id, task_type: item.task_type ?? null,
        assessed_session_id: item.assessed_session_id ?? null };
      const existing = findByKey(db, keyOf(row));
      if (existing) {
        const { model, model_basis } = effectiveModel(existing);
        results.push({ row: existing.id, outcome: 'duplicate', agent_id: existing.agent_id, model,
          model_basis, line: `row ${existing.id}: already recorded as row ${existing.id}` });
        return;
      }
      const derivation = derivations[index];
      const evidence = evidenceJson(derivation, { agent_id: item.agent_id, session_id: item.session_id,
        assessed_session_id: row.assessed_session_id, created_at: createdAt });
      const info = insert.run(item.session_id, item.agent_id, item.agent_role ?? null, row.task_type,
        item.task_description ?? null, item.quality_rating ?? null, item.notes ?? null, createdAt,
        row.assessed_session_id, derivation.model, derivation.basis, evidence);
      const id = Number(info.lastInsertRowid);
      const stored = { model: derivation.model, model_basis: derivation.basis, model_evidence: evidence };
      results.push({ row: id, outcome: 'recorded', agent_id: item.agent_id, model: derivation.model, model_basis: derivation.basis,
        line: `row ${id}: ${item.agent_id} · ${describeModel(stored)}` });
    });
    const inserted = results.filter(result => result.outcome === 'recorded').length;
    audit(db, caller, 'INSERT', null, { action: 'record', assessments: items, as_of: t,
      results: results.map(({ row, outcome, model, model_basis }) => ({ row, outcome, model, model_basis })) }, inserted);
    return results;
  });
  return { action: 'record', outcomes, text: outcomes.map(outcome => outcome.line).join('\n') };
}

async function correct(db: Database, reader: HostSessionReader | null, args: AssessmentArgs,
  caller: AssessmentCaller, aliases: ModelKeyAliases | undefined): Promise<AssessmentResult> {
  const id = args.id!;
  // Step 2: the row is read first to learn its agent and session; the host read follows, both before the lock.
  const before = readRow(db, id) ?? refuse(`row ${id} not found`);
  const patch: Partial<Record<Correctable, string | null>> = {};
  for (const field of CORRECTABLE_FIELDS) if (args[field] !== undefined) patch[field] = args[field]!;
  const after: SessionAgentRow = { ...before, ...patch } as SessionAgentRow;
  const refresh = Object.keys(patch).length === 0;
  const determinantChanged = after.agent_id !== before.agent_id || after.assessed_session_id !== before.assessed_session_id;
  let derivation: ServedModelDerivation | null = null;
  if (after.assessed_session_id !== null) {
    const stale = !inputsCurrent(before);
    const unattributed = before.model_basis === null || before.model_basis === 'unknown';
    if (refresh || determinantChanged || stale || unattributed) {
      const asOf = rowAsOf(before) ?? refuse(`row ${id} has an unreadable created_at`);
      derivation = await deriveServedModel(reader, { assessedSessionId: after.assessed_session_id, agentId: after.agent_id, asOfMs: asOf,
        modelKeyAliases: aliases });
    }
  } else if (before.assessed_session_id !== null) {
    // The binding was removed: say so, rather than leave a named derivation whose inputs no longer match.
    derivation = await deriveServedModel(reader, { assessedSessionId: null, agentId: after.agent_id, asOfMs: rowAsOf(before) ?? 0,
      modelKeyAliases: aliases });
  }
  // A row without an assessed session is not re-derived: ported evidence stays as history, and when the correction
  // changes one of its inputs the row reads, and is reported, as unknown (effectiveModel), never as its old model.
  const outcome = transaction(db, () => {
    const current = readRow(db, id) ?? refuse(`row ${id} was deleted after it was read; nothing was written`);
    if (JSON.stringify(current) !== JSON.stringify(before)) refuse(`row ${id} changed after it was read (another correction?); nothing was written. Retry.`);
    const clash = findByKey(db, keyOf(after), id);
    if (clash) refuse(`row ${id} would duplicate row ${clash.id} (same director session, agent, task type and assessed session); resolve the two deliberately`);
    if (derivation) {
      after.model = derivation.model;
      after.model_basis = derivation.basis;
      after.model_evidence = evidenceJson(derivation, { agent_id: after.agent_id, session_id: after.session_id,
        assessed_session_id: after.assessed_session_id, created_at: after.created_at });
    }
    db.query(`UPDATE session_agents SET agent_id = ?, agent_role = ?, task_type = ?, task_description = ?, quality_rating = ?,
      notes = ?, assessed_session_id = ?, model = ?, model_basis = ?, model_evidence = ? WHERE id = ?`)
      .run(after.agent_id, after.agent_role, after.task_type, after.task_description, after.quality_rating, after.notes,
        after.assessed_session_id, after.model, after.model_basis, after.model_evidence, id);
    const was = effectiveModel(before);
    const now = effectiveModel(after);
    audit(db, caller, 'UPDATE', args.reason!, { action: 'correct', id, fields: patch, refresh, prior: before,
      result: { model: now.model, model_basis: now.model_basis,
        ...(now.stale ? { stored: { model: after.model, model_basis: after.model_basis } } : {}) } }, 1);
    const unchanged = now.model === was.model && now.model_basis === was.model_basis && now.stale === was.stale;
    return { row: id, outcome: 'corrected' as const, agent_id: after.agent_id, model: now.model, model_basis: now.model_basis,
      line: `row ${id}: corrected; ${after.agent_id} · ${now.description}${unchanged ? ' unchanged' : ''}` };
  });
  return { action: 'correct', outcomes: [outcome], text: outcome.line };
}

function remove(db: Database, args: AssessmentArgs, caller: AssessmentCaller): AssessmentResult {
  const id = args.id!;
  const outcome = transaction(db, () => {
    const prior = readRow(db, id) ?? refuse(`row ${id} not found`);
    db.query('DELETE FROM session_agents WHERE id = ?').run(id);
    audit(db, caller, 'DELETE', args.reason!, { action: 'delete', id, prior }, 1);
    return { row: id, outcome: 'deleted' as const, agent_id: prior.agent_id, model: prior.model, model_basis: prior.model_basis,
      line: `row ${id}: deleted` };
  });
  return { action: 'delete', outcomes: [outcome], text: outcome.line };
}
