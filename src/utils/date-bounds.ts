/**
 * Date filter bounds supplied by agents: sams_search `since`, session_list `from_date` / `to_date`.
 *
 * SAMS keeps timestamps as SQLite UTC text, 'YYYY-MM-DD HH:MM:SS' (SPEC §1.6), and these filters
 * compare that text directly. An ISO 8601 bound compared raw goes wrong three ways: 'T' sorts after
 * the stored space, an offset is ignored, and a date alone sorts before every time on its own day.
 * Converting each bound to the stored form first makes the comparison mean what it says.
 */

const BOUND = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}(?::?\d{2})?)?)?$/i;

/**
 * Convert an ISO 8601 date or date-time to SQLite UTC text ('YYYY-MM-DD HH:MM:SS') for a filter
 * comparison. A value without an offset is UTC. A date alone is 00:00:00 as a lower bound and
 * 23:59:59 as an upper bound, so an upper bound includes its whole day. Fractional seconds are
 * dropped. Throws an error naming `param` when the value is not a valid date or date-time, so a
 * malformed bound is reported instead of silently matching nothing.
 */
export function toSqliteUtcBound(value: string, side: 'lower' | 'upper', param: string): string {
  const invalid = (): Error => new Error(
    `Invalid ${param} '${value}': use an ISO 8601 date or date-time, e.g. 2026-09-24, `
      + '2026-09-24T16:02:00Z or 2026-09-24T11:02:00-05:00; a value without an offset is UTC.',
  );
  const match = BOUND.exec(String(value).trim());
  if (!match) throw invalid();
  const [, y, mo, d, h, mi, s, offset] = match as unknown as (string | undefined)[];
  const dateOnly = h === undefined;
  const end = side === 'upper';
  const year = Number(y);
  const month = Number(mo);
  const day = Number(d);
  const hour = dateOnly ? (end ? 23 : 0) : Number(h);
  const minute = dateOnly ? (end ? 59 : 0) : Number(mi);
  const second = dateOnly ? (end ? 59 : 0) : Number(s ?? 0);
  if (hour > 23 || minute > 59 || second > 59) throw invalid();
  // Date.UTC rolls an impossible day (2026-02-30) into the next month and maps years 0-99 to
  // 1900-1999; the round trip rejects both.
  const midnight = new Date(Date.UTC(year, month - 1, day));
  if (midnight.getUTCFullYear() !== year || midnight.getUTCMonth() !== month - 1 || midnight.getUTCDate() !== day) {
    throw invalid();
  }
  let offsetMinutes = 0;
  if (offset !== undefined && offset.toUpperCase() !== 'Z') {
    const digits = offset.slice(1).replace(':', '');
    const offsetHours = Number(digits.slice(0, 2));
    const extraMinutes = digits.length > 2 ? Number(digits.slice(2)) : 0;
    if (offsetHours > 23 || extraMinutes > 59) throw invalid();
    offsetMinutes = (offset.startsWith('-') ? -1 : 1) * (offsetHours * 60 + extraMinutes);
  }
  const utcMs = Date.UTC(year, month - 1, day, hour, minute, second) - offsetMinutes * 60_000;
  return new Date(utcMs).toISOString().replace(/\.\d{3}Z$/, '').replace('T', ' ');
}
