/**
 * Template File Installer (§2.7, installation.md §2+5)
 *
 * On plugin load, compares package template files against deployed files
 * in the OpenCode configuration directory. Behavior per handoff spec:
 *   - If missing → copy from package templates
 *   - If different → overwrite with package version
 *   - If identical → skip (no-op)
 *
 * Template files are bundled in sams/src/templates/ and deployed to
 * <opencode-config>/agent/, <opencode-config>/skills/, <opencode-config>/plugin/.
 *
 * ⚠ acf-compaction.ts is owned by SAMS (Decision 56) — always synced
 * ⚠ OpenCode config dir resolved via XDG_CONFIG_HOME
 * ⚠ Directory creation is recursive (mkdirSync with recursive: true)
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { samsDebug } from '../core/debug.js';
import { hostXdgDir } from './config.js';

// ─── Types ──────────────────────────────────────────────────

export interface TemplateMapping {
  /** Path relative to sams/src/templates/ */
  source: string;
  /** Path relative to <opencode-config>/ */
  target: string;
}

export type InstallAction = 'installed' | 'updated' | 'skipped';

export interface InstallResult {
  target: string;
  action: InstallAction;
}

// ─── Template Manifest ──────────────────────────────────────

/**
 * All template files that SAMS manages.
 * Source paths are relative to sams/src/templates/.
 * Target paths are relative to the OpenCode config directory.
 */
export const TEMPLATE_MANIFEST: TemplateMapping[] = [
  {
    source: 'agent/state-manager.md',
    target: 'agent/state-manager.md',
  },
  {
    source: 'skills/sams-state-update/SKILL.md',
    target: 'skills/sams-state-update/SKILL.md',
  },
  {
    source: 'skills/sams-schema/SKILL.md',
    target: 'skills/sams-schema/SKILL.md',
  },
  {
    source: 'skills/fallback-state-update/SKILL.md',
    target: 'skills/fallback-state-update/SKILL.md',
  },
  {
    source: 'skills/state-migration/SKILL.md',
    target: 'skills/state-migration/SKILL.md',
  },
  {
    source: 'skills/sams-calibrated-sqlite-migration/SKILL.md',
    target: 'skills/sams-calibrated-sqlite-migration/SKILL.md',
  },
  {
    source: 'skills/sams-backup-restore/SKILL.md',
    target: 'skills/sams-backup-restore/SKILL.md',
  },
  {
    source: 'skills/sams-state-update/references/working-model-curation.md',
    target: 'skills/sams-state-update/references/working-model-curation.md',
  },
  {
    source: 'plugin/acf-compaction.ts',
    target: 'plugin/acf-compaction.ts',
  },
];

// ─── Resolve Templates Directory ────────────────────────────

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

/**
 * Resolve the templates directory path.
 * Templates live at sams/src/templates/ (sibling to sams/src/plugin/).
 */
export function getTemplatesDir(): string {
  // __dirname is sams/src/plugin/, templates are at sams/src/templates/
  return join(__dirname, '..', 'templates');
}

// ─── OpenCode Config Directory ──────────────────────────────

/**
 * Resolve the OpenCode configuration directory the way the host does (CP-stm-092 P6):
 * {XDG_CONFIG_HOME || <home>/.config}/opencode on every platform (hostXdgDir).
 */
export function resolveOpenCodeConfigDir(environment: NodeJS.ProcessEnv = process.env): string {
  return join(hostXdgDir('config', environment), 'opencode');
}

// ─── YAML Frontmatter Preservation ──────────────────────────

/**
 * Extract a field value from YAML frontmatter (between --- delimiters).
 * Returns null if the field is not found or no frontmatter exists.
 */
export function extractFrontmatterField(content: string, field: string): string | null {
  const fmMatch = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!fmMatch) return null;

  const fieldMatch = fmMatch[1].match(new RegExp(`^${field}:\\s*(.+)$`, 'm'));
  return fieldMatch ? fieldMatch[1].trim() : null;
}

/**
 * Replace a field value in YAML frontmatter.
 * Returns the content with the field value replaced, or unchanged if field not found.
 */
export function replaceFrontmatterField(content: string, field: string, newValue: string): string {
  return content.replace(
    new RegExp(`^(${field}:\\s*).+$`, 'm'),
    `$1${newValue}`,
  );
}

// ─── Installation Logic ─────────────────────────────────────

/**
 * Remove a field's line from the YAML frontmatter only (CP-stm-092 P5).
 * Returns the content unchanged if there is no frontmatter or no such line.
 */
export function removeFrontmatterField(content: string, field: string): string {
  const fmMatch = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!fmMatch) return content;
  const block = fmMatch[0];
  const stripped = block.replace(new RegExp(`^${field}:.*\\r?\\n`, 'm'), '');
  return stripped === block ? content : stripped + content.slice(block.length);
}

/**
 * Fields to preserve from existing agent files across template overwrites: the user's model
 * selection, `model:` and `variant:` together (CP-stm-092 P5).
 */
const PRESERVED_FRONTMATTER_FIELDS = ['model', 'variant'];

/**
 * Compare a package template against a deployed file and sync if needed.
 * For agent files: preserves user-configured YAML frontmatter fields (model selection)
 * across template overwrites.
 *
 * @param sourceContent - The package template content
 * @param targetPath - Absolute path to the deployed file
 * @param isAgentFile - Whether this is an agent definition file (has preservable frontmatter)
 * @returns The action taken
 */
export function syncFile(sourceContent: string, targetPath: string, isAgentFile: boolean = false): InstallAction {
  if (!existsSync(targetPath)) {
    // Missing → install
    const dir = dirname(targetPath);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
    writeFileSync(targetPath, sourceContent, 'utf-8');
    return 'installed';
  }

  // Present → compare
  const existingContent = readFileSync(targetPath, 'utf-8');
  if (existingContent === sourceContent) {
    return 'skipped';
  }

  // Different → overwrite, but preserve user settings in agent files
  let contentToWrite = sourceContent;
  if (isAgentFile) {
    for (const field of PRESERVED_FRONTMATTER_FIELDS) {
      const existingValue = extractFrontmatterField(existingContent, field);
      if (existingValue) {
        contentToWrite = replaceFrontmatterField(contentToWrite, field, existingValue);
      }
    }
    // A variant belongs to its model: a user who changed the model and has no variant line gets
    // none, not the template's variant for the template's model (CP-stm-092 P5, 6.2 D6).
    const existingModel = extractFrontmatterField(existingContent, 'model');
    if (existingModel !== null
        && existingModel !== extractFrontmatterField(sourceContent, 'model')
        && extractFrontmatterField(existingContent, 'variant') === null) {
      contentToWrite = removeFrontmatterField(contentToWrite, 'variant');
    }
  }

  // A preserved user model can make the deployed bytes intentionally differ
  // from the package template. Compare after preservation so repeated startup
  // synchronization is a true no-op rather than an endless rewrite.
  if (existingContent === contentToWrite) {
    return 'skipped';
  }

  writeFileSync(targetPath, contentToWrite, 'utf-8');
  return 'updated';
}

/**
 * Install all SAMS template files to the OpenCode config directory.
 *
 * Reads each template from sams/src/templates/, compares against the
 * deployed file in <opencode-config>/, and syncs if needed.
 *
 * @param configDir - Override for the OpenCode config directory (for testing)
 * @param templatesDir - Override for the templates directory (for testing)
 * @returns Array of install results
 */
export function installTemplates(
  configDir?: string,
  templatesDir?: string,
): InstallResult[] {
  const openCodeConfigDir = configDir ?? resolveOpenCodeConfigDir();
  const srcTemplatesDir = templatesDir ?? getTemplatesDir();
  const results: InstallResult[] = [];

  for (const mapping of TEMPLATE_MANIFEST) {
    const sourcePath = join(srcTemplatesDir, mapping.source);
    const targetPath = join(openCodeConfigDir, mapping.target);

    try {
      const sourceContent = readFileSync(sourcePath, 'utf-8');
      // Agent files get frontmatter preservation (model selection survives updates)
      const isAgentFile = mapping.source.startsWith('agent/');
      const action = syncFile(sourceContent, targetPath, isAgentFile);
      results.push({ target: mapping.target, action });
    } catch (err) {
      // If source template is missing, skip (shouldn't happen in normal operation)
      samsDebug.warn('installer', `Failed to process template ${mapping.source}`, {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return results;
}

/**
 * Log installation results to console.
 * Only logs if any files were installed or updated (skip-only is silent).
 */
export function logInstallResults(results: InstallResult[]): void {
  const installed = results.filter(r => r.action === 'installed');
  const updated = results.filter(r => r.action === 'updated');

  if (installed.length === 0 && updated.length === 0) {
    return; // All files up to date — stay silent
  }

  if (installed.length > 0) {
    samsDebug.info('installer', `Installed ${installed.length} template file(s)`, {
      files: installed.map(r => r.target),
    });
  }

  if (updated.length > 0) {
    samsDebug.info('installer', `Updated ${updated.length} template file(s)`, {
      files: updated.map(r => r.target),
    });
  }
}
