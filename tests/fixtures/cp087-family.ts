/**
 * CP-stm-087: pin the R0 pipeline as the default ranking family for one test file.
 *
 * The pre-existing CP-080/081/082/083 suites verify R0-pipeline contracts (list depths, importance credit, RRF
 * contributions, keyword/meaning list outcomes). The release still compiles that pipeline: it is the r0f option and
 * the base of B2c's L1 fallback, so those contracts keep running against it unchanged (gate (b) base preservation).
 * B2c itself is verified by the cp087-* suites and the frozen-reference gate (a). Call once at file top level.
 * Author: Partner-Opus (ses_eb96d0365ffeB1Df8I8sDZ3aQx) 2026-10-16T17:50-05:00
 */
import { afterAll, beforeAll } from 'bun:test';
import { __testOnlySetDefaultSearchFamily } from '../../src/read/search.js';

export function pinR0FamilyForThisFile(): void {
  beforeAll(() => __testOnlySetDefaultSearchFamily('r0f'));
  afterAll(() => __testOnlySetDefaultSearchFamily(null));
}
