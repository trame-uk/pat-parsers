import {
  BinaryReader,
  bytesToHex,
  decodeSeawardDecimal16,
  sumBytes16,
} from '../binary.js';
import { buildValidatedIsoDate, formatRawBinaryDate } from '../date.js';
import { PatParseError } from '../errors.js';
import { enforceInputLimit, INTERNAL_LIMITS, resolveParseOptions } from '../limits.js';
import {
  classifyEquipment,
  collectWarnings,
  createEmptyVisualChecks,
  finalizeRecord,
} from '../normalize.js';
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

/** Apollo 400 uses 0x54 ('T'); Apollo 500+/600+ uses 0x55 ('U'). */
const RECORD_START_V1 = 0x54;
const RECORD_START_V2 = 0x55;

const REC_TYPE_TEST = 0x01;
const REC_TYPE_MACHINE_INFO = 0x55;
const REC_TYPE_END = 0xaa;

const PHYS_EARTH = 0x11;
const PHYS_IEC = 0x16;
const PHYS_P2P = 0x18;
const PHYS_INSULATION = 0x20;
const PHYS_SUB_LEAK = 0x83;
const PHYS_POLARITY = 0x91;
const PHYS_MAINS_V = 0x92;
const PHYS_TOUCH_OR_LEAK = 0x96;
const PHYS_RCD = 0x9a;
/** Multi-way / custom sequence prompt step (86B ASCII + 1B result flag) */
const PHYS_PROMPT_STEP = 0xfc;
const PHYS_STRING = 0xfd;

/** Fixed minimum size of an Apollo test body after recType (including 0xFF terminator) */
const MIN_APOLLO_TEST_BODY_BYTES = 1 + 16 + 64 + 16 + 16 + 7 + 16 + 128 + 1 + 1 + 30 + 1 + 15 + 2 + 1;

interface ResultFlagBits {
  greaterThan: boolean;
  lessThan: boolean;
  fail: boolean;
  pass: boolean;
}

function decodeResultFlags(byte: number): ResultFlagBits {
  return {
    greaterThan: Boolean(byte & 0x20),
    lessThan: Boolean(byte & 0x10),
    fail: Boolean(byte & 0x02),
    pass: Boolean(byte & 0x01),
  };
}

function flagsToSubTestStatus(flags: ResultFlagBits): SubTestStatus {
  if (flags.fail) return 'FAIL';
  if (flags.pass) return 'PASS';
  return 'UNKNOWN';
}

function flagsToOutcome(flags: ResultFlagBits): TestOutcome | undefined {
  if (flags.fail) return 'FAIL';
  if (flags.pass) return 'PASS';
  return undefined;
}

export function isApolloSss(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 8) return false;
  const start = bytes[0];
  if (start !== RECORD_START_V1 && start !== RECORD_START_V2) return false;
  const zero1 = bytes[5];
  const zero2 = bytes[6];
  const recType = bytes[7];
  return (
    zero1 === 0 &&
    zero2 === 0 &&
    (recType === REC_TYPE_MACHINE_INFO || recType === REC_TYPE_TEST || recType === REC_TYPE_END)
  );
}

interface FramedPayload {
  /** Frame body bytes EXCLUDING the leading recType byte and EXCLUDING the trailing 0xFF */
  body: Uint8Array;
  /** Exact byte range checksummed by the meter */
  checksumBytes: Uint8Array;
  /** Next byte offset in the outer file buffer immediately after this frame */
  nextOffset: number;
  hasTerminator: boolean;
}

/**
 * Resolves a bounded Apollo frame from the outer byte array using the declared length.
 *
 * Verified byte-for-byte on real Apollo 500 Plus hardware (132/132 records):
 * - Machine info (0x55) & End (0xAA): `declaredLength` counts from `recType` through `0xFF` inclusive,
 *   and `declaredChecksum === sumBytes16(bytes[payloadStart .. payloadStart + declaredLength])`.
 * - Test records (0x01) on 0x55 (Apollo 500+/600+): `declaredLength` counts bytes AFTER `0x01`
 *   through `0xFF` inclusive, and `declaredChecksum === sumBytes16(bytes[payloadStart + 1 .. payloadStart + 1 + declaredLength])`.
 * - Test records (0x01) on 0x54 (Apollo 400): supports both inclusive-of-recType and exclusive-of-recType
 *   declaredLength variants verified strictly against terminator + exact checksum.
 */
function sliceBoundedApolloFrame(
  bytes: Uint8Array,
  startByte: number,
  payloadStart: number,
  recType: number,
  declaredLength: number,
  declaredChecksum: number,
): FramedPayload | null {
  if (declaredLength < 2) return null;

  if (recType === REC_TYPE_MACHINE_INFO || recType === REC_TYPE_END) {
    const endOffset = payloadStart + declaredLength;
    if (endOffset > bytes.byteLength) return null;
    const rawFrame = bytes.subarray(payloadStart, endOffset);
    const hasTerminator = rawFrame[rawFrame.byteLength - 1] === 0xff;
    return {
      body: hasTerminator ? rawFrame.subarray(1, rawFrame.byteLength - 1) : rawFrame.subarray(1),
      checksumBytes: rawFrame,
      nextOffset: endOffset,
      hasTerminator,
    };
  }

  if (recType === REC_TYPE_TEST) {
    if (startByte === RECORD_START_V1) {
      // Check inclusive framing first when exact checksum + 0xFF terminator match
      const incEnd = payloadStart + declaredLength;
      if (incEnd <= bytes.byteLength && bytes[incEnd - 1] === 0xff) {
        const incSlice = bytes.subarray(payloadStart, incEnd);
        if (sumBytes16(incSlice) === declaredChecksum) {
          return {
            body: incSlice.subarray(1, incSlice.byteLength - 1),
            checksumBytes: incSlice,
            nextOffset: incEnd,
            hasTerminator: true,
          };
        }
      }
    }

    // Standard Apollo 500+/600+ (and Apollo 400 exclusive-of-recType) framing
    const excEnd = payloadStart + 1 + declaredLength;
    if (excEnd <= bytes.byteLength) {
      const excSlice = bytes.subarray(payloadStart + 1, excEnd);
      const hasTerminator = excSlice[excSlice.byteLength - 1] === 0xff;
      return {
        body: hasTerminator ? excSlice.subarray(0, excSlice.byteLength - 1) : excSlice,
        checksumBytes: excSlice,
        nextOffset: excEnd,
        hasTerminator,
      };
    }
    return null;
  }

  // Unknown record type: treat declaredLength conservatively from payloadStart
  const endOffset = payloadStart + declaredLength;
  if (endOffset > bytes.byteLength) return null;
  const rawFrame = bytes.subarray(payloadStart, endOffset);
  return {
    body: rawFrame.subarray(1),
    checksumBytes: rawFrame,
    nextOffset: endOffset,
    hasTerminator: rawFrame[rawFrame.byteLength - 1] === 0xff,
  };
}

/**
 * Clean-room parser for Seaward Apollo 400 / 500 / 500+ / 600 / 600+ binary .sss streams.
 * Enforces bounded per-record framing, exact checksums, and strict integrity by default.
 */
export function parseApolloSss(
  bytes: Uint8Array,
  filename = 'TestResults.sss',
  options?: ParseOptions,
): ParsedBatch {
  const opts = resolveParseOptions(options, filename);
  enforceInputLimit(bytes, opts, filename);

  const diagnostics: Diagnostic[] = [];
  const records: ParsedRecord[] = [];
  let instrumentModel: string | undefined;
  let instrumentSerial: string | undefined;
  let recovered = false;
  let sawEndRecord = false;

  if (bytes.byteLength < 8) {
    const msg = `Apollo SSS file is too short (${bytes.byteLength} bytes).`;
    if (opts.mode === 'strict') {
      throw new PatParseError('TRUNCATED_FILE', msg, { filename, offset: 0 });
    }
    diagnostics.push({ severity: 'error', code: 'APOLLO_TRUNCATED', message: msg, offset: 0 });
    return {
      filename,
      sourceFormat: 'SEAWARD_SSS_APOLLO',
      records: [],
      photos: [],
      integrity: { status: 'CORRUPT', mode: opts.mode },
      diagnostics,
      warnings: collectWarnings(diagnostics),
    };
  }

  let offset = 0;

  const handleFatalOrRecover = (
    code: 'CORRUPT_HEADER' | 'TRUNCATED_FILE' | 'INTEGRITY_ERROR',
    diagCode: string,
    message: string,
    atOffset: number,
  ): void => {
    if (opts.mode === 'strict') {
      throw new PatParseError(code, message, { filename, offset: atOffset });
    }
    diagnostics.push({
      severity: 'error',
      code: diagCode,
      message,
      offset: atOffset,
    });
    recovered = true;
  };

  while (offset < bytes.byteLength) {
    if (bytes.byteLength - offset < 8) {
      handleFatalOrRecover(
        'TRUNCATED_FILE',
        'APOLLO_TRAILING_BYTES',
        `Truncated Apollo SSS frame header (${bytes.byteLength - offset} trailing bytes) at offset ${offset}.`,
        offset,
      );
      break;
    }

    const startByte = bytes[offset];
    if (startByte !== RECORD_START_V1 && startByte !== RECORD_START_V2) {
      handleFatalOrRecover(
        'CORRUPT_HEADER',
        'APOLLO_BAD_MARKER',
        `Unexpected Apollo SSS start marker 0x${startByte.toString(16)} at offset ${offset}.`,
        offset,
      );
      break;
    }

    const headerView = new DataView(bytes.buffer, bytes.byteOffset + offset, 7);
    const declaredLength = headerView.getUint16(1, true);
    const declaredChecksum = headerView.getUint16(3, true);
    const reserved = headerView.getUint16(5, true);

    const reservedNonZero = reserved !== 0;
    if (reservedNonZero) {
      handleFatalOrRecover(
        'CORRUPT_HEADER',
        'APOLLO_NONZERO_RESERVED',
        `Non-zero reserved Apollo header word 0x${reserved.toString(16)} at offset ${offset + 5}.`,
        offset + 5,
      );
    }

    const payloadStart = offset + 7;
    const recType = bytes[payloadStart];

    const frame = sliceBoundedApolloFrame(
      bytes,
      startByte,
      payloadStart,
      recType,
      declaredLength,
      declaredChecksum,
    );

    if (!frame) {
      handleFatalOrRecover(
        'TRUNCATED_FILE',
        'APOLLO_INVALID_LENGTH',
        `Invalid or truncated Apollo frame length (${declaredLength}) for record type 0x${recType.toString(16)} at offset ${offset}.`,
        offset,
      );
      break;
    }

    if (!frame.hasTerminator) {
      handleFatalOrRecover(
        'INTEGRITY_ERROR',
        'APOLLO_MISSING_TERMINATOR',
        `Apollo frame at offset ${offset} (type 0x${recType.toString(16)}) does not end with 0xFF terminator.`,
        frame.nextOffset - 1,
      );
      offset = frame.nextOffset;
      continue;
    }

    const actualChecksum = sumBytes16(frame.checksumBytes);
    const checksumValid = actualChecksum === declaredChecksum;
    if (!checksumValid) {
      handleFatalOrRecover(
        'INTEGRITY_ERROR',
        'APOLLO_CHECKSUM_MISMATCH',
        `Apollo checksum mismatch on record type 0x${recType.toString(16)} at offset ${offset}: expected 0x${declaredChecksum.toString(16)}, computed 0x${actualChecksum.toString(16)}.`,
        offset,
      );
      if (recType !== REC_TYPE_TEST) {
        offset = frame.nextOffset;
        continue;
      }
    }

    if (recType === REC_TYPE_MACHINE_INFO) {
      const mr = new BinaryReader(frame.body, filename);
      if (mr.remaining < 40) {
        handleFatalOrRecover(
          'CORRUPT_HEADER',
          'APOLLO_SHORT_MACHINE_INFO',
          `Apollo machine_info frame at offset ${offset} is too short (${mr.remaining} bytes).`,
          offset,
        );
      } else {
        instrumentModel = mr.readFixedString(20) || undefined;
        instrumentSerial = mr.readFixedString(20) || undefined;
      }
      offset = frame.nextOffset;
      continue;
    }

    if (recType === REC_TYPE_END) {
      sawEndRecord = true;
      offset = frame.nextOffset;
      if (offset < bytes.byteLength) {
        handleFatalOrRecover(
          'INTEGRITY_ERROR',
          'APOLLO_DATA_AFTER_END',
          `Unexpected ${bytes.byteLength - offset} trailing byte(s) after Apollo END record at offset ${offset}.`,
          offset,
        );
      }
      break;
    }

    if (recType !== REC_TYPE_TEST) {
      const msg = `Unknown Apollo record type 0x${recType.toString(16)} (len ${declaredLength}) at offset ${offset}.`;
      if (opts.mode === 'strict') {
        throw new PatParseError('CORRUPT_HEADER', msg, { filename, offset });
      }
      diagnostics.push({
        severity: 'warning',
        code: 'APOLLO_UNKNOWN_RECORD_TYPE',
        message: msg,
        offset,
      });
      recovered = true;
      offset = frame.nextOffset;
      continue;
    }

    if (records.length >= opts.maxRecords) {
      throw new PatParseError(
        'LIMIT_EXCEEDED',
        `Apollo SSS exceeds maximum record count (${opts.maxRecords}).`,
        { filename, offset },
      );
    }

    if (declaredLength < MIN_APOLLO_TEST_BODY_BYTES) {
      handleFatalOrRecover(
        'CORRUPT_HEADER',
        'APOLLO_SHORT_TEST_FRAME',
        `Apollo test frame at offset ${offset} is shorter than minimum test record layout (${declaredLength} < ${MIN_APOLLO_TEST_BODY_BYTES}).`,
        offset,
      );
      offset = frame.nextOffset;
      continue;
    }

    // Strictly bounded sub-reader for this single test frame — CANNOT cross into next record!
    const fr = new BinaryReader(frame.body, filename);
    const recordDiagnostics: Diagnostic[] = [];
    let recordCorrupt = !checksumValid || reservedNonZero;
    if (!checksumValid) {
      recordDiagnostics.push({
        severity: 'error',
        code: 'APOLLO_CHECKSUM_MISMATCH',
        message: `Checksum mismatch on test frame at offset ${offset}.`,
        recordIndex: records.length,
        offset,
      });
    }
    if (reservedNonZero) {
      recordDiagnostics.push({
        severity: 'error',
        code: 'APOLLO_NONZERO_RESERVED',
        message: `Non-zero reserved Apollo header word 0x${reserved.toString(16)} on test frame at offset ${offset}.`,
        recordIndex: records.length,
        offset: offset + 5,
      });
    }

    try {
      const overallFlags = decodeResultFlags(fr.readUint8());
      const meterReportedOutcome = flagsToOutcome(overallFlags);
      const assetCode = fr.readFixedString(16) || `ASSET-${records.length + 1}`;
      fr.skip(64); // 48B padding + 16B UUID
      const venue = fr.readFixedString(16) || undefined;
      const locationName = fr.readFixedString(16) || undefined;

      const hour = fr.readUint8();
      const minute = fr.readUint8();
      const second = fr.readUint8();
      const day = fr.readUint8();
      const month = fr.readUint8();
      const year = fr.readUint16LE();
      const rawTestDate = formatRawBinaryDate(year, month, day, hour, minute, second);
      const testDate = buildValidatedIsoDate(year, month, day, hour, minute, second);
      if (!testDate) {
        recordDiagnostics.push({
          severity: 'warning',
          code: 'INVALID_DATE',
          message: `Invalid Apollo timestamp "${rawTestDate}" on asset "${assetCode}".`,
          recordIndex: records.length,
          assetCode,
          offset,
        });
      }

      const testerName = fr.readFixedString(16) || undefined;
      const commentsRaw = fr.readFixedString(128).replace(/\s+/g, ' ').trim();

      const sep02 = fr.readUint8();
      if (sep02 !== 0x02) {
        const msg = `Expected 0x02 separator for asset "${assetCode}", got 0x${sep02.toString(16)}.`;
        if (opts.mode === 'strict') {
          throw new PatParseError('CORRUPT_HEADER', msg, { filename, offset });
        }
        recordCorrupt = true;
        recovered = true;
        recordDiagnostics.push({
          severity: 'error',
          code: 'APOLLO_BAD_SEPARATOR',
          message: msg,
          recordIndex: records.length,
          assetCode,
          offset,
        });
      }

      const rawFullRetest = fr.readUint8();
      const fullRetestMonths = rawFullRetest > 0 ? rawFullRetest : undefined;
      const rawTestType = fr.readFixedString(30) || undefined;
      const rawVisualRetest = fr.readUint8();
      const visualRetestMonths = rawVisualRetest > 0 ? rawVisualRetest : undefined;
      fr.skip(15);

      const rawFields: Record<string, string> = {};

      // Apollo 500+/600+ uses uint16 LE configLen (inclusive of 0xFE);
      // Apollo 400 empty config may emit 0x00 followed immediately by 0xFE.
      const cfgPeek0 = fr.readUint8();
      if (cfgPeek0 === 0 && fr.peekUint8() === 0xfe) {
        fr.readUint8();
      } else {
        const cfgPeek1 = fr.readUint8();
        const configLen = cfgPeek0 | (cfgPeek1 << 8);
        if (configLen < 1 || configLen > fr.remaining) {
          const msg = `Invalid Apollo test_config length (${configLen}) on asset "${assetCode}".`;
          if (opts.mode === 'strict') {
            throw new PatParseError('CORRUPT_HEADER', msg, { filename, offset });
          }
          recordCorrupt = true;
          recovered = true;
          recordDiagnostics.push({
            severity: 'error',
            code: 'APOLLO_BAD_CONFIG_LEN',
            message: msg,
            recordIndex: records.length,
            assetCode,
            offset,
          });
        } else {
          const configPayloadLen = configLen - 1;
          if (configPayloadLen > 0) {
            const cfgBytes = fr.readBytes(configPayloadLen);
            rawFields.testConfigHex = bytesToHex(cfgBytes);
          }
          const sepFe = fr.readUint8();
          if (sepFe !== 0xfe) {
            const msg = `Expected 0xFE sub-test marker for asset "${assetCode}", got 0x${sepFe.toString(16)}.`;
            if (opts.mode === 'strict') {
              throw new PatParseError('CORRUPT_HEADER', msg, { filename, offset });
            }
            recordCorrupt = true;
            recovered = true;
            recordDiagnostics.push({
              severity: 'error',
              code: 'APOLLO_BAD_SUBTEST_MARKER',
              message: msg,
              recordIndex: records.length,
              assetCode,
              offset,
            });
          }
        }
      }

      const visualChecks: VisualChecks = createEmptyVisualChecks();
      const customNotes: string[] = [];
      const subTests: SubTestResult[] = [];
      let hasPhysicalTests = false;
      let channel = 1;

      const pushSubTest = (st: SubTestResult) => {
        if (subTests.length >= INTERNAL_LIMITS.maxSubTestsPerRecord) {
          throw new PatParseError(
            'LIMIT_EXCEEDED',
            `Record "${assetCode}" exceeds maximum sub-tests per record (${INTERNAL_LIMITS.maxSubTestsPerRecord}).`,
            { filename, offset },
          );
        }
        subTests.push(st);
      };

      while (fr.remaining > 0) {
        const tag = fr.peekUint8();
        if (tag === undefined) break;

        if (!hasPhysicalTests && tag === 0xfd) {
          if (fr.remaining < 36) {
            const msg = `Truncated Apollo 0xFD visual/info step in asset "${assetCode}".`;
            if (opts.mode === 'strict') {
              throw new PatParseError('TRUNCATED_FILE', msg, { filename, offset });
            }
            recordCorrupt = true;
            recovered = true;
            recordDiagnostics.push({
              severity: 'error',
              code: 'APOLLO_TRUNCATED_SUBTEST',
              message: msg,
              recordIndex: records.length,
              assetCode,
              offset,
            });
            break;
          }
          fr.readUint8();
          const checkName = fr.readFixedString(16);
          const checkUnits = fr.readFixedString(16);
          const rawVal = fr.readUint16LE();
          const flagByte = fr.readUint8();

          if (checkUnits) {
            const decodedVal = decodeSeawardDecimal16(rawVal);
            const fl = decodeResultFlags(flagByte);
            const status: SubTestStatus = fl.fail ? 'FAIL' : fl.pass ? 'PASS' : 'INFO';
            pushSubTest({
              kind: checkName.toLowerCase().includes('volt') ? 'mains_voltage' : 'custom',
              label: checkName || 'Measurement',
              status,
              value: decodedVal,
              units: checkUnits,
              channel,
            });
            if (!checkName.toLowerCase().includes('volt') && checkName) {
              customNotes.push(`${checkName}: ${decodedVal} ${checkUnits}`);
            }
            continue;
          }

          // Strict flag decoding for 0xFD visual step: 0x01=PASS, 0x02=FAIL, anything else=UNKNOWN
          const fl = decodeResultFlags(flagByte);
          const status: SubTestStatus = flagsToSubTestStatus(fl);
          pushSubTest({
            kind: 'visual',
            label: checkName || 'Visual check',
            status,
          });

          const checkVal = status === 'PASS' ? 'PASS' : status === 'FAIL' ? 'FAIL' : 'UNKNOWN';
          const lower = checkName.toLowerCase();
          if (lower.includes('plug')) visualChecks.plug = checkVal;
          else if (lower.includes('flex') || lower.includes('cable') || lower.includes('lead'))
            visualChecks.flexCable = checkVal;
          else if (lower.includes('socket')) visualChecks.socketOutlet = checkVal;
          else if (lower.includes('env')) visualChecks.environment = checkVal;
          else if (lower.includes('body') || lower.includes('case') || lower.includes('enclos'))
            visualChecks.bodyEnclosure = checkVal;
          continue;
        }

        hasPhysicalTests = true;
        const physType = fr.readUint8();
        switch (physType) {
          case PHYS_EARTH:
          case PHYS_IEC:
          case PHYS_P2P: {
            const ohms = decodeSeawardDecimal16(fr.readUint16LE());
            const fl = decodeResultFlags(fr.readUint8());
            const kind =
              physType === PHYS_IEC
                ? 'iec_lead'
                : physType === PHYS_P2P
                  ? 'point_to_point'
                  : 'earth_continuity';
            pushSubTest({
              kind,
              label:
                physType === PHYS_IEC
                  ? 'IEC Earth Continuity'
                  : physType === PHYS_P2P
                    ? 'Point-to-Point Continuity'
                    : 'Earth Continuity',
              status: flagsToSubTestStatus(fl),
              value: ohms,
              units: 'Ω',
              comparator: fl.greaterThan ? '>' : fl.lessThan ? '<' : undefined,
              channel,
            });
            break;
          }
          case PHYS_INSULATION: {
            const voltage = decodeSeawardDecimal16(fr.readUint16LE());
            const mohms = decodeSeawardDecimal16(fr.readUint16LE());
            const fl = decodeResultFlags(fr.readUint8());
            pushSubTest({
              kind: 'insulation',
              label: 'Insulation Resistance',
              status: flagsToSubTestStatus(fl),
              value: mohms,
              units: 'MΩ',
              comparator: fl.greaterThan ? '>' : fl.lessThan ? '<' : undefined,
              testVoltageV: voltage > 0 ? Math.round(voltage) : undefined,
              channel,
            });
            break;
          }
          case PHYS_SUB_LEAK: {
            const ma = decodeSeawardDecimal16(fr.readUint16LE());
            const fl = decodeResultFlags(fr.readUint8());
            pushSubTest({
              kind: 'substitute_leakage',
              label: 'Substitute Leakage',
              status: flagsToSubTestStatus(fl),
              value: ma,
              units: 'mA',
              comparator: fl.greaterThan ? '>' : fl.lessThan ? '<' : undefined,
              channel,
            });
            break;
          }
          case PHYS_POLARITY: {
            const fl = decodeResultFlags(fr.readUint8());
            pushSubTest({
              kind: 'polarity',
              label: 'Lead Polarity',
              status: flagsToSubTestStatus(fl),
              channel,
            });
            break;
          }
          case PHYS_MAINS_V: {
            const volts = decodeSeawardDecimal16(fr.readUint16LE());
            const fl = decodeResultFlags(fr.readUint8());
            pushSubTest({
              kind: 'mains_voltage',
              label: 'Mains Voltage',
              status: flagsToSubTestStatus(fl),
              value: volts,
              units: 'V',
              comparator: fl.greaterThan ? '>' : fl.lessThan ? '<' : undefined,
              channel,
            });
            break;
          }
          case PHYS_TOUCH_OR_LEAK: {
            const loadMa = decodeSeawardDecimal16(fr.readUint16LE());
            fr.readUint16LE(); // reserved
            const leakMa = decodeSeawardDecimal16(fr.readUint16LE());
            const fl = decodeResultFlags(fr.readUint8());
            const status = flagsToSubTestStatus(fl);
            const inferredCls = classifyEquipment(rawTestType, subTests);
            if (loadMa > 0) {
              pushSubTest({
                kind: 'current',
                label: 'Load Current',
                status: 'INFO',
                value: Number((loadMa / 1000).toFixed(3)),
                rawValue: String(loadMa),
                units: 'A',
                rawUnits: 'mA',
                channel,
              });
            }
            if (inferredCls === 'CLASS_II' || inferredCls === 'CLASS_II_FE') {
              pushSubTest({
                kind: 'touch_current',
                label: 'Touch Current',
                status,
                value: leakMa,
                units: 'mA',
                comparator: fl.greaterThan ? '>' : fl.lessThan ? '<' : undefined,
                channel,
              });
            } else if (inferredCls === 'CLASS_I' || inferredCls === 'LEAD') {
              pushSubTest({
                kind: 'protective_conductor_current',
                label: 'Protective Conductor Current',
                status,
                value: leakMa,
                units: 'mA',
                comparator: fl.greaterThan ? '>' : fl.lessThan ? '<' : undefined,
                channel,
              });
            } else {
              recordDiagnostics.push({
                severity: 'warning',
                code: 'APOLLO_AMBIGUOUS_LEAKAGE',
                message: `Apollo 0x96 leakage reading (${leakMa} mA) on asset "${assetCode}" could not be attributed to PE or Touch current because equipment class is UNKNOWN.`,
                recordIndex: records.length,
                assetCode,
                offset,
              });
              pushSubTest({
                kind: 'custom',
                label: 'Leakage Current (unspecified type)',
                status,
                value: leakMa,
                units: 'mA',
                comparator: fl.greaterThan ? '>' : fl.lessThan ? '<' : undefined,
                channel,
              });
            }
            break;
          }
          case PHYS_RCD: {
            const testMa = decodeSeawardDecimal16(fr.readUint16LE());
            const phaseAngleDeg = decodeSeawardDecimal16(fr.readUint16LE());
            const tripMs = decodeSeawardDecimal16(fr.readUint16LE());
            const fl = decodeResultFlags(fr.readUint8());
            pushSubTest({
              kind: 'rcd',
              label: 'RCD Trip Time',
              status: flagsToSubTestStatus(fl),
              value: tripMs,
              units: 'ms',
              comparator: fl.greaterThan ? '>' : fl.lessThan ? '<' : undefined,
              testCurrentMa: testMa,
              phaseAngleDeg,
              channel,
            });
            break;
          }
          case PHYS_PROMPT_STEP: {
            const promptText = fr.readFixedString(86);
            const fl = decodeResultFlags(fr.readUint8());
            const status = flagsToSubTestStatus(fl);
            pushSubTest({
              kind: 'prompt',
              label: promptText || 'Sequence Step',
              status,
              channel,
            });
            channel += 1;
            if (status === 'FAIL' && promptText) {
              customNotes.push(`${promptText}: Fail`);
            }
            break;
          }
          case PHYS_STRING: {
            const strVal = fr.readFixedString(34);
            const fl = decodeResultFlags(fr.readUint8());
            pushSubTest({
              kind: 'custom',
              label: strVal || 'Custom Test',
              status: flagsToSubTestStatus(fl),
              channel,
            });
            if (strVal) customNotes.push(strVal);
            break;
          }
          default: {
            const msg = `Unknown Apollo physical test tag 0x${physType.toString(16)} in asset "${assetCode}" at frame offset ${fr.offset - 1}.`;
            if (opts.mode === 'strict') {
              throw new PatParseError('CORRUPT_HEADER', msg, {
                filename,
                offset: offset + 8 + fr.offset - 1,
              });
            }
            recordCorrupt = true;
            recovered = true;
            recordDiagnostics.push({
              severity: 'error',
              code: 'APOLLO_UNKNOWN_PHYSICAL_TAG',
              message: msg,
              recordIndex: records.length,
              assetCode,
              offset: offset + 8 + fr.offset - 1,
            });
            // Safe bounded drain: stops at end of THIS frame only; next outer record is untouched!
            fr.skip(fr.remaining);
            break;
          }
        }
      }

      const parsedMeta = parseCommentMetadata(commentsRaw);
      const mergedComments = [parsedMeta.notes, ...customNotes].filter(Boolean).join(' · ');

      const rec = finalizeRecord(
        {
          assetCode,
          siteName: venue,
          locationName,
          description: parsedMeta.description,
          make: parsedMeta.make,
          model: parsedMeta.model,
          serialNumber: parsedMeta.serialNumber,
          rawClassText: rawTestType,
          fuseRatingAmps: parsedMeta.fuseRatingAmps,
          testDate,
          rawTestDate,
          testerName,
          instrumentModel,
          instrumentSerial,
          visualChecks,
          meterReportedOutcome,
          subTests,
          rawFields: Object.keys(rawFields).length > 0 ? rawFields : undefined,
          comments: mergedComments,
          retestMonths: fullRetestMonths,
          visualRetestMonths,
          rawTestType,
          diagnostics: recordDiagnostics,
          corrupt: recordCorrupt,
        },
        records.length,
      );

      for (const d of rec.integrity.diagnostics) diagnostics.push(d);
      records.push(rec);
    } catch (err) {
      if (err instanceof PatParseError && (opts.mode === 'strict' || err.code === 'LIMIT_EXCEEDED')) {
        throw err;
      }
      recovered = true;
      diagnostics.push({
        severity: 'error',
        code: 'APOLLO_RECORD_ERROR',
        message: err instanceof Error ? err.message : String(err),
        recordIndex: records.length,
        offset,
      });
    }

    offset = frame.nextOffset;
  }

  if (!sawEndRecord && records.length > 0) {
    diagnostics.push({
      severity: 'info',
      code: 'APOLLO_NO_END_RECORD',
      message: 'Apollo SSS stream ended without an explicit 0xAA end-of-file record.',
    });
  }

  const hasCorruptRecord = records.some((r) => r.integrity.status === 'CORRUPT');
  const batchStatus = recovered ? 'RECOVERED' : hasCorruptRecord ? 'CORRUPT' : 'OK';

  return {
    filename,
    sourceFormat: 'SEAWARD_SSS_APOLLO',
    instrumentModel,
    instrumentSerial,
    records,
    photos: [],
    integrity: { status: batchStatus, mode: opts.mode },
    diagnostics,
    warnings: collectWarnings(diagnostics),
  };
}

function parseCommentMetadata(commentsRaw: string): {
  description?: string;
  make?: string;
  model?: string;
  serialNumber?: string;
  fuseRatingAmps?: number;
  notes: string;
} {
  if (!commentsRaw) {
    return { notes: '' };
  }

  const segments = commentsRaw
    .split('|')
    .map((s) => s.trim())
    .filter(Boolean);

  let description: string | undefined;
  let make: string | undefined;
  let model: string | undefined;
  let serialNumber: string | undefined;
  let fuseRatingAmps: number | undefined;
  const leftover: string[] = [];

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const snMatch = seg.match(/^SN\s*[:=]\s*(.+)$/i);
    if (snMatch) {
      serialNumber = snMatch[1].trim();
      continue;
    }
    const fuseMatch = seg.match(/^FUSE\s*[:=]\s*(\d+(?:\.\d+)?)\s*A?$/i);
    if (fuseMatch) {
      fuseRatingAmps = Number(fuseMatch[1]);
      continue;
    }
    if (i === 0 && segments.length >= 2) {
      description = seg;
      continue;
    }
    if (i === 1 && segments.length >= 2 && !make) {
      const tokens = seg.split(/\s+/);
      make = tokens[0] ?? undefined;
      model = tokens.slice(1).join(' ') || undefined;
      continue;
    }
    leftover.push(seg);
  }

  return {
    description: description || (segments.length === 1 ? segments[0] : undefined),
    make,
    model,
    serialNumber,
    fuseRatingAmps,
    notes: leftover.join(' · '),
  };
}
