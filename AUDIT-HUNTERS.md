# AUDIT-HUNTERS.md - the E6 multi-hunter sweep

Institutionalised 2026-12-11 after two full-project rounds (v1.17.12 and the
follow-up) where parallel fresh-context hunters found defects no scanner can
see: a `getImageData` call that threw for every tile after `bmp.close()`, an
attribute-context injection the text-node escaper could not stop, a boot
baseline that wedged the GPS teleport gate. The scanners in `tests/` prove
structure; hunters probe MEANING. They are an E6 Judgement instrument
(AGENTS.md sec 0), not an automated gate.

## When to run

- The user asks to "audit the whole project" or "check every perspective".
- A release-class change touches many subsystems at once.
- Before a major bump, as an extra pair of eyes beyond the pipeline.
- **Default for any non-trivial audit, per user direction (2026-12-11):**
  independence is the point. Even when the orchestrator believes it can
  settle a question alone, a fresh-context perspective is dispatched anyway -
  self-audit alone is the exception, not the rule. Different perspectives
  understand the problem more deeply; the orchestrator's own conclusion is
  just one of the inputs.

Hunters never replace the mandatory pipeline (AGENTS.md sec 3). Run both.

## The contract (non-negotiable)

1. **Hunters are read-only.** Their instruction always includes: do not edit
   any file. The orchestrator applies fixes, not the hunters.
2. **Hunters propose; the auditor verifies.** Every candidate is hand-checked
   against source by the orchestrator before it is applied OR dismissed. A
   hunter's severity, scenario and fix are all treated as unverified claims.
   (E6 rule: findings are guilty until proven.)
3. **Proof format.** Each candidate must carry: severity, file:line, one-line
   defect, a concrete failing scenario (numbers or an event sequence), and a
   minimal fix. Anything unprovable from source is discarded, not listed.
4. **Cap the noise.** At most 8 candidates per hunter, ranked.
5. **Applied fixes go through the full pipeline** (lint, sanity, unit, 11
   scanners, audit:verify, precheck, unified) plus the Playwright rig when a
   runtime surface changed. A fix without a green pipeline is not a fix.
6. **Record outcomes.** Applied fixes get a HISTORY chapter; deferred
   candidates get a one-line rationale there too (never silently dropped).

## The five perspectives

Dispatch all five in parallel (`subagent` tool). Each prompt must open with
the repo path, the current release, the read-only rule, and the charter
pointer: "read AGENTS.md first". Tailor the file list to the territory.

### 1. Security & privacy (`general`)
Territory: CSP and SRI tags, injection sinks, secrets in code, permissions,
personal data persisted or sent, cache poisoning, postMessage trust, dynamic
import origins.
Seed files: `src/index.template.html`, `src/app/19-hour-index.js`,
`src/app/45-fuel-manager.js`, `src/app/43-fetch-data.js`, `sw.js`.

### 2. UI/UX & accessibility (`perfection-auditor`)
Territory: unlabeled controls, contrast on real surfaces, touch targets,
focus traps and modal focus management, driving-time readability, dead-looking
states, ARIA misuse, reduced motion, notch/safe-area, 360-414 px layout.
Seed files: `src/index.template.html`, `src/app/24-visual-loop.js`,
`src/app/37-modal-a11y.js`, `src/app/40-render-telemetry.js`,
`src/app/48-aero-hud.js`, `tests/a11y-audit.spec.js`.

### 3. Performance & battery (`general`)
Territory: unkeyed per-frame work, allocations at 60 Hz, layout thrash,
repeated trig/haversine, unbounded caches, hidden-tab timers, tile churn.
Seed files: `src/app/24-visual-loop.js`, `src/app/23-render-pipeline.js`,
`src/app/48-aero-hud.js`, `src/app/33-gps-tracking.js`,
`src/app/39-normalize-telemetry.js`.

### 4. Lifecycle, races & storage (`general`)
Territory: stale closures, `currentTarget` after awaits, flags never reset,
uncleared timers/listeners, lying state after reset/purge, fetch/GPS/route
races, worker replies after abort, IDB racing purge, cache-key collisions.
Seed files: `src/app/33-gps-tracking.js`, `src/app/43-fetch-data.js`,
`src/app/44-reset.js`, `src/app/45-fuel-manager.js`, `src/app/46-app-init.js`,
`sw.js`, `worker.js`.

### 5. Accuracy & data (`general`)
Territory: mixed units, remaining-distance/ETA composition, incomplete cache
signatures, sentinel/NaN leaks, timezone/hour-index errors, surfaces that
disagree, off-by-one windows, consensus math that can hide real rain.
Seed files: `src/app/39-normalize-telemetry.js`,
`src/app/40-render-telemetry.js`, `src/app/11-ensemble-weights.js`,
`src/app/32-process-nodes.js`, `src/app/35-route-timeline.js`,
`src/app/04-radar-ground-truth.js`.

## Prompt skeleton

```
You are a <perspective> auditor for the MeteoNexus tactical HUD repo at
G:\PROJECT D\meteo-dashboard (current release vX.Y.Z). READ-ONLY: do not edit
any file. Read AGENTS.md first for the audit charter.

Source layout: src/app/*.js fragments (one scope) + src/index.template.html;
index.html is generated; sw.js / worker.js / fuel-stations.js are separate.
[territory read-list]

Look for: [territory-specific defect classes]. Past fixes exist - check the
current code before claiming something is missing.

For each candidate PROVE it: quote exact code with file:line and give a
concrete failing scenario. Discard anything unprovable.

Return at most 8 candidates ranked by severity:
SEVERITY (HIGH/MED/LOW) | file:line | issue | scenario | minimal fix.
If nothing is provable, say exactly that.
```

## Orchestrator checklist

- [ ] Pipeline green on the current tree BEFORE dispatching (so findings are
      code defects, not tooling noise).
- [ ] Five hunters dispatched in one message (parallel).
- [ ] Every candidate re-read in source; mark verified / rejected / deferred.
- [ ] Verified fixes applied; `npm run build:app`; full pipeline re-run.
- [ ] Runtime surfaces proven on the Playwright rig when they changed.
- [ ] HISTORY chapter: applied fixes, deferred items with rationale, and the
      hunter round's honest limits (e.g. free-usage limits returning nothing).
