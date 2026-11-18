import type { Context, ToolContext } from '@sams/opencode-v2';
import type { ToolContext as V1ToolContext } from '@opencode-ai/plugin';
import { SAMS_SQL_MAINTENANCE_PERMISSION } from '../../constants.js';
import { randomUUID } from 'node:crypto';

/** No rule is installed. The host evaluates the user's allow/ask/deny policy. */
export function maintenanceAsk(context: Context, call: ToolContext, signal: AbortSignal): V1ToolContext['ask'] {
  return async input => {
    signal.throwIfAborted();
    const resource = `${SAMS_SQL_MAINTENANCE_PERMISSION}:${call.sessionID || `nosession:${randomUUID()}`}`;
    // Preserve the eight renderer slots and their order, including the reserved query slot.
    const { reason, operation, target_table, expected_rows, query, params, write_tables, affected_entry_ids } = input.metadata;
    await context.permission.assert({
      sessionID: call.sessionID, agent: call.agent, action: SAMS_SQL_MAINTENANCE_PERMISSION,
      resources: [resource], save: [resource],
      metadata: { reason, operation, target_table, expected_rows, query, params, write_tables, affected_entry_ids },
      source: { type: 'tool', messageID: call.messageID, id: call.id },
    });
    // Eventual approval after cancellation must not enter the governed SQL handler.
    signal.throwIfAborted();
    // Do not catch rejections: deny/feedback retain Tool.Error; plain declines propagate.
  };
}
