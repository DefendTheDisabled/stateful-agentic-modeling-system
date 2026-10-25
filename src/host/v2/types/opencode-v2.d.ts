/** Type-only public subset: OpenCode f4570e46c9, packages/plugin/src/promise/plugin.ts
 * and packages/schema/src/location.ts. No runtime host import. Extend per phase. */
declare module '@sams/opencode-v2' {
  export interface Location { directory: string; workspaceID?: string; project: { id: string; directory: string; canonical: string } }
  export interface AgentListOutput { location: { directory: string }; data: Array<{ id: string; [field: string]: unknown }> }
  export interface Context {
    readonly location: Location;
    readonly app: { name: string; version: string; channel: string };
    readonly options: Record<string, unknown>;
    readonly event: { subscribe: (options?: { signal?: AbortSignal }) => AsyncIterable<unknown> };
  }
  export type Cleanup = () => Promise<void> | void;
  export interface Plugin { readonly id: string; readonly setup: (context: Context) => Promise<Cleanup | void> | Cleanup | void }
}
