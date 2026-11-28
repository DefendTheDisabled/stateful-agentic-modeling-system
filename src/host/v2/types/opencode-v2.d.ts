/** Type-only public subset: OpenCode 61f07ceb7258d7ea34229e5f4be348971b8501c5.
 * P3d+P4: optional S14 and CP075 context fields plus native tools/roster surfaces.
 * No runtime host import. Opaque nested payloads below are deliberately not decoded here. */
declare module '@sams/opencode-v2' {
  import type { z } from 'zod';
  export interface Registration { readonly dispose: () => Promise<void> }
  /** Public Promise tool subset: plugin/src/promise/tool.ts and schema/src/tool.ts. */
  export interface ToolContext {
    readonly sessionID: string; readonly agent: string; readonly messageID: string; readonly id: string;
    readonly signal: AbortSignal; readonly progress: (update: Record<string, unknown>) => Promise<void>;
  }
  export interface ToolInfo {
    readonly name: string; readonly description: string; readonly input: z.ZodType;
    readonly options?: { readonly codemode?: boolean };
    readonly execute: (input: unknown, context: ToolContext) => Promise<{ content: readonly { type: 'text'; text: string }[] }>;
  }
  export type ToolAfter = {
    readonly tool: string; readonly sessionID: string; readonly agent: string;
    readonly messageID: string; readonly id: string; readonly input: unknown;
  } & ({ readonly status: 'completed'; result: { readonly output?: unknown; readonly metadata?: unknown; readonly content?: unknown } }
    | { readonly status: 'error'; error: { readonly message: string; readonly metadata?: unknown } });
  export interface PermissionInput {
    sessionID: string; agent?: string; action: string; resources: readonly string[]; save?: readonly string[];
    metadata?: Record<string, unknown>; source?: { type: 'tool'; messageID: string; id: string };
  }
  export interface Location { directory: string; workspaceID?: string; project: { id: string; directory: string; canonical: string } }
  export interface AgentListOutput { readonly location: { readonly directory: string }; readonly data: ReadonlyArray<{ readonly id: string }> }
  export interface ModelRef { readonly providerID: string; readonly id: string; readonly variant?: string }
  /** P5: plugin/promise/{agent,skill}.ts and schema/{agent,skill}.ts at the pinned Core. */
  export interface PermissionRule { action: string; resource: string; effect: 'allow' | 'ask' | 'deny' }
  export interface AgentInfo {
    id: string; name: string; model?: ModelRef; system?: string; description?: string;
    mode: 'primary' | 'subagent' | 'all'; hidden: boolean; color?: string; steps?: number;
    request: { settings: Record<string, unknown>; headers: Record<string, string>; body: Record<string, unknown> };
    permissions: PermissionRule[]; modelProfiles?: Array<{ alias: string; model: ModelRef }>;
  }
  export interface SkillInfo { id: string; name: string; description?: string; path: string; content: string }
  export interface AgentEditor { update(id: string, update: (agent: AgentInfo) => void): void }
  export interface SkillEditor { add(skill: SkillInfo): void }
  export interface LocationRef { readonly directory: string; readonly workspaceID?: string }
  export type ForkBoundary = { readonly type: 'before' | 'through'; readonly messageID: string };
  /** Consumed Session.Info subset; Promise get returns the encoded Info, with no envelope. */
  export interface SessionInfo {
    readonly id: string; readonly parentID?: string; readonly agent?: string; readonly model?: ModelRef;
    /** Optional in the minimal test subset; native Session.Info always has projectID/time. */
    readonly projectID?: string; readonly title?: string; readonly metadata?: Record<string, unknown>;
    readonly time?: { readonly created: number; readonly updated: number; readonly [key: string]: number | undefined };
    /** Promise get uses PublicSessionInfo: required directory, no workspaceID. */
    readonly location: { readonly directory: string }; readonly fork?: { readonly sessionID: string; readonly boundary: ForkBoundary };
    readonly revert?: { readonly messageID: string; readonly partID?: string; readonly snapshot?: string;
      readonly files?: readonly unknown[]; readonly restoreFiles?: readonly string[]; readonly messagesOnly?: boolean };
  }
  export type MessageType = 'agent-switched' | 'model-switched' | 'location-switched' | 'user'
    | 'synthetic' | 'system' | 'skill' | 'shell' | 'assistant' | 'compaction' | 'idle';
  export interface MessagesInput {
    sessionID: string; order?: 'asc' | 'desc'; limit?: number; type?: MessageType;
    /** Exclusive insertion position, NOT a modification cursor; S9 returns no seq. */
    afterSeq?: number;
    cursor?: { id: string; direction: 'previous' | 'next' };
  }
  export interface ChangesInput { sessionID: string; after?: string }
  export interface ChangesResult {
    readonly revision: string; readonly reset: boolean;
    /** Original stored positions, never update stamps. Rows arrive whole, in ascending seq order. */
    readonly entries: ReadonlyArray<{ readonly seq: number; readonly message: EncodedSessionMessage }>;
  }
  export interface EncodedMessageBase {
    readonly id: string; readonly metadata?: Record<string, unknown>;
    /** Promise output uses epoch milliseconds, not Date/Effect DateTime. No seq is returned. */
    readonly time: { readonly created: number; readonly completed?: number; readonly streamed?: number };
  }
  export type EncodedAssistantContent =
    | { readonly type: 'text'; readonly text: string; readonly native?: Record<string, unknown> }
    | { readonly type: 'reasoning'; readonly text: string; readonly native?: Record<string, unknown>; readonly time?: { readonly created: number; readonly completed?: number } }
    | { readonly type: 'tool'; readonly id: string; readonly name: string; readonly executed?: boolean;
        readonly native?: Record<string, unknown>; readonly state: { readonly status: 'streaming' | 'running' | 'completed' | 'error'; readonly [key: string]: unknown };
        readonly time: { readonly created: number; readonly ran?: number; readonly completed?: number } };
  /** Current encoded row union. Nested schema values not yet consumed remain opaque; never v1 parts or SQL wrappers. */
  export type EncodedSessionMessage = EncodedMessageBase & (
    | { readonly type: 'user'; readonly text: string; readonly files?: readonly unknown[]; readonly agents?: readonly unknown[]; readonly skills?: readonly unknown[] }
    | { readonly type: 'synthetic' | 'system'; readonly text: string; readonly description?: string }
    | { readonly type: 'assistant'; readonly agent: string; readonly model: ModelRef; readonly content: readonly EncodedAssistantContent[];
        readonly finish?: string; readonly error?: Record<string, unknown>; readonly native?: Record<string, unknown>; readonly [key: string]: unknown }
    | { readonly type: 'compaction'; readonly status: 'running'; readonly reason: 'auto' | 'manual'; readonly summary: string;
        readonly retry?: { readonly attempt: number; readonly at: number; readonly error: Record<string, unknown> } }
    | { readonly type: 'compaction'; readonly status: 'completed'; readonly reason: 'auto' | 'manual'; readonly summary: string;
        readonly model?: ModelRef; readonly native?: Record<string, unknown>; readonly cost?: number; readonly tokens?: unknown }
    | { readonly type: 'compaction'; readonly status: 'failed'; readonly reason: 'auto' | 'manual'; readonly error: Record<string, unknown>;
        readonly cost?: number; readonly tokens?: unknown }
    | { readonly type: 'idle'; readonly outcome: 'succeeded' | 'failed' | 'interrupted'; readonly error?: Record<string, unknown> }
    | { readonly type: 'agent-switched'; readonly agent: string; readonly previous?: string }
    | { readonly type: 'model-switched'; readonly model: ModelRef; readonly previous?: ModelRef }
    | { readonly type: 'location-switched'; readonly location: LocationRef; readonly projectID?: string; readonly subpath?: string; readonly previous?: unknown }
    | { readonly type: 'skill'; readonly skill: string; readonly name: string; readonly text: string }
    | { readonly type: 'shell'; readonly shellID: string; readonly command: string; readonly status: string; readonly exit?: number; readonly output?: unknown }
  );
  export interface StoredNotice { readonly producer: string; readonly key: string; readonly kind?: 'event' | 'context' }
  /** The generated Promise SDK's JSON value shape for synthetic message metadata. */
  type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
  export interface SyntheticInput {
    sessionID: string; id?: string; text: string; description?: string; metadata?: Readonly<Record<string, JsonValue>>;
    delivery?: 'steer' | 'queue'; resume?: boolean;
  }
  /** Promise synthetic unwraps the endpoint's sole data member. A waiting inbox item is NOT proof of a stored row. */
  export interface SyntheticItem {
    readonly id: string; readonly sessionID: string; readonly type: 'synthetic'; readonly delivery: 'steer' | 'queue';
    readonly payload: { readonly text: string; readonly description?: string; readonly metadata?: Record<string, unknown> };
    readonly time: { readonly created: number };
  }
  /** ai/src/schema/messages.ts:23–31. System arrays contain parts, never strings. */
  export interface SystemPart {
    readonly type: 'text'; readonly text: string;
    readonly cache?: unknown; readonly metadata?: Record<string, unknown>;
  }
  export interface SessionRequest {
    readonly sessionID: string; readonly model: ModelRef;
    system: SystemPart[]; messages: unknown[]; tail?: unknown[]; options: Record<string, unknown>;
  }
  export interface SessionContext extends SessionRequest {
    readonly notices?: { readonly requestOnly: 'allow' | 'refuse'; readonly source: 'user' | 'plugin' | 'default' };
    readonly declare?: (ids: ReadonlyArray<string>) => void;
    readonly agent: string; tools: Record<string, unknown>;
    readonly compaction?: { readonly auto: boolean; readonly buffer?: number | string; readonly ceiling?: number };
    readonly assistantMessageID?: string; readonly apiModelID?: string;
  }
  export interface SessionCompactionSummary {
    readonly kind: 'initial' | 'update'; instruction: string; accept: { lines: string[] } | 'text'; nudge?: string;
  }
  export interface SessionCompaction extends SessionContext {
    result?: { summary: string; native?: Record<string, unknown>; metadata?: Record<string, unknown>; tokens?: unknown };
    summary?: SessionCompactionSummary;
  }
  export interface SessionPrompt {
    readonly sessionID: string; readonly messageID: string; prompt: { text: string; [key: string]: unknown };
    metadata?: Record<string, unknown>; delivery: 'steer' | 'queue'; notices: Array<{ text: string; stored_notice: StoredNotice }>;
  }
  export interface SessionFork { readonly parentID: string; readonly sessionID: string; readonly rows: ReadonlyArray<readonly [string, string]> }
  export interface SessionTextCompleted {
    readonly sessionID: string; readonly agent: string; readonly model: ModelRef;
    readonly assistantMessageID: string; readonly ordinal: number; text: string;
  }
  export interface SessionHooks {
    context: SessionContext; compaction: SessionCompaction; generate: SessionContext; prompt: SessionPrompt;
    fork: SessionFork; 'text.completed': SessionTextCompleted;
  }
  /** Minimum input accepted by older P1/P2 unit fixtures; NOT the native hook signature. */
  export type ShapingRequest = Pick<SessionContext, 'sessionID' | 'agent' | 'system' | 'tools'>
    & Partial<Omit<SessionContext, 'sessionID' | 'agent' | 'system' | 'tools'>>;
  export type ShapingKind = 'context' | 'compaction' | 'generate';
  export interface EventEnvelope<Type extends string, Data> {
    readonly id: string; readonly type: Type; readonly created: number; readonly data: Data;
    readonly location?: LocationRef; readonly metadata?: Record<string, unknown>;
    readonly durable: { readonly aggregateID: string; readonly seq: number; readonly version: number };
  }
  export type SessionEvent =
    | EventEnvelope<'session.deleted', { sessionID: string }>
    | EventEnvelope<'session.instructions.refreshed', { sessionID: string }>
    | EventEnvelope<'session.moved', { sessionID: string; location: LocationRef; projectID: string; subpath?: string }>
    | EventEnvelope<'session.created', { sessionID: string; projectID: string; location: LocationRef; slug: string; version: string; parentID?: string; agent?: string; model?: ModelRef; [key: string]: unknown }>
    | EventEnvelope<'session.compaction.ended', { sessionID: string; reason: 'auto' | 'manual'; text: string; model?: ModelRef; native?: Record<string, unknown>; [key: string]: unknown }>
    | EventEnvelope<'session.revert.committed', { sessionID: string; to: string }>
    | EventEnvelope<'session.forked', { sessionID: string; parentID: string; boundary: ForkBoundary; [key: string]: unknown }>;
  export interface Context {
    readonly rpc: import('../rpc.js').OutageRpcHost;
    readonly location: Location;
    readonly app: { name: string; version: string; channel: string };
    readonly options: Record<string, unknown>;
    readonly event: { subscribe: (options?: { signal?: AbortSignal }) => AsyncIterable<unknown> };
    readonly tool: {
      transform: (callback: (editor: { add(tool: ToolInfo): void }) => void) => Promise<Registration>;
      hook: (name: 'execute.after', callback: (event: ToolAfter) => void | Promise<void>) => Promise<Registration>;
    };
    readonly permission: { assert: (input: PermissionInput) => Promise<void> };
    readonly agent: { list: () => Promise<AgentListOutput>;
      transform: (callback: (editor: AgentEditor) => void) => Promise<Registration> };
    readonly skill: { transform: (callback: (editor: SkillEditor) => void) => Promise<Registration> };
    readonly session: {
      get: (input: { sessionID: string }) => Promise<SessionInfo>;
      messages?: (input: MessagesInput) => Promise<ReadonlyArray<EncodedSessionMessage>>;
      /** Opaque revisions are session/life/server scoped; reset is applied before reuse. */
      changes?: (input: ChangesInput) => Promise<ChangesResult>;
      refreshInstructions?: (input: { sessionID: string }) => Promise<{ status: 'refreshed'; retired: number } | { status: 'unchanged' }>;
      synthetic: (input: SyntheticInput) => Promise<SyntheticItem>;
      hook: <Name extends keyof SessionHooks>(name: Name, callback: (event: SessionHooks[Name]) => void | Promise<void>,
        options?: SessionHooks[Name] extends { readonly model: unknown } ? { readonly providerID?: string } : never) => Promise<Registration>;
    };
  }
  export type Cleanup = () => Promise<void> | void;
  export interface Plugin { readonly id: string; readonly setup: (context: Context) => Promise<Cleanup | void> | Cleanup | void }
}
