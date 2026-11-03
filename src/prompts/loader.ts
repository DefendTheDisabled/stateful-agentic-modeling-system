/**
 * Prompt Loader — loads .md prompt files at runtime via fs.readFileSync.
 *
 * SAMS is not bundled (runs from source under Bun), so filesystem reads
 * at module load time are reliable and simple. No codegen needed.
 *
 * Pattern matches ICM's `lib/prompts/*.md` → loaded at runtime approach.
 *
 * Directory layout:
 *   sams/src/prompts/
 *     system-instructions/
 *       base.md           — Base layer (all non-excluded agents)
 *       state-update.md   — State-update layer (configured agents)
 *       setup.md          — Setup prompt (unconfigured projects)
 *     compaction/
 *       sams-aware.md     — SAMS-aware compaction prompt
 *       standard-acf.md   — Standard ACF compaction prompt (no SAMS)
 *       fresh-perspective.md — Fresh-perspective agent compaction prompt
 */

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// ─── Resolve prompts directory relative to this file ────────

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const PROMPTS_DIR = __dirname; // This file lives in sams/src/prompts/

// ─── Cached prompt loading ──────────────────────────────────

const promptCache = new Map<string, string>();

/**
 * CP-stm-115: a prompt file may begin with an HTML comment holding its provenance
 * (`<!-- Edited by: … -->`). The comment stays in the file for Git and ACF provenance;
 * models are not sent it. Only a comment that opens the file and ends its own line is
 * removed, with that line break; otherwise the text is returned unchanged. The comment
 * ends at its first `-->` (audit A1: a pattern search could run on to a later comment).
 */
export function stripLeadingComment(text: string): string {
  if (!text.startsWith('<!--')) return text;
  const end = text.indexOf('-->', 4);
  if (end < 0) return text;
  const lineEnd = /^[ \t]*\r?\n/.exec(text.slice(end + 3));
  return lineEnd ? text.slice(end + 3 + lineEnd[0].length) : text;
}

/**
 * Load a prompt file from the prompts directory.
 * Caches the result — prompt files are static and don't change at runtime.
 *
 * @param relativePath - Path relative to the prompts directory (e.g., 'system-instructions/base.md')
 * @returns The prompt text, without a leading provenance comment
 * @throws If the file does not exist or cannot be read
 */
export function loadPrompt(relativePath: string): string {
  const cached = promptCache.get(relativePath);
  if (cached !== undefined) return cached;

  const fullPath = join(PROMPTS_DIR, relativePath);
  const content = stripLeadingComment(readFileSync(fullPath, 'utf-8'));
  promptCache.set(relativePath, content);
  return content;
}

// ─── Named exports for system instruction prompts ───────────

/** Base layer — all non-excluded agents */
export function loadBaseInstructions(): string {
  return loadPrompt('system-instructions/base.md');
}

/** State-update layer — additive on top of Base */
export function loadStateUpdateInstructions(): string {
  return loadPrompt('system-instructions/state-update.md');
}

/** CP-stm-104: SAMS check lines - every non-excluded agent except state-manager, after the Base layer */
export function loadSamsCheckInstructions(): string {
  return loadPrompt('system-instructions/sams-check.md');
}

/** Setup prompt when state_update_agents is not configured */
export function loadSetupInstructions(): string {
  return loadPrompt('system-instructions/setup.md');
}

/** Onboarding prompt when migration_status is 'not_started' */
export function loadOnboardingInstructions(): string {
  return loadPrompt('system-instructions/onboarding.md');
}

// ─── Named exports for compaction prompts ───────────────────

/** SAMS-aware compaction prompt (projects with .state/sams.db) */
export function loadSamsCompactionPrompt(): string {
  return loadPrompt('compaction/sams-aware.md');
}

/** Standard ACF compaction prompt (markdown-only projects) */
export function loadStandardCompactionPrompt(): string {
  return loadPrompt('compaction/standard-acf.md');
}

/** Fresh-perspective agent compaction prompt */
export function loadFreshCompactionPrompt(): string {
  return loadPrompt('compaction/fresh-perspective.md');
}

/**
 * Clear the prompt cache. Useful for testing or when prompt files
 * have been updated at runtime (unlikely in normal operation).
 */
export function clearPromptCache(): void {
  promptCache.clear();
}
