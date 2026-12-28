const MONTHS: Record<string, number> = {
  JAN: 1,
  FEB: 2,
  MAR: 3,
  APR: 4,
  MAY: 5,
  JUN: 6,
  JUL: 7,
  AUG: 8,
  SEP: 9,
  OCT: 10,
  NOV: 11,
  DEC: 12,
};

export interface ParsedDateResult {
  iso?: string;
  raw: string;
  valid: boolean;
}

/**
 * Constructs an ISO-8601 UTC timestamp ONLY when all calendar & clock components are strictly valid.
 * Rejects rollover dates such as 31/02/2026 or 29/02/2025 rather than normalizing to March.
 */
export function buildValidatedIsoDate(
  year: number,
  month: number,
  day: number,
  hour = 0,
  minute = 0,
  second = 0,
): string | undefined {
  if (
    !Number.isInteger(year) ||
    !Number.isInteger(month) ||
    !Number.isInteger(day) ||
    !Number.isInteger(hour) ||
    !Number.isInteger(minute) ||
    !Number.isInteger(second)
  ) {
    return undefined;
  }
  if (year < 1980 || year > 2100) return undefined;
  if (month < 1 || month > 12) return undefined;
  if (day < 1 || day > 31) return undefined;
  if (hour < 0 || hour > 23) return undefined;
  if (minute < 0 || minute > 59) return undefined;
  if (second < 0 || second > 59) return undefined;

  const d = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    d.getUTCFullYear() !== year ||
    d.getUTCMonth() !== month - 1 ||
    d.getUTCDate() !== day ||
    d.getUTCHours() !== hour ||
    d.getUTCMinutes() !== minute ||
    d.getUTCSeconds() !== second
  ) {
    return undefined;
  }
  return d.toISOString();
}

export function formatRawBinaryDate(
  year: number,
  month: number,
  day: number,
  hour = 0,
  minute = 0,
  second = 0,
): string {
  const pad2 = (n: number) => String(n).padStart(2, '0');
  const pad4 = (n: number) => String(n).padStart(4, '0');
  return `${pad4(year)}-${pad2(month)}-${pad2(day)} ${pad2(hour)}:${pad2(minute)}:${pad2(second)}`;
}

export function parseDmyDateTime(rawDate: string, rawTime?: string): ParsedDateResult {
  const trimmedDate = rawDate.trim();
  const raw = rawTime && rawTime.trim() ? `${trimmedDate} ${rawTime.trim()}` : trimmedDate;
  if (!trimmedDate) return { raw: '', valid: false };

  const m = trimmedDate.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2}|\d{4})$/);
  if (!m) return { raw, valid: false };

  const day = Number(m[1]);
  const month = Number(m[2]);
  let year = Number(m[3]);
  if (m[3].length === 2) year += year >= 80 ? 1900 : 2000;

  let hour = 0;
  let minute = 0;
  let second = 0;
  if (rawTime && rawTime.trim()) {
    const tm = rawTime.trim().match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
    if (!tm) return { raw, valid: false };
    hour = Number(tm[1]);
    minute = Number(tm[2]);
    second = tm[3] !== undefined ? Number(tm[3]) : 0;
  }

  const iso = buildValidatedIsoDate(year, month, day, hour, minute, second);
  return { iso, raw, valid: iso !== undefined };
}

export function parseFlukeDate(raw: string): ParsedDateResult {
  const trimmed = raw.trim();
  if (!trimmed) return { raw: '', valid: false };

  const m = trimmed.match(/^(\d{1,2})-([A-Za-z]{3})-(\d{2}|\d{4})$/);
  if (!m) return { raw: trimmed, valid: false };

  const day = Number(m[1]);
  const month = MONTHS[m[2].toUpperCase()];
  if (month === undefined) return { raw: trimmed, valid: false };

  let year = Number(m[3]);
  if (m[3].length === 2) year += year >= 80 ? 1900 : 2000;

  const iso = buildValidatedIsoDate(year, month, day, 0, 0, 0);
  return { iso, raw: trimmed, valid: iso !== undefined };
}

export function parseUkOrIsoDate(raw: string): ParsedDateResult {
  const trimmed = raw.trim();
  if (!trimmed) return { raw: '', valid: false };

  // UK DD/MM/YYYY or DD-MM-YYYY with optional HH:MM(:SS)
  const uk = trimmed.match(
    /^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})(?:[T\s]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/,
  );
  if (uk) {
    const day = Number(uk[1]);
    const month = Number(uk[2]);
    const year = Number(uk[3]);
    const hour = uk[4] !== undefined ? Number(uk[4]) : 0;
    const minute = uk[5] !== undefined ? Number(uk[5]) : 0;
    const second = uk[6] !== undefined ? Number(uk[6]) : 0;
    const iso = buildValidatedIsoDate(year, month, day, hour, minute, second);
    return { iso, raw: trimmed, valid: iso !== undefined };
  }

  // ISO-8601 YYYY-MM-DD with optional time & timezone
  const isoMatch = trimmed.match(
    /^(\d{4})-(\d{2})-(\d{2})(?:[T\s](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,6})?)?(Z|[+-]\d{2}:?\d{2})?)?$/,
  );
  if (isoMatch) {
    const year = Number(isoMatch[1]);
    const month = Number(isoMatch[2]);
    const day = Number(isoMatch[3]);
    const hour = isoMatch[4] !== undefined ? Number(isoMatch[4]) : 0;
    const minute = isoMatch[5] !== undefined ? Number(isoMatch[5]) : 0;
    const second = isoMatch[6] !== undefined ? Number(isoMatch[6]) : 0;
    const baseValid = buildValidatedIsoDate(year, month, day, hour, minute, second);
    if (!baseValid) return { raw: trimmed, valid: false };

    if (isoMatch[7] && isoMatch[7] !== 'Z') {
      const parsed = new Date(trimmed);
      if (Number.isNaN(parsed.getTime())) return { raw: trimmed, valid: false };
      return { iso: parsed.toISOString(), raw: trimmed, valid: true };
    }
    return { iso: baseValid, raw: trimmed, valid: true };
  }

  // Fluke DD-MMM-YY(YY) in CSV exports
  const fluke = parseFlukeDate(trimmed);
  if (fluke.valid) return fluke;

  return { raw: trimmed, valid: false };
}
