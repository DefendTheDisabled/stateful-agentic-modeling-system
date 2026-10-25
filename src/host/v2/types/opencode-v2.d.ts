/** Type-only public subset: OpenCode f4570e46c9, packages/plugin/src/promise/plugin.ts
 * and packages/schema/src/location.ts. No runtime host import. Extend per phase. */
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
  export interface PermissionInput {
    sessionID: string; agent?: string; action: string; resources: readonly string[]; save?: readonly string[];
    metadata?: Record<string, unknown>; source?: { type: 'tool'; messageID: string; id: string };
  }
  export interface Location { directory: string; workspaceID?: string; project: { id: string; directory: string; canonical: string } }
  export interface AgentListOutput { location: { directory: string }; data: Array<{ id: string; [field: string]: unknown }> }
  export interface Context {
    readonly location: Location;
    readonly app: { name: string; version: string; channel: string };
    readonly options: Record<string, unknown>;
    readonly event: { subscribe: (options?: { signal?: AbortSignal }) => AsyncIterable<unknown> };
    readonly tool: { transform: (callback: (editor: { add(tool: ToolInfo): void }) => void) => Promise<Registration> };
    readonly permission: { assert: (input: PermissionInput) => Promise<void> };
  }
  export type Cleanup = () => Promise<void> | void;
  export interface Plugin { readonly id: string; readonly setup: (context: Context) => Promise<Cleanup | void> | Cleanup | void }
}
