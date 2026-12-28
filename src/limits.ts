import { PatParseError } from './errors.js';
import type { ParseMode, ParseOptions, PhotoMatcher } from './types.js';

export interface ResolvedParseOptions {
  mode: ParseMode;
  maxInputBytes: number;
  maxEntryBytes: number;
  maxTotalBytes: number;
  maxEntries: number;
  maxRecords: number;
  includePhotoDataUrls: boolean;
  photoMatcher?: PhotoMatcher;
}

export const DEFAULT_LIMITS = {
  maxInputBytes: 64 * 1024 * 1024, // 64 MiB
  maxEntryBytes: 32 * 1024 * 1024, // 32 MiB
  maxTotalBytes: 128 * 1024 * 1024, // 128 MiB
  maxEntries: 2000,
  maxRecords: 100_000,
} as const;

/** Internal safety caps to prevent pathological memory/CPU blowups without cluttering ParseOptions. */
export const INTERNAL_LIMITS = {
  maxSubTestsPerRecord: 1_000,
  maxLineLength: 65_536,
  maxUnknownFieldsPerRecord: 200,
  maxLimitsPerSubTest: 32,
} as const;

function validatePositiveInt(
  value: number | undefined,
  fallback: number,
  name: string,
  filename?: string,
): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value) || value <= 0) {
    throw new PatParseError(
      'INVALID_OPTION',
      `Option "${name}" must be a positive finite integer (received ${String(value)}).`,
      filename,
    );
  }
  return value;
}

export function resolveParseOptions(
  options?: ParseOptions,
  filename?: string,
): ResolvedParseOptions {
  const mode = options?.mode ?? 'strict';
  if (mode !== 'strict' && mode !== 'recover') {
    throw new PatParseError(
      'INVALID_OPTION',
      `Option "mode" must be "strict" or "recover" (received ${String(mode)}).`,
      filename,
    );
  }

  return {
    mode,
    maxInputBytes: validatePositiveInt(options?.maxInputBytes, DEFAULT_LIMITS.maxInputBytes, 'maxInputBytes', filename),
    maxEntryBytes: validatePositiveInt(options?.maxEntryBytes, DEFAULT_LIMITS.maxEntryBytes, 'maxEntryBytes', filename),
    maxTotalBytes: validatePositiveInt(options?.maxTotalBytes, DEFAULT_LIMITS.maxTotalBytes, 'maxTotalBytes', filename),
    maxEntries: validatePositiveInt(options?.maxEntries, DEFAULT_LIMITS.maxEntries, 'maxEntries', filename),
    maxRecords: validatePositiveInt(options?.maxRecords, DEFAULT_LIMITS.maxRecords, 'maxRecords', filename),
    includePhotoDataUrls: Boolean(options?.includePhotoDataUrls),
    photoMatcher: options?.photoMatcher,
  };
}

export function enforceInputLimit(
  bytes: Uint8Array,
  opts: ResolvedParseOptions,
  filename?: string,
): void {
  if (bytes.byteLength > opts.maxInputBytes) {
    throw new PatParseError(
      'LIMIT_EXCEEDED',
      `Input size ${bytes.byteLength} bytes exceeds maxInputBytes (${opts.maxInputBytes}).`,
      filename,
    );
  }
}
