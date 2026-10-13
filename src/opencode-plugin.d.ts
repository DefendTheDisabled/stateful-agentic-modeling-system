/**
 * Ambient type declarations for @opencode-ai/plugin.
 *
 * Hand-maintained port of the real plugin contract. The @opencode-ai/plugin
 * package cannot be installed standalone: v1.2.x used workspace:* / catalog:
 * refs, and v1.17.11's index.ts additionally pulls in @opencode-ai/sdk (+ /v2)
 * and ./shell.js — none of which resolve outside the opencode monorepo. So SAMS
 * maintains this stub for compile-time drift detection.
 *
 * Updated for opencode v1.17.11 (was v1.2.10). Sources in the migration tree:
 *   packages/plugin/src/index.ts (Hooks / PluginInput / Plugin, ~lines 222-335)
 *   packages/plugin/src/tool.ts  (ToolContext / ToolResult / tool / ToolDefinition)
 *
 * Fidelity policy (two-part, per the SAMS v1.17.11 S0 adaptation):
 *  - tool.ts portion: ported from the zod-only tool.ts. ToolContext is identical to the
 *    host and ToolDefinition = ReturnType<typeof tool> is adopted. Two intentional
 *    adaptations: (a) ambient rules forbid tool()'s runtime body + `tool.schema = z`, so
 *    tool() is a bodiless signature with an explicit return type; (b) execute returns
 *    Promise<string>, not the host's Promise<ToolResult>, because all 13 SAMS tools
 *    JSON.stringify (the CP-022.15 convention the original v1.2.10 stub also used). The
 *    ToolResult union is host-only; SAMS never returns it, so narrowing hides no real drift.
 *  - index.ts portion (Hooks / PluginInput / Plugin): shape-updated to v1.17.11,
 *    but SDK-owned types (Event, Message, Part, Model, Config, Permission, ...) are
 *    DELIBERATELY kept as `any` — SAMS does not depend on their internal structure.
 *    The nested runtime shapes SAMS reads (event.properties.*, part.data,
 *    messages[].info/parts, tool.execute.after metadata) are verified BEHAVIORALLY
 *    in later phases (S2/S4), NOT by this static stub. A green tsc against this
 *    stub is the STATIC gate only; it does not certify those runtime shapes.
 *
 * If @opencode-ai/plugin ever becomes installable standalone, replace this file
 * with the real package dependency for true type-level drift detection.
 */

declare module '@opencode-ai/plugin' {
  import { z } from 'zod';

  // ─── Tool types (faithful port of packages/plugin/src/tool.ts, v1.17.11) ───

  export type ToolContext = {
    sessionID: string;
    messageID: string;
    agent: string;
    directory: string;
    worktree: string;
    abort: AbortSignal;
    metadata(input: { title?: string; metadata?: { [key: string]: any } }): void;
    ask(input: {
      permission: string;
      patterns: string[];
      always: string[];
      metadata: { [key: string]: any };
    }): Promise<void>;
  };

  // Host tool.ts: `export function tool<Args>(input) { return input }; tool.schema = z`,
  // with execute(...): Promise<ToolResult>, ToolResult = string | { output; metadata?;
  // attachments? }. Two intentional adaptations for SAMS's ambient stub:
  //  1. An ambient `declare module` forbids the runtime body and the `tool.schema = z`
  //     assignment, so tool() is a bodiless signature whose explicit return type equals
  //     `input`; ToolDefinition = ReturnType<typeof tool> resolves to the same object type.
  //  2. execute returns Promise<string>, NOT the host's Promise<ToolResult>: all 13 SAMS
  //     tools return JSON strings (JSON.stringify) — the deliberate CP-022.15 convention,
  //     as the original v1.2.10 stub also declared. Reproducing the full ToolResult union
  //     manufactured false drift in ~60 string-assuming tests for a host return capability
  //     SAMS never uses (a string is always a valid ToolResult, so no real drift is hidden).
  //     See migration tree packages/plugin/src/tool.ts for the host's full ToolResult union.
  export function tool<Args extends z.ZodRawShape>(input: {
    description: string;
    args: Args;
    execute(args: z.infer<z.ZodObject<Args>>, context: ToolContext): Promise<string>;
  }): {
    description: string;
    args: Args;
    execute(args: z.infer<z.ZodObject<Args>>, context: ToolContext): Promise<string>;
  };

  export type ToolDefinition = ReturnType<typeof tool>;

  // ─── Plugin types (from packages/plugin/src/index.ts, v1.17.11) ────────────
  // SDK-owned types (Event, Message, Part, Model, Config, ...) kept as `any` by
  // design — see the fidelity policy in the file header.

  export type PluginOptions = Record<string, unknown>;

  /** Host `SessionForkInfo` (packages/plugin/src/index.ts), passed to `experimental.session.forked`. */
  export interface SessionForkInfo {
    readonly sourceSessionID: string;
    readonly targetSessionID: string;
    readonly forkPoint?: string;
    readonly messageIDMap: Readonly<Record<string, string>>;
    readonly partIDMap: Readonly<Record<string, string>>;
    readonly copiedCallIDs: readonly string[];
  }

  export type PluginInput = {
    client: any;
    project: any;
    directory: string;
    worktree: string;
    // Additive in v1.17.11 (index.ts:61-63). Adapter kept `any` (SDK-insulated);
    // SAMS does not use experimental_workspace. Optional here so SAMS test mocks of
    // PluginInput need not supply it (SAMS only ever reads directory + client).
    experimental_workspace?: {
      register(type: string, adapter: any): void;
    };
    serverUrl: URL;
    $: any;
  };

  // v1.17.11 adds an optional 2nd `options?` arg (index.ts:74); backward-compatible
  // with SAMS's single-arg `samsPlugin` (fewer params satisfy the wider signature).
  export type Plugin = (input: PluginInput, options?: PluginOptions) => Promise<Hooks>;

  export interface Hooks {
    event?: (input: { event: any }) => Promise<void>;
    config?: (input: any) => Promise<void>;
    tool?: {
      [key: string]: ToolDefinition;
    };
    auth?: any;
    'chat.message'?: (
      input: {
        sessionID: string;
        agent?: string;
        model?: { providerID: string; modelID: string };
        messageID?: string;
        variant?: string;
      },
      output: {
        message: any;
        parts: any[];
        /** CP-ocp-048 H10: present (as `[]`) only on a host with stored notices. */
        notices?: Array<{ producer: string; key: string; text: string; kind?: 'event' | 'context' }>;
      },
    ) => Promise<void>;
    'chat.params'?: (input: any, output: any) => Promise<void>;
    'chat.headers'?: (input: any, output: any) => Promise<void>;
    'permission.ask'?: (input: any, output: { status: 'ask' | 'deny' | 'allow' }) => Promise<void>;
    'command.execute.before'?: (
      input: { command: string; sessionID: string; arguments: string },
      output: { parts: any[] },
    ) => Promise<void>;
    'tool.execute.before'?: (
      input: { tool: string; sessionID: string; callID: string },
      output: { args: any },
    ) => Promise<void>;
    'shell.env'?: (
      input: { cwd: string; sessionID?: string; callID?: string },
      output: { env: Record<string, string> },
    ) => Promise<void>;
    'tool.execute.after'?: (
      input: { tool: string; sessionID: string; callID: string; args: any },
      output: {
        title: string;
        output: string;
        metadata: any;
      },
    ) => Promise<void>;
    'experimental.chat.messages.transform'?: (
      // CP-ocp-048 H4: every field optional; an older host passes `{}`.
      input: {
        sessionID?: string;
        responseID?: string;
        model?: { providerID: string; modelID: string };
        notices?: {
          requestOnly?: 'allow' | 'refuse';
          store?: (input: {
            producer: string;
            key: string;
            text: string;
            kind?: 'event' | 'context';
          }) => Promise<'stored' | 'existing' | 'refused'>;
        };
        presentation?: { declare?: (ids: string[]) => void };
        purpose?: 'prompt' | 'compaction';
      },
      output: {
        messages: {
          info: any;
          parts: any[];
        }[];
      },
    ) => Promise<void>;
    'experimental.chat.system.transform'?: (
      input: { sessionID?: string; model: any },
      output: {
        system: string[];
      },
    ) => Promise<void>;
    'experimental.session.forked'?: (input: SessionForkInfo) => Promise<void>;
    'experimental.session.compacting'?: (
      input: { sessionID: string },
      output: { context: string[]; prompt?: string },
    ) => Promise<void>;
    'experimental.text.complete'?: (
      input: { sessionID: string; messageID: string; partID: string },
      output: { text: string },
    ) => Promise<void>;
    'tool.definition'?: (
      input: { toolID: string },
      output: { description: string; parameters: any },
    ) => Promise<void>;
  }
}
