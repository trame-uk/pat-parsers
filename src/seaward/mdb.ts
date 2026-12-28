import { PatParseError } from '../errors.js';
import { enforceInputLimit, resolveParseOptions } from '../limits.js';
import { collectWarnings } from '../normalize.js';
import type { Diagnostic, ParsedBatch, ParseOptions } from '../types.js';

const JET_SIGNATURE = 'Standard Jet DB';

export function isPatGuardMdb(bytes: Uint8Array, filename: string): boolean {
  if (bytes.byteLength >= 19) {
    const sig = new TextDecoder('ascii').decode(bytes.subarray(4, 19));
    if (sig === JET_SIGNATURE) return true;
  }
  return filename.toLowerCase().endsWith('.mdb');
}

export function inspectPatGuardMdb(
  bytes: Uint8Array,
  filename: string,
  options?: ParseOptions,
): ParsedBatch {
  const opts = resolveParseOptions(options, filename);
  enforceInputLimit(bytes, opts, filename);

  const sig =
    bytes.byteLength >= 19
      ? new TextDecoder('ascii').decode(bytes.subarray(4, 19))
      : '';
  const isJet = sig === JET_SIGNATURE;

  if (!isJet) {
    const msg = 'File does not contain a valid Microsoft Access JET (.mdb) header ("Standard Jet DB").';
    if (opts.mode === 'strict') {
      throw new PatParseError('CORRUPT_HEADER', msg, filename);
    }
    const diagnostics: Diagnostic[] = [{ severity: 'error', code: 'MDB_INVALID_HEADER', message: msg }];
    return {
      filename,
      sourceFormat: 'PATGUARD_MDB',
      records: [],
      photos: [],
      integrity: { status: 'CORRUPT', mode: opts.mode },
      diagnostics,
      warnings: collectWarnings(diagnostics),
    };
  }

  const diagnostics: Diagnostic[] = [
    {
      severity: 'warning',
      code: 'MDB_UNSUPPORTED_NATIVE_READER',
      message:
        'Valid PATGuard 3 Microsoft Access (.mdb) database detected. Direct .mdb table extraction requires a native JET reader (desktop app), or export CSV from PATGuard 3.',
    },
  ];

  return {
    filename,
    sourceFormat: 'PATGUARD_MDB',
    records: [],
    photos: [],
    integrity: { status: 'OK', mode: opts.mode },
    diagnostics,
    warnings: collectWarnings(diagnostics),
  };
}
