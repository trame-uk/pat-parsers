import {
  BinaryReader,
  decodeSeawardDecimal16,
  sumBytes16,
} from '../binary.js';
import { buildValidatedIsoDate, formatRawBinaryDate } from '../date.js';
import { PatParseError } from '../errors.js';
import { enforceInputLimit, INTERNAL_LIMITS, resolveParseOptions } from '../limits.js';
import {
  collectWarnings,
  createEmptyVisualChecks,
  finalizeRecord,
  mergeMeterOutcome,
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

const LEGACY_FIELD_MAPPINGS: Record<number, string> = {
  0: 'Notes',
  1: 'Asset Description',
  2: 'Asset Group',
  3: 'Make',
  4: 'Model',
  5: 'Serial No.',
};

/**
 * Legacy Seaward SSS v2 earth test current enum codes (0xF2 byte 1).
 * Unknown codes are retained via `rawCurrentCode` without assuming 200 mA.
 */
const LEGACY_EARTH_CURRENT_MA: Record<number, number> = {
  0: 200,
  1: 10_000,
  2: 25_000,
};

const VALID_LEGACY_FIRST_TAGS = new Set<number>([
  0x01, 0x02, 0x10, 0x11, 0x12, 0xe0, 0xe1, 0xfb, 0xfe,
]);

export function isLegacySss(bytes: Uint8Array, filename = ''): boolean {
  if (bytes.byteLength < 8) return false;
  // Do not shadow Apollo streams (0x54/0x55 with bytes[5..6] === 0)
  if ((bytes[0] === 0x54 || bytes[0] === 0x55) && bytes[5] === 0 && bytes[6] === 0) {
    return false;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const payloadLen = view.getUint16(0, false);
  const nulls = view.getUint16(2, false);
  const declaredChecksum = view.getUint16(4, false);
  if (payloadLen < 2 || payloadLen + 6 > bytes.byteLength) {
    return false;
  }
  const firstTag = bytes[6];
  if (!VALID_LEGACY_FIRST_TAGS.has(firstTag)) {
    return false;
  }
  const actualChecksum = sumBytes16(bytes.subarray(6, 6 + payloadLen));
  if (nulls === 0 && actualChecksum === declaredChecksum) {
    return true;
  }
  // Allow damaged first-frame .sss files (checksum or protocol word corruption) to route into
  // parseLegacySss so strict mode reports CORRUPT_HEADER/INTEGRITY_ERROR and recover mode can salvage.
  return filename.toLowerCase().endsWith('.sss');
}

/**
 * Clean-room parser for legacy Seaward PrimeTest 300/350, Europa, and Supernova
 * big-endian binary .sss files (v1 & v2 sub-record encodings).
 */
export function parseLegacySss(
  bytes: Uint8Array,
  filename = 'legacy.sss',
  options?: ParseOptions,
): ParsedBatch {
  const opts = resolveParseOptions(options, filename);
  enforceInputLimit(bytes, opts, filename);

  const reader = new BinaryReader(bytes, filename);
  const diagnostics: Diagnostic[] = [];
  const records: ParsedRecord[] = [];
  let instrumentSerial: string | undefined;
  let instrumentModel: string | undefined;
  let recovered = false;

  if (bytes.byteLength < 6) {
    const msg = `Legacy SSS file is too short (${bytes.byteLength} bytes).`;
    if (opts.mode === 'strict') {
      throw new PatParseError('TRUNCATED_FILE', msg, { filename, offset: 0 });
    }
    diagnostics.push({ severity: 'error', code: 'LEGACY_TRUNCATED', message: msg, offset: 0 });
    return {
      filename,
      sourceFormat: 'SEAWARD_SSS_LEGACY',
      records: [],
      photos: [],
      integrity: { status: 'CORRUPT', mode: opts.mode },
      diagnostics,
      warnings: collectWarnings(diagnostics),
    };
  }

  while (reader.remaining > 0) {
    if (reader.remaining < 6) {
      const msg = `Legacy SSS has ${reader.remaining} unexpected trailing byte(s) at offset ${reader.offset}.`;
      if (opts.mode === 'strict') {
        throw new PatParseError('INTEGRITY_ERROR', msg, { filename, offset: reader.offset });
      }
      diagnostics.push({
        severity: 'error',
        code: 'LEGACY_TRAILING_BYTES',
        message: msg,
        offset: reader.offset,
      });
      recovered = true;
      break;
    }

    if (records.length >= opts.maxRecords) {
      throw new PatParseError(
        'LIMIT_EXCEEDED',
        `Legacy SSS exceeds maximum record count (${opts.maxRecords}).`,
        { filename, offset: reader.offset },
      );
    }

    const frameOffset = reader.offset;
    const payloadLen = reader.readUint16BE();
    const protocolWord = reader.readUint16BE();
    const declaredChecksum = reader.readUint16BE();

    const protocolWordInvalid = protocolWord !== 0;
    if (protocolWordInvalid) {
      const msg = `Unexpected non-zero legacy SSS header word 0x${protocolWord.toString(16)} at offset ${frameOffset + 2}.`;
      if (opts.mode === 'strict') {
        throw new PatParseError('CORRUPT_HEADER', msg, { filename, offset: frameOffset + 2 });
      }
      diagnostics.push({
        severity: 'error',
        code: 'LEGACY_NONZERO_HEADER',
        message: msg,
        offset: frameOffset + 2,
      });
      recovered = true;
    }

    if (payloadLen === 0 || payloadLen > reader.remaining) {
      const msg = `Invalid legacy SSS payload length (${payloadLen}) at offset ${frameOffset} (${reader.remaining} bytes remaining).`;
      if (opts.mode === 'strict') {
        throw new PatParseError('TRUNCATED_FILE', msg, { filename, offset: frameOffset });
      }
      diagnostics.push({
        severity: 'error',
        code: 'LEGACY_INVALID_LENGTH',
        message: msg,
        offset: frameOffset,
      });
      recovered = true;
      break;
    }

    const payload = reader.readBytes(payloadLen);
    const actualChecksum = sumBytes16(payload);
    const checksumValid = actualChecksum === declaredChecksum;
    if (!checksumValid) {
      const msg = `Legacy SSS checksum mismatch at offset ${frameOffset} (expected 0x${declaredChecksum.toString(16)}, got 0x${actualChecksum.toString(16)}).`;
      if (opts.mode === 'strict') {
        throw new PatParseError('INTEGRITY_ERROR', msg, { filename, offset: frameOffset });
      }
      diagnostics.push({
        severity: 'error',
        code: 'LEGACY_CHECKSUM_MISMATCH',
        message: msg,
        offset: frameOffset,
      });
      recovered = true;
    }

    const pr = new BinaryReader(payload, filename);
    const recordDiagnostics: Diagnostic[] = [];
    let recordCorrupt = !checksumValid || protocolWordInvalid;
    if (!checksumValid) {
      recordDiagnostics.push({
        severity: 'error',
        code: 'LEGACY_CHECKSUM_MISMATCH',
        message: `Checksum mismatch on legacy SSS record at offset ${frameOffset}.`,
        recordIndex: records.length,
        offset: frameOffset,
      });
    }
    if (protocolWordInvalid) {
      recordDiagnostics.push({
        severity: 'error',
        code: 'LEGACY_NONZERO_HEADER',
        message: `Non-zero legacy SSS header word 0x${protocolWord.toString(16)} on record at offset ${frameOffset}.`,
        recordIndex: records.length,
        offset: frameOffset + 2,
      });
    }

    let version: 1 | 2 = 1;
    let sawHeader = false;
    let sawTerminator = false;
    let assetCode: string | undefined;
    let testDate: string | undefined;
    let rawTestDate: string | undefined;
    let siteName: string | undefined;
    let locationName: string | undefined;
    let testerName: string | undefined;
    let testCode1 = '';
    let testCode2 = '';
    let meterReportedOutcome: TestOutcome | undefined;
    let retestMonths: number | undefined;

    const subTests: SubTestResult[] = [];
    const visualChecks: VisualChecks = createEmptyVisualChecks();

    let lineMappings: [number, number, number, number] = [1, 3, 4, 0];
    let userLines: [string, string, string, string] = ['', '', '', ''];

    const pushSubTest = (st: SubTestResult) => {
      if (subTests.length >= INTERNAL_LIMITS.maxSubTestsPerRecord) {
        throw new PatParseError(
          'LIMIT_EXCEEDED',
          `Legacy SSS record exceeds maximum sub-tests per record (${INTERNAL_LIMITS.maxSubTestsPerRecord}).`,
          { filename, offset: frameOffset },
        );
      }
      subTests.push(st);
    };

    try {
      while (pr.remaining > 0) {
        const tag = pr.readUint8();
        if (tag === 0xff) {
          sawTerminator = true;
          break;
        }

        if (tag === 0x11 || tag === 0x12) version = 2;

        switch (tag) {
          case 0x01:
          case 0x02:
          case 0x11:
          case 0x12: {
            sawHeader = true;
            const visualStatus: SubTestStatus = tag === 0x02 || tag === 0x12 ? 'FAIL' : 'PASS';
            visualChecks.bodyEnclosure = visualStatus;
            pushSubTest({
              kind: 'visual',
              label: 'Visual Inspection',
              status: visualStatus,
            });
            assetCode = pr.readFixedString(16) || undefined;
            const hour = pr.readUint8();
            const minute = pr.readUint8();
            const day = pr.readUint8();
            const month = pr.readUint8();
            const year = pr.readUint16BE();
            rawTestDate = formatRawBinaryDate(year, month, day, hour, minute, 0);
            testDate = buildValidatedIsoDate(year, month, day, hour, minute, 0);
            if (!testDate) {
              recordDiagnostics.push({
                severity: 'warning',
                code: 'INVALID_DATE',
                message: `Invalid legacy SSS timestamp "${rawTestDate}" on asset "${assetCode ?? '?'}".`,
                recordIndex: records.length,
                assetCode,
                offset: frameOffset,
              });
            }
            siteName = pr.readFixedString(16) || undefined;
            locationName = pr.readFixedString(16) || undefined;
            testerName = pr.readFixedString(11) || undefined;
            testCode1 = pr.readFixedString(10);
            testCode2 = pr.readFixedString(11);
            break;
          }
          case 0x10:
            // Record-start marker in some legacy streams; carries no test evidence by itself
            break;
          case 0xe0:
            lineMappings = [pr.readUint8(), pr.readUint8(), pr.readUint8(), pr.readUint8()];
            break;
          case 0xe1: {
            pr.skip(2);
            const rawMonths = pr.readUint8();
            if (rawMonths > 0) retestMonths = rawMonths;
            break;
          }
          case 0xf0:
          case 0xf1:
            meterReportedOutcome = mergeMeterOutcome(
              meterReportedOutcome,
              tag === 0xf0 ? 'PASS' : 'FAIL',
              (code, message) => {
                recordDiagnostics.push({
                  severity: 'warning',
                  code,
                  message,
                  recordIndex: records.length,
                  assetCode,
                  offset: frameOffset,
                });
              },
            );
            break;
          case 0xf2: {
            let rawCurrentCode: number | undefined;
            let currentMa: number | undefined;
            let status: SubTestStatus = 'INFO';
            if (version === 2) {
              rawCurrentCode = pr.readUint8();
              currentMa = LEGACY_EARTH_CURRENT_MA[rawCurrentCode];
              const flag = pr.readUint8();
              status = flag === 1 ? 'PASS' : flag === 0 ? 'FAIL' : 'UNKNOWN';
            }
            const ohms = decodeSeawardDecimal16(pr.readUint16BE());
            pushSubTest({
              kind: 'earth_continuity',
              label: 'Earth Continuity',
              status,
              value: ohms,
              rawValue: String(ohms),
              units: 'Ω',
              testCurrentMa: currentMa,
              rawCurrentCode,
            });
            break;
          }
          case 0xf3: {
            let status: SubTestStatus = 'INFO';
            if (version === 2) {
              const flag = pr.readUint8();
              status = flag === 1 ? 'PASS' : flag === 0 ? 'FAIL' : 'UNKNOWN';
            }
            const mohms = decodeSeawardDecimal16(pr.readUint16BE());
            pushSubTest({
              kind: 'insulation',
              label: 'Insulation Resistance',
              status,
              value: mohms,
              rawValue: String(mohms),
              units: 'MΩ',
              comparator: mohms >= 99.99 ? '>' : undefined,
            });
            break;
          }
          case 0xf4: {
            let status: SubTestStatus = 'INFO';
            if (version === 2) {
              const flag = pr.readUint8();
              status = flag === 1 ? 'PASS' : flag === 0 ? 'FAIL' : 'UNKNOWN';
            }
            const ma = decodeSeawardDecimal16(pr.readUint16BE());
            pushSubTest({
              kind: 'substitute_leakage',
              label: 'Substitute Leakage',
              status,
              value: ma,
              rawValue: String(ma),
              units: 'mA',
            });
            break;
          }
          case 0xf5:
          case 0xf7: {
            let status: SubTestStatus = 'INFO';
            if (version === 2) {
              const flag = pr.readUint8();
              status = flag === 1 ? 'PASS' : flag === 0 ? 'FAIL' : 'UNKNOWN';
            }
            const ma = decodeSeawardDecimal16(pr.readUint16BE());
            pushSubTest({
              kind: 'touch_current',
              label: tag === 0xf5 ? 'Flash / Touch Leakage' : 'Touch Leakage',
              status,
              value: ma,
              rawValue: String(ma),
              units: 'mA',
            });
            break;
          }
          case 0xf6: {
            let status: SubTestStatus = 'INFO';
            if (version === 2) {
              const flag = pr.readUint8();
              status = flag === 0 ? 'FAIL' : flag === 1 ? 'PASS' : 'UNKNOWN';
            }
            const leakMa = decodeSeawardDecimal16(pr.readUint16BE());
            const loadKva = decodeSeawardDecimal16(pr.readUint16BE());
            pushSubTest({
              kind: 'protective_conductor_current',
              label: 'Load / Leakage Current',
              status,
              value: leakMa,
              rawValue: String(leakMa),
              units: 'mA',
            });
            pushSubTest({
              kind: 'load',
              label: 'Load Power',
              status,
              value: loadKva,
              rawValue: String(loadKva),
              units: 'kVA',
            });
            break;
          }
          case 0xf8: {
            let status: SubTestStatus = 'INFO';
            if (version === 2) {
              const flag = pr.readUint8();
              status = flag === 1 ? 'PASS' : flag === 0 ? 'FAIL' : 'UNKNOWN';
            }
            const ohms = decodeSeawardDecimal16(pr.readUint16BE());
            pushSubTest({
              kind: 'iec_lead',
              label: 'Lead Continuity',
              status,
              value: ohms > 0 ? ohms : undefined,
              rawValue: ohms > 0 ? String(ohms) : undefined,
              units: ohms > 0 ? 'Ω' : undefined,
            });
            break;
          }
          case 0xf9:
            pushSubTest({
              kind: 'polarity',
              label: 'Lead Continuity / Polarity',
              status: 'PASS',
            });
            break;
          case 0xfb:
            userLines = [
              pr.readFixedString(21),
              pr.readFixedString(21),
              pr.readFixedString(21),
              pr.readFixedString(21),
            ];
            break;
          case 0xfe: {
            instrumentSerial = pr.readFixedString(11) || undefined;
            const fw1 = pr.readUint8();
            const fw2 = pr.readUint8();
            const fw3 = pr.readUint8();
            instrumentModel = `Seaward PrimeTest (FW ${fw1}.${fw2}.${fw3})`;
            break;
          }
          default: {
            const msg = `Unknown legacy SSS tag 0x${tag.toString(16)} at offset ${frameOffset + 6 + pr.offset - 1}.`;
            if (opts.mode === 'strict') {
              throw new PatParseError('CORRUPT_HEADER', msg, {
                filename,
                offset: frameOffset + 6 + pr.offset - 1,
              });
            }
            recordCorrupt = true;
            recovered = true;
            recordDiagnostics.push({
              severity: 'error',
              code: 'LEGACY_UNKNOWN_TAG',
              message: msg,
              recordIndex: records.length,
              assetCode,
              offset: frameOffset + 6 + pr.offset - 1,
            });
            pr.skip(pr.remaining);
            break;
          }
        }
      }
    } catch (err) {
      if (err instanceof PatParseError && (opts.mode === 'strict' || err.code === 'LIMIT_EXCEEDED')) {
        throw err;
      }
      recordCorrupt = true;
      recovered = true;
      recordDiagnostics.push({
        severity: 'error',
        code: 'LEGACY_RECORD_ERROR',
        message: err instanceof Error ? err.message : String(err),
        recordIndex: records.length,
        assetCode,
        offset: frameOffset,
      });
    }

    if (!sawTerminator) {
      const msg = `Legacy SSS frame at offset ${frameOffset} ended without 0xFF terminator.`;
      if (opts.mode === 'strict') {
        throw new PatParseError('INTEGRITY_ERROR', msg, { filename, offset: frameOffset });
      }
      recordCorrupt = true;
      recovered = true;
      recordDiagnostics.push({
        severity: 'error',
        code: 'LEGACY_MISSING_TERMINATOR',
        message: msg,
        recordIndex: records.length,
        assetCode,
        offset: frameOffset,
      });
    } else if (pr.remaining > 0) {
      const msg = `Legacy SSS frame at offset ${frameOffset} has ${pr.remaining} unconsumed byte(s) after 0xFF terminator.`;
      if (opts.mode === 'strict') {
        throw new PatParseError('INTEGRITY_ERROR', msg, {
          filename,
          offset: frameOffset + 6 + pr.offset,
        });
      }
      recordCorrupt = true;
      recovered = true;
      recordDiagnostics.push({
        severity: 'error',
        code: 'LEGACY_TRAILING_PAYLOAD_BYTES',
        message: msg,
        recordIndex: records.length,
        assetCode,
        offset: frameOffset + 6 + pr.offset,
      });
    }

    // Require a valid appliance header (0x01/0x02/0x11/0x12) before emitting an appliance record
    if (!sawHeader) {
      const msg = `Legacy SSS frame at offset ${frameOffset} lacks a valid appliance record header (0x01/0x02/0x11/0x12).`;
      if (opts.mode === 'strict') {
        throw new PatParseError('CORRUPT_HEADER', msg, { filename, offset: frameOffset });
      }
      recovered = true;
      diagnostics.push({
        severity: 'error',
        code: 'LEGACY_MISSING_HEADER',
        message: msg,
        offset: frameOffset,
      });
      continue;
    }

    let description: string | undefined;
    let make: string | undefined;
    let model: string | undefined;
    let serialNumber: string | undefined;
    const noteParts: string[] = [];

    for (let i = 0; i < 4; i++) {
      const val = userLines[i];
      if (!val) continue;
      const meaning = LEGACY_FIELD_MAPPINGS[lineMappings[i]] ?? 'Notes';
      if (meaning === 'Asset Description' && !description) description = val;
      else if (meaning === 'Make' && !make) make = val;
      else if (meaning === 'Model' && !model) model = val;
      else if (meaning === 'Serial No.' && !serialNumber) serialNumber = val;
      else noteParts.push(val);
    }

    const rawFields: Record<string, string> = {};
    if (testCode1) rawFields.testCode1 = testCode1;
    if (testCode2) rawFields.testCode2 = testCode2;
    rawFields.legacyVersion = `v${version}`;

    const rec = finalizeRecord(
      {
        assetCode: assetCode || `ASSET-${records.length + 1}`,
        siteName,
        locationName,
        description,
        make,
        model,
        serialNumber,
        rawClassText: [testCode1, description].filter(Boolean).join(' ') || undefined,
        testDate,
        rawTestDate,
        testerName,
        instrumentModel,
        instrumentSerial,
        visualChecks,
        meterReportedOutcome,
        subTests,
        rawFields,
        comments: noteParts.join(' · '),
        retestMonths,
        visualRetestMonths: retestMonths,
        rawTestType: testCode1 || undefined,
        diagnostics: recordDiagnostics,
        corrupt: recordCorrupt,
      },
      records.length,
    );

    for (const d of rec.integrity.diagnostics) diagnostics.push(d);
    records.push(rec);
  }

  const hasCorruptRecord = records.some((r) => r.integrity.status === 'CORRUPT');
  const batchStatus = recovered ? 'RECOVERED' : hasCorruptRecord ? 'CORRUPT' : 'OK';

  return {
    filename,
    sourceFormat: 'SEAWARD_SSS_LEGACY',
    instrumentModel,
    instrumentSerial,
    records,
    photos: [],
    integrity: { status: batchStatus, mode: opts.mode },
    diagnostics,
    warnings: collectWarnings(diagnostics),
  };
}

