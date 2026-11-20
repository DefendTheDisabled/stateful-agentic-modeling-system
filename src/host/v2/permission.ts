import type { Context, ToolContext } from '@sams/opencode-v2';
import type { ToolContext as V1ToolContext } from '@opencode-ai/plugin';
import { SAMS_MODEL_INSTALL_PERMISSION, SAMS_SQL_MAINTENANCE_PERMISSION } from '../../constants.js';
import { randomUUID } from 'node:crypto';

/** CP-stm-097 B (D17): the model install's plan passes OpenCode's permission check. No rule is shipped, so the
 * default allow policy returns at once; an ask rule shows the plan; deny or a decline rejects and no job starts. */
export function modelInstallAsk(context: Context, call: ToolContext, signal: AbortSignal): V1ToolContext['ask'] {
  return async input => {
    signal.throwIfAborted();
    const option = input.patterns[0] ?? '';
    await context.permission.assert({
      sessionID: call.sessionID, agent: call.agent, action: SAMS_MODEL_INSTALL_PERMISSION,
      resources: [option], save: [option], metadata: input.metadata,
      source: { type: 'tool', messageID: call.messageID, id: call.id },
    });
    signal.throwIfAborted();
  };
}
/** One ask per tool call, routed by the permission the tool names. */
export function toolAsk(context: Context, call: ToolContext, signal: AbortSignal): V1ToolContext['ask'] {
  const maintenance = maintenanceAsk(context, call, signal), model = modelInstallAsk(context, call, signal);
  return input => input.permission === SAMS_MODEL_INSTALL_PERMISSION ? model(input) : maintenance(input);
}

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
