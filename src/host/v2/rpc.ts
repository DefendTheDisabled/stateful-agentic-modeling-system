import type { LocationRef } from '@sams/opencode-v2';

/** C14: JSON-only portable Rpc definition. Rpc.define at 8408 is an identity
 * function for definitions without errors; keeping the literal avoids a host
 * runtime import in the v1/test graph. Each packet half imports its own copy. */
export const TOASTS = Object.freeze({
  'entered:replace_realm': Object.freeze({
    title: 'SAMS: semantic embeddings unavailable',
    message: 'Semantic embeddings are unavailable in the shared OpenCode service. Keyword/FTS retrieval remains available. Restart the shared service to recover; reopening this window is not enough.',
    variant: 'warning', duration: 16000,
  } as const),
  'entered:may_self_clear': Object.freeze({
    title: 'SAMS: semantic embeddings unavailable',
    message: 'An embedding operation has not settled in the shared OpenCode service. Semantic embeddings are unavailable; keyword/FTS retrieval remains available. This may clear when the operation settles.',
    variant: 'warning', duration: 16000,
  } as const),
  'entered:broker_may_recover': Object.freeze({
    title: 'SAMS: semantic embeddings unavailable',
    message: 'The separate embedding service is not returning results. Semantic embeddings are unavailable; keyword/FTS retrieval remains available. This may clear when the embedding service returns.',
    variant: 'warning', duration: 16000,
  } as const),
  'entered:operator_change': Object.freeze({
    title: 'SAMS: semantic embeddings unavailable',
    message: 'SAMS could not start its separate embedding service in this OpenCode process, so semantic search is unavailable. Keyword/FTS retrieval remains available. Restarting alone will not change this: it needs a change of platform support, installation or configuration; sams_status shows the cause.',
    variant: 'warning', duration: 16000,
  } as const),
  'escalated:replace_realm': Object.freeze({
    title: 'SAMS: embedding fault is now terminal',
    message: 'The embedding fault in the shared OpenCode service is now terminal and will not clear on its own. Restart the shared service to recover; reopening this window is not enough. Keyword/FTS retrieval remains available.',
    variant: 'warning', duration: 16000,
  } as const),
  'cleared:broker_may_recover': Object.freeze({
    title: 'SAMS: semantic embeddings restored',
    message: 'The separate embedding service is returning results again. Semantic embeddings are available in the shared OpenCode service.',
    variant: 'info', duration: 8000,
  } as const),
  'disabled:newer_database': Object.freeze({
    title: 'SAMS: off for this project',
    message: "This project's SAMS database was migrated by a newer SAMS version, so SAMS is off here and has changed nothing.",
    variant: 'warning', duration: 16000,
  } as const),
  'disabled:backup_failed': Object.freeze({
    title: 'SAMS: off for this project',
    message: "This SAMS version needs to upgrade this project's database and backs it up first. The backup could not be made, so SAMS is off here and has changed nothing.",
    variant: 'warning', duration: 30000,
  } as const),
  'disabled:outside_project_roots': Object.freeze({
    title: 'SAMS: off for this folder',
    message: "SAMS is off here and has changed nothing. To use it here, add this folder or one above it to projectRoots in the SAMS plugin options of your OpenCode config, keep it out of projectRootsExclude, then restart OpenCode.",
    variant: 'info', duration: 8000,
  } as const),
  'disabled:unsafe_project_location': Object.freeze({
    title: 'SAMS: off for this folder',
    message: "SAMS doesn't run in a home folder or at the top of a drive, so it is off here and has changed nothing. Open OpenCode in a project folder to use SAMS.",
    variant: 'info', duration: 8000,
  } as const),
  'disabled:invalid_options': Object.freeze({
    title: 'SAMS: off (configuration error)',
    message: "SAMS's plugin options in this OpenCode home are invalid (<option names>), so SAMS is off everywhere in this OpenCode home and has changed nothing.",
    variant: 'warning', duration: 16000,
  } as const),
});
export type OutageSelector = keyof typeof TOASTS;
export const PLUGIN_OPTION_NAMES = ['projectRoots', 'projectRootsExclude', 'federationRoot', 'stateManager'] as const;
export type PluginOptionName = (typeof PLUGIN_OPTION_NAMES)[number];
export interface Toast { readonly title: string; readonly message: string; readonly variant: 'info' | 'warning'; readonly duration: number }
export type Outage = {
  readonly location: LocationRef;
  readonly scope: 'realm' | 'local';
  readonly sessionID?: string;
  readonly episode: string;
  readonly selector: OutageSelector;
  readonly invalidOptions?: readonly PluginOptionName[];
  readonly setupAction?: string;
};
export function outageToast(event: Outage): Toast {
  const toast = TOASTS[event.selector];
  if ((event.selector === 'entered:operator_change' || event.selector === 'disabled:backup_failed') && event.setupAction) {
    return { ...toast, message: event.setupAction };
  }
  return event.selector === 'disabled:invalid_options'
    ? { ...toast, message: toast.message.replace('<option names>', event.invalidOptions!.join(', ')) } : toast;
}
export interface Availability { readonly location: LocationRef; readonly realmID: string; readonly realmEnabled?: boolean; readonly outages: readonly Outage[] }
const location = { type: 'object', properties: { directory: { type: 'string' }, workspaceID: { type: 'string' } },
  required: ['directory'], additionalProperties: false } as const;
const outage = { type: 'object', properties: { location, scope: { enum: ['realm', 'local'] },
  sessionID: { type: 'string' }, episode: { type: 'string' }, selector: { enum: Object.keys(TOASTS) }, setupAction: { type: 'string' },
  invalidOptions: { type: 'array', items: { enum: PLUGIN_OPTION_NAMES }, minItems: 1, uniqueItems: true } },
  required: ['location', 'scope', 'episode', 'selector'], additionalProperties: false } as const;
export const rpc = { id: 'sams', methods: { currentAvailability: {
  input: { type: 'object', properties: {}, additionalProperties: false },
  output: { type: 'object', properties: { location, realmID: { type: 'string' }, realmEnabled: { type: 'boolean' }, outages: { type: 'array', items: outage } },
    required: ['location', 'realmID', 'outages'], additionalProperties: false },
} }, events: { outage: { schema: outage } } } as const;
export default rpc;

export interface OutageRpcHost {
  register(definition: typeof rpc, handlers: { currentAvailability(input: unknown): Promise<Availability> }):
    Promise<{ dispose(): Promise<void>; events: { emit(name: 'outage', data: Outage): Promise<void> } }>;
}
export function sameLocation(a: LocationRef | undefined, b: LocationRef | undefined): boolean {
  return !!a && !!b && a.directory === b.directory && a.workspaceID === b.workspaceID;
}
