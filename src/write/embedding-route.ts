/** CP-stm-108 C14 (§2.5.3, §12.2): inline producers embed only into the consumer's active family.
 *
 * Nomic active (the seed, or after a rollback): today's path exactly, with the caller's own provider and the legacy
 * table. Non-nomic active: the active space's provider (providerForSpace), and in the write's own transaction, before
 * the store, the nomic row's embedding_status set to `pending` (§2.5.1), which is also how the retained nomic family's
 * drain re-makes the row. Pieces are never inline: the generic family drain makes them, nudged after the commit.
 * A consumer switched between the embed and the store gets no inline vector; its drains catch the row up.
 */
import type { Database } from 'bun:sqlite';
import type { AttributedEmbedding, EmbeddingPath, EmbeddingProvider } from '../types.js';
import { LEGACY_CONSUMER_TABLES, readVectorConsumer, spaceFamilySetForTable, type VectorConsumer } from '../embedding/space-families.js';
import { providerForSpace } from '../embedding/space-query.js';
import { storeVector, type MeaningSkipReason, type StoreResult } from '../embedding/vector-space.js';
import { embedDocumentAttributed } from './embedding.js';
import { getEmbeddingRecovery, resumeEmbeddingDrains } from '../lifecycle/embedding-recovery.js';

export interface InlineRoute {
  readonly consumer: VectorConsumer;
  /** The consumer's active family. */
  readonly table: string;
  /** The provider for the active family's space; the caller's own on the legacy path. Null: no inline vector. */
  readonly provider: EmbeddingProvider | null;
  readonly legacy: boolean;
  /** Why a non-nomic active family gets no inline vector here. */
  readonly reason?: MeaningSkipReason;
}

/** One vector_consumers read; before migration 21 (or for the seeded legacy family) the legacy path. */
export function inlineRoute(db: Database, consumer: VectorConsumer, provider: EmbeddingProvider | null,
  resolve: (base: EmbeddingProvider, spaceId: string) => ReturnType<typeof providerForSpace> = providerForSpace): InlineRoute {
  const row = readVectorConsumer(db, consumer);
  const legacy = LEGACY_CONSUMER_TABLES[consumer];
  if (!row || row.active_table === legacy) return { consumer, table: legacy, provider, legacy: true };
  const set = spaceFamilySetForTable(row.active_table);
  if (!set || set.consumer !== consumer) return { consumer, table: row.active_table, provider: null, legacy: false, reason: 'space_mismatch' };
  if (!provider) return { consumer, table: set.lead, provider: null, legacy: false, reason: 'binding_not_admitted' };
  let served: ReturnType<typeof providerForSpace>;
  try { served = resolve(provider, set.space.spaceId); }
  catch { served = { provider: null, reason: 'binding_not_admitted' }; } // the stub until stream A's provider is composed
  return served.provider ? { consumer, table: set.lead, provider: served.provider, legacy: false }
    : { consumer, table: set.lead, provider: null, legacy: false, reason: served.reason };
}

const NO_VECTOR: AttributedEmbedding = Object.freeze({ vector: null, binding: null, attribution: null });
/** Embed before the write transaction (HM-02-001), through the route's provider. */
export async function embedInline(route: InlineRoute, text: string): Promise<AttributedEmbedding> {
  return route.provider ? embedDocumentAttributed(route.provider, text) : NO_VECTOR;
}

export interface StateInlineStore {
  readonly rowid: number; readonly sourceText: string; readonly produced: AttributedEmbedding;
  readonly path: EmbeddingPath; readonly replace?: boolean;
}
/** Inside the write transaction. Legacy: exactly today's storeVector call (undefined without a vector). */
export function storeStateInline(db: Database, route: InlineRoute, input: StateInlineStore): StoreResult | undefined {
  const { rowid, sourceText, produced, path, replace } = input;
  const provider = route.provider;
  if (route.legacy) {
    return produced.vector ? storeVector(db, {
      table: 'vec_state_entries', rowid, sourceText, vector: produced.vector, attribution: produced.attribution, path,
      ...(replace ? { replace: true } : {}), mode: provider?.embeddingMode ?? 'gpu', dimensions: provider?.dimensions, modelId: provider?.modelId,
    }) : undefined;
  }
  // Before the store, so the status trigger cannot remove the vector this write installs; nomic re-makes the row.
  db.query("UPDATE state_entries SET embedding_status='pending' WHERE id=?").run(rowid);
  nudgeDrains(db);
  if (!produced.vector || readVectorConsumer(db, 'state')?.active_table !== route.table) return undefined;
  return storeVector(db, { table: route.table, rowid, sourceText, vector: produced.vector, attribution: produced.attribution, path,
    replace: true, mode: provider?.embeddingMode ?? 'gpu', dimensions: provider?.dimensions, modelId: provider?.modelId });
}

/** After the caller's commit (a macrotask later), let the bound recovery runtime catch up the other maintained families
 * and the entry's piece set. Coalesces with a running pass; no runtime bound (tests, read-only): nothing. A nudge counts
 * and drains only rows changed since the runtime's last full count, never whole families (CP-086 owner C8, F1). */
export function nudgeDrains(db: Database): void {
  const runtime = getEmbeddingRecovery(db);
  if (!runtime) return;
  if (runtime.nudge) { runtime.nudge(); return; }
  const timer = setTimeout(() => { void resumeEmbeddingDrains(db, 'nudge')?.catch(() => { /* the runtime logs */ }); }, 0);
  (timer as { unref?: () => void }).unref?.();
}
