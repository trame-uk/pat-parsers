import { describe, expect, it } from 'vitest';
import {
  isFlukeFlk,
  isKewtechAscii,
  isSeawardAscii,
  parseFlukeFlk,
  parseKewtechAscii,
  parsePatFile,
  parseSeawardAscii,
  PatParseError,
} from '../src/index.js';

const enc = (s: string) => new TextEncoder().encode(s);

describe('Fluke 6500 / 6500-2 (.flk)', () => {
  it('parses realistic multi-record Fluke exports with 12-char wrapped fields, BOND RANGE, LIMITs, PROBE PELV, and units', () => {
    const flk = enc(
      [
        'MODEL 6500-2',
        'SN 8994037',
        'TEST NUMBER 0001',
        'DATE 14-FEB-26',
        'APP NO FLK-101',
        'TEST MODE 1',
        'SITE  Thames Valle',
        'SITE1 y Logistics',
        'LOC1  Loading Bay',
        'LOC2  South',
        'DES1  Industrial K',
        'DES2  ettle 3kW',
        'USER  C. Henderson',
        'BOND RANGE 0.1 OHM',
        'VISUAL CHECK P',
        'EARTH 0.08 OHM P',
        'LIMIT <0.20 OHM',
        'INS 500 250 MEG P',
        'LIMIT >1.0 MEG',
        'LIMIT 500V DC',
        'LOAD 1 kVA P',
        'LOAD 500 VA P',
        'CURRENT 4.2 A P',
        'PROBE PELV S',
        'TEST NUMBER 0002',
        'DATE 14-FEB-26',
        'APP NO FLK-102',
        'TEST MODE 3',
        'VISUAL CHECK P',
        'PN CONTINUITY P',
        'EARTH 1.00 OHM F',
        'EARTH 0.01 OHM P',
        'TEST NUMBER 0003',
        'DATE 14-FEB-26',
        'APP NO FLK-103',
        'VISUAL CHECK P',
        'PROBE PELV P',
        'END OF DATA',
      ].join('\n'),
    );

    expect(isFlukeFlk(flk, 'site.FLK')).toBe(true);
    const batch = parsePatFile(flk, 'site.FLK');
    expect(batch.sourceFormat).toBe('FLUKE_FLK');
    expect(batch.instrumentModel).toBe('Fluke 6500-2');
    expect(batch.instrumentSerial).toBe('8994037');
    expect(batch.records).toHaveLength(3);

    // Record 1: wrapped 12-char fields repaired, INS 500V from label (not 250 reading), VA/kVA units, skipped PELV ignored
    const r1 = batch.records[0];
    expect(r1.assetCode).toBe('FLK-101');
    expect(r1.siteName).toBe('Thames Valley Logistics');
    expect(r1.locationName).toBe('Loading Bay South');
    expect(r1.description).toBe('Industrial Kettle 3kW');
    expect(r1.testerName).toBe('C. Henderson');
    expect(r1.testDate).toBe('2026-02-14T00:00:00.000Z');
    expect(r1.equipmentClass).toBe('CLASS_I');
    expect(r1.rawFields?.['BOND RANGE']).toBe('0.1 OHM');
    expect(r1.readings.earthContinuityOhms).toBe(0.08);
    expect(r1.readings.insulationResistanceMohms).toBe(250);
    expect(r1.readings.insulationVoltageV).toBe(500);
    expect(r1.readings.loadPowerKva).toBe(1);
    expect(r1.readings.loadCurrentAmps).toBe(4.2);
    expect(r1.subTests.find((s) => s.kind === 'insulation')?.limits).toEqual([
      '>1.0 MEG',
      '500V DC',
    ]);
    expect(r1.overallOutcome).toBe('PASS');

    // Record 2: Lead (TEST MODE 3 + PN CONTINUITY), worst-case earth failure survives subsequent passing reading
    const r2 = batch.records[1];
    expect(r2.equipmentClass).toBe('LEAD');
    expect(r2.readings.polarityPass).toBe(true);
    expect(r2.readings.earthContinuityOhms).toBe(1);
    expect(r2.readings.earthContinuityPass).toBe(false);
    expect(r2.overallOutcome).toBe('FAIL');

    // Record 3: active PROBE PELV classifies as CLASS_III
    expect(batch.records[2].equipmentClass).toBe('CLASS_III');
    expect(batch.records[2].overallOutcome).toBe('PASS');
  });

  it('preserves annotated Fluke failures, enforces word boundaries, and caps excessive records', () => {
    for (const line of [
      'EARTH FAIL (open circuit)',
      'EARTH 2 OHM FAILED',
      'RESULT FAIL (open circuit)',
    ]) {
      const b = parseFlukeFlk(
        enc(`MODEL 6500\nTEST NUMBER 1\nVISUAL CHECK P\n${line}\n`),
        'fail.flk',
      );
      expect(b.records[0].overallOutcome).toBe('FAIL');
    }

    const errBatch = parseFlukeFlk(
      enc('MODEL 6500\nTEST NUMBER 1\nVISUAL CHECK P\nRESULT ERROR\n'),
      'err.flk',
    );
    expect(errBatch.records[0].overallOutcome).toBe('UNKNOWN');

    // Word-boundary check: "EARTHQUAKE P" must not match EARTH
    const bogus = parseFlukeFlk(enc('MODEL 6500\nTEST NUMBER 1\nEARTHQUAKE P\n'), 'q.flk');
    expect(bogus.records).toHaveLength(0);

    expect(() =>
      parseFlukeFlk(enc('MODEL 6500\n' + 'TEST NUMBER 1\n'.repeat(5)), 'cap.flk', {
        maxRecords: 2,
      }),
    ).toThrowError(PatParseError);
  });
});

describe('Seaward PrimeTest 300/350 ASCII (.txt)', () => {
  it('parses a realistic multi-record PrimeTest ASCII export', () => {
    const txt = enc(
      [
        'TESTER PrimeTest 350',
        'TEST NUMBER 001',
        'DATE 18/12/2026',
        'TIME 09:15:30',
        'APP NO PT-001',
        'SITE Clerkenwell Studio',
        'USER C. Henderson',
        'TEST MODE Class I',
        'EARTH CURRENT 200mA',
        'VISUAL CHECK PASS',
        'EARTH 0.06 OHM PASS',
        'INS 500V >99.99 MOhm PASS',
        'LKGE 0.45 mA PASS',
        'LOAD 1.8 kVA PASS',
        'TEXT Stainless Kettle',
        'TEXT Kitchen counter',
        '',
        'TEST NUMBER 002',
        'DATE 18/12/2026',
        'TIME 09:20:00',
        'APP NO PT-002',
        'SITE Clerkenwell Studio',
        'TEST MODE IEC Lead',
        'VISUAL CHECK PASS',
        'IEC 0.38 OHM FAIL',
        'LEAD CONTINUITY PASS',
        'TEXT 2m C13 Lead',
      ].join('\n'),
    );

    expect(isSeawardAscii(txt)).toBe(true);
    const batch = parsePatFile(txt, 'primetest.txt');
    expect(batch.sourceFormat).toBe('SEAWARD_ASCII');
    expect(batch.instrumentModel).toBe('PrimeTest 350');
    expect(batch.records).toHaveLength(2);

    const r1 = batch.records[0];
    expect(r1.assetCode).toBe('PT-001');
    expect(r1.siteName).toBe('Clerkenwell Studio');
    expect(r1.testerName).toBe('C. Henderson');
    expect(r1.testDate).toBe('2026-12-18T09:15:30.000Z');
    expect(r1.description).toBe('Stainless Kettle');
    expect(r1.comments).toBe('Kitchen counter');
    expect(r1.equipmentClass).toBe('CLASS_I');
    expect(r1.readings.earthContinuityOhms).toBe(0.06);
    expect(r1.readings.insulationResistanceMohms).toBe(99.99);
    expect(r1.readings.insulationVoltageV).toBe(500);
    expect(r1.readings.protectiveConductorCurrentMa).toBe(0.45);
    expect(r1.readings.loadPowerKva).toBe(1.8);
    expect(r1.rawFields?.earthCurrent).toBe('200mA');
    expect(r1.overallOutcome).toBe('PASS');

    const r2 = batch.records[1];
    expect(r2.equipmentClass).toBe('LEAD');
    expect(r2.readings.earthContinuityOhms).toBe(0.38);
    expect(r2.readings.earthContinuityPass).toBe(false);
    expect(r2.overallOutcome).toBe('FAIL');
  });

  it('marks header-only PrimeTest records with no test evidence as UNKNOWN', () => {
    const txt = enc('TESTER PrimeTest 300\nTEST NUMBER 1\nTIME 09:00\n');
    const batch = parseSeawardAscii(txt, 'empty.txt');
    expect(batch.records[0].overallOutcome).toBe('UNKNOWN');
    expect(batch.records[0].visualOutcome).toBe('UNKNOWN');
  });
});

describe('Kewtech KT74 / KT77 ASCII (.txt)', () => {
  it('parses a realistic multi-record Kewtech ASCII export with dates, locations, touch leakage, and lead checks', () => {
    const txt = enc(
      [
        'TEST NUMBER 001',
        'DATE 05/03/2026',
        'TIME 14:10',
        'APP NO KT-101',
        'SITE Shoreditch Office',
        'LOCN Desk 4',
        'DESCRIPTION Dell Laptop PSU',
        'USER A. Patel',
        'VISUAL CHECK P',
        'INS 250V >99 MOhm P',
        'TOUCH 0.12 mA P',
        'TEXT Double insulated adapter',
        '',
        'TEST NUMBER 002',
        'DATE 05/03/2026',
        'APP NO KT-102',
        'SITE Shoreditch Office',
        'LOCN Workshop',
        'DESCRIPTION Extension Lead',
        'VISUAL CHECK P',
        'EARTH 0.10 OHM P',
        'LEAD CONTINUITY F',
      ].join('\n'),
    );

    expect(isKewtechAscii(txt)).toBe(true);
    const batch = parsePatFile(txt, 'kewtech.txt');
    expect(batch.sourceFormat).toBe('KEWTECH_ASCII');
    expect(batch.records).toHaveLength(2);

    const r1 = batch.records[0];
    expect(r1.assetCode).toBe('KT-101');
    expect(r1.siteName).toBe('Shoreditch Office');
    expect(r1.locationName).toBe('Desk 4');
    expect(r1.description).toBe('Dell Laptop PSU');
    expect(r1.testDate).toBe('2026-03-05T14:10:00.000Z');
    expect(r1.equipmentClass).toBe('CLASS_II');
    expect(r1.readings.insulationResistanceMohms).toBe(99);
    expect(r1.readings.insulationVoltageV).toBe(250);
    expect(r1.readings.touchCurrentMa).toBe(0.12);
    expect(r1.overallOutcome).toBe('PASS');

    const r2 = batch.records[1];
    expect(r2.equipmentClass).toBe('LEAD');
    expect(r2.readings.polarityPass).toBe(false);
    expect(r2.overallOutcome).toBe('FAIL');
  });

  it('handles skipped tests (S), mixed PASS+UNKNOWN readings, and conflicting RESULT FAIL + OVERALL PASS safely', () => {
    const skipped = parseKewtechAscii(
      enc('TEST NUMBER 1\nAPP NO KT-S\nDESCRIPTION Drill\nLOCN Shop\nEARTH 0.1 OHM S\n'),
      'skip.txt',
    );
    expect(skipped.records[0].subTests[0].status).toBe('SKIPPED');
    expect(skipped.records[0].overallOutcome).toBe('UNKNOWN');

    const mixed = parseKewtechAscii(
      enc('TEST NUMBER 1\nDESCRIPTION Drill\nLOCN Shop\nEARTH 0.1 OHM P\nEARTH 1.5 OHM\n'),
      'mixed.txt',
    );
    expect(mixed.records[0].readings.earthContinuityOhms).toBe(1.5);
    expect(mixed.records[0].readings.earthContinuityPass).toBeUndefined();
    expect(mixed.records[0].overallOutcome).toBe('UNKNOWN');

    const conflict = parseKewtechAscii(
      enc('TEST NUMBER 1\nDESCRIPTION Drill\nLOCN Shop\nVISUAL CHECK P\nRESULT FAIL\nOVERALL PASS\n'),
      'conflict.txt',
    );
    expect(conflict.records[0].overallOutcome).toBe('FAIL');
  });
});
