export type BuiltInSourceFormat =
  | 'SEAWARD_GAR'
  | 'SEAWARD_SSS_APOLLO'
  | 'SEAWARD_SSS_LEGACY'
  | 'SEAWARD_ASCII'
  | 'FLUKE_FLK'
  | 'KEWTECH_ASCII'
  | 'CSV'
  | 'PATGUARD_MDB';

/**
 * Built-in or custom plugin format identifier.
 */
export type SourceFormat = BuiltInSourceFormat | (string & {});

export type EquipmentClass =
  | 'CLASS_I'
  | 'CLASS_II'
  | 'CLASS_II_FE'
  | 'CLASS_III'
  | 'LEAD'
  | 'UNKNOWN';

export type TestOutcome = 'PASS' | 'FAIL' | 'UNKNOWN';
export type ElectricalOutcome = 'PASS' | 'FAIL' | 'NA' | 'UNKNOWN';
export type CheckOutcome = 'PASS' | 'FAIL' | 'NA' | 'UNKNOWN';
export type SubTestStatus = 'PASS' | 'FAIL' | 'SKIPPED' | 'INFO' | 'UNKNOWN';
export type Comparator = '<' | '<=' | '=' | '>=' | '>';
export type ParseMode = 'strict' | 'recover';

export interface Diagnostic {
  severity: 'info' | 'warning' | 'error';
  code: string;
  message: string;
  recordIndex?: number;
  assetCode?: string;
  offset?: number;
  line?: number;
  column?: number;
  entry?: string;
}

export interface RecordIntegrity {
  status: 'OK' | 'WARNING' | 'CORRUPT';
  diagnostics: Diagnostic[];
}

export interface BatchIntegrity {
  status: 'OK' | 'RECOVERED' | 'CORRUPT';
  mode: ParseMode;
}

export interface VisualChecks {
  socketOutlet: CheckOutcome;
  plug: CheckOutcome;
  flexCable: CheckOutcome;
  bodyEnclosure: CheckOutcome;
  environment: CheckOutcome;
}

/**
 * Derived worst-case measurement summary computed from non-skipped `subTests[]`.
 * Companion metadata (voltage, current, comparator, channel, phase angle) always
 * comes atomically from the exact winning sub-test that produced the reading.
 */
export interface MeasuredReadings {
  earthContinuityOhms?: number;
  earthContinuityPass?: boolean;
  earthContinuityComparator?: Comparator;
  earthContinuityChannel?: number;
  earthTestCurrentMa?: number;

  insulationResistanceMohms?: number;
  insulationGreaterThan?: boolean;
  insulationComparator?: Comparator;
  insulationVoltageV?: number;
  insulationPass?: boolean;
  insulationChannel?: number;

  protectiveConductorCurrentMa?: number;
  protectiveConductorCurrentPass?: boolean;
  touchCurrentMa?: number;
  touchCurrentPass?: boolean;
  substituteLeakageMa?: number;
  substituteLeakagePass?: boolean;
  leakagePass?: boolean;
  leakageChannel?: number;

  loadCurrentAmps?: number;
  loadPowerKva?: number;
  mainsVoltageV?: number;
  mainsVoltagePass?: boolean;
  polarityPass?: boolean;

  rcdTripTimeMs?: number;
  rcdTestCurrentMa?: number;
  rcdPhaseAngleDeg?: number;
  rcdPass?: boolean;
  rcdChannel?: number;

  functionalPass?: boolean;
}

export type SubTestKind =
  | 'visual'
  | 'earth_continuity'
  | 'iec_lead'
  | 'point_to_point'
  | 'insulation'
  | 'substitute_leakage'
  | 'touch_current'
  | 'protective_conductor_current'
  | 'polarity'
  | 'mains_voltage'
  | 'load'
  | 'current'
  | 'rcd'
  | 'pelv'
  | 'functional'
  | 'prompt'
  | 'custom';

/**
 * Decoded individual sub-test measurement preserved in exact instrument sequence order.
 */
export interface SubTestResult {
  kind: SubTestKind;
  label: string;
  status: SubTestStatus;
  /** Normalized numeric value in canonical units (Ω, MΩ, mA, A, kVA, V, ms) */
  value?: number;
  /** Original raw numeric token or unscaled value before normalization */
  rawValue?: string;
  /** Canonical unit of `value` */
  units?: string;
  /** Original raw unit token from instrument output when different from canonical units */
  rawUnits?: string;
  comparator?: Comparator;
  testVoltageV?: number;
  testCurrentMa?: number;
  /** Raw instrument earth-current enum code when present (e.g. legacy SSS v2 0xF2) */
  rawCurrentCode?: number;
  /** RCD phase angle in degrees (e.g. 0 or 180) when recorded */
  phaseAngleDeg?: number;
  /** Primary meter-reported limit line (joined if multiple) */
  limitRaw?: string;
  /** All attached meter-reported limit lines in order */
  limits?: string[];
  /** 1-based channel index for multi-outlet / Socapex test sequences */
  channel?: number;
  rawLine?: string;
}

/**
 * Extracted appliance/defect photo from container archives such as Seaward .gar.
 */
export interface ExtractedPhoto {
  id: string;
  /** Original path/name recorded inside the archive */
  rawFilename: string;
  /** Sanitized, collision-free basename safe for filesystem storage */
  filename: string;
  /** Validated MIME type confirmed from magic bytes */
  mimeType: string;
  bytes: Uint8Array;
  /** Populated only when `options.includePhotoDataUrls` is true (or via `photoToDataUrl()`) */
  dataUrl?: string;
  sizeBytes: number;
}

/**
 * Normalized PAT test record produced by the shared evidence-aggregation pipeline.
 * Missing source values remain `undefined` (or `'UNKNOWN'` for outcomes/class) — never fabricated.
 */
export interface ParsedRecord {
  assetCode: string;
  recordNumber?: string;
  /** Archive entry name when parsed from a multi-file container such as `.gar` */
  sourceEntry?: string;
  siteName?: string;
  clientHint?: string;
  locationName?: string;
  description?: string;
  make?: string;
  model?: string;
  serialNumber?: string;
  equipmentClass: EquipmentClass;
  fuseRatingAmps?: number;
  /** Validated ISO-8601 timestamp when present and valid in source; undefined if missing or invalid */
  testDate?: string;
  /** Original raw date text or components preserved from the source file */
  rawTestDate?: string;
  testerName?: string;
  instrumentModel?: string;
  instrumentSerial?: string;
  visualOutcome: TestOutcome;
  visualChecks: VisualChecks;
  electricalOutcome: ElectricalOutcome;
  /** Derived outcome calculated from all non-skipped evidence (failures never disappear) */
  overallOutcome: TestOutcome;
  /** Raw overall outcome reported directly by the meter/file, kept separate to surface contradictions */
  meterReportedOutcome?: TestOutcome;
  /** Derived worst-case readings summary for downstream inspection */
  readings: MeasuredReadings;
  /** Complete ordered sequence of decoded sub-tests, channels, and limits */
  subTests: SubTestResult[];
  /** Preserved vendor-specific metadata fields (e.g. Fluke BOND RANGE, Apollo testConfigHex) */
  rawFields?: Record<string, string>;
  comments: string;
  failureReason?: string;
  retestMonths?: number;
  visualRetestMonths?: number;
  rawTestType?: string;
  matchedPhotoFilenames: string[];
  integrity: RecordIntegrity;
}

export interface ParsedBatch {
  filename: string;
  sourceFormat: SourceFormat;
  instrumentModel?: string;
  instrumentSerial?: string;
  records: ParsedRecord[];
  photos: ExtractedPhoto[];
  integrity: BatchIntegrity;
  diagnostics: Diagnostic[];
  /** Human-readable list of warning and error diagnostic messages */
  warnings: string[];
}

export type PhotoMatcher = (
  record: Readonly<ParsedRecord>,
  photos: readonly ExtractedPhoto[],
) => string[];

export interface ParseOptions {
  /**
   * Validation mode:
   * - `'strict'` (default): throws `PatParseError` on corrupt headers, checksum mismatches,
   *   truncated frames, malformed syntax, or invalid binary framing.
   * - `'recover'`: records diagnostics and marks affected records/batches as `'RECOVERED'` or
   *   `'CORRUPT'` while salvaging valid records where possible.
   */
  mode?: ParseMode;
  /** Maximum input file size in bytes (default: 64 MiB) */
  maxInputBytes?: number;
  /** Maximum uncompressed bytes allowed per archive entry (default: 32 MiB) */
  maxEntryBytes?: number;
  /** Maximum total uncompressed bytes across an archive (default: 128 MiB) */
  maxTotalBytes?: number;
  /** Maximum number of entries allowed in an archive (default: 2000) */
  maxEntries?: number;
  /** Maximum number of parsed records per batch (default: 100,000) */
  maxRecords?: number;
  /**
   * When true, eagerly encodes extracted photos as Base64 `data:` URLs on `ExtractedPhoto.dataUrl`.
   * Defaults to `false`; call `photoToDataUrl(photo)` lazily instead.
   */
  includePhotoDataUrls?: boolean;
  /** Optional custom strategy to associate extracted archive photos with parsed records */
  photoMatcher?: PhotoMatcher;
}

export interface ParserPlugin {
  readonly id: string;
  readonly name: string;
  readonly vendor: string;
  readonly format: SourceFormat;
  readonly extensions: readonly string[];
  /**
   * Detection priority (higher runs first). Built-in specific formats use 100;
   * broad CSV detection uses 10 so custom formats registered at default priority take precedence.
   */
  readonly priority?: number;
  canParse(bytes: Uint8Array, filename: string): boolean;
  parse(bytes: Uint8Array, filename: string, options?: ParseOptions): ParsedBatch;
}
