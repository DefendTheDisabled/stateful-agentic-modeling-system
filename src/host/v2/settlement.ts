/** CP-stm-107 D11: residual operations retain their resources until actual settlement. */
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
  held(lease: string): boolean;
  retain(operations: readonly Residual[], close: () => void | Promise<void>, record: Diagnostic): void;
}

const SLOT = Symbol.for('dtd.sams.v2.settlement.v1');

/** Install-if-absent only, including during replacement-module evaluation. */
export function settlementRegistry(): SettlementRegistry {
  const realm = globalThis as unknown as Record<symbol, unknown>;
  const existing = realm[SLOT] as SettlementRegistry | undefined;
  if (existing !== undefined) {
    if (existing.schema !== 1 || !(existing.residuals instanceof Map)
      || typeof existing.held !== 'function' || typeof existing.retain !== 'function') {
      throw new Error('Incompatible SAMS v2 settlement registry; restart with one generation');
    }
    return existing;
  }
  const residuals = new Map<string, Residual>();
  const registry: SettlementRegistry = {
    schema: 1, residuals,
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
  return `embedding-claims:${process.platform === 'win32' ? dbPath.toLowerCase() : dbPath}:${table}`;
}
