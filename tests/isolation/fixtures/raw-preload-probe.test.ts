import { expect, test } from 'bun:test';
import { writeFileSync } from 'node:fs';

const sentinel = process.env.SAMS_TEST_RAW_PRELOAD_SENTINEL;
if (sentinel) writeFileSync(sentinel, 'test module loaded', 'utf8');

test('raw preload probe loads only after supervision validation', () => {
  expect(true).toBe(true);
});
