import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { runCli, writePhotoSafely } from '../src/cli.js';
import { parseDmyDateTime, parseUkOrIsoDate } from '../src/date.js';
import {
  classifyEquipment,
  createParserRegistry,
  detectPatFormat,
  parsePatCsv,
  PatParseError,
  reduceReadingsFromSubTests,
  type ParserPlugin,
  type SubTestResult,
} from '../src/index.js';
import { encodeApolloSss, packGarArchive } from '../src/testing.js';
import {
  normalizeAmps,
  normalizeKva,
  normalizeMegaOhms,
  normalizeMilliamps,
  normalizeOhms,
} from '../src/text.js';

const enc = (s: string) => new TextEncoder().encode(s);
const FAKE_PNG = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d);

describe('Unit normalization & date validation', () => {
  it('converts valid electrical units accurately and rejects dimensionally incompatible units', () => {
    expect(normalizeOhms(80, 'mOhm')).toEqual({ value: 0.08, units: 'Ω' });
    expect(normalizeOhms(1.5, 'kOhm')).toEqual({ value: 1500, units: 'Ω' });
    expect(normalizeOhms(2, 'MOhm')).toBeNull();

    expect(normalizeMegaOhms(1.2, 'GOhm')).toEqual({ value: 1200, units: 'MΩ' });
    expect(normalizeMegaOhms(500, 'kOhm')).toEqual({ value: 0.5, units: 'MΩ' });
    expect(normalizeMegaOhms(1, 'mOhm')).toBeNull();

    expect(normalizeMilliamps(250, 'µA')).toEqual({ value: 0.25, units: 'mA' });
    expect(normalizeMilliamps(0.5, 'A')).toEqual({ value: 500, units: 'mA' });
    expect(normalizeMilliamps(3, 'V')).toBeNull();

    expect(normalizeKva(1200, 'W')).toEqual({ value: 1.2, units: 'kVA' });
    expect(normalizeKva(1.5, 'kVA')).toEqual({ value: 1.5, units: 'kVA' });
    expect(normalizeAmps(500, 'mA')).toEqual({ value: 0.5, units: 'A' });
  });

  it('validates real calendar dates including leap years, ISO offsets, and 2-digit year pivots', () => {
    expect(parseUkOrIsoDate('29/02/2024').iso).toBe('2024-02-29T00:00:00.000Z');
    expect(parseUkOrIsoDate('29/02/2025').valid).toBe(false);
    expect(parseUkOrIsoDate('31/02/2026').valid).toBe(false);
    expect(parseUkOrIsoDate('2026-06-15T10:00:00+02:00').iso).toBe('2026-06-15T08:00:00.000Z');
    expect(parseDmyDateTime('15/06/99').iso).toBe('1999-06-15T00:00:00.000Z');
    expect(parseDmyDateTime('15/06/26', '08:45').iso).toBe('2026-06-15T08:45:00.000Z');

    // CSV never falls back to today's date when date is missing or invalid
    const batch = parsePatCsv(enc('Asset ID,Test Date,Result\nA1,31/02/2026,PASS\nA2,,PASS\n'), 'd.csv');
    expect(batch.records[0].testDate).toBeUndefined();
    expect(batch.records[0].rawTestDate).toBe('31/02/2026');
    expect(batch.records[1].testDate).toBeUndefined();
    expect(batch.records[1].readings.functionalPass).toBeUndefined();
  });
});

describe('Worst-case reducers & equipment classification', () => {
  it('selects order-independent worst-case readings and keeps RCD companion fields atomically bound', () => {
    const earthPair: SubTestResult[] = [
      { kind: 'earth_continuity', label: 'E1', status: 'PASS', value: 1, comparator: '<', units: 'Ω' },
      { kind: 'earth_continuity', label: 'E2', status: 'PASS', value: 1, comparator: '>', units: 'Ω' },
    ];
    expect(reduceReadingsFromSubTests(earthPair)).toEqual(
      reduceReadingsFromSubTests([...earthPair].reverse()),
    );
    expect(reduceReadingsFromSubTests(earthPair).earthContinuityComparator).toBe('>');

    // Absent numeric values with comparator ties (incompatible units) remain order-independent
    const absent1 = parsePatCsv(enc('ID,Insulation (mOhm),Insulation (mOhm)\nA,>1 F,<1 F\n'), 'a.csv')
      .records[0].readings;
    const absent2 = parsePatCsv(enc('ID,Insulation (mOhm),Insulation (mOhm)\nA,<1 F,>1 F\n'), 'b.csv')
      .records[0].readings;
    expect(absent1).toEqual(absent2);
    expect(absent1.insulationComparator).toBe('<');

    // RCD companion fields (trip time + current + phase angle) stay paired from the same winning test
    const rcdPair: SubTestResult[] = [
      { kind: 'rcd', label: '1x', status: 'PASS', value: 100, units: 'ms', testCurrentMa: 30, phaseAngleDeg: 0 },
      { kind: 'rcd', label: '5x', status: 'PASS', value: 20, units: 'ms', testCurrentMa: 150, phaseAngleDeg: 180 },
    ];
    const rcdFwd = reduceReadingsFromSubTests(rcdPair);
    const rcdRev = reduceReadingsFromSubTests([...rcdPair].reverse());
    expect(rcdFwd).toEqual(rcdRev);
    expect(rcdFwd.rcdTestCurrentMa).toBe(30);
    expect(rcdFwd.rcdTripTimeMs).toBe(100);
    expect(rcdFwd.rcdPhaseAngleDeg).toBe(0);
  });

  it('classifies equipment reliably without false substrings or skipped-test interference', () => {
    expect(classifyEquipment('Class III SELV')).toBe('CLASS_III');
    expect(classifyEquipment('Class II IEC 60335')).toBe('CLASS_II');
    expect(classifyEquipment('CLASS_II_FE')).toBe('CLASS_II_FE');
    expect(classifyEquipment('II', [], { allowBareRoman: true })).toBe('CLASS_II');
    expect(classifyEquipment('External Monitor')).toBe('UNKNOWN');
    expect(classifyEquipment('Voice Recorder')).toBe('UNKNOWN');
    expect(
      classifyEquipment(undefined, [
        { kind: 'earth_continuity', label: 'Earth', status: 'PASS', value: 0.08, units: 'Ω' },
        { kind: 'pelv', label: 'PROBE PELV', status: 'SKIPPED' },
      ]),
    ).toBe('CLASS_I');
  });
});

describe('Plugin registry & CLI inspector', () => {
  it('registers custom plugins with priority over CSV and rejects duplicate plugin IDs', () => {
    const reg = createParserRegistry();
    const custom: ParserPlugin = {
      id: 'metrel-custom',
      name: 'Metrel Custom',
      vendor: 'Metrel',
      format: 'METREL_CUSTOM',
      extensions: ['.mtrl'],
      priority: 100,
      canParse: (_b, f) => f.endsWith('.mtrl'),
      parse: (_b, filename) => ({
        filename,
        sourceFormat: 'METREL_CUSTOM',
        records: [],
        photos: [],
        integrity: { status: 'OK', mode: 'strict' },
        diagnostics: [],
        warnings: [],
      }),
    };
    reg.register(custom);
    expect(() => reg.register(custom)).toThrow();

    const csvLike = enc('a,b,c\n1,2,3\n');
    expect(reg.detect(csvLike, 'dump.mtrl')?.id).toBe('metrel-custom');
    expect(detectPatFormat(Uint8Array.of(0, 1, 2), 'unknown.bin')).toBeNull();
  });

  it('exercises CLI inspect, --json, --extract-photos, --overwrite, symlink refusal, missing file, and ANSI sanitization', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pat-cli-test-'));
    try {
      const sss = encodeApolloSss({
        instrumentModel: 'Apollo 600+',
        instrumentSerial: 'CLI-1',
        records: [
          {
            assetCode: 'CLI-001',
            siteName: '\x1b[31mEvilSite\x1b[0m',
            equipmentClass: 'CLASS_I',
            overallOutcome: 'PASS',
            readings: { earthContinuityOhms: 0.05, earthContinuityPass: true },
          },
        ],
      });
      const gar = packGarArchive([
        { filename: 'TestResults.sss', timestamp: 100, data: sss },
        { filename: 'CLI-001.png', timestamp: 101, data: FAKE_PNG },
      ]);
      const garPath = path.join(tmp, 'sample.gar');
      fs.writeFileSync(garPath, gar);

      const run = (args: string[]) => {
        const out: string[] = [];
        const err: string[] = [];
        const code = runCli(['node', 'pat-parsers', ...args], {
          stdout: (l) => out.push(l),
          stderr: (l) => err.push(l),
        });
        return { code, stdout: out.join('\n'), stderr: err.join('\n') };
      };

      // Text summary + ANSI stripping
      const summary = run(['inspect', garPath]);
      expect(summary.code).toBe(0);
      expect(summary.stdout).toContain('SEAWARD_GAR');
      expect(summary.stdout).toContain('1 (1 pass, 0 fail)');
      expect(summary.stdout).toContain('EvilSite');
      expect(summary.stdout).not.toContain('\x1b[');

      // JSON output
      const jsonRes = run(['inspect', garPath, '--json']);
      expect(jsonRes.code).toBe(0);
      const parsed = JSON.parse(jsonRes.stdout);
      expect(parsed.records).toHaveLength(1);
      expect(parsed.photos).toHaveLength(1);

      // Safe photo extraction + overwrite refusal + --overwrite
      const photoDir = path.join(tmp, 'photos');
      expect(run(['inspect', garPath, '--extract-photos', photoDir]).code).toBe(0);
      expect(fs.existsSync(path.join(photoDir, 'CLI-001.png'))).toBe(true);
      expect(run(['inspect', garPath, '--extract-photos', photoDir]).code).toBe(1);
      expect(run(['inspect', garPath, '--extract-photos', photoDir, '--overwrite']).code).toBe(0);

      // Target file symlink refusal even with overwrite=true
      const victim = path.join(tmp, 'victim.txt');
      fs.writeFileSync(victim, 'untouched');
      fs.symlinkSync(victim, path.join(photoDir, 'link.png'));
      expect(() =>
        writePhotoSafely(photoDir, { filename: 'link.png', bytes: FAKE_PNG }, { overwrite: true }),
      ).toThrowError(PatParseError);
      expect(fs.readFileSync(victim, 'utf8')).toBe('untouched');

      // Missing file error
      expect(run(['inspect', path.join(tmp, 'missing.gar')]).code).toBe(1);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
