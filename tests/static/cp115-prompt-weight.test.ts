/**
 * CP-stm-115: SAMS prompt weight. Each relocated claim keeps a home, each removed duplicate is gone
 * from the place it left, the registry route defers to the deployment, and the loader stops sending
 * a prompt file's provenance comment while the file keeps it.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadBaseInstructions, loadPrompt, loadSamsCheckInstructions, loadStateUpdateInstructions, stripLeadingComment } from '../../src/prompts/loader.js';

const ROOT = join(import.meta.dir, '..', '..');
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8').replace(/\r\n/g, '\n');
const count = (text: string, needle: string) => text.split(needle).length - 1;

const BASE_FILE = read('src/prompts/system-instructions/base.md');
const UPD_FILE = read('src/prompts/system-instructions/state-update.md');
const SSU = read('src/templates/skills/sams-state-update/SKILL.md');
const MIG = read('src/templates/skills/state-migration/SKILL.md');
const SM = read('src/templates/agent/state-manager.md');
const SETUP = read('src/prompts/system-instructions/setup.md');

describe('CP-stm-115 L0: provenance comments stay in the files and are not sent', () => {
  test('stripLeadingComment removes only a comment that opens the text, with its line break', () => {
    expect(stripLeadingComment('<!-- Edited by: X -->\r\n## A\n<!-- kept -->\n')).toBe('## A\n<!-- kept -->\n');
    expect(stripLeadingComment('<!-- one\nline two -->\n# B')).toBe('# B');
    expect(stripLeadingComment('## A\n<!-- not leading -->\n')).toBe('## A\n<!-- not leading -->\n');
    expect(stripLeadingComment('<!-- unterminated\n## A')).toBe('<!-- unterminated\n## A');
    expect(stripLeadingComment('text <!-- inline -->\n')).toBe('text <!-- inline -->\n');
    // Audit A1: the comment ends at its first terminator; text after it on the same line, and a later
    // comment, are never removed.
    expect(stripLeadingComment('<!-- h --># MUST_KEEP\n<!-- later -->\n# Tail')).toBe('<!-- h --># MUST_KEEP\n<!-- later -->\n# Tail');
    expect(stripLeadingComment('<!-- h -->  \t\n# A')).toBe('# A');
    // Conservative edges stay unchanged: BOM, leading whitespace, empty input, a comment with no line break.
    expect(stripLeadingComment('\uFEFF<!-- h -->\n# A')).toBe('\uFEFF<!-- h -->\n# A');
    expect(stripLeadingComment(' <!-- h -->\n# A')).toBe(' <!-- h -->\n# A');
    expect(stripLeadingComment('')).toBe('');
    expect(stripLeadingComment('<!-- h -->')).toBe('<!-- h -->');
  });

  test('each layer file still opens with its comment; the loaded text does not', () => {
    for (const [file, loaded] of [
      ['src/prompts/system-instructions/base.md', loadBaseInstructions()],
      ['src/prompts/system-instructions/state-update.md', loadStateUpdateInstructions()],
      ['src/prompts/system-instructions/sams-check.md', loadSamsCheckInstructions()],
    ] as const) {
      const raw = readFileSync(join(ROOT, file), 'utf8');
      expect(raw.startsWith('<!--')).toBe(true);
      expect(loaded.startsWith('<!--')).toBe(false);
      expect(loaded.includes('Edited by:') || loaded.includes('Author:')).toBe(false);
      expect(raw.endsWith(loaded)).toBe(true);
    }
    // Prompts without a leading comment come back byte-identical.
    expect(loadPrompt('system-instructions/setup.md')).toBe(readFileSync(join(ROOT, 'src/prompts/system-instructions/setup.md'), 'utf8'));
  });
});

describe('CP-stm-115 B/U: director duties live in the State-update layer', () => {
  test('Base keeps the writer rule in its guard and the reminder request without storage fields', () => {
    for (const gone of ['### Cross-Project State & Registry', 'federation database',
      'If you are not state-manager, do not write state entries directly', "`injection_priority: 'ALWAYS_LOADED'`"]) {
      expect(BASE_FILE).not.toContain(gone);
    }
    // Review R1: the guard states the writer rule for Base-only agents. Review R2: the reminder request stays.
    expect(count(BASE_FILE, 'Only state-manager writes SAMS state. Instructions below to task it apply to other agents; state-manager executes the corresponding operations directly and never self-tasks.')).toBe(1);
    expect(count(BASE_FILE, '### Persistent Reminders & TODOs')).toBe(1);
    expect(BASE_FILE).toContain('task state-manager to record it as an every-session reminder');
    expect(BASE_FILE).toContain('task **state-manager**');
  });

  test('the State-update layer has one tasking section, the reminder request and the registry route', () => {
    for (const gone of ['## Five Principles', '## How to Prepare', '## Maintenance Edit Boundary', '§8.6.3', "target: 'federation'",
      'If you are state-manager']) {
      expect(UPD_FILE).not.toContain(gone);
    }
    expect(count(UPD_FILE, '## Tasking State-Manager')).toBe(1);
    expect(UPD_FILE).toContain('**Make sure `/sams-state-update` is loaded** before tasking state-manager');
    expect(UPD_FILE).toContain('Async tasking is ideal');
    expect(UPD_FILE).not.toContain('Persistent Reminders');
    expect(UPD_FILE).toContain('Where your other instructions name a registry for such items, record it there; otherwise ask state-manager to register the approved item in SAMS\'s cross-project registry.');
    expect(UPD_FILE).toContain('needs the user\'s approval');
  });
});

describe('CP-stm-115 S: the directors\' skill asks; state-manager\'s homes hold the mechanics', () => {
  test('state-manager mechanics have left /sams-state-update', () => {
    for (const gone of ['### Maintenance Mode Is Not State Evolution', 'Class B', 'type_reclassify_redirect', 'REINFORCE may discard',
      'Session-start selection represents eligible pins', '### Observations from First Execution', 'pattern 9', 'Tier-1 cap',
      '(§2.6)', 'DTD Registry', 'for the one-time pass arrange', 'fewer than 30 subsequent active project days']) {
      expect(SSU).not.toContain(gone);
    }
    expect(SSU).toContain('### Corrections');
    expect(SSU).toContain('a recovery edit needs no approval from the user');
    expect(SSU).toContain('`/state-migration` holds its method');
  });

  test('the binding rating statements stay in /sams-state-update (state-model:1337, :1197; final3 F-19)', () => {
    expect(SSU).toContain('A score below 0.1 is for an entry you used that misled or was wrong; it carries no penalty');
    expect(SSU).toContain('| below 0.1 | You used it and it misled, or was wrong, in this use — not merely unhelpful |');
    expect(SSU).toContain('Reserve\n`useful_score < 0.1` for entries you used that were wrong or misleading');
    expect(SSU).toContain('give it whenever the score is below 0.1');
    expect(SSU).toContain('**Ratings follow the subject.**');
  });

  test('each relocated mechanic has its state-manager or /state-migration home', () => {
    // S1a: the path table and maintenance boundary.
    expect(SM).toContain('### Tool Selection: State Edits vs Maintenance');
    expect(SM).toContain('By default it runs without a per-operation approval prompt');
    // S2a: the one-time pass, with the two clauses /sams-state-update dropped.
    expect(MIG).toContain('- **One-time convention pass.**');
    expect(MIG).toContain('Run the pass when few sessions are active where practical');
    expect(MIG).toContain('which sessions need not answer by fetching every limit');
    // S2b: a new status entry's metadata.
    expect(SM).toContain("A new status entry follows `/sams-schema`'s Generic project-status convention and is normally `ALWAYS_LOADED`");
    expect(read('src/templates/skills/sams-schema/SKILL.md')).toContain('**Generic project-status convention**');
    // S2c: lease mechanics.
    expect(SM).toContain('**REINFORCE discards the supplied tags**');
    expect(SM).toContain('later ratings do not revive a lapse');
    // S3: retirement needs both flags.
    expect(SM).toContain("set both `injection_priority: 'ARCHIVE'` and `foundational: false`");
    // S6: Session Performance rows.
    expect(SM).toContain('- **Session Performance rows**');
  });
});

describe('CP-stm-115 M and C12: state-manager text', () => {
  test('state-manager carries the every-session reminder recipe and the SPEC confidence bands', () => {
    expect(count(SM, "Record a requested every-session reminder as a `todo` with `injection_priority: 'ALWAYS_LOADED'` and `foundational: true`.")).toBe(1);
    for (const band of ['| `hypothesis` | tentative, under investigation | 0.40–0.60 |', '| `asserted` (default) |', '0.65–0.85 |',
      '| 0.85–0.95 |', '| `eliminated` | disproven; preserved for the record | 0.10–0.20 |']) {
      expect(SM).toContain(band);
    }
    expect(SM).not.toContain('| 0.60–0.70 | Working models, active hypotheses |');
  });

  test('registry naming and the Schema Awareness bullets', () => {
    expect(SM).toContain('## Cross-Project Registry');
    expect(SM).not.toContain('DTD Registry');
    // Review R3: the federation route serves only requests that name SAMS's registry.
    expect(SM).toContain("goes to the Cross-Project Registry below only when the director asks for SAMS's cross-project registry");
    expect(SM).toContain("Register an item here only when the director asks for SAMS's cross-project registry; return a request that does not say which registry to the director.");
    expect(SSU).toContain("a cross-project item goes to the registry your deployment's instructions name, otherwise to SAMS's cross-project registry through state-manager");
    expect(SSU).not.toContain('see Cross-Project State and Registry Items');
    expect(SM).toContain('- **Telemetry corrections**');
    expect(SM).toContain('`/state-migration` owns the insert-once `migration_manifest` path');
    expect(SM).not.toContain('transport aggregate-preflight stdout unchanged');
  });

  test('setup text no longer promises state-manager the State-update layer', () => {
    expect(SETUP).not.toContain('State-manager ALWAYS receives state-update instructions');
    expect(SETUP).toContain('State-manager has its own instructions for carrying out state requests and does not take this layer');
  });
});
