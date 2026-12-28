import { describe, expect, it } from 'vitest';
import {
  parseCsvRows,
  parsePatCsv,
  parsePatFile,
  PatParseError,
} from '../src/index.js';

const enc = (s: string) => new TextEncoder().encode(s);

describe('Universal PAT CSV (.csv)', () => {
  it('parses realistic UK PAT CSV with quoted fields, UK dates, distinct leakage columns, and no fabricated defaults', () => {
    const csv = enc(
      [
        'Asset ID,Client,Site,Location,Description,Class,Fuse,Test Date,Tester,Visual,Earth Limit,Insulation Voltage,Earth,Insulation,Touch Current,Protective Conductor Current,Polarity,Result,Retest Months,Comments',
        'PAT-01,Acme Ltd,HQ North,Kitchen,"27"" Monitor, Stand",I,5A,18/12/2026 09:30,C. Henderson,PASS,0.2,500,.05,>99.99,,0.85,,PASS,12,"Checked ok"',
        'PAT-02,Acme Ltd,,Office,Laptop PSU,II,3A,2026-12-18,C. Henderson,PASS,0.2,250,,>99.99,0.12,,,PASS,24,""',
      ].join('\n'),
    );

    const batch = parsePatFile(csv, 'register.csv');
    expect(batch.sourceFormat).toBe('CSV');
    expect(batch.integrity.status).toBe('OK');
    expect(batch.records).toHaveLength(2);

    const r1 = batch.records[0];
    expect(r1.assetCode).toBe('PAT-01');
    expect(r1.clientHint).toBe('Acme Ltd');
    expect(r1.siteName).toBe('HQ North');
    expect(r1.description).toBe('27" Monitor, Stand');
    expect(r1.equipmentClass).toBe('CLASS_I');
    expect(r1.fuseRatingAmps).toBe(5);
    expect(r1.testDate).toBe('2026-12-18T09:30:00.000Z');
    // Earth Limit (0.2) and Insulation Voltage (500) must NOT overwrite measurements
    expect(r1.readings.earthContinuityOhms).toBe(0.05);
    expect(r1.readings.insulationResistanceMohms).toBe(99.99);
    expect(r1.readings.insulationGreaterThan).toBe(true);
    expect(r1.readings.protectiveConductorCurrentMa).toBe(0.85);
    // Aggregate Visual column must NOT invent 5 individual visualChecks
    expect(r1.visualOutcome).toBe('PASS');
    expect(r1.visualChecks.plug).toBe('UNKNOWN');
    expect(r1.retestMonths).toBe(12);
    expect(r1.visualRetestMonths).toBeUndefined();
    expect(r1.overallOutcome).toBe('PASS');

    // Client must NOT be copied into missing Site
    const r2 = batch.records[1];
    expect(r2.clientHint).toBe('Acme Ltd');
    expect(r2.siteName).toBeUndefined();
    expect(r2.equipmentClass).toBe('CLASS_II');
    expect(r2.readings.touchCurrentMa).toBe(0.12);
  });

  it('propagates polarity, annotated, and repeated-column failures and maps generic leakage consistently', () => {
    const csv = enc(
      [
        'Asset ID,Class,Visual,Earth,Earth,Leakage,Polarity,Result',
        'A1,Class I,PASS,FAIL (open circuit),,,PASS,PASS',
        'A2,Class I,,0.1 P,2 F,,,PASS',
        'A3,CLASS_II,PASS,,,0.18,FAIL,PASS',
        'A4,Class I,,2 OHM FAIL (open circuit),,,,PASS',
      ].join('\n'),
    );

    const batch = parsePatCsv(csv, 'fails.csv');
    expect(batch.records.map((r) => r.overallOutcome)).toEqual(['FAIL', 'FAIL', 'FAIL', 'FAIL']);
    expect(batch.records[1].readings.earthContinuityOhms).toBe(2);
    expect(batch.records[2].readings.touchCurrentMa).toBe(0.18);
    expect(batch.records[2].readings.polarityPass).toBe(false);
    expect(batch.diagnostics.some((d) => d.code === 'OUTCOME_CONTRADICTION')).toBe(true);
  });

  it('validates case-sensitive units in both CSV headers and cells', () => {
    const inlineBad = parsePatCsv(
      enc('ID,Earth,Insulation,Leakage,Result\nA,2 MOhm P,1 mOhm P,3 V P,PASS\n'),
      'inline_units.csv',
    );
    expect(inlineBad.records[0].readings.earthContinuityOhms).toBeUndefined();
    expect(inlineBad.records[0].readings.insulationResistanceMohms).toBeUndefined();
    expect(inlineBad.records[0].readings.protectiveConductorCurrentMa).toBeUndefined();
    expect(inlineBad.records[0].overallOutcome).toBe('UNKNOWN');

    const hdrIns = parsePatCsv(enc('ID,Insulation (mOhm)\nA,1 P\n'), 'h1.csv');
    expect(hdrIns.records[0].readings.insulationResistanceMohms).toBeUndefined();
    expect(hdrIns.records[0].overallOutcome).toBe('UNKNOWN');

    const hdrEarth = parsePatCsv(enc('ID,Earth (MOhm),Result\nA,2 F,PASS\n'), 'h2.csv');
    expect(hdrEarth.records[0].overallOutcome).toBe('FAIL');

    const hdrLeak = parsePatCsv(enc('ID,Leakage (V),Result\nA,3 F,PASS\n'), 'h3.csv');
    expect(hdrLeak.records[0].overallOutcome).toBe('FAIL');
  });

  it('rejects non-PAT CSVs, blocks PASS on Result=ERROR, enforces RFC-4180 quotes, and marks malformed recovery rows CORRUPT', () => {
    expect(() => parsePatCsv(enc('Foo,Bar\nhello,world\n'), 'random.csv')).toThrowError(PatParseError);
    expect(() => parsePatCsv(enc('Name,Status\nJoe,OK\n'), 'generic.csv')).toThrowError(PatParseError);

    const errResult = parsePatCsv(enc('ID,Visual,Result\nA,PASS,ERROR\n'), 'err.csv');
    expect(errResult.records[0].overallOutcome).toBe('UNKNOWN');
    expect(errResult.records[0].meterReportedOutcome).toBe('UNKNOWN');

    // RFC-4180 quoted whitespace preserved; unterminated quote throws SYNTAX_ERROR in strict mode
    expect(parseCsvRows('ID,Desc\nA1,"  padded  "\n')[1][1]).toBe('  padded  ');
    expect(() => parsePatCsv(enc('ID,Desc,Result\nA1,"Unclosed,FAIL\n'), 'bad.csv')).toThrowError(
      PatParseError,
    );

    // Recovery mode marks syntax-corrupted rows and malformed headers as CORRUPT + UNKNOWN
    const recRow = parsePatCsv(enc('ID,Result\nA,"PASS'), 'unterm.csv', { mode: 'recover' });
    expect(recRow.records[0].integrity.status).toBe('CORRUPT');
    expect(recRow.records[0].overallOutcome).toBe('UNKNOWN');

    const recHdr = parsePatCsv(enc('ID,Visual,"Result"x\nA,PASS,FAIL\n'), 'badhdr.csv', {
      mode: 'recover',
    });
    expect(recHdr.records[0].integrity.status).toBe('CORRUPT');
    expect(recHdr.records[0].overallOutcome).toBe('UNKNOWN');
  });
});
