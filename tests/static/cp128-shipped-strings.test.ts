/**
 * CP-stm-128 stage 6: every model-visible string CP-128 ships equals the text track's final strings, byte for byte.
 *
 * Source: state-model repository, commit 63c8a36d8, `Artifacts_Agents/evidence/cp128/stage6-texts/final/strings.json`
 * (session 5 accepted the texts, ISC 19341; `strings-check.ts` beside it rebuilds each value from proposal §3.5, session
 * 5's overlay and the existing constant). `tests/fixtures/cp128/final-strings.json` is a byte copy, held to its digest
 * below so that it cannot drift from that file unnoticed. Each string is compared as both registrations render it:
 * the native tool (plugin/tools.ts, through the JSON schema a host is shown) and the scaffold (plugin/mcp-bridge.ts).
 * Every row of the file must be matched here, so a string added to the file without a home in the code fails too.
 * Author: Partner-Opus 2026-11-16 (ses_e1aaa707affeSrtDJFmmDyyO72).
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import { z } from 'zod';
import {
  AS_ON_SUPERSEDE_DESCRIPTION, createOpenCodeTools, LINKS_ARGS, LINKS_DESCRIPTION, SEARCH_LINKS_CLAUSE,
  SUPERSEDE_LINKS_CHANGE_DESCRIPTION, SUPERSEDE_LINKS_DESCRIPTION, UPDATE_LINKS_DESCRIPTION, WRITE_LINKS_DESCRIPTION,
} from '../../src/plugin/tools.js';
import { createMCPTools } from '../../src/plugin/mcp-bridge.js';
import { SessionManager } from '../../src/plugin/session.js';
import { CONFIG_DEFAULTS } from '../../src/plugin/config.js';
import { pendingObservationHost, pendingSessionOperations } from '../../src/host/v2/tools.js';
import { READ_FROM_CONTINUE_WITH, READ_NOTE_LINKS } from '../../src/plugin/read-output-text.js';
import { LINK_MESSAGES } from '../../src/core/entry-links.js';
import { LINKS_TOOL_MESSAGES, LinksTimeLimitError } from '../../src/read/navigation.js';
import { executeMaintenanceSQL } from '../../src/read/tools.js';
import { initializeProjectDatabase } from '../../src/core/migrations.js';
import type { SessionContext } from '../../src/types.js';

const ROOT = join(import.meta.dir, '../..');
const FIXTURE = join(ROOT, 'tests/fixtures/cp128/final-strings.json');
/** SHA-256 of strings.json at state-model 63c8a36d8. */
const FIXTURE_SHA256 = 'a689496bdf5a3adaaf4006d5f67157daf979024a482a62c20a4fb462de9764e6';

type Place = { file: string; anchor: string; insertAfterAnchor: string; sentenceAfter: string };
type Region = { id: string; file: string; insertedRelativeToAnchor: 'before' | 'after'; anchor: string; text: string };
type Final = {
  toolTexts: Record<string, { text: string; uses: string[] }>;
  samsLinks: { description: string; args: Record<string, string> };
  samsSearchClause: { text: string; places: Place[] };
  readNoteLinks: string;
  samsSqlFrozenColumnMessage: string;
  writeToolRefusals: { rule: string; message: string }[];
  samsLinksRefusals: { rule: string; message: string }[];
  instructionRegions: Region[];
};
const bytes = readFileSync(FIXTURE);
const FINAL = JSON.parse(bytes.toString('utf8')) as Final;

const opened: Database[] = [];
afterEach(() => { for (const db of opened.splice(0)) db.close(); });
function database(): Database {
  const db = new Database(':memory:'); opened.push(db);
  expect(initializeProjectDatabase(db).migrationResult.success).toBe(true);
  return db;
}
/** The native tools' argument texts as a host is shown them: the JSON schema of each tool's arguments. */
function nativeTools() {
  const db = database();
  const tools = createOpenCodeTools({ db, readDb: db, embeddingProvider: null, sessionManager: new SessionManager(), federationDb: null,
    projectPath: ROOT, sessionDb: null, resolvedConfig: CONFIG_DEFAULTS, sessionOperations: pendingSessionOperations,
    observationHost: pendingObservationHost } as never) as unknown as Record<string, { description: string; args: Record<string, z.ZodType> }>;
  const rendered = (name: string) =>
    (z.toJSONSchema(z.object(tools[name].args)) as { properties: Record<string, { description?: string }> }).properties;
  return { tools, rendered };
}
function scaffoldTools() {
  const db = database();
  const tools = createMCPTools({ db, readDb: db, embeddingProvider: null });
  const byName = (name: string) => tools.find(tool => tool.name === name)!;
  const rendered = (name: string) => (byName(name).inputSchema as { properties: Record<string, { description?: string }> }).properties;
  return { byName, rendered };
}

test('the fixture is the text track\'s file, unchanged', () => {
  expect(createHash('sha256').update(bytes).digest('hex')).toBe(FIXTURE_SHA256);
});

describe('tool texts', () => {
  const CONSTANTS: Record<string, string> = {
    WRITE_LINKS_DESCRIPTION, UPDATE_LINKS_DESCRIPTION, SUPERSEDE_LINKS_DESCRIPTION, SUPERSEDE_LINKS_CHANGE_DESCRIPTION, AS_ON_SUPERSEDE_DESCRIPTION,
  };

  test('each write-tool link text: its constant, and every use as the native tool and the scaffold render it', () => {
    const native = nativeTools();
    const scaffold = scaffoldTools();
    expect(Object.keys(FINAL.toolTexts).sort()).toEqual(Object.keys(CONSTANTS).sort());
    let uses = 0;
    for (const [name, { text, uses: places }] of Object.entries(FINAL.toolTexts)) {
      expect(CONSTANTS[name]).toBe(text);
      for (const place of places) {
        const [tool, argument] = place.split('.');
        expect(native.rendered(tool)[argument].description).toBe(text);
        expect(scaffold.rendered(tool)[argument].description).toBe(text);
        uses++;
      }
    }
    // Every link argument on the write tools is one of these uses: 4 `links` and 3 `links_change`.
    expect(uses).toBe(7);
  });

  test('sams_links: the description and each argument, native and scaffold (the scaffold has no paging)', () => {
    const native = nativeTools();
    const scaffold = scaffoldTools();
    expect(LINKS_DESCRIPTION).toBe(FINAL.samsLinks.description);
    expect(native.tools.sams_links.description).toBe(FINAL.samsLinks.description);
    expect(scaffold.byName('sams_links').description).toBe(FINAL.samsLinks.description);
    expect(Object.keys(LINKS_ARGS).sort()).toEqual(Object.keys(FINAL.samsLinks.args).sort());
    expect(Object.keys(native.rendered('sams_links')).sort()).toEqual(Object.keys(FINAL.samsLinks.args).sort());
    for (const [argument, text] of Object.entries(FINAL.samsLinks.args)) {
      expect((LINKS_ARGS as Record<string, string>)[argument]).toBe(text);
      expect(native.rendered('sams_links')[argument].description).toBe(text);
      if (argument === 'output_cursor') expect(scaffold.rendered('sams_links')[argument]).toBeUndefined();
      else expect(scaffold.rendered('sams_links')[argument].description).toBe(text);
    }
    expect(READ_FROM_CONTINUE_WITH).toBe(FINAL.samsLinks.args.output_cursor);
  });

  test('sams_search: session 3\'s clause, after the ID-lookup sentence and before the project sentence, once in each registration', () => {
    expect(SEARCH_LINKS_CLAUSE).toBe(FINAL.samsSearchClause.text);
    const native = nativeTools().tools.sams_search.description;
    const scaffold = scaffoldTools().byName('sams_search').description;
    expect(FINAL.samsSearchClause.places.map(place => place.file)).toEqual(['src/plugin/tools.ts', 'src/plugin/mcp-bridge.ts']);
    FINAL.samsSearchClause.places.forEach((place, index) => {
      const description = index === 0 ? native : scaffold;
      expect(place.insertAfterAnchor).toBe(` ${FINAL.samsSearchClause.text}`);
      expect(description).toContain(`${place.anchor}${place.insertAfterAnchor} ${place.sentenceAfter}`);
      expect(description.split(FINAL.samsSearchClause.text)).toHaveLength(2);
    });
  });

  test('the note on links in sams_get_state, and sams_sql\'s message for the links column', () => {
    expect(READ_NOTE_LINKS).toBe(FINAL.readNoteLinks);
    const db = database();
    const session = { session_id: 'ses-cp128', recent_term_windows: new Map(), recentTurns: [] } as unknown as SessionContext;
    let message = '';
    try {
      executeMaintenanceSQL(db, { query: 'UPDATE state_entries SET links = ? WHERE entry_id = ?', params: ['[]', 'x:1'],
        write_tables: ['state_entries'], reason: 'cp128 strings', max_rows: 1 }, session);
    } catch (error) { message = (error as Error).message; }
    expect(message).toBe(`SQL security violation (frozen_column): ${FINAL.samsSqlFrozenColumnMessage}`);
  });
});

describe('refusal messages', () => {
  const p = 'links item 2';
  /** Each row's rule, and the code that produces it with the example values §3.5 shows. */
  const WRITE: Record<string, () => string> = {
    'Unknown relation': () => LINK_MESSAGES.unknownRelation(p, 'supports'),
    'Missing `rel`': () => LINK_MESSAGES.missingRelation(p),
    'No target': () => LINK_MESSAGES.noTarget(p),
    'More than one target': () => LINK_MESSAGES.manyTargets(p, ['file', 'citation']),
    'Unknown field': () => LINK_MESSAGES.unknownField(p, 'lines'),
    'Empty field': () => LINK_MESSAGES.emptyField(p, 'quote'),
    "Entry's project not resolvable": () => LINK_MESSAGES.unresolvable(p, 'statemodel:9999'),
    'Entry address held under two projects (a merge only)': () => LINK_MESSAGES.heldUnderTwo(p, 'old-name:12', ['<project-id-1>:12', '<project-id-2>:12']),
    'Other projects cannot be read': () => LINK_MESSAGES.registryUnreadable(p, 'opencode-pr:1714'),
    'Entry is this entry': () => LINK_MESSAGES.self(p),
    'Entry is one this write replaces': () => LINK_MESSAGES.replaced(p, 'state-model:1700'),
    'File leaves the project': () => LINK_MESSAGES.outsideProject(p, '../other/notes.md'),
    'File has a line suffix': () => LINK_MESSAGES.lineSuffix(p, 'src/tools.ts', '284'),
    '`checked` not a time': () => LINK_MESSAGES.checked(p),
    'Same link twice': () => LINK_MESSAGES.sameLink('links', 2, 5),
    'Malformed `remove` item': () => LINK_MESSAGES.malformedRemove('links_change.remove item 1'),
    'Both write paths given': () => LINK_MESSAGES.bothPaths(),
  };
  const LINKS: Record<string, () => string> = {
    'None, or more than one, of the three questions': () => LINKS_TOOL_MESSAGES.oneQuestion,
    '`depth` out of range': () => LINKS_TOOL_MESSAGES.depthRange,
    '`depth` with `gaps`': () => LINKS_TOOL_MESSAGES.depthWithGaps,
    '`quote` without `target`': () => LINKS_TOOL_MESSAGES.quoteWithoutTarget,
    'A file `target` across several projects': () => LINKS_TOOL_MESSAGES.pathAcrossProjects,
    '`target` is not an entry or a project path': () => LINKS_TOOL_MESSAGES.notATarget,
    'Entry not found, or its project unreachable (1 of 2)': () => LINKS_TOOL_MESSAGES.noEntry('state-model:9999'),
    'Entry not found, or its project unreachable (2 of 2)': () => LINKS_TOOL_MESSAGES.unreachable('opencode-pr:1714'),
    'The time limit cut a result that spans parts': () => new LinksTimeLimitError().message,
  };

  test('the write tools\' refusals, every row of the file', () => {
    expect(FINAL.writeToolRefusals.map(row => row.rule).sort()).toEqual(Object.keys(WRITE).sort());
    for (const row of FINAL.writeToolRefusals) expect(WRITE[row.rule]()).toBe(row.message);
  });

  test('sams_links\' refusals, every row of the file', () => {
    expect(FINAL.samsLinksRefusals.map(row => row.rule).sort()).toEqual(Object.keys(LINKS).sort());
    for (const row of FINAL.samsLinksRefusals) expect(LINKS[row.rule]()).toBe(row.message);
    expect(LINKS_TOOL_MESSAGES.timeLimit as string).toBe(FINAL.samsLinksRefusals.at(-1)!.message);
  });
});

describe('instruction text (C10, C11)', () => {
  test('each region stands once in its file, against its anchor, with the file\'s own line endings', () => {
    expect(FINAL.instructionRegions).toHaveLength(3);
    for (const region of FINAL.instructionRegions) {
      const text = readFileSync(join(ROOT, region.file), 'utf8');
      expect(text.split(region.text)).toHaveLength(2);
      const joined = region.insertedRelativeToAnchor === 'before' ? `${region.text}${region.anchor}` : `${region.anchor}${region.text}`;
      expect(text.split(joined)).toHaveLength(2);
    }
  });
});
