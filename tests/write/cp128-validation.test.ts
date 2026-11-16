/**
 * CP-stm-128 A2: validation of both write paths. Each refusal row of §3.1 refuses in its §3.5 item 14 text (with the
 * `checked` text as amended on Nov 16), naming the argument and the item counted from 1, and leaves the database
 * byte-identical. Address resolution: held links first, then this project's forms, then the registry.
 * Author: Partner-Opus 2026-11-16 (ses_e1aaa707affeSrtDJFmmDyyO72).
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { LINK_MESSAGES as M } from '../../src/core/entry-links.js';
import { createOpenCodeTools } from '../../src/plugin/tools.js';
import { SessionManager } from '../../src/plugin/session.js';
import { CONFIG_DEFAULTS } from '../../src/plugin/config.js';
import { pendingObservationHost, pendingSessionOperations } from '../../src/host/v2/tools.js';
import { OTHER, NEWCO, OWN, create, update, supersede, merge, linksOf, registry, refuses, writerDb, steppingClock, resetClock, id } from './cp128-fixture.js';

let db: Database;
beforeEach(() => { db = writerDb(); steppingClock(); });
afterEach(() => { db.close(); resetClock(); });

const ok = { rel: 'relies_on', citation: 'Poe R. A null result. 2022.' };

describe('A2: each refusal row of §3.1, in its §3.5 text, with nothing changed', () => {
  test('both paths given', async () => {
    const e = (await create(db, 'Entry one.')).entry_id;
    await refuses(db, () => update(db, e, { links: [ok], links_change: { add: [ok] } }), M.bothPaths());
    expect(M.bothPaths()).toBe('Give `links` or `links_change`, not both. `links` states the entry\'s whole set; `links_change` adds or removes without saying anything about the others.');
  });

  test('a relation other than relies_on or conflicts_with, in links, an add and a remove item', async () => {
    const e = (await create(db, 'Entry one.')).entry_id;
    await refuses(db, () => update(db, e, { links: [ok, { rel: 'supports', citation: 'X.' }] }),
      'links item 2: `rel` must be `relies_on` or `conflicts_with`, not `supports`. A relationship that needs its own reasoning is written as an entry that relies on both ends.');
    await refuses(db, () => update(db, e, { links_change: { add: [ok, { rel: 'against', citation: 'X.' }] } }),
      'links_change.add item 2: `rel` must be `relies_on` or `conflicts_with`, not `against`. A relationship that needs its own reasoning is written as an entry that relies on both ends.');
    await refuses(db, () => update(db, e, { links_change: { remove: [{ citation: 'X.', rel: 'supports' }] } }),
      'links_change.remove item 1: `rel` must be `relies_on` or `conflicts_with`, not `supports`. A relationship that needs its own reasoning is written as an entry that relies on both ends.');
    await refuses(db, () => create(db, 'Entry two.', [ok, { rel: 'supports', citation: 'X.' } as never]),
      'links item 2: `rel` must be `relies_on` or `conflicts_with`, not `supports`. A relationship that needs its own reasoning is written as an entry that relies on both ends.');
  });

  test('no target, more than one target, and a malformed remove item', async () => {
    const e = (await create(db, 'Entry one.')).entry_id;
    await refuses(db, () => update(db, e, { links: [ok, { rel: 'relies_on', at: 'p. 3' }] }), 'links item 2: give exactly one of entry, file or citation.');
    await refuses(db, () => update(db, e, { links: [ok, { rel: 'relies_on', file: 'a.md', citation: 'A.' }] }),
      'links item 2: has both file and citation; give exactly one. A source outside the project is a citation; a path inside it is a file.');
    for (const item of [{ rel: 'relies_on' }, { file: 'a.md', citation: 'A.' }, { file: 'a.md', note: 'why' }, { file: 'a.md', checked: '2026-11-11T09:30Z' }]) {
      await refuses(db, () => update(db, e, { links_change: { remove: [item] } }),
        'links_change.remove item 1: name the target with exactly one of entry, file or citation. `rel`, `at` and `quote` may narrow it; no other field is read.');
    }
  });

  test('an unknown field is named, never dropped (target, lines, pages)', async () => {
    const e = (await create(db, 'Entry one.')).entry_id;
    await refuses(db, () => update(db, e, { links: [ok, { rel: 'relies_on', target: 'a.md' }] }),
      'links item 2: unknown field `target`. A link has `rel`, one of `entry`, `file` or `citation`, and optionally `at`, `quote`, `checked`, `note`.');
    await refuses(db, () => update(db, e, { links: [{ rel: 'relies_on', file: 'a.md', lines: '12' }] }),
      'links item 1: unknown field `lines`. A link has `rel`, one of `entry`, `file` or `citation`, and optionally `at`, `quote`, `checked`, `note`.');
    await refuses(db, () => update(db, e, { links_change: { add: [{ rel: 'relies_on', file: 'a.md', pages: '3' }] } }),
      'links_change.add item 1: unknown field `pages`. A link has `rel`, one of `entry`, `file` or `citation`, and optionally `at`, `quote`, `checked`, `note`.');
  });

  test('a field present but empty after trimming', async () => {
    const e = (await create(db, 'Entry one.')).entry_id;
    await refuses(db, () => update(db, e, { links: [ok, { rel: 'relies_on', file: 'a.md', quote: '   ' }] }),
      'links item 2: `quote` is empty. Leave a field out when there is nothing to put in it.');
    await refuses(db, () => update(db, e, { links_change: { remove: [{ file: 'a.md', at: '' }] } }),
      'links_change.remove item 1: `at` is empty. Leave a field out when there is nothing to put in it.');
  });

  test('an entry address SAMS cannot resolve: a malformed address, an unknown name, a name two projects share', async () => {
    const fed = registry([[OTHER, 'other-project'], [NEWCO, 'dup'], ['c0000000-0000-4000-8000-0000000000cc', 'dup']]);
    const e = (await create(db, 'Entry one.')).entry_id;
    const message = (address: string) => `links item 1: '${address}' names no project SAMS can resolve. Use '<project>:<number>' with this project's name or the name of one registered project; a name two active projects share cannot be resolved.`;
    for (const address of ['statemodel:9999', 'dup:3', 'cp106', 'cp106:0', 'state model:1', '-x:1']) {
      await refuses(db, () => update(db, e, { links: [{ rel: 'relies_on', entry: address }] }, fed), message(address));
    }
    // Resolved: own forms, case-insensitive, and the registry's name and ID, case-insensitive.
    for (const address of ['cp106:5', 'CP106:5', `${OWN}:5`, 'Other-Project:7', `${OTHER.toUpperCase()}:7`]) {
      const created = await create(db, `Resolves ${address}.`, [{ rel: 'relies_on', entry: address }], fed);
      expect(created.action).toBe('CREATE');
    }
    fed.close();
  });

  test('the registry cannot be read: a foreign name is refused with its own message; own names still resolve', async () => {
    const e = (await create(db, 'Entry one.')).entry_id;
    await refuses(db, () => update(db, e, { links: [{ rel: 'relies_on', entry: 'opencode-pr:1714' }] }, null),
      "links item 1: 'opencode-pr:1714' names another project, and the list of registered projects cannot be read now. Nothing was stored. Try again, or leave the link out and cite the entry in the text.");
    const broken = registry(); broken.exec('DROP TABLE projects');
    await refuses(db, () => update(db, e, { links: [{ rel: 'relies_on', entry: 'opencode-pr:1714' }] }, broken),
      "links item 1: 'opencode-pr:1714' names another project, and the list of registered projects cannot be read now. Nothing was stored. Try again, or leave the link out and cite the entry in the text.");
    expect((await update(db, e, { links: [{ rel: 'relies_on', entry: 'cp106:7' }] }, null)).version).toBe(2);
    broken.close();
  });

  test('an entry cannot link to itself, or to the entry its write replaces', async () => {
    const a = (await create(db, 'Entry A.')).entry_id;
    const b = (await create(db, 'Entry B.')).entry_id;
    await refuses(db, () => update(db, a, { links: [ok, { rel: 'relies_on', entry: 'cp106:101' }] }), 'links item 2: an entry cannot link to itself.');
    await refuses(db, () => update(db, a, { links_change: { add: [{ rel: 'conflicts_with', entry: `${OWN}:101` }] } }), 'links_change.add item 1: an entry cannot link to itself.');
    await refuses(db, () => supersede(db, a, { links: [{ rel: 'relies_on', entry: 'cp106:101' }] }),
      "links item 1: 'cp106:101' is an entry this one replaces; its successor already leads back to it, so mention it in the text if it matters.");
    await refuses(db, () => merge(db, [a, b], { links: [ok, { rel: 'relies_on', entry: 'cp106:102' }] }),
      "links item 2: 'cp106:102' is an entry this one replaces; its successor already leads back to it, so mention it in the text if it matters.");
    // The number the write itself takes (the successor's) is the entry itself.
    await refuses(db, () => supersede(db, a, { links: [{ rel: 'relies_on', entry: 'cp106:103' }] }), 'links item 1: an entry cannot link to itself.');
    await refuses(db, () => merge(db, [a, b], { links: [{ rel: 'relies_on', entry: 'cp106:103' }] }), 'links item 1: an entry cannot link to itself.');
  });

  test('audit S2: through the real sams_write, a link to the number the new entry takes is refused (ruling 1), nothing stored', async () => {
    const tools = createOpenCodeTools({ db, readDb: db, embeddingProvider: null, sessionManager: new SessionManager(), federationDb: null,
      projectPath: '/cp128', sessionDb: null, resolvedConfig: CONFIG_DEFAULTS, sessionOperations: pendingSessionOperations,
      observationHost: pendingObservationHost } as never);
    const ctx = { sessionID: 'ses_cp128', agent: 'state-manager', messageID: 'msg', abort: new AbortController().signal } as never;
    // The handler's own bookkeeping (outside the write) may record the call; the entry tables and the number may not change.
    const state = () => JSON.stringify([db.query('SELECT * FROM state_entries').all(), db.query('SELECT * FROM state_history').all(),
      db.query("SELECT value FROM project_meta WHERE key = 'entry_sequence'").get()]);
    const before = state();
    const out = JSON.parse(await tools.sams_write.execute({ type: 'observation', content: 'Links to itself by its coming number.',
      links: [ok, { rel: 'relies_on', entry: 'cp106:101' }] } as never, ctx));
    expect(out.error).toContain('links item 2: an entry cannot link to itself.');
    expect(state()).toBe(before);
    // The next number, which this write does not take, is a well-formed link to an entry not yet written: stored.
    const stored = JSON.parse(await tools.sams_write.execute({ type: 'observation', content: 'Links to the entry after it.',
      links: [{ rel: 'relies_on', entry: 'cp106:102' }] } as never, ctx));
    expect(stored.entry_id).toMatch(/:101$/);
    expect(linksOf(db, stored.entry_id)[0]).toMatchObject({ project: OWN, n: 102 });
  });

  test('a file path that leaves the project; a line suffix, by script on the cases this project writes and near misses', async () => {
    const e = (await create(db, 'Entry one.')).entry_id;
    for (const path of ['../other/notes.md', 'C:/x/notes.md', '/abs/notes.md', 'a/../../b.md']) {
      await refuses(db, () => update(db, e, { links: [{ rel: 'relies_on', file: path }] }),
        `links item 1: '${path}' is outside the project. A source outside the project is a citation, written as you would cite it.`);
    }
    await refuses(db, () => update(db, e, { links: [{ rel: 'relies_on', file: 'src/tools.ts:284' }] }),
      "links item 1: put the place in `at`, not on the path: file 'src/tools.ts', at '284'.");
    for (const suffix of [':12', ':12-20', ':767–777', ':810–816, 859–865', ':12:5', '#L12', '#L12-L20', ':12 - 20']) {
      await refuses(db, () => update(db, e, { links: [{ rel: 'relies_on', file: `templates/agent/state-manager.md${suffix}` }] }),
        `links item 1: put the place in \`at\`, not on the path: file 'templates/agent/state-manager.md', at '${suffix.replace(/^[:#]/, '')}'.`);
    }
    const accepted = ['records/letter-2024-03-03.md', 'notes/v2.md', 'x.md#section-12', 'a/b:c.md',
      'Artifacts_Agents/relay-files/2026-11-11T12-10_delegation_cp128-model-visible-texts.md'];
    const out = await update(db, e, { links: accepted.map(file => ({ rel: 'relies_on', file })) });
    expect(linksOf(db, e).map(link => link.path)).toEqual(accepted);
    expect(out.links?.added?.map(item => item.target)).toEqual(accepted);
  });

  test('`checked` must be a time with its UTC offset; a bare time or a date alone is refused', async () => {
    const e = (await create(db, 'Entry one.')).entry_id;
    // Session 5's wording (ISC 19341, Nov 16 12:54), superseding the brief's item 5 text.
    const message = (p: string) => `${p}: \`checked\` must be a time with its UTC offset or Z, such as '2026-11-11T09:30-06:00': when the source was verified to say this, not when you wrote the link. If the verification gave no time or no offset, do not supply one; leave \`checked\` out and put what it gave, and whose it was, in \`note\`.`;
    for (const checked of ['2026-11-11T09:30', '2026-11-11', 'yesterday', '2026-02-30T09:30Z', '2026-11-11T25:00Z', '11/11/2026 09:30 -06:00']) {
      await refuses(db, () => update(db, e, { links: [{ rel: 'relies_on', citation: 'C.', checked }] }), message('links item 1'));
    }
    await refuses(db, () => update(db, e, { links_change: { add: [ok, { rel: 'relies_on', citation: 'C.', checked: '2026-11-11' }] } }), message('links_change.add item 2'));
    for (const checked of ['2026-11-11T09:30-06:00', '2026-11-11T15:30Z', '2026-11-11T15:30:05.250+00:00', '2026-11-11 15:30Z']) {
      await update(db, e, { links: [{ rel: 'relies_on', citation: 'C.', checked }] });
      expect(linksOf(db, e)[0].checked).toBe(checked);
    }
  });

  test('two items of one identity in a list or an add, including two spellings of one entry', async () => {
    const e = (await create(db, 'Entry one.')).entry_id;
    await refuses(db, () => update(db, e, { links: [ok, { rel: 'relies_on', file: 'a.md' }, ok, { rel: 'relies_on', file: 'b.md' }, { ...ok, note: 'again' }] }),
      'links items 1 and 3 are the same link: same relation, target, place and quote. Give it once.');
    await refuses(db, () => update(db, e, { links_change: { add: [{ rel: 'relies_on', entry: 'CP106:12' }, { rel: 'relies_on', entry: `${OWN}:12` }] } }),
      'links_change.add items 1 and 2 are the same link: same relation, target, place and quote. Give it once.');
    // Trimmed and NFC before comparing: a trailing space or the decomposed form is the same link.
    await refuses(db, () => update(db, e, { links: [{ rel: 'relies_on', file: 'a.md', quote: 'café' }, { rel: 'relies_on', file: 'a.md', quote: 'cafe\u0301 ' }] }),
      'links items 1 and 2 are the same link: same relation, target, place and quote. Give it once.');
  });

  test('links_change on sams_write, and shapes §3.5 does not name, are refused with the builder\'s texts', async () => {
    const { writeEntry } = await import('../../src/write/tools.js');
    await refuses(db, () => writeEntry(db, { type: 'observation', content: 'x', links_change: { add: [ok] } } as never, null),
      '`links_change` changes the links an entry holds; a new entry holds none. Give `links`.');
    const e = (await create(db, 'Entry one.')).entry_id;
    await refuses(db, () => update(db, e, { links: ok }), '`links` must be a list.');
    await refuses(db, () => update(db, e, { links: ['x'] }), 'links item 1: a link is an object with `rel` and one of `entry`, `file` or `citation`.');
    await refuses(db, () => update(db, e, { links: [{ rel: 'relies_on', citation: 7 }] }), 'links item 1: `citation` must be text.');
    await refuses(db, () => update(db, e, { links: [{ citation: 'C.' }] }),
      'links item 1: give `rel`: `relies_on` or `conflicts_with`. A relationship that needs its own reasoning is written as an entry that relies on both ends.');
    await refuses(db, () => update(db, e, { links_change: [ok] }), '`links_change` is an object with `add`, a list of links to add, and `remove`, a list of links to drop.');
    await refuses(db, () => update(db, e, { links_change: { adds: [ok] } }), '`links_change`: unknown field `adds`. It has `add` and `remove`.');
  });
});

describe('A2: not refused, and stored', () => {
  test('well-formed targets that do not exist are accepted', async () => {
    const out = await create(db, 'Entry one.', [{ rel: 'relies_on', entry: 'cp106:99999' }, { rel: 'relies_on', file: 'no/such/file.md' }]);
    expect(linksOf(db, out.entry_id)).toHaveLength(2);
  });

  test('two spellings of one entry store one identity: State-Model:12 then <uuid>:12 is the same link given again', async () => {
    const e = (await create(db, 'Entry one.', [{ rel: 'relies_on', entry: 'CP106:12' }])).entry_id;
    const out = await update(db, e, { links: [{ rel: 'relies_on', entry: `${OWN}:12` }] });
    expect(out.links).toMatchObject({ given: [{ rel: 'relies_on', target: `${OWN}:12`, kind: 'entry' }] });
    expect(out.links?.added).toBeUndefined();
    expect(out.links?.removed).toBeUndefined();
    expect(linksOf(db, e)).toMatchObject([{ project: OWN, n: 12, written: `${OWN}:12` }]);
  });
});

describe('A2: held links first (v1.2 rulings §1)', () => {
  // A link to old-name:12 recorded while old-name was project OTHER. Then OTHER is renamed and NEWCO takes old-name.
  async function heldThenRenamed() {
    const before = registry([[OTHER, 'old-name']]);
    const e = (await create(db, 'Relies on a renamed project.', [
      { rel: 'relies_on', entry: 'old-name:12', quote: 'first words' }, { rel: 'relies_on', entry: 'old-name:12', quote: 'other words' }], before)).entry_id;
    before.close();
    return e;
  }
  test('the whole list given back keeps the stored project: given, with no removed or added', async () => {
    const e = await heldThenRenamed();
    const after = registry([[OTHER, 'renamed'], [NEWCO, 'old-name']]);
    const out = await update(db, e, { links: [{ rel: 'relies_on', entry: 'OLD-NAME:12', quote: 'first words' }, { rel: 'relies_on', entry: 'old-name:12', quote: 'other words' }] }, after);
    expect(out.links?.given).toHaveLength(2);
    expect(out.links?.added).toBeUndefined();
    expect(out.links?.removed).toBeUndefined();
    expect(linksOf(db, e).map(link => link.project)).toEqual([OTHER, OTHER]);
    // The same address with no held link claiming it resolves to the new bearer of the name.
    const fresh = await create(db, 'A new link to old-name.', [{ rel: 'relies_on', entry: 'old-name:12' }], after);
    expect(linksOf(db, fresh.entry_id)[0].project).toBe(NEWCO);
    after.close();
  });
  test('a narrowed remove and an add correcting its quote keep the stored project; the sibling is untouched', async () => {
    const e = await heldThenRenamed();
    const after = registry([[OTHER, 'renamed'], [NEWCO, 'old-name']]);
    const siblingBefore = linksOf(db, e)[1];
    const out = await update(db, e, { links_change: {
      remove: [{ entry: 'old-name:12', quote: 'first words' }], add: [{ rel: 'relies_on', entry: 'old-name:12', quote: 'first words, corrected' }] } }, after);
    expect(out.links?.removed).toMatchObject([{ target: 'old-name:12', quote: 'first words', why: 'removed by links_change' }]);
    expect(out.links?.added).toMatchObject([{ target: 'old-name:12', quote: 'first words, corrected' }]);
    expect(linksOf(db, e).map(link => [link.project, link.quote])).toEqual([[OTHER, 'other words'], [OTHER, 'first words, corrected']]);
    expect(linksOf(db, e)[0]).toEqual(siblingBefore);
    after.close();
  });
  test('an old name now shared by two active projects is accepted for a held link, refused for any other', async () => {
    const e = await heldThenRenamed();
    const shared = registry([[NEWCO, 'old-name'], ['c0000000-0000-4000-8000-0000000000cc', 'old-name']]);
    await update(db, e, { links_change: { add: [{ rel: 'relies_on', entry: 'old-name:12', quote: 'first words', note: 'still held' }] } }, shared);
    expect(linksOf(db, e)[0]).toMatchObject({ project: OTHER, note: 'still held' });
    const other = (await create(db, 'Another entry.')).entry_id;
    await refuses(db, () => update(db, other, { links: [{ rel: 'relies_on', entry: 'old-name:12' }] }, shared),
      "links item 1: 'old-name:12' names no project SAMS can resolve. Use '<project>:<number>' with this project's name or the name of one registered project; a name two active projects share cannot be resolved.");
    shared.close();
  });
  test('a project no longer registered: the held written form and its <uuid>:<n> form, in links and in remove, keep the stored identity', async () => {
    const e = await heldThenRenamed();
    const empty = registry([]);
    await update(db, e, { links: [{ rel: 'relies_on', entry: 'Old-Name:12', quote: 'first words' }, { rel: 'relies_on', entry: `${OTHER}:12`, quote: 'other words' }] }, empty);
    expect(linksOf(db, e).map(link => [link.project, link.n])).toEqual([[OTHER, 12], [OTHER, 12]]);
    const out = await update(db, e, { links_change: { remove: [{ entry: `${OTHER.toUpperCase()}:12`, quote: 'other words' }] } }, empty);
    expect(out.links?.removed).toHaveLength(1);
    // With the registry unreadable, a held address is accepted, any other foreign name refused.
    await update(db, e, { links_change: { add: [{ rel: 'conflicts_with', entry: 'old-name:12' }] } }, null);
    await refuses(db, () => update(db, e, { links_change: { add: [{ rel: 'conflicts_with', entry: 'never-held:3' }] } }, null),
      "links_change.add item 1: 'never-held:3' names another project, and the list of registered projects cannot be read now. Nothing was stored. Try again, or leave the link out and cite the entry in the text.");
    // A held link's written form and its <uuid>:<n> form in one list are the same link.
    await refuses(db, () => update(db, e, { links: [{ rel: 'relies_on', entry: 'old-name:12' }, { rel: 'relies_on', entry: `${OTHER}:12` }] }, empty),
      'links items 1 and 2 are the same link: same relation, target, place and quote. Give it once.');
    empty.close();
  });
  test('an address no held link claims and no project resolves refuses inside the transaction on update, supersede and merge', async () => {
    const a = (await create(db, 'Entry A.')).entry_id;
    const b = (await create(db, 'Entry B.')).entry_id;
    const fed = registry([]);
    const text = "links item 1: 'nowhere:4' names no project SAMS can resolve. Use '<project>:<number>' with this project's name or the name of one registered project; a name two active projects share cannot be resolved.";
    await refuses(db, () => update(db, a, { content: 'Entry A, changed.', links: [{ rel: 'relies_on', entry: 'nowhere:4' }] }, fed), text);
    await refuses(db, () => supersede(db, a, { links: [{ rel: 'relies_on', entry: 'nowhere:4' }] }, fed), text);
    await refuses(db, () => merge(db, [a, b], { links: [{ rel: 'relies_on', entry: 'nowhere:4' }] }, fed), text);
    fed.close();
  });
  test('ruling 5: a remove naming an address the registry read and found no project for is reported not held; the rest of the write is stored', async () => {
    const fed = registry([[OTHER, 'other-project']]);
    const nowhere = { entry: 'nowhere:4' };
    const a = (await create(db, 'Entry A.', [ok], fed)).entry_id;
    const b = (await create(db, 'Entry B.', [ok], fed)).entry_id;
    const updated = await update(db, a, { content: 'Entry A, changed.',
      links_change: { remove: [nowhere, { entry: 'Other-Project:2', rel: 'relies_on' }], add: [{ rel: 'conflicts_with', entry: 'other-project:3' }] } }, fed);
    expect(updated.links?.not_held).toEqual([{ target: 'nowhere:4', kind: 'entry' }, { target: 'Other-Project:2', kind: 'entry', rel: 'relies_on' }]);
    expect(updated.links?.added).toEqual([{ rel: 'conflicts_with', target: 'other-project:3', kind: 'entry' }]);
    expect(updated.fields_changed).toEqual(expect.arrayContaining(['content', 'links']));
    expect(linksOf(db, a).map(link => link.n ?? link.text)).toEqual([ok.citation, 3]);
    const superseded = await supersede(db, a, { links_change: { remove: [{ ...nowhere, rel: 'conflicts_with', quote: 'q' }] } }, fed);
    expect(superseded.links?.not_held).toEqual([{ target: 'nowhere:4', kind: 'entry', rel: 'conflicts_with', quote: 'q' }]);
    expect(linksOf(db, superseded.new_entry_id)).toHaveLength(2);
    const merged = await merge(db, [superseded.new_entry_id, b], { links_change: { remove: [nowhere] } }, fed);
    expect(merged.links?.not_held).toEqual([{ target: 'nowhere:4', kind: 'entry' }]);
    fed.close();
  });
  test('ruling 5 keeps the refusals where the system cannot answer, or the address would be stored', async () => {
    const shared = registry([[NEWCO, 'dup'], ['c0000000-0000-4000-8000-0000000000cc', 'dup']]);
    const e = (await create(db, 'Entry one.', [ok], shared)).entry_id;
    const unresolvable = (p: string, address: string) => `${p}: '${address}' names no project SAMS can resolve. Use '<project>:<number>' with this project's name or the name of one registered project; a name two active projects share cannot be resolved.`;
    // A name two active projects share: the registry cannot say which.
    await refuses(db, () => update(db, e, { links_change: { remove: [{ entry: 'dup:3' }] } }, shared), unresolvable('links_change.remove item 1', 'dup:3'));
    // A malformed address: a format refusal, made before the registry is read.
    await refuses(db, () => update(db, e, { links_change: { remove: [{ entry: 'nowhere' }] } }, shared), unresolvable('links_change.remove item 1', 'nowhere'));
    // An add, beside a remove the ruling now accepts, is still refused: storing it is not harmless.
    await refuses(db, () => update(db, e, { links_change: { remove: [{ entry: 'nowhere:4' }], add: [{ rel: 'relies_on', entry: 'nowhere:4' }] } }, shared),
      unresolvable('links_change.add item 1', 'nowhere:4'));
    // The registry cannot be read.
    await refuses(db, () => update(db, e, { links_change: { remove: [{ entry: 'nowhere:4' }] } }, null),
      "links_change.remove item 1: 'nowhere:4' names another project, and the list of registered projects cannot be read now. Nothing was stored. Try again, or leave the link out and cite the entry in the text.");
    shared.close();
  });
  test('a merge whose sources hold one written form under two projects refuses that address, naming both ID forms; each form is then accepted', async () => {
    const one = registry([[OTHER, 'shared-name']]);
    const a = (await create(db, 'Entry A.', [{ rel: 'relies_on', entry: 'shared-name:9' }], one)).entry_id;
    one.close();
    const two = registry([[NEWCO, 'shared-name']]);
    const b = (await create(db, 'Entry B.', [{ rel: 'relies_on', entry: 'shared-name:9' }], two)).entry_id;
    await refuses(db, () => merge(db, [a, b], { links: [{ rel: 'relies_on', entry: 'shared-name:9' }] }, two),
      `links item 1: 'shared-name:9' is held by the entries being merged as links to two projects. Name the one you mean by its project ID: '${OTHER}:9' or '${NEWCO}:9'.`);
    const out = await merge(db, [a, b], { links: [{ rel: 'relies_on', entry: `${OTHER}:9` }, { rel: 'relies_on', entry: `${NEWCO}:9` }] }, two);
    expect(linksOf(db, out.new_entry_id).map(link => link.project)).toEqual([OTHER, NEWCO]);
    two.close();
  });
});

describe('A2: identity strings (ruling F): compared after trim and NFC, stored as given', () => {
  test('a trailing space or the decomposed form is the same link; a changed comma or case is a new link', async () => {
    const e = (await create(db, 'Entry one.', [{ rel: 'relies_on', file: 'a.md', quote: 'café, au lait' }])).entry_id;
    const recorded = linksOf(db, e)[0].recorded;
    const same = await update(db, e, { links: [{ rel: 'relies_on', file: 'a.md', quote: 'cafe\u0301, au lait ' }] });
    expect(same.links?.given).toHaveLength(1);
    expect(linksOf(db, e)[0]).toMatchObject({ recorded, quote: 'cafe\u0301, au lait ' });
    for (const quote of ['café au lait', 'Café, au lait']) {
      const changed = await update(db, e, { links: [{ rel: 'relies_on', file: 'a.md', quote }] });
      expect(changed.links?.added).toHaveLength(1);
      expect(changed.links?.removed).toHaveLength(1);
      expect(linksOf(db, e)[0].recorded).not.toBe(recorded);
    }
  });
});
