/**
 * Tests for Module 5 — Injection Formatting (§6.5.1)
 */

import { describe, test, expect } from 'bun:test';
import { formatInjection } from '../../src/injection/formatting.js';
import type { InjectionState, InjectionEntry } from '../../src/types.js';

function makeEntry(overrides: Partial<InjectionEntry>): InjectionEntry {
  return {
    entry_id: 'test-001',
    type: 'observation',
    section: 'observations',
    title: 'Test Entry',
    content: 'Test content here',
    confidence: 0.8,
    ...overrides,
  };
}

function makeState(overrides: Partial<InjectionState> = {}): InjectionState {
  return {
    tier_1_content: [],
    tier_2_content: [],
    delta_summary: null,
    notifications: [],
    available_state_index: [],
    top_tags: '',
    metadata: {
      project_id: 'test-project',
      project_name: 'Test Project',
      tokens_used: 1000,
      tokens_remaining: 24000,
      tier_1_entries: 0,
      tier_2_entries: 0,
      entries_available: 0,
      session_boundary: null,
      cold_start: false,
      scoring_mode: 'base',
    },
    ...overrides,
  };
}

describe('formatInjection', () => {
  test('produces markdown header with entry count', () => {
    const state = makeState({
      tier_1_content: [makeEntry({ entry_id: 't1', type: 'constraint' })],
      metadata: {
        ...makeState().metadata,
        tier_1_entries: 1,
        tier_2_entries: 2,
      },
      tier_2_content: [
        makeEntry({ entry_id: 't2', type: 'observation' }),
        makeEntry({ entry_id: 't3', type: 'decision' }),
      ],
    });

    const result = formatInjection(state);
    expect(result).toContain('## Project State (SAMS Injection — 3 entries');
  });

  test('groups entries by type', () => {
    const state = makeState({
      tier_1_content: [
        makeEntry({ entry_id: 'c1', type: 'constraint', title: 'Constraint One', content: 'C1 content' }),
      ],
      tier_2_content: [
        makeEntry({ entry_id: 'o1', type: 'observation', title: 'Obs One', content: 'O1 content' }),
        makeEntry({ entry_id: 'd1', type: 'decision', title: 'Decision One', content: 'D1 content' }),
      ],
      metadata: { ...makeState().metadata, tier_1_entries: 1, tier_2_entries: 2 },
    });

    const result = formatInjection(state);
    expect(result).toContain('### Active Constraints');
    expect(result).toContain('### Recent Observations');
    expect(result).toContain('### Key Decisions');
  });

  test('omits empty sections', () => {
    const state = makeState({
      tier_2_content: [
        makeEntry({ entry_id: 'o1', type: 'observation' }),
      ],
      metadata: { ...makeState().metadata, tier_2_entries: 1 },
    });

    const result = formatInjection(state);
    expect(result).toContain('### Recent Observations');
    expect(result).not.toContain('### Active Constraints');
    expect(result).not.toContain('### Key Decisions');
    expect(result).not.toContain('### Working Model');
    expect(result).not.toContain('### Agent State');
  });

  test('shows confidence only when non-default', () => {
    const state = makeState({
      tier_2_content: [
        makeEntry({ entry_id: 'd1', type: 'decision', confidence: 0.8, title: 'Default conf' }),
        makeEntry({ entry_id: 'd2', type: 'decision', confidence: 0.95, title: 'High conf' }),
      ],
      metadata: { ...makeState().metadata, tier_2_entries: 2 },
    });

    const result = formatInjection(state);
    // Default confidence (0.8) should not show
    expect(result).not.toContain('Default conf**: Default conf (confidence: 0.80)');
    // Non-default should show
    expect(result).toContain('confidence: 0.95');
  });

  test('includes delta summary when present', () => {
    const state = makeState({
      delta_summary: {
        since: '2026-03-05T14:30:00',
        new_entries: 1,
        updated_entries: 1,
        superseded_entries: 0,
        details: [
          { entry_id: 'new-001', change_type: 'NEW', type: 'observation', title: 'New finding' },
          { entry_id: 'upd-001', change_type: 'UPDATED', type: 'decision', title: 'Updated decision', fields_changed: ['content', 'tags'] },
        ],
      },
    });

    const result = formatInjection(state);
    expect(result).toContain('### Changes Since Last Session');
    expect(result).toContain('NEW: new-001 New finding (observation)');
    expect(result).toContain('UPDATED: upd-001 Updated decision — fields changed: content, tags');
  });

  test('includes available state index', () => {
    const state = makeState({
      available_state_index: [
        {
          entry_id: 'avail-001',
          section: 'working-model',
          title: 'Available entry',
          preview: 'Preview content...',
          estimated_tokens: 350,
          staleness_days: 2,
          relevance_score: 0.42,
          compact_summary: null,
          compact_summary_source: null,
        },
      ],
    });

    const result = formatInjection(state);
    expect(result).toContain('### Available State Index');
    expect(result).toContain('avail-001');
    expect(result).toContain('sams_search');
  });

  test('includes notifications', () => {
    const state = makeState({
      notifications: [
        {
          from_project: 'context-management',
          type: 'info',
          content: 'ICM SPEC updated',
          created_at: '2026-03-06T10:00:00',
        },
      ],
    });

    const result = formatInjection(state);
    expect(result).toContain('### Notifications');
    expect(result).toContain('[context-management]');
    expect(result).toContain('ICM SPEC updated');
  });

  test('includes footer with token counts', () => {
    const state = makeState({
      metadata: {
        ...makeState().metadata,
        tokens_used: 5000,
        tokens_remaining: 20000,
        entries_available: 15,
      },
    });

    const result = formatInjection(state);
    expect(result).toContain('SAMS injection complete');
    expect(result).toContain('5000/25000 tokens');
    expect(result).toContain('15 additional entries');
  });

  test('handles working_model entries with epistemic status', () => {
    const state = makeState({
      tier_2_content: [
        makeEntry({
          entry_id: 'wm1',
          type: 'working_model',
          title: 'Case theory',
          content: 'Breach of contract theory',
          confidence: 0.86,
        }),
      ],
      metadata: { ...makeState().metadata, tier_2_entries: 1 },
    });

    const result = formatInjection(state);
    expect(result).toContain('### Working Model');
    expect(result).toContain('Case theory');
  });

  test('formats agent_state entries with title', () => {
    const state = makeState({
      tier_2_content: [
        makeEntry({
          entry_id: 'as1',
          type: 'agent_state',
          title: 'Associate-Opus',
          content: 'Excels at consistency',
        }),
      ],
      metadata: { ...makeState().metadata, tier_2_entries: 1 },
    });

    const result = formatInjection(state);
    expect(result).toContain('### Agent State');
    expect(result).toContain('**Associate-Opus**');
  });

  test('handles project_state entries', () => {
    const state = makeState({
      tier_1_content: [
        makeEntry({
          entry_id: 'ps1',
          type: 'project_state',
          title: 'Current Phase',
          content: 'Discovery phase, approaching depositions',
        }),
      ],
      metadata: { ...makeState().metadata, tier_1_entries: 1 },
    });

    const result = formatInjection(state);
    expect(result).toContain('### Project Identity');
    expect(result).toContain('Discovery phase');
  });

  test('handles superseded entries in delta', () => {
    const state = makeState({
      delta_summary: {
        since: '2026-03-05T14:30:00',
        new_entries: 0,
        updated_entries: 0,
        superseded_entries: 1,
        details: [
          { entry_id: 'sup-001', change_type: 'SUPERSEDED', type: 'decision', title: 'Old decision', superseded_by: 'new-001' },
        ],
      },
    });

    const result = formatInjection(state);
    expect(result).toContain('SUPERSEDED: sup-001 Old decision');
  });

  test('empty state produces minimal output', () => {
    const state = makeState();
    const result = formatInjection(state);
    expect(result).toContain('## Project State');
    expect(result).toContain('SAMS injection complete');
  });
});
