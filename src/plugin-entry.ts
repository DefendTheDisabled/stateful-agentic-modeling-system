/**
 * SAMS Plugin entry point for OpenCode.
 * Single export — OpenCode iterates all module exports and calls each as Plugin.
 * This file MUST export only the plugin function.
 *
 * CP-022.15: Import real Plugin type from @opencode-ai/plugin for compile-time
 * API drift detection. `satisfies Plugin` ensures samsPlugin conforms to the
 * Plugin type without widening the export type.
 */
import type { Plugin } from "@opencode-ai/plugin";
import { samsPlugin } from "./plugin/index.js";
export default samsPlugin satisfies Plugin;
