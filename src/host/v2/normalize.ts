/** CP107 P3a: S9 has already upgraded old encodings. No SQL/legacy decoder lives here. */
import type { EncodedSessionMessage } from '@sams/opencode-v2';
import type { OpenCodeMessage, OpenCodePart } from '../../plugin/message.js';

export const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

/** Core recent-text.ts / to-llm-message.ts: a refusal is diagnostic storage, never conversational input. */
export const refused = (row: EncodedSessionMessage): boolean => row.type === 'assistant'
  && (row.finish === 'content-filter' || row.error?.type === 'provider.content-filter');

/** All canonical producers are non-authored notices; only SAMS earns SAMS delivery evidence. */
export function nativeNotice(row: EncodedSessionMessage): { producer: string; key: string; kind: 'context' | 'event' } | undefined {
  if (row.type !== 'synthetic') return;
  const marker = record(row.metadata?.stored_notice);
  if (typeof marker?.producer !== 'string' || !marker.producer || typeof marker.key !== 'string' || !marker.key
    || (marker.kind !== 'context' && marker.kind !== 'event')) return;
  return { producer: marker.producer, key: marker.key, kind: marker.kind };
}

export function samsNotice(row: EncodedSessionMessage) {
  const marker = nativeNotice(row);
  return marker?.producer === 'sams' ? marker : undefined;
}

/** Native synthetics remain synthetic user parts; non-SAMS stored notices are not SAMS stimulus. */
export function normalizeMessage(row: EncodedSessionMessage, sessionID = ''): OpenCodeMessage | null {
  const info = { id: row.id, sessionID, role: 'user' as 'user' | 'assistant' };
  switch (row.type) {
    case 'user': return { info, parts: [{ type: 'text', text: row.text }] };
    case 'synthetic': {
      if (row.metadata?.stored_notice !== undefined && !samsNotice(row)) return null;
      const notice = samsNotice(row);
      return { info: { ...info, ...(notice ? { notice } : {}) }, parts: [{ type: 'text', text: row.text, synthetic: true }] };
    }
    case 'assistant': {
      if (refused(row)) return null;
      const parts: OpenCodePart[] = [];
      for (const item of row.content) {
        if (item.type === 'text') parts.push({ type: 'text', text: item.text });
        // Reasoning and non-read payloads are never carried into the activation stimulus.
        else if (item.type === 'tool' && ['read', 'grep', 'glob', 'webfetch'].includes(item.name)) {
          parts.push({ type: 'tool', tool: item.name, callID: item.id,
            state: { status: item.state.status, input: record(structuredClone(item.state.input)),
              ...(item.state.status === 'completed' ? { output: serializeToolContent(item.state.content) } : {}) } });
        }
      }
      return { info: { ...info, role: 'assistant', agent: row.agent }, parts };
    }
    // v1 summaries were assistant text. The P4 comparison settles the final public per-kind table.
    case 'compaction': return row.status === 'completed' && row.native?.messages === undefined
      ? { info: { ...info, role: 'assistant', agent: 'compaction', summary: true }, parts: [{ type: 'text', text: row.summary }] }
      : null;
    // Not public user/assistant text under §5.5; raw row positions are not public offsets.
    default: return null;
  }
}

export function normalizeMessages(rows: readonly EncodedSessionMessage[], sessionID = ''): OpenCodeMessage[] {
  return rows.flatMap(row => { const message = normalizeMessage(row, sessionID); return message ? [message] : []; });
}

/** Core recent-text.ts:101–107, including attachment placeholders. S9 already validated Content. */
export function serializeToolContent(content: unknown): string {
  if (!Array.isArray(content)) return '';
  return content.map(item => {
    if (item.type === 'text') return item.text;
    return `[Attached ${item.mime}${item.name === undefined ? '' : `: ${item.name}`}]`;
  }).join('\n');
}

/** Kept-text serialization can shorten a whole carrier; it must then lose whole-entry credit. */
export function keptCarrierIntact(row: EncodedSessionMessage): boolean {
  if (refused(row)) return false;
  if (row.type === 'synthetic' || row.type === 'user') return true;
  if (row.type !== 'assistant') return false;
  let content = false;
  for (const item of row.content) {
    if (item.type === 'reasoning') continue;
    if (item.type === 'text') { content ||= item.text.length > 0; continue; }
    if (item.state.status !== 'completed') return false;
    content = true;
    if (Array.from(serializeToolContent(item.state.content)).length > 1_250) return false;
  }
  return content;
}
