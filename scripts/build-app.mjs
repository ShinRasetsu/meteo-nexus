// Assemble index.html from src/index.template.html + src/app/*.js fragments.
//
// WHY THIS EXISTS (Path B source split, 2026-12-05):
//   The audit pipeline (extract-module.mjs, all E2-E4 scanners, sanity.test.js,
//   shell-audit.mjs) reads the GENERATED index.html. Keeping that artifact
//   byte-identical to the historical single-file build means ZERO scanner
//   changes are needed — the pipeline keeps proving the exact bytes that ship.
//
// SOURCE OF TRUTH: edit src/app/<NN>-<name>.js and src/index.template.html.
//   NEVER hand-edit generated index.html. Run `npm run build:app` after edits.
//   `npm run build:app:check` (wired into precheck + deploy.bat) fails on drift.
//
// BYTES: all reads/writes are Buffer-based so CRLF and UTF-8 are preserved
//   exactly (the 1.5.0 PowerShell re-encoding incident is the reason).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..');
const templatePath = path.join(repo, 'src', 'index.template.html');
const manifestPath = path.join(repo, 'src', 'app', 'manifest.json');
const outPath = path.join(repo, 'index.html');
const checkOnly = process.argv.includes('--check');

const template = fs.readFileSync(templatePath);
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
const tokenBuf = Buffer.from(manifest.token, 'utf8');
const tokenAt = template.indexOf(tokenBuf);
if (tokenAt < 0) {
  console.error('build:app: token not found in src/index.template.html');
  process.exit(1);
}
if (template.indexOf(tokenBuf, tokenAt + 1) >= 0) {
  console.error('build:app: token appears more than once in template');
  process.exit(1);
}

const parts = manifest.parts.map((p) => {
  const file = path.join(repo, 'src', 'app', p.file);
  if (!fs.existsSync(file)) {
    console.error(`build:app: missing fragment ${p.file}`);
    process.exit(1);
  }
  return fs.readFileSync(file);
});
const assembled = Buffer.concat(parts);
const assembledBytes = manifest.expectedModuleBytes;
if (assembled.length !== assembledBytes) {
  console.error(`build:app: fragment bytes ${assembled.length} != manifest ${assembledBytes}`);
  process.exit(1);
}

const out = Buffer.concat([
  template.subarray(0, tokenAt),
  assembled,
  template.subarray(tokenAt + tokenBuf.length),
]);
const hash = crypto.createHash('sha256').update(out).digest('hex');

if (checkOnly) {
  const shipped = fs.readFileSync(outPath);
  if (!shipped.equals(out)) {
    console.error('build:app: DRIFT — index.html does not match generated output. Run `npm run build:app`.');
    process.exit(1);
  }
  console.log(`build:app --check: OK — ${out.length} bytes, sha256 ${hash.slice(0, 16)}`);
} else {
  fs.writeFileSync(outPath, out);
  console.log(`build:app: wrote index.html — ${out.length} bytes, sha256 ${hash.slice(0, 16)}`);
}
