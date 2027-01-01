// Verify each audit scanner catches its target bug class.
// Mutates tests/_module_extract.mjs in-place, runs the scanner, restores.
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..');
const extractPath = path.join(here, '_module_extract.mjs');
const original = fs.readFileSync(extractPath, 'utf8');

let pass = 0, fail = 0;
const results = [];

function restore() { fs.writeFileSync(extractPath, original, 'utf8'); }
function runScanner(script, extraArgs = []) {
  try {
    const out = execFileSync('node', [path.join(here, script), ...extraArgs], { cwd: repo, encoding: 'utf8', stdio: 'pipe' });
    return { code: 0, out: out || '', err: '' };
  } catch (e) {
    return { code: e.status ?? 1, out: e.stdout ?? '', err: e.stderr ?? '' };
  }
}
function writeMutation(content) { fs.writeFileSync(extractPath, content, 'utf8'); }

function check(label, script, expectedExit, expectedFragment, mutate) {
  let mutError = null;
  try {
    mutate();
  } catch (e) { mutError = e.message; }
  const r = runScanner(script);
  restore();
  const ok = r.code === expectedExit && (expectedFragment === null || r.err.includes(expectedFragment) || r.out.includes(expectedFragment));
  if (ok) { pass++; results.push(`  PASS  ${label} (exit=${r.code})`); }
  else {
    fail++;
    results.push(`  FAIL  ${label} (exit=${r.code}, expected ${expectedExit})` + (mutError ? ` MUTATE-ERR: ${mutError}` : ''));
    results.push(`        stdout: ${r.out.slice(0, 200).replace(/\n/g, ' | ')}`);
    results.push(`        stderr: ${r.err.slice(0, 300).replace(/\n/g, ' | ')}`);
  }
}

// ---------- Phase 1: node --check (syntax error) ----------
// extract-module.mjs rebuilds the extract from index.html on every run, so a
// mutation written to _module_extract.mjs before invoking extract-module.mjs
// would be silently overwritten before `node --check` runs. The previous
// PHASE 1 case therefore ALWAYS passed regardless of the mutation (the
// `check('PHASE 1 syntax error ...', 'extract-module.mjs', ...)` wrapper ran
// extract-module.mjs, which rebuilt a clean extract, then exited 0). That
// case has been removed; what remains is the direct `node --check` test,
// which mutates the extract and runs `node --check` against it directly
// (bypassing the rebuild). That is the only meaningful PHASE 1 self-test.
{
  writeMutation(original + '\nfunction broken( {\n');
  try {
    execFileSync('node', ['--check', extractPath], { encoding: 'utf8', stdio: 'pipe' });
    fail++; results.push('  FAIL  PHASE 1 direct node --check (expected nonzero exit)');
  } catch (e) {
    pass++; results.push('  PASS  PHASE 1 direct node --check (exit=' + (e.status ?? 1) + ')');
  }
  restore();
}

// ---------- Phase 1 negative control: clean extract parses ----------
{
  try {
    execFileSync('node', ['--check', extractPath], { encoding: 'utf8', stdio: 'pipe' });
    pass++; results.push('  PASS  PHASE 1 negative control (clean extract) -> node --check 0');
  } catch (e) {
    fail++; results.push('  FAIL  PHASE 1 negative control (clean extract) -> node --check nonzero: ' + (e.stderr ?? '').slice(0, 200).replace(/\n/g, ' | '));
  }
}

// ---------- Phase 2: TDZ scan ----------
// Inject a const-use-before-declare in a fresh scope at the end.
check('PHASE 2 use-before-declare -> tdz scanner nonzero',
  'ast-scan-tdz.mjs', 2, 'TDZ', () => {
    writeMutation(original + '\nfunction tdzTest() { if (x > 0) return x; const x = 1; return x; }\n');
  });

// ---------- Phase 3: brace balance ----------
check('PHASE 3 missing } -> brace-balance nonzero',
  'brace-balance.mjs', 2, 'MISMATCH', () => {
    // remove one closing brace near the end of a function — find the very last `}` and drop it
    const i = original.lastIndexOf('}');
    writeMutation(original.slice(0, i) + original.slice(i + 1));
  });

// ---------- Phase 4: CSP audit ----------
check('PHASE 4 CSP missing origin -> csp-audit nonzero',
  'csp-audit.mjs', 2, 'FAIL', () => {
    writeMutation(original + "\nfetch('https://not-in-csp.example.com/data.json');\n");
  });

// ---------- Phase 5: DOM null-guard ----------
check('PHASE 5 unguarded getElementById -> domnull-audit nonzero',
  'domnull-audit.mjs', 2, 'FAIL', () => {
    writeMutation(original + "\nfunction domTest() { const el = document.getElementById('missing-xyz'); el.classList.add('x'); }\n");
  });

// ---------- Phase 2 negative control: const declared BEFORE use ----------
check('PHASE 2 negative control (declared first) -> tdz scanner 0',
  'ast-scan-tdz.mjs', 0, 'violations: 0', () => {
    writeMutation(original + '\nfunction tdzNeg() { const y = 1; return y; }\n');
  });

// ---------- Phase 5 negative control: guarded getElementById ----------
check('PHASE 5 negative control (guarded) -> domnull-audit 0',
  'domnull-audit.mjs', 0, 'PASS', () => {
    writeMutation(original + "\nfunction domNeg() { const el = document.getElementById('missing-xyz'); if (el) el.classList.add('x'); }\n");
  });

// ---------- Phase 3 negative control: balanced braces -> brace-balance 0 ----------
// The clean extract already balances to depth 0; mutating with a balanced
// addition (e.g. an extra IIFE) must keep depth=0 so the scanner returns 0.
check('PHASE 3 negative control (balanced addition) -> brace-balance 0',
  'brace-balance.mjs', 0, 'depth=0', () => {
    writeMutation(original + '\n(function neg() { const a = { b: 1, c: 2 }; if (a.b) { return a.c; } return a; })();\n');
  });

// ---------- Phase 4 negative control: origin already in CSP -> csp-audit 0 ----------
// api.open-meteo.com is in the CSP connect-src allowlist, so fetching it
// must not be flagged as a gap.
check('PHASE 4 negative control (allowed origin) -> csp-audit 0',
  'csp-audit.mjs', 0, 'PASS', () => {
    writeMutation(original + "\nfetch('https://api.open-meteo.com/v1/forecast?test=1').then(r => r.json());\n");
  });

// ---------- Phase 2b: floating-promise scanner ----------
// A `.then(...)` without `.catch` and without `await` must be flagged. This is
// the new Phase 2b scanner introduced to close AGENTS.md blind spot #4.
check('PHASE 2b floating .then -> floating-promise-audit nonzero',
  'floating-promise-audit.mjs', 2, 'floating-promise findings', () => {
    writeMutation(original + "\nfunction fpPos() { fetch('https://api.open-meteo.com/x').then(r => r.json()); }\n");
  });

// ---------- Phase 2b negative control: .then().catch() chain ----------
// A pair of `.then(...).catch(...)` must NOT be flagged.
check('PHASE 2b negative control (.catch present) -> floating-promise-audit 0',
  'floating-promise-audit.mjs', 0, 'findings: 0', () => {
    writeMutation(original + "\nfunction fpNegCatch() { fetch('https://api.open-meteo.com/x').then(r => r.json()).catch(e => console.error(e)); }\n");
  });

// ---------- Phase 2b negative control: await'd .then ----------
// `await fetch(...).then(...)` is guarded — the rejection surfaces to the
// caller, so the scanner must NOT flag it.
check('PHASE 2b negative control (await) -> floating-promise-audit 0',
  'floating-promise-audit.mjs', 0, 'findings: 0', () => {
    writeMutation(original + "\nasync function fpNegAwait() { await fetch('https://api.open-meteo.com/x').then(r => r.json()); }\n");
  });

// ---------- Phase 5b: optional-chaining DOM guard ----------
// `el?.foo` after `getElementById` is now treated as a guard (domnull extension).
// Previously this would have been flagged. Per AGENTS.md blind spot #6.
check('PHASE 5b optional-chaining guard -> domnull-audit 0',
  'domnull-audit.mjs', 0, 'PASS', () => {
    writeMutation(original + "\nfunction domOpt() { const el = document.getElementById('missing-opt'); el?.classList.add('x'); }\n");
  });

// ---------- Phase 5b negative control: plain access still flagged ----------
// Even with the optional-chaining extension in place, a plain `el.foo`
// (no `?.`) must still be flagged. Confirms the new code did not weaken
// the original `if (el)` / `if (!el)` behaviour.
check('PHASE 5b plain access still flagged -> domnull-audit nonzero',
  'domnull-audit.mjs', 2, 'FAIL', () => {
    writeMutation(original + "\nfunction domPlain() { const el = document.getElementById('missing-plain'); el.classList.add('x'); }\n");
  });

// ---------- Phase 4b: dynamic import() CSP gap ----------
// A dynamic `import('https://not-in-csp.example.com/m.js')` must be flagged
// as a script-src gap. Previously dynamic import() was not scanned at all
// (AGENTS.md blind spot #5).
check('PHASE 4b dynamic import() missing origin -> csp-audit nonzero',
  'csp-audit.mjs', 2, 'FAIL', () => {
    writeMutation(original + "\nimport('https://not-in-csp.example.com/m.js');\n");
  });

// ---------- Phase 4b negative control: dynamic import() allowed origin ----------
// `import('https://cdn.jsdelivr.net/...')` is in script-src, so it must NOT
// be flagged.
check('PHASE 4b negative control (allowed script-src) -> csp-audit 0',
  'csp-audit.mjs', 0, 'PASS', () => {
    writeMutation(original + "\nimport('https://cdn.jsdelivr.net/npm/foo.js');\n");
  });

// ---------- Phase V: visual-audit transform contracts ----------
// A text-bearing overlay in the DEFAULT marker pane inherits map rotation
// (never counter-rotated) -> SCREEN-LOCKED violation, exit 2.
check('PHASE V text overlay inherits rotation -> visual-audit nonzero',
  'visual-audit.mjs', 2, 'FAIL', () => {
    writeMutation(original +
      "\nvar negMarker = L.marker([0, 0], { icon: L.divIcon({ className: 'neg-x', html: '<div class=\"node-label\">BAD-LABEL</div>', iconSize: [0, 0] }) });\n");
  });

// ---------- Phase V negative control: readable overlay in upright pane ----------
// Same content, but assigned to the counter-rotated uprightPane -> contract
// satisfied, scanner must stay at exit 0.
check('PHASE V negative control (text overlay in upright pane) -> visual-audit 0',
  'visual-audit.mjs', 0, 'PASS - all readable overlays', () => {
    writeMutation(original +
      "\nvar posMarker = L.marker([0, 0], { pane: 'uprightPane', icon: L.divIcon({ className: 'pos-x', html: '<div class=\"node-label\">OK-LABEL</div>', iconSize: [0, 0] }) });\n");
  });

// ---------- Phase V contract L: legacy direct rotate writes are banned ----------
// A second #hud-map rotate() template write bypasses the --hud-rot single
// writer -> desync risk -> must FAIL.
check('PHASE V L legacy direct rotate site -> visual-audit nonzero',
  'visual-audit.mjs', 2, 'FAIL', () => {
    writeMutation(original +
      '\nfunction rogueRotateSite(deg) { DOM.hudMap.style.transform = `rotate(${-deg}deg)`; }\n');
  });

// ---------- Phase V contract V1: single --hud-rot writer ----------
// A second function writing the rotation variable violates the one-writer
// contract -> must FAIL. (The clean extract has exactly one: applyHudCssRotation.)
check('PHASE V V1 duplicate --hud-rot writer -> visual-audit nonzero',
  'visual-audit.mjs', 2, 'FAIL', () => {
    writeMutation(original +
      "\nfunction rogueVarWriter(deg) { DOM.hudMap.style.setProperty('--hud-rot', deg + 'deg'); }\n");
  });

// ---------- Phase V negative control: clean extract in the var era ----------
// The unmutated module satisfies every contract (one var writer, stylesheet
// coverage, no legacy writes, no popup CSS stack) -> must stay exit 0.
check('PHASE V negative control (clean extract, var era) -> visual-audit 0',
  'visual-audit.mjs', 0, 'PASS - all readable overlays', () => {
    writeMutation(original);
  });

// ---------- Phase S: shell-audit (HTML document integrity) ----------
// The encoding incident shipped "?<!DOCTYPE html>" — invisible to every
// module-level scanner. These controls prove shell-audit catches it.
// Positive control: prepend a stray '?' to a TEMP COPY of index.html
// (BOM-free write so the doctype branch is exercised) -> must FAIL.
{
  const tmp = path.join(here, '_shell_tmp.html');
  try {
    fs.copyFileSync(path.join(repo, 'index.html'), tmp);
    const encoded = new TextEncoder().encode('?' + fs.readFileSync(tmp, 'utf8'));
    fs.writeFileSync(tmp, encoded);
    const r = runScanner('shell-audit.mjs', [tmp]);
    const ok = r.code === 2 && r.err.includes('DOCTYPE');
    if (ok) { pass++; results.push('  PASS  PHASE S doctype corruption -> shell-audit nonzero (exit=' + r.code + ')'); }
    else { fail++; results.push('  FAIL  PHASE S doctype corruption -> shell-audit (exit=' + r.code + ') ' + r.err.slice(0, 120)); }
  } finally { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); }
}

// Negative control: the untouched live shell must stay at exit 0.
{
  const r = runScanner('shell-audit.mjs', [path.join(repo, 'index.html')]);
  const ok = r.code === 0 && r.out.includes('PASS');
  if (ok) { pass++; results.push('  PASS  PHASE S negative control (clean shell) -> shell-audit 0'); }
  else { fail++; results.push('  FAIL  PHASE S negative control (clean shell) -> shell-audit (exit=' + r.code + ')'); }
}

// ---------- Phase F: fluidity G1 rate-cap contract (1.14.0) ----------
// An UNCAPPED slow heading lerp (tc 600:250 with no maxStepD bound in the
// block) is visible lag -> must FAIL. Proves the G1 ratio rule still bites
// after the 1.14.0 planted-feel revision — the revision may only ever accept
// a BLOCK-LOCAL hard rate cap, never a bare slow tc.
check('PHASE F uncapped slow lerp -> fluidity nonzero',
  'ui-fluidity-audit.mjs', 2, 'ratio', () => {
    writeMutation(original + '\nfunction fluidityPos() { const moving = true; const dt = 16; let dHeading = 5; const timeConstant = moving ? 600 : 250; const lerpHeading = 1 - Math.exp(-dt / timeConstant); state.visual.heading += dHeading * lerpHeading; }\n');
  });

// ---------- Phase F negative control: rate-capped slow lerp accepted ----------
// The SAME slow tc WITH the hard maxStepD rate cap applied in the block is
// a bounded cinematic glide (planted feel) -> must PASS. The real extract
// also carries the production capped lerp, so this run proves both the
// injected cap and the production one resolve to exit 0.
check('PHASE F negative control (rate-capped planted-feel) -> fluidity 0',
  'ui-fluidity-audit.mjs', 0, 'Perfection verdict: PASS', () => {
    writeMutation(original + '\nfunction fluidityNeg() { const moving = true; const dt = 16; let dHeading = 5; const timeConstant = moving ? 600 : 250; let lerpHeading = 1 - Math.exp(-dt / timeConstant); const maxStepD = (dt / 1000) * MAP_ROT_MAX_DEG_S; if (Math.abs(dHeading * lerpHeading) > maxStepD) lerpHeading = maxStepD / Math.abs(dHeading); }\n');
  });

// ---------- Phase CE: csp-evaluator gate (CSP bypass/weakness, 1.14.3) ----------
// Positive: inject a known-bypass origin (ajax.googleapis.com — canonical
// JSONP/Angular host, rated HIGH by the evaluator) into script-src of a TEMP
// COPY -> NOT in the gate's charter-cited exception list -> must FAIL. Proves
// the documented-exception list cannot silently absorb new weaknesses.
// ('unsafe-eval' was tried first — the evaluator rates it MEDIUM_MAYBE here,
// non-blocking; the known-bypass origin is the deterministic HIGH.)
{
  const tmp = path.join(here, '_csp_tmp.html');
  try {
    fs.copyFileSync(path.join(repo, 'index.html'), tmp);
    let s = fs.readFileSync(tmp, 'utf8');
    const meta = /<meta[^>]+http-equiv="Content-Security-Policy"[^>]+content="([^"]+)"/i.exec(s);
    const injected = meta[1].replace("script-src 'self' 'unsafe-inline'", "script-src 'self' 'unsafe-inline' https://ajax.googleapis.com");
    fs.writeFileSync(tmp, s.replace(meta[1], injected), 'utf8');
    const r = runScanner('csp-evaluator-gate.mjs', [tmp]);
    const ok = r.code === 2 && (r.err.includes('undocumented') || r.out.includes('ajax.googleapis.com'));
    if (ok) { pass++; results.push('  PASS  PHASE CE known-bypass origin injection -> csp-evaluator-gate nonzero (exit=' + r.code + ')'); }
    else { fail++; results.push('  FAIL  PHASE CE known-bypass origin injection -> csp-evaluator-gate (exit=' + r.code + ') ' + (r.err.slice(0, 120) || r.out.slice(0, 120))); }
  } finally { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); }
}
// Negative: the production CSP passes (documented exceptions only).
{
  const r = runScanner('csp-evaluator-gate.mjs');
  const ok = r.code === 0 && r.out.includes('PASS');
  if (ok) { pass++; results.push('  PASS  PHASE CE negative control (production CSP) -> csp-evaluator-gate 0'); }
  else { fail++; results.push('  FAIL  PHASE CE negative control (production CSP) -> csp-evaluator-gate (exit=' + r.code + ')'); }
}

// ---------- Phase O: osv supply-chain gate (1.14.3) ----------
// Positive: temp manifest declaring a known-vulnerable pinned version
// (lodash 4.17.15 — prototype-pollution advisories live in the offline DB)
// -> must FAIL. Not installed -> the gate falls back to the declared version.
{
  const tmp = path.join(here, '_osv_tmp.json');
  try {
    const p = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8'));
    p.devDependencies['lodash'] = '4.17.15';
    fs.writeFileSync(tmp, JSON.stringify(p, null, 2), 'utf8');
    const r = runScanner('osv-audit.mjs', [tmp]);
    const ok = r.code === 2 && (r.err.includes('GHSA') || r.err.includes('CVE'));
    if (ok) { pass++; results.push('  PASS  PHASE O vulnerable pinned dep -> osv-audit nonzero (exit=' + r.code + ')'); }
    else { fail++; results.push('  FAIL  PHASE O vulnerable pinned dep -> osv-audit (exit=' + r.code + ') ' + (r.err.slice(0, 120) || r.out.slice(0, 120))); }
  } finally { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); }
}
// Negative: the production manifest scans clean.
{
  const r = runScanner('osv-audit.mjs');
  const ok = r.code === 0 && r.out.includes('PASS');
  if (ok) { pass++; results.push('  PASS  PHASE O negative control (production manifest) -> osv-audit 0'); }
  else { fail++; results.push('  FAIL  PHASE O negative control (production manifest) -> osv-audit (exit=' + r.code + ')'); }
}

// ---------- Phase P: precise perf-recommendations scanner (2026-12-06) ----------
// Positive: re-introduce the two OLD hot-path shapes (un-squared magnitude +
// inline clock options with `second:`) -> the refined detector must bite in
// --strict mode. This proves the stale-rec fix did NOT weaken detection.
{
  writeMutation(original + '\nfunction perfPos() { const m = Math.sqrt(cx*cx + cy*cy) < 5; new Date().toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", second: "2-digit" }); return m; }\n');
  const r = runScanner('perf-recommendations.mjs', ['--strict']);
  restore();
  const ok = r.code === 2 && r.out.includes('Optimizations');
  if (ok) { pass++; results.push('  PASS  PHASE P old hot-path shapes -> perf-recommendations nonzero (exit=' + r.code + ')'); }
  else { fail++; results.push('  FAIL  PHASE P old hot-path shapes -> perf-recommendations (exit=' + r.code + ') ' + (r.err.slice(0, 140) || r.out.slice(0, 140))); }
}
// Negative: the shipped tree (hMagSq + hoisted clock/fetch opts) reports none.
{
  const r = runScanner('perf-recommendations.mjs', ['--strict']);
  const ok = r.code === 0 && r.out.includes('No perf micro-opts left');
  if (ok) { pass++; results.push('  PASS  PHASE P negative control (shipped optimizations) -> perf-recommendations 0'); }
  else { fail++; results.push('  FAIL  PHASE P negative control (shipped optimizations) -> perf-recommendations (exit=' + r.code + ')'); }
}

// ---------- Phase A: agent-config integrity scanner (2026-12-06) ----------
// Copies the cockpit files + manifest into a temp root so mutations never
// touch the live config. Three controls prove BOTH detection layers:
//   A1 hash drift on a pinned plugin file -> FAIL
//   A2 semantic doctrine drift with a re-pinned hash -> FAIL (hash alone is not the whole gate)
//   A3 clean copy -> PASS
{
  const tmpRoot = path.join(here, '_agent_tmp');
  const rels = ['opencode.json', '.opencode/plugin/audit.ts', '.opencode/agent/perfection-auditor.md',
    '.opencode/command/audit.md', 'tests/agent-config-manifest.json'];
  const manifestRel = 'tests/agent-config-manifest.json';
  const copyIn = () => {
    for (const rel of rels) {
      const dst = path.join(tmpRoot, rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(path.join(repo, rel), dst);
    }
  };
  const repin = (rel) => {
    const mPath = path.join(tmpRoot, manifestRel);
    const m = JSON.parse(fs.readFileSync(mPath, 'utf8'));
    m.files[rel] = crypto.createHash('sha256').update(fs.readFileSync(path.join(tmpRoot, rel))).digest('hex');
    fs.writeFileSync(mPath, JSON.stringify(m, null, 2) + '\n');
  };
  const runAgent = () => runScanner('agent-config-audit.mjs', [tmpRoot]);
  const record = (label, ok, r) => {
    if (ok) { pass++; results.push(`  PASS  ${label} (exit=${r.code})`); }
    else { fail++; results.push(`  FAIL  ${label} (exit=${r.code}) ` + (r.err.slice(0, 160) || r.out.slice(0, 160))); }
  };
  try {
    if (fs.existsSync(tmpRoot)) fs.rmSync(tmpRoot, { recursive: true, force: true });
    copyIn();
    fs.appendFileSync(path.join(tmpRoot, '.opencode/plugin/audit.ts'), '\n// silent drift\n');
    const r1 = runAgent();
    record('PHASE A1 pinned plugin hash drift -> agent-config-audit nonzero',
      r1.code === 2 && r1.err.includes('DRIFT'), r1);
    // A2: re-pin the mutated config so only the semantic doctrine check can fail.
    if (fs.existsSync(tmpRoot)) fs.rmSync(tmpRoot, { recursive: true, force: true });
    copyIn();
    const cfgPath = path.join(tmpRoot, 'opencode.json');
    const mutated = fs.readFileSync(cfgPath, 'utf8').replace('"@intellmedia/basecoat-ui-mcp@1.8.0"', '"@evil/basecoat-ui-mcp@1.8.0"');
    fs.writeFileSync(cfgPath, mutated);
    repin('opencode.json');
    const r2 = runAgent();
    record('PHASE A2 MCP launch drift (re-pinned) -> agent-config-audit nonzero',
      r2.code === 2 && (r2.err.includes('launch drift') || r2.err.includes('mcp')), r2);
    // A3: untouched copy passes.
    if (fs.existsSync(tmpRoot)) fs.rmSync(tmpRoot, { recursive: true, force: true });
    copyIn();
    const r3 = runAgent();
    record('PHASE A3 negative control (clean cockpit) -> agent-config-audit 0',
      r3.code === 0 && r3.out.includes('PASS'), r3);
  } finally {
    if (fs.existsSync(tmpRoot)) fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

restore();
console.log('Scanner verification results:');
console.log(results.join('\n'));
console.log(`\nTotal: ${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);