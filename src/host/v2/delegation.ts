import type { Context, ModelRef, Registration, SessionEvent } from '@sams/opencode-v2';
import type { SAMSPluginState } from '../../plugin/index.js';
import type { Activation } from './activation.js';
import { record } from './normalize.js';
import { modelRef, modelText, readRosterAgents } from './roster.js';

/** Promise tool.ts / core/tool.ts: after runs AFTER output encoding, BEFORE final normalization. */
export type DelegationAfter = {
  readonly tool: string; readonly sessionID: string; readonly agent: string;
  readonly messageID: string; readonly id: string; readonly input: unknown;
} & ({ readonly status: 'completed'; readonly result: { readonly output?: unknown; readonly metadata?: unknown; readonly content?: unknown } }
  | { readonly status: 'error'; readonly error: { readonly message: string; readonly metadata?: unknown } });
export type DelegationContext = Pick<Context, 'location' | 'session' | 'agent'> & {
  readonly tool: { readonly hook: (name: 'execute.after', callback: (event: DelegationAfter) => Promise<void>) => Promise<Registration> };
};
type Fact<T> = { status: 'known'; value: T } | { status: 'unknown'; reason: string };
const known = <T>(value: T): Fact<T> => ({ status: 'known', value });
const unknown = <T>(reason: string): Fact<T> => ({ status: 'unknown', reason });
const nonempty = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const modelKey = (model: ModelRef): string => JSON.stringify([model.providerID, model.id, model.variant ?? 'default']);
type Receipt = 'started' | 'released' | 'joined-async' | 'joined-sync';
const receipts = new Set<unknown>(['started', 'released', 'joined-async', 'joined-sync']);
export interface DelegationObservation {
  sessionID: string; callID: string; messageID: string; caller: string;
  child: Fact<string>; target: Fact<string>; model: Fact<ModelRef>; profile: Fact<string | null>;
  state: 'running' | 'completed' | 'error' | 'unknown'; receipt?: Receipt; reason?: string; continuation: boolean;
}
type State = Pick<SAMSPluginState, 'db' | 'projectPath' | 'sessionManager' | 'resolvedConfig'>;

/** Registers no second event subscriber. Feed created() only from the owned events.ts dispatcher. */
export async function registerDelegation(context: DelegationContext, activation: Activation, state: State,
  observe?: (observation: DelegationObservation) => void) {
  const profiles = new Map<string, { agent: string; model: string; profile: Fact<string | null> }>();
  const report = (kind: string, error: unknown) => {
    try { activation.record('delegation-failed', { kind, reason: String(error) }); } catch { /* nonfatal observer */ }
  };
  const link = (parentID: string, childID: string, agent?: string, model?: ModelRef, switched = false) => {
    if (!state.db) return;
    const manager = state.sessionManager;
    manager.getOrCreateSession(state.db, childID, state.projectPath, agent);
    manager.addToSessionTree(parentID, childID, agent ?? 'unknown', model ? modelText(model) : 'unknown', state.db);
    if (agent && (switched || manager.getSessionTree().get(childID)?.agentName === 'unknown')) {
      manager.setResolvedAgentName(childID, agent, state.db);
    }
    // addToSessionTree intentionally preserves old known labels; a native switch is NEW evidence.
    const node = manager.getSessionTree().get(childID);
    if (node && model && switched) node.model = modelText(model);
  };
  const created = (event: Extract<SessionEvent, { type: 'session.created' }>): void => {
    if (!activation.admitting || !state.resolvedConfig.hook_enabled || !state.db) return;
    const data = event.data;
    // Native creation supplies its Location in data; forks are a different event, never a parent edge.
    if (data.location.directory !== context.location.directory || data.location.workspaceID !== context.location.workspaceID) return;
    const { context: session } = state.sessionManager.getOrCreateSession(state.db, data.sessionID, state.projectPath, data.agent);
    if (data.parentID !== undefined) link(data.parentID, data.sessionID, data.agent, data.model);
    if (data.agent && ['primary', 'unknown', undefined].includes(session.agent_name)) {
      state.sessionManager.setResolvedAgentName(data.sessionID, data.agent, state.db);
    }
  };
  const after = async (event: DelegationAfter): Promise<DelegationObservation | undefined> => {
    if (event.tool !== 'subagent' || !activation.admitting || !state.resolvedConfig.hook_enabled) return;
    try {
      // The native hook is Location-scoped (including workspace); PublicSessionInfo exposes only its directory.
      const parent = await context.session.get({ sessionID: event.sessionID });
      if (parent.id !== event.sessionID || parent.location.directory !== context.location.directory) {
        report('parent', 'parent_ownership_mismatch'); return;
      }
    } catch (error) { report('parent', `parent_read_failed:${String(error)}`); return; }
    if (!activation.admitting) return;
    const input = record(event.input);
    const observation: DelegationObservation = { sessionID: event.sessionID, callID: event.id, messageID: event.messageID,
      caller: event.agent, child: unknown('no_child_receipt'), target: unknown('child_not_read'), model: unknown('child_not_read'),
      profile: unknown('profile_not_read'), state: event.status === 'error' ? 'error' : 'unknown',
      continuation: nonempty(input?.sessionID) };
    let childID: string | undefined, failedChildReceipt = false;
    if (event.status === 'completed') {
      const output = record(event.result.output), metadata = record(event.result.metadata);
      if (nonempty(output?.sessionID) && (output.status === 'running' || output.status === 'completed')
        && typeof output.output === 'string'
        && (metadata?.sessionID === undefined || metadata.sessionID === output.sessionID)
        && (metadata?.status === undefined || metadata.status === output.status)) {
        childID = output.sessionID;
        observation.state = output.status;
        if (receipts.has(metadata?.receipt)) observation.receipt = metadata!.receipt as Receipt;
        // A supplemental/join receipt never proves completion, even if another plugin altered output.status.
        if (observation.receipt?.startsWith('joined-')) observation.state = 'running';
      } else observation.reason = 'invalid_encoded_receipt';
    } else {
      // Native C-5 failure/cancellation headers name a created child even without a structured result.
      childID = /^Subagent (?:failed|cancelled) \(sessionID: ([^\s)]+)\)/.exec(event.error.message)?.[1];
      failedChildReceipt = childID !== undefined;
      childID ??= nonempty(input?.sessionID) ? input.sessionID : undefined;
      observation.reason = 'tool_error';
    }
    if (childID) {
      if (event.status === 'completed' || failedChildReceipt) observation.child = known(childID);
      try {
        const child = await context.session.get({ sessionID: childID });
        if (child.id !== childID || child.parentID !== event.sessionID || child.location.directory !== context.location.directory) {
          observation.child = unknown('child_ownership_mismatch');
          observation.reason = 'child_ownership_mismatch';
        } else {
          observation.child = known(childID);
          observation.target = nonempty(child.agent) ? known(child.agent) : unknown('child_agent_unavailable');
          const model = modelRef(child.model);
          observation.model = model ? known(model) : unknown('child_model_unavailable');
          const cached = profiles.get(childID), signature = model && modelKey(model);
          if (event.status === 'completed' && input && input.agent === child.agent) {
            if (nonempty(input.model_profile)) observation.profile = known(input.model_profile);
            else if (observation.continuation) {
              observation.profile = cached && cached.agent === child.agent && cached.model === signature
                ? cached.profile : unknown('profile_unavailable_on_cold_resume');
            } else {
              const roster = await readRosterAgents(context, 2000, activation.abort.signal);
              if (roster.status === 'unknown') observation.profile = unknown(`roster:${roster.reason}`);
              else {
                const target = roster.agents.find(agent => agent.id === child.agent);
                const first = target?.modelProfiles?.[0];
                observation.profile = !target ? unknown('target_not_in_roster') : !first ? known(null)
                  : model && modelKey(first.model) === signature ? known(first.alias) : unknown('default_profile_model_mismatch');
              }
            }
          } else observation.profile = unknown(event.status === 'error' ? 'failed_call_profile_unconfirmed' : 'target_mismatch');
          if (!activation.admitting) return;
          link(event.sessionID, childID, child.agent, model, true);
          if (state.db) {
            state.sessionManager.getOrCreateSession(state.db, event.sessionID, state.projectPath, event.agent);
            state.sessionManager.setResolvedAgentName(event.sessionID, event.agent, state.db);
          }
          if (child.agent && signature) profiles.set(childID, { agent: child.agent, model: signature, profile: observation.profile });
        }
      } catch (error) {
        const reason = `child_read_failed:${String(error)}`;
        observation.target = unknown(reason); observation.model = unknown(reason); observation.profile = unknown(reason);
      }
    }
    if (!activation.admitting) return;
    // No running enum exists in the shared sink. Keep live receipts in the tree/diagnostic channel;
    // do not turn a successful tool-return into a completed CHILD, or use a terminal 'partial' as 'running'.
    if (state.db && (observation.state === 'completed' || observation.state === 'error')
      && observation.reason !== 'child_ownership_mismatch') {
      try {
        state.db.query(`INSERT OR IGNORE INTO delegation_events
          (delegation_id, session_id, caller_agent_id, callee_agent_id, used_persistent_session, output_mode, outcome_status)
          VALUES (?, ?, ?, ?, ?, 'unknown', ?)`).run(
          `v2:${JSON.stringify([event.sessionID, event.messageID, event.id])}`, event.sessionID, event.agent,
          observation.target.status === 'known' ? observation.target.value : null, Number(observation.continuation),
          observation.state === 'completed' ? 'completed' : failedChildReceipt ? 'aborted' : 'rejected');
      } catch (error) { report('sink', error); }
    }
    try { activation.record('delegation-observed', { ...observation }); observe?.(observation); }
    catch (error) { report('observer', error); }
    return observation;
  };
  const registration = await context.tool.hook('execute.after', async event => {
    if (event.tool !== 'subagent' || !activation.admitting) return;
    try { await activation.run('delegation:after', () => after(event), [], event.sessionID); }
    catch (error) { report('after', error); } // Promise execute.after rejects as a host defect; contain every failure.
  });
  let disposal: Promise<void> | undefined;
  const dispose = () => disposal ??= registration.dispose();
  activation.register(() => { profiles.clear(); void dispose().catch(error => report('dispose', error)); });
  try { activation.own('delegation-hook', dispose); }
  catch (error) { await dispose(); throw error; }
  return { created, after };
}
