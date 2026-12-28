import { parseDmyDateTime } from './date.js';
import { PatParseError } from './errors.js';
import { enforceInputLimit, INTERNAL_LIMITS, resolveParseOptions } from './limits.js';
import {
  collectWarnings,
  convertMeasurementUnit,
  createEmptyVisualChecks,
  finalizeRecord,
  mergeMeterOutcome,
} from './normalize.js';
import {
  normalizeKva,
  normalizeMegaOhms,
  normalizeMilliamps,
  normalizeOhms,
  parseAsciiMeasurementPayload,
  type UnitNormalizer,
} from './text.js';
import type {
  BuiltInSourceFormat,
  Diagnostic,
  ParsedBatch,
  ParsedRecord,
  ParseOptions,
  SubTestResult,
  SubTestStatus,
  TestOutcome,
  VisualChecks,
} from './types.js';

export interface AsciiLineDraft {
  testNumber?: string;
  appNo?: string;
  dateRaw?: string;
  timeRaw?: string;
  site?: string;
  location?: string;
  description?: string;
  user?: string;
  testMode?: string;
  earthCurrent?: string;
  meterReportedOutcome?: TestOutcome;
  visualChecks: VisualChecks;
  subTests: SubTestResult[];
  textLines: string[];
  rawFields: Record<string, string>;
  unknownFieldCount: number;
  unknownFieldsTruncated: boolean;
  diagnostics: Diagnostic[];
}

export interface AsciiAdapterConfig {
  sourceFormat: BuiltInSourceFormat;
  assetPrefix: string;
  onGlobalLine?: (line: string, setInstrumentModel: (m: string) => void) => boolean;
  onVendorField?: (line: string, draft: AsciiLineDraft, lineNo: number) => boolean;
  buildDescriptionAndComments: (draft: AsciiLineDraft) => {
    description?: string;
    comments: string;
  };
}

function resolveConvertedMeasurement(
  value: number | undefined,
  rawUnits: string | undefined,
  status: SubTestStatus,
  normalizer: UnitNormalizer,
  kind: string,
  lineNo: number,
  draft: AsciiLineDraft,
) {
  return convertMeasurementUnit(value, rawUnits, status, normalizer, () => {
    draft.diagnostics.push({
      severity: 'warning',
      code: 'INCOMPATIBLE_UNIT',
      message: `Incompatible unit "${rawUnits ?? ''}" for ${kind} on line ${lineNo}; raw value preserved without canonical conversion.`,
      line: lineNo,
      assetCode: draft.appNo,
    });
  });
}

/**
 * Shared clean-room engine for line-oriented PAT ASCII exports
 * (Kewtech KT74/KT77 and Seaward PrimeTest 300/350 ASCII).
 */
export function parseLineOrientedPatAscii(
  bytes: Uint8Array,
  filename: string,
  config: AsciiAdapterConfig,
  options?: ParseOptions,
): ParsedBatch {
  const opts = resolveParseOptions(options, filename);
  enforceInputLimit(bytes, opts, filename);

  const text = new TextDecoder('utf-8').decode(bytes);
  const lines = text.split(/\r?\n/);
  const records: ParsedRecord[] = [];
  const diagnostics: Diagnostic[] = [];
  let instrumentModel: string | undefined;
  let seenRecords = 0;

  let current: AsciiLineDraft | null = null;

  const flush = () => {
    if (!current) return;

    let testDate: string | undefined;
    let rawTestDate: string | undefined;
    if (current.dateRaw) {
      const parsedDate = parseDmyDateTime(current.dateRaw, current.timeRaw);
      testDate = parsedDate.iso;
      rawTestDate = parsedDate.raw;
      if (!parsedDate.valid) {
        current.diagnostics.push({
          severity: 'warning',
          code: 'INVALID_DATE',
          message: `Invalid date "${parsedDate.raw}" on record #${current.testNumber ?? '?'}.`,
          assetCode: current.appNo,
        });
      }
    }

    const activeSubs = current.subTests.filter(
      (st) => st.status !== 'SKIPPED' && st.status !== 'INFO',
    );
    if (activeSubs.length === 0 && current.meterReportedOutcome === undefined) {
      current.diagnostics.push({
        severity: 'warning',
        code: 'NO_TEST_EVIDENCE',
        message: `Record "${current.appNo || current.testNumber || '?'}" contains no non-skipped pass/fail test evidence; outcome marked UNKNOWN.`,
        assetCode: current.appNo,
      });
    }

    const { description, comments } = config.buildDescriptionAndComments(current);
    const rawFields: Record<string, string> = { ...current.rawFields };
    if (current.earthCurrent) rawFields.earthCurrent = current.earthCurrent;

    const rec = finalizeRecord(
      {
        assetCode:
          current.appNo || `${config.assetPrefix}-${current.testNumber ?? records.length + 1}`,
        recordNumber: current.testNumber,
        siteName: current.site,
        locationName: current.location,
        description,
        rawClassText: current.testMode,
        testDate,
        rawTestDate,
        testerName: current.user,
        instrumentModel,
        visualChecks: current.visualChecks,
        meterReportedOutcome: current.meterReportedOutcome,
        subTests: current.subTests,
        rawFields: Object.keys(rawFields).length > 0 ? rawFields : undefined,
        comments,
        rawTestType: current.testMode,
        diagnostics: current.diagnostics,
      },
      records.length,
    );

    for (const d of rec.integrity.diagnostics) diagnostics.push(d);
    records.push(rec);
    current = null;
  };

  const pushSubTest = (draft: AsciiLineDraft, st: SubTestResult, lineNo: number) => {
    if (draft.subTests.length >= INTERNAL_LIMITS.maxSubTestsPerRecord) {
      throw new PatParseError(
        'LIMIT_EXCEEDED',
        `Record #${draft.testNumber ?? '?'} exceeds maximum sub-tests per record (${INTERNAL_LIMITS.maxSubTestsPerRecord}).`,
        { filename, line: lineNo },
      );
    }
    draft.subTests.push(st);
  };

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    const lineNo = i + 1;
    if (rawLine.length > INTERNAL_LIMITS.maxLineLength) {
      throw new PatParseError(
        'LIMIT_EXCEEDED',
        `Line ${lineNo} exceeds maximum line length (${INTERNAL_LIMITS.maxLineLength}).`,
        { filename, line: lineNo },
      );
    }

    const line = rawLine.trim();
    if (!line) continue;

    if (config.onGlobalLine?.(line, (m) => { instrumentModel = m; })) {
      continue;
    }

    if (/^TEST NUMBER\b/i.test(line)) {
      flush();
      seenRecords += 1;
      if (seenRecords > opts.maxRecords) {
        throw new PatParseError(
          'LIMIT_EXCEEDED',
          `${config.sourceFormat} exceeds maximum record count (${opts.maxRecords}).`,
          { filename, line: lineNo },
        );
      }
      current = {
        testNumber: line.replace(/^TEST NUMBER[:\s]*/i, '').trim() || undefined,
        visualChecks: createEmptyVisualChecks(),
        subTests: [],
        textLines: [],
        rawFields: {},
        unknownFieldCount: 0,
        unknownFieldsTruncated: false,
        diagnostics: [],
      };
      continue;
    }

    if (!current) continue;

    if (config.onVendorField?.(line, current, lineNo)) {
      continue;
    }

    if (/^DATE\b/i.test(line)) {
      current.dateRaw = line.replace(/^DATE[:\s]*/i, '').trim();
    } else if (/^TIME\b/i.test(line)) {
      current.timeRaw = line.replace(/^TIME[:\s]*/i, '').trim();
    } else if (/^APP NO\b/i.test(line)) {
      current.appNo = line.replace(/^APP NO[:\s]*/i, '').trim() || undefined;
    } else if (/^TEST MODE\b/i.test(line)) {
      current.testMode = line.replace(/^TEST MODE[:\s]*/i, '').trim() || undefined;
    } else if (/^EARTH CURRENT\b/i.test(line)) {
      current.earthCurrent = line.replace(/^EARTH CURRENT[:\s]*/i, '').trim() || undefined;
    } else if (/^USER\b/i.test(line)) {
      current.user = line.replace(/^USER[:\s]*/i, '').trim() || undefined;
    } else if (/^SITE\b/i.test(line)) {
      current.site = line.replace(/^SITE[:\s]*/i, '').trim() || undefined;
    } else if (/^LOCN\b/i.test(line)) {
      current.location = line.replace(/^LOCN[:\s]*/i, '').trim() || undefined;
    } else if (/^DESCRIPTION\b/i.test(line)) {
      current.description = line.replace(/^DESCRIPTION[:\s]*/i, '').trim() || undefined;
    } else if (/^TEXT\b/i.test(line)) {
      const t = line.replace(/^TEXT[:\s]*/i, '').trim();
      if (t) current.textLines.push(t);
    } else if (/^(?:RESULT|OVERALL)\b/i.test(line)) {
      const rest = line.replace(/^(?:RESULT|OVERALL)[:\s]*/i, '').trim();
      current.meterReportedOutcome = mergeMeterOutcome(
        current.meterReportedOutcome,
        rest,
        (code, message) => {
          current!.diagnostics.push({
            severity: 'warning',
            code,
            message: `${message} (line ${lineNo})`,
            line: lineNo,
            assetCode: current!.appNo,
          });
        },
      );
    } else if (/^VISUAL CHECK\b/i.test(line)) {
      const payload = parseAsciiMeasurementPayload(line.replace(/^VISUAL CHECK[:\s]*/i, ''));
      const status: SubTestStatus = payload.status ?? 'UNKNOWN';
      pushSubTest(
        current,
        {
          kind: 'visual',
          label: 'Visual Check',
          status,
          rawLine: line,
        },
        lineNo,
      );
      if (status === 'PASS' || status === 'FAIL') {
        current.visualChecks.bodyEnclosure = status;
      }
    } else if (/^(EARTH|IEC)\b/i.test(line)) {
      const isIec = /^IEC\b/i.test(line);
      const payload = parseAsciiMeasurementPayload(line.replace(/^(EARTH|IEC)[:\s]*/i, ''));
      const resolved = resolveConvertedMeasurement(
        payload.value,
        payload.units,
        payload.status ?? 'UNKNOWN',
        normalizeOhms,
        isIec ? 'iec_lead' : 'earth_continuity',
        lineNo,
        current,
      );
      pushSubTest(
        current,
        {
          kind: isIec ? 'iec_lead' : 'earth_continuity',
          label: isIec ? 'IEC Earth Continuity' : 'Earth Continuity',
          status: resolved.status,
          value: resolved.value,
          rawValue: payload.rawValue,
          units: resolved.units,
          rawUnits: resolved.rawUnits,
          comparator: payload.comparator,
          rawLine: line,
        },
        lineNo,
      );
    } else if (/^INS\b/i.test(line)) {
      const rest = line.replace(/^INS[:\s]*/i, '');
      const voltPrefix = rest.match(/^(250|500|1000)V?\s+(.+)$/i);
      const testVoltageV = voltPrefix ? Number(voltPrefix[1]) : undefined;
      const payload = parseAsciiMeasurementPayload(voltPrefix ? voltPrefix[2] : rest);
      const resolved = resolveConvertedMeasurement(
        payload.value,
        payload.units,
        payload.status ?? 'UNKNOWN',
        normalizeMegaOhms,
        'insulation',
        lineNo,
        current,
      );
      pushSubTest(
        current,
        {
          kind: 'insulation',
          label: 'Insulation Resistance',
          status: resolved.status,
          value: resolved.value,
          rawValue: payload.rawValue,
          units: resolved.units,
          rawUnits: resolved.rawUnits,
          comparator: payload.comparator,
          testVoltageV,
          rawLine: line,
        },
        lineNo,
      );
    } else if (/^(?:LKGE|TOUCH|SUBST)\b/i.test(line)) {
      const upperLine = line.toUpperCase();
      const kind = upperLine.startsWith('TOUCH')
        ? 'touch_current'
        : upperLine.startsWith('SUBST')
          ? 'substitute_leakage'
          : 'protective_conductor_current';
      const label =
        kind === 'touch_current'
          ? 'Touch Current'
          : kind === 'substitute_leakage'
            ? 'Substitute Leakage'
            : 'Leakage Current';
      const payload = parseAsciiMeasurementPayload(line.replace(/^(?:LKGE|TOUCH|SUBST)[:\s]*/i, ''));
      const resolved = resolveConvertedMeasurement(
        payload.value,
        payload.units,
        payload.status ?? 'UNKNOWN',
        normalizeMilliamps,
        kind,
        lineNo,
        current,
      );
      pushSubTest(
        current,
        {
          kind,
          label,
          status: resolved.status,
          value: resolved.value,
          rawValue: payload.rawValue,
          units: resolved.units,
          rawUnits: resolved.rawUnits,
          comparator: payload.comparator,
          rawLine: line,
        },
        lineNo,
      );
    } else if (/^LOAD\b/i.test(line)) {
      const payload = parseAsciiMeasurementPayload(line.replace(/^LOAD[:\s]*/i, ''));
      const resolved = resolveConvertedMeasurement(
        payload.value,
        payload.units,
        payload.status ?? 'UNKNOWN',
        normalizeKva,
        'load',
        lineNo,
        current,
      );
      pushSubTest(
        current,
        {
          kind: 'load',
          label: 'Load Power',
          status: resolved.status,
          value: resolved.value,
          rawValue: payload.rawValue,
          units: resolved.units,
          rawUnits: resolved.rawUnits,
          comparator: payload.comparator,
          rawLine: line,
        },
        lineNo,
      );
    } else if (/^(?:LEAD CONTINUITY|POLARITY)\b/i.test(line)) {
      const payload = parseAsciiMeasurementPayload(
        line.replace(/^(?:LEAD CONTINUITY|POLARITY)[:\s]*/i, ''),
      );
      const status: SubTestStatus = payload.status ?? 'UNKNOWN';
      pushSubTest(
        current,
        {
          kind: 'polarity',
          label: 'Lead Continuity / Polarity',
          status,
          rawLine: line,
        },
        lineNo,
      );
    } else {
      // Unrecognized line inside a record: retain in rawFields AND surface explicit FAIL evidence!
      if (current.unknownFieldCount < INTERNAL_LIMITS.maxUnknownFieldsPerRecord) {
        current.unknownFieldCount += 1;
        current.rawFields[`line_${current.unknownFieldCount}`] = line;
      } else if (!current.unknownFieldsTruncated) {
        current.unknownFieldsTruncated = true;
        current.diagnostics.push({
          severity: 'warning',
          code: 'UNKNOWN_FIELDS_TRUNCATED',
          message: `Exceeded maximum unknown fields per record (${INTERNAL_LIMITS.maxUnknownFieldsPerRecord}) on record #${current.testNumber ?? '?'}.`,
          line: lineNo,
          assetCode: current.appNo,
        });
      }

      const failTail = /(?:^|\s)(?:F|FAIL|FAILED)$/i.test(line);
      if (failTail) {
        pushSubTest(
          current,
          {
            kind: 'custom',
            label: line.replace(/\s+(?:F|FAIL|FAILED)$/i, '').trim() || 'Unrecognized Test',
            status: 'FAIL',
            rawLine: line,
          },
          lineNo,
        );
        current.diagnostics.push({
          severity: 'warning',
          code: 'UNRECOGNIZED_FAIL_LINE',
          message: `Unrecognized line "${line}" on line ${lineNo} contains an explicit failure and was preserved as FAIL.`,
          line: lineNo,
          assetCode: current.appNo,
        });
      } else {
        current.diagnostics.push({
          severity: 'warning',
          code: 'UNRECOGNIZED_LINE',
          message: `Unrecognized line "${line}" on line ${lineNo} was preserved in rawFields.`,
          line: lineNo,
          assetCode: current.appNo,
        });
      }
    }
  }

  flush();

  return {
    filename,
    sourceFormat: config.sourceFormat,
    instrumentModel,
    records,
    photos: [],
    integrity: { status: 'OK', mode: opts.mode },
    diagnostics,
    warnings: collectWarnings(diagnostics),
  };
}
