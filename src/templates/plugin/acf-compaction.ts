/**
 * ACF Compaction Hook Plugin
 * 
 * This plugin handles context compaction for the Agentic Collaboration Framework (ACF).
 * It ensures project state is preserved across compaction events by replacing the
 * default compaction prompt with ACF's three-block structure, guiding agents to
 * construct effective continuation context rather than merely recording session events.
 * 
 * OPERATION:
 * 
 * experimental.session.compacting (DURING compaction)
 *   - Replaces default compaction prompt with ACF three-block structure
 *   - Agent outputs: PROJECT_STATE_UPDATE, AGENT_STATE_UPDATE, CONTINUATION_PROMPT
 *   - CONTINUATION_PROMPT instructs resuming agent on state restoration
 *   - SAMS-aware: detects SAMS (.state/sams.db) vs markdown-only mode
 * 
 * EXCEPTION: Associate-Fresh agents receive simplified handling that does NOT
 * reference project-state.md, preserving their "fresh perspective" role.
 * 
 * TIMELINE:
 *   1. Token usage exceeds model-dependent usable input limit (OpenCode core isOverflow)
 *   2. experimental.session.compacting fires → ACF sets three-block prompt
 *   3. Summarization runs → Agent outputs UPDATE blocks + continuation
 *   4. OpenCode sends "Continue" (after delay)
 *   5. Agent reads state files per CONTINUATION_PROMPT instructions
 *   6. Agent applies updates from compaction summary
 * 
 * @see ACF SPEC - State Management Architecture (Part IV)
 */

import type { Plugin } from "@opencode-ai/plugin";
import { Database } from "bun:sqlite";
import { existsSync, appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";

// CP-061 Partition C: the installed compaction plugin is loaded independently
// from the SAMS source tree. Consume the narrow process-global contract directly
// rather than importing a path that does not exist in deployed OpenCode config.
const SAMS_RUNTIME_READINESS_SYMBOL_KEY = 'dtd.sams.runtime-readiness.v1';
const SAMS_RUNTIME_READINESS_SYMBOL = Symbol.for(SAMS_RUNTIME_READINESS_SYMBOL_KEY);

interface SamsRuntimeReadinessConsumerContract {
  readonly contract: 'sams-runtime-readiness';
  readonly version: 1;
  isReady(projectRoot: string): boolean;
}

function getSamsRuntimeReadinessContract(): SamsRuntimeReadinessConsumerContract | undefined {
  const candidate = (globalThis as typeof globalThis & { [key: symbol]: unknown })[
    SAMS_RUNTIME_READINESS_SYMBOL
  ];
  if (typeof candidate !== 'object' || candidate === null) return undefined;

  const contract = candidate as Partial<SamsRuntimeReadinessConsumerContract>;
  if (contract.contract !== 'sams-runtime-readiness'
      || contract.version !== 1
      || typeof contract.isReady !== 'function') {
    return undefined;
  }
  return contract as SamsRuntimeReadinessConsumerContract;
}

/**
 * Minimal readiness consumer for the CP-061 spike.
 *
 * Combined with an independently read exact lifecycle status by the local
 * resolver below. Readiness alone is never adoption authority.
 */
function hasSamsRuntimeReadiness(
  directory: string | undefined,
  worktree: string | undefined,
): boolean {
  const contract = getSamsRuntimeReadinessContract();
  if (!contract) return false;

  const roots = [directory, worktree].filter(
    (root): root is string => typeof root === 'string' && root.length > 0 && root !== '/',
  );
  for (const root of roots) {
    try {
      if (contract.isReady(root)) return true;
    } catch {
      // An incompatible or damaged producer must fail closed for compaction.
    }
  }
  return false;
}

/** Debug mode: set ACF_DEBUG=true environment variable to enable file logging */
const ACF_DEBUG = process.env.ACF_DEBUG === 'true';
const ACF_DEBUG_FILE = "C:/ai-work/DTD/test-home/acf-debug.log";

function debugLog(message: string): void {
  if (!ACF_DEBUG) return;
  try {
    appendFileSync(ACF_DEBUG_FILE, `[${new Date().toISOString()}] ${message}\n`);
  } catch {}
}

/**
 * Determines if ACF compaction handling should apply to this project.
 * ACF is active if project-state.md exists OR SAMS is active (.state/sams.db or sams.json).
 * 
 * Priority: Check directory first (actual project path), then worktree.
 * For non-git projects, worktree is "/" which is useless, so directory is essential.
 */
function shouldApplyACFCompactionHook(directory: string | undefined, worktree: string | undefined): boolean {
  const dirs = [directory, worktree].filter(d => d && d !== "/") as string[];
  for (const dir of dirs) {
    if (hasLegacyStateFiles(dir) ||
        existsSync(join(dir, ".state", "sams.db")) ||
        existsSync(join(dir, "sams.json"))) {
      return true;
    }
  }
  return false;
}

/**
 * Explicit legacy authority evidence. Adopted projects may retain these files
 * frozen, so lifecycle status still takes precedence in the resolver.
 */
function hasLegacyStateFiles(root: string): boolean {
  return [
    'project-state.md',
    'project-state-archive.md',
    'agent-state.md',
    'working-model.md',
  ].some(file => existsSync(join(root, file)));
}

type CompactionBackend = 'sams' | 'legacy' | 'diagnostic' | 'neutral';

type MigrationStatusProbe =
  | { kind: 'absent-db' }
  | { kind: 'unreadable' }
  | { kind: 'status'; value: string | null };

/** Select the first applicable root, preserving directory-before-worktree priority. */
function resolveCompactionProjectRoot(
  directory: string | undefined,
  worktree: string | undefined,
): string | undefined {
  const roots = [directory, worktree].filter(
    (root): root is string => typeof root === 'string' && root.length > 0 && root !== '/',
  );
  return roots.find(root =>
    hasLegacyStateFiles(root)
    || existsSync(join(root, '.state', 'sams.db'))
    || existsSync(join(root, 'sams.json')),
  );
}

/**
 * Read lifecycle authority without creating SQLite sidecars.
 *
 * A closed/checkpointed database is deserialized into memory, which performs
 * no filesystem SQLite open at all. A live WAL database can only be observed
 * when both WAL coordination files already exist; the read-only connection then
 * consumes those existing files so status committed in WAL is not missed.
 */
function readMigrationStatusReadonly(root: string): MigrationStatusProbe {
  const dbPath = join(root, '.state', 'sams.db');
  if (!existsSync(dbPath)) return { kind: 'absent-db' };

  let db: Database | undefined;
  try {
    // A rollback journal means the main image may require recovery. Never infer
    // lifecycle authority from it, and never open it in a way that performs that
    // recovery as a side effect of compaction selection.
    if (existsSync(`${dbPath}-journal`)) {
      return { kind: 'unreadable' };
    }
    const walExists = existsSync(`${dbPath}-wal`);
    const shmExists = existsSync(`${dbPath}-shm`);
    if (walExists && !shmExists) {
      // Reading a live WAL without its coordination file could create a sidecar.
      return { kind: 'unreadable' };
    }
    if (walExists) {
      db = new Database(dbPath, { readonly: true, create: false });
    } else {
      const image = readFileSync(dbPath);
      if (image.length < 20
          || image.toString('utf8', 0, 16) !== 'SQLite format 3\u0000'
          || (image[18] !== 1 && image[18] !== 2)
          || (image[19] !== 1 && image[19] !== 2)) {
        return { kind: 'unreadable' };
      }
      // A checkpointed WAL database can retain WAL read/write version bytes in
      // its main-file header after the sidecars are gone.  Deserializing that
      // image directly makes SQLite look for a WAL file.  Flip only the in-memory
      // copy to rollback-journal format; the original database bytes are never
      // opened or modified, and no WAL frames exist to apply in this branch.
      image[18] = 1;
      image[19] = 1;
      db = Database.deserialize(image);
    }
    db.exec('PRAGMA query_only = ON');
    const row = db.query<{ value: string }, []>(
      `SELECT value FROM project_meta WHERE key = 'migration_status'`,
    ).get();
    return { kind: 'status', value: row?.value ?? null };
  } catch {
    return { kind: 'unreadable' };
  } finally {
    try { db?.close(); } catch { /* fail closed */ }
  }
}

/**
 * Resolve only the continuation backend. The broad applicability gate remains
 * separate so ordinary projects retain OpenCode's default compaction prompt.
 */
function resolveCompactionBackend(
  directory: string | undefined,
  worktree: string | undefined,
): CompactionBackend {
  const root = resolveCompactionProjectRoot(directory, worktree);
  if (!root) return 'neutral';

  const legacy = hasLegacyStateFiles(root);
  const probe = readMigrationStatusReadonly(root);
  if (probe.kind === 'absent-db') {
    return legacy ? 'legacy' : 'neutral';
  }
  if (probe.kind === 'unreadable') {
    return legacy ? 'diagnostic' : 'neutral';
  }

  if (probe.value === 'adopted') {
    return hasSamsRuntimeReadiness(root, undefined) ? 'sams' : 'neutral';
  }
  if (probe.value === 'not_started'
      || probe.value === 'in_progress'
      || probe.value === 'verified') {
    return legacy ? 'legacy' : 'neutral';
  }
  // Opt-out, missing, quoted/malformed, empty, and unknown values require
  // diagnosis. Frozen markdown is evidence, not ordinary legacy authority.
  return legacy ? 'diagnostic' : 'neutral';
}

/**
 * Gets the project root where project-state.md lives.
 * Returns directory or worktree, whichever contains project-state.md.
 */
function getProjectRoot(directory: string | undefined, worktree: string | undefined): string | undefined {
  if (directory && directory !== "/" && existsSync(join(directory, "project-state.md"))) {
    return directory;
  }
  if (worktree && worktree !== "/" && existsSync(join(worktree, "project-state.md"))) {
    return worktree;
  }
  return undefined;
}

/**
 * Retrieves the agent name for a given session.
 * 
 * The agent is stored in UserMessage.info.agent. We use limit=1 to fetch only
 * the first message (which should be the user message initiating the task).
 * This minimizes data transfer by avoiding the full message history.
 * 
 * @param client - OpenCode SDK client
 * @param sessionID - The session to query
 * @returns The agent name, or undefined if not determinable
 */
async function getSessionAgent(
  client: ReturnType<typeof import("@opencode-ai/sdk").createOpencodeClient>,
  sessionID: string
): Promise<string | undefined> {
  try {
    const response = await client.session.messages({ 
      path: { id: sessionID },
      query: { limit: 1 }
    });
    
    if (response.data && Array.isArray(response.data) && response.data.length > 0) {
      const firstMessage = response.data[0] as { 
        info: { role: string; agent?: string };
        parts: unknown[];
      };
      
      if (firstMessage.info?.role === 'user' && firstMessage.info?.agent) {
        return firstMessage.info.agent;
      }
    }
  } catch {
    // Silently handle - agent will be unknown
  }
  return undefined;
}

/**
 * Fresh-perspective agents intentionally do NOT load project-state.md
 * to provide unanchored analysis. They receive simplified compaction
 * handling that doesn't reference state files.
 */
const FRESH_PERSPECTIVE_AGENTS = ['associate-fresh'];

// ============================================================================
// COMPACTION PROMPTS
// ============================================================================

/**
 * Simplified compaction prompt for fresh-perspective agents.
 * Does NOT reference project-state.md or working-model.md.
 */
const FRESH_PERSPECTIVE_COMPACTION_PROMPT = `You are building continuation context during OpenCode compaction.

CRITICAL: Tools are DISABLED — you cannot read or write files. Your output must capture everything needed for effective resumption.

You are a FRESH-PERSPECTIVE agent. You do NOT use project-state.md or working-model. Your compaction output must NOT reference these files.

Write information-dense, not verbose.

[CONTINUATION_PROMPT]
1. **Task**: What were you working on and why?
2. **Progress**: What analysis is complete vs. in-progress?
3. **Source Files**: Which files were you analyzing?
4. **Findings**: Key observations, conclusions, and uncertainties
5. **Next Steps**: What should happen when work resumes?

Note: You are a fresh-perspective agent. Do NOT read project-state.md or working-model.md upon resumption — your value comes from unanchored analysis.
[/CONTINUATION_PROMPT]`;

/**
 * SAMS-aware ACF compaction prompt for projects with active SAMS.
 * State is automatically re-injected by SAMS — agent tasks state-manager with captured data.
 */
const SAMS_ACF_COMPACTION_PROMPT = `You are building continuation context during OpenCode compaction. The context you produce here will be the foundation the resuming agent works from — build it to enable effective continuation, not just to record what happened.

CRITICAL: Tools are DISABLED during compaction. You cannot read or write files. Your ONLY output is this response — make it count.

Write information-dense, not verbose. Every sentence should carry weight. Distill — don't report.

Produce THREE BLOCKS in order. Use the [TAG] markers exactly as shown — the resuming agent relies on them.

---

## BLOCK 1: PROJECT STATE UPDATE

Capture state-worthy findings from this session. These will be forwarded to state-manager for entry into SAMS.

Prioritize by value — Decisions and Working-Model Updates matter most:

[PROJECT_STATE_UPDATE]
## Session Progress
<What was accomplished — compress to key outcomes, not play-by-play>

## Decisions Made
<Decisions with brief rationale — these prevent re-litigation>

## Working-Model Updates
Apply the evolution protocol:
- REVISE: What understanding changed based on new evidence?
- HYPOTHESIZE: What tentative positions emerged?
- ELIMINATE: What was ruled out (and why)?
- What remains uncertain or unresolved?

## Active Context
<Current focus, immediate next steps, active skills loaded during session>

## Facts & Constraints Discovered
<New verified facts or constraints — omit if none>

## Files Modified
<Files created or modified this session that may need git commit — omit if none>
[/PROJECT_STATE_UPDATE]

---

## BLOCK 2: AGENT STATE UPDATE

Capture subagent activity. If no subagents were invoked, keep this minimal.

[AGENT_STATE_UPDATE]
## Session: [Date]

### Subagents Invoked
| Agent | Task Type | Quality | Notes |
|-------|-----------|---------|-------|
<row per subagent, or "No subagent activity this session.">

### Performance Observations
<New patterns observed — omit section if none>
[/AGENT_STATE_UPDATE]

---

## BLOCK 3: CONTINUATION PROMPT

This is the most important block. The continuation prompt is the cognitive architecture the resuming agent inherits — it must EXECUTE, not merely inform.

[CONTINUATION_PROMPT]
FIRST ACTIONS UPON RESUMPTION:
1. SAMS will automatically re-inject project state — no manual file reading needed
2. Load /sams-state-update skill
3. Task state-manager with the PROJECT_STATE_UPDATE and AGENT_STATE_UPDATE data from this compaction summary
4. Commit any uncommitted work files
5. Reload skills listed below if needed
6. Then proceed with the work below

THE USER'S PROBLEM AND INTENT:
<What the user is trying to accomplish — the actual problem, not just the current task. Preserve the user's original request verbatim where possible. If the user's direction evolved during the session, capture that evolution. Note strong preferences, frustrations, or boundaries the user expressed.>

WHERE WE ARE (PROGRESS + UNDERSTANDING + ACTIVE THREAD):
<What was accomplished, what we learned, and how it changes the picture. Connect progress to the problem — what does the work so far mean for what comes next? Include the active analytical thread: what hypothesis or line of reasoning was in play when compaction hit, what the evidence was suggesting, what was nearly resolved. This section preserves the session's momentum — not just its position.>

WHAT NEEDS TO HAPPEN NEXT:
<Specific next actions in priority order, with enough reasoning that the resuming agent understands WHY each action is next. Note approaches already tried and failed, or explicitly rejected by the user, to prevent repetition.>

OPERATIONAL CONTEXT:
<Files in play with their roles and any uncommitted changes. Active subagent sessions to continue (agent + session_id + purpose). Skills loaded this session that may need reloading and when/why to reload them.>

WHAT MUST NOT HAPPEN:
<Critical constraints, known pitfalls, user-expressed boundaries. Things that would waste the user's time or damage the project if repeated.>
[/CONTINUATION_PROMPT]

---

Begin with Block 1.`;

/**
 * Standard ACF three-block compaction prompt for markdown-only projects (no SAMS).
 * Instructs agent to output structured update blocks.
 */
const STANDARD_ACF_COMPACTION_PROMPT = `You are building continuation context during OpenCode compaction. The context you produce here will be the foundation the resuming agent works from — build it to enable effective continuation, not just to record what happened.

CRITICAL: Tools are DISABLED during compaction. You cannot read or write files. Your ONLY output is this response — make it count.

Write information-dense, not verbose. Every sentence should carry weight. Distill — don't report.

Produce THREE BLOCKS in order. Use the [TAG] markers exactly as shown — the resuming agent relies on them.

---

## BLOCK 1: PROJECT STATE UPDATE

Capture what should be routed to state-manager using markdown_legacy. Do not edit markdown state directly.

Prioritize by value — if output space is limited, Decisions and Working-Model Updates matter most:

[PROJECT_STATE_UPDATE]
## Session Progress
<What was accomplished — compress to key outcomes, not play-by-play>

## Decisions Made
<Decisions with brief rationale — these prevent re-litigation>

## Working-Model Updates
Apply the evolution protocol:
- REVISE: What understanding changed based on new evidence?
- HYPOTHESIZE: What tentative positions emerged?
- ELIMINATE: What was ruled out (and why)?
- What remains uncertain or unresolved?

## Active Context
<Current focus, immediate next steps, active skills loaded during session>

## Facts & Constraints Discovered
<New verified facts or constraints — omit if none>

## Files Modified
<Files created or modified this session that may need git commit — omit if none>
[/PROJECT_STATE_UPDATE]

---

## BLOCK 2: AGENT STATE UPDATE

Capture subagent activity for agent-state.md. If no subagents were invoked, keep this minimal.

[AGENT_STATE_UPDATE]
## Session: [Date]

### Subagents Invoked
| Agent | Task Type | Quality | Notes |
|-------|-----------|---------|-------|
<row per subagent, or "No subagent activity this session.">

### Performance Observations
<New patterns observed — omit section if none>
[/AGENT_STATE_UPDATE]

---

## BLOCK 3: CONTINUATION PROMPT

This is the most important block. The continuation prompt is the cognitive architecture the resuming agent inherits — it must EXECUTE, not merely inform. Build it so the resuming agent naturally arrives at the correct understanding and the correct next action.

This is not a form to fill — it is a cognitive scaffold to construct. The sections below are outcomes to achieve, not fields to populate. Connect the sections into a causal narrative when the connections matter.

[CONTINUATION_PROMPT]
FIRST ACTIONS UPON RESUMPTION:
1. Read the project's active legacy state sources
2. Task state-manager with PROJECT_STATE_UPDATE and AGENT_STATE_UPDATE using markdown_legacy
3. Reload skills listed below if needed
4. Then proceed with the work below

THE USER'S PROBLEM AND INTENT:
<What the user is trying to accomplish — the actual problem, not just the current task. Preserve the user's original request verbatim where possible. If the user's direction evolved during the session, capture that evolution. Note strong preferences, frustrations, or boundaries the user expressed.>

WHERE WE ARE (PROGRESS + UNDERSTANDING + ACTIVE THREAD):
<What was accomplished, what we learned, and how it changes the picture. Connect progress to the problem — what does the work so far mean for what comes next? Include the active analytical thread: what hypothesis or line of reasoning was in play when compaction hit, what the evidence was suggesting, what was nearly resolved. This section preserves the session's momentum — not just its position.>

WHAT NEEDS TO HAPPEN NEXT:
<Specific next actions in priority order, with enough reasoning that the resuming agent understands WHY each action is next. Note approaches already tried and failed, or explicitly rejected by the user, to prevent repetition.>

OPERATIONAL CONTEXT:
<Files in play with their roles and any uncommitted changes. Active subagent sessions to continue (agent + session_id + purpose). Skills loaded this session that may need reloading and when/why to reload them.>

WHAT MUST NOT HAPPEN:
<Critical constraints, known pitfalls, user-expressed boundaries. Things that would waste the user's time or damage the project if repeated.>
[/CONTINUATION_PROMPT]

---

Begin with Block 1.`;

/**
 * Fail-safe continuation when neither adopted+ready SAMS nor explicit legacy
 * authority is established. It preserves task continuity without inventing a
 * state backend or creating markdown.
 */
const NEUTRAL_ACF_COMPACTION_PROMPT = `You are building continuation context during OpenCode compaction.

CRITICAL: Tools are DISABLED. State authority is not established for this process. Do not create markdown state files, do not infer adoption from a database/config file, and do not claim SAMS state will be re-injected.

[CONTINUATION_PROMPT]
Capture the user's problem and intent, completed work, verified findings, files in play, constraints, and exact next steps. On resumption, diagnose or complete SAMS onboarding through the approved state-manager path before any persistent state write. Preserve work continuity without choosing a state backend here.
[/CONTINUATION_PROMPT]`;

/** Legacy files exist, but lifecycle evidence is corrupt/ambiguous/opted out. */
const DIAGNOSTIC_ACF_COMPACTION_PROMPT = `You are building continuation context during OpenCode compaction.

CRITICAL: Tools are DISABLED. Legacy state files exist, but current SAMS lifecycle authority is unavailable, malformed, or opted out. Treat those files as diagnostic evidence only. Do not create or edit markdown state and do not infer SAMS adoption.

[CONTINUATION_PROMPT]
Capture the user's problem, progress, verified findings, files, constraints, and next steps. On resumption, task state-manager to diagnose lifecycle authority. Use markdown_emergency only after confirmed failure and explicit authority; otherwise make no persistent state write.
[/CONTINUATION_PROMPT]`;

// ============================================================================
// PLUGIN EXPORT
// ============================================================================

export const ACFCompactionPlugin: Plugin = async ({ directory, worktree, client }) => {
  // Use OpenCode's proper logging API instead of console.log
  const log = (level: "debug" | "info" | "warn" | "error", message: string, extra?: Record<string, unknown>) => {
    client.app.log({ body: { service: "acf-compaction", level, message, extra } }).catch(() => {});
  };
  
  // Get the actual project root (directory for non-git projects, worktree for git projects)
  const projectRoot = getProjectRoot(directory, worktree);
  
  log("info", "Plugin initializing", { directory, worktree, projectRoot });
  
  const hooks = {
    /**
     * PHASE 1: During Compaction
     * 
     * Replaces the default compaction prompt with ACF's three-block structure.
     * The agent outputs structured UPDATE blocks that will be applied after
     * compaction when tools are restored.
     */
    "experimental.session.compacting": async (input: { sessionID: string }, output: { context: string[]; prompt?: string }) => {
      debugLog(`Hook fired! sessionID=${input.sessionID}, directory=${directory}, worktree=${worktree}, projectRoot=${projectRoot}`);
      log("info", "Compacting hook called", { sessionID: input.sessionID, hasPrompt: !!output.prompt, contextLength: output.context.length });
      
      if (!shouldApplyACFCompactionHook(directory, worktree)) {
        log("debug", "Skipping - no project-state.md", { directory, worktree });
        debugLog(`SKIPPED - shouldApplyACFCompactionHook returned false. directory=${directory}, worktree=${worktree}`);
        return;
      }

      const agentName = await getSessionAgent(client, input.sessionID);
      const isFreshPerspective = agentName && FRESH_PERSPECTIVE_AGENTS.includes(agentName);

      if (isFreshPerspective) {
        output.prompt = FRESH_PERSPECTIVE_COMPACTION_PROMPT;
        log("info", "Using fresh-perspective compaction prompt", { agent: agentName });
        debugLog(`Fresh-perspective prompt set for agent=${agentName}`);
        return;
      }

      const backend = resolveCompactionBackend(directory, worktree);
      output.prompt = backend === 'sams'
        ? SAMS_ACF_COMPACTION_PROMPT
        : backend === 'legacy'
          ? STANDARD_ACF_COMPACTION_PROMPT
          : backend === 'diagnostic'
            ? DIAGNOSTIC_ACF_COMPACTION_PROMPT
            : NEUTRAL_ACF_COMPACTION_PROMPT;
      log("info", "ACF compaction prompt set", { agent: agentName || "unknown", backend });
      debugLog(`${backend} ACF prompt set for agent=${agentName || "unknown"}`);
    },

    // PHASE 2 REMOVED: State file injection caused chat clutter.
    // Instead, the CONTINUATION_PROMPT now instructs the agent to READ the files.
    // This keeps the chat clean while still ensuring state is loaded.
    //
    // Original behavior: Injected full project-state.md as a user message
    // New behavior: Agent reads the file itself (same result, cleaner chat)
  };
  
  log("info", "Plugin initialized", { 
    hooks: Object.keys(hooks), 
    hasCompactingHook: typeof hooks["experimental.session.compacting"] === 'function',
    directory,
    worktree,
    projectRoot,
    acfEnabled: !!projectRoot
  });
  
  return hooks;
};

export default ACFCompactionPlugin;
