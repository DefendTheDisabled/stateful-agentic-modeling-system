import type { Context, ToolInfo } from '@sams/opencode-v2';
import type { ToolDefinition, ToolContext } from '@opencode-ai/plugin';
import { z } from 'zod';
import { createOpenCodeTools, type ModelSetupHost, type SessionOperations } from '../../plugin/tools.js';
import type { SAMSPluginState } from '../../plugin/index.js';
import type { ObservationHost } from '../../plugin/search-observations.js';
import type { Activation } from './activation.js';
import { toolAsk } from './permission.js';
import { sessionOperations } from './session-tools.js';
import { sessionDatabase } from './session-db.js';
import { observationHost } from './observations.js';
import { servedModelReader } from './served-model-reader.js';
import { funnelReader } from './console-funnel.js';
import type { StatusHostView } from '../../types.js';
import { missingSearchReader } from './search-reader.js';

const unavailableReason = 'SAMS session history is unavailable: no native session operations were supplied.';
const unavailable = () => ({ unavailable: true as const, error: unavailableReason, reason: unavailableReason });
export const pendingSessionOperations: SessionOperations = {
  list: unavailable, read: unavailable, search: unavailable, info: unavailable, homeHint: () => unavailableReason,
};
export const pendingObservationHost: ObservationHost = {
  ancestry: () => ({ status: 'unknown', reason: 'SAMS ancestry is unknown: no native observation host was supplied.' }),
  outputLimits: () => ({ status: 'unknown', reason: 'SAMS output limits are unknown: no native observation host was supplied.' }),
};

/** One generic adapter; existing definitions own every schema and handler. */
export async function adaptTools(context: Context, activation: Activation, definitions: Record<string, ToolDefinition>): Promise<void> {
  const registration = await context.tool.transform(editor => {
    for (const [name, definition] of Object.entries(definitions)) {
      editor.add({
        name, description: definition.description, input: z.object(definition.args).passthrough(),
        options: { codemode: false },
        execute: async (input, call) => {
          try {
            const signal = AbortSignal.any([call.signal, activation.abort.signal]);
            return await activation.run(`tool:${name}`, async () => {
              signal.throwIfAborted();
              const normalized: ToolContext & { id: string; signal: AbortSignal } = {
                sessionID: call.sessionID, agent: call.agent, messageID: call.messageID, id: call.id, signal,
                abort: signal, directory: context.location.directory, worktree: context.location.directory,
                metadata: update => { void call.progress(update).catch(() => {}); },
                ask: toolAsk(context, call, signal),
              };
              const text = await definition.execute(input as Parameters<ToolDefinition['execute']>[0], normalized);
              // Disposal drains admitted work: do not misreport a committed write as
              // failed merely because cleanup began. Caller cancellation still wins.
              call.signal.throwIfAborted();
              return { content: [{ type: 'text' as const, text }] };
            }, [], call.sessionID);
          } catch (error) {
            // executePromiseTool (plugin/src/promise/adapter.ts:658–682) converts body
            // rejections into Tool.Error, not defects. Keep permission errors intact;
            // never convert a rejection to successful content or throw in a transform.
            throw error instanceof Error ? error : new Error(String(error), { cause: error });
          }
        },
      } satisfies ToolInfo);
    }
  });
  // Admission closes synchronously. Dispose the domain before the DB, after draining.
  try { activation.own('tool-registration', () => registration.dispose()); }
  catch (error) { await registration.dispose(); throw error; }
}

export async function registerTools(context: Context, activation: Activation, state: SAMSPluginState,
  environment: NodeJS.ProcessEnv = process.env, statusHostView?: StatusHostView,
  suppliedBulk?: ReturnType<typeof sessionDatabase>, modelSetup?: ModelSetupHost): Promise<void> {
  const bulk = suppliedBulk ?? sessionDatabase(context.app.channel, environment);
  if (!suppliedBulk) activation.own('session-bulk-reader', () => bulk.close());
  const reader = state.host?.searchReader ?? missingSearchReader();
  await adaptTools(context, activation, createOpenCodeTools({
    db: state.db!, readDb: state.readDb!, embeddingProvider: state.embeddingProvider,
    sessionManager: state.sessionManager, federationDb: state.federationDb, federationReadDb: state.federationReadDb,
    federation: state.federation,
    projectPath: state.projectPath, sessionDb: state.sessionDb, vecAvailable: state.vecAvailable,
    resolvedConfig: state.resolvedConfig, sessionPipeline: state.sessionPipeline, statusHostView,
    fileSearchReader: reader,
    sessionOperations: sessionOperations(context, state, () => bulk.get(), () => activation.admitting, reader),
    observationHost: observationHost(() => bulk.get()),
    funnelHost: () => funnelReader(bulk.get()),
    hostSessionParent: async id => {
      const session = await context.session.get({ sessionID: id });
      if (session.id !== id) throw new Error('session.get identity mismatch');
      return session.parentID ?? null;
    },
    // CP-stm-126 C2 (ledger C10/C11): per-session S9 read of an assessed session's replies; never the bulk handle.
    hostSessionReader: servedModelReader(context.session),
    ...(modelSetup ? { modelSetup } : {}),
  }));
}
