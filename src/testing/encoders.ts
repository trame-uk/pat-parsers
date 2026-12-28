import { zlibSync } from 'fflate';
import { createXorshift128, sumBytes16 } from '../binary.js';
import { GAR_MAGIC, GAR_VERSION } from '../seaward/gar.js';
import type {
  EquipmentClass,
  MeasuredReadings,
  SubTestResult,
  TestOutcome,
  VisualChecks,
} from '../types.js';

const textEncoder = new TextEncoder();

export class BinaryWriter {
  private chunks: Uint8Array[] = [];
  private totalLength = 0;

  writeUint8(val: number): void {
    this.push(Uint8Array.of(val & 0xff));
  }

  writeUint16BE(val: number): void {
    const buf = new Uint8Array(2);
    new DataView(buf.buffer).setUint16(0, val & 0xffff, false);
    this.push(buf);
  }

  writeUint16LE(val: number): void {
    const buf = new Uint8Array(2);
    new DataView(buf.buffer).setUint16(0, val & 0xffff, true);
    this.push(buf);
  }

  writeUint32BE(val: number): void {
    const buf = new Uint8Array(4);
    new DataView(buf.buffer).setUint32(0, val >>> 0, false);
    this.push(buf);
  }

  writeUint32LE(val: number): void {
    const buf = new Uint8Array(4);
    new DataView(buf.buffer).setUint32(0, val >>> 0, true);
    this.push(buf);
  }

  writeBytes(bytes: Uint8Array): void {
    this.push(bytes);
  }

  writeZeros(count: number): void {
    this.push(new Uint8Array(count));
  }

  writeFixedString(value: string, len: number): void {
    const buf = new Uint8Array(len);
    const encoded = textEncoder.encode(value);
    buf.set(encoded.subarray(0, Math.min(encoded.length, len)));
    this.push(buf);
  }

  toUint8Array(): Uint8Array {
    const out = new Uint8Array(this.totalLength);
    let offset = 0;
    for (const chunk of this.chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return out;
  }

  private push(chunk: Uint8Array): void {
    this.chunks.push(chunk);
    this.totalLength += chunk.byteLength;
  }
}

/**
 * Encodes a non-negative decimal reading into Seaward's 16-bit decimal float word.
 */
export function encodeSeawardDecimal16(value: number, decimals?: number): number {
  const clamped = Math.max(0, value);
  let exp = decimals !== undefined ? Math.min(3, Math.max(0, decimals)) : 2;
  let sig = Math.round(clamped * 10 ** exp);
  while (sig > 0x3fff && exp > 0) {
    exp -= 1;
    sig = Math.round(clamped * 10 ** exp);
  }
  sig = Math.min(0x3fff, Math.max(0, sig));
  return ((exp & 0x03) << 14) | (sig & 0x3fff);
}

/**
 * Seaward `.gar` archive packer for round-trip tests and synthetic fixtures.
 */
export function packGarArchive(
  entries: Array<{ filename: string; timestamp: number; data: Uint8Array }>,
): Uint8Array {
  const writer = new BinaryWriter();
  writer.writeUint32BE(((GAR_MAGIC << 8) | GAR_VERSION) >>> 0);

  for (const entry of entries) {
    const filenameBytes = textEncoder.encode(entry.filename);
    const zlibBytes = zlibSync(entry.data, { level: 6 });

    const qPayload = new Uint8Array(4 + zlibBytes.byteLength);
    new DataView(qPayload.buffer).setUint32(0, entry.data.byteLength >>> 0, false);
    qPayload.set(zlibBytes, 4);

    const prng = createXorshift128(entry.timestamp >>> 0, entry.data.byteLength >>> 0);
    const obfuscated = new Uint8Array(qPayload.byteLength);
    for (let i = 0; i < qPayload.byteLength; i++) {
      obfuscated[i] = (qPayload[i] + (prng() & 0xff)) & 0xff;
    }

    const blobWriter = new BinaryWriter();
    blobWriter.writeUint16BE(12);
    blobWriter.writeUint16BE(1);
    blobWriter.writeUint32BE(entry.timestamp >>> 0);
    blobWriter.writeUint32BE(entry.data.byteLength >>> 0);
    blobWriter.writeBytes(obfuscated);
    const blob = blobWriter.toUint8Array();

    writer.writeUint32BE(filenameBytes.byteLength);
    writer.writeBytes(filenameBytes);
    writer.writeUint32BE(blob.byteLength);
    writer.writeBytes(blob);
  }

  return writer.toUint8Array();
}

export interface ApolloEncodeRecordInput {
  assetCode: string;
  siteName?: string;
  locationName?: string;
  description?: string;
  make?: string;
  model?: string;
  serialNumber?: string;
  equipmentClass: EquipmentClass;
  fuseRatingAmps?: number;
  testDate?: string;
  testerName?: string;
  visualChecks?: VisualChecks;
  overallOutcome: TestOutcome;
  readings: MeasuredReadings;
  subTests?: SubTestResult[];
  comments?: string;
  retestMonths?: number;
  visualRetestMonths?: number;
  rawTestType?: string;
  /** Optional raw test_config bytes (excluding trailing 0xFE) */
  testConfigBytes?: Uint8Array;
}

function encodeFlags(flags: {
  greaterThan?: boolean;
  lessThan?: boolean;
  fail?: boolean;
  pass?: boolean;
}): number {
  let b = 0;
  if (flags.greaterThan) b |= 0x20;
  if (flags.lessThan) b |= 0x10;
  if (flags.fail) b |= 0x02;
  if (flags.pass) b |= 0x01;
  return b;
}

function classToApolloTestType(cls: EquipmentClass): string {
  switch (cls) {
    case 'CLASS_I':
      return 'Class I Standard';
    case 'CLASS_II':
      return 'Class II Double Insulated';
    case 'CLASS_II_FE':
      return 'Class II FE IT Equipment';
    case 'CLASS_III':
      return 'Class III SELV';
    case 'LEAD':
      return 'IEC / Extension Lead';
    case 'UNKNOWN':
      return '';
  }
}

function packCommentMetadata(
  rec: Pick<
    ApolloEncodeRecordInput,
    'description' | 'make' | 'model' | 'serialNumber' | 'fuseRatingAmps' | 'comments'
  >,
): string {
  const parts: string[] = [];
  if (rec.description) parts.push(rec.description);
  if (rec.make || rec.model) parts.push(`${rec.make ?? ''} ${rec.model ?? ''}`.trim());
  if (rec.serialNumber) parts.push(`SN:${rec.serialNumber}`);
  if (rec.fuseRatingAmps) parts.push(`FUSE:${rec.fuseRatingAmps}A`);
  if (rec.comments) parts.push(rec.comments);
  return parts.filter(Boolean).join(' | ');
}

function encodeApolloSubTest(body: BinaryWriter, st: SubTestResult): void {
  const flags = encodeFlags({
    pass: st.status === 'PASS',
    fail: st.status === 'FAIL',
    greaterThan: st.comparator === '>' || st.comparator === '>=',
    lessThan: st.comparator === '<' || st.comparator === '<=',
  });

  switch (st.kind) {
    case 'earth_continuity':
    case 'iec_lead':
    case 'point_to_point': {
      const tag = st.kind === 'iec_lead' ? 0x16 : st.kind === 'point_to_point' ? 0x18 : 0x11;
      body.writeUint8(tag);
      body.writeUint16LE(encodeSeawardDecimal16(st.value ?? 0, 2));
      body.writeUint8(flags);
      break;
    }
    case 'insulation':
      body.writeUint8(0x20);
      body.writeUint16LE(encodeSeawardDecimal16(st.testVoltageV ?? 500, 0));
      body.writeUint16LE(encodeSeawardDecimal16(st.value ?? 0, 2));
      body.writeUint8(flags);
      break;
    case 'substitute_leakage':
      body.writeUint8(0x83);
      body.writeUint16LE(encodeSeawardDecimal16(st.value ?? 0, 2));
      body.writeUint8(flags);
      break;
    case 'protective_conductor_current':
    case 'touch_current':
      body.writeUint8(0x96);
      body.writeUint16LE(encodeSeawardDecimal16(0, 0));
      body.writeUint16LE(0);
      body.writeUint16LE(encodeSeawardDecimal16(st.value ?? 0, 2));
      body.writeUint8(flags);
      break;
    case 'polarity':
      body.writeUint8(0x91);
      body.writeUint8(flags);
      break;
    case 'mains_voltage':
      body.writeUint8(0x92);
      body.writeUint16LE(encodeSeawardDecimal16(st.value ?? 230, 1));
      body.writeUint8(flags);
      break;
    case 'rcd':
      body.writeUint8(0x9a);
      body.writeUint16LE(encodeSeawardDecimal16(st.testCurrentMa ?? 30, 0));
      body.writeUint16LE(encodeSeawardDecimal16(st.phaseAngleDeg ?? 0, 0));
      body.writeUint16LE(encodeSeawardDecimal16(st.value ?? 0, 1));
      body.writeUint8(flags);
      break;
    case 'prompt':
      body.writeUint8(0xfc);
      body.writeFixedString(st.label, 86);
      body.writeUint8(flags);
      break;
    case 'custom':
      body.writeUint8(0xfd);
      body.writeFixedString(st.label, 34);
      body.writeUint8(flags);
      break;
    default:
      break;
  }
}

function encodeApolloReadingsFallback(body: BinaryWriter, rec: ApolloEncodeRecordInput): void {
  if (rec.readings.earthContinuityOhms !== undefined) {
    body.writeUint8(rec.equipmentClass === 'LEAD' ? 0x16 : 0x11);
    body.writeUint16LE(encodeSeawardDecimal16(rec.readings.earthContinuityOhms, 2));
    body.writeUint8(
      encodeFlags({
        pass: rec.readings.earthContinuityPass !== false,
        fail: rec.readings.earthContinuityPass === false,
      }),
    );
  }
  if (rec.readings.insulationResistanceMohms !== undefined) {
    body.writeUint8(0x20);
    body.writeUint16LE(encodeSeawardDecimal16(rec.readings.insulationVoltageV ?? 500, 0));
    body.writeUint16LE(encodeSeawardDecimal16(rec.readings.insulationResistanceMohms, 2));
    body.writeUint8(
      encodeFlags({
        pass: rec.readings.insulationPass !== false,
        fail: rec.readings.insulationPass === false,
        greaterThan: Boolean(rec.readings.insulationGreaterThan),
      }),
    );
  }
  if (rec.readings.substituteLeakageMa !== undefined) {
    body.writeUint8(0x83);
    body.writeUint16LE(encodeSeawardDecimal16(rec.readings.substituteLeakageMa, 2));
    body.writeUint8(
      encodeFlags({
        pass: rec.readings.leakagePass !== false,
        fail: rec.readings.leakagePass === false,
      }),
    );
  }
  if (
    rec.readings.protectiveConductorCurrentMa !== undefined ||
    rec.readings.touchCurrentMa !== undefined
  ) {
    const leakMa = rec.readings.touchCurrentMa ?? rec.readings.protectiveConductorCurrentMa ?? 0;
    const loadMa = (rec.readings.loadCurrentAmps ?? 0) * 1000;
    body.writeUint8(0x96);
    body.writeUint16LE(encodeSeawardDecimal16(loadMa, 0));
    body.writeUint16LE(0);
    body.writeUint16LE(encodeSeawardDecimal16(leakMa, 2));
    body.writeUint8(
      encodeFlags({
        pass: rec.readings.leakagePass !== false,
        fail: rec.readings.leakagePass === false,
      }),
    );
  }
  if (rec.readings.polarityPass !== undefined) {
    body.writeUint8(0x91);
    body.writeUint8(encodeFlags({ pass: rec.readings.polarityPass, fail: !rec.readings.polarityPass }));
  }
  if (rec.readings.rcdTripTimeMs !== undefined) {
    body.writeUint8(0x9a);
    body.writeUint16LE(encodeSeawardDecimal16(rec.readings.rcdTestCurrentMa ?? 30, 0));
    body.writeUint16LE(encodeSeawardDecimal16(rec.readings.rcdPhaseAngleDeg ?? 0, 0));
    body.writeUint16LE(encodeSeawardDecimal16(rec.readings.rcdTripTimeMs, 1));
    body.writeUint8(
      encodeFlags({
        pass: rec.readings.rcdPass !== false,
        fail: rec.readings.rcdPass === false,
      }),
    );
  }
}

/**
 * Apollo 400 / 500+ / 600+ binary `.sss` encoder for round-trip tests and synthetic fixtures.
 */
export function encodeApolloSss(input: {
  instrumentModel: string;
  instrumentSerial: string;
  records: ApolloEncodeRecordInput[];
  /** 0x55 (default, Apollo 500+/600+) or 0x54 (Apollo 400) */
  startByte?: 0x54 | 0x55;
}): Uint8Array {
  const startByte = input.startByte ?? 0x55;
  const out = new BinaryWriter();

  const writeHeaderFrame = (payload: Uint8Array) => {
    out.writeUint8(startByte);
    out.writeUint16LE(payload.byteLength);
    out.writeUint16LE(sumBytes16(payload));
    out.writeUint16LE(0);
    out.writeBytes(payload);
  };

  const machineBody = new BinaryWriter();
  machineBody.writeUint8(0x55);
  machineBody.writeFixedString(input.instrumentModel, 20);
  machineBody.writeFixedString(input.instrumentSerial, 20);
  machineBody.writeUint8(0xff);
  writeHeaderFrame(machineBody.toUint8Array());

  for (const rec of input.records) {
    const body = new BinaryWriter();
    body.writeUint8(
      encodeFlags({ pass: rec.overallOutcome === 'PASS', fail: rec.overallOutcome === 'FAIL' }),
    );
    body.writeFixedString(rec.assetCode, 16);
    body.writeZeros(64);
    body.writeFixedString(rec.siteName ?? '', 16);
    body.writeFixedString(rec.locationName ?? '', 16);

    const dt = rec.testDate ? new Date(rec.testDate) : new Date('2026-01-01T09:00:00Z');
    body.writeUint8(dt.getUTCHours());
    body.writeUint8(dt.getUTCMinutes());
    body.writeUint8(dt.getUTCSeconds());
    body.writeUint8(dt.getUTCDate());
    body.writeUint8(dt.getUTCMonth() + 1);
    body.writeUint16LE(dt.getUTCFullYear());

    body.writeFixedString(rec.testerName ?? '', 16);
    body.writeFixedString(packCommentMetadata(rec), 128);
    body.writeUint8(0x02);
    body.writeUint8(rec.retestMonths ?? 12);
    body.writeFixedString(rec.rawTestType || classToApolloTestType(rec.equipmentClass), 30);
    body.writeUint8(rec.visualRetestMonths ?? 12);
    body.writeZeros(15);

    if (rec.testConfigBytes && rec.testConfigBytes.byteLength > 0) {
      body.writeUint16LE(rec.testConfigBytes.byteLength + 1);
      body.writeBytes(rec.testConfigBytes);
      body.writeUint8(0xfe);
    } else if (startByte === 0x54) {
      body.writeUint8(0x00);
      body.writeUint8(0xfe);
    } else {
      body.writeUint16LE(1);
      body.writeUint8(0xfe);
    }

    const vc = rec.visualChecks;
    const visualEntries: Array<[string, number]> = [
      ['Plug', vc?.plug === 'FAIL' ? 2 : vc?.plug === 'UNKNOWN' ? 0 : 1],
      ['Flex/Cable', vc?.flexCable === 'FAIL' ? 2 : vc?.flexCable === 'UNKNOWN' ? 0 : 1],
      ['Body/Case', vc?.bodyEnclosure === 'FAIL' ? 2 : vc?.bodyEnclosure === 'UNKNOWN' ? 0 : 1],
    ];
    for (const [label, flagVal] of visualEntries) {
      body.writeUint8(0xfd);
      body.writeFixedString(label, 16);
      body.writeFixedString('', 16);
      body.writeUint16LE(flagVal === 1 ? 0xc000 : 0);
      body.writeUint8(flagVal);
    }

    // Encode any pre-physical 0xFD informational unit-bearing fields
    if (rec.subTests) {
      for (const st of rec.subTests) {
        if (st.status === 'INFO' && st.units && st.value !== undefined) {
          body.writeUint8(0xfd);
          body.writeFixedString(st.label, 16);
          body.writeFixedString(st.units, 16);
          body.writeUint16LE(encodeSeawardDecimal16(st.value, 1));
          body.writeUint8(0x00);
        }
      }
    }

    const physicalSubTests = rec.subTests?.filter(
      (st) => st.kind !== 'visual' && !(st.status === 'INFO' && st.units),
    );
    if (physicalSubTests && physicalSubTests.length > 0) {
      for (const st of physicalSubTests) encodeApolloSubTest(body, st);
    } else {
      encodeApolloReadingsFallback(body, rec);
    }

    body.writeUint8(0xff);
    const bodyBytes = body.toUint8Array();
    out.writeUint8(startByte);
    out.writeUint16LE(bodyBytes.byteLength);
    out.writeUint16LE(sumBytes16(bodyBytes));
    out.writeUint16LE(0);
    out.writeUint8(0x01);
    out.writeBytes(bodyBytes);
  }

  const endBody = Uint8Array.of(0xaa, 0xff);
  writeHeaderFrame(endBody);
  return out.toUint8Array();
}

export interface LegacyEncodeRecordInput {
  assetCode: string;
  siteName?: string;
  locationName?: string;
  description?: string;
  make?: string;
  model?: string;
  equipmentClass: EquipmentClass;
  testDate?: string;
  testerName?: string;
  visualOutcome: TestOutcome;
  overallOutcome: TestOutcome;
  readings: MeasuredReadings;
  comments?: string;
  retestMonths?: number;
  rawTestType?: string;
}

/**
 * Legacy Seaward binary `.sss` v2 encoder for testing PrimeTest/Europa imports.
 */
export function encodeLegacySssV2(
  records: LegacyEncodeRecordInput[],
  serialNumber = 'PT350-90412',
): Uint8Array {
  const out = new BinaryWriter();

  for (const rec of records) {
    const payload = new BinaryWriter();
    payload.writeUint8(rec.visualOutcome === 'FAIL' ? 0x12 : 0x11);
    payload.writeFixedString(rec.assetCode, 16);
    const dt = rec.testDate ? new Date(rec.testDate) : new Date('2026-01-01T09:00:00Z');
    payload.writeUint8(dt.getUTCHours());
    payload.writeUint8(dt.getUTCMinutes());
    payload.writeUint8(dt.getUTCDate());
    payload.writeUint8(dt.getUTCMonth() + 1);
    payload.writeUint16BE(dt.getUTCFullYear());
    payload.writeFixedString(rec.siteName ?? '', 16);
    payload.writeFixedString(rec.locationName ?? '', 16);
    payload.writeFixedString(rec.testerName ?? '', 11);
    payload.writeFixedString(rec.rawTestType || rec.equipmentClass, 10);
    payload.writeFixedString('', 11);

    payload.writeUint8(0xe0);
    payload.writeUint8(1);
    payload.writeUint8(3);
    payload.writeUint8(4);
    payload.writeUint8(0);

    payload.writeUint8(0xe1);
    payload.writeUint8(0);
    payload.writeUint8(0);
    payload.writeUint8(rec.retestMonths ?? 12);

    if (rec.readings.earthContinuityOhms !== undefined) {
      payload.writeUint8(0xf2);
      const code =
        rec.readings.earthTestCurrentMa === 25_000
          ? 2
          : rec.readings.earthTestCurrentMa === 10_000
            ? 1
            : 0;
      payload.writeUint8(code);
      payload.writeUint8(rec.readings.earthContinuityPass !== false ? 1 : 0);
      payload.writeUint16BE(encodeSeawardDecimal16(rec.readings.earthContinuityOhms, 2));
    }

    if (rec.readings.insulationResistanceMohms !== undefined) {
      payload.writeUint8(0xf3);
      payload.writeUint8(rec.readings.insulationPass !== false ? 1 : 0);
      payload.writeUint16BE(encodeSeawardDecimal16(rec.readings.insulationResistanceMohms, 2));
    }

    if (rec.readings.substituteLeakageMa !== undefined) {
      payload.writeUint8(0xf4);
      payload.writeUint8(rec.readings.leakagePass !== false ? 1 : 0);
      payload.writeUint16BE(encodeSeawardDecimal16(rec.readings.substituteLeakageMa, 2));
    }

    if (rec.readings.protectiveConductorCurrentMa !== undefined) {
      payload.writeUint8(0xf6);
      payload.writeUint8(rec.readings.leakagePass !== false ? 1 : 0);
      payload.writeUint16BE(encodeSeawardDecimal16(rec.readings.protectiveConductorCurrentMa, 2));
      payload.writeUint16BE(encodeSeawardDecimal16(rec.readings.loadPowerKva ?? 0, 2));
    }

    if (rec.readings.polarityPass) {
      payload.writeUint8(0xf9);
    }

    payload.writeUint8(0xfb);
    payload.writeFixedString(rec.description ?? '', 21);
    payload.writeFixedString(rec.make ?? '', 21);
    payload.writeFixedString(rec.model ?? '', 21);
    payload.writeFixedString(rec.comments ?? '', 21);

    payload.writeUint8(0xfe);
    payload.writeFixedString(serialNumber, 11);
    payload.writeUint8(2);
    payload.writeUint8(4);
    payload.writeUint8(1);

    payload.writeUint8(rec.overallOutcome === 'PASS' ? 0xf0 : 0xf1);
    payload.writeUint8(0xff);

    const payloadBytes = payload.toUint8Array();
    out.writeUint16BE(payloadBytes.byteLength);
    out.writeUint16BE(0);
    out.writeUint16BE(sumBytes16(payloadBytes));
    out.writeBytes(payloadBytes);
  }

  return out.toUint8Array();
}

/**
 * Legacy Seaward binary `.sss` v1 encoder (0x01/0x02 headers, no per-test pass flag bytes).
 */
export function encodeLegacySssV1(records: LegacyEncodeRecordInput[]): Uint8Array {
  const out = new BinaryWriter();

  for (const rec of records) {
    const payload = new BinaryWriter();
    payload.writeUint8(rec.visualOutcome === 'FAIL' ? 0x02 : 0x01);
    payload.writeFixedString(rec.assetCode, 16);
    const dt = rec.testDate ? new Date(rec.testDate) : new Date('2026-01-01T09:00:00Z');
    payload.writeUint8(dt.getUTCHours());
    payload.writeUint8(dt.getUTCMinutes());
    payload.writeUint8(dt.getUTCDate());
    payload.writeUint8(dt.getUTCMonth() + 1);
    payload.writeUint16BE(dt.getUTCFullYear());
    payload.writeFixedString(rec.siteName ?? '', 16);
    payload.writeFixedString(rec.locationName ?? '', 16);
    payload.writeFixedString(rec.testerName ?? '', 11);
    payload.writeFixedString(rec.rawTestType || rec.equipmentClass, 10);
    payload.writeFixedString('', 11);

    if (rec.readings.earthContinuityOhms !== undefined) {
      payload.writeUint8(0xf2);
      payload.writeUint16BE(encodeSeawardDecimal16(rec.readings.earthContinuityOhms, 2));
    }

    if (rec.readings.insulationResistanceMohms !== undefined) {
      payload.writeUint8(0xf3);
      payload.writeUint16BE(encodeSeawardDecimal16(rec.readings.insulationResistanceMohms, 2));
    }

    payload.writeUint8(rec.overallOutcome === 'PASS' ? 0xf0 : 0xf1);
    payload.writeUint8(0xff);

    const payloadBytes = payload.toUint8Array();
    out.writeUint16BE(payloadBytes.byteLength);
    out.writeUint16BE(0);
    out.writeUint16BE(sumBytes16(payloadBytes));
    out.writeBytes(payloadBytes);
  }

  return out.toUint8Array();
}
