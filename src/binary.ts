import { PatParseError } from './errors.js';

const textDecoder = new TextDecoder('utf-8');

export class BinaryReader {
  private readonly view: DataView;
  private cursor = 0;

  constructor(
    private readonly bytes: Uint8Array,
    private readonly filename?: string,
  ) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  get offset(): number {
    return this.cursor;
  }

  get remaining(): number {
    return this.bytes.byteLength - this.cursor;
  }

  get length(): number {
    return this.bytes.byteLength;
  }

  seek(pos: number): void {
    if (pos < 0 || pos > this.bytes.byteLength) {
      throw new PatParseError(
        'TRUNCATED_FILE',
        `Seek out of bounds (${pos} / ${this.bytes.byteLength}).`,
        { filename: this.filename, offset: this.cursor },
      );
    }
    this.cursor = pos;
  }

  skip(n: number): void {
    this.seek(this.cursor + n);
  }

  peekUint8(): number | undefined {
    if (this.remaining < 1) return undefined;
    return this.bytes[this.cursor];
  }

  readUint8(): number {
    this.ensure(1);
    const val = this.bytes[this.cursor];
    this.cursor += 1;
    return val;
  }

  readUint16BE(): number {
    this.ensure(2);
    const val = this.view.getUint16(this.cursor, false);
    this.cursor += 2;
    return val;
  }

  readUint16LE(): number {
    this.ensure(2);
    const val = this.view.getUint16(this.cursor, true);
    this.cursor += 2;
    return val;
  }

  readUint32BE(): number {
    this.ensure(4);
    const val = this.view.getUint32(this.cursor, false);
    this.cursor += 4;
    return val;
  }

  readUint32LE(): number {
    this.ensure(4);
    const val = this.view.getUint32(this.cursor, true);
    this.cursor += 4;
    return val;
  }

  readBytes(len: number): Uint8Array {
    this.ensure(len);
    const slice = this.bytes.subarray(this.cursor, this.cursor + len);
    this.cursor += len;
    return slice;
  }

  readFixedString(len: number): string {
    const raw = this.readBytes(len);
    let end = raw.length;
    for (let i = 0; i < raw.length; i++) {
      if (raw[i] === 0) {
        end = i;
        break;
      }
    }
    return textDecoder.decode(raw.subarray(0, end)).trim();
  }

  private ensure(n: number): void {
    if (n < 0 || this.cursor + n > this.bytes.byteLength) {
      throw new PatParseError(
        'TRUNCATED_FILE',
        `Unexpected EOF at offset ${this.cursor}: needed ${n} byte(s), only ${this.remaining} remaining.`,
        { filename: this.filename, offset: this.cursor },
      );
    }
  }
}

/**
 * Decodes Seaward's 16-bit decimal float word:
 * - bits 15..14: negative power-of-10 exponent (0..3)
 * - bits 13..0: unsigned integer significand (0..16383)
 */
export function decodeSeawardDecimal16(word: number): number {
  const exponent = (word >>> 14) & 0x03;
  const significand = word & 0x3fff;
  const scale = 10 ** exponent;
  return Number((significand / scale).toFixed(exponent));
}

/**
 * Marsaglia Xorshift128 PRNG used by Seaward .gar stream obfuscation.
 */
export function createXorshift128(
  seedX: number,
  seedY: number,
  seedZ = 521288629,
  seedW = 88675123,
): () => number {
  let x = seedX >>> 0;
  let y = seedY >>> 0;
  let z = seedZ >>> 0;
  let w = seedW >>> 0;

  return () => {
    const t = (x ^ ((x << 11) >>> 0)) >>> 0;
    x = y;
    y = z;
    z = w;
    w = (w ^ (w >>> 19) ^ (t ^ (t >>> 8))) >>> 0;
    return w;
  };
}

export function sumBytes16(bytes: Uint8Array): number {
  let sum = 0;
  for (let i = 0; i < bytes.byteLength; i++) {
    sum = (sum + bytes[i]) & 0xffff;
  }
  return sum;
}

export function bytesToHex(bytes: Uint8Array): string {
  let hex = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

/**
 * Sniffs actual image format from magic bytes rather than trusting filename extensions.
 */
export function sniffImageMimeType(bytes: Uint8Array): string | null {
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    bytes.byteLength >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  if (
    bytes.byteLength >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return 'image/gif';
  }
  if (bytes.byteLength >= 14 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, 14);
    const declaredSize = view.getUint32(2, true);
    const pixelOffset = view.getUint32(10, true);
    if (
      declaredSize >= 14 &&
      declaredSize <= bytes.byteLength &&
      pixelOffset >= 14 &&
      pixelOffset <= declaredSize
    ) {
      return 'image/bmp';
    }
  }
  return null;
}

/**
 * Sanitizes an archive entry filename against Zip-Slip / path traversal and control bytes.
 */
export function sanitizeArchiveFilename(raw: string): string {
  const stripped = raw
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/\\/g, '/');
  const segments = stripped.split('/').filter((s) => s && s !== '.' && s !== '..');
  let base = segments[segments.length - 1] ?? 'entry.bin';
  base = base.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^\.+/, '');
  return base || 'entry.bin';
}

export function isPrintableTextBytes(bytes: Uint8Array, minLen = 10): boolean {
  const n = Math.min(bytes.byteLength, 512);
  if (n < minLen) return false;
  for (let i = 0; i < n; i++) {
    if (bytes[i] === 0) return false;
  }
  return true;
}
