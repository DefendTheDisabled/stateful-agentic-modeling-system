/**
 * CP-stm-108: raw state-entry lead and piece vectors per vector space, for OWL production (CP-114) and the start lane.
 * Contract: Artifacts_Agents/relay-files/2026-10-31T13-45_report_cp108-state-vector-accessor-contract.md (v1.1).
 * Pure read: no provider, broker or tool imports. Callers compute their own cosines; arrays are read-only views
 * into a shared cache and must not be mutated.
 *
 * STUB PIN: signatures only. The implementation lands on agent/cp-stm-108-impl before session 1 composes it.
 */
import type { Database } from 'bun:sqlite';
import type { MeaningSkipReason, VectorSpace } from './vector-space.js';

/** One state family set (lead, and pieces where the space has them) in one space of one database. */
export interface StateSpaceStatus {
  /** Full CP-106 space ID, e.g. 'Qwen3-Embedding-8B/q8_0/tq1@<16 hex>'. */
  readonly spaceId: string;
  /** e.g. 'Qwen3-Embedding-8B/q8_0/tq1', 'nomic-embed-text-v1.5/fp16/tp1'. */
  readonly label: string;
  /** 1024 (8B), 768 (nomic). */
  readonly dims: number;
  /** active: this project's state consumer reads it; retained: kept current for rollback and mixed calls. */
  readonly role: 'active' | 'retained';
  /** A calibration record exists for this space (CP-108 2.7). */
  readonly qualified: boolean;
  /** False for nomic (no pieces family). */
  readonly hasPieces: boolean;
  /** Eligible rows without a current lead vector (catching up). */
  readonly leadPending: number;
  /** Eligible rows over 2,048 UTF-16 units without a complete current piece set. */
  readonly longWithoutPieces: number;
}

export interface StateVectorRequestRow {
  readonly id: number;
  /** sha256(content, 'utf8') of the content the caller is scoring; a mismatch withholds the row's vectors. */
  readonly contentSha256?: string;
}

export interface StatePieces {
  /** At least 2. */
  readonly n: number;
  /** n * dims float32, row-major, chunk_index order. */
  readonly vectors: Float32Array;
  /** 2n: [start_unit, end_unit) per piece, UTF-16 offsets into content. */
  readonly spans: Uint32Array;
}

export interface StateVectors {
  /** sha256(content, 'utf8') of the exact raw content these vectors were made from. */
  readonly contentSha256: string;
  readonly lead: Float32Array | null;
  readonly pieces: StatePieces | null;
}

export type StateVectorRead =
  | {
    readonly ok: true;
    readonly spaceId: string;
    readonly dims: number;
    /** undefined: the row was not requested. */
    get(id: number): StateVectors | undefined;
    readonly counts: {
      readonly requested: number;
      readonly lead: number;
      readonly longWithPieces: number;
      readonly longWithoutPieces: number;
      readonly shaRefused: number;
    };
  }
  | { readonly ok: false; readonly reason: MeaningSkipReason };

/** Every state family set this database maintains (at most one per space), or why none can be read. */
export function stateSpaces(_db: Database): readonly StateSpaceStatus[] | { readonly unavailable: MeaningSkipReason } {
  throw new Error('CP108_NOT_IMPLEMENTED: stateSpaces');
}

/** Raw vectors of the requested rows from this database's state family set in exactly `space`. Call inside the
 * caller's read snapshot. */
export function readStateVectors(_db: Database, _space: VectorSpace | string,
  _rows: readonly StateVectorRequestRow[]): StateVectorRead {
  throw new Error('CP108_NOT_IMPLEMENTED: readStateVectors');
}
