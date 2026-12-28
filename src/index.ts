// Canonical types & errors
export type {
  BatchIntegrity,
  BuiltInSourceFormat,
  CheckOutcome,
  Comparator,
  Diagnostic,
  ElectricalOutcome,
  EquipmentClass,
  ExtractedPhoto,
  MeasuredReadings,
  ParsedBatch,
  ParsedRecord,
  ParseMode,
  ParseOptions,
  ParserPlugin,
  PhotoMatcher,
  RecordIntegrity,
  SourceFormat,
  SubTestKind,
  SubTestResult,
  SubTestStatus,
  TestOutcome,
  VisualChecks,
} from './types.js';
export { PatParseError } from './errors.js';
export type { PatParseErrorCode, PatParseErrorContext } from './errors.js';

// Primary registry & auto-detection API
export {
  createParserRegistry,
  csvPatPlugin,
  DEFAULT_PARSERS,
  defaultParserRegistry,
  detectPatFormat,
  flukeFlkPlugin,
  kewtechAsciiPlugin,
  parsePatFile,
  ParserRegistry,
  patGuardMdbPlugin,
  photoToDataUrl,
  seawardApolloSssPlugin,
  seawardAsciiPlugin,
  seawardGarPlugin,
  seawardLegacySssPlugin,
} from './registry.js';

// Direct format parsers & detectors
export { isGarArchive, parseGarArchive, unpackGarArchive } from './seaward/gar.js';
export type { GarEntry } from './seaward/gar.js';
export { isApolloSss, parseApolloSss } from './seaward/apolloSss.js';
export { isLegacySss, parseLegacySss } from './seaward/legacySss.js';
export { isSeawardAscii, parseSeawardAscii } from './seaward/primeTestAscii.js';
export { inspectPatGuardMdb, isPatGuardMdb } from './seaward/mdb.js';
export { isFlukeFlk, parseFlukeFlk } from './fluke/flk.js';
export { isKewtechAscii, parseKewtechAscii } from './kewtech/ascii.js';
export { isLikelyCsv, parseCsvRows, parsePatCsv } from './universal/csv.js';

// Public helpers
export { decodeSeawardDecimal16, sanitizeArchiveFilename } from './binary.js';
export { classifyEquipment, reduceReadingsFromSubTests } from './normalize.js';
