// CP-stm-081 Phase 3 — seal tests: every denial fires before IO; positives and confusable negatives share one path.
// Author: Associate-Fable 2026-10-12T07:51-05:00 — Phase 3 preparation coauthor for Partner-GPT (NOT the independent audit).
// Edited by: Associate-Fable 2026-10-12 (fix 1) — F1: mutation of every exposed descriptor fails and changes no decision.
import { describe, expect, test } from 'bun:test';
import { SealError, createSeal, validateSelectedConfig } from './seal.js';
import type { Inclusion } from './inclusion.js';

const INC: Inclusion = { calibration: ['CS01', 'CM02'], heldOut: ['HS03', 'HM04'], reserves: ['CS90'] };
const cal = () => createSeal({ kind: 'calibration' }, INC);
const acc = () => createSeal({ kind: 'acceptance', selected: { kind: 'stage1', ranker: 'I' } }, INC);

describe('createSeal: mode and configuration are required and validated', () => {
  test('missing or malformed mode throws', () => {
    expect(() => createSeal(undefined, INC)).toThrow(SealError);
    expect(() => createSeal({ kind: 'held-out' }, INC)).toThrow("mode.kind must be 'calibration' or 'acceptance'");
    expect(() => createSeal({ kind: 'acceptance' }, INC)).toThrow('acceptance mode requires a selected configuration');
  });
  test('selected configuration: R0 or an unknown ranker, an off-grid CC, a non-positive κ, or a bad B base throw', () => {
    expect(() => validateSelectedConfig({ kind: 'stage1', ranker: 'R0' })).toThrow('selected Stage-1 ranker must be one of');
    expect(() => validateSelectedConfig({ kind: 'stage1', ranker: 'Z' })).toThrow(SealError);
    expect(() => validateSelectedConfig({ kind: 'CC', base: 'I', alpha: 0.4, lambda: 1, kappa: 3 })).toThrow('CC alpha must be one of');
    expect(() => validateSelectedConfig({ kind: 'CC', base: 'I', alpha: 0.5, lambda: 0.75, kappa: 3 })).toThrow('CC lambda must be one of');
    expect(() => validateSelectedConfig({ kind: 'CC', base: 'I', alpha: 0.5, lambda: 1, kappa: 0 })).toThrow('CC kappa must be a positive finite number');
    expect(() => validateSelectedConfig({ kind: 'B', base: 'X' })).toThrow('B base must be a Stage-1 ranker');
    expect(validateSelectedConfig({ kind: 'CC', base: 'R0', alpha: 0.5, lambda: 1, kappa: 2.5 })).toEqual({ kind: 'CC', base: 'R0', alpha: 0.5, lambda: 1, kappa: 2.5 });
    expect(createSeal({ kind: 'acceptance', selected: { kind: 'B', base: 'I' } }, INC).allowedRankers).toEqual(['R0', 'B']);
    expect(createSeal({ kind: 'acceptance', selected: { kind: 'CC', base: 'I', alpha: 0.3, lambda: 0.5, kappa: 1 } }, INC).selectedLabel).toBe('CC');
  });
  test('inclusion: overlapping or empty lists throw', () => {
    expect(() => createSeal({ kind: 'calibration' }, { calibration: ['A'], heldOut: ['A'], reserves: [] })).toThrow('appears in both calibration and heldOut');
    expect(() => createSeal({ kind: 'calibration' }, { calibration: [], heldOut: ['H'], reserves: [] })).toThrow('at least one calibration and one held-out key');
  });
});

describe('key gate: calibration mode reads calibration keys only; acceptance reads both; reserves and unknown keys never', () => {
  test('classification and assertReadable', () => {
    const s = cal();
    expect(s.assertReadable('CS01')).toBe('calibration');
    expect(() => s.assertReadable('HS03')).toThrow('held-out — sealed in calibration mode (deferred-by-seal)');
    expect(() => s.assertReadable('CS90')).toThrow('ungraded reserve — refused before IO');
    expect(() => s.assertReadable('XX99')).toThrow('not an included call (unknown key)');
    const a = acc();
    expect(a.assertReadable('HS03')).toBe('held-out');
    expect(a.assertReadable('CM02')).toBe('calibration');
    expect(() => a.assertReadable('CS90')).toThrow(SealError);
    expect(() => a.assertReadable('XX99')).toThrow(SealError);
  });
  test('ranker lock: calibration allows all; acceptance allows R0 and the selected label only', () => {
    expect(cal().allowedRankers).toBe('all');
    expect(() => cal().assertRankerAllowed('QIE')).not.toThrow();
    const a = acc();
    expect(a.allowedRankers).toEqual(['R0', 'I']);
    expect(() => a.assertRankerAllowed('R0')).not.toThrow();
    expect(() => a.assertRankerAllowed('I')).not.toThrow();
    expect(() => a.assertRankerAllowed('E')).toThrow('metrics are locked to [R0, I] in acceptance mode');
  });
});

describe('F1 — exposed descriptors are frozen copies; the authority is private and unchanged by any mutation attempt', () => {
  test('mode.kind cannot be flipped to acceptance; a calibration seal still refuses the held-out key', () => {
    const s = cal();
    const mode = s.mode as { kind: string };
    expect(() => { mode.kind = 'acceptance'; }).toThrow(TypeError);        // frozen: strict-mode assignment throws
    expect(s.mode.kind).toBe('calibration');
    expect(() => s.assertReadable('HS03')).toThrow('deferred-by-seal');
    expect(() => s.assertRankerAllowed('E')).not.toThrow();
    expect(() => { (s as { mode: unknown }).mode = { kind: 'acceptance' }; }).toThrow(TypeError);   // the seal object itself is frozen
    expect(() => s.assertReadable('HS03')).toThrow(SealError);
  });
  test('allowedRankers cannot be pushed to; the lock still refuses a third ranker; selected config cannot be rewritten', () => {
    const a = acc();
    const arr = a.allowedRankers as string[];
    expect(() => arr.push('E')).toThrow(TypeError);
    expect(a.allowedRankers).toEqual(['R0', 'I']);
    expect(() => a.assertRankerAllowed('E')).toThrow('locked to [R0, I]');
    const sel = (a.mode as { selected: { ranker: string } }).selected;
    expect(() => { sel.ranker = 'E'; }).toThrow(TypeError);
    expect(a.selectedLabel).toBe('I');
    expect(() => a.assertRankerAllowed('E')).toThrow(SealError);
  });
  test('inclusion arrays cannot be extended; an input inclusion mutated after construction changes nothing', () => {
    const inc: Inclusion = { calibration: ['CS01'], heldOut: ['HS03'], reserves: [] };
    const s = createSeal({ kind: 'calibration' }, inc);
    (inc.calibration as string[]).push('HS03');                         // caller mutates its own object afterwards
    expect(() => s.assertReadable('HS03')).toThrow('deferred-by-seal');
    expect(() => (s.inclusion.calibration as string[]).push('HS03')).toThrow(TypeError);
    expect(s.classify('HS03')).toBe('held-out');
  });
});

describe('amendment sources are decided on declared keys before they are opened', () => {
  test('held-only in calibration → deferred; calibration-only → readable; acceptance → readable', () => {
    expect(cal().amendmentSourceDecision({ file: 'a.json', call_keys: ['HS03'] })).toBe('deferred-by-seal');
    expect(cal().amendmentSourceDecision({ file: 'a.json', call_keys: ['CS01', 'CM02'] })).toBe('readable');
    expect(acc().amendmentSourceDecision({ file: 'a.json', call_keys: ['HS03', 'CS01'] })).toBe('readable');
  });
  test('mixed splits in calibration, reserve or unknown keys, and undeclared keys throw', () => {
    expect(() => cal().amendmentSourceDecision({ file: 'mixed.json', call_keys: ['CS01', 'HS03'] })).toThrow('mixes calibration and held-out keys (HS03 held-out): partition it per call');
    expect(() => cal().amendmentSourceDecision({ file: 'r.json', call_keys: ['CS90'] })).toThrow('ungraded reserve');
    expect(() => acc().amendmentSourceDecision({ file: 'u.json', call_keys: ['NOPE'] })).toThrow('unknown key');
    expect(() => cal().amendmentSourceDecision({ file: 'empty.json', call_keys: [] })).toThrow('must declare { file, call_keys[] }');
  });
});
