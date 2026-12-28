import { parseLineOrientedPatAscii } from '../asciiShared.js';
import { isPrintableTextBytes } from '../binary.js';
import type { ParsedBatch, ParseOptions } from '../types.js';

/**
 * Clean-room detector for Seaward PrimeTest 300 / 350 line-oriented ASCII exports.
 */
export function isSeawardAscii(bytes: Uint8Array): boolean {
  if (!isPrintableTextBytes(bytes, 20)) return false;
  const sample = new TextDecoder('utf-8').decode(
    bytes.subarray(0, Math.min(bytes.byteLength, 2048)),
  );
  return (
    /^TEST NUMBER\b/m.test(sample) &&
    /^TESTER\b/m.test(sample) &&
    (/^TEST MODE\b/m.test(sample) || /^TIME\b/m.test(sample))
  );
}

/**
 * Clean-room parser for Seaward PrimeTest 300 / 350 ASCII exports.
 */
export function parseSeawardAscii(
  bytes: Uint8Array,
  filename = 'primetest.txt',
  options?: ParseOptions,
): ParsedBatch {
  return parseLineOrientedPatAscii(
    bytes,
    filename,
    {
      sourceFormat: 'SEAWARD_ASCII',
      assetPrefix: 'PT',
      onGlobalLine: (line, setModel) => {
        if (/^TESTER\b/i.test(line)) {
          const val = line.replace(/^TESTER[:\s]*/i, '').trim();
          if (val) setModel(val);
          return true;
        }
        return false;
      },
      buildDescriptionAndComments: (draft) => ({
        description: draft.textLines[0] || undefined,
        comments: draft.textLines.slice(1).join(' · '),
      }),
    },
    options,
  );
}
