import { realpathSync } from 'node:fs';
import { normalizeRegistryPath } from '../../core/single-flight-registry.js';

/** CP-stm-107 D11: claims belong to live operations, not only to Cleanup residuals. */
export type ClaimTable = 'state_entries' | 'project_files' | 'session_message_embeddings';
export type ClaimTracker = (dbPath: string, table: ClaimTable, rows: readonly number[]) => () => void;
export interface EmbeddingLifetime { signal?: AbortSignal; claim?: ClaimTracker }
interface LiveClaim { owner: string; dbPath: string; table: ClaimTable; rows: readonly number[] }

function canonicalDbPath(path: string): string {
  // The file exists at acquisition. Also accept a future/nonexistent path for lookups.
  try { return normalizeRegistryPath(realpathSync.native(path)); }
  catch { return normalizeRegistryPath(path); }
}

export interface OperationIdentity {
  id: string;
  owner: string;
  kind: string;
  startedAt: string;
  sessionID?: string;
  leases: readonly string[];
}

export type Diagnostic = (event: string, detail: Record<string, unknown>) => void;
export interface Residual extends OperationIdentity {
  done: Promise<unknown>;
}
export interface SettlementRegistry {
  readonly schema: 1;
  readonly residuals: Map<string, Residual>;
  readonly claims: Map<symbol, LiveClaim>;
  claim(owner: string, dbPath: string, table: ClaimTable, rows: readonly number[]): () => void;
  liveClaims(dbPath: string, table: ClaimTable): readonly number[];
  held(lease: string): boolean;
  retain(operations: readonly Residual[], close: () => void | Promise<void>, record: Diagnostic): void;
}

const SLOT = Symbol.for('dtd.sams.v2.settlement.v1');

/** Install-if-absent only, including during replacement-module evaluation. */
export function settlementRegistry(): SettlementRegistry {
  const realm = globalThis as unknown as Record<symbol, unknown>;
  const existing = realm[SLOT] as SettlementRegistry | undefined;
  if (existing !== undefined) {
    if (existing.schema !== 1 || !(existing.residuals instanceof Map) || !(existing.claims instanceof Map)
      || typeof existing.claim !== 'function' || typeof existing.liveClaims !== 'function'
      || typeof existing.held !== 'function' || typeof existing.retain !== 'function') {
      throw new Error('Incompatible SAMS v2 settlement registry; restart with one generation');
    }
    return existing;
  }
  const residuals = new Map<string, Residual>();
  const claims = new Map<symbol, LiveClaim>();
  const registry: SettlementRegistry = {
    schema: 1, residuals, claims,
    claim(owner, path, table, rows) {
      const token = Symbol(owner);
      claims.set(token, { owner, dbPath: canonicalDbPath(path), table, rows: [...rows] });
      return () => { claims.delete(token); }; // release only this acquisition, never a successor's
    },
    liveClaims(path, table) {
      const dbPath = canonicalDbPath(path);
      return [...new Set([...claims.values()].filter(claim => claim.dbPath === dbPath && claim.table === table)
        .flatMap(claim => [...claim.rows]))];
    },
    // Diagnostic/test-only: lease labels report residuals; they do not enforce exclusion.
    held: lease => [...residuals.values()].some(operation => operation.leases.includes(lease)),
    retain(operations, close, record) {
      for (const operation of operations) residuals.set(operation.id, operation);
      // Shared activation handles can be used by every residual. Keep the group until all
      // settle, rather than closing a shared handle when the first operation completes.
      void Promise.allSettled(operations.map(operation => operation.done)).then(async () => {
        try {
          await close();
          for (const operation of operations) residuals.delete(operation.id);
          record('residual-complete', { operations: operations.map(({ done: _, ...identity }) => identity) });
        } catch (error) {
          // A failed close is not completion. Keep the resource/lease evidence inspectable.
          record('residual-close-failed', { owners: operations.map(operation => operation.owner), error: String(error) });
        }
      });
    },
  };
  Object.defineProperty(realm, SLOT, { value: registry, configurable: true });
  return registry;
}

export function embeddingClaimLease(dbPath: string, table: string): string {
  return `embedding-claims:${canonicalDbPath(dbPath)}:${table}`;
}
