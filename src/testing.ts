/**
 * `@patworks/parsers/testing` — Fixture encoders and binary helpers
 * for test suites and synthetic meter file generation.
 */
export {
  BinaryReader,
  createXorshift128,
  decodeSeawardDecimal16,
  sumBytes16,
} from './binary.js';
export { GAR_MAGIC, GAR_VERSION } from './seaward/gar.js';
export {
  BinaryWriter,
  encodeApolloSss,
  encodeLegacySssV1,
  encodeLegacySssV2,
  encodeSeawardDecimal16,
  packGarArchive,
} from './testing/encoders.js';
export type {
  ApolloEncodeRecordInput,
  LegacyEncodeRecordInput,
} from './testing/encoders.js';
