import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pat-parsers-pack-'));

function walkFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else out.push(full);
  }
  return out;
}

const childNpmEnv = { ...process.env };
delete childNpmEnv.npm_config_json;
delete childNpmEnv.npm_config_dry_run;
delete childNpmEnv.NPM_CONFIG_JSON;
delete childNpmEnv.NPM_CONFIG_DRY_RUN;

try {
  console.log('1. Packing @patworks/parsers tarball...');
  execFileSync('npm', ['pack', '--pack-destination', tmpDir], {
    cwd: pkgDir,
    encoding: 'utf8',
    env: childNpmEnv,
  });
  const tgzName = fs.readdirSync(tmpDir).find((f) => f.endsWith('.tgz'));
  if (!tgzName) throw new Error('npm pack produced no .tgz tarball');
  const tgzPath = path.join(tmpDir, tgzName);

  console.log(`2. Extracting and inspecting tarball contents (${tgzName})...`);
  const extractDir = path.join(tmpDir, 'extracted');
  fs.mkdirSync(extractDir, { recursive: true });
  execFileSync('tar', ['-xzf', tgzPath, '-C', extractDir]);

  const unpackedRoot = path.join(extractDir, 'package');
  const unpackedFiles = walkFiles(unpackedRoot).map((f) =>
    path.relative(unpackedRoot, f).replace(/\\/g, '/'),
  );

  const requiredFiles = [
    'package.json',
    'README.md',
    'LICENSE',
    'NOTICE',
    'dist/index.js',
    'dist/index.d.ts',
    'dist/testing.js',
    'dist/testing.d.ts',
    'dist/cli.js',
    'dist/cli.d.ts',
    'dist/bin.js',
  ];
  for (const req of requiredFiles) {
    if (!unpackedFiles.includes(req)) {
      throw new Error(`Missing required file in npm tarball: ${req}`);
    }
  }
  if (unpackedFiles.some((f) => f.endsWith('.d.ts.map'))) {
    throw new Error('Unexpected .d.ts.map file in tarball referencing missing src/');
  }

  // Verify EVERY packed .js.map inside the extracted tarball embeds inline sourcesContent
  const mapFiles = unpackedFiles.filter((f) => f.endsWith('.js.map'));
  if (mapFiles.length === 0) {
    throw new Error('Expected .js.map files in packed tarball');
  }
  for (const mapRel of mapFiles) {
    const mapJson = JSON.parse(fs.readFileSync(path.join(unpackedRoot, mapRel), 'utf8'));
    if (
      !Array.isArray(mapJson.sourcesContent) ||
      mapJson.sourcesContent.length === 0 ||
      mapJson.sourcesContent.some((s) => typeof s !== 'string' || s.length === 0)
    ) {
      throw new Error(`Packed source map ${mapRel} does not embed non-empty inline sourcesContent`);
    }
  }
  console.log(`   Verified ${mapFiles.length} packed .js.map files embed inline sourcesContent.`);

  console.log('3. Installing packed tarball into isolated consumer directory...');
  const consumerDir = path.join(tmpDir, 'consumer');
  fs.mkdirSync(consumerDir, { recursive: true });
  fs.writeFileSync(
    path.join(consumerDir, 'package.json'),
    JSON.stringify({ name: 'smoke-consumer', private: true, type: 'module' }, null, 2),
  );
  execFileSync('npm', ['install', '--no-audit', '--no-fund', tgzPath], {
    cwd: consumerDir,
    stdio: 'inherit',
    env: childNpmEnv,
  });

  console.log('4. Running isolated ESM + CLI + side-effect runtime smoke test...');
  const smokeScript = `
    import assert from 'node:assert/strict';
    import { parsePatFile, PatParseError } from '@patworks/parsers';
    import { encodeApolloSss, packGarArchive } from '@patworks/parsers/testing';
    import { runCli } from '@patworks/parsers/cli';

    assert.equal(process.exitCode, undefined);

    const sss = encodeApolloSss({
      instrumentModel: 'Apollo 600+',
      instrumentSerial: 'SMOKE-1',
      records: [{
        assetCode: 'SMK-001',
        equipmentClass: 'CLASS_I',
        overallOutcome: 'PASS',
        testDate: '2026-12-20T09:00:00Z',
        readings: { earthContinuityOhms: 0.05, earthContinuityPass: true },
      }],
    });
    const gar = packGarArchive([{ filename: 'TestResults.sss', timestamp: 1234, data: sss }]);
    const batch = parsePatFile(gar, 'smoke.gar');
    assert.equal(batch.sourceFormat, 'SEAWARD_GAR');
    assert.equal(batch.integrity.status, 'OK');
    assert.equal(batch.records.length, 1);
    assert.equal(batch.records[0].overallOutcome, 'PASS');
    assert.ok(PatParseError);

    let out = '';
    const exit = runCli(['node', 'pat-parsers', '--help'], {
      stdout: (s) => { out += s; },
      stderr: () => {},
    });
    assert.equal(exit, 0);
    assert.ok(out.includes('pat-parsers'));
    console.log('ESM + testing + cli smoke test PASSED');
  `;
  const smokePath = path.join(consumerDir, 'smoke.mjs');
  fs.writeFileSync(smokePath, smokeScript);
  execFileSync(process.execPath, [smokePath], { cwd: consumerDir, stdio: 'inherit' });

  console.log('5. Running isolated TypeScript (NodeNext) consumer typecheck...');
  const tsConsumerPath = path.join(consumerDir, 'consumer.ts');
  fs.writeFileSync(
    tsConsumerPath,
    `
import { parsePatFile, createParserRegistry, type ParsedBatch, type ParseOptions } from '@patworks/parsers';
import { encodeApolloSss, packGarArchive } from '@patworks/parsers/testing';
import { runCli } from '@patworks/parsers/cli';

const opts: ParseOptions = { mode: 'strict', includePhotoDataUrls: false };
const reg = createParserRegistry();
const sss = encodeApolloSss({
  instrumentModel: 'Apollo 600+',
  instrumentSerial: 'TS-1',
  records: [{ assetCode: 'A1', equipmentClass: 'CLASS_I', overallOutcome: 'PASS', readings: {} }],
});
const gar = packGarArchive([{ filename: 'TestResults.sss', timestamp: 1, data: sss }]);
const batch: ParsedBatch = reg.parse(gar, 't.gar', opts);
const batch2: ParsedBatch = parsePatFile(gar, 't.gar', opts);
const code: number = runCli(['node', 'pat-parsers', '--help']);
void batch;
void batch2;
void code;
`,
  );
  fs.writeFileSync(
    path.join(consumerDir, 'tsconfig.json'),
    JSON.stringify(
      {
        compilerOptions: {
          target: 'ES2022',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          strict: true,
          noEmit: true,
        },
        include: ['consumer.ts'],
      },
      null,
      2,
    ),
  );
  const tscBin = path.resolve(pkgDir, 'node_modules/.bin/tsc');
  execFileSync(tscBin, ['-p', path.join(consumerDir, 'tsconfig.json')], {
    cwd: consumerDir,
    stdio: 'inherit',
  });
  console.log('   TypeScript NodeNext consumer check PASSED.');

  console.log('6. Verifying CLI binary execution from node_modules/.bin/pat-parsers...');
  const binPath = path.join(consumerDir, 'node_modules', '.bin', 'pat-parsers');
  const helpOut = execFileSync(binPath, ['--help'], { cwd: consumerDir, encoding: 'utf8' });
  if (!helpOut.includes('pat-parsers')) {
    throw new Error('CLI binary did not print expected help output');
  }
  console.log('Tarball verification PASSED!');
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
