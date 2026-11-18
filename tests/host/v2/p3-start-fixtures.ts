import type { SessionContext, SessionPrompt, SessionEvent, EncodedSessionMessage } from '@sams/opencode-v2';
import { MessageHandler, type MessageHandlerDeps } from '../../../src/plugin/message.js';
import { SessionManager } from '../../../src/plugin/session.js';
import { SystemInstructionHandler } from '../../../src/plugin/system-instructions.js';
import { CONFIG_DEFAULTS } from '../../../src/plugin/config.js';
import { Activation } from '../../../src/host/v2/activation.js';
import { capabilities } from '../../../src/host/v2/capabilities.js';
import { registerWork } from '../../../src/host/v2/work.js';
import { registerEvents } from '../../../src/host/v2/events.js';
import { registerDelegation } from '../../../src/host/v2/delegation.js';
import type { NoticePolicy } from '../../../src/host/v2/notices.js';
import type { SAMSPluginState } from '../../../src/plugin/index.js';
import { computeContentHash } from '../../../src/injection/anti-feedback.js';
import { createTestDb, seedProjectMeta } from '../../fixtures/test-helpers.js';
import { fakeHost } from './fake-host.js';

export { deferred } from './p1-fixtures.js';
export const MODEL = { providerID: 'fixture', id: 'served' };
export const text = (messages: readonly unknown[]) => messages.flatMap(value => {
  const message = value as { content?: Array<{ type: string; text?: string }> };
  return message.content?.flatMap(part => part.type === 'text' ? [part.text ?? ''] : []) ?? [];
}).join('\n');

export async function startWorld(policy?: NoticePolicy, options: { status?: string; workspaceID?: string; directory?: string; changes?: boolean;
  federationFault?: MessageHandlerDeps['federationFault']; repairOffers?: boolean } = {}) {
  const { db } = createTestDb(); seedProjectMeta(db);
  if (options.status) db.query("UPDATE project_meta SET value=? WHERE key='migration_status'").run(options.status);
  db.query(`INSERT INTO state_entries(entry_id,type,title,content,actor_type,injection_priority,content_hash,created_at,modified_at)
    VALUES ('test-project:1','constraint','Authentication rule','Original authentication rule.','agent','ALWAYS_LOADED',?,'2026-01-01','2026-01-01')`)
    .run(computeContentHash('Original authentication rule.'));
  const host = fakeHost(options.directory ?? 'C:/synthetic-p3b');
  if (options.changes) host.enableChanges();
  if (options.workspaceID) Object.assign(host.location, { workspaceID: options.workspaceID });
  host.agents = [{ id: 'ordinary-agent' }, { id: 'state-manager' }, { id: 'associate-fresh' }];
  const activation = new Activation('p3b-fixture');
  const manager = new SessionManager(), config = { ...CONFIG_DEFAULTS, state_update_agents: ['primary'], backup_enabled: false,
    repair_offers: options.repairOffers ?? CONFIG_DEFAULTS.repair_offers };
  const instructions = new SystemInstructionHandler(db, config), hostCaps = capabilities(activation, () => {});
  let roster: MessageHandlerDeps['acquireConfiguredRoster'];
  let handler = new MessageHandler({ db, projectPath: host.location.directory, sessionManager: manager, embeddingProvider: null,
    resolvedConfig: config, onRuntimeReady: () => hostCaps.readiness!.publish(host.location.directory, 'admission'),
    acquireConfiguredRoster: () => roster?.() ?? Promise.resolve({ status: 'unknown' }), federationFault: options.federationFault });
  const state = { db, projectPath: host.location.directory, resolvedConfig: config, sessionManager: manager,
    messageHandler: handler, systemInstructionHandler: instructions, host: hostCaps } as unknown as SAMSPluginState;
  const work = await registerWork(host, activation, state, { policy });
  const delegation = await registerDelegation(host, activation, state);
  const events = registerEvents(host, activation, { ...work, manager, created: delegation.created });
  let sequence = 0;
  const add = (sid: string, agent?: string, parentID?: string) => {
    host.sessions.set(sid, { id: sid, ...(agent ? { agent } : {}), ...(parentID ? { parentID } : {}) });
    // Startup maintenance is independently regression-tested, not the cost of every notice race.
    manager.getOrCreateSession(db, sid, host.location.directory).context.samsSessionStartupCompleted = true;
  };
  add('ses_root');
  const admit = async (sid = 'ses_root', save = true, delivery: 'queue' | 'steer' = 'steer') => {
    const event: SessionPrompt = { sessionID: sid, messageID: `msg_prompt_${++sequence}`, prompt: { text: 'Review the authentication rule carefully' }, delivery, notices: [] };
    await host.dispatch('prompt', event);
    // Native Session.prompt prepares hooks BEFORE committing a staged revert and
    // admitting the new prompt. In this bounded fixture the control precedes all waits.
    const prior = host.sessions.get(sid)!;
    if (prior.revert) {
      const rows = host.messageRows.get(sid) ?? [];
      const boundary = rows.findIndex(row => row.message.id === prior.revert!.messageID);
      if (boundary < 0) throw new Error('Unknown staged revert boundary');
      host.messageRows.set(sid, rows.slice(0, boundary));
      host.waiting.set(sid, []);
      for (const [id, queued] of host.queuedPrompts) if (queued.sessionID === sid) host.cancelPrompt(id);
      const { revert: _revert, ...committed } = prior;
      host.sessions.set(sid, committed);
    }
    host.queuePrompt(event);
    if (save) host.promotePrompt(event.messageID);
    return event;
  };
  /** Independent fixture projection of Core's ordinary summary window; never history.snapshotMessages. */
  const projected = (sid: string) => {
    const rows = host.messageRows.get(sid)?.map(row => row.message) ?? [];
    const at = rows.findLastIndex(row => row.type === 'compaction' && row.status === 'completed');
    return rows.slice(Math.max(0, at)).flatMap<unknown>(row => {
      if (row.type === 'user' || row.type === 'synthetic') return [{ id: row.id, role: 'user', content: [{ type: 'text', text: row.text }] }];
      if (row.type === 'compaction' && row.status === 'completed') return [{ id: row.id, role: 'user',
        content: [{ type: 'text', text: `<conversation-checkpoint>${row.summary}</conversation-checkpoint>` }] }];
      if (row.type !== 'assistant' || row.finish === 'content-filter' || row.error?.type === 'provider.content-filter') return [];
      // The ordinary non-hosted tool shape from Core to-llm-message.ts:119–152, 209–219.
      const content = row.content.map(part => part.type === 'tool'
        ? { type: 'tool-call', id: part.id, name: part.name, input: part.state.input }
        : { type: part.type, text: part.text });
      const results = row.content.flatMap(part => part.type === 'tool' && part.state.status === 'completed'
        ? [{ role: 'tool', content: [{ type: 'tool-result', id: part.id, name: part.name,
          result: { type: 'content', value: Array.isArray(part.state.content) ? part.state.content : [] } }] }] : []);
      return [{ id: row.id, role: 'assistant', content }, ...results];
    });
  };
  const prepare = async (sid = 'ses_root', promote = true, tail: unknown = [], notices?: SessionContext['notices']) => {
    if (promote) host.promoteSynthetics(sid);
    const session = host.sessions.get(sid)!;
    const event: SessionContext = { sessionID: sid, agent: session.agent ?? host.agents[0].id, model: MODEL,
      messages: projected(sid), system: [], tools: {}, options: {}, ...(tail === undefined ? {} : { tail: tail as unknown[] }),
      ...(notices ? { notices } : {}) };
    await host.dispatch('context', event);
    return event;
  };
  const compact = (sid = 'ses_root', status: 'completed' | 'running' | 'failed' = 'completed') => {
    const rows = host.messageRows.get(sid) ?? [];
    const row = { id: `msg_compact_${++sequence}`, type: 'compaction', status, summary: 'The preceding work is summarized', reason: 'manual',
      time: { created: Date.now() }, ...(status === 'failed' ? { error: { type: 'unknown', message: 'failed' } } : {}) } as EncodedSessionMessage;
    rows.push({ seq: rows.length ? Math.max(...rows.map(r => r.seq)) + 1 : 1, message: row }); host.messageRows.set(sid, rows);
    return row;
  };
  const event = (type: SessionEvent['type'], sid = 'ses_root', location: { directory: string; workspaceID?: string } | null = host.location): SessionEvent => ({
    id: `evt_${++sequence}`, type, created: Date.now(), data: { sessionID: sid, reason: 'manual', text: 'summary', to: 'msg_target',
      parentID: 'ses_source', boundary: { type: 'through', messageID: 'msg_target' }, projectID: 'fixture', slug: 'fixture', version: '1', location: host.location },
    ...(location ? { location } : {}), durable: { aggregateID: sid, seq: sequence, version: 1 },
  } as SessionEvent);
  const starts = (sid = 'ses_root') => (host.messageRows.get(sid) ?? []).filter(row =>
    row.message.type === 'synthetic' && (row.message.metadata?.stored_notice as { producer?: string; kind?: string })?.producer === 'sams'
    && (row.message.metadata?.stored_notice as { kind?: string }).kind === 'context');
  const close = async () => { await activation.cleanup(); db.close(); };
  return { db, host, activation, manager, instructions, state, work, events, add, admit, prepare, projected, compact, event, starts, close,
    logs: (sid = 'ses_root') => db.query<{ notice_key: string; still_in_context: number; carrier_saved: number }, [string]>(
      'SELECT notice_key,still_in_context,carrier_saved FROM injection_log WHERE session_id=?').all(sid),
    edit: (content = 'Changed authentication rule.') => db.query('UPDATE state_entries SET content=?,content_hash=?,version=version+1 WHERE entry_id=?')
      .run(content, computeContentHash(content), 'test-project:1'),
    roster: (reader: NonNullable<typeof roster>) => { roster = reader; },
    reboot: () => { handler = new MessageHandler({ db, projectPath: host.location.directory, sessionManager: new SessionManager(),
      embeddingProvider: null, resolvedConfig: config }); state.messageHandler = handler; },
  };
}
