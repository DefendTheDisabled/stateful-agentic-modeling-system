import type { Context, SessionInfo } from '@sams/opencode-v2';

/** Promise get is unwrapped; agent.list deliberately is not. Never switch the host's agent. */
export async function admissionIdentity(context: Context, sessionID: string) {
  const session = await context.session.get({ sessionID });
  if (session.id !== sessionID || session.location.directory !== context.location.directory) {
    throw new Error('Session does not belong to this Location');
  }
  const agent = session.agent ?? (await context.agent.list()).data[0]?.id;
  if (!agent) throw new Error('Session agent and Location default are unavailable');
  return { session, agent, isSubagent: session.parentID !== undefined };
}

/** PublicSessionInfo cannot prove workspace identity: contradictory workspace evidence stays refused. */
export async function ownsSession(context: Context, sessionID: string,
  location?: { directory: string; workspaceID?: string }): Promise<boolean> {
  if (location?.workspaceID !== undefined && location.workspaceID !== context.location.workspaceID) return false;
  if (location?.directory === context.location.directory
    && (context.location.workspaceID === undefined || location.workspaceID === context.location.workspaceID)) return true;
  try {
    const session: SessionInfo = await context.session.get({ sessionID });
    return session.id === sessionID && session.location.directory === context.location.directory
      && context.location.workspaceID === undefined;
  } catch { return false; }
}
