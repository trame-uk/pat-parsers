import type { Comparator, SubTestStatus } from './types.js';

export interface ParsedNumericToken {
  value: number;
  comparator?: Comparator;
  rawValue: string;
}

/**
 * Strictly parses a complete numeric token with optional leading comparator (`<`, `<=`, `=`, `>=`, `>`).
 * Handles leading-dot decimals like `.05` -> `0.05` and rejects partial matches or malformed strings.
 */
export function parseStrictNumericToken(token: string): ParsedNumericToken | null {
  const trimmed = token.trim();
  if (!trimmed) return null;
  const m = trimmed.match(/^(<=|>=|<|>|=)?\s*([+-]?(?:\d+(?:\.\d+)?|\.\d+))$/);
  if (!m) return null;
  const value = Number(m[2]);
  if (!Number.isFinite(value)) return null;
  return {
    value,
    comparator: m[1] as Comparator | undefined,
    rawValue: trimmed,
  };
}

export interface ParsedMeasurementToken {
  value?: number;
  comparator?: Comparator;
  rawValue?: string;
  units?: string;
  status?: SubTestStatus;
  /** True when non-empty text could not be cleanly parsed as a numeric value or simple status token */
  unparsed?: boolean;
}

/**
 * Parses an explicit status token (P/PASS, F/FAIL, S/SKIP/SKIPPED).
 * Returns `undefined` for unrecognized tokens — never defaults to PASS.
 */
export function parseExplicitStatusToken(token: string): SubTestStatus | undefined {
  const u = token.trim().toUpperCase();
  if (u === 'P' || u === 'PASS' || u === 'PASSED' || u === 'OK') return 'PASS';
  if (u === 'F' || u === 'FAIL' || u === 'FAILED') return 'FAIL';
  if (u === 'S' || u === 'SKIP' || u === 'SKIPPED' || u === 'N/A' || u === 'NA') return 'SKIPPED';
  return undefined;
}

/**
 * Strictly parses a measurement string containing an optional numeric value, optional unit,
 * and optional trailing status code (e.g. `0.08 OHM P`, `>299 MOhm P`, `FAIL`, `0.1 OHM S`).
 * Also detects annotated failure strings such as `FAIL (open circuit)` or `2 OHM FAIL (open)`.
 */
export function parseAsciiMeasurementPayload(raw: string): ParsedMeasurementToken {
  const trimmed = raw.trim();
  if (!trimmed) return {};

  const wholeStatus = parseExplicitStatusToken(trimmed);
  if (wholeStatus !== undefined) {
    return { status: wholeStatus, rawValue: trimmed };
  }

  if (/^(?:FAIL|FAILED)\b/i.test(trimmed)) {
    return { status: 'FAIL', rawValue: trimmed, unparsed: true };
  }

  if (/\b(?:FAIL|FAILED)\b/i.test(trimmed)) {
    const beforeFail = trimmed.split(/\b(?:FAIL|FAILED)\b/i)[0]?.trim() ?? '';
    if (beforeFail) {
      const inner = parseAsciiMeasurementPayload(beforeFail);
      if (inner.value !== undefined && !inner.unparsed) {
        return {
          value: inner.value,
          comparator: inner.comparator,
          rawValue: trimmed,
          units: inner.units,
          status: 'FAIL',
        };
      }
    }
    return { status: 'FAIL', rawValue: trimmed, unparsed: true };
  }

  const tokens = trimmed.split(/\s+/);
  let status: SubTestStatus | undefined;

  if (tokens.length >= 1) {
    const tailStatus = parseExplicitStatusToken(tokens[tokens.length - 1]);
    if (tailStatus !== undefined) {
      status = tailStatus;
      tokens.pop();
    }
  }

  if (tokens.length === 0) {
    return { status, rawValue: trimmed };
  }

  // Case 1: "<=0.08 OHM" or ">299" or ".05"
  const firstNum = parseStrictNumericToken(tokens[0]);
  if (firstNum) {
    const unitPart = tokens.slice(1).join(' ').trim() || undefined;
    return {
      value: firstNum.value,
      comparator: firstNum.comparator,
      rawValue: firstNum.rawValue,
      units: unitPart,
      status,
    };
  }

  // Case 2: attached unit such as ">299MΩ" or "0.08OHM" or ".05A"
  if (tokens.length === 1) {
    const attached = tokens[0].match(
      /^(<=|>=|<|>|=)?([+-]?(?:\d+(?:\.\d+)?|\.\d+))([A-Za-zΩµμ/%]+)$/,
    );
    if (attached) {
      const value = Number(attached[2]);
      if (Number.isFinite(value)) {
        return {
          value,
          comparator: attached[1] as Comparator | undefined,
          rawValue: `${attached[1] ?? ''}${attached[2]}`,
          units: attached[3],
          status,
        };
      }
    }
  }

  // Case 3: comparator separated from number, e.g. "> 299 MΩ"
  if (tokens.length >= 2 && /^(<=|>=|<|>|=)$/.test(tokens[0])) {
    const secondNum = parseStrictNumericToken(`${tokens[0]}${tokens[1]}`);
    if (secondNum) {
      const unitPart = tokens.slice(2).join(' ').trim() || undefined;
      return {
        value: secondNum.value,
        comparator: secondNum.comparator,
        rawValue: secondNum.rawValue,
        units: unitPart,
        status,
      };
    }
  }

  return { status, rawValue: trimmed, unparsed: true };
}

export type UnitNormalizer = (value: number, rawUnits?: string) => { value: number; units: string } | null;

/**
 * Case-sensitive normalization of earth resistance to Ohms (Ω).
 * Accepts `Ω`/`ohm`/`ohms`/`R` (1×), lowercase `mΩ`/`mOhm`/`milliohm` (1e-3×), `kΩ`/`kOhm` (1e3×).
 * Rejects megaohms (`MΩ`/`MOhm`/`MEG`) and incompatible dimensions (`V`, `A`, `mA`, etc.).
 */
export function normalizeOhms(
  value: number,
  rawUnits?: string,
): { value: number; units: 'Ω' } | null {
  if (!Number.isFinite(value)) return null;
  if (!rawUnits) return { value, units: 'Ω' };
  const u = rawUnits.trim().replace(/Ω/g, 'Ohm').replace(/ω/g, 'ohm');

  if (/^m(?:[Oo]hms?|illiohms?)$/.test(u)) {
    return { value: Number((value / 1000).toFixed(6)), units: 'Ω' };
  }
  if (/^(?:[Oo]hms?|OHMS?|[Rr])$/.test(u)) {
    return { value, units: 'Ω' };
  }
  if (/^[Kk](?:[Oo]hms?|OHMS?)$/.test(u)) {
    return { value: Number((value * 1000).toFixed(6)), units: 'Ω' };
  }
  return null;
}

/**
 * Case-sensitive normalization of insulation resistance to Megaohms (MΩ).
 * Accepts uppercase `MΩ`/`MOhm`/`M`, `MEG`/`megohm` (1×), `GΩ`/`GOhm`/`gig` (1e3×),
 * `kΩ`/`kOhm` (1e-3×), `Ω`/`ohm` (1e-6×). Strictly rejects lowercase `mΩ`/`mOhm` (milliohms).
 */
export function normalizeMegaOhms(
  value: number,
  rawUnits?: string,
): { value: number; units: 'MΩ' } | null {
  if (!Number.isFinite(value)) return null;
  if (!rawUnits) return { value, units: 'MΩ' };
  const u = rawUnits.trim().replace(/Ω/g, 'Ohm').replace(/ω/g, 'ohm');

  if (/^M(?:[Oo]hms?|OHMS?)?$/.test(u) || /^(?:megs?|megohms?)$/i.test(u)) {
    return { value, units: 'MΩ' };
  }
  if (/^(?:[Gg][Oo]hms?|GOHMS?|gig)$/i.test(u)) {
    return { value: Number((value * 1000).toFixed(6)), units: 'MΩ' };
  }
  if (/^[Kk](?:[Oo]hms?|OHMS?)$/.test(u)) {
    return { value: Number((value / 1000).toFixed(6)), units: 'MΩ' };
  }
  if (/^(?:[Oo]hms?|OHMS?)$/.test(u)) {
    return { value: Number((value / 1_000_000).toFixed(6)), units: 'MΩ' };
  }
  return null;
}

/**
 * Normalizes leakage current to milliamps (mA).
 */
export function normalizeMilliamps(
  value: number,
  rawUnits?: string,
): { value: number; units: 'mA' } | null {
  if (!Number.isFinite(value)) return null;
  if (!rawUnits) return { value, units: 'mA' };
  const u = rawUnits.trim();
  if (u === 'mA' || u === 'ma' || u === 'MA') {
    return { value, units: 'mA' };
  }
  if (/^[uµμ][Aa]$/.test(u)) {
    return { value: Number((value / 1000).toFixed(6)), units: 'mA' };
  }
  if (/^(?:A|a|amps?)$/i.test(u)) {
    return { value: Number((value * 1000).toFixed(6)), units: 'mA' };
  }
  return null;
}

/**
 * Normalizes load power to kVA (handles VA, kVA, W, kW).
 */
export function normalizeKva(
  value: number,
  rawUnits?: string,
): { value: number; units: 'kVA' } | null {
  if (!Number.isFinite(value)) return null;
  if (!rawUnits) return { value, units: 'kVA' };
  const u = rawUnits.trim().toLowerCase();
  if (u === 'kva' || u === 'kw') return { value, units: 'kVA' };
  if (u === 'va' || u === 'w') return { value: Number((value / 1000).toFixed(6)), units: 'kVA' };
  return null;
}

/**
 * Normalizes current to Amps (A).
 */
export function normalizeAmps(
  value: number,
  rawUnits?: string,
): { value: number; units: 'A' } | null {
  if (!Number.isFinite(value)) return null;
  if (!rawUnits) return { value, units: 'A' };
  const u = rawUnits.trim().toLowerCase();
  if (u === 'a' || u === 'amp' || u === 'amps') return { value, units: 'A' };
  if (u === 'ma') return { value: Number((value / 1000).toFixed(6)), units: 'A' };
  return null;
}

/**
 * Strips ANSI escape sequences and non-printable control characters before terminal printing.
 */
export function sanitizeTerminalText(input: string): string {
  return input
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, ' ')
    .trim();
}
