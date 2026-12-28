import { PatParseError } from './errors.js';
import { isFlukeFlk, parseFlukeFlk } from './fluke/flk.js';
import { isKewtechAscii, parseKewtechAscii } from './kewtech/ascii.js';
import { enforceInputLimit, resolveParseOptions } from './limits.js';
import { isApolloSss, parseApolloSss } from './seaward/apolloSss.js';
import { isGarArchive, parseGarArchive, photoToDataUrl } from './seaward/gar.js';
import { isLegacySss, parseLegacySss } from './seaward/legacySss.js';
import { inspectPatGuardMdb, isPatGuardMdb } from './seaward/mdb.js';
import { isSeawardAscii, parseSeawardAscii } from './seaward/primeTestAscii.js';
import type { ParsedBatch, ParseOptions, ParserPlugin } from './types.js';
import { isLikelyCsv, parsePatCsv } from './universal/csv.js';

export { photoToDataUrl };

export const seawardGarPlugin: ParserPlugin = {
  id: 'seaward-gar',
  name: 'Seaward Apollo (.gar)',
  vendor: 'Seaward',
  format: 'SEAWARD_GAR',
  extensions: ['.gar'],
  priority: 100,
  canParse: (bytes) => isGarArchive(bytes),
  parse: (bytes, filename, options) => parseGarArchive(bytes, filename, options),
};

export const seawardApolloSssPlugin: ParserPlugin = {
  id: 'seaward-sss-apollo',
  name: 'Seaward Apollo 400 / 500+ / 600+ (.sss)',
  vendor: 'Seaward',
  format: 'SEAWARD_SSS_APOLLO',
  extensions: ['.sss'],
  priority: 100,
  canParse: (bytes) => isApolloSss(bytes),
  parse: (bytes, filename, options) => parseApolloSss(bytes, filename, options),
};

export const seawardLegacySssPlugin: ParserPlugin = {
  id: 'seaward-sss-legacy',
  name: 'Seaward PrimeTest / Europa / Supernova (.sss)',
  vendor: 'Seaward',
  format: 'SEAWARD_SSS_LEGACY',
  extensions: ['.sss'],
  priority: 100,
  canParse: (bytes, filename) => isLegacySss(bytes, filename),
  parse: (bytes, filename, options) => parseLegacySss(bytes, filename, options),
};

export const flukeFlkPlugin: ParserPlugin = {
  id: 'fluke-flk',
  name: 'Fluke 6500 / 6500-2 / Robin (.flk)',
  vendor: 'Fluke',
  format: 'FLUKE_FLK',
  extensions: ['.flk'],
  priority: 100,
  canParse: (bytes, filename) => isFlukeFlk(bytes, filename),
  parse: (bytes, filename, options) => parseFlukeFlk(bytes, filename, options),
};

export const kewtechAsciiPlugin: ParserPlugin = {
  id: 'kewtech-ascii',
  name: 'Kewtech KT74 / KT77 (.txt)',
  vendor: 'Kewtech',
  format: 'KEWTECH_ASCII',
  extensions: ['.txt'],
  priority: 100,
  canParse: (bytes) => isKewtechAscii(bytes),
  parse: (bytes, filename, options) => parseKewtechAscii(bytes, filename, options),
};

export const seawardAsciiPlugin: ParserPlugin = {
  id: 'seaward-ascii',
  name: 'Seaward PrimeTest 300 / 350 ASCII (.txt)',
  vendor: 'Seaward',
  format: 'SEAWARD_ASCII',
  extensions: ['.txt'],
  priority: 100,
  canParse: (bytes) => isSeawardAscii(bytes),
  parse: (bytes, filename, options) => parseSeawardAscii(bytes, filename, options),
};

export const patGuardMdbPlugin: ParserPlugin = {
  id: 'patguard-mdb',
  name: 'Seaward PATGuard 3 (.mdb)',
  vendor: 'Seaward',
  format: 'PATGUARD_MDB',
  extensions: ['.mdb'],
  priority: 100,
  canParse: (bytes, filename) => isPatGuardMdb(bytes, filename),
  parse: (bytes, filename, options) => inspectPatGuardMdb(bytes, filename, options),
};

export const csvPatPlugin: ParserPlugin = {
  id: 'pat-csv',
  name: 'Megger / Universal PAT CSV (.csv)',
  vendor: 'Universal',
  format: 'CSV',
  extensions: ['.csv'],
  priority: 10,
  canParse: (bytes, filename) => isLikelyCsv(bytes, filename),
  parse: (bytes, filename, options) => parsePatCsv(bytes, filename, options),
};

export const DEFAULT_PARSERS: readonly ParserPlugin[] = [
  seawardGarPlugin,
  seawardApolloSssPlugin,
  seawardLegacySssPlugin,
  flukeFlkPlugin,
  kewtechAsciiPlugin,
  seawardAsciiPlugin,
  patGuardMdbPlugin,
  csvPatPlugin,
];

export class ParserRegistry {
  private readonly plugins: ParserPlugin[] = [];

  constructor(initialPlugins: readonly ParserPlugin[] = DEFAULT_PARSERS) {
    for (const plugin of initialPlugins) {
      this.register(plugin);
    }
  }

  register(plugin: ParserPlugin, options?: { replace?: boolean }): void {
    const existingIdx = this.plugins.findIndex((p) => p.id === plugin.id);
    if (existingIdx !== -1) {
      if (!options?.replace) {
        throw new Error(`Parser plugin with id "${plugin.id}" is already registered.`);
      }
      this.plugins[existingIdx] = plugin;
    } else {
      this.plugins.push(plugin);
    }
    this.plugins.sort((a, b) => (b.priority ?? 100) - (a.priority ?? 100));
  }

  listPlugins(): readonly ParserPlugin[] {
    return [...this.plugins];
  }

  detect(bytes: Uint8Array, filename = ''): ParserPlugin | null {
    for (const plugin of this.plugins) {
      if (plugin.canParse(bytes, filename)) {
        return plugin;
      }
    }
    return null;
  }

  parse(bytes: Uint8Array, filename = 'input.bin', options?: ParseOptions): ParsedBatch {
    const opts = resolveParseOptions(options, filename);
    enforceInputLimit(bytes, opts, filename);

    const plugin = this.detect(bytes, filename);
    if (!plugin) {
      throw new PatParseError(
        'UNSUPPORTED_FORMAT',
        `Unrecognised PAT file format for "${filename}". Supported formats: Seaward .gar/.sss/.txt, Fluke .flk, Kewtech .txt, PAT CSV, and PATGuard .mdb.`,
        filename,
      );
    }
    return plugin.parse(bytes, filename, options);
  }
}

export const defaultParserRegistry = new ParserRegistry(DEFAULT_PARSERS);

export function createParserRegistry(
  initialPlugins: readonly ParserPlugin[] = DEFAULT_PARSERS,
): ParserRegistry {
  return new ParserRegistry(initialPlugins);
}

export function detectPatFormat(bytes: Uint8Array, filename = ''): ParserPlugin | null {
  return defaultParserRegistry.detect(bytes, filename);
}

export function parsePatFile(
  bytes: Uint8Array,
  filename = 'input.bin',
  options?: ParseOptions,
): ParsedBatch {
  return defaultParserRegistry.parse(bytes, filename, options);
}
