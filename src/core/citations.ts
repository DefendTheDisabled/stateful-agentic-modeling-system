/**
 * CP-stm-100 C-A6: the one pattern for a project's own entry citations in display form, `<name>:<n>` (and
 * `<uuid>:<n>` when a UUID is given). Every matcher that reads citations in entry text uses it: the session-start
 * currency cues, the task block's named IDs, the read tools' `cited_not_current`, and the start index's cited lane.
 *
 * Boundaries are the cited lane's (CP-stm-085 B4): no letter, digit, `_`, `.` or `-` before the name, and no letter,
 * digit or `_` after the number; the number starts at 1. The name (and UUID) match case-insensitively, so a
 * sentence-initial `State-model:42` is the same citation as `state-model:42` (state-model:1517); the boundary
 * classes already hold both cases and digits have none, so the flag changes only the name. Group 1 is the number.
 * Callers build the address from the configured name, never from the matched text.
 */
const escapePattern = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function ownCitationPattern(name: string, uuid?: string | null): RegExp {
  const forms = [...new Set([name, uuid].filter((value): value is string => !!value))].map(escapePattern);
  if (!forms.length) return /(?!)/g;
  return new RegExp(`(?<![A-Za-z0-9_.-])(?:${forms.join('|')}):([1-9][0-9]*)(?![A-Za-z0-9_])`, 'gi');
}
