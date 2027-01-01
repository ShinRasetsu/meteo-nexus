# AGENTS.md - Audit Charter

Operating contract for any agent (Claude, Copilot, opencode, ...) working
autonomously in this repo. You are not a code generator here; you are an
**auditor who happens to write code**. Every change is guilty until it
survives the evidence tiers below.

Session start: read this file + HISTORY.md (especially "How to bump version
in a new session" and "How to audit changes like a developer") + VERSION +
ARCHITECTURE.md. The MCP tooling doctrine (sec 12) is binding source of
truth in every session - retain it at all cost.

## 0. Doctrine - what "audited" means

The 1.3.3 incident is the founding lesson: an audit that only *read* code
missed a `const now` use-before-declaration bug that silently broke every
weather fetch. Tests passed. Lint passed. The app shipped broken.

Therefore: **static green is not done.** Evidence is layered; each layer
proves exactly one kind of claim:

| Tier | Claim proved | Instrument |
|---|---|---|
| E1 Parse | source is syntactically valid JS | node --check on extracted module |
| E2 Order | no use-before-declaration in any scope | tests/ast-scan-tdz.mjs |
| E3 Shape | braces balance; feature substrings survive edits | tests/brace-balance.mjs, tests/sanity.test.js |
| E4 Intent | declared contracts hold (CSP origins, null guards, promise hygiene, transform classes) | csp-audit, domnull-audit, floating-promise-audit, visual-audit |
| E5 Behaviour | pure kernels produce correct outputs for known fixtures; the app actually works at runtime | tests/unit/ suite (automated), Fetch Gate (sec 6), Visual runtime pass (sec 7) |
| E6 Judgement | design risks reasoned about, not scanned | Blind-spot register (sec 8) |

A change is complete when it has cleared the highest tier that applies to
it - never earlier.

## 1. Non-negotiables

1. **Never skip the audit.** After ANY change to `index.html`, `worker.js`,
   `sw.js`, or anything under `tests/`, run the full pipeline before
   declaring done:
   ```
   npm run lint && npm test && npm run audit && npm run audit:verify
   ```
2. **Never commit unless explicitly asked.** No auto-commits, pushes, PRs.
3. **Never edit HISTORY.md historical entries.** Append a new dated chapter
   for the current release only. Existing entries are the record.
4. **VERSION is the single source of truth for version.** Bump = edit
   VERSION first, then sync package.json (Release Gate, sec 9).
5. **`'unsafe-inline'` in the CSP meta (`index.html:8`) is load-bearing** -
   required by the inline `<script type="module">` block (lines 658-7154).
   Do not drop it without extracting the engine to an external file first.
6. **Never weaken a scanner to make it pass.** Findings are resolved by
   fixing code, or by consciously revising the contract here first.
   Disabling a check to ship is how silent bugs happen.

## 2. Trigger matrix - what fires on what

| Changed surface | Required gates |
|---|---|
| Inline module JS in index.html | Full pipeline |
| `src/app/*.js` fragment / `src/index.template.html` / `scripts/build-app.mjs` | `npm run build:app` then Full pipeline — generated `index.html` must stay byte-identical to the shipped artifact until a deliberate rebuild |
| CSS / Tailwind input | npm run precheck (pipeline + Tailwind build) |
| worker.js | Full pipeline; math fns must stay mirrored with main-thread copies (sec 10) |
| sw.js | Full pipeline |
| Anything under tests/ | Full pipeline; audit:verify proves scanner edits still detect real violations |
| Markers, panes, popups, any transform/rotation writer | Pipeline + Visual Audit runtime pass (sec 7) |
| Live DOM / interpolator / RAF bar / progress-fill | Pipeline + Fluidity Audit (sec 5.6) |
| processTelemetryPayload / normalizeTelemetryData / fetchData / fetch triggers | Pipeline + Fetch Gate (sec 6) |
| manifest.json / PWA install surfaces (icons, screenshots, install prompt) | Full pipeline + PWA standards gate: the unified audit's `pwa-manifest` check enforces the `/progressive-web-app` skill's Checklist Before Shipping (all icons maskable, install screenshots with narrow+wide form factors, name/short_name/local icons/display=standalone). Load the skill when touching these surfaces. |
| package.json deps / audit pipeline / playwright rig | Full pipeline — the osv supply-chain gate + csp-evaluator CSP-bypass gate ride the MANDATORY audit chain (10 scanners); `npx playwright test` covers the axe-core a11y fixture (pinned violations shrink only via documented fixes) |
| Version bump requested | Release Gate (sec 9) |
| User requests a full-project audit / "every perspective" | Full pipeline + **E6 multi-hunter sweep** (AUDIT-HUNTERS.md: five parallel read-only fresh-context hunters) + hand verification of every candidate before applying or dismissing. Hunters never edit files; applied fixes re-run the full pipeline. |

**E6 multi-hunter sweep (institutionalised 2026-12-11).** The scanners prove
structure; hunters probe meaning. Five perspectives run in parallel
(security/privacy, UI-UX/a11y, performance/battery, lifecycle/races/storage,
accuracy/data), each required to prove candidates from source with
file:line + a failing scenario. The orchestrator treats every candidate as
unverified: it re-reads the code and applies only what survives (two of the
defects found this way - a post-`close()` `getImageData` and an
attribute-context injection - are invisible to every scanner). Procedures,
prompt skeletons and the orchestrator checklist live in `AUDIT-HUNTERS.md`.

## 3. Canonical pipelines

```
Full pipeline (mandatory minimum):
  npm run lint && npm test && npm run audit && npm run audit:verify

With Tailwind build (CSS changed):
  npm run precheck

Unified (single-extract, parallel, project-matched — preferred for /audit):
  npm run audit:unified            # or node tests/audit-unified.mjs
  # does ONE extract reused for every E2-E4 scanner, runs lint/sanity/unit + tdz/fp/brace/csp/dom/visual/shell/fluidity in parallel,
  # plus inline project checks legacy missed: VERSION sync, SRI, no-setInterval, unsafe-inline load-bearing,
  # worker mirror, tailwind freshness, deploy guard, PWA standards (pwa-manifest: maskable icons +
  # install screenshots — rubric: /progressive-web-app skill, proven both directions at 1.10.3)

Individual scanners (each re-extracts the module itself):
  audit:extract  E1 parse        audit:fp     E4 floating promises
  audit:tdz      E2 order        audit:csp    E4 origin allow-list
  audit:brace    E3 shape        audit:dom    E4 null guards
                                 audit:visual E4 transform contracts
  audit:shell    E1 document integrity (doctype/BOM/mojibake/U+FFFD)
  audit:csp-eval E4 CSP bypass/weakness analysis (Google csp_evaluator; charter-cited exceptions only)
  audit:osv      E4 supply-chain (offline OSV DB vs installed dep versions)
  audit:fluidity E5 fluidity (plug-in, perf + UI correctness) — not in mandatory chain; run via `npm run audit:fluidity` or `node tests/ui-fluidity.test.js`

Meta-audit (audits the auditors via positive + negative controls):
  npm run audit:verify
```

deploy.bat independently re-runs the full pipeline plus precheck before any
git add; a failure there aborts deployment.

## 4. Scanner roster - what each instrument proves

| Scanner | Guarantee | Pass condition |
|---|---|---|
| extract-module.mjs + node --check | E1: inline module parses under V8 | clean extract, PARSE OK |
| ast-scan-tdz.mjs | E2: no same-scope use-before-declare (pre-registers bindings per scope; catches what ESLint misses in block scopes) | 0 violations |
| floating-promise-audit.mjs | E4: no .then() chain without .catch/await | 0 findings |
| brace-balance.mjs | E3: brace FSM ends at depth 0 | depth 0 |
| sanity.test.js | E3: feature substrings present (presence, NOT correctness) | N passed / 0 failed |
| csp-audit.mjs | E4: every fetch/Worker/URL/import() origin appears in the CSP meta | 0 gaps |
| domnull-audit.mjs | E4: every getElementById result guarded before property access | 0 unguarded |
| visual-audit.mjs | E4: every rendered layer honors its transform contract (sec 5); prints a code-derived inventory table | PASS = all readable overlays resolve upright |
| tests/unit/ (node --test) | E5: executes worker.js end-to-end (dispatcher incl. error path), polyline codec round-trip, route-node planner, overpass parser, brand adapters + findNearby funnel; proves the fastDistance duplication stays bit-identical (sec 10) | all fixtures pass |
| shell-audit.mjs | E1: HTML DOCUMENT integrity - doctype first bytes, BOM, charset, U+FFFD, mojibake signatures. Exists because the encoding incident shipped "?<!DOCTYPE html>" (quirks mode + stray glyph) through a fully green module-level audit. Runtime twin: compatMode tripwire at module start | PASS = document shell intact |
| csp-evaluator-gate.mjs | E4: the CSP POLICY itself carries no undocumented bypasses/weaknesses (Google csp_evaluator: known-bypass origins, injection vectors, syntax). csp-audit proves origin coverage — this proves policy hygiene. FAIL on any HIGH/SYNTAX/MEDIUM finding not in the charter-cited DOCUMENTED_EXCEPTIONS list; extending that list without a §1.6 revision is forbidden | PASS = 0 undocumented blocking findings |
| osv-audit.mjs | E4: supply-chain — INSTALLED dep versions (node_modules, not declared ranges) vs the @renovatebot/osv-offline offline OSV DB. No network, no key, deterministic. Resolution rule: bump past the advisory fixed version, never silence | PASS = 0 advisories affecting installed versions |
| a11y-audit.spec.js (Playwright rig) | E5: axe-core FULL-ruleset scan on 8 real 390x844 states — boot, telemetry focus, fuel-settings modal, purge modal, MagCal modal, Aero fullscreen, Drive Mode, Map Mode (both Lighthouse paths are platform-blocked on this box). Pinned violations (documented fail-set) are tracked; any NEW violation fails the rig. Pin is EMPTY since 1.15.0 — zero tolerance | 8 states pass; 0 violations |
| memory-leak.spec.js (Playwright rig) | E5: 10 repeated state-toggle cycles + PerformanceObserver long tasks (>100 ms) + CDP post-GC heap growth (<3 MB) + DOM node count (<80 growth) — closes the §8 leak/long-task blind spot as a smoke gate | 1 test pass; bounded growth |
| pixel-baseline.spec.js (Playwright rig) | E5: 8 golden 390x844 screenshots (8 real states, dynamic regions masked, animations disabled, 2% diff tolerance) + a meta control where an injected paint change MUST fail the comparator — proves actual rendered output, not just structure. Rig-specific; device sightings still prove GPU compositing | 8 tests pass; 0 drift |
| ui-fluidity-audit.mjs | E5: live DOM driven by low-freq sources (1→60 Hz) stays fluid — no stair/jank (G0-G4: inventory, hard fails, precision, hygiene, a11y) | Perfection verdict PASS (0 stairs, 0 janks) |
| verify-scanners.mjs | audits the auditors: injects known-good/bad fixtures into every scanner above | all controls behave |

Scanner limitations are documented in each file's header comment. Read them
when results look surprising.

## 5. Visual Audit - transform-contract protocol (code-derived, not case-derived)

No scanner sees pixels, but every rotated-overlay bug shares one auditable
root cause: a layer inherited a transform nobody classified. Every rendered
layer therefore gets an explicit contract derived from its PURPOSE:

> Purpose question: what is this element for? Must a human read or
> recognise it while the vehicle moves?

- **WORLD-LOCKED** - represents geography itself (tiles, route polylines).
  Correct behaviour: rotate with the map. Text-free shapes may live here.
- **SCREEN-LOCKED** - a readable surface: station names, popups, node
  labels, recognisable POI icons. Must never inherit map rotation;
  counter-rotated instead. Derivation example: tapping a pit stop opens
  station details the driver must read mid-drive; tilted details are
  unreadable at 90 degrees, so the contract is forced by purpose.
- **SELF-ROTATING** - encodes direction by design (compass needle, position
  arrow). Rotates by a NAMED reference (--user-heading: screen-up in
  tactical modes, true-north in mode 0). Undocumented self-rotation = bug.

When in doubt: readable -> SCREEN-LOCKED. Only pure world geometry earns
WORLD-LOCKED. `npm run audit:visual` enforces this mechanically from the
source itself. In the PERF-P2 var-driven rotation era the structural
contracts are: L - no direct JS rotate() writes on #hud-map or panes (all
rotation flows through --hud-rot); V1 - exactly one --hud-rot writer;
C1 - stylesheet must rotate #hud-map by calc(-1*var) and every managed pane
by +var; C3 - no CSS --user-heading rotation on popup containers (stacking
bug class). It prints the inventory table; read that table against this
classification whenever you touch anything transform-related.

## 5.6 UI Fluidity Audit — performance & UI correctness (plug-in)

Live DOM driven by low-freq sources (1 Hz GPS, 0.0002 Hz fetch) must glide
at 60 Hz without stair (quantised jumps) or jank (layout thrash / lag).
The fluidity plug-in is a **perfection gate** — one stair = FAIL — and is
reusable in other projects via `{{liveIds}}` / `{{sourceRateHz}}` /
`{{renderRateHz}}` placeholders.

**Plug-in prompt (copy to other project, edit CONFIG):**
> You are UI Fluidity Auditor. Audit `{{liveIds}}` for stair/jank at
> `{{sourceRateHz}}→{{renderRateHz}}Hz`. Cite `file:line`, run
> `node tests/ui-fluidity.test.js`.

For this repo the instantiation is `CONFIG.liveIds = [tracking-progress-fill,
tracking-eta-next, driveNode, driveSpeed, liveSpeed, hud-map]` at
`1→60 Hz` (`tests/ui-fluidity-audit.mjs:28`). Edit that CONFIG for other
projects.

**Gates (cite `file:line` per finding, print PASS/FAIL per gate):**

- **G0 Inventory** — every live DOM vs low-freq source (watchPosition/fetch/
  interval/onmessage) has an interpolator; missing `display+=(target-display)*alpha`
  or `vel*dt+corr` → FAIL. Verifies `state.visual` lerp exists.
- **G1 Hard fails** — `target→dom.textContent` direct, `Math.round(*100)%`
  on bars (need `toFixed(1)`), raw `toFixed` without `displayDistance`,
  `transition 75ms` on RAF bar (need `none`+`will-change`), missing
  `display+=(target-display)*alpha` / `vel*dt+corrAlpha`, or sim `ratio<0.08`
  on an UNCAPPED lerp. A slow tc with a hard block-local rate cap
  (`maxStepD` from `CONFIG.rateCapConst`, cap ≤ `CONFIG.maxPlantedRateDegS`)
  is a bounded cinematic glide — accepted (the 1.14.0 planted-feel
  contract; PHASE F in verify-scanners proves both directions: uncapped
  slow lerp still FAILs).
- **G2 Precision** — fractional `toFixed(1)` derived from `display*`, peak
  glide monotonic (exp lerp, no overshoot).
- **G3 Hygiene** — `will-change`/`contain`/`translateZ(0)`, prev guards
  (`if (prev!==next)`), `dt` clamped ≤32 ms, hidden/stale throttle
  (`visibilityState`, deadband `VISUAL_DEADBAND_SQ`).
- **G4 A11y/perf** — `prefers-reduced-motion` boot-only (no dynamic listener
  needed), `aria-live="polite"` on live regions, `will-change` not leaking
  transparency.

**Run:** `npm run audit:fluidity` (needs `extract-module.mjs` first) or
`node tests/ui-fluidity.test.js` (self-contained, also used by other projects).
Output ends `Perfection verdict: PASS | FAIL (x stairs, y janks)` — one stair
= FAIL. Fix G1 stairs first, then G3 hygiene.

## 6. Fetch Gate ("did I break fetch?")

After any change to processTelemetryPayload, normalizeTelemetryData,
fetchData, or the fetch trigger guard:

1. DevTools Network tab open, GPS permitted, reload the app.
2. Verify api.open-meteo.com/v1/forecast?current=... completes HTTP 200.
3. Telemetry card shows non-placeholder values (temperature, wind, status).
4. #hud-glance-temp shows a number, not --C.
5. Console: zero red errors (a silent catch would otherwise hide them).

If any step fails, the change is broken regardless of what npm test or lint
report. Runtime truth > static checks.

6. Record evidence in the HISTORY chapter: the HTTP status line, one
   telemetry value read off the UI, and console state ("0 red errors").
   A gate without recorded evidence is an unevaluated gate - claims are
   not verifiable after the fact.

## 7. Visual runtime pass ("does the contract survive compositing?")

Static tiers cannot see pixels. After any change the visual scanner flagged
as touched (new pane, marker, rotation writer, popup binding):

1. Exercise every state the contract spans: tactical modes 0/1/2 via the
   button, mid-drag pan, the ~5s re-lock after dragend, and exit back to
   north-up.
2. Confirm each inventoried layer behaves per its declared class:
   SCREEN-LOCKED stays upright in all states; WORLD-LOCKED stays glued to
   geography; SELF-ROTATING follows its named reference (and only that one).
3. Console: zero red errors.

## 8. Blind-spot register - what no instrument catches

Reason through these manually whenever relevant:

- **Race conditions** - no concurrency tests.
- **Memory leaks** - no leak detector.
- **Off-by-one / type-coercion** - substring guards check presence only.
- **Unhandled promise rejections** - prefer async/await + try/catch.
- **import() origins** - csp-audit does not see dynamic import(); cross-check
  script-src manually.
- **DOM null-guard shapes** - domnull-audit recognises if(el)/if(!el)/el?.
  guards; exotic guard forms need manual review (tests/domnull-audit.mjs).
- **Performance regressions** - fluidity audit (sec 5.6, G0-G3) catches stair/jank + hygiene,
  but no Lighthouse budgets, no long-task detector.
- **Accessibility** - fluidity G4 catches `aria-live` + `prefers-reduced-motion`, but no axe-core/full a11y scan.
- **Visual compositing** - audit:visual proves declared contracts statically;
  pixels are proven only by the sec 7 runtime pass.

## 9. Release Gate (version bump procedure)

From HISTORY.md "How to bump version in a new session":

1. Read VERSION for the current version.
2. Decide level: patch = bugfix/audit fix; minor = feature; never silently
   bump major.
3. Edit VERSION first, then sync package.json "version" to match.
4. Append a new `## X.Y.Z - YYYY-MM-DD` chapter in HISTORY.md covering every
   change: rationale, findings, files touched, which gates (sec 2) were
   run with their recorded evidence (sec 6 step 6), and which blind spots
   (sec 8) were considered with a one-line dismissal or mitigation each.
5. Run the full pipeline + precheck. deploy.bat re-runs it before git add.
6. Bump `sw.js` `APP_CACHE` (`vN` → `vN+1`) so the SW update detector fires
   and installed clients fetch the new shell — without it, no index.html
   change ever reaches them (the in-page update pill only helps once seen).
7. Optional: git tag vX.Y.Z for deployment tracking.

## 10. Prohibitions

- Do not add 'unsafe-eval' to CSP, or more 'unsafe-inline' entries than the
  load-bearing one in sec 1.5.
- Do not reintroduce setInterval for anything that must pause on tab hide;
  use visibility-aware setTimeout recursion.
- Do not move section logic out of the inline module into separate files
  without re-coordinating the whole audit pipeline - the scanners depend on
  the extracted-block shape. The sanctioned exception is sec 13 (Path B):
  edit `src/app/*.js` fragments, rebuild with `npm run build:app`, and keep
  the generated `index.html` shape intact.
- Never hand-edit generated `index.html` (sec 13) — edit the fragment under
  `src/app/` (or `src/index.template.html`) and rebuild. `precheck` and
  `deploy.bat` run `build:app:check` to make drift a ship-blocker.
- Do not change worker.js math functions without their main-thread siblings
  (fastDistance is duplicated intentionally).
- Do not change deploy.bat to skip git pull --rebase.
- Do not edit tests/_module_extract.mjs by hand - generated artefact
  (gitignored); edit index.html then npm run audit:extract.
- Never rewrite index.html (or any source file) via PowerShell
  Get-Content/Set-Content - PS 5.1 reads UTF-8 as ANSI and re-encoding
  double-encodes every non-ASCII char (em-dash -> mojibake). Use the Edit
  tool, or byte-exact [IO.File] APIs only. If a full-file transform is ever
  unavoidable: backup first, then verify with git diff --stat (mass line
  changes = corruption) and reverse via
  utf8-decode -> cp1252-encode -> WriteAllBytes.
  RECOVERY VERIFICATION PROTOCOL (the '?' doctype lesson): after any
  transcoding recovery, check BOTH failure classes - mojibake signatures
  AND replacement losses (standalone '?', U+FFFD, first-bytes dump of the
  file, non-ASCII count vs git HEAD). A grep for one class never proves
  the other absent.
- No new CDN script tag without SRI hash + crossorigin="anonymous".
- No new fetch/Worker/URL origin without a CSP meta entry - let audit:csp
  confirm, but manual review beats the scanner catching it last.

## 11. Reference numbers (verified v1.17.16, 2027-01-01)

 - sanity.test.js - 721 substring assertions / 0 failing (incl. 4 negative-pair
  removals: sec-plot, altimeter+rel-angle, CRS/TAL, Regime/Spread/Brier+NO ROUTE;
  +9 from the 1.10.2 audit round, +5 from GPS-denial recovery, +4 from the
  1.10.3 headline-consensus overhaul, +2 from the 2026-09-25 corroboration gate
  +1 from the 1.10.5 consensus-headline revision, +2 from the quorum rule
  (silence is not a vote), +7 from the 1.11.0 radar ground-truth layer
  (incl. 1 guard updated for the radar-augmented quorum line), +8 from the
  1.12.0 two-mode redesign + radar map overlay, +1 for the zoomend
  direct-write liveness guard, +8 from the 1.13.0 route-node radar + METAR
  (incl. 2 guards consciously extended: corroboration + node elevation),
  +4 from the 1.13.1 tie-break + zoom re-center (incl. 1 revised), +9 from
  the 1.13.2 four-agent audit round (incl. 1 revised entry-seed guard),
  +28 MCP-doctrine retention guards 2026-09-27 (AGENTS.md sec 12 +
  opencode.json mcp block, user-directed source of truth),
  +13 from the 1.14.0 stable-drive-rotation batch (rotation authority,
  COG gate, rate cap, fallback parity, planted-feel tc, cap application,
  arrow freeze, calibrated-mag gate, purge prompt-gate + feedback text,
  verdict-basis element + cache + writer),
  +30 from the 1.14.1 four-agent bug-hunt round (wrap modulo + pre-exit,
  mag-fallback speed gate, zoomend lock gate, unlocked-toggle relock,
  radar displacement gate + sample lat/lon stamp + basis stale-abstention,
  METAR dist recompute, body-read budget ×3 + weather budget order,
  minutely-before-render order asserts ×2, sibling backfill age gates ×2,
  rain-ETA floor, payloadSig age bucket, render-throw stamp, aborted-compute
  guard, elevation identity gate, purge debounce clear + watchdog,
  update-pill rejection eviction, GPS one-shot accuracy gate, recenter
  timer self-null, verdict-coord scratch, sw APP_CACHE v20 + zoom-numeric
  eviction sort; incl. 4 guards consciously REVISED per §1.6: chip gate →
  deadline-driven, rain-ETA Math.floor, permission-recovery re-arm,
  rainByRadar + radarNear),
  +1 net from the 2026-10-04 MCP plane finalization (+4 new: data-plane
  ban, Standard/Technique Reference pins, osrm user-scope record, negative
  geoapify-absence guard on opencode.json; −3 retired geoapify loop
  asserts; 2 guards consciously RETARGETED per §1.6: geoapify pin →
  "RETIRED 2026-10-04" record, "Heading still local" → "No data-plane MCP"),
  +16 from the 1.14.3 cyber-safety pipeline (csp-evaluator gate: exception
  list + charter citation + removal-path pins; osv gate: never-silence rule
  + installed-version pin; axe fixture: violation pin + headless artifact
  note; chain + devDep wiring ×7;   sharp-retirement negative guard; rig
  testMatch + loopback baseURL pins),
  +10 from the 1.15.0 a11y fail-set batch (<main id="app-main"> landmark,
  </main> close, meta description, display=optional + font preload + SW
  precache pins, gray-500/600 retirement negative guard, opacity-80 accent,
  controllerchange deferral ×2; incl. 1 guard consciously REVISED per §1.6:
   APP_CACHE v20 → v21; and the 1.14.3 axe-pin guard retargeted to the
   EMPTY pin — the fail-set was fixed),
   +5 from the 1.15.1 perf riders (PF-1 pool + willReadFrequently +
   pooled-draw + exact-one-canvas negative guard + PF-2 SW batch; incl. 1
   guard consciously REVISED per §1.6: APP_CACHE v21 → v22),
   +4 from the 1.16.0 Brier closed loop (pure adaptWeightsBySkill pin,
   wEff wiring through both setters, _activeSkillSig memo field,
   meteo_skill_v1 persistence key; incl. 1 guard consciously REVISED
   per §1.6: _MI w → wEff retarget — contract unchanged),
   +18 from the 1.16.1 four-agent bug-hunt round (swReg hoist, speed-glitch
   leaky latch, COG 90° cap, remaining-dist + ETA countdown, offline + denied
   sibling age gates, Overpass poison-skip, route-tile body budget + frame
   recency, restoreWeights skill-memo reset, payloadSig skill/regime/minutely
   + radar-ts bucket, chartSig code+gust probes, purge second fence,
    readBodyOrNull timer hygiene, SW eviction batching ×2; incl. 1 guard
    consciously REVISED per §1.6: APP_CACHE v23 → v24),
     +9 from the 2026-10-23 tailwindcss + basecoat-ui MCP wiring (opencode.json
     key-presence ×2, enabled+launch ×4, §12 pins ×2, Tailkits npm-404
     counter-example pin ×1),
      +4 from the 1.16.3 first-real-use polish round (3× explicit label[for]
      form-field association — the Chrome issue-panel advisory closed — + the
      UA color-scheme dark declaration; incl. 2 guards consciously REVISED
      per §1.6: APP_CACHE v24 → v25 pins)),
      +36 from the 1.16.4 four-agent bug-hunt + perf round (COG sustain-streak
      rescue, remaining-dist tail + arrived-branch countdown, standstill
      spike gate, route-node radar freshness gate, Brier geo-bucket identity,
      route-intel body budgets, offline fetch backoff, chartSig direction +
      prob lanes, minutely lane-drop clear, degenerate-payload guard,
      lead-blend memo sentinel, skill-row 14d bound, prefetch-debounce
      clear-before-rearm, route_intel key widening, purge IDB fencing ×4,
      insecure-context geolocation guard, SW dead-client reply, install
      dismissed-hide, offline fuel-module error row, Sun-chip identity gate,
      degraded-tooltip title, vis-key quantisation, removed per-render
      CACHE_STATS NEGATIVE guard, wxm-duplicate removal note, relock
      deadline-clear, Map-Mode pre-exit gate, DR falsy-zero fix, lookahead
      parity, progress-bar + recenter key gates; incl. 3 guards consciously
      REVISED per §1.6: APP_CACHE v25 → v26 ×2 + the tier-0 paint guard
      retargeted to the freshness-gated line)
    +28 from the 2026-10-25 UI improvement audit round (surface-600/400
      theme tokens ×2, version-badge retargets ×2, sr-only focus-visible
       reveal, reduced-motion animate-pulse/bounce pair, EV/H2 + amenity
      relative-label + mark-count ×2 + nested-mark negative guard,
      dialog role/aria count + 3 modal title ids, modal-a11y behaviour
      block ×7, placeholder-gray-500 negative guard, focus-drag-handle id +
      ::after hit-band + Tap title, overlay-safe ×2, NOW tap-48; incl. 3
      guards consciously REVISED per §1.6: APP_CACHE v26 → v27 ×2,
      placeholder-gray-500 → gray-400)
    +34 from the 1.16.6 data-visualization round (night-dim hud-card
      strings ×2 + stale-column negative, live-path null guards ×3 + wind
      arrow, stopped-ETA STOP + signature gates ×2, RAIN_LIKELY chip unify,
      radar mm/h formatter + count pin, radar legend ×5, visible temp
      axis, NOW-line plugin ×2, GEM dataset + build + area-fill negative,
      AQI band split, matrix unit hint + coverage tones, visibility
      hazard ladder, outlook label gate, Aero 3-digit pad, trend sign,
      elevation descent accumulator + grammar; +4 runtime-fix guards for
      the Chart.js typed-array splice landmine (writer helper, plain-splice
      + reference-swap lines, direct-splice negative); incl. 3 guards
      consciously REVISED per §1.6: APP_CACHE v27 → v28 ×2, CLIMB + → the
      new elevation grammar),
    +40 from the 1.16.7 UI polish round (modal entrance animation ×3 +
      reduced-motion kill, header tap-48 ×3 + sonar hover + badge
      alignment, teal section header, GPS chip ×2, search radius +
      distance + hover + icons ×2, Max label, desc-chip wrap, purge
      hover no-op negative + opacity positive, accordion hover count ×5,
      section-accent negatives ×3 + offline orange, amenity orange
      count ×3 + 2-col grid, emoji negatives ×3 + FA glyphs + button
      count ×4, magcal truncate ×2, gray-badge negative + LIVE•NOW
      count, card-shell cleanup, px-4 chip negative + compact count,
      toast role + safe-area + text-node + icon, Escape fullscreen,
      U+2026 negative + ACQUIRING count; incl. 2 guards consciously
       REVISED per §1.6: APP_CACHE v28 → v29 ×2 + the 1.16.5 badge pin
       retargeted to the mt-1-free alignment)
    +15 from the 1.16.10 rev3e bug-hunt round (free-state anchor crash fix,
      midpoint anchors, release-always-commit, ghost/third-pointer hygiene,
      wheel accumulator, pinch cooldown, zoomAnimationThreshold, raw-metre
      stride mirror, route-generation token, hideTrackingSurfaces, chip floor,
      geometry clamp, boot SW update check, purge fence, magcal close-cancel,
      geo body budget; incl. 2 guards consciously REVISED per §1.6: the
      rounded-total mirror → raw metres, the chip ladder → +floor, and the
      APP_CACHE pins through the v36 → v37 chain)
    +17 from the 1.16.10 zoom re-anchor round (wheel + pinch path across the
      five revisions: the scrollWheelZoom/touchZoom options, the wheel +
      per-move pinch setZoomAround lines, the direction-span source, the
      non-passive listeners, the mouse-guard, the Drive-Mode + lock gate,
      the drag disable/enable pair, touch-action, the 0.12s zoom-easing
      override, the updateInterval, and guards pinning the REMOVED
      approaches — per-step re-anchor, CSS-scale preview, commit-only pinch;
      incl. the APP_CACHE pins consciously REVISED per §1.6 through the
      v31 → v36 revision chain)
    +4 from the 1.16.9 tracking-card round (worker short-route node ladder,
       destination-node floor, card stride mirror, INTERCEPT chip ladder
       mirror; the 1.16.8 progress-edge + DEST-label + freeze-key guards
       ride the same tree — see the 1.16.9 HISTORY chapter for both rounds),
    +18 net from the 1.17.3–1.17.6 navigation + map-legibility rounds (+3
       navigation pins; the six 1.17.4 framing pins superseded by eleven
       1.17.5 close-framing/zoom-chip pins incl. a negative guard forbidding
       the auto-zoom-out machinery's return; +4 true-color map pins incl.
       two negative guards — no invert rule, no keywalled CartoDB residue —
       APP_CACHE guards revised per §1.6 across v42→v45),
    +4 net from the 1.17.7 silent-recenter round (six new arm/clear/negative
       pins replacing two obsolete guards; four old chip/countdown/NOW guards
       consciously REVISED per §1.6 — the 1.14.1 "never silent" contract was
       reversed by user request; APP_CACHE guards revised v45→v46),
    +8 from the 1.17.8 radar-status round (eight pins for the screen-locked
       status line, freshness/displacement bounds, all state strings and the
       two restored-sample call sites; APP_CACHE guards revised v46→v47),
    +8 from the 1.17.9 measured-fluidity round (EMA source smoothing, 0.5°
       gates, zoom-burst pan hold, no-retina tile policy; APP_CACHE v47→v48),
    +8 from the 1.17.10 tracking-card a11y round (sr-only live region, TTS
       labels, node-identity keying, session close; the 1.16.5 bar[aria-live]
       contract consciously REVISED per §1.6; APP_CACHE v48→v49),
    +5 from the 1.17.11 derived-motion round (kernel, effective-heading and
       effective-speed wiring, origin pre-declaration, 100 m baseline;
       APP_CACHE v49→v50),
    +8 from the 1.17.12 full-project audit round (route-radar size capture,
       attribute escaper, lastHudLat single-writer, button capture, prefetch
       budget/pacing, remaining-based progress, magcal draw cap, SW byte
       counter; APP_CACHE v50→v51),
    +12 from the 1.17.13 five-hunter sweep (METAR basis escape, CSP object-src,
       purge/magcal live regions, zoom chip de-lived, Aero aria-expanded,
       keyboard unit toggle + hit bands, fullscreen safe-area, aria-pressed
       trio, night contrast, orientation-sensor stop, marker-scoped heading
       write, MAP_CACHE probe, zoomend-only chip, route-control identity
       guard, wake-lock ordering, intel abort/persist ordering, fuel import
       catch + geometry keys, shell-refresh path gate, heading wrap; 2 old
       guards consciously REVISED per §1.6; APP_CACHE v51→v52),
    +7 from the 1.17.14 three-lens verifier round (micro-motion set ×7 incl.
       spring buttons, legend/chip/ETA-bar/section entrances, distance dip and
       verdict glow; marker arrow scale contract; shared reduced-motion guard;
       1 fuel-hours guard consciously REVISED per §1.6; APP_CACHE v52→v53),
    +24 net from the PR #1 GitHub round merged on top of 1.17.15 (map
       zoom/recenter controls ×7, search-pill restyle pins, radar-toggle
       aria ×3, SW exact-hostname allowlists ×2, fetch-coalescing +
       radar-freshness + ensemble-finite guards, visual-loop reschedule +
       Aero-heading pins, rotation-overscan pins ×2; guards consciously
       REVISED per §1.6: DRIVE_ENTRY_ZOOM 18→19, maxNativeZoom 18→19,
       search-input classes, APP_CACHE v54→v58),
    +13 from 1.17.16 (ensureSmoothVisualsLoop helper + GPS/initMap/mode-entry/
       re-lock re-arm pins ×6, map control panel pins ×3 (one vertical
       button-group panel, flat ghost controls, vertical zoom group);
       APP_CACHE v58→v59 ×2, search-placeholder contrast, search-shell
       col-span-6 row and pass-1 dark-glass pins consciously REVISED
       per §1.6; UI unification pins ×2 (global focus ring, pinned fuel
       footer); fetch-sequencing pins ×2, sentinel-probe + z18-entry pins
       consciously REVISED per §1.6)
 - tests/unit/ - 66 executable fixtures / 0 failing (worker kernel, fuel
   search funnel + Caltex id-table proven against live JSON, WGS84 distance
   arcs, fastDistance mirror parity + 10 skill-adaptation fixtures + 9
   derived-motion fixtures executing
   the shipped adaptWeightsBySkill bytes via vm slicing, incl. the live-log
   replay + 1 Overpass poison-element fixture). The unified audit's fixture count is a
   PIN (catches accidental deletion) — bump it when intentionally adding
   tests; see tests/audit-unified.mjs:579.
- audit:verify - 35 self-test controls, all passing (incl. PHASE V var-era
  layer contracts + PHASE S shell integrity + PHASE F fluidity rate-cap
  contract: uncapped slow lerp FAILs, rate-capped planted-feel PASSes +
  PHASE CE csp-evaluator both directions: known-bypass origin FAILs,
  production CSP PASSes + PHASE O osv both directions: vulnerable pinned
  dep FAILs, production manifest PASSes)
- Scanners: 11 mandatory (tdz, fp, brace, csp, csp-eval, osv, domnull, visual, shell, agent-config, extract+parse)
  + 1 plug-in (fluidity: G0-G4 perfection gate; G1 accepts a slow tc ONLY
  when the same block applies a hard rate cap ≤ CONFIG.maxPlantedRateDegS
  — the 1.14.0 planted-feel contract) plus meta-verifier
  + unified audit-unified.mjs (single-extract, 40 checks, E1-E6)
- Playwright rig: 18 tests — 2 DOM-geometry (visual-regression), 7 axe
  tests over 8 states (boot, telemetry focus, 3 modals, Aero fullscreen,
  Drive/Map Mode), 8 pixel-baseline tests (7 state screenshots + 1 meta
  control where an injected paint change must FAIL), 1 memory/long-task smoke
  (10 toggle cycles, post-GC heap <3 MB, DOM growth <80, no long task >100 ms).
  Golden PNGs: tests/pixel-baseline.spec.js-snapshots/ (8 files, regenerated
  deliberately with --update-snapshots). Axe pin EMPTY since 1.15.0.
 - index.html - ~12889 lines / ~898 KB (GENERATED from src/app/ + src/index.template.html — sec 13); inline module lines 1239-12836 (~797 KB)
 - worker.js - 316 lines; sw.js - 551 lines; fuel-stations.js - ~430 lines (open-now engine added)
 - src/app/ - 49 byte-exact fragments + manifest.json (expectedModuleBytes 799305); scripts/build-app.mjs is the only writer of index.html
- ESLint - ecmaVersion 2022 (eslint.config.js:32,46); no-empty with
  allowEmptyCatch:false (eslint.config.js:19). Toolchain current as of 2026-12-06:
  eslint 10.16.0, globals 17.15.0, @eslint/js 10.0.1, @playwright/test 1.65.2
  (Chromium 159 / v1255), @axe-core/playwright 4.14.1, tailwindcss + CLI 4.3.5,
  @renovatebot/osv-offline 4.5.13 (offline DB), csp_evaluator 1.1.8.
  `npm outdated` is empty; `npm audit` reports 0 vulnerabilities.
- TypeScript - not used. Bundler - none; @tailwindcss/cli for CSS only.

## 12. MCP tooling doctrine - source of truth (binding in every session)

The tables below are the user-directed source of truth (2026-09-27; planes
amended 2026-10-04) for which MCP answers which job. They must be retained
in every session, at all cost. Retention is triple: this charter (loaded
every session via `instructions`), the `opencode.json` `mcp:` block, and the
sanity guards in tests/sanity.test.js that make silent deletion loud (the
`state.lastCssHeading` precedent applied to tooling). All three files are
git-tracked; restore from git if ever lost.

### Plane classification (2026-10-04 amendment)

User directive: MCPs are the DEVELOPMENT cockpit - Standard Reference,
Technique Reference, and QA/compliance instruments that make the app more
reliable, standards-compliant, and cyber-safe - NEVER servers for the app.
Two planes:

| Plane | Job | MCP | Why |
|---|---|---|---|
| Knowledge - Standard Reference | Spec truth | W3C/WHATWG MCP | Service Worker, Web App Manifest, Sensor / Device Orientation - the webref corpus, not blog paraphrases |
| Knowledge - Technique Reference | Live library docs | Context7 + TailwindCSS MCP | MapLibre, Leaflet, vis.gl, geomagnetism - stops hallucinated APIs; TailwindCSS MCP adds the Tailwind-specific layer (utility lookup, palette, CSS-to-Tailwind conversion, component templates) that Context7's general library docs don't cover (added 2026-10-23) |
| Knowledge - Design Reference | UI component + token reference | Basecoat UI MCP | 57 shadcn-look component templates without React, macro layout blocks, theming/dark-mode guidance, FSM recipes, static markup validation - offline, no runtime network; the design source for UI polish passes (added 2026-10-23) |
| Quality - Runtime QA evidence | Device QA | Chrome DevTools MCP | GPS emulation, sensors, Permissions-Policy, network + console inspection, perf traces - the Fetch Gate sec 6 / Visual sec 7 instrument |
| Quality - Regression | 390x844 visual rig | Playwright MCP | Real drags, offline proofs, visual regression |
| Quality - Compliance audit | PWA audit | Lighthouse MCP | Installability, HTTPS, SW - not sensors |
| Quality - Ground-truth verification | Route-math + OSM dataset checks | OSRM (user-scope) / OSM Overpass | Backend verification only. Do not put compass on a server |
| Workflow - Repo remote | Issues / PRs / checks | GitHub MCP | Token-gated; dark until `GITHUB_TOKEN` is set |

Banned plane - DATA (2026-10-04): No data-plane MCP. No MCP may be a backend
the app depends on, and no data-source wrappers (weather / Open-Meteo /
METAR class) - they wrap the same keyless endpoints the app fetches
directly, so a wrapper adds only schema risk (the first-real-call lesson)
and can normalize away the exact API shape traps the audits exist to catch
(the 1.9.0 daily suffixed-unixtime and 1.10.0 marine ISO8601 traps were
both found by hitting the raw API). Agent-side ground-truth probing = raw
fetch + chrome-devtools network panel. Cyber-safety upgrades belong in the
audit pipeline as scanners (SHIPPED 1.14.3: csp-evaluator-gate.mjs +
osv-audit.mjs + the axe-core a11y fixture), not behind new MCPs.

Verified wiring - every entry was proven two ways before install: `npm
view` (package exists on the registry) + a live MCP initialize handshake
(server launches and speaks the protocol), then exercised by first real
call per server class. No package is wired on name-recognition. Standing
counter-example: `@googlemaps/mcp` returns npm 404 - Google's official
Maps MCP is not npm-distributed and this box has neither uv nor docker.
Second counter-example (2026-10-23): Tailkits UI MCP is not npm-distributed
(`npm view` 404, zero registry matches) - it is a proprietary paid ($49/yr)
local-connector service for Tailkits' own component library, unwirable via
the `npx -y` convention (rule 2); revisit only if they publish a package.

| opencode key | Launch (`npx -y <package>`) | Verified | Notes |
|---|---|---|---|
| `context7` | `@upstash/context7-mcp` | v4.1.1, handshake OK; re-proven live 2026-10-04 (Leaflet resolve + docs query); re-proven 2027-01-01 v4.9.22 after stale npx-cache clear (ERR_MODULE_NOT_FOUND cascade) | Keyless (rate-limited); optional `--api-key`. Prefer over web search for library/API docs. |
| `w3c` | `@shuji-bonji/w3c-mcp` | v0.3.0, handshake OK; re-proven live 2026-10-04 (appmanifest spec) | Serves W3C's own `@webref` corpus (IDL/CSS/elements) - spec answers, not blog paraphrases. |
| `lighthouse` | `@danielsogl/lighthouse-mcp` | v2.0.1, handshake OK | Runner stays Windows-blocked (`\\?\` EPERM, 2 reproductions); the chrome-devtools `lighthouse_audit` wrapper is the working compliance path (A11y 91 / BP 100 / SEO 91 at 1.14.0). |
| `chrome-devtools` | `chrome-devtools-mcp@latest` | in config since 1.8.x; re-proven live 2026-10-04 | GPS emulation, sensors, Permissions-Policy, network + console, perf traces, Lighthouse wrapper. |
| `openstreetmap` | `@cyanheads/openstreetmap-mcp-server` | v0.5.2, handshake OK | Overpass class proven live (fuel stations 413 m from the pin, 1.14.0); the 3 Nominatim-shaped tools fail their own output schema in v0.5.2 (`boundingbox` items declared `false`). v0.6.0 released 2026-10-03 - re-probe after the next restart (`npx -y` pulls latest). |
| `tailwindcss` | `tailwindcss-mcp-server` | v0.1.1, handshake OK; real tool call proven (get_tailwind_colors → full blue palette, 10 shades) | Tailwind CSS Technique Reference: utility lookup by category/property, color palette, config guides, CSS→Tailwind conversion, component templates, docs search. Fills the Tailwind-specific gap Context7's general library docs don't cover. Keyless. |
| `basecoat-ui` | `@intellmedia/basecoat-ui-mcp@1.8.0` | v1.8.0, handshake OK; real tool call proven (search_components → button/button-group/toggle). PINNED 2027-01-01: latest tarball crashes ENOENT on missing `dist/data/catalog/component-stacks.json` (handshake-proven); do not unpin until upstream ships the file | Basecoat UI (shadcn/ui look without React): component templates (57 components), macro layout blocks, theming/dark-mode guidance, FSM recipes, static markup validation. Offline (no runtime network), stdio. Design reference for UI polish passes. |
| `playwright` | `@playwright/mcp` | pre-existing; 390x844 rig | Visual regression + runtime proofs (recenter drags, offline reloads). |
| `github` | remote (`api.githubcopilot.com/mcp/`) | pre-existing; handshake protocol not re-proven | Dark until `GITHUB_TOKEN` is set as a user env var + opencode restarted. `enabled:false` in project + global config until then (2027-01-01: empty Bearer → HTTP 400 badly-formatted reds); flip both to true once the token exists. |

Retired:

- `geoapify` (`@pipeworx/mcp-geoapify`) - RETIRED 2026-10-04. The one
  data-plane-shaped slot (places/geocode backend); keyless-refuses without
  `GEOAPIFY_API_KEY` and was never used by a completed audit. Places and
  geocode probing is covered by OSM + raw fetches. Its absence from
  `opencode.json` is enforced by a negative sanity guard; takes effect on
  next opencode restart (rule 5).

User-scope (not in project opencode.json):

- `osrm` - user-scope ground-truth verification instrument for route math;
  live-proven 2026-10-04 (real 13.2 km Manila route, Ronquillo St to 28th
  St). The app's routing stays in-app fetches (OSRM/Valhalla) - the MCP
  only verifies agent-side. Not project-wired: the exact package behind
  the session tools is unverified, and rule 2 forbids wiring on assumption.

The `opencode.json` entry IS the installation: `npx -y` streams and caches
the package on first use; nothing is installed globally.

Rules (binding):

1. Sensor-side truth never goes through an MCP server. Compass, heading
   fusion, and GPS smoothing stay on-device (MagHeadingFuser,
   deviceorientation, watchPosition). Servers serve the development
   process only: docs, specs, audits, device emulation, ground-truth
   verification. The phone is the sensor; a server cannot feel a
   magnetometer.
2. Before adding any new MCP server: prove it exists (`npm view <pkg>`) and
   test-launch it (initialize handshake over stdio) — then exercise at
   least one real tool call per server class. The initialize handshake
   proves protocol, NOT per-tool output schemas: the osm-server Nominatim
   tools passed the 2026-09-27 handshake and then failed their own output
   schema on first real call (2026-09-29 lesson — `boundingbox` items
   declared `false` in v0.5.2). First-real-call probing is the true
   verification tier. This doctrine exists to stop hallucinated APIs - it
   must not ship a hallucinated server.
3. Context7 over web search for library/API docs; the W3C server over blog
   paraphrases for spec questions (Service Worker, Web App Manifest,
   Sensors, DeviceOrientation all live in webref).
4. These MCPs run in opencode's process space. They never touch the app's
   CSP, sw.js precache, or ship surface - editing opencode.json alone
   triggers no audit pipeline (sec 2 covers index.html/worker.js/sw.js/
   tests/).
5. After editing opencode.json, restart opencode - config loads once at
   startup; a running session keeps the already-loaded config. (The
   geoapify retirement takes effect on the next restart.)
6. `playwright` and `github` (pre-existing config) remain: playwright is
   the 390x844 visual-regression rig for /audit; github is the repo
   remote. Same retention rules apply.
7. No data-plane MCPs (the 2026-10-04 plane classification). Adding a
   weather/Open-Meteo/METAR-class wrapper is a doctrine violation even
   though it would run agent-side: ground-truth probing goes through the
   same primitives the app uses (raw fetch, chrome-devtools network
   panel), so wrappers only add schema risk and hide API shape traps.

## 13. Source layout — Path B generated single file (2026-12-05)

The editable source of the inline engine is **`src/app/NN-name.js`** (49 byte-exact
fragments, ordered by `src/app/manifest.json`), plus **`src/index.template.html`**.
**`index.html` is a generated artifact** — never hand-edit it.

```
src/index.template.html  ─┐
src/app/manifest.json    ─┼─→ npm run build:app ─→ index.html (shipped)
src/app/00..48-*.js      ─┘
```

Why this shape (rather than a true ES-module split): the audit scanners,
`extract-module.mjs`, `sanity.test.js`, `shell-audit.mjs`, the CSP `'unsafe-inline'`
contract, `sw.js` precache and `deploy.bat` all key off one generated file. Keeping
its bytes identical means every gate keeps proving exactly what ships, with zero
scanner rewrites. The initial split was byte-verified round-trip: 850,337 bytes,
sha256 `ea12dce238ea77d2...` (unchanged from the pre-split single file).

Rules:
1. Edit a fragment (or the template), then `npm run build:app`. Commit BOTH the
   fragment and the regenerated `index.html` together. A deliberate fragment
   size change also requires updating `expectedModuleBytes` in
   `src/app/manifest.json` — that pin is what makes an accidental partial
   edit fail loudly instead of shipping a half-applied source tree.
2. `npm run build:app:check` (inside `precheck` and `deploy.bat`) fails on drift —
   a stale generated file is a ship-blocker, same class as the 1.5.0 encoding incident.
3. Fragments are NOT standalone modules: they share one top-level scope after
   concatenation, so a `const` declared in fragment 18 is visible in fragment 39.
   E2 TDZ scanning still runs on the assembled extract, so use-before-declare
   across fragments is caught by the existing scanner.
4. `eslint.config.js` ignores `src/app/**` because fragments are incomplete by
   design; `scripts/**/*.mjs` is linted with Node globals instead.
5. To move a section between fragments, cut at a `// --- BANNER ---` line so the
   manifest order stays semantically meaningful. Do not introduce `import`/`export`
   without re-coordinating the whole pipeline (that is Path A / major version).
