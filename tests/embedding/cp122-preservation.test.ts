import { test, expect } from 'bun:test';
import incumbent from '../fixtures/cp122-incumbent.json';
import { incumbentObservation } from '../fixtures/cp122-preservation.js';

test('T2 G-REGRESS: exact pre-change 06ad77ce incumbent projection (all rows installed)', () => {
  expect<unknown>(incumbentObservation()).toEqual(incumbent);
});
