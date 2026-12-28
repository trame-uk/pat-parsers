import { zlibSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import {
  inspectPatGuardMdb,
  isApolloSss,
  isGarArchive,
  isLegacySss,
  isPatGuardMdb,
  parseApolloSss,
  parseLegacySss,
  parsePatFile,
  PatParseError,
  photoToDataUrl,
  sanitizeArchiveFilename,
  unpackGarArchive,
} from '../src/index.js';
import {
  BinaryWriter,
  createXorshift128,
  decodeSeawardDecimal16,
  encodeApolloSss,
  encodeLegacySssV1,
  encodeLegacySssV2,
  encodeSeawardDecimal16,
  GAR_MAGIC,
  GAR_VERSION,
  packGarArchive,
  sumBytes16,
} from '../src/testing.js';

const enc = (s: string) => new TextEncoder().encode(s);
const FAKE_JPEG = Uint8Array.of(0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01);

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function fixedAscii(s: string, len: number): Uint8Array {
  const buf = new Uint8Array(len);
  buf.set(enc(s).subarray(0, len));
  return buf;
}

const u16le = (v: number) => Uint8Array.of(v & 0xff, (v >>> 8) & 0xff);
const u16be = (v: number) => Uint8Array.of((v >>> 8) & 0xff, v & 0xff);
const independentSum16 = (buf: Uint8Array) => buf.reduce((acc, b) => (acc + b) & 0xffff, 0);

describe('Seaward Apollo (.sss)', () => {
  it('decodes an independently constructed Apollo 500+ byte-level golden fixture', () => {
    const machinePayload = concatBytes(
      Uint8Array.of(0x55),
      fixedAscii('Apollo 500 Plus', 20),
      fixedAscii('HW-GOLD-1', 20),
      Uint8Array.of(0xff),
    );
    const machineFrame = concatBytes(
      Uint8Array.of(0x55),
      u16le(machinePayload.byteLength),
      u16le(independentSum16(machinePayload)),
      u16le(0),
      machinePayload,
    );

    // Full Apollo 500+ test record: visual checks, 0xFD Voltage [V], 0x16 IEC, 0x18 P2P,
    // 0x20 Insulation, 0x96 Load+Leakage, 0x9A RCD, and 0xFC multi-way prompt step
    const cfgBytes = Uint8Array.of(0xaa, 0xbb, 0xcc);
    const testBody = concatBytes(
      Uint8Array.of(0x01), // overall PASS
      fixedAscii('GOLD-001', 16),
      new Uint8Array(64),
      fixedAscii('Lab Site', 16),
      fixedAscii('Bench 1', 16),
      Uint8Array.of(10, 30, 0, 15, 6),
      u16le(2026),
      fixedAscii('J. Smith', 16),
      fixedAscii('Extension Lead | Masterplug SRG | SN:MP-42 | FUSE:13A', 128),
      Uint8Array.of(0x02, 12),
      fixedAscii('Class I Standard', 30),
      Uint8Array.of(6),
      new Uint8Array(15),
      u16le(cfgBytes.byteLength + 1),
      cfgBytes,
      Uint8Array.of(0xfe),
      // 0xFD visual checks (Socket, Plug, Flex, Body, Env)
      Uint8Array.of(0xfd), fixedAscii('Socket', 16), fixedAscii('', 16), u16le(0xc000), Uint8Array.of(0x01),
      Uint8Array.of(0xfd), fixedAscii('Plug', 16), fixedAscii('', 16), u16le(0xc000), Uint8Array.of(0x01),
      Uint8Array.of(0xfd), fixedAscii('Flex/Cable', 16), fixedAscii('', 16), u16le(0xc000), Uint8Array.of(0x01),
      Uint8Array.of(0xfd), fixedAscii('Body/Case', 16), fixedAscii('', 16), u16le(0xc000), Uint8Array.of(0x01),
      Uint8Array.of(0xfd), fixedAscii('Environment', 16), fixedAscii('', 16), u16le(0xc000), Uint8Array.of(0x01),
      // 0xFD informational Voltage [V]
      Uint8Array.of(0xfd), fixedAscii('Voltage', 16), fixedAscii('V', 16), u16le(0x4938), Uint8Array.of(0x00), // 236.0 V
      // 0x16 IEC lead continuity (0.08 Ω, pass)
      Uint8Array.of(0x16), u16le(0x8008), Uint8Array.of(0x01),
      // 0x18 Point-to-point continuity (0.11 Ω, pass)
      Uint8Array.of(0x18), u16le(0x800b), Uint8Array.of(0x01),
      // 0x20 Insulation (500V, >99.99 MΩ, pass + > flag)
      Uint8Array.of(0x20), u16le(500), u16le(0xa70f), Uint8Array.of(0x21),
      // 0x96 Load (1200 mA) + Leakage (0.65 mA)
      Uint8Array.of(0x96), u16le(1200), u16le(0), u16le(0x8041), Uint8Array.of(0x01),
      // 0x9A RCD (30 mA, 180°, 18.4 ms)
      Uint8Array.of(0x9a), u16le(30), u16le(180), u16le(0x40b8), Uint8Array.of(0x01),
      // 0xFC multi-way prompt step -> advances channel to 2
      Uint8Array.of(0xfc), fixedAscii('Outlet 1 Check', 86), Uint8Array.of(0x01),
      // Channel 2 earth reading (0.14 Ω, pass)
      Uint8Array.of(0x11), u16le(0x800e), Uint8Array.of(0x01),
      Uint8Array.of(0xff),
    );
    const testFrame = concatBytes(
      Uint8Array.of(0x55),
      u16le(testBody.byteLength),
      u16le(independentSum16(testBody)),
      u16le(0),
      Uint8Array.of(0x01),
      testBody,
    );
    const endPayload = Uint8Array.of(0xaa, 0xff);
    const endFrame = concatBytes(
      Uint8Array.of(0x55),
      u16le(endPayload.byteLength),
      u16le(independentSum16(endPayload)),
      u16le(0),
      endPayload,
    );

    const bytes = concatBytes(machineFrame, testFrame, endFrame);
    expect(isApolloSss(bytes)).toBe(true);
    const batch = parsePatFile(bytes, 'golden.sss');

    expect(batch.integrity.status).toBe('OK');
    expect(batch.instrumentModel).toBe('Apollo 500 Plus');
    expect(batch.instrumentSerial).toBe('HW-GOLD-1');
    expect(batch.records).toHaveLength(1);

    const rec = batch.records[0];
    expect(rec.assetCode).toBe('GOLD-001');
    expect(rec.siteName).toBe('Lab Site');
    expect(rec.locationName).toBe('Bench 1');
    expect(rec.testerName).toBe('J. Smith');
    expect(rec.testDate).toBe('2026-06-15T10:30:00.000Z');
    expect(rec.retestMonths).toBe(12);
    expect(rec.visualRetestMonths).toBe(6);
    expect(rec.rawFields?.testConfigHex).toBe('aabbcc');
    expect(rec.visualOutcome).toBe('PASS');
    expect(rec.visualChecks).toEqual({
      socketOutlet: 'PASS',
      plug: 'PASS',
      flexCable: 'PASS',
      bodyEnclosure: 'PASS',
      environment: 'PASS',
    });
    expect(rec.readings.mainsVoltageV).toBeCloseTo(236.0, 1);
    expect(rec.readings.earthContinuityOhms).toBe(0.14);
    expect(rec.readings.earthContinuityChannel).toBe(2);
    expect(rec.readings.insulationResistanceMohms).toBe(99.99);
    expect(rec.readings.insulationGreaterThan).toBe(true);
    expect(rec.readings.insulationVoltageV).toBe(500);
    expect(rec.readings.loadCurrentAmps).toBe(1.2);
    expect(rec.readings.protectiveConductorCurrentMa).toBe(0.65);
    expect(rec.readings.rcdTestCurrentMa).toBe(30);
    expect(rec.readings.rcdPhaseAngleDeg).toBe(180);
    expect(rec.readings.rcdTripTimeMs).toBeCloseTo(18.4, 1);
    expect(rec.subTests.some((s) => s.kind === 'prompt' && s.label === 'Outlet 1 Check')).toBe(true);
    expect(rec.subTests.some((s) => s.kind === 'iec_lead')).toBe(true);
    expect(rec.subTests.some((s) => s.kind === 'point_to_point')).toBe(true);
    expect(rec.overallOutcome).toBe('PASS');
  });

  it('supports Apollo 400 (0x54) framing and flags contradictions on failed mains voltage', () => {
    const sss = encodeApolloSss({
      instrumentModel: 'Apollo 400',
      instrumentSerial: 'AP4-100',
      startByte: 0x54,
      records: [
        {
          assetCode: 'AP4-01',
          equipmentClass: 'CLASS_I',
          overallOutcome: 'PASS',
          readings: {},
          subTests: [
            { kind: 'mains_voltage', label: 'Mains Voltage', status: 'FAIL', value: 195.0, units: 'V' },
          ],
        },
      ],
    });
    const batch = parseApolloSss(sss, 'apollo400.sss');
    expect(batch.records[0].overallOutcome).toBe('FAIL');
    expect(batch.records[0].meterReportedOutcome).toBe('PASS');
    expect(batch.diagnostics.some((d) => d.code === 'OUTCOME_CONTRADICTION')).toBe(true);
  });

  it('keeps ambiguous 0x96 leakage unclassified when equipment class is UNKNOWN', () => {
    const sss = encodeApolloSss({
      instrumentModel: 'Apollo 600+',
      instrumentSerial: 'AP6-A',
      records: [
        {
          assetCode: 'AMB-1',
          equipmentClass: 'UNKNOWN',
          rawTestType: 'IEC 60335',
          overallOutcome: 'PASS',
          readings: { protectiveConductorCurrentMa: 0.5, leakagePass: true },
        },
      ],
    });
    const batch = parseApolloSss(sss, 'amb.sss');
    expect(batch.records[0].equipmentClass).toBe('UNKNOWN');
    expect(batch.records[0].readings.protectiveConductorCurrentMa).toBeUndefined();
    expect(batch.records[0].readings.touchCurrentMa).toBeUndefined();
    expect(batch.diagnostics.some((d) => d.code === 'APOLLO_AMBIGUOUS_LEAKAGE')).toBe(true);
  });

  it('isolates corrupt Apollo frames without swallowing subsequent FAIL records and rejects truncation/bad checksums in strict mode', () => {
    const good = encodeApolloSss({
      instrumentModel: 'Apollo 600+',
      instrumentSerial: 'AP6-2',
      records: [
        {
          assetCode: 'REC-1',
          equipmentClass: 'CLASS_I',
          overallOutcome: 'PASS',
          readings: { earthContinuityOhms: 0.05, earthContinuityPass: true },
        },
        {
          assetCode: 'REC-2-FAIL',
          equipmentClass: 'CLASS_I',
          overallOutcome: 'FAIL',
          readings: { earthContinuityOhms: 0.99, earthContinuityPass: false },
        },
      ],
    });

    // Mutate record 1's earth tag (0x11 -> 0x77) while keeping record 2 intact
    const mutated = new Uint8Array(good);
    const rec1Start = 49;
    const rec1Len = new DataView(mutated.buffer).getUint16(rec1Start + 1, true);
    const rec1BodyEnd = rec1Start + 8 + rec1Len;
    mutated[rec1BodyEnd - 5] = 0x77;

    expect(() => parseApolloSss(mutated, 'bad.sss')).toThrowError(PatParseError);
    expect(() => parseApolloSss(good.subarray(0, good.byteLength - 12), 'trunc.sss')).toThrowError(
      PatParseError,
    );

    const recovered = parseApolloSss(mutated, 'bad.sss', { mode: 'recover' });
    expect(recovered.integrity.status).toBe('RECOVERED');
    expect(recovered.records).toHaveLength(2);
    expect(recovered.records[0].integrity.status).toBe('CORRUPT');
    expect(recovered.records[0].overallOutcome).toBe('UNKNOWN');
    expect(recovered.records[1].assetCode).toBe('REC-2-FAIL');
    expect(recovered.records[1].overallOutcome).toBe('FAIL');
    expect(recovered.records[1].integrity.status).toBe('OK');

    // Non-zero reserved word also marks record CORRUPT + UNKNOWN in recovery mode
    const badReserved = new Uint8Array(good);
    badReserved[rec1Start + 5] = 0x01;
    const recReserved = parseApolloSss(badReserved, 'res.sss', { mode: 'recover' });
    expect(recReserved.records[0].integrity.status).toBe('CORRUPT');
    expect(recReserved.records[0].overallOutcome).toBe('UNKNOWN');
  });
});

describe('Seaward Legacy (.sss v1 & v2)', () => {
  it('decodes an independently constructed Legacy SSS v2 byte-level golden fixture', () => {
    const payload = concatBytes(
      Uint8Array.of(0x11),
      fixedAscii('LEG-GOLD-1', 16),
      Uint8Array.of(11, 45, 20, 7),
      u16be(2026),
      fixedAscii('Main Works', 16),
      fixedAscii('Bay 2', 16),
      fixedAscii('A. Tester', 11),
      fixedAscii('Class I', 10),
      fixedAscii('', 11),
      Uint8Array.of(0xf2, 0x00, 0x01),
      u16be(0x8009), // 0.09 Ω
      Uint8Array.of(0xf0, 0xff),
    );
    const bytes = concatBytes(
      u16be(payload.byteLength),
      u16be(0),
      u16be(independentSum16(payload)),
      payload,
    );

    expect(isLegacySss(bytes)).toBe(true);
    const batch = parsePatFile(bytes, 'legacy_golden.sss');
    expect(batch.sourceFormat).toBe('SEAWARD_SSS_LEGACY');
    expect(batch.integrity.status).toBe('OK');
    expect(batch.records[0].assetCode).toBe('LEG-GOLD-1');
    expect(batch.records[0].testDate).toBe('2026-07-20T11:45:00.000Z');
    expect(batch.records[0].readings.earthContinuityOhms).toBe(0.09);
    expect(batch.records[0].overallOutcome).toBe('PASS');
  });

  it('supports v1 & v2 encodings, 10A earth current, uncapped IR, combined 0xF6 load+leakage, and visual-fail precedence', () => {
    const v1 = encodeLegacySssV1([
      {
        assetCode: 'V1-01',
        equipmentClass: 'CLASS_I',
        visualOutcome: 'PASS',
        overallOutcome: 'PASS',
        readings: { earthContinuityOhms: 0.07, insulationResistanceMohms: 150.5 },
      },
    ]);
    const bv1 = parseLegacySss(v1, 'v1.sss');
    expect(bv1.records[0].overallOutcome).toBe('PASS');
    expect(bv1.records[0].readings.insulationResistanceMohms).toBeCloseTo(150.5, 1);

    const v2 = encodeLegacySssV2([
      {
        assetCode: 'V2-01',
        equipmentClass: 'CLASS_II',
        visualOutcome: 'FAIL',
        overallOutcome: 'PASS', // 0xF0 must NOT overwrite 0x12 visual FAIL
        readings: {
          earthContinuityOhms: 0.09,
          earthContinuityPass: true,
          earthTestCurrentMa: 10_000,
          insulationResistanceMohms: 140.25,
          insulationPass: true,
          protectiveConductorCurrentMa: 1.25,
          loadPowerKva: 1.85,
          leakagePass: true,
        },
      },
    ]);
    const bv2 = parseLegacySss(v2, 'v2.sss');
    expect(bv2.records[0].equipmentClass).toBe('CLASS_II');
    expect(bv2.records[0].overallOutcome).toBe('FAIL');
    expect(bv2.records[0].readings.earthTestCurrentMa).toBe(10_000);
    expect(bv2.records[0].readings.insulationResistanceMohms).toBeCloseTo(140.25, 2);
    expect(bv2.records[0].readings.loadPowerKva).toBeCloseTo(1.85, 2);
    expect(bv2.records[0].subTests.some((s) => s.kind === 'load')).toBe(true);
    expect(bv2.diagnostics.some((d) => d.code === 'OUTCOME_CONTRADICTION')).toBe(true);
  });

  it('rejects headerless frames & post-0xFF trailing bytes and recovers damaged first frames via parsePatFile', () => {
    // Empty/headerless payloads
    const emptyPayload = Uint8Array.of(0x10, 0xff);
    const w = new BinaryWriter();
    w.writeUint16BE(emptyPayload.byteLength);
    w.writeUint16BE(0);
    w.writeUint16BE(sumBytes16(emptyPayload));
    w.writeBytes(emptyPayload);
    expect(() => parseLegacySss(w.toUint8Array(), 'empty.sss')).toThrowError(PatParseError);

    // Extra byte after 0xFF inside checksummed payload
    const valid = encodeLegacySssV2([
      { assetCode: 'L1', equipmentClass: 'CLASS_I', visualOutcome: 'PASS', overallOutcome: 'PASS', readings: {} },
    ]);
    const tamperedPayload = concatBytes(valid.subarray(6), Uint8Array.of(0xf1));
    const afterFf = concatBytes(
      u16be(tamperedPayload.byteLength),
      u16be(0),
      u16be(sumBytes16(tamperedPayload)),
      tamperedPayload,
    );
    expect(() => parseLegacySss(afterFf, 'afterff.sss')).toThrowError(PatParseError);

    // Damaged first frame (checksum or protocol word) still dispatches & recovers via parsePatFile
    const twoRecs = encodeLegacySssV2([
      { assetCode: 'A1', equipmentClass: 'CLASS_I', visualOutcome: 'PASS', overallOutcome: 'PASS', readings: {} },
      { assetCode: 'A2', equipmentClass: 'CLASS_I', visualOutcome: 'PASS', overallOutcome: 'FAIL', readings: {} },
    ]);
    twoRecs[3] = 1; // corrupt protocol word on frame 1
    const rec = parsePatFile(twoRecs, 'damaged.sss', { mode: 'recover' });
    expect(rec.sourceFormat).toBe('SEAWARD_SSS_LEGACY');
    expect(rec.records[0].integrity.status).toBe('CORRUPT');
    expect(rec.records[0].overallOutcome).toBe('UNKNOWN');
    expect(rec.records[1].overallOutcome).toBe('FAIL');
    expect(rec.records[1].integrity.status).toBe('OK');
  });
});

describe('Seaward .gar archives & PATGuard .mdb', () => {
  it('aggregates multiple .sss files, verifies image magic bytes, deduplicates colliding photos, and matches asset boundaries accurately', () => {
    const sssPass = encodeApolloSss({
      instrumentModel: 'Apollo 600+',
      instrumentSerial: 'AP6-M',
      records: [
        { assetCode: 'A1', equipmentClass: 'CLASS_I', overallOutcome: 'PASS', readings: { earthContinuityOhms: 0.05, earthContinuityPass: true } },
        { assetCode: 'A1-2', equipmentClass: 'CLASS_I', overallOutcome: 'PASS', readings: { earthContinuityOhms: 0.06, earthContinuityPass: true } },
        { assetCode: '2', equipmentClass: 'CLASS_I', overallOutcome: 'PASS', readings: { earthContinuityOhms: 0.07, earthContinuityPass: true } },
      ],
    });
    const sssFail = encodeApolloSss({
      instrumentModel: 'Apollo 600+',
      instrumentSerial: 'AP6-M',
      records: [
        { assetCode: 'CDS-005', equipmentClass: 'LEAD', overallOutcome: 'FAIL', readings: { earthContinuityOhms: 0.99, earthContinuityPass: false } },
      ],
    });

    const gar = packGarArchive([
      { filename: 'pass.sss', timestamp: 100, data: sssPass },
      { filename: 'fail.sss', timestamp: 101, data: sssFail },
      { filename: 'A1-2.jpg', timestamp: 102, data: FAKE_JPEG },
      { filename: 'dir1/CDS-005_defect.jpg', timestamp: 103, data: FAKE_JPEG },
      { filename: 'dir2/CDS-005_defect.jpg', timestamp: 104, data: FAKE_JPEG },
      { filename: 'fake.jpg', timestamp: 105, data: enc('not a jpeg') },
      { filename: 'abc.html', timestamp: 106, data: enc('BM Test') },
    ]);

    expect(isGarArchive(gar)).toBe(true);
    const batch = parsePatFile(gar, 'multi.gar');
    expect(batch.records).toHaveLength(4);
    expect(batch.records[0].sourceEntry).toBe('pass.sss');
    expect(batch.records[3].sourceEntry).toBe('fail.sss');
    expect(batch.records[3].overallOutcome).toBe('FAIL');

    // Only real images with matching extensions survive; collisions renamed deterministically
    expect(batch.photos.map((p) => p.filename)).toEqual([
      'A1-2.jpg',
      'CDS-005_defect.jpg',
      'CDS-005_defect_2.jpg',
    ]);
    expect(batch.photos[0].dataUrl).toBeUndefined();
    expect(photoToDataUrl(batch.photos[0]).startsWith('data:image/jpeg;base64,')).toBe(true);

    // Exact stem & original-stem matching: A1-2.jpg -> A1-2 only; _2 suffix does NOT match asset "2"
    expect(batch.records.find((r) => r.assetCode === 'A1')?.matchedPhotoFilenames).toEqual([]);
    expect(batch.records.find((r) => r.assetCode === 'A1-2')?.matchedPhotoFilenames).toEqual(['A1-2.jpg']);
    expect(batch.records.find((r) => r.assetCode === '2')?.matchedPhotoFilenames).toEqual([]);
    expect(batch.records.find((r) => r.assetCode === 'CDS-005')?.matchedPhotoFilenames).toEqual([
      'CDS-005_defect.jpg',
      'CDS-005_defect_2.jpg',
    ]);
  });

  it('enforces Zip-Slip sanitization, zip-bomb/overflow caps, Adler-32 integrity, and trailing-byte checks', () => {
    expect(sanitizeArchiveFilename('../../etc/passwd')).toBe('passwd');
    expect(sanitizeArchiveFilename('..\\..\\Windows\\photo.jpg')).toBe('photo.jpg');
    expect(decodeSeawardDecimal16(encodeSeawardDecimal16(0.42, 2))).toBeCloseTo(0.42, 2);

    const big = new Uint8Array(64 * 1024).fill(0x41);
    const gar = packGarArchive([
      { filename: 'a.bin', timestamp: 1, data: big },
      { filename: 'b.bin', timestamp: 2, data: big },
    ]);
    expect(() => unpackGarArchive(gar, { maxEntryBytes: 32 * 1024 })).toThrowError(PatParseError);
    expect(() => unpackGarArchive(gar, { maxTotalBytes: 80 * 1024 })).toThrowError(PatParseError);
    expect(() => unpackGarArchive(gar, { maxEntries: 1 })).toThrowError(PatParseError);
    expect(() => unpackGarArchive(gar, { maxEntryBytes: Number.NaN })).toThrowError(PatParseError);

    // Corrupted Adler-32 trailer rejected in strict mode and still charged against budget in recover mode
    const damaged = new Uint8Array(gar);
    const e1NameLen = new DataView(damaged.buffer).getUint32(4, false);
    const e1BlobLen = new DataView(damaged.buffer).getUint32(8 + e1NameLen, false);
    damaged[12 + e1NameLen + e1BlobLen - 1] ^= 0xff;
    expect(() => unpackGarArchive(damaged)).toThrowError(PatParseError);
    expect(() =>
      unpackGarArchive(damaged, { mode: 'recover', maxTotalBytes: 80 * 1024 }),
    ).toThrowError(PatParseError);

    // Stream overflow beyond declared uncompressed length is caught immediately
    const realPayload = new Uint8Array(500).fill(0x58);
    const zlibBytes = zlibSync(realPayload, { level: 6 });
    const fakeDeclared = 10;
    const qPayload = new Uint8Array(4 + zlibBytes.byteLength);
    new DataView(qPayload.buffer).setUint32(0, fakeDeclared, false);
    qPayload.set(zlibBytes, 4);
    const prng = createXorshift128(42, fakeDeclared);
    const obf = new Uint8Array(qPayload.byteLength);
    for (let i = 0; i < qPayload.byteLength; i++) obf[i] = (qPayload[i] + (prng() & 0xff)) & 0xff;
    const blob = new BinaryWriter();
    blob.writeUint16BE(12);
    blob.writeUint16BE(1);
    blob.writeUint32BE(42);
    blob.writeUint32BE(fakeDeclared);
    blob.writeBytes(obf);
    const blobBytes = blob.toUint8Array();
    const overflowGar = new BinaryWriter();
    overflowGar.writeUint32BE(((GAR_MAGIC << 8) | GAR_VERSION) >>> 0);
    const fname = enc('overflow.sss');
    overflowGar.writeUint32BE(fname.byteLength);
    overflowGar.writeBytes(fname);
    overflowGar.writeUint32BE(blobBytes.byteLength);
    overflowGar.writeBytes(blobBytes);
    expect(() => unpackGarArchive(overflowGar.toUint8Array())).toThrowError(PatParseError);
  });

  it('detects valid PATGuard 3 Microsoft Access JET (.mdb) headers and rejects invalid .mdb in strict mode', () => {
    const validMdb = new Uint8Array(32);
    validMdb.set(enc('Standard Jet DB'), 4);
    expect(isPatGuardMdb(validMdb, 'patguard.mdb')).toBe(true);
    const batch = inspectPatGuardMdb(validMdb, 'patguard.mdb');
    expect(batch.sourceFormat).toBe('PATGUARD_MDB');
    expect(batch.integrity.status).toBe('OK');
    expect(batch.warnings[0]).toContain('PATGuard 3');

    const invalidMdb = enc('not an access db at all');
    expect(() => inspectPatGuardMdb(invalidMdb, 'fake.mdb')).toThrowError(PatParseError);
    expect(inspectPatGuardMdb(invalidMdb, 'fake.mdb', { mode: 'recover' }).integrity.status).toBe(
      'CORRUPT',
    );
  });
});
