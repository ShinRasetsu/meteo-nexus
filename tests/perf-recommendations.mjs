// perf-recommendations.mjs — precise, false-positive-free perf micro-opt scanner.
//
// The old inline regexes in audit-unified.mjs flagged three optimizations that
// were ALREADY SHIPPED (1.3.10 PERF-13/17 and PERF-17):
//   • hMagSq squared magnitude (30-mag-hooks.js:70)
//   • hoisted fetchOpts (02-fetch-wrapper.js:11)
//   • hoisted _CLOCK_FMT_OPTS (36-clock.js:7)
// This module detects only the OLD code shapes, so a clean tree reports
// "no perf micro-opts left" and a deliberate regression still gets flagged.
//
// CLI: node tests/perf-recommendations.mjs [--strict]
//   --strict exits 2 when any recommendation fires (used by verify-scanners).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function perfSuggestions(src) {
  const suggestions = [];
  // Old: Math.sqrt(cx*cx + cy*cy) < 5 at 30 Hz sensor cadence.
  if (/Math\.sqrt\(\s*cx\s*\*\s*cx\s*\+\s*cy\s*\*\s*cy\s*\)\s*<\s*5/.test(src)) {
    suggestions.push('Use hMagSq<25 vs Math.sqrt<5 index.html magnetometer (saves sqrt)');
  }
  // Brier observation save is gated on `changed`.
  if (!/if \(changed\)/.test(src) || !/_saveBrierLog/.test(src)) {
    suggestions.push('Gate brierRecordObservation with if(changed) to avoid 600-entry clone');
  }
  // fetchWithRetry spread hoist.
  if (!/fetchOpts = \{ \.\.\.options \}/.test(src)) {
    suggestions.push('Hoist fetchOpts spread outside retry loop in fetchWithRetry');
  }
  // Old inline clock options carried `second:` (86k literals/day). The two
  // remaining toLocaleTimeString calls are per-minute key-gated or fetch-
  // cadence fallbacks and do NOT carry `second`, so they stay unreported.
  if (/toLocaleTimeString\([^)]*\{\s*hour:[^}]*second:/.test(src)) {
    suggestions.push('Hoist toLocaleTimeString options literal (index.html syncClock) — 86k allocs/day');
  }
  return suggestions;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const src = fs.readFileSync(path.join(here, '_module_extract.mjs'), 'utf8');
  const s = perfSuggestions(src);
  console.log(s.length ? `Optimizations (${s.length}): ${s.join(' | ')}` : 'No perf micro-opts left — already shipped');
  if (s.length && process.argv.includes('--strict')) process.exit(2);
}
