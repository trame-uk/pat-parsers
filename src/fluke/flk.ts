import { isPrintableTextBytes } from '../binary.js';
import { parseFlukeDate } from '../date.js';
import { PatParseError } from '../errors.js';
import { enforceInputLimit, INTERNAL_LIMITS, resolveParseOptions } from '../limits.js';
import {
  collectWarnings,
  convertMeasurementUnit,
  createEmptyVisualChecks,
  finalizeRecord,
  mergeMeterOutcome,
} from '../normalize.js';
import {
  normalizeAmps,
  normalizeKva,
  normalizeMegaOhms,
  normalizeMilliamps,
  normalizeOhms,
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

const FLUKE_UNIT_NORMALIZERS: Partial<Record<SubTestResult['kind'], UnitNormalizer>> = {
  earth_continuity: normalizeOhms,
  insulation: normalizeMegaOhms,
  touch_current: normalizeMilliamps,
  protective_conductor_current: normalizeMilliamps,
  substitute_leakage: normalizeMilliamps,
  load: normalizeKva,
  current: normalizeAmps,
};

export function isFlukeFlk(bytes: Uint8Array, filename: string): boolean {
  if (!isPrintableTextBytes(bytes)) return false;
  const sample = new TextDecoder('utf-8').decode(
    bytes.subarray(0, Math.min(bytes.byteLength, 2048)),
  );
  const hasTestNumber = /^TEST NUMBER\s+\S+/m.test(sample);
  if (!hasTestNumber) return false;
  if (/^MODEL\s+\S+/m.test(sample)) return true;
  return filename.toLowerCase().endsWith('.flk');
}

/**
 * Joins Fluke 12-character continued segments (SITE/SITE1/SITE2, DES1/2/3, LOC1/2).
 * Segments at full 12-char width join directly to repair words wrapped at the meter boundary.
 */
function joinContinuedSegments(segments: string[]): string {
  const nonEmpty = segments.filter((s) => s.trim().length > 0);
  if (nonEmpty.length === 0) return '';
  let out = nonEmpty[0].trimStart();
  for (let i = 1; i < nonEmpty.length; i++) {
    const prevRaw = nonEmpty[i - 1];
    const nextPart = nonEmpty[i].trim();
    if (prevRaw.trimEnd().length >= 12) {
      out = out.trimEnd() + nextPart;
    } else {
      out = `${out.trimEnd()} ${nextPart}`;
    }
  }
  return out.replace(/\s+/g, ' ').trim();
}

function extractInsulationVoltageFromLabel(label: string): number | undefined {
  const m = label.match(/\b(250|500|1000)\s*V?\b/i);
  if (m) return Number(m[1]);
  return undefined;
}

function classifyFlukeLabel(upper: string): SubTestResult['kind'] | null {
  if (/^VISUAL\s+CHECK(?:\s|$)/.test(upper)) return 'visual';
  if (/^EARTH(?:\s|$)/.test(upper)) return 'earth_continuity';
  if (/^INS(?:\s|$)/.test(upper)) return 'insulation';
  if (/^TOUCH(?:\s|$)/.test(upper)) return 'touch_current';
  if (/^LKGE(?:\s|$)/.test(upper)) return 'protective_conductor_current';
  if (/^SUBST(?:\s|$)/.test(upper)) return 'substitute_leakage';
  if (/^(?:LEAD|PN)\s+CONTINUITY(?:\s|$)/.test(upper)) return 'polarity';
  if (/^LOAD(?:\s|$)/.test(upper)) return 'load';
  if (/^CURRENT(?:\s|$)/.test(upper)) return 'current';
  if (/^PROBE\s+PELV(?:\s|$)/.test(upper)) return 'pelv';
  if (/^RCD(?:\s|$)/.test(upper)) return 'rcd';
  return null;
}

/**
 * Clean-room parser for Fluke 6500 / 6500-2 / Robin .FLK line-oriented exports.
 * Preserves lossless `subTests[]` with all attached `LIMIT` thresholds and `rawFields`.
 */
export function parseFlukeFlk(
  bytes: Uint8Array,
  filename = 'export.FLK',
  options?: ParseOptions,
): ParsedBatch {
  const opts = resolveParseOptions(options, filename);
  enforceInputLimit(bytes, opts, filename);

  const text = new TextDecoder('utf-8').decode(bytes);
  const lines = text.split(/\r?\n/);
  const diagnostics: Diagnostic[] = [];
  const records: ParsedRecord[] = [];
  let seenRecords = 0;

  let instrumentModel: string | undefined;
  let instrumentSerial: string | undefined;

  interface FlkDraft {
    testNumber?: string;
    dateIso?: string;
    rawDate?: string;
    appNo?: string;
    testMode?: string;
    siteParts: string[];
    locParts: string[];
    desParts: string[];
    user?: string;
    meterReportedOutcome?: TestOutcome;
    visualChecks: VisualChecks;
    subTests: SubTestResult[];
    limitsTruncated: Set<number>;
    rawFields: Record<string, string>;
    unknownFieldCount: number;
    unknownFieldsTruncated: boolean;
    notes: string[];
    diagnostics: Diagnostic[];
  }

  let current: FlkDraft | null = null;

  const flush = () => {
    if (!current) return;

    // Join accumulated LIMIT arrays once in O(N) during finalization
    for (const st of current.subTests) {
      if (st.limits && st.limits.length > 0) {
        st.limitRaw = st.limits.join('; ');
      }
    }

    const activeSubs = current.subTests.filter(
      (st) => st.status !== 'SKIPPED' && st.status !== 'INFO',
    );
    if (activeSubs.length === 0 && current.meterReportedOutcome === undefined) {
      diagnostics.push({
        severity: 'warning',
        code: 'FLUKE_NO_ACTIVE_TESTS',
        message: `Skipped Fluke record #${current.testNumber ?? '?'} with no non-skipped test results.`,
        assetCode: current.appNo,
      });
      current = null;
      return;
    }

    const siteName = joinContinuedSegments(current.siteParts) || undefined;
    const locationName = joinContinuedSegments(current.locParts) || undefined;
    const description = joinContinuedSegments(current.desParts) || undefined;

    let rawClassText: string | undefined = current.testMode;
    const modeTrim = (current.testMode ?? '').trim().toUpperCase();
    if (/^2(?:[\s_-]|$)/.test(modeTrim)) {
      rawClassText = `CLASS II ${current.testMode ?? ''}`;
    } else if (/^3(?:[\s_-]|$)/.test(modeTrim)) {
      rawClassText = `LEAD ${current.testMode ?? ''}`;
    } else if (/^1(?:[\s_-]|$)/.test(modeTrim)) {
      rawClassText = `CLASS I ${current.testMode ?? ''}`;
    }

    const rec = finalizeRecord(
      {
        assetCode: current.appNo || `FLK-${current.testNumber ?? records.length + 1}`,
        recordNumber: current.testNumber,
        siteName,
        locationName,
        description,
        rawClassText,
        testDate: current.dateIso,
        rawTestDate: current.rawDate,
        testerName: current.user,
        instrumentModel: instrumentModel ? `Fluke ${instrumentModel}` : undefined,
        instrumentSerial,
        visualChecks: current.visualChecks,
        meterReportedOutcome: current.meterReportedOutcome,
        subTests: current.subTests,
        rawFields: Object.keys(current.rawFields).length > 0 ? current.rawFields : undefined,
        comments: current.notes.join(' · '),
        rawTestType: current.testMode,
        diagnostics: current.diagnostics,
      },
      records.length,
    );

    for (const d of rec.integrity.diagnostics) diagnostics.push(d);
    records.push(rec);
    current = null;
  };

  const recordUnknownLine = (draft: FlkDraft, trimmed: string, lineNo: number) => {
    if (draft.unknownFieldCount < INTERNAL_LIMITS.maxUnknownFieldsPerRecord) {
      draft.unknownFieldCount += 1;
      draft.rawFields[`line_${draft.unknownFieldCount}`] = trimmed;
    } else if (!draft.unknownFieldsTruncated) {
      draft.unknownFieldsTruncated = true;
      draft.diagnostics.push({
        severity: 'warning',
        code: 'UNKNOWN_FIELDS_TRUNCATED',
        message: `Exceeded maximum unknown fields per record (${INTERNAL_LIMITS.maxUnknownFieldsPerRecord}) on record #${draft.testNumber ?? '?'}.`,
        line: lineNo,
        assetCode: draft.appNo,
      });
    }
  };

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const rawLine = lines[lineIdx];
    const lineNo = lineIdx + 1;
    if (rawLine.length > INTERNAL_LIMITS.maxLineLength) {
      throw new PatParseError(
        'LIMIT_EXCEEDED',
        `Fluke FLK line ${lineNo} exceeds maximum line length (${INTERNAL_LIMITS.maxLineLength}).`,
        { filename, line: lineNo },
      );
    }

    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (/^END OF DATA$/i.test(trimmed)) {
      flush();
      continue;
    }

    if (/^MODEL\s+/i.test(trimmed)) {
      instrumentModel = trimmed.replace(/^MODEL\s+/i, '').trim();
      continue;
    }
    if (/^SN\s+/i.test(trimmed)) {
      instrumentSerial = trimmed.replace(/^SN\s+/i, '').trim();
      continue;
    }

    if (/^TEST NUMBER\s+/i.test(trimmed)) {
      flush();
      seenRecords += 1;
      if (seenRecords > opts.maxRecords) {
        throw new PatParseError(
          'LIMIT_EXCEEDED',
          `Fluke FLK exceeds maximum record count (${opts.maxRecords}).`,
          { filename, line: lineNo },
        );
      }
      current = {
        testNumber: trimmed.replace(/^TEST NUMBER\s+/i, '').trim(),
        siteParts: [],
        locParts: [],
        desParts: [],
        visualChecks: createEmptyVisualChecks(),
        subTests: [],
        limitsTruncated: new Set<number>(),
        rawFields: {},
        unknownFieldCount: 0,
        unknownFieldsTruncated: false,
        notes: [],
        diagnostics: [],
      };
      continue;
    }

    if (!current) continue;

    if (/^DATE\s+/i.test(trimmed)) {
      const parsedDate = parseFlukeDate(trimmed.replace(/^DATE\s+/i, ''));
      current.dateIso = parsedDate.iso;
      current.rawDate = parsedDate.raw;
      if (!parsedDate.valid) {
        current.diagnostics.push({
          severity: 'warning',
          code: 'INVALID_DATE',
          message: `Malformed Fluke date "${trimmed}" on record #${current.testNumber ?? '?'}.`,
          line: lineNo,
          assetCode: current.appNo,
        });
      }
      continue;
    }
    if (/^APP NO\s+/i.test(trimmed)) {
      current.appNo = trimmed.replace(/^APP NO\s+/i, '').trim();
      continue;
    }
    if (/^TEST MODE\s+/i.test(trimmed)) {
      current.testMode = trimmed.replace(/^TEST MODE\s+/i, '').trim();
      continue;
    }
    if (/^USER\s+/i.test(trimmed)) {
      current.user = trimmed.replace(/^USER\s+/i, '').trim();
      continue;
    }
    if (/^SITE\s+/i.test(rawLine) || /^SITE[12]\s+/i.test(rawLine)) {
      current.siteParts.push(rawLine.slice(6));
      continue;
    }
    if (/^LOC[12]\s+/i.test(rawLine)) {
      current.locParts.push(rawLine.slice(6));
      continue;
    }
    if (/^DES[123]\s+/i.test(rawLine)) {
      current.desParts.push(rawLine.slice(6));
      continue;
    }
    if (/^BOND RANGE\s+/i.test(trimmed)) {
      current.rawFields['BOND RANGE'] = trimmed.replace(/^BOND RANGE\s+/i, '').trim();
      continue;
    }
    if (/^LIMIT\s+/i.test(trimmed)) {
      const limitVal = trimmed.replace(/^LIMIT\s+/i, '').trim();
      const prevIdx = current.subTests.length - 1;
      const prevSub = prevIdx >= 0 ? current.subTests[prevIdx] : undefined;
      if (prevSub) {
        if (!prevSub.limits) prevSub.limits = [];
        if (prevSub.limits.length < INTERNAL_LIMITS.maxLimitsPerSubTest) {
          prevSub.limits.push(limitVal);
        } else if (!current.limitsTruncated.has(prevIdx)) {
          current.limitsTruncated.add(prevIdx);
          current.diagnostics.push({
            severity: 'warning',
            code: 'FLUKE_LIMITS_TRUNCATED',
            message: `Exceeded maximum ${INTERNAL_LIMITS.maxLimitsPerSubTest} LIMIT lines on sub-test "${prevSub.label}".`,
            line: lineNo,
            assetCode: current.appNo,
          });
        }
      } else {
        current.diagnostics.push({
          severity: 'warning',
          code: 'FLUKE_UNATTACHED_LIMIT',
          message: `Unattached LIMIT "${limitVal}" on Fluke record #${current.testNumber ?? '?'}.`,
          line: lineNo,
          assetCode: current.appNo,
        });
      }
      continue;
    }

    if (/^(?:RESULT|OVERALL)\s+/i.test(trimmed)) {
      const rest = trimmed.replace(/^(?:RESULT|OVERALL)\s+/i, '').trim();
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
      continue;
    }

    const resMatch = trimmed.match(/^(.+?)\s+(P|F|S|PASS|FAIL|FAILED|SKIP|SKIPPED)$/i);
    if (!resMatch) {
      recordUnknownLine(current, trimmed, lineNo);
      if (/\b(?:FAIL|FAILED)\b/i.test(trimmed)) {
        if (current.subTests.length >= INTERNAL_LIMITS.maxSubTestsPerRecord) {
          throw new PatParseError(
            'LIMIT_EXCEEDED',
            `Fluke record #${current.testNumber ?? '?'} exceeds maximum sub-tests per record (${INTERNAL_LIMITS.maxSubTestsPerRecord}).`,
            { filename, line: lineNo },
          );
        }
        const label = trimmed.split(/\b(?:FAIL|FAILED)\b/i)[0]?.trim() || trimmed;
        const kind = classifyFlukeLabel(label.toUpperCase()) ?? 'custom';
        current.subTests.push({
          kind,
          label,
          status: 'FAIL',
          rawValue: trimmed,
          rawLine: trimmed,
        });
        current.notes.push(`${label}: Fail`);
      } else if (/\bERROR\b/i.test(trimmed)) {
        if (current.meterReportedOutcome !== 'FAIL') {
          current.meterReportedOutcome = 'UNKNOWN';
        }
        current.diagnostics.push({
          severity: 'warning',
          code: 'FLUKE_ERROR_LINE',
          message: `Fluke line "${trimmed}" on line ${lineNo} indicates an error; outcome marked UNKNOWN.`,
          line: lineNo,
          assetCode: current.appNo,
        });
      }
      continue;
    }

    const body = resMatch[1].trim();
    const parsedStatus = parseExplicitStatusToken(resMatch[2]);
    const status: SubTestStatus = parsedStatus ?? 'UNKNOWN';

    const tokens = body.split(/\s+/);
    const valCandidate =
      tokens.length >= 3 ? parseStrictNumericToken(tokens[tokens.length - 2]) : null;
    const hasNumericTail = valCandidate !== null;
    const unitToken = hasNumericTail ? tokens[tokens.length - 1] : undefined;
    const valToken = hasNumericTail ? tokens[tokens.length - 2] : undefined;
    const labelText = hasNumericTail ? tokens.slice(0, -2).join(' ') : body;
    const upper = labelText.toUpperCase();
    const recognizedKind = classifyFlukeLabel(upper);

    if (recognizedKind === null) {
      // Unrecognized test label: NEVER let an arbitrary "UNRELATED P" authorize PASS!
      // Preserve explicit FAIL lines as a failing custom sub-test so failures never vanish.
      recordUnknownLine(current, trimmed, lineNo);
      if (status === 'FAIL') {
        if (current.subTests.length >= INTERNAL_LIMITS.maxSubTestsPerRecord) {
          throw new PatParseError(
            'LIMIT_EXCEEDED',
            `Fluke record #${current.testNumber ?? '?'} exceeds maximum sub-tests per record (${INTERNAL_LIMITS.maxSubTestsPerRecord}).`,
            { filename, line: lineNo },
          );
        }
        current.subTests.push({
          kind: 'custom',
          label: labelText,
          status: 'FAIL',
          rawValue: valToken,
          rawUnits: unitToken,
          rawLine: trimmed,
        });
        current.notes.push(`${labelText}: Fail`);
      } else if (status === 'PASS') {
        current.diagnostics.push({
          severity: 'warning',
          code: 'FLUKE_UNRECOGNIZED_TEST_LINE',
          message: `Unrecognized Fluke line "${trimmed}" on line ${lineNo} was retained in rawFields and not counted as a passing test.`,
          line: lineNo,
          assetCode: current.appNo,
        });
      }
      continue;
    }

    if (current.subTests.length >= INTERNAL_LIMITS.maxSubTestsPerRecord) {
      throw new PatParseError(
        'LIMIT_EXCEEDED',
        `Fluke record #${current.testNumber ?? '?'} exceeds maximum sub-tests per record (${INTERNAL_LIMITS.maxSubTestsPerRecord}).`,
        { filename, line: lineNo },
      );
    }

    let normalizedValue: number | undefined = valCandidate?.value;
    let normalizedUnits: string | undefined = unitToken;
    let rawUnits: string | undefined;
    let effectiveStatus: SubTestStatus = status;

    const normalizer = FLUKE_UNIT_NORMALIZERS[recognizedKind];
    if (valCandidate !== null && normalizer) {
      const converted = convertMeasurementUnit(
        valCandidate.value,
        unitToken,
        status,
        normalizer,
        () => {
          current!.diagnostics.push({
            severity: 'warning',
            code: 'INCOMPATIBLE_UNIT',
            message: `Incompatible unit "${unitToken ?? ''}" for ${recognizedKind} on line ${lineNo}; raw value preserved without canonical conversion.`,
            line: lineNo,
            assetCode: current!.appNo,
          });
        },
      );
      normalizedValue = converted.value;
      normalizedUnits = converted.units;
      rawUnits = converted.rawUnits;
      effectiveStatus = converted.status;
    }

    const testVoltageV =
      recognizedKind === 'insulation' ? extractInsulationVoltageFromLabel(labelText) : undefined;

    current.subTests.push({
      kind: recognizedKind,
      label: labelText,
      status: effectiveStatus,
      value: normalizedValue,
      rawValue: valToken,
      units: normalizedUnits,
      rawUnits,
      comparator: valCandidate?.comparator,
      testVoltageV,
      rawLine: trimmed,
    });

    if (effectiveStatus === 'SKIPPED') continue;

    if (recognizedKind === 'visual') {
      if (effectiveStatus === 'PASS' || effectiveStatus === 'FAIL') {
        current.visualChecks.bodyEnclosure = effectiveStatus;
      }
      if (effectiveStatus === 'FAIL') current.notes.push('Visual inspection failed');
    } else if (effectiveStatus === 'FAIL') {
      if (recognizedKind === 'earth_continuity') {
        current.notes.push(`Earth fail (${valToken ?? ''} ${unitToken ?? ''})`.trim());
      } else if (recognizedKind === 'insulation') {
        current.notes.push(`Insulation fail (${valToken ?? ''} ${unitToken ?? ''})`.trim());
      } else if (recognizedKind === 'touch_current') {
        current.notes.push(`Touch current fail (${valToken ?? ''} ${unitToken ?? ''})`.trim());
      } else if (recognizedKind === 'protective_conductor_current') {
        current.notes.push(`Leakage fail (${valToken ?? ''} ${unitToken ?? ''})`.trim());
      } else if (recognizedKind === 'substitute_leakage') {
        current.notes.push(`Sub leakage fail (${valToken ?? ''} ${unitToken ?? ''})`.trim());
      } else if (recognizedKind === 'polarity') {
        current.notes.push(`${labelText} failed`);
      } else {
        current.notes.push(`${labelText}: Fail`);
      }
    } else if (recognizedKind === 'pelv') {
      current.notes.push(`PELV probe: ${effectiveStatus === 'PASS' ? 'Pass' : 'Fail'}`);
    }
  }

  flush();

  return {
    filename,
    sourceFormat: 'FLUKE_FLK',
    instrumentModel: instrumentModel ? `Fluke ${instrumentModel}` : undefined,
    instrumentSerial,
    records,
    photos: [],
    integrity: { status: 'OK', mode: opts.mode },
    diagnostics,
    warnings: collectWarnings(diagnostics),
  };
}
