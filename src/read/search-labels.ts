/**
 * CP-stm-087 A1: advisory result labels, appended after every other result key.
 * Author: Partner-Opus (ses_eb96d0365ffeB1Df8I8sDZ3aQx) 2026-10-16T16:40-05:00
 *
 * Rule (production design Appendix A): non-NULL invalid_at → retired; else eliminated → ruled_out;
 * else ARCHIVE priority → record; else current. overlays is always an array, ordered disputed,
 * status_inconsistent; status_inconsistent is exactly (status = superseded) XOR (invalid_at IS NOT NULL).
 * Labels describe the STORED entry (the same row that supplies epistemic_status / invalid_at), never
 * relevance, rank or a call-time replay projection. They change no ranking input.
 */
export type ResultClass = 'current' | 'record' | 'ruled_out' | 'retired';
export type ResultOverlay = 'disputed' | 'status_inconsistent';

export interface ResultLabels { class: ResultClass; overlays: ResultOverlay[] }

export function resultLabels(status: string, invalidAt: string | null | undefined, priority: string | null | undefined): ResultLabels {
  const invalidated = invalidAt !== null && invalidAt !== undefined;
  const cls: ResultClass = invalidated ? 'retired'
    : status === 'eliminated' ? 'ruled_out'
      : priority === 'ARCHIVE' ? 'record'
        : 'current';
  const overlays: ResultOverlay[] = [];
  if (status === 'disputed') overlays.push('disputed');
  if ((status === 'superseded') !== invalidated) overlays.push('status_inconsistent');
  return { class: cls, overlays };
}

/** Appends `class` then `overlays` as the LAST two own keys of `result` (mutates and returns it). */
export function withResultLabels<T extends object>(result: T, status: string, invalidAt: string | null | undefined, priority: string | null | undefined): T & ResultLabels {
  const labels = resultLabels(status, invalidAt, priority);
  const out = result as T & ResultLabels;
  out.class = labels.class;
  out.overlays = labels.overlays;
  return out;
}
