/** Independent arithmetic reference for the SQL CTE checks. Not a shipped ranking path. */
export function computeStability(utility: number, gap: number | null): number {
  const spacing = utility > 1 && gap !== null ? 0.5 * Math.tanh(Math.min(gap, 10) / 3) : 0;
  return Math.max(3, Math.min(100, 8 * Math.log(utility + 1) * (1 + spacing)));
}

export function computeRetrievalStrength(distance: number, stability: number): number {
  return stability > 0 ? Math.max(0.05, Math.exp(-distance / stability)) : 0.05;
}

export function computeHybridDecay(now: number, last: number | null, created: number | null,
  daysSinceUseful: number | null, daysSinceCreation: number): number {
  if (last !== null && daysSinceUseful !== null) return now - last + 0.3 * Math.log(1 + daysSinceUseful);
  const sessions = created !== null ? now - created : Math.ceil(daysSinceCreation);
  return sessions + 0.3 * Math.log(1 + daysSinceCreation);
}

export function computeRawBaseScore(retrieval: number, storage: number, access: number, derived: number): number {
  return 0.4 * retrieval + 0.2 * storage + 0.25 * access + 0.15 * derived;
}

export function computePhaseBoost(tags: string[] | null, section: string | null, phase: string | null): number {
  return phase && (tags?.includes(phase) || section === phase || section?.startsWith(`${phase}/`)) ? 1.3 : 1;
}
