/**
 * CP-stm-108 §12.7: which vector family a meaning reader searches, for readers owned by other sessions
 * (file search, session search, start index, AUDN). Mechanical only: the reader keeps its ranking.
 *
 * One query space per request. The 8B is the request's space only when every home's consumer is active in
 * the 8B; otherwise every home is read in nomic, from its active or retained legacy family. A home without a
 * current family in the request's space (nomic purged after finalisation) is read by words, with the reason.
 * An unswitched database (before migration 21, or the consumer still on its legacy family) reads exactly the
 * table it reads today.
 */
import type { Database } from 'bun:sqlite';
import type { EmbeddingProvider } from '../types.js';
import { LEGACY_CONSUMER_TABLES, type VectorConsumer } from '../core/vector-switch-schema.js';
import { consumerFamilies, readVectorConsumer } from './space-families.js';
import { providerForSpace } from './space-query.js';
import { calibrationForSpace, type SpaceCalibration } from './space-calibration.js';
import { LLAMA_SPACES, QWEN3_8B_SPACE, type MeaningSkipReason } from './vector-space.js';
import { mixedScopeSpace, type ScopeSpaceRecord } from '../core/scope-space.js';

/** Same shape as the drains' resolver (lifecycle/space-migration.ts); injectable for tests. */
export type ReaderSpaceResolver = (spaceId: string) =>
  { readonly provider: EmbeddingProvider } | { readonly provider: null; readonly reason: MeaningSkipReason };
export function defaultReaderSpaceResolver(base: EmbeddingProvider): ReaderSpaceResolver {
  return spaceId => providerForSpace(base, spaceId);
}

export type RequestSpace = 'qwen3-8b' | 'nomic' | `Qwen3-Embedding-${string}/q8_0/tq1@${string}`;
/** Keep the incumbent request tag for compatibility; every other model carries its FULL ID. */
function requestForId(id: string | null | undefined): RequestSpace {
  return id === QWEN3_8B_SPACE.spaceId ? 'qwen3-8b'
    : LLAMA_SPACES.some(space => space.spaceId === id) ? id as RequestSpace : 'nomic';
}
/** CP-stm-132: the active space is one a request can select by itself (a llama space), not nomic's. */
export function llamaRequestSpace(id: string | null | undefined): boolean { return requestForId(id) !== 'nomic'; }
export function requestSpaceId(space: RequestSpace): string | null {
  return space === 'qwen3-8b' ? QWEN3_8B_SPACE.spaceId
    : LLAMA_SPACES.find(model => model.spaceId === space)?.spaceId ?? null;
}
export interface ConsumerReadTable { readonly table: string; readonly column: string }

const LEGACY_COLUMNS: Readonly<Record<VectorConsumer, string>> = Object.freeze({
  state: 'content_embedding', files: 'chunk_embedding', sessions: 'content_embedding' });

/** The consumer's active family is the 8B (exact full space ID). False before migration 21 and on legacy. */
export function consumerActiveIn8B(db: Database, consumer: VectorConsumer): boolean {
  return readVectorConsumer(db, consumer)?.active_space === QWEN3_8B_SPACE.spaceId;
}

/** §12.7: the 8B only when every home is active in it; an empty set never selects it. */
export function requestSpaceFor(dbs: readonly Database[], consumer: VectorConsumer): RequestSpace {
  const ids = dbs.map(db => readVectorConsumer(db, consumer)?.active_space);
  return ids.length > 0 && ids.every(id => id === ids[0]) ? requestForId(ids[0]) : 'nomic';
}

/** CP-stm-132: requestSpaceFor's answer from the same one read per home, with the scope-space record when two or more
 * homes did not share one llama space (mixedScopeSpace; diagnostics only, the answer is unchanged). */
export function requestSpaceWithScope(homes: readonly { readonly db: Database; readonly projectId: string }[],
  consumer: VectorConsumer): { space: RequestSpace; scope: ScopeSpaceRecord | null } {
  const ids = homes.map(home => readVectorConsumer(home.db, consumer)?.active_space);
  const space = ids.length > 0 && ids.every(id => id === ids[0]) ? requestForId(ids[0]) : 'nomic';
  return { space, scope: mixedScopeSpace(homes.map((home, i) => ({ projectId: home.projectId, active: ids[i] ?? null,
    qualified: llamaRequestSpace(ids[i]) }))) };
}

/** A reader of one home with no request to agree on (start index, stored-to-stored checks): the consumer's active space. */
export function activeReadSpace(db: Database, consumer: VectorConsumer): RequestSpace {
  return requestForId(readVectorConsumer(db, consumer)?.active_space);
}

/** CP-stm-108 §2.7: the request space's calibration record for the 8B; null for nomic, whose readers keep today's
 * constants exactly (nomic's record holds the same values, registered only for a verified space). */
export function readerCalibration(space: RequestSpace): SpaceCalibration | null {
  const id = requestSpaceId(space);
  return id ? calibrationForSpace(id, 'qi1') : null;
}

/** Some home keeps a nomic family: falling back to a nomic query can still give meaning somewhere. */
export function anyNomicFamily(dbs: readonly Database[], consumer: VectorConsumer): boolean {
  return dbs.some(db => consumerReadTable(db, consumer, 'nomic') !== null);
}

/** The present active or retained family of `consumer` in the request's space here; null when this home keeps
 * none (a filling target is never read). Before migration 21 the nomic answer is today's table. */
export function consumerReadTable(db: Database, consumer: VectorConsumer, space: RequestSpace): ConsumerReadTable | null {
  const row = readVectorConsumer(db, consumer);
  if (!row) return space === 'nomic' ? { table: LEGACY_CONSUMER_TABLES[consumer], column: LEGACY_COLUMNS[consumer] } : null;
  for (const family of consumerFamilies(db, consumer, row)) {
    if (family.role === 'target') continue;
    // An active legacy family is today's read exactly, present or not (CP-106's verdict reports a missing table).
    if (space === 'nomic' && family.legacy && (family.role === 'active' || family.present))
      return { table: family.table, column: LEGACY_COLUMNS[consumer] };
    if (!family.present) continue;
    if (space !== 'nomic' && family.set?.space.spaceId === requestSpaceId(space))
      return { table: family.table, column: family.set.vectorColumn };
  }
  return null;
}
