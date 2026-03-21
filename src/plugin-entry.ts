/**
 * SAMS Plugin entry point for OpenCode.
 * Single export — OpenCode iterates all module exports and calls each as Plugin.
 * This file MUST export only the plugin function.
 */
import { samsPlugin } from "./plugin/index.js";
export default samsPlugin;
