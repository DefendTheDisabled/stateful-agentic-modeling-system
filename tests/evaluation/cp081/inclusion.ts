// CP-stm-081 Phase 3 — the settled real-search inclusion (CP v0.3.13 §4.2 (a), Principal's Phase-3 directive).
// Author: Associate-Fable 2026-10-12T07:51-05:00 — Phase 3 preparation coauthor for Partner-GPT (NOT the independent audit).
//
// Keys only — no grade or pool content. The 92 round-1 calls are those of queries/grading/pool-calls.json; the extension
// (queries/grading/pool-calls-ext1.json, nine reviewed candidates) contributes CM103 to calibration and HM106, HS107, HM108
// (reconstruction-limited: graded, not counted) and HS109 to the held-out; CS101, CM104, CS102 and CM105 remain ungraded
// reserves and must be refused by key. Totals: 97 included — calibration 57 (56 + CM103), held-out 40 (36 + 4).
// The parent adapter verifies these constants against the manifests' key sets (manifests are not grade files).

export interface Inclusion {
  calibration: readonly string[];
  heldOut: readonly string[];
  /** Keys that exist in a manifest but are NOT included: any read attempt is refused by key, before IO. */
  reserves: readonly string[];
}

export const ROUND1_CALIBRATION: readonly string[] = [
  'CM28', 'CM29', 'CM30', 'CM31', 'CM32', 'CM33', 'CM34', 'CM35', 'CM36', 'CM37', 'CM38', 'CM39', 'CM40', 'CM41', 'CM42', 'CM43',
  'CM44', 'CM45', 'CM46', 'CM47', 'CM48', 'CM49', 'CM50', 'CM51', 'CM52', 'CM54', 'CM98', 'CM99', 'CM100',
  'CS01', 'CS02', 'CS03', 'CS04', 'CS05', 'CS06', 'CS07', 'CS08', 'CS09', 'CS10', 'CS12', 'CS13', 'CS14', 'CS15', 'CS16', 'CS17',
  'CS18', 'CS19', 'CS22', 'CS24', 'CS25', 'CS26', 'CS27', 'CS91', 'CS94', 'CS95', 'CS96',
];
export const ROUND1_HELD_OUT: readonly string[] = [
  'HM74', 'HM75', 'HM76', 'HM77', 'HM78', 'HM79', 'HM80', 'HM81', 'HM82', 'HM83', 'HM84', 'HM85', 'HM86', 'HM87', 'HM88', 'HM89',
  'HM90', 'HM93',
  'HS55', 'HS56', 'HS57', 'HS58', 'HS59', 'HS60', 'HS61', 'HS62', 'HS63', 'HS64', 'HS65', 'HS67', 'HS68', 'HS69', 'HS70', 'HS71',
  'HS92', 'HS97',
];
export const EXT1_CALIBRATION: readonly string[] = ['CM103'];
export const EXT1_HELD_OUT: readonly string[] = ['HM106', 'HS107', 'HM108', 'HS109'];
export const EXT1_RESERVES: readonly string[] = ['CS101', 'CM104', 'CS102', 'CM105'];

export const CP081_INCLUSION: Inclusion = {
  calibration: [...ROUND1_CALIBRATION, ...EXT1_CALIBRATION],
  heldOut: [...ROUND1_HELD_OUT, ...EXT1_HELD_OUT],
  reserves: EXT1_RESERVES,
};

/** Which grade source serves a key: 'base' = round-1 run (frozen parent 419edba), 'ext' = round-1-ext1 run (parent c5f9be0). */
export const CP081_SOURCE_OF_KEY = (key: string): 'base' | 'ext' | null =>
  ROUND1_CALIBRATION.includes(key) || ROUND1_HELD_OUT.includes(key) ? 'base'
    : EXT1_CALIBRATION.includes(key) || EXT1_HELD_OUT.includes(key) ? 'ext' : null;

export const CP081_EXPECTED_COUNTS = { included: 97, calibration: 57, heldOut: 40, reserves: 4 } as const;
