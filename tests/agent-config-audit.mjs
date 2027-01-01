// agent-config-audit.mjs — E4 scanner for the DEVELOPMENT COCKPIT.
//
// The MCP/tooling doctrine (AGENTS.md §12) is a binding retention triple:
// charter text + opencode.json `mcp:` block + sanity guards. Until now nothing
// watched opencode.json itself or the plugin/agent/command files — a silent
// edit could drop a reference, weaken a launch command, or re-add a banned
// data-plane MCP without any gate noticing. This scanner pins those four
// files by SHA-256 and re-checks the doctrine contracts.
//
// Usage: node tests/agent-config-audit.mjs [repoRoot]
// Exit 0 = intact; exit 2 = drift or contract violation.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = process.argv[2] ? path.resolve(process.argv[2]) : path.resolve(here, '..');
const findings = [];
const fail = (m) => findings.push(m);

const manifestPath = path.join(repo, 'tests', 'agent-config-manifest.json');
if (!fs.existsSync(manifestPath)) {
  console.error('agent-config-audit: missing tests/agent-config-manifest.json');
  process.exit(2);
}
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

// 1. Byte integrity of the four cockpit files.
for (const [rel, expected] of Object.entries(manifest.files)) {
  const file = path.join(repo, rel);
  if (!fs.existsSync(file)) { fail(`MISSING ${rel}`); continue; }
  const actual = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  if (actual !== expected) fail(`DRIFT ${rel} (expected ${expected.slice(0, 12)}…, got ${actual.slice(0, 12)}…)`);
}

// 2. Doctrine contracts — verified from the parsed config, not just hashes.
const cfgPath = path.join(repo, 'opencode.json');
const cfg = fs.existsSync(cfgPath) ? JSON.parse(fs.readFileSync(cfgPath, 'utf8')) : {};
for (const i of ['AGENTS.md', 'HISTORY.md', 'VERSION', 'ARCHITECTURE.md']) {
  if (!(cfg.instructions || []).includes(i)) fail(`instruction missing: ${i}`);
}
if (!(cfg.plugin || []).includes('./.opencode/plugin/audit.ts')) fail('audit plugin missing from config');
if (!cfg.command || !cfg.command.audit) fail('command.audit missing');

const launches = {
  playwright: '@playwright/mcp',
  'chrome-devtools': 'chrome-devtools-mcp@latest',
  context7: '@upstash/context7-mcp',
  w3c: '@shuji-bonji/w3c-mcp',
  lighthouse: '@danielsogl/lighthouse-mcp',
  openstreetmap: '@cyanheads/openstreetmap-mcp-server',
  tailwindcss: 'tailwindcss-mcp-server',
  // 1.17.16 MCP repair: pinned — latest tarball crashes ENOENT on missing
  // dist/data/catalog/component-stacks.json (proven 2027-01-01); @1.8.0 is
  // the doctrine-verified version (§12). Consciously revised per §1.6.
  'basecoat-ui': '@intellmedia/basecoat-ui-mcp@1.8.0',
};
for (const [name, pkg] of Object.entries(launches)) {
  const s = (cfg.mcp || {})[name];
  if (!s) { fail(`mcp missing: ${name}`); continue; }
  if (s.enabled !== true) fail(`mcp disabled: ${name}`);
  const c = s.command;
  if (!Array.isArray(c) || c[0] !== 'npx' || c[1] !== '-y' || c[2] !== pkg) {
    fail(`mcp launch drift: ${name} expected npx -y ${pkg}`);
  }
}
const github = (cfg.mcp || {}).github;
if (!github || github.type !== 'remote') fail('mcp missing/bad: github (remote)');
if ((cfg.mcp || {}).geoapify) fail('banned data-plane MCP re-added: geoapify');
for (const banned of ['open-meteo-mcp', 'weather-mcp', 'geocoding-mcp']) {
  if (Object.keys(cfg.mcp || {}).some(k => k.includes(banned))) fail(`banned data-plane MCP: ${banned}`);
}

if (findings.length) {
  console.error(`agent-config-audit: FAIL — ${findings.length} finding(s):\n  - ${findings.join('\n  - ')}`);
  process.exit(2);
}
console.log(`agent-config-audit: PASS — ${Object.keys(manifest.files).length} pinned files, ${Object.keys(launches).length + 1} MCP contracts intact`);
