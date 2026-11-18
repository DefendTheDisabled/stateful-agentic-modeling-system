import { test, expect } from 'bun:test';
import incumbent from '../fixtures/cp122-incumbent.json';
import { incumbentObservation } from '../fixtures/cp122-preservation.js';
import { NOMIC_QUERY_TOLERANCE_MS } from '../../src/embedding/binding-cost.js';

test('T2 G-REGRESS: exact pre-change 06ad77ce incumbent projection (all rows installed)', () => {
  // Build N+2.1 composition (CP-stm-108 query-deadline follow-up ae4bace6, ISC 16083): the 8B cost row gains
  // queryWaitFloorMs = NOMIC_QUERY_TOLERANCE_MS, which raises its foreground query wait from 688 to 2,024 ms at every
  // item count. That one deliberate delta is applied to the frozen 06ad77ce expectation; every other field must still
  // equal it exactly. The unadjusted frozen projection must no longer match, so the delta is shown to be in effect.
  const expected = structuredClone(incumbent) as { cost: Record<string, unknown>; budgets: { foreground: number[] }[] };
  expected.cost = { ...expected.cost, queryWaitFloorMs: NOMIC_QUERY_TOLERANCE_MS };
  for (const row of expected.budgets) row.foreground[0] = Math.max(row.foreground[0]!, NOMIC_QUERY_TOLERANCE_MS);
  expect<unknown>(incumbentObservation()).toEqual(expected);
  expect<unknown>(incumbentObservation()).not.toEqual(incumbent);
});
