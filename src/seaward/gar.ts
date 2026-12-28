import { Unzlib } from 'fflate';
import {
  BinaryReader,
  bytesToBase64,
  createXorshift128,
  sanitizeArchiveFilename,
  sniffImageMimeType,
} from '../binary.js';
import { PatParseError } from '../errors.js';
import { enforceInputLimit, resolveParseOptions } from '../limits.js';
import { collectWarnings } from '../normalize.js';
import type {
  Diagnostic,
  ExtractedPhoto,
  ParsedBatch,
  ParsedRecord,
  ParseOptions,
} from '../types.js';
import { isApolloSss, parseApolloSss } from './apolloSss.js';
import { isLegacySss, parseLegacySss } from './legacySss.js';

export const GAR_MAGIC = 0xcabcab;
export const GAR_VERSION = 0x01;
const GAR_SUBHEADER_LENGTH = 12;
const GAR_MANGLING_XORSHIFT = 1;
const MAX_FILENAME_BYTES = 1024;
const INFLATE_CHUNK_BYTES = 4096;

const IMAGE_EXTENSION_TO_MIMES: Record<string, readonly string[]> = {
  '.jpg': ['image/jpeg'],
  '.jpeg': ['image/jpeg'],
  '.png': ['image/png'],
  '.webp': ['image/webp'],
  '.gif': ['image/gif'],
  '.bmp': ['image/bmp'],
};

export interface GarEntry {
  /** Original filename stored in the archive */
  filename: string;
  /** Safe basename sanitized against path traversal (before deduplication) */
  safeFilename: string;
  timestamp: number;
  data: Uint8Array;
}

export function isGarArchive(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 4) return false;
  const header =
    ((bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3]) >>> 0;
  return (header >>> 8) === GAR_MAGIC && (header & 0xff) === GAR_VERSION;
}

/**
 * Lazily converts an `ExtractedPhoto` into a Base64 `data:` URI.
 */
export function photoToDataUrl(
  photo: Pick<ExtractedPhoto, 'mimeType' | 'bytes' | 'dataUrl'>,
): string {
  if (photo.dataUrl) return photo.dataUrl;
  return `data:${photo.mimeType};base64,${bytesToBase64(photo.bytes)}`;
}

function adler32(bytes: Uint8Array): number {
  const MOD_ADLER = 65521;
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.byteLength; i++) {
    a = (a + bytes[i]) % MOD_ADLER;
    b = (b + a) % MOD_ADLER;
  }
  return (((b << 16) | a) >>> 0);
}

/**
 * Bounded streaming RFC 1950 zlib decompressor with overflow detection and Adler-32 check.
 */
function decompressZlibBounded(
  zlibPayload: Uint8Array,
  expectedLength: number,
  maxBytes: number,
  entryName: string,
  sourceName?: string,
): Uint8Array {
  if (zlibPayload.byteLength < 6) {
    throw new PatParseError(
      'INTEGRITY_ERROR',
      `GAR zlib payload for "${entryName}" is too short (${zlibPayload.byteLength} bytes).`,
      { filename: sourceName, entry: entryName },
    );
  }

  const cmf = zlibPayload[0];
  const flg = zlibPayload[1];
  if ((cmf & 0x0f) !== 8 || (flg & 0x20) !== 0 || ((cmf << 8) | flg) % 31 !== 0) {
    throw new PatParseError(
      'INTEGRITY_ERROR',
      `Invalid RFC 1950 zlib header on GAR entry "${entryName}".`,
      { filename: sourceName, entry: entryName },
    );
  }

  const hardCap = Math.min(expectedLength, maxBytes);
  const out = new Uint8Array(expectedLength);
  let written = 0;
  let sawFinal = false;

  const stream = new Unzlib((chunk, final) => {
    if (written + chunk.byteLength > hardCap) {
      throw new PatParseError(
        written + chunk.byteLength > maxBytes ? 'LIMIT_EXCEEDED' : 'INTEGRITY_ERROR',
        `GAR entry "${entryName}" decompressed stream exceeded declared length (${expectedLength} bytes).`,
        { filename: sourceName, entry: entryName },
      );
    }
    out.set(chunk, written);
    written += chunk.byteLength;
    if (final) sawFinal = true;
  });

  try {
    for (let offset = 0; offset < zlibPayload.byteLength; offset += INFLATE_CHUNK_BYTES) {
      const end = Math.min(offset + INFLATE_CHUNK_BYTES, zlibPayload.byteLength);
      const isLast = end === zlibPayload.byteLength;
      stream.push(zlibPayload.subarray(offset, end), isLast);
    }
  } catch (err) {
    if (err instanceof PatParseError) throw err;
    throw new PatParseError(
      'INTEGRITY_ERROR',
      `Failed to decompress GAR entry "${entryName}": ${err instanceof Error ? err.message : String(err)}`,
      { filename: sourceName, entry: entryName },
    );
  }

  if (!sawFinal) {
    throw new PatParseError(
      'TRUNCATED_FILE',
      `GAR zlib stream for "${entryName}" terminated before reaching final DEFLATE block.`,
      { filename: sourceName, entry: entryName },
    );
  }

  if (written !== expectedLength) {
    throw new PatParseError(
      'INTEGRITY_ERROR',
      `GAR decompressed length mismatch for "${entryName}": expected ${expectedLength}, got ${written}.`,
      { filename: sourceName, entry: entryName },
    );
  }

  // Verify RFC 1950 Adler-32 trailer (fflate does not enforce Adler-32)
  const trailerView = new DataView(
    zlibPayload.buffer,
    zlibPayload.byteOffset + zlibPayload.byteLength - 4,
    4,
  );
  const declaredAdler = trailerView.getUint32(0, false);
  const computedAdler = adler32(out);
  if (declaredAdler !== computedAdler) {
    throw new PatParseError(
      'INTEGRITY_ERROR',
      `GAR Adler-32 checksum mismatch for "${entryName}": expected 0x${declaredAdler.toString(16)}, computed 0x${computedAdler.toString(16)}.`,
      { filename: sourceName, entry: entryName },
    );
  }

  return out;
}

function unpackGarArchiveDetailed(
  bytes: Uint8Array,
  options?: ParseOptions & { filename?: string },
): { entries: GarEntry[]; diagnostics: Diagnostic[]; recovered: boolean } {
  const sourceName = options?.filename;
  const opts = resolveParseOptions(options, sourceName);
  enforceInputLimit(bytes, opts, sourceName);

  if (bytes.byteLength < 4) {
    throw new PatParseError(
      'CORRUPT_HEADER',
      'Invalid GAR file: shorter than 4-byte container header.',
      sourceName,
    );
  }

  const reader = new BinaryReader(bytes, sourceName);
  const header = reader.readUint32BE();
  const magic = header >>> 8;
  const version = header & 0xff;

  if (magic !== GAR_MAGIC) {
    throw new PatParseError(
      'CORRUPT_HEADER',
      `Invalid GAR magic: expected 0x${GAR_MAGIC.toString(16)}, got 0x${magic.toString(16)}.`,
      sourceName,
    );
  }
  if (version !== GAR_VERSION) {
    throw new PatParseError('CORRUPT_HEADER', `Unsupported GAR version: ${version}.`, sourceName);
  }

  const entries: GarEntry[] = [];
  const diagnostics: Diagnostic[] = [];
  let recovered = false;
  let totalDecompressed = 0;
  let attemptedEntries = 0;

  while (reader.remaining > 0) {
    if (reader.remaining < 4) {
      const msg = `GAR archive has ${reader.remaining} unexpected trailing byte(s) at offset ${reader.offset}.`;
      if (opts.mode === 'strict') {
        throw new PatParseError('INTEGRITY_ERROR', msg, {
          filename: sourceName,
          offset: reader.offset,
        });
      }
      diagnostics.push({
        severity: 'warning',
        code: 'GAR_TRAILING_BYTES',
        message: msg,
        offset: reader.offset,
      });
      recovered = true;
      break;
    }

    attemptedEntries += 1;
    if (attemptedEntries > opts.maxEntries) {
      throw new PatParseError(
        'LIMIT_EXCEEDED',
        `GAR archive exceeds maximum allowed entry count (${opts.maxEntries}).`,
        { filename: sourceName, offset: reader.offset },
      );
    }

    const entryOffset = reader.offset;
    const filenameLen = reader.readUint32BE();
    if (filenameLen === 0 || filenameLen > MAX_FILENAME_BYTES || filenameLen > reader.remaining) {
      const msg = `Invalid GAR filename length (${filenameLen}) at offset ${entryOffset}.`;
      if (opts.mode === 'strict') {
        throw new PatParseError('CORRUPT_HEADER', msg, { filename: sourceName, offset: entryOffset });
      }
      diagnostics.push({ severity: 'error', code: 'GAR_CORRUPT_ENTRY', message: msg, offset: entryOffset });
      recovered = true;
      break;
    }

    const filenameBytes = reader.readBytes(filenameLen);
    const filename = new TextDecoder('utf-8').decode(filenameBytes).replace(/\0+$/, '');
    const safeFilename = sanitizeArchiveFilename(filename);

    if (reader.remaining < 4) {
      const msg = `Truncated GAR entry length field for "${safeFilename}" at offset ${reader.offset}.`;
      if (opts.mode === 'strict') {
        throw new PatParseError('TRUNCATED_FILE', msg, {
          filename: sourceName,
          offset: reader.offset,
          entry: safeFilename,
        });
      }
      diagnostics.push({
        severity: 'error',
        code: 'GAR_TRUNCATED_ENTRY',
        message: msg,
        offset: reader.offset,
        entry: safeFilename,
      });
      recovered = true;
      break;
    }

    const compressedBlobLen = reader.readUint32BE();
    const maxCompressedAllowed = Math.min(opts.maxInputBytes, opts.maxEntryBytes + 64 * 1024);
    if (compressedBlobLen > maxCompressedAllowed) {
      throw new PatParseError(
        'LIMIT_EXCEEDED',
        `GAR compressed blob for "${safeFilename}" (${compressedBlobLen} bytes) exceeds limit (${maxCompressedAllowed}).`,
        { filename: sourceName, offset: entryOffset, entry: safeFilename },
      );
    }
    if (compressedBlobLen < GAR_SUBHEADER_LENGTH + 10 || compressedBlobLen > reader.remaining) {
      const msg = `Invalid GAR payload length (${compressedBlobLen}) for "${safeFilename}".`;
      if (opts.mode === 'strict') {
        throw new PatParseError('TRUNCATED_FILE', msg, {
          filename: sourceName,
          offset: entryOffset,
          entry: safeFilename,
        });
      }
      diagnostics.push({
        severity: 'error',
        code: 'GAR_TRUNCATED_ENTRY',
        message: msg,
        offset: entryOffset,
        entry: safeFilename,
      });
      recovered = true;
      break;
    }

    const blob = reader.readBytes(compressedBlobLen);
    const blobReader = new BinaryReader(blob, sourceName);
    const subHeaderLen = blobReader.readUint16BE();
    const manglingMethod = blobReader.readUint16BE();
    const truncatedTimestamp = blobReader.readUint32BE();
    const originalLength = blobReader.readUint32BE();

    if (subHeaderLen !== GAR_SUBHEADER_LENGTH || manglingMethod !== GAR_MANGLING_XORSHIFT) {
      const msg = `Unsupported GAR subheader (len=${subHeaderLen}, method=${manglingMethod}) for "${safeFilename}".`;
      if (opts.mode === 'strict') {
        throw new PatParseError('CORRUPT_HEADER', msg, {
          filename: sourceName,
          offset: entryOffset,
          entry: safeFilename,
        });
      }
      diagnostics.push({
        severity: 'error',
        code: 'GAR_BAD_SUBHEADER',
        message: msg,
        offset: entryOffset,
        entry: safeFilename,
      });
      recovered = true;
      continue;
    }

    if (originalLength > opts.maxEntryBytes) {
      throw new PatParseError(
        'LIMIT_EXCEEDED',
        `GAR entry "${safeFilename}" declares uncompressed size ${originalLength} bytes, exceeding maxEntryBytes (${opts.maxEntryBytes}).`,
        { filename: sourceName, offset: entryOffset, entry: safeFilename },
      );
    }
    if (totalDecompressed + originalLength > opts.maxTotalBytes) {
      throw new PatParseError(
        'LIMIT_EXCEEDED',
        `GAR archive exceeds maximum total uncompressed size (${opts.maxTotalBytes} bytes).`,
        { filename: sourceName, offset: entryOffset, entry: safeFilename },
      );
    }

    const obfuscated = blob.subarray(GAR_SUBHEADER_LENGTH);
    const prng = createXorshift128(truncatedTimestamp, originalLength);
    const deobfuscated = new Uint8Array(obfuscated.byteLength);
    for (let i = 0; i < obfuscated.byteLength; i++) {
      deobfuscated[i] = (obfuscated[i] - (prng() & 0xff)) & 0xff;
    }

    const qPrefixView = new DataView(deobfuscated.buffer, deobfuscated.byteOffset, 4);
    const expectedUncompressed = qPrefixView.getUint32(0, false);
    if (expectedUncompressed !== originalLength) {
      const msg = `GAR integrity mismatch for "${safeFilename}": header length ${originalLength} != qCompress length ${expectedUncompressed}.`;
      if (opts.mode === 'strict') {
        throw new PatParseError('INTEGRITY_ERROR', msg, {
          filename: sourceName,
          offset: entryOffset,
          entry: safeFilename,
        });
      }
      diagnostics.push({
        severity: 'error',
        code: 'GAR_LENGTH_MISMATCH',
        message: msg,
        offset: entryOffset,
        entry: safeFilename,
      });
      recovered = true;
      continue;
    }

    const zlibPayload = deobfuscated.subarray(4);
    totalDecompressed += originalLength;

    let inflated: Uint8Array;
    try {
      inflated = decompressZlibBounded(
        zlibPayload,
        originalLength,
        opts.maxEntryBytes,
        safeFilename,
        sourceName,
      );
    } catch (err) {
      if (err instanceof PatParseError && err.code === 'LIMIT_EXCEEDED') throw err;
      if (opts.mode === 'strict') throw err;
      diagnostics.push({
        severity: 'error',
        code: 'GAR_DECOMPRESS_ERROR',
        message: err instanceof Error ? err.message : String(err),
        offset: entryOffset,
        entry: safeFilename,
      });
      recovered = true;
      continue;
    }

    entries.push({ filename, safeFilename, timestamp: truncatedTimestamp, data: inflated });
  }

  return { entries, diagnostics, recovered };
}

/**
 * Unpacks a Seaward `.gar` container archive into its constituent files.
 */
export function unpackGarArchive(
  bytes: Uint8Array,
  options?: ParseOptions & { filename?: string },
): GarEntry[] {
  return unpackGarArchiveDetailed(bytes, options).entries;
}

function getImageExtension(filename: string): string | null {
  const lower = filename.toLowerCase();
  for (const ext of Object.keys(IMAGE_EXTENSION_TO_MIMES)) {
    if (lower.endsWith(ext)) return ext;
  }
  return null;
}

function deduplicateFilename(base: string, usedLower: Set<string>): string {
  if (!usedLower.has(base.toLowerCase())) {
    usedLower.add(base.toLowerCase());
    return base;
  }
  const dotIdx = base.lastIndexOf('.');
  const stem = dotIdx > 0 ? base.slice(0, dotIdx) : base;
  const ext = dotIdx > 0 ? base.slice(dotIdx) : '';
  let suffix = 2;
  while (usedLower.has(`${stem}_${suffix}${ext}`.toLowerCase())) suffix += 1;
  const unique = `${stem}_${suffix}${ext}`;
  usedLower.add(unique.toLowerCase());
  return unique;
}

function getFilenameStem(filename: string): string {
  const dotIdx = filename.lastIndexOf('.');
  return (dotIdx > 0 ? filename.slice(0, dotIdx) : filename).toLowerCase();
}

/**
 * Fast O(records + photos) two-pass photo matcher using original sanitized stems
 * before collision renaming:
 * 1. Exact stem matches bind exclusively to matching asset(s).
 * 2. Remaining photos match delimiter-separated stem tokens (or hyphenated prefixes) via Map lookup.
 */
function associatePhotos(
  records: ParsedRecord[],
  indexedPhotos: ReadonlyArray<{ photo: ExtractedPhoto; originalStem: string }>,
  diagnostics: Diagnostic[],
): void {
  if (indexedPhotos.length === 0 || records.length === 0) return;

  const recordsByCode = new Map<string, ParsedRecord[]>();
  for (const rec of records) {
    const code = rec.assetCode.trim().toLowerCase();
    if (!code) continue;
    const list = recordsByCode.get(code) ?? [];
    list.push(rec);
    recordsByCode.set(code, list);
  }

  const unmatched: Array<{ photo: ExtractedPhoto; originalStem: string }> = [];

  for (const item of indexedPhotos) {
    const exact = recordsByCode.get(item.originalStem);
    if (exact) {
      for (const rec of exact) rec.matchedPhotoFilenames.push(item.photo.filename);
    } else {
      unmatched.push(item);
    }
  }

  for (const item of unmatched) {
    // Generate candidate delimited substrings from the original stem (e.g. "cds-005_defect_flex"
    // yields "cds", "005", "defect", "flex", "cds-005", "cds-005_defect", etc.)
    const parts = item.originalStem.split(/[^a-z0-9]+/).filter(Boolean);
    const seps = item.originalStem.match(/[^a-z0-9]+/g) ?? [];
    const leadingSep = /^[^a-z0-9]/.test(item.originalStem);
    const candidates = new Set<string>();

    for (let start = 0; start < parts.length; start++) {
      let acc = parts[start];
      candidates.add(acc);
      for (let end = start + 1; end < Math.min(parts.length, start + 4); end++) {
        const sep = seps[leadingSep ? end : end - 1] ?? '-';
        acc += sep + parts[end];
        candidates.add(acc);
      }
    }

    const matchedCodes: string[] = [];
    for (const c of candidates) {
      if (recordsByCode.has(c)) matchedCodes.push(c);
    }
    if (matchedCodes.length === 0) continue;

    const maxLen = Math.max(...matchedCodes.map((c) => c.length));
    const best = matchedCodes.filter((c) => c.length === maxLen);
    if (best.length > 1) {
      diagnostics.push({
        severity: 'warning',
        code: 'PHOTO_AMBIGUOUS_MATCH',
        message: `Archive photo "${item.photo.filename}" matched multiple assets (${best.join(', ')}); skipped automatic association.`,
        entry: item.photo.rawFilename,
      });
      continue;
    }

    for (const rec of recordsByCode.get(best[0])!) {
      rec.matchedPhotoFilenames.push(item.photo.filename);
    }
  }
}

/**
 * Parses a Seaward `.gar` container archive: unpacks all embedded `.sss` streams,
 * validates embedded images via magic bytes, and associates photos with records.
 */
export function parseGarArchive(
  bytes: Uint8Array,
  filename = 'download.gar',
  options?: ParseOptions,
): ParsedBatch {
  const opts = resolveParseOptions(options, filename);
  enforceInputLimit(bytes, opts, filename);

  const unpacked = unpackGarArchiveDetailed(bytes, { ...options, filename });
  const diagnostics: Diagnostic[] = [...unpacked.diagnostics];
  let recovered = unpacked.recovered;

  const sssEntries = unpacked.entries.filter((e) => e.safeFilename.toLowerCase().endsWith('.sss'));
  if (sssEntries.length === 0) {
    throw new PatParseError(
      'CORRUPT_HEADER',
      'GAR archive did not contain a .sss test results file.',
      filename,
    );
  }

  if (sssEntries.length > 1) {
    diagnostics.push({
      severity: 'info',
      code: 'GAR_MULTIPLE_SSS',
      message: `GAR archive contains ${sssEntries.length} .sss result files; aggregating all entries in archive order.`,
    });
  }

  const allRecords: ParsedRecord[] = [];
  let instrumentModel: string | undefined;
  let instrumentSerial: string | undefined;

  for (const sssEntry of sssEntries) {
    let subBatch: ParsedBatch;
    if (isApolloSss(sssEntry.data)) {
      subBatch = parseApolloSss(sssEntry.data, sssEntry.safeFilename, options);
    } else if (isLegacySss(sssEntry.data, sssEntry.safeFilename)) {
      subBatch = parseLegacySss(sssEntry.data, sssEntry.safeFilename, options);
    } else {
      const msg = `GAR entry "${sssEntry.safeFilename}" is not a recognized Apollo or Legacy .sss stream.`;
      if (opts.mode === 'strict') {
        throw new PatParseError('CORRUPT_HEADER', msg, { filename, entry: sssEntry.safeFilename });
      }
      diagnostics.push({
        severity: 'error',
        code: 'GAR_UNRECOGNIZED_SSS',
        message: msg,
        entry: sssEntry.safeFilename,
      });
      recovered = true;
      continue;
    }

    if (!instrumentModel && subBatch.instrumentModel) instrumentModel = subBatch.instrumentModel;
    if (!instrumentSerial && subBatch.instrumentSerial) instrumentSerial = subBatch.instrumentSerial;
    if (subBatch.integrity.status !== 'OK') recovered = true;

    for (const rec of subBatch.records) {
      if (allRecords.length >= opts.maxRecords) {
        throw new PatParseError(
          'LIMIT_EXCEEDED',
          `GAR archive exceeds maximum total record count (${opts.maxRecords}).`,
          { filename, entry: sssEntry.safeFilename },
        );
      }
      allRecords.push({ ...rec, sourceEntry: sssEntry.safeFilename });
    }

    for (const d of subBatch.diagnostics) {
      diagnostics.push({ ...d, entry: d.entry ?? sssEntry.safeFilename });
    }
  }

  const indexedPhotos: Array<{ photo: ExtractedPhoto; originalStem: string }> = [];
  const usedPhotoNames = new Set<string>();

  for (const entry of unpacked.entries) {
    if (entry.safeFilename.toLowerCase().endsWith('.sss')) continue;
    const ext = getImageExtension(entry.safeFilename);
    if (!ext) continue;

    const detectedMime = sniffImageMimeType(entry.data);
    const allowedMimes = IMAGE_EXTENSION_TO_MIMES[ext];
    if (!detectedMime || !allowedMimes.includes(detectedMime)) {
      diagnostics.push({
        severity: 'warning',
        code: 'GAR_INVALID_IMAGE_MAGIC',
        message: `Skipped GAR entry "${entry.safeFilename}": file magic bytes do not match extension "${ext}".`,
        entry: entry.safeFilename,
      });
      continue;
    }

    const originalStem = getFilenameStem(entry.safeFilename);
    const uniqueFilename = deduplicateFilename(entry.safeFilename, usedPhotoNames);
    if (uniqueFilename !== entry.safeFilename) {
      diagnostics.push({
        severity: 'warning',
        code: 'GAR_PHOTO_NAME_COLLISION',
        message: `Renamed colliding archive photo "${entry.filename}" to "${uniqueFilename}".`,
        entry: entry.filename,
      });
    }

    const photo: ExtractedPhoto = {
      id: `photo-${indexedPhotos.length + 1}-${uniqueFilename.replace(/[^a-zA-Z0-9_-]/g, '_')}`,
      rawFilename: entry.filename,
      filename: uniqueFilename,
      mimeType: detectedMime,
      bytes: entry.data,
      sizeBytes: entry.data.byteLength,
    };
    if (opts.includePhotoDataUrls) photo.dataUrl = photoToDataUrl(photo);
    indexedPhotos.push({ photo, originalStem });
  }

  const photos = indexedPhotos.map((p) => p.photo);
  if (photos.length > 0) {
    if (opts.photoMatcher) {
      for (const record of allRecords) {
        record.matchedPhotoFilenames.push(...opts.photoMatcher(record, photos));
      }
    } else {
      associatePhotos(allRecords, indexedPhotos, diagnostics);
    }
  }

  const hasCorruptRecord = allRecords.some((r) => r.integrity.status === 'CORRUPT');
  const batchStatus = recovered ? 'RECOVERED' : hasCorruptRecord ? 'CORRUPT' : 'OK';

  return {
    filename,
    sourceFormat: 'SEAWARD_GAR',
    instrumentModel,
    instrumentSerial,
    records: allRecords,
    photos,
    integrity: { status: batchStatus, mode: opts.mode },
    diagnostics,
    warnings: collectWarnings(diagnostics),
  };
}
