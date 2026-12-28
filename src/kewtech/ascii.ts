import { parseLineOrientedPatAscii } from '../asciiShared.js';
import { isPrintableTextBytes } from '../binary.js';
import type { ParsedBatch, ParseOptions } from '../types.js';

/**
 * Clean-room detector for Kewtech KT74 / KT75 / KT77 line-oriented ASCII exports.
 */
export function isKewtechAscii(bytes: Uint8Array): boolean {
  if (!isPrintableTextBytes(bytes, 20)) return false;
  const sample = new TextDecoder('utf-8').decode(
    bytes.subarray(0, Math.min(bytes.byteLength, 2048)),
  );
  return (
    /^TEST NUMBER\b/m.test(sample) &&
    /^DESCRIPTION\b/m.test(sample) &&
    /^LOCN\b/m.test(sample)
  );
}

/**
 * Clean-room parser for Kewtech KT74 / KT75 / KT77 ASCII exports.
 */
export function parseKewtechAscii(
  bytes: Uint8Array,
  filename = 'kewtech.txt',
  options?: ParseOptions,
): ParsedBatch {
  return parseLineOrientedPatAscii(
    bytes,
    filename,
    {
      sourceFormat: 'KEWTECH_ASCII',
      assetPrefix: 'KT',
      buildDescriptionAndComments: (draft) => ({
        description: draft.description,
        comments: draft.textLines.join(' · '),
      }),
    },
    options,
  );
}
