# `@patworks/parsers`

TypeScript parsers for UK PAT testing meters (Seaward, Fluke, Kewtech, Megger CSV).

Runs locally in Node.js (20+) and browsers. One dependency (`fflate`). Built by **PatWorks** (**Trame Software Ltd**).

## Install

```bash
npm install @patworks/parsers
```

ESM-only (`"type": "module"`).

## Usage

```ts
import fs from 'node:fs';
import { parsePatFile, photoToDataUrl } from '@patworks/parsers';

const bytes = new Uint8Array(fs.readFileSync('ApolloDownload.gar'));
const batch = parsePatFile(bytes, 'ApolloDownload.gar');

console.log(batch.sourceFormat);    // 'SEAWARD_GAR'
console.log(batch.records.length);  // parsed test records
console.log(batch.photos.length);   // extracted appliance photos

for (const record of batch.records) {
  console.log(record.assetCode, record.overallOutcome, record.readings, record.subTests);
}

// Convert extracted photos to Data URLs on demand
if (batch.photos[0]) {
  const dataUrl = photoToDataUrl(batch.photos[0]);
}
```

## CLI

```bash
npx pat-parsers inspect ApolloDownload.gar
npx pat-parsers inspect ApolloDownload.gar --json
npx pat-parsers inspect ApolloDownload.gar --recover
npx pat-parsers inspect ApolloDownload.gar --extract-photos ./photos
```

## Supported Formats

| Meter | Format | Notes |
| --- | --- | --- |
| **Seaward Apollo 400 / 500+ / 600+** | `.gar`, `.sss` | Unpacks archives, embedded photos, multi-way sequences, and visual/electrical steps |
| **Seaward PrimeTest / Europa / Supernova** | `.sss` (v1 & v2), `.txt` | Binary big-endian downloads and PrimeTest 300/350 ASCII exports |
| **Fluke 6500 / 6500-2 / Robin** | `.flk` | Wrapped text fields, test limits, `PROBE PELV`, and skipped steps |
| **Kewtech KT74 / KT77** | `.txt` | Line-oriented ASCII exports |
| **Megger & Universal PAT** | `.csv` | Strict RFC-4180 CSV with case-sensitive unit handling |
| **Seaward PATGuard 3** | `.mdb` | Microsoft Access header detection |

## Safety Defaults

- **Never fakes a `PASS`:** Missing, skipped, corrupt, or unrecognized results stay `UNKNOWN` (or throw `PatParseError` in strict mode).
- **Failures never disappear:** Any failing sub-test forces `overallOutcome = 'FAIL'` and flags contradictions if the meter reported `PASS`.
- **No invented metadata:** Missing or invalid dates (like `31/02/2026`), sites, testers, and retest intervals stay `undefined`.
- **Strict by default, recovery opt-in:** Pass `{ mode: 'recover' }` to salvage damaged legacy files with per-record `integrity` status and `diagnostics[]`.
- **Raw + summarized:** Every record keeps both its ordered `subTests[]` and worst-case `readings`. Statutory IET 5th Edition compliance checks belong in your app.

## Custom Formats & Test Fixtures

Register custom meter parsers on an isolated registry:

```ts
import { createParserRegistry } from '@patworks/parsers';

const registry = createParserRegistry();
registry.register({
  id: 'metrel-custom',
  name: 'Metrel Export',
  vendor: 'Metrel',
  format: 'METREL',
  extensions: ['.mtrl'],
  canParse: (_bytes, filename) => filename.endsWith('.mtrl'),
  parse: (_bytes, filename) => { /* return ParsedBatch */ },
});
```

Synthetic binary encoders (`encodeApolloSss`, `encodeLegacySssV1`, `encodeLegacySssV2`, `packGarArchive`) are available from `@patworks/parsers/testing`.

## Sample Files Welcome

Have an anonymized export from a meter or firmware version not listed above? Open an issue or PR with client/site details removed so we can add it to the test suite.

## License

MIT — see [LICENSE](./LICENSE) and [NOTICE](./NOTICE).
