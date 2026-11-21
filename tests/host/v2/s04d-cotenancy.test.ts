import { test } from 'bun:test';
import { exerciseS04dCotenancy } from './s04d-cotenancy-fixture.js';

test('S04d actual clients and slots survive reloads; replacement, duplicate, repair and Cleanup-close mutants fail',
  () => exerciseS04dCotenancy(), 90000);
