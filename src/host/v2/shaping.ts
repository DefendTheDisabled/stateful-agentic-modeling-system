import type { Context } from '@sams/opencode-v2';
import { SAMS_WRITE_TOOLS } from '../../constants.js';
import type { SAMSPluginState } from '../../plugin/index.js';
import { hasAdoptedLifecycleAuthority } from '../../plugin/lifecycle-authority.js';
import { isStateManager } from '../../plugin/system-instructions.js';
import type { Activation } from './activation.js';

/** D3/D5: request shaping only. Selection, maintenance and notices belong to P3. */
export async function registerShaping(context: Context, activation: Activation, state: SAMSPluginState): Promise<void> {
  for (const kind of ['context', 'compaction', 'generate'] as const) {
    const registration = await context.session.hook(kind, async event => {
      // A failed transform disables the plugin on v2: contain every request failure.
      const hideWrites = () => { for (const name of SAMS_WRITE_TOOLS) delete event.tools[name]; };
      const report = (name: string, detail: Record<string, unknown>) => {
        try { activation.record(name, { owner: activation.owner, kind, ...detail }); } catch { /* diagnostics cannot disable hooks */ }
      };
      let pushedAt: number | undefined;
      try {
        if (!activation.admitting) { hideWrites(); return; }
        await activation.run(`shaping:${kind}`, async () => {
          const agent = event.agent || 'unknown';
          // Never add a tool or change a permission. The host retains user ask/deny.
          // Read the current roster, not an early agent transform or a cached list.
          const manager = !!event.agent && isStateManager(agent)
            && (await context.agent.list()).data.some(configured => configured.id === agent);
          if (!manager) hideWrites();
          if (!state.resolvedConfig.hook_enabled || !state.systemInstructionHandler || !Array.isArray(event.system)) return;

          let sessionIsSubagent: boolean | undefined;
          try {
            const session = await context.session.get({ sessionID: event.sessionID });
            sessionIsSubagent = session.parentID !== undefined;
          } catch (error) {
            // The getter's v1 name heuristic is the fallback; it cannot earn a
            // new per-session snapshot without known ancestry (P2b1 obligation 1).
            report('shaping-ancestry-unavailable', { sessionID: event.sessionID, error: String(error),
              fallback: 'v1 name heuristic; no snapshot freeze guarantee' });
          }
          // Preserve v1's unidentified-child fail-closed exclusion gate.
          if ((agent === 'unknown' || agent === 'primary') && sessionIsSubagent === true) return;
          // This getter refreshes LIVE authority even when its text is frozen.
          const instructions = state.systemInstructionHandler.getStableInstructions(agent, sessionIsSubagent, event.sessionID);
          if (!instructions) return; // null means excluded, not not-adopted
          const adopted = hasAdoptedLifecycleAuthority(state.systemInstructionHandler.getMigrationStatus());
          pushedAt = event.system.length;
          event.system.push({ type: 'text', text: instructions }); // last part; never strip finished text
          // Exactly handleSystemTransform's successful-push + live-adopted predicate.
          // P1's activation-local capability has no realm-readiness fallback.
          if (adopted) state.host?.readiness?.publish(state.projectPath, 'authority');
        }, [], event.sessionID);
      } catch (error) {
        // Roll back only our append, not pre-existing system parts or user tools.
        if (pushedAt !== undefined) event.system.splice(pushedAt, 1);
        hideWrites();
        report('shaping-failed', { error: String(error) });
      }
    });
    activation.register(() => { void registration.dispose().catch(error => {
      try { activation.record('shaping-dispose-failed', { owner: activation.owner, kind, error: String(error) }); } catch { /* nonfatal */ }
    }); });
  }
}
