import { test } from 'bun:test';
import { exerciseS04dCotenancy } from './s04d-cotenancy-fixture.js';

// The synthetic brokers exercise the real Windows named-pipe adapter.
test.skipIf(process.platform !== 'win32')('S04d actual clients and slots survive reloads; replacement, duplicate, repair and Cleanup-close mutants fail',
  () => exerciseS04dCotenancy(), 90000);
