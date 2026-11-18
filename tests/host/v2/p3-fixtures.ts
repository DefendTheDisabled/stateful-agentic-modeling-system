import type { EncodedSessionMessage as Row, EncodedAssistantContent, ModelRef } from '@sams/opencode-v2';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { fakeHost } from './fake-host.js';
import { isAuthoredUserMessage, isUserWrittenTextPart } from '../../../src/session/notice-marker.js';
import type { OpenCodeMessage } from '../../../src/plugin/message.js';

/** Mutations run against an isolated source copy, never by temporarily changing the product. */
const source = process.env.CP107_P3A_CONTROL_ROOT ?? resolve(import.meta.dir, '../../../src');
export const { materializeHistory, S9Source, createHistoryAdapter } = await import(pathToFileURL(`${source}/host/v2/history.ts`).href) as typeof import('../../../src/host/v2/history.js');
export const { normalizeMessages } = await import(pathToFileURL(`${source}/host/v2/normalize.ts`).href) as typeof import('../../../src/host/v2/normalize.js');
export const { MessageHandler } = await import(pathToFileURL(`${source}/plugin/message.ts`).href) as typeof import('../../../src/plugin/message.js');
export type { Row };
/** Full-read oracle for the narrowed event-first input; query consumers keep the original shared predicates. */
export function narrowReference(messages: OpenCodeMessage[]) {
  const users = messages.filter(message => isAuthoredUserMessage(message.info));
  const first = users.at(-5) ?? users[0], boundary = first ? messages.indexOf(first) : messages.length;
  const prompt = users.findLast(message => message.parts.some(isUserWrittenTextPart)) ?? null;
  return { prompt, messages: [...(prompt && messages.indexOf(prompt) < boundary ? [prompt] : []), ...messages.slice(boundary)] };
}
export const served: ModelRef = { providerID: 'fixture', id: 'served' };
export const incompatible: ModelRef = { providerID: 'fixture', id: 'other' };
export const user = (id: string, text = 'Authored user task with enough words'): Row => ({ id, type: 'user', text, time: { created: 1 } });
export const start = (id = 'msg_start', key = 'start:1000:first', producer = 'sams'): Row => ({ id, type: 'synthetic',
  text: `distinctive complete state ${key}`, metadata: { stored_notice: { producer, key, kind: 'context' } }, time: { created: 2 } });
export const assistant = (id: string, content: readonly EncodedAssistantContent[] = [{ type: 'text', text: 'Complete assistant response' }]): Row =>
  ({ id, type: 'assistant', agent: 'build', model: served, content, finish: 'stop', time: { created: 3, completed: 4 } });
export const tool = (id: string, text: string, name = 'read'): Row => assistant(id, [{ type: 'tool', id: `call_${id}`, name,
  state: { status: 'completed', input: { filePath: 'synthetic.txt' }, content: [{ type: 'text', text }] }, time: { created: 3, completed: 4 } }]);
export const compact = (id = 'msg_compact', status: 'running' | 'completed' | 'failed' = 'completed', extra: Record<string, unknown> = {}): Row =>
  ({ id, type: 'compaction', status, reason: 'manual', summary: 'Summarized earlier work', time: { created: 5 },
    ...(status === 'failed' ? { error: { type: 'unknown', message: 'Synthetic failure' } } : {}), ...extra } as Row);
export function fixture(rows: Row[] = []) {
  const host = fakeHost('C:/synthetic-p3a');
  const sid = 'ses_p3a';
  host.sessions.set(sid, { id: sid, agent: 'build', model: incompatible }); // SELECTED need not be SERVED.
  const setRows = (values: Row[]) => host.messageRows.set(sid, values.map((message, index) => ({ seq: 10 + index * 7, message })));
  setRows(rows);
  return { host, sid, setRows, adapter: createHistoryAdapter(new S9Source(host.session)) };
}
