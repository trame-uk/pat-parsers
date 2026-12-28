import { parseExplicitStatusToken, type UnitNormalizer } from './text.js';
import type {
  Comparator,
  Diagnostic,
  ElectricalOutcome,
  EquipmentClass,
  MeasuredReadings,
  ParsedRecord,
  RecordIntegrity,
  SubTestResult,
  SubTestStatus,
  TestOutcome,
  VisualChecks,
} from './types.js';

export function createEmptyVisualChecks(): VisualChecks {
  return {
    socketOutlet: 'UNKNOWN',
    plug: 'UNKNOWN',
    flexCable: 'UNKNOWN',
    bodyEnclosure: 'UNKNOWN',
    environment: 'UNKNOWN',
  };
}

/**
 * Merges repeated meter-reported overall outcomes with strict failure precedence:
 * FAIL always wins over PASS/UNKNOWN; conflicts are surfaced via callback.
 */
export function mergeMeterOutcome(
  current: TestOutcome | undefined,
  rawTextOrOutcome: string | TestOutcome,
  onDiagnostic: (code: string, message: string) => void,
): TestOutcome {
  let incoming: TestOutcome;
  if (rawTextOrOutcome === 'PASS' || rawTextOrOutcome === 'FAIL' || rawTextOrOutcome === 'UNKNOWN') {
    incoming = rawTextOrOutcome;
  } else {
    const tok = parseExplicitStatusToken(rawTextOrOutcome);
    if (tok === 'FAIL' || /\b(?:FAIL|FAILED)\b/i.test(rawTextOrOutcome)) {
      incoming = 'FAIL';
    } else if (tok === 'PASS') {
      incoming = 'PASS';
    } else {
      incoming = 'UNKNOWN';
      onDiagnostic('UNRECOGNIZED_OUTCOME', `Unrecognized overall result "${rawTextOrOutcome}".`);
    }
  }

  if (incoming === 'FAIL') {
    if (current === 'PASS') {
      onDiagnostic('CONFLICTING_OVERALL_OUTCOME', 'Conflicting overall PASS and FAIL markers; preserving FAIL.');
    }
    return 'FAIL';
  }
  if (incoming === 'PASS') {
    if (current === 'FAIL') {
      onDiagnostic('CONFLICTING_OVERALL_OUTCOME', 'Conflicting overall FAIL and PASS markers; preserving FAIL.');
      return 'FAIL';
    }
    return current === 'UNKNOWN' ? 'UNKNOWN' : 'PASS';
  }
  return current === 'FAIL' ? 'FAIL' : 'UNKNOWN';
}

/**
 * Shared dimensional unit converter used by Fluke, ASCII, and CSV parsers.
 * Never leaks unconverted values into canonical readings when a unit is incompatible.
 */
export function convertMeasurementUnit(
  value: number | undefined,
  effectiveUnit: string | undefined,
  status: SubTestStatus,
  normalizer: UnitNormalizer,
  onIncompatibleUnit: () => void,
): { value?: number; units?: string; rawUnits?: string; status: SubTestStatus } {
  if (value === undefined) return { status };
  const converted = normalizer(value, effectiveUnit);
  if (converted) {
    return {
      value: converted.value,
      units: converted.units,
      rawUnits: effectiveUnit && effectiveUnit !== converted.units ? effectiveUnit : undefined,
      status,
    };
  }
  onIncompatibleUnit();
  return {
    value: undefined,
    units: undefined,
    rawUnits: effectiveUnit,
    status: status === 'FAIL' ? 'FAIL' : 'UNKNOWN',
  };
}

/**
 * Shared token-boundary equipment classifier with explicit precedence and evidence-aware fallback.
 */
export function classifyEquipment(
  rawClassOrTestType?: string,
  subTests: readonly SubTestResult[] = [],
  options?: { allowBareRoman?: boolean },
): EquipmentClass {
  const text = (rawClassOrTestType ?? '').trim();
  if (text) {
    const normalized = text.toUpperCase().replace(/[_/\\-]+/g, ' ').replace(/\s+/g, ' ').trim();

    if (/\b(?:CLASS\s*(?:II|2)\s*FE|CL\s*2\s*FE|C2FE|II\s*FE|2\s*FE)\b/.test(normalized)) {
      return 'CLASS_II_FE';
    }
    if (/\b(?:CLASS\s*(?:III|3)|CL\s*3|C3|SELV|PELV)\b/.test(normalized)) {
      return 'CLASS_III';
    }
    if (/\b(?:IEC\s*LEAD|EXTENSION\s*LEAD|EXT\s*LEAD|MAINS\s*LEAD|POWER\s*LEAD|SOCAPEX|SOCA|SPLITTER)\b/.test(normalized)) {
      return 'LEAD';
    }
    if (/\b(?:CLASS\s*(?:II|2)|CL\s*2|C2|DOUBLE\s+INSULATED)\b/.test(normalized)) {
      return 'CLASS_II';
    }
    if (/\b(?:CLASS\s*(?:I|1)|CL\s*1|C1)\b/.test(normalized)) {
      return 'CLASS_I';
    }
    if (/\bLEAD\b/.test(normalized) || /\bIEC\b(?!\s*\d{4,5}\b)/.test(normalized)) {
      return 'LEAD';
    }

    if (options?.allowBareRoman) {
      if (normalized === 'II FE' || normalized === '2FE' || normalized === 'IIFE') return 'CLASS_II_FE';
      if (normalized === 'III' || normalized === '3') return 'CLASS_III';
      if (normalized === 'II' || normalized === '2') return 'CLASS_II';
      if (normalized === 'I' || normalized === '1') return 'CLASS_I';
    }
  }

  const active = subTests.filter((st) => st.status !== 'SKIPPED' && st.status !== 'INFO');
  if (active.some((st) => st.kind === 'polarity' || st.kind === 'iec_lead')) return 'LEAD';
  if (active.some((st) => st.kind === 'earth_continuity' || st.kind === 'point_to_point')) return 'CLASS_I';
  if (active.some((st) => st.kind === 'pelv')) return 'CLASS_III';
  if (active.some((st) => st.kind === 'touch_current')) return 'CLASS_II';

  return 'UNKNOWN';
}

function comparatorSeverity(cmp: Comparator | undefined, mode: 'max' | 'min'): number {
  const order: Record<string, number> =
    mode === 'max'
      ? { '>': 5, '>=': 4, '=': 3, '': 2, '<=': 1, '<': 0 }
      : { '<': 5, '<=': 4, '=': 3, '': 2, '>=': 1, '>': 0 };
  return order[cmp ?? ''] ?? 2;
}

function statusSeverity(status: SubTestStatus): number {
  return status === 'FAIL' ? 3 : status === 'UNKNOWN' ? 2 : status === 'PASS' ? 1 : 0;
}

function isWorse(a: SubTestResult, b: SubTestResult, mode: 'max' | 'min'): boolean {
  const failDiff = (a.status === 'FAIL' ? 1 : 0) - (b.status === 'FAIL' ? 1 : 0);
  if (failDiff !== 0) return failDiff > 0;

  const valPresentDiff = (a.value !== undefined ? 1 : 0) - (b.value !== undefined ? 1 : 0);
  if (valPresentDiff !== 0) return valPresentDiff > 0;

  if (a.value !== undefined && b.value !== undefined && a.value !== b.value) {
    return mode === 'max' ? a.value > b.value : a.value < b.value;
  }

  const cmpDiff = comparatorSeverity(a.comparator, mode) - comparatorSeverity(b.comparator, mode);
  if (cmpDiff !== 0) return cmpDiff > 0;

  return statusSeverity(a.status) > statusSeverity(b.status);
}

function rcdRatio(st: SubTestResult): number {
  if (st.value === undefined) return -1;
  const limitMs = st.testCurrentMa !== undefined && st.testCurrentMa >= 150 ? 40 : 200;
  return st.value / limitMs;
}

function isWorseRcd(a: SubTestResult, b: SubTestResult): boolean {
  const failDiff = (a.status === 'FAIL' ? 1 : 0) - (b.status === 'FAIL' ? 1 : 0);
  if (failDiff !== 0) return failDiff > 0;

  const ratioDiff = rcdRatio(a) - rcdRatio(b);
  if (ratioDiff !== 0) return ratioDiff > 0;

  const valDiff = (a.value ?? -1) - (b.value ?? -1);
  if (valDiff !== 0) return valDiff > 0;

  return statusSeverity(a.status) > statusSeverity(b.status);
}

interface ChannelStats {
  best?: SubTestResult;
  anyFail: boolean;
  anyPass: boolean;
  anyUnknown: boolean;
}

function makeStats(): ChannelStats {
  return { anyFail: false, anyPass: false, anyUnknown: false };
}

function updateStats(stats: ChannelStats, st: SubTestResult, mode: 'max' | 'min'): void {
  if (st.status === 'FAIL') stats.anyFail = true;
  else if (st.status === 'PASS') stats.anyPass = true;
  else if (st.status === 'UNKNOWN') stats.anyUnknown = true;

  if (!stats.best || isWorse(st, stats.best, mode)) {
    stats.best = st;
  }
}

function resolveGroupPass(stats: ChannelStats): boolean | undefined {
  if (stats.anyFail) return false;
  if (stats.anyPass && !stats.anyUnknown && stats.best?.status === 'PASS') return true;
  return undefined;
}

/**
 * Shared worst-case measurement reducer.
 * Keeps companion metadata (current, voltage, comparator, phase angle, channel, pass flag)
 * strictly bound to the winning sub-test.
 */
export function reduceReadingsFromSubTests(
  subTests: readonly SubTestResult[],
): MeasuredReadings {
  const readings: MeasuredReadings = {};

  const earth = makeStats();
  const ins = makeStats();
  const peLeak = makeStats();
  const touch = makeStats();
  const subLeak = makeStats();
  const voltage = makeStats();
  const load = makeStats();
  const current = makeStats();
  const rcd = makeStats();

  let polarityAnyFail = false;
  let polarityAnyPass = false;
  let polarityAnyUnknown = false;

  let functionalAnyFail = false;
  let functionalAnyPass = false;
  let functionalAnyUnknown = false;

  for (const st of subTests) {
    if (st.status === 'SKIPPED') continue;

    switch (st.kind) {
      case 'earth_continuity':
      case 'iec_lead':
      case 'point_to_point':
        updateStats(earth, st, 'max');
        break;
      case 'insulation':
        updateStats(ins, st, 'min');
        break;
      case 'protective_conductor_current':
        updateStats(peLeak, st, 'max');
        break;
      case 'touch_current':
        updateStats(touch, st, 'max');
        break;
      case 'substitute_leakage':
        updateStats(subLeak, st, 'max');
        break;
      case 'rcd':
        if (st.status === 'FAIL') rcd.anyFail = true;
        else if (st.status === 'PASS') rcd.anyPass = true;
        else if (st.status === 'UNKNOWN') rcd.anyUnknown = true;
        if (!rcd.best || isWorseRcd(st, rcd.best)) rcd.best = st;
        break;
      case 'mains_voltage':
        updateStats(voltage, st, 'max');
        break;
      case 'load':
        updateStats(load, st, 'max');
        break;
      case 'current':
        updateStats(current, st, 'max');
        break;
      case 'polarity':
        if (st.status === 'FAIL') polarityAnyFail = true;
        else if (st.status === 'PASS') polarityAnyPass = true;
        else if (st.status === 'UNKNOWN') polarityAnyUnknown = true;
        break;
      case 'functional':
        if (st.status === 'FAIL') functionalAnyFail = true;
        else if (st.status === 'PASS') functionalAnyPass = true;
        else if (st.status === 'UNKNOWN') functionalAnyUnknown = true;
        break;
      default:
        break;
    }
  }

  if (earth.best) {
    if (earth.best.value !== undefined) readings.earthContinuityOhms = earth.best.value;
    if (earth.best.comparator !== undefined) readings.earthContinuityComparator = earth.best.comparator;
    if (earth.best.testCurrentMa !== undefined) readings.earthTestCurrentMa = earth.best.testCurrentMa;
    if (earth.best.channel !== undefined) readings.earthContinuityChannel = earth.best.channel;
  }
  const earthPass = resolveGroupPass(earth);
  if (earthPass !== undefined) readings.earthContinuityPass = earthPass;

  if (ins.best) {
    if (ins.best.value !== undefined) readings.insulationResistanceMohms = ins.best.value;
    if (ins.best.comparator !== undefined) {
      readings.insulationComparator = ins.best.comparator;
      readings.insulationGreaterThan =
        ins.best.comparator === '>' || ins.best.comparator === '>=';
    }
    if (ins.best.testVoltageV !== undefined) readings.insulationVoltageV = ins.best.testVoltageV;
    if (ins.best.channel !== undefined) readings.insulationChannel = ins.best.channel;
  }
  const insPass = resolveGroupPass(ins);
  if (insPass !== undefined) readings.insulationPass = insPass;

  if (peLeak.best) {
    if (peLeak.best.value !== undefined) readings.protectiveConductorCurrentMa = peLeak.best.value;
    const p = resolveGroupPass(peLeak);
    if (p !== undefined) readings.protectiveConductorCurrentPass = p;
    if (peLeak.best.channel !== undefined) readings.leakageChannel = peLeak.best.channel;
  }
  if (touch.best) {
    if (touch.best.value !== undefined) readings.touchCurrentMa = touch.best.value;
    const p = resolveGroupPass(touch);
    if (p !== undefined) readings.touchCurrentPass = p;
    if (touch.best.channel !== undefined && readings.leakageChannel === undefined) {
      readings.leakageChannel = touch.best.channel;
    }
  }
  if (subLeak.best) {
    if (subLeak.best.value !== undefined) readings.substituteLeakageMa = subLeak.best.value;
    const p = resolveGroupPass(subLeak);
    if (p !== undefined) readings.substituteLeakagePass = p;
    if (subLeak.best.channel !== undefined && readings.leakageChannel === undefined) {
      readings.leakageChannel = subLeak.best.channel;
    }
  }
  if (peLeak.anyFail || touch.anyFail || subLeak.anyFail) {
    readings.leakagePass = false;
  } else if (
    (peLeak.anyPass || touch.anyPass || subLeak.anyPass) &&
    !peLeak.anyUnknown &&
    !touch.anyUnknown &&
    !subLeak.anyUnknown
  ) {
    readings.leakagePass = true;
  }

  if (rcd.best) {
    if (rcd.best.value !== undefined) readings.rcdTripTimeMs = rcd.best.value;
    if (rcd.best.testCurrentMa !== undefined) readings.rcdTestCurrentMa = rcd.best.testCurrentMa;
    if (rcd.best.phaseAngleDeg !== undefined) readings.rcdPhaseAngleDeg = rcd.best.phaseAngleDeg;
    if (rcd.best.channel !== undefined) readings.rcdChannel = rcd.best.channel;
  }
  const rcdPass = resolveGroupPass(rcd);
  if (rcdPass !== undefined) readings.rcdPass = rcdPass;

  if (voltage.best?.value !== undefined) readings.mainsVoltageV = voltage.best.value;
  const voltPass = resolveGroupPass(voltage);
  if (voltPass !== undefined) readings.mainsVoltagePass = voltPass;

  if (load.best?.value !== undefined) readings.loadPowerKva = load.best.value;
  if (current.best?.value !== undefined) readings.loadCurrentAmps = current.best.value;

  if (polarityAnyFail) readings.polarityPass = false;
  else if (polarityAnyPass && !polarityAnyUnknown) readings.polarityPass = true;

  if (functionalAnyFail) readings.functionalPass = false;
  else if (functionalAnyPass && !functionalAnyUnknown) readings.functionalPass = true;

  return readings;
}

export interface RawRecordDraft {
  assetCode: string;
  recordNumber?: string;
  sourceEntry?: string;
  siteName?: string;
  clientHint?: string;
  locationName?: string;
  description?: string;
  make?: string;
  model?: string;
  serialNumber?: string;
  rawClassText?: string;
  allowBareRomanClass?: boolean;
  /** True for tabular sources (e.g. CSV) where an explicit Result column is valid evidence on its own */
  allowOutcomeWithoutSubTests?: boolean;
  fuseRatingAmps?: number;
  testDate?: string;
  rawTestDate?: string;
  testerName?: string;
  instrumentModel?: string;
  instrumentSerial?: string;
  visualChecks?: VisualChecks;
  meterReportedOutcome?: TestOutcome;
  subTests: SubTestResult[];
  rawFields?: Record<string, string>;
  comments?: string;
  failureReason?: string;
  retestMonths?: number;
  visualRetestMonths?: number;
  rawTestType?: string;
  diagnostics?: Diagnostic[];
  corrupt?: boolean;
}

/**
 * Centralized record finalizer:
 * 1. Derives worst-case `readings` from `subTests[]`.
 * 2. Computes `visualOutcome`, `electricalOutcome`, and `overallOutcome` strictly from affirmative evidence.
 * 3. Guarantees corrupt records or indeterminate meter outcomes NEVER become `PASS`.
 * 4. Preserves `meterReportedOutcome` separately and flags contradictions.
 */
export function finalizeRecord(draft: RawRecordDraft, recordIndex: number): ParsedRecord {
  const diagnostics: Diagnostic[] = [...(draft.diagnostics ?? [])];
  const subTests = draft.subTests;
  const readings = reduceReadingsFromSubTests(subTests);

  const isCorrupt = Boolean(draft.corrupt) || diagnostics.some((d) => d.severity === 'error');

  const visualSubs = subTests.filter(
    (st) => st.kind === 'visual' && st.status !== 'SKIPPED' && st.status !== 'INFO',
  );
  const electricalSubs = subTests.filter(
    (st) => st.kind !== 'visual' && st.status !== 'SKIPPED' && st.status !== 'INFO',
  );

  let visualOutcome: TestOutcome = 'UNKNOWN';
  if (visualSubs.some((st) => st.status === 'FAIL')) {
    visualOutcome = 'FAIL';
  } else if (
    !isCorrupt &&
    visualSubs.some((st) => st.status === 'PASS') &&
    !visualSubs.some((st) => st.status === 'UNKNOWN')
  ) {
    visualOutcome = 'PASS';
  }

  let electricalOutcome: ElectricalOutcome = 'UNKNOWN';
  if (electricalSubs.some((st) => st.status === 'FAIL')) {
    electricalOutcome = 'FAIL';
  } else if (
    !isCorrupt &&
    electricalSubs.some((st) => st.status === 'PASS') &&
    !electricalSubs.some((st) => st.status === 'UNKNOWN')
  ) {
    electricalOutcome = 'PASS';
  } else if (
    !isCorrupt &&
    electricalSubs.length === 0 &&
    !subTests.some((st) => st.kind !== 'visual' && st.status === 'INFO') &&
    visualOutcome !== 'UNKNOWN'
  ) {
    electricalOutcome = 'NA';
  }

  const anySubFail = subTests.some((st) => st.status === 'FAIL');
  const anySubPass = subTests.some((st) => st.status === 'PASS');
  const anySubUnknown = subTests.some((st) => st.status === 'UNKNOWN');

  let overallOutcome: TestOutcome;
  if (anySubFail || draft.meterReportedOutcome === 'FAIL') {
    overallOutcome = 'FAIL';
  } else if (isCorrupt || draft.meterReportedOutcome === 'UNKNOWN') {
    overallOutcome = 'UNKNOWN';
  } else if (anySubPass && !anySubUnknown) {
    overallOutcome = 'PASS';
  } else if (draft.meterReportedOutcome === 'PASS' && !anySubUnknown && subTests.length > 0) {
    overallOutcome = 'PASS';
  } else if (
    draft.meterReportedOutcome === 'PASS' &&
    subTests.length === 0 &&
    draft.allowOutcomeWithoutSubTests
  ) {
    overallOutcome = 'PASS';
  } else {
    overallOutcome = 'UNKNOWN';
  }

  if (draft.meterReportedOutcome === 'PASS' && anySubFail) {
    diagnostics.push({
      severity: 'warning',
      code: 'OUTCOME_CONTRADICTION',
      message: `Record "${draft.assetCode}" reported PASS overall, but one or more sub-tests failed; overallOutcome forced to FAIL.`,
      recordIndex,
      assetCode: draft.assetCode,
      entry: draft.sourceEntry,
    });
  } else if (draft.meterReportedOutcome === 'FAIL' && !anySubFail && anySubPass) {
    diagnostics.push({
      severity: 'info',
      code: 'METER_FAIL_WITHOUT_SUBTEST_FAIL',
      message: `Record "${draft.assetCode}" reported FAIL overall with no failing sub-tests; overallOutcome preserved as FAIL.`,
      recordIndex,
      assetCode: draft.assetCode,
      entry: draft.sourceEntry,
    });
  }

  const equipmentClass = classifyEquipment(draft.rawClassText ?? draft.rawTestType, subTests, {
    allowBareRoman: draft.allowBareRomanClass,
  });

  const integrityStatus: RecordIntegrity['status'] = isCorrupt
    ? 'CORRUPT'
    : diagnostics.some((d) => d.severity === 'warning')
      ? 'WARNING'
      : 'OK';

  const comments = (draft.comments ?? '').trim();
  const failureReason =
    overallOutcome === 'FAIL' ? draft.failureReason || comments || undefined : undefined;

  return {
    assetCode: draft.assetCode,
    recordNumber: draft.recordNumber,
    sourceEntry: draft.sourceEntry,
    siteName: draft.siteName || undefined,
    clientHint: draft.clientHint || undefined,
    locationName: draft.locationName || undefined,
    description: draft.description || undefined,
    make: draft.make || undefined,
    model: draft.model || undefined,
    serialNumber: draft.serialNumber || undefined,
    equipmentClass,
    fuseRatingAmps: draft.fuseRatingAmps,
    testDate: draft.testDate,
    rawTestDate: draft.rawTestDate,
    testerName: draft.testerName || undefined,
    instrumentModel: draft.instrumentModel || undefined,
    instrumentSerial: draft.instrumentSerial || undefined,
    visualOutcome,
    visualChecks: draft.visualChecks ?? createEmptyVisualChecks(),
    electricalOutcome,
    overallOutcome,
    meterReportedOutcome: draft.meterReportedOutcome,
    readings,
    subTests,
    rawFields: draft.rawFields && Object.keys(draft.rawFields).length > 0 ? draft.rawFields : undefined,
    comments,
    failureReason,
    retestMonths: draft.retestMonths,
    visualRetestMonths: draft.visualRetestMonths,
    rawTestType: draft.rawTestType,
    matchedPhotoFilenames: [],
    integrity: {
      status: integrityStatus,
      diagnostics,
    },
  };
}

export function collectWarnings(diagnostics: readonly Diagnostic[]): string[] {
  return diagnostics
    .filter((d) => d.severity === 'warning' || d.severity === 'error')
    .map((d) => d.message);
}
