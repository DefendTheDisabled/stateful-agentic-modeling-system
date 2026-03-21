/**
 * Ambient type declarations for @opencode-ai/plugin.
 *
 * CP-022.15: The @opencode-ai/plugin package cannot be installed as a file:
 * dependency because it uses workspace:* and catalog: references that only
 * resolve inside the opencode monorepo. These declarations are copied from
 * the actual source at:
 *   packages/plugin/src/index.ts (v1.2.10)
 *   packages/plugin/src/tool.ts
 *
 * Types not directly used by SAMS (Event, Message, Part, Model, etc.) are
 * typed as `any` since SAMS doesn't depend on their internal structure.
 * The critical shapes — Plugin, PluginInput, Hooks, ToolDefinition,
 * ToolContext — are faithfully reproduced.
 *
 * If the opencode plugin package becomes installable standalone, replace
 * this file with a proper package dependency.
 */

declare module '@opencode-ai/plugin' {
  import { z } from 'zod';

  // ─── Tool types (from packages/plugin/src/tool.ts) ─────────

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

  export type ToolDefinition = {
    description: string;
    args: z.ZodRawShape;
    execute(args: any, context: ToolContext): Promise<string>;
  };

  // ─── Plugin types (from packages/plugin/src/index.ts) ──────

  export type PluginInput = {
    client: any;
    project: any;
    directory: string;
    worktree: string;
    serverUrl: URL;
    $: any;
  };

  export type Plugin = (input: PluginInput) => Promise<Hooks>;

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
      output: { message: any; parts: any[] },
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
      input: {},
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
