/**
 * CP-stm-132 minimum Part A: why a multi-project scope did not share one qualified vector space. Diagnostics only.
 * Author: Partner-Opus (ses_e1c8cbb72ffe61oLYOCOvMhinV) 2026-11-16T02:32-06:00
 *
 * A pure reading of what the request-space readers already read. It decides nothing: state search's ladder
 * (classifyStateSearch) and file search's request space (requestSpaceFor) choose exactly as before; this record names the
 * homes that set the space the others did not share, for A2 (state payload 6, file payload 3) and sams_status.
 */

/** One home as a space reader saw it. */
export interface ScopeSpaceHome {
  readonly projectId: string;
  /** The consumer's active space ID; null when none is recorded (no family, or before migration 21). */
  readonly active: string | null;
  /** The active space qualifies for this reader: state search, a qualified space with a compiled OWL profile; files, a llama space. */
  readonly qualified: boolean;
  /** Present when the home's space metadata could not be read: the reader's own reason code. */
  readonly unreadable?: string;
}

export interface ScopeSpaceRecord {
  /** The qualified space the most readable homes are active in (a tie goes to the lower space ID); null when none is. */
  readonly space: string | null;
  /** The homes active in `space`. */
  readonly set_by: readonly string[];
  /** Readable homes not active in `space`, each with its own active space (null: none recorded). */
  readonly off_space: readonly { readonly project_id: string; readonly space: string | null }[];
  /** Homes whose space metadata could not be read, with the reader's reason. */
  readonly unreadable: readonly { readonly project_id: string; readonly reason: string }[];
}

/** The qualified space the most readable homes are active in; a tie goes to the lower space ID. Null when none is. */
export function majorityQualifiedSpace(homes: readonly ScopeSpaceHome[]): string | null {
  const counts = new Map<string, number>();
  for (const home of homes) {
    if (home.unreadable === undefined && home.qualified && home.active !== null) counts.set(home.active, (counts.get(home.active) ?? 0) + 1);
  }
  let best: string | null = null, most = 0;
  for (const [space, n] of counts) if (n > most || (n === most && best !== null && space < best)) { best = space; most = n; }
  return best;
}

/**
 * The record for a scope of two or more homes that did not share one qualified space: some home's metadata could not be
 * read, or some readable home is active in a qualified space that another home is not active in. Null otherwise: one home;
 * every home readable and active in the same qualified space; or every home readable with none active in a qualified space
 * (a uniform pre-model scope, which the readers search in nomic by design, not because one home differs).
 */
export function mixedScopeSpace(homes: readonly ScopeSpaceHome[]): ScopeSpaceRecord | null {
  if (homes.length < 2) return null;
  const readable = homes.map(home => home.unreadable === undefined);
  if (readable.every(Boolean) && !homes.some(home => home.qualified)) return null;
  const space = majorityQualifiedSpace(homes);
  const inSpace = homes.map((home, i) => readable[i]! && space !== null && home.qualified && home.active === space);
  if (inSpace.every(Boolean)) return null;
  return {
    space,
    set_by: homes.filter((_, i) => inSpace[i]).map(home => home.projectId),
    off_space: homes.filter((_, i) => readable[i] && !inSpace[i]).map(home => ({ project_id: home.projectId, space: home.active })),
    unreadable: homes.flatMap((home, i) => readable[i] ? [] : [{ project_id: home.projectId, reason: home.unreadable! }]),
  };
}
