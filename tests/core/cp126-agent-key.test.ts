/**
 * CP-stm-126 T6: the frozen old-ID projection. v1 ordinary replacements map to their v2 role; specialists stay
 * themselves whether enabled or not; retired, unmapped and misspelled IDs join no pair. T5's setting: declared
 * predecessors merged per role and successor across layers, malformed pairs ignored.
 */
import { describe, expect, test } from 'bun:test';
import { keyOf, idsFor, isCompatibilityDefinition, ORDINARY_REPLACEMENTS } from '../../src/core/agent-key.js';
import { mergeModelPredecessors, CONFIG_DEFAULTS } from '../../src/plugin/config.js';

describe('CP-stm-126 T6: agent map', () => {
  test('v1 ordinary replacements map to their role (CP-ocp-102 §4.2 projection)', () => {
    expect(Object.entries(ORDINARY_REPLACEMENTS).sort()).toEqual([
      ['assistant-flash', 'assistant'], ['assistant-sonnet', 'assistant'],
      ['associate-deep', 'associate'], ['associate-fable', 'associate'], ['associate-gemini', 'associate'], ['associate-glm', 'associate'],
      ['associate-gpt', 'associate'], ['associate-kimi', 'associate'], ['associate-opus', 'associate'],
      ['partner-gpt', 'partner'], ['partner-opus', 'partner'],
      ['principal-fable', 'principal'], ['principal-gpt', 'principal'], ['principal-opus', 'principal'],
    ]);
    for (const role of ['principal', 'partner', 'associate', 'assistant']) expect(keyOf(role)).toBe(role);
  });
  test('specialists stay themselves; retired, unmapped and odd spellings join no pair', () => {
    for (const id of ['associate-fresh', 'acf-explorer', 'state-manager', 'principal-gemini', 'associate-chatgpt', 'state-updater',
      'Associate-GPT (Sol)', 'Partner-Opus', 'principal-partner']) expect(keyOf(id)).toBe(id);
  });
  test('idsFor lists the role and every v1 ID mapped to it (pattern 10 parameters)', () => {
    expect(idsFor('associate')).toEqual(['associate', 'associate-opus', 'associate-gpt', 'associate-gemini', 'associate-fable',
      'associate-kimi', 'associate-glm', 'associate-deep']);
    expect(idsFor('associate-fresh')).toEqual(['associate-fresh']);
  });
  test('a hidden mapped ID is a compatibility definition; a hidden specialist and a visible old ID are not', () => {
    expect(isCompatibilityDefinition('associate-gpt', true)).toBe(true);
    expect(isCompatibilityDefinition('associate-gpt', false)).toBe(false);
    expect(isCompatibilityDefinition('associate-fresh', true)).toBe(false);
    expect(isCompatibilityDefinition('principal-gemini', true)).toBe(false);
  });
});

describe('CP-stm-126 T5: model_predecessors setting', () => {
  test('default is empty; shipped defaults hold no seeds', () => {
    expect(CONFIG_DEFAULTS.model_predecessors).toEqual({});
  });
  test('layers merge per role and successor; a later layer replaces only its own pairs', () => {
    const global = mergeModelPredecessors({}, { associate: { 'openai/gpt-6.1-sol': 'openai/gpt-6-sol', 'anthropic/opus-5-5': 'anthropic/opus-5' } });
    const project = mergeModelPredecessors(global, { associate: { 'openai/gpt-6.1-sol': 'openai/gpt-6-astra' }, partner: { 'anthropic/opus-5-5': 'anthropic/opus-5' } });
    expect(project).toEqual({
      associate: { 'openai/gpt-6.1-sol': 'openai/gpt-6-astra', 'anthropic/opus-5-5': 'anthropic/opus-5' },
      partner: { 'anthropic/opus-5-5': 'anthropic/opus-5' },
    });
    expect(global.associate['openai/gpt-6.1-sol']).toBe('openai/gpt-6-sol');
  });
  test('a malformed pair is ignored and the others apply; a non-object layer is ignored whole', () => {
    expect(mergeModelPredecessors({}, { associate: { 'openai/gpt-6.1-sol': 'openai/gpt-6-sol', 'no-provider': 'openai/x',
      'openai/a': 42, 'openai/b': 'openai/b', 'openai/c': 'bare' }, partner: ['x'], '': {} }))
      .toEqual({ associate: { 'openai/gpt-6.1-sol': 'openai/gpt-6-sol' } });
    const base = { associate: { 'openai/a': 'openai/b' } };
    expect(mergeModelPredecessors(base, 'nonsense')).toBe(base);
    expect(mergeModelPredecessors(base, undefined)).toBe(base);
  });
});
