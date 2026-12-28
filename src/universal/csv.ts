import { isPrintableTextBytes } from '../binary.js';
import { parseUkOrIsoDate } from '../date.js';
import { PatParseError } from '../errors.js';
import { enforceInputLimit, INTERNAL_LIMITS, resolveParseOptions } from '../limits.js';
import {
  classifyEquipment,
  collectWarnings,
  convertMeasurementUnit,
  createEmptyVisualChecks,
  finalizeRecord,
} from '../normalize.js';
import {
  normalizeMegaOhms,
  normalizeMilliamps,
  normalizeOhms,
  parseAsciiMeasurementPayload,
  parseExplicitStatusToken,
  parseStrictNumericToken,
  type UnitNormalizer,
} from '../text.js';
import type {
  Diagnostic,
  ParsedBatch,
  ParsedRecord,
  ParseOptions,
  SubTestResult,
  SubTestStatus,
  TestOutcome,
  VisualChecks,
} from '../types.js';

export interface CsvParseResult {
  rows: string[][];
  rowSyntaxErrors: Map<number, Diagnostic[]>;
  diagnostics: Diagnostic[];
  recovered: boolean;
}

/**
 * Strict clean-room RFC-4180 CSV parser with exact line/column diagnostics.
 * - Preserves whitespace inside quoted fields (trims only unquoted cells).
 * - Rejects unterminated quotes, stray quotes in unquoted fields, and trailing text after closing quotes.
 * - Associates syntax errors with the exact row index so recovery mode marks affected records CORRUPT.
 */
export function parseCsvRowsStrict(
  text: string,
  options?: { mode?: 'strict' | 'recover'; filename?: string; maxLineLength?: number; maxRecords?: number },
): CsvParseResult {
  const mode = options?.mode ?? 'strict';
  const filename = options?.filename;
  const maxLineLength = options?.maxLineLength ?? 65_536;
  const maxRecords = options?.maxRecords ?? 100_000;

  const normalized = text.replace(/^\uFEFF/, '');
  const rows: string[][] = [];
  const rowSyntaxErrors = new Map<number, Diagnostic[]>();
  const diagnostics: Diagnostic[] = [];
  let recovered = false;

  let row: string[] = [];
  let cell = '';
  let cellWasQuoted = false;
  let inQuotes = false;
  let afterClosingQuote = false;
  let line = 1;
  let col = 1;
  let currentLineChars = 0;
  let quoteStartLine = 1;
  let quoteStartCol = 1;
  let currentRowErrors: Diagnostic[] = [];

  const pushCell = () => {
    row.push(cellWasQuoted ? cell : cell.trim());
    cell = '';
    cellWasQuoted = false;
    afterClosingQuote = false;
  };

  const pushRow = () => {
    if (row.some((c) => c.length > 0)) {
      if (rows.length > maxRecords) {
        throw new PatParseError(
          'LIMIT_EXCEEDED',
          `CSV exceeds maximum row count (${maxRecords}).`,
          { filename, line },
        );
      }
      const rowIndex = rows.length;
      rows.push(row);
      if (currentRowErrors.length > 0) {
        rowSyntaxErrors.set(rowIndex, currentRowErrors);
      }
    }
    row = [];
    currentRowErrors = [];
    currentLineChars = 0;
  };

  const syntaxError = (message: string, errLine: number, errCol: number) => {
    if (mode === 'strict') {
      throw new PatParseError('SYNTAX_ERROR', message, {
        filename,
        line: errLine,
        column: errCol,
      });
    }
    recovered = true;
    const diag: Diagnostic = {
      severity: 'error',
      code: 'CSV_SYNTAX_ERROR',
      message,
      line: errLine,
      column: errCol,
    };
    diagnostics.push(diag);
    currentRowErrors.push(diag);
  };

  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i];
    const next = normalized[i + 1];

    currentLineChars += 1;
    if (currentLineChars > maxLineLength) {
      throw new PatParseError(
        'LIMIT_EXCEEDED',
        `CSV line ${line} exceeds maxLineLength (${maxLineLength}).`,
        { filename, line, column: col },
      );
    }

    if (inQuotes) {
      if (ch === '"' && next === '"') {
        cell += '"';
        i += 1;
        col += 2;
      } else if (ch === '"') {
        inQuotes = false;
        afterClosingQuote = true;
        col += 1;
      } else {
        cell += ch;
        if (ch === '\n') {
          line += 1;
          col = 1;
        } else {
          col += 1;
        }
      }
      continue;
    }

    if (afterClosingQuote) {
      if (ch === ',') {
        pushCell();
        col += 1;
        continue;
      }
      if (ch === '\r' && next === '\n') {
        pushCell();
        pushRow();
        i += 1;
        line += 1;
        col = 1;
        continue;
      }
      if (ch === '\n' || ch === '\r') {
        pushCell();
        pushRow();
        line += 1;
        col = 1;
        continue;
      }
      if (ch === ' ' || ch === '\t') {
        col += 1;
        continue;
      }
      syntaxError(
        `Unexpected character "${ch}" after closing quote at line ${line}, column ${col}.`,
        line,
        col,
      );
      cell += ch;
      col += 1;
      continue;
    }

    if (ch === '"') {
      if (cell.trim().length === 0) {
        inQuotes = true;
        cellWasQuoted = true;
        cell = '';
        quoteStartLine = line;
        quoteStartCol = col;
      } else {
        syntaxError(
          `Unexpected quote inside unquoted field at line ${line}, column ${col}.`,
          line,
          col,
        );
        cell += ch;
      }
      col += 1;
    } else if (ch === ',') {
      pushCell();
      col += 1;
    } else if (ch === '\r' && next === '\n') {
      pushCell();
      pushRow();
      i += 1;
      line += 1;
      col = 1;
    } else if (ch === '\n' || ch === '\r') {
      pushCell();
      pushRow();
      line += 1;
      col = 1;
    } else {
      cell += ch;
      col += 1;
    }
  }

  if (inQuotes) {
    syntaxError(
      `Unterminated quoted CSV field starting at line ${quoteStartLine}, column ${quoteStartCol}.`,
      quoteStartLine,
      quoteStartCol,
    );
  }

  if (cell.length > 0 || cellWasQuoted || row.length > 0) {
    pushCell();
    pushRow();
  }

  return { rows, rowSyntaxErrors, diagnostics, recovered };
}

/**
 * Convenience wrapper returning rows directly in strict RFC-4180 mode.
 */
export function parseCsvRows(text: string): string[][] {
  return parseCsvRowsStrict(text, { mode: 'strict' }).rows;
}

function normalizeHeader(h: string): string {
  return h
    .toLowerCase()
    .replace(/ω/g, 'ohm')
    .replace(/[^a-z0-9]+/g, '');
}

type CsvColumnRole =
  | 'assetCode'
  | 'client'
  | 'site'
  | 'location'
  | 'description'
  | 'make'
  | 'model'
  | 'serial'
  | 'eqClass'
  | 'fuse'
  | 'date'
  | 'tester'
  | 'visual'
  | 'earth'
  | 'insulation'
  | 'protectiveLeakage'
  | 'touchCurrent'
  | 'substituteLeakage'
  | 'genericLeakage'
  | 'polarity'
  | 'outcome'
  | 'retest'
  | 'visualRetest'
  | 'comments';

const MULTI_VALUE_ROLES = new Set<CsvColumnRole>([
  'visual',
  'earth',
  'insulation',
  'protectiveLeakage',
  'touchCurrent',
  'substituteLeakage',
  'genericLeakage',
  'polarity',
  'outcome',
]);

const PAT_SCHEMA_ANCHOR_ROLES = new Set<CsvColumnRole>([
  'assetCode',
  'eqClass',
  'fuse',
  'visual',
  'earth',
  'insulation',
  'protectiveLeakage',
  'touchCurrent',
  'substituteLeakage',
  'genericLeakage',
  'polarity',
  'retest',
  'visualRetest',
]);

const EXACT_HEADER_ALIASES: Record<CsvColumnRole, readonly string[]> = {
  assetCode: ['assetid', 'assetno', 'assetcode', 'appno', 'applianceid', 'equipmentid', 'id', 'barcode'],
  client: ['client', 'clientname', 'customer', 'company', 'organisation', 'organization'],
  site: ['site', 'sitename', 'venue', 'building', 'premises'],
  location: ['location', 'locationname', 'locn', 'room', 'area', 'department'],
  description: ['description', 'appliance', 'assetdescription', 'equipment', 'item'],
  make: ['make', 'manufacturer', 'brand'],
  model: ['model'],
  serial: ['serial', 'serialno', 'serialnumber', 'sn'],
  eqClass: ['class', 'equipmentclass', 'applianceclass', 'testcode', 'testtype', 'type'],
  fuse: ['fuse', 'fuserating', 'fuseamps', 'fuseratinga', 'fuseratingamps'],
  date: ['date', 'testdate', 'inspectiondate', 'datetime', 'testeddate'],
  tester: ['tester', 'testername', 'inspector', 'engineer', 'user'],
  visual: ['visual', 'visualcheck', 'visualinspection', 'visualresult', 'visualoutcome'],
  earth: [
    'earth',
    'earthcontinuity',
    'earthcontinuityohm',
    'earthcontinuityohms',
    'earthbond',
    'earthbondohm',
    'earthbondohms',
    'earthohm',
    'earthohms',
    'bond',
    'bondohm',
    'bondohms',
    'rpe',
    'rpeohm',
    'rpeohms',
  ],
  insulation: [
    'insulation',
    'insulationresistance',
    'insulationresistancemohm',
    'insulationresistancemohms',
    'insulationmohm',
    'insulationmohms',
    'insulationmeg',
    'insmohm',
    'insmohms',
    'insm',
    'ins',
    'ir',
    'irmohm',
    'irmohms',
  ],
  protectiveLeakage: [
    'protectiveconductorcurrent',
    'protectiveconductorcurrentma',
    'peleakage',
    'peleakagema',
    'earthleakage',
    'earthleakagema',
  ],
  touchCurrent: ['touchcurrent', 'touchcurrentma', 'touch', 'touchma'],
  substituteLeakage: ['substituteleakage', 'substituteleakagema', 'subleakage', 'subleakagema'],
  genericLeakage: ['leakage', 'leakagema', 'leakagecurrent', 'leakagecurrentma', 'leak', 'leakma'],
  polarity: ['polarity', 'leadpolarity', 'pol'],
  outcome: ['result', 'overallresult', 'status', 'outcome', 'overalloutcome', 'passfail', 'overall', 'suitable'],
  retest: ['retest', 'retestmonths', 'retestinterval', 'frequency', 'interval'],
  visualRetest: ['visualretest', 'visualretestmonths', 'visualinterval'],
  comments: ['comments', 'notes', 'remarks', 'failurereason'],
};

/**
 * Extracts a case-sensitive unit suffix from a CSV header like `Insulation (mOhm)`,
 * `Earth (MOhm)`, `Leakage (V)`, `Earth [Ω]`, etc., returning both the stripped base
 * header and the exact case-preserved unit token.
 */
function splitHeaderUnit(rawHeader: string): { base: string; headerUnit?: string } {
  const trimmed = rawHeader.trim();
  const paren = trimmed.match(/^(.+?)\s*[\(\[]([^\)\]]+)[\)\]]\s*$/);
  if (paren) {
    const base = paren[1].trim();
    const unitCandidate = paren[2].trim();
    if (base && unitCandidate && unitCandidate.length <= 16) {
      return { base, headerUnit: unitCandidate };
    }
  }
  return { base: trimmed };
}

function mapCsvHeaders(
  headers: string[],
  diagnostics: Diagnostic[],
): {
  single: Record<CsvColumnRole, number>;
  multi: Record<CsvColumnRole, number[]>;
  headerUnits: Map<number, string>;
  hasPatAnchor: boolean;
} {
  const aliasToRole = new Map<string, CsvColumnRole>();
  for (const [role, aliases] of Object.entries(EXACT_HEADER_ALIASES) as Array<
    [CsvColumnRole, readonly string[]]
  >) {
    for (const a of aliases) aliasToRole.set(a, role);
  }

  const single = {} as Record<CsvColumnRole, number>;
  const multi = {} as Record<CsvColumnRole, number[]>;
  const headerUnits = new Map<number, string>();
  for (const role of Object.keys(EXACT_HEADER_ALIASES) as CsvColumnRole[]) {
    single[role] = -1;
    multi[role] = [];
  }

  let hasPatAnchor = false;

  for (let idx = 0; idx < headers.length; idx++) {
    const rawHeader = headers[idx];
    const { base, headerUnit } = splitHeaderUnit(rawHeader);
    const normFull = normalizeHeader(rawHeader);
    const normBase = normalizeHeader(base);
    if (!normFull && !normBase) continue;

    // Match base name first when a parenthesized unit is present so case-sensitive units
    // like "(mOhm)", "(MOhm)", "(V)" are preserved and validated rather than lowercased or dropped!
    let role: CsvColumnRole | undefined;
    if (headerUnit) {
      role = aliasToRole.get(normBase) ?? aliasToRole.get(normFull);
      if (role) {
        headerUnits.set(idx, headerUnit);
      }
    } else {
      role = aliasToRole.get(normFull);
    }
    if (!role) continue;

    if (PAT_SCHEMA_ANCHOR_ROLES.has(role)) hasPatAnchor = true;

    if (MULTI_VALUE_ROLES.has(role)) {
      if (multi[role].length > 0) {
        diagnostics.push({
          severity: 'warning',
          code: 'CSV_DUPLICATE_COLUMN',
          message: `Repeated CSV column "${rawHeader}" for role "${role}"; aggregating all occurrences.`,
          line: 1,
          column: idx + 1,
        });
      }
      multi[role].push(idx);
      if (single[role] === -1) single[role] = idx;
    } else if (single[role] !== -1) {
      diagnostics.push({
        severity: 'warning',
        code: 'CSV_DUPLICATE_COLUMN',
        message: `Duplicate CSV column "${rawHeader}" for role "${role}"; keeping first occurrence "${headers[single[role]]}".`,
        line: 1,
        column: idx + 1,
      });
    } else {
      single[role] = idx;
      multi[role].push(idx);
    }
  }

  return { single, multi, headerUnits, hasPatAnchor };
}

function parseCsvOutcomeCell(raw: string): TestOutcome | undefined {
  const u = raw.trim().toUpperCase();
  if (!u) return undefined;
  if (u === 'PASS' || u === 'P' || u === 'PASSED' || u === 'OK' || u === 'YES' || u === 'SUITABLE') {
    return 'PASS';
  }
  if (u === 'FAIL' || u === 'F' || u === 'FAILED' || u === 'NO' || u === 'UNSUITABLE') {
    return 'FAIL';
  }
  return undefined;
}

export function isLikelyCsv(bytes: Uint8Array, filename: string): boolean {
  if (!isPrintableTextBytes(bytes, 5)) return false;
  if (filename.toLowerCase().endsWith('.csv')) return true;
  const sampleLen = Math.min(bytes.byteLength, 256);
  let commas = 0;
  let newlines = 0;
  for (let i = 0; i < sampleLen; i++) {
    if (bytes[i] === 0x2c) commas += 1;
    if (bytes[i] === 0x0a) newlines += 1;
  }
  return commas >= 2 && newlines >= 1;
}

export function parsePatCsv(
  bytes: Uint8Array,
  filename = 'import.csv',
  options?: ParseOptions,
): ParsedBatch {
  const opts = resolveParseOptions(options, filename);
  enforceInputLimit(bytes, opts, filename);

  const text = new TextDecoder('utf-8').decode(bytes);
  const parsed = parseCsvRowsStrict(text, {
    mode: opts.mode,
    filename,
    maxLineLength: INTERNAL_LIMITS.maxLineLength,
    maxRecords: opts.maxRecords,
  });

  const diagnostics: Diagnostic[] = [...parsed.diagnostics];
  const recovered = parsed.recovered;

  if (parsed.rows.length < 2) {
    diagnostics.push({
      severity: 'warning',
      code: 'CSV_EMPTY',
      message: 'CSV file contains no data rows.',
    });
    return {
      filename,
      sourceFormat: 'CSV',
      records: [],
      photos: [],
      integrity: { status: recovered ? 'RECOVERED' : 'OK', mode: opts.mode },
      diagnostics,
      warnings: collectWarnings(diagnostics),
    };
  }

  const headers = parsed.rows[0];
  const headerSyntaxErrors = parsed.rowSyntaxErrors.get(0) ?? [];
  const headerCorrupt = headerSyntaxErrors.length > 0;
  const { single: col, multi, headerUnits, hasPatAnchor } = mapCsvHeaders(headers, diagnostics);

  if (!hasPatAnchor) {
    const msg = `CSV header row "${headers.join(', ')}" does not contain recognized PAT asset or test columns.`;
    if (opts.mode === 'strict') {
      throw new PatParseError('CORRUPT_HEADER', msg, { filename, line: 1 });
    }
    diagnostics.push({
      severity: 'error',
      code: 'CSV_UNRECOGNIZED_SCHEMA',
      message: msg,
      line: 1,
    });
    return {
      filename,
      sourceFormat: 'CSV',
      records: [],
      photos: [],
      integrity: { status: 'CORRUPT', mode: opts.mode },
      diagnostics,
      warnings: collectWarnings(diagnostics),
    };
  }

  const records: ParsedRecord[] = [];
  for (let r = 1; r < parsed.rows.length; r++) {
    const line = parsed.rows[r];
    const rowLineNo = r + 1;
    const syntaxErrs = parsed.rowSyntaxErrors.get(r) ?? [];
    const rowDiagnostics: Diagnostic[] = [...syntaxErrs];
    if (headerCorrupt) {
      rowDiagnostics.push({
        severity: 'error',
        code: 'CSV_CORRUPT_HEADER',
        message: `CSV header row contains syntax error(s); schema for row ${rowLineNo} cannot be trusted.`,
        line: rowLineNo,
      });
    }
    const rowCorrupt = syntaxErrs.length > 0 || headerCorrupt;

    if (line.length !== headers.length) {
      rowDiagnostics.push({
        severity: 'warning',
        code: 'CSV_RAGGED_ROW',
        message: `CSV row ${rowLineNo} has ${line.length} column(s), expected ${headers.length}.`,
        line: rowLineNo,
      });
    }

    const get = (idx: number) => (idx >= 0 && idx < line.length ? line[idx] : '');

    const assetCode = get(col.assetCode) || `CSV-${String(r).padStart(4, '0')}`;
    const clientHint = get(col.client) || undefined;
    // Keep siteName strictly separate from clientHint (never fabricate siteName from Client!)
    const siteName = get(col.site) || undefined;
    const locationName = get(col.location) || undefined;
    const description = get(col.description) || undefined;
    const rawClassText = get(col.eqClass) || undefined;

    // Individual visual checks remain UNKNOWN unless individually provided in the source
    const visualChecks: VisualChecks = createEmptyVisualChecks();
    const subTests: SubTestResult[] = [];

    const pushSubTest = (st: SubTestResult) => {
      if (subTests.length >= INTERNAL_LIMITS.maxSubTestsPerRecord) {
        throw new PatParseError(
          'LIMIT_EXCEEDED',
          `CSV row ${rowLineNo} ("${assetCode}") exceeds maximum sub-tests per record (${INTERNAL_LIMITS.maxSubTestsPerRecord}).`,
          { filename, line: rowLineNo },
        );
      }
      subTests.push(st);
    };

    const addMeasurementCell = (
      raw: string,
      kind:
        | 'earth_continuity'
        | 'insulation'
        | 'protective_conductor_current'
        | 'touch_current'
        | 'substitute_leakage',
      label: string,
      normalizer: UnitNormalizer,
      headerUnit?: string,
    ) => {
      const trimmed = raw.trim();
      if (!trimmed || /^(n\/a|-|none)$/i.test(trimmed)) return;

      const m = parseAsciiMeasurementPayload(trimmed);
      if (m.unparsed) {
        const status: SubTestStatus = m.status === 'FAIL' ? 'FAIL' : 'UNKNOWN';
        rowDiagnostics.push({
          severity: 'warning',
          code: 'CSV_UNPARSEABLE_MEASUREMENT',
          message: `Unparseable ${label} value "${trimmed}" on row ${rowLineNo} (${assetCode}); preserved as ${status}.`,
          line: rowLineNo,
          assetCode,
        });
        pushSubTest({ kind, label, status, rawValue: trimmed });
        return;
      }

      if (m.value !== undefined) {
        const effectiveUnit = m.units ?? headerUnit;
        const converted = convertMeasurementUnit(
          m.value,
          effectiveUnit,
          m.status ?? 'INFO',
          normalizer,
          () => {
            rowDiagnostics.push({
              severity: 'warning',
              code: 'INCOMPATIBLE_UNIT',
              message: `Incompatible unit "${effectiveUnit ?? ''}" for ${label} ("${trimmed}") on row ${rowLineNo} (${assetCode}); raw value preserved without canonical conversion.`,
              line: rowLineNo,
              assetCode,
            });
          },
        );
        pushSubTest({
          kind,
          label,
          status: converted.status,
          value: converted.value,
          rawValue: m.rawValue ?? trimmed,
          units: converted.units,
          rawUnits: converted.rawUnits,
          comparator: m.comparator,
        });
        return;
      }

      if (m.status !== undefined) {
        pushSubTest({ kind, label, status: m.status, rawValue: trimmed });
      }
    };

    // 1. Visual columns (aggregate visual result only — never fabricates 5 individual visualChecks!)
    for (const idx of multi.visual) {
      const visualRaw = get(idx);
      if (!visualRaw) continue;
      const vStatus = parseExplicitStatusToken(visualRaw);
      if (vStatus) {
        pushSubTest({
          kind: 'visual',
          label: 'Visual Inspection',
          status: vStatus,
          rawValue: visualRaw,
        });
      } else {
        const isExplicitFail = /\b(?:FAIL|FAILED)\b/i.test(visualRaw);
        pushSubTest({
          kind: 'visual',
          label: 'Visual Inspection',
          status: isExplicitFail ? 'FAIL' : 'UNKNOWN',
          rawValue: visualRaw,
        });
        rowDiagnostics.push({
          severity: 'warning',
          code: 'CSV_UNRECOGNIZED_VISUAL',
          message: `Unrecognized visual result "${visualRaw}" on row ${rowLineNo} (${assetCode}).`,
          line: rowLineNo,
          assetCode,
        });
      }
    }

    // 2. Earth continuity columns (aggregates all repeated columns)
    for (const idx of multi.earth) {
      addMeasurementCell(get(idx), 'earth_continuity', 'Earth Continuity', normalizeOhms, headerUnits.get(idx));
    }

    // 3. Insulation resistance columns
    for (const idx of multi.insulation) {
      addMeasurementCell(get(idx), 'insulation', 'Insulation Resistance', normalizeMegaOhms, headerUnits.get(idx));
    }

    // 4. Distinct leakage columns
    for (const idx of multi.protectiveLeakage) {
      addMeasurementCell(
        get(idx),
        'protective_conductor_current',
        'Protective Conductor Current',
        normalizeMilliamps,
        headerUnits.get(idx),
      );
    }
    for (const idx of multi.touchCurrent) {
      addMeasurementCell(get(idx), 'touch_current', 'Touch Current', normalizeMilliamps, headerUnits.get(idx));
    }
    for (const idx of multi.substituteLeakage) {
      addMeasurementCell(
        get(idx),
        'substitute_leakage',
        'Substitute Leakage',
        normalizeMilliamps,
        headerUnits.get(idx),
      );
    }

    // 5. Polarity columns
    for (const idx of multi.polarity) {
      const polRaw = get(idx);
      if (!polRaw || /^(n\/a|-|none)$/i.test(polRaw.trim())) continue;
      const parsedPol = parseExplicitStatusToken(polRaw);
      const pStatus: SubTestStatus =
        parsedPol ?? (/\b(?:FAIL|FAILED)\b/i.test(polRaw) ? 'FAIL' : 'UNKNOWN');
      pushSubTest({
        kind: 'polarity',
        label: 'Polarity',
        status: pStatus,
        rawValue: polRaw,
      });
    }

    // 6. Generic leakage columns — use shared equipment classifier (NEVER a private regex!)
    if (multi.genericLeakage.length > 0) {
      const resolvedClass = classifyEquipment(rawClassText, subTests, { allowBareRoman: true });
      for (const idx of multi.genericLeakage) {
        const genericLeakRaw = get(idx);
        const trimmed = genericLeakRaw.trim();
        if (!trimmed || /^(n\/a|-|none)$/i.test(trimmed)) continue;

        if (resolvedClass === 'CLASS_II' || resolvedClass === 'CLASS_II_FE') {
          addMeasurementCell(trimmed, 'touch_current', 'Touch Current', normalizeMilliamps, headerUnits.get(idx));
        } else if (resolvedClass === 'CLASS_I' || resolvedClass === 'LEAD') {
          addMeasurementCell(
            trimmed,
            'protective_conductor_current',
            'Protective Conductor Current',
            normalizeMilliamps,
            headerUnits.get(idx),
          );
        } else {
          // Class unknown: preserve as custom leakage sub-test with diagnostic instead of guessing PE vs Touch!
          const m = parseAsciiMeasurementPayload(trimmed);
          const effectiveUnit = m.units ?? headerUnits.get(idx);
          const norm = m.value !== undefined && !m.unparsed ? normalizeMilliamps(m.value, effectiveUnit) : null;
          if (m.value !== undefined && !m.unparsed && !norm) {
            rowDiagnostics.push({
              severity: 'warning',
              code: 'INCOMPATIBLE_UNIT',
              message: `Incompatible unit "${effectiveUnit ?? ''}" for Leakage ("${trimmed}") on row ${rowLineNo} (${assetCode}).`,
              line: rowLineNo,
              assetCode,
            });
          }
          rowDiagnostics.push({
            severity: 'warning',
            code: 'CSV_AMBIGUOUS_LEAKAGE',
            message: `Generic leakage reading "${trimmed}" on row ${rowLineNo} (${assetCode}) could not be attributed to PE or Touch current because equipment class is UNKNOWN.`,
            line: rowLineNo,
            assetCode,
          });
          pushSubTest({
            kind: 'custom',
            label: 'Leakage Current (unspecified type)',
            status:
              m.status === 'FAIL'
                ? 'FAIL'
                : m.unparsed || (m.value !== undefined && !norm)
                  ? 'UNKNOWN'
                  : m.status ?? 'INFO',
            value: norm?.value,
            rawValue: m.rawValue ?? trimmed,
            units: norm?.units,
            rawUnits: effectiveUnit && norm && effectiveUnit !== norm.units ? effectiveUnit : norm ? undefined : effectiveUnit,
            comparator: m.comparator,
          });
        }
      }
    }

    // 7. Overall outcome column(s) — unrecognized non-empty value sets meterReportedOutcome = 'UNKNOWN'
    let meterReportedOutcome: TestOutcome | undefined;
    let hasExplicitOutcome = false;
    for (const idx of multi.outcome) {
      const outcomeRaw = get(idx);
      if (!outcomeRaw) continue;
      const parsedOutcome = parseCsvOutcomeCell(outcomeRaw);
      if (parsedOutcome === 'FAIL') {
        meterReportedOutcome = 'FAIL';
        hasExplicitOutcome = true;
      } else if (parsedOutcome === 'PASS') {
        if (meterReportedOutcome === undefined) {
          meterReportedOutcome = 'PASS';
          hasExplicitOutcome = true;
        }
      } else {
        if (meterReportedOutcome !== 'FAIL') {
          meterReportedOutcome = 'UNKNOWN';
        }
        rowDiagnostics.push({
          severity: 'warning',
          code: 'CSV_UNRECOGNIZED_OUTCOME',
          message: `Unrecognized CSV result value "${outcomeRaw}" on row ${rowLineNo} (${assetCode}).`,
          line: rowLineNo,
          assetCode,
        });
      }
    }

    // 8. Date, fuse, retest (visualRetestMonths populated ONLY from dedicated column!)
    const dateRaw = get(col.date);
    let testDate: string | undefined;
    let rawTestDate: string | undefined;
    if (dateRaw) {
      const pd = parseUkOrIsoDate(dateRaw);
      testDate = pd.iso;
      rawTestDate = pd.raw;
      if (!pd.valid) {
        rowDiagnostics.push({
          severity: 'warning',
          code: 'INVALID_DATE',
          message: `Invalid CSV date "${dateRaw}" on row ${rowLineNo} (${assetCode}).`,
          line: rowLineNo,
          assetCode,
        });
      }
    }

    const fuseRaw = get(col.fuse);
    const fuseToken = fuseRaw ? parseAsciiMeasurementPayload(fuseRaw) : {};
    const retestRaw = get(col.retest);
    const retestToken = retestRaw
      ? parseStrictNumericToken(retestRaw.replace(/\s*months?$/i, ''))
      : null;
    const visualRetestRaw = get(col.visualRetest);
    const visualRetestToken = visualRetestRaw
      ? parseStrictNumericToken(visualRetestRaw.replace(/\s*months?$/i, ''))
      : null;

    const rec = finalizeRecord(
      {
        assetCode,
        clientHint,
        siteName,
        locationName,
        description,
        make: get(col.make) || undefined,
        model: get(col.model) || undefined,
        serialNumber: get(col.serial) || undefined,
        rawClassText,
        allowBareRomanClass: true,
        allowOutcomeWithoutSubTests: hasExplicitOutcome,
        fuseRatingAmps: fuseToken.value,
        testDate,
        rawTestDate,
        testerName: get(col.tester) || undefined,
        visualChecks,
        meterReportedOutcome,
        subTests,
        comments: get(col.comments),
        retestMonths: retestToken?.value,
        visualRetestMonths: visualRetestToken?.value,
        rawTestType: rawClassText,
        diagnostics: rowDiagnostics,
        corrupt: rowCorrupt,
      },
      records.length,
    );

    for (const d of rec.integrity.diagnostics) diagnostics.push(d);
    records.push(rec);
  }

  return {
    filename,
    sourceFormat: 'CSV',
    records,
    photos: [],
    integrity: { status: recovered ? 'RECOVERED' : 'OK', mode: opts.mode },
    diagnostics,
    warnings: collectWarnings(diagnostics),
  };
}
