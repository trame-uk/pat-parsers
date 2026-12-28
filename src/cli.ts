import fs from 'node:fs';
import path from 'node:path';
import { PatParseError } from './errors.js';
import { DEFAULT_LIMITS } from './limits.js';
import { parsePatFile } from './registry.js';
import { sanitizeTerminalText } from './text.js';
import type { ExtractedPhoto, ParseMode } from './types.js';

export interface CliIo {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
}

const DEFAULT_IO: CliIo = {
  stdout: (line) => console.log(line),
  stderr: (line) => console.error(line),
};

const ALLOWED_PHOTO_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp']);

function printHelp(io: CliIo): void {
  io.stdout(
    [
      'pat-parsers — Inspect UK PAT/EET meter files locally (zero upload)',
      '',
      'Usage:',
      '  pat-parsers inspect <file> [--json] [--recover] [--extract-photos <dir>] [--overwrite]',
      '',
      'Options:',
      '  --json                   Emit JSON summary to stdout',
      '  --recover                Salvage damaged files instead of failing on integrity errors',
      '  --extract-photos <dir>   Safely extract validated archive photos (refuses overwrites & file symlinks)',
      '  --overwrite              Allow overwriting existing regular files during --extract-photos',
      '',
      'Supported formats:',
      '  Seaward Apollo (.gar / .sss), PrimeTest/Europa/Supernova (.sss / .txt),',
      '  Fluke 6500 / 6500-2 (.flk), Kewtech KT74/77 (.txt), Megger & universal (.csv)',
    ].join('\n'),
  );
}

/**
 * Safely writes an extracted photo inside `outDir`, enforcing allowed image extensions,
 * path containment, and `O_NOFOLLOW | O_EXCL` so existing files and target symlinks are never overwritten.
 */
export function writePhotoSafely(
  outDir: string,
  photo: Pick<ExtractedPhoto, 'filename' | 'bytes'>,
  options?: { overwrite?: boolean },
): string {
  const ext = path.extname(photo.filename).toLowerCase();
  if (!ALLOWED_PHOTO_EXTENSIONS.has(ext)) {
    throw new PatParseError(
      'INTEGRITY_ERROR',
      `Refusing to extract photo with non-image extension "${photo.filename}".`,
    );
  }

  const resolvedDir = path.resolve(outDir);
  fs.mkdirSync(resolvedDir, { recursive: true });

  const targetPath = path.resolve(resolvedDir, photo.filename);
  const rel = path.relative(resolvedDir, targetPath);
  if (rel.startsWith('..') || path.isAbsolute(rel) || rel.includes(path.sep)) {
    throw new PatParseError(
      'INTEGRITY_ERROR',
      `Refusing to extract photo outside target directory: "${photo.filename}".`,
    );
  }

  let existingStat: fs.Stats | null = null;
  try {
    existingStat = fs.lstatSync(targetPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }

  if (existingStat) {
    if (existingStat.isSymbolicLink()) {
      throw new PatParseError(
        'INTEGRITY_ERROR',
        `Refusing to write extracted photo through symlink "${targetPath}".`,
      );
    }
    if (!existingStat.isFile()) {
      throw new PatParseError(
        'INTEGRITY_ERROR',
        `Refusing to overwrite non-regular destination "${targetPath}".`,
      );
    }
    if (!options?.overwrite) {
      throw new PatParseError(
        'INTEGRITY_ERROR',
        `Destination photo already exists: "${targetPath}". Pass --overwrite to replace existing files.`,
      );
    }
  }

  const noFollow = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
  const flags = options?.overwrite
    ? fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | noFollow
    : fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollow;

  const fd = fs.openSync(targetPath, flags, 0o600);
  try {
    fs.writeFileSync(fd, photo.bytes);
  } finally {
    fs.closeSync(fd);
  }
  return targetPath;
}

/**
 * Pure importable CLI entrypoint (zero top-level side effects).
 */
export function runCli(argv: string[], io: CliIo = DEFAULT_IO): number {
  const args = argv.slice(2);
  if (args.length === 0 || args.includes('-h') || args.includes('--help')) {
    printHelp(io);
    return 0;
  }

  const command = args[0] === 'inspect' ? args.slice(1) : args;
  const jsonOutput = command.includes('--json');
  const recoverMode = command.includes('--recover');
  const overwrite = command.includes('--overwrite');
  const extractIdx = command.indexOf('--extract-photos');
  const extractDir = extractIdx !== -1 ? command[extractIdx + 1] : undefined;

  if (extractIdx !== -1 && (!extractDir || extractDir.startsWith('-'))) {
    io.stderr('Error: --extract-photos requires a destination directory.');
    return 1;
  }

  const fileArg = command.find(
    (a, idx) => !a.startsWith('-') && (extractIdx === -1 || idx !== extractIdx + 1),
  );

  if (!fileArg) {
    io.stderr('Error: Please provide a file path.');
    printHelp(io);
    return 1;
  }

  const absPath = path.resolve(fileArg);
  if (!fs.existsSync(absPath)) {
    io.stderr(`Error: File not found: ${sanitizeTerminalText(absPath)}`);
    return 1;
  }

  try {
    const stat = fs.statSync(absPath);
    if (!stat.isFile()) {
      io.stderr(`Error: Path is not a regular file: ${sanitizeTerminalText(absPath)}`);
      return 1;
    }
    if (stat.size > DEFAULT_LIMITS.maxInputBytes) {
      throw new PatParseError(
        'LIMIT_EXCEEDED',
        `File size ${stat.size} bytes exceeds default CLI input limit (${DEFAULT_LIMITS.maxInputBytes} bytes).`,
        path.basename(absPath),
      );
    }

    const buf = fs.readFileSync(absPath);
    const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    const mode: ParseMode = recoverMode ? 'recover' : 'strict';
    const batch = parsePatFile(bytes, path.basename(absPath), { mode });

    if (extractDir && batch.photos.length > 0) {
      for (const photo of batch.photos) {
        writePhotoSafely(extractDir, photo, { overwrite });
      }
    }

    if (jsonOutput) {
      const printable = {
        ...batch,
        photos: batch.photos.map(({ id, rawFilename, filename, mimeType, sizeBytes }) => ({
          id,
          rawFilename,
          filename,
          mimeType,
          sizeBytes,
        })),
      };
      io.stdout(JSON.stringify(printable, null, 2));
      return 0;
    }

    const passCount = batch.records.filter(
      (r) => r.overallOutcome === 'PASS' && r.integrity.status !== 'CORRUPT',
    ).length;
    const failCount = batch.records.filter((r) => r.overallOutcome === 'FAIL').length;
    const unknownCount = batch.records.filter((r) => r.overallOutcome === 'UNKNOWN').length;
    const corruptCount = batch.records.filter((r) => r.integrity.status === 'CORRUPT').length;
    const sites = Array.from(
      new Set(batch.records.map((r) => r.siteName).filter((s): s is string => Boolean(s))),
    );

    io.stdout(`File:       ${sanitizeTerminalText(batch.filename)}`);
    io.stdout(`Format:     ${sanitizeTerminalText(batch.sourceFormat)}`);
    io.stdout(`Integrity:  ${batch.integrity.status} (${batch.integrity.mode})`);
    if (batch.instrumentModel) {
      const model = sanitizeTerminalText(batch.instrumentModel);
      const serial = batch.instrumentSerial ? sanitizeTerminalText(batch.instrumentSerial) : '';
      io.stdout(`Instrument: ${model}${serial ? ` (S/N ${serial})` : ''}`);
    }
    const counts = [`${passCount} pass`, `${failCount} fail`];
    if (unknownCount > 0) counts.push(`${unknownCount} unknown`);
    if (corruptCount > 0) counts.push(`${corruptCount} corrupt`);
    io.stdout(`Records:    ${batch.records.length} (${counts.join(', ')})`);
    io.stdout(
      `Sites:      ${sites.length}${sites.length > 0 ? ` (${sites.slice(0, 5).map(sanitizeTerminalText).join(', ')}${sites.length > 5 ? ', …' : ''})` : ''}`,
    );
    if (batch.photos.length > 0) {
      io.stdout(
        `Photos:     ${batch.photos.length}${extractDir ? ` (extracted to ${sanitizeTerminalText(path.resolve(extractDir))})` : ''}`,
      );
    }
    if (batch.warnings.length > 0) {
      io.stdout(`Warnings:   ${batch.warnings.length}`);
      for (const w of batch.warnings.slice(0, 5)) {
        io.stdout(`  - ${sanitizeTerminalText(w)}`);
      }
    }
    return 0;
  } catch (err) {
    if (err instanceof PatParseError) {
      io.stderr(`[${err.code}] ${sanitizeTerminalText(err.message)}`);
    } else {
      io.stderr(sanitizeTerminalText(err instanceof Error ? err.message : String(err)));
    }
    return 1;
  }
}
