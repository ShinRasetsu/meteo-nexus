        // --- LAYER 2: RADAR GROUND TRUTH (RainViewer, 1.11.0) ---
        // The only observation-class source in the app: real microwave echoes
        // from precipitation overhead, not a model cell average. Proven live
        // 2026-09-25 at the user's pin (coverage mask transparent = covered;
        // coordinate tile centers the pin at pixel 128,128; ACAO:* verified).
        // METAR was probed and REJECTED for this release: aviationweather.gov
        // sends no CORS headers — browser fetch is blocked. A Worker proxy
        // route is the follow-up decision.
        //
        // RADAR_CORE_PALETTE — extracted live from RainViewer scheme-2 tiles
        // (Taipei + Singapore storm cells, 2026-09-25): a 36-entry gradient
        // from pale cyan (light rain) through deep navy (heavy) to orange/red
        // (extreme). Rarity + spatial structure fixed the ordering: light-rain
        // shades are areally common, red cores are rare. Classes are coarse by
        // design — the verdict needs rain/clear + intensity class, not exact dBZ.
        const RADAR_CORE_PALETTE = [
            { r: 136, g: 221, b: 238, cls: 'light', mmh: 0.5 },
            { r: 108, g: 209, b: 235, cls: 'light', mmh: 0.8 },
            { r: 81,  g: 197, b: 232, cls: 'light', mmh: 1.2 },
            { r: 54,  g: 186, b: 229, cls: 'light', mmh: 1.5 },
            { r: 0,   g: 163, b: 224, cls: 'moderate', mmh: 2 },
            { r: 0,   g: 154, b: 213, cls: 'moderate', mmh: 2.5 },
            { r: 0,   g: 145, b: 202, cls: 'moderate', mmh: 3 },
            { r: 0,   g: 136, b: 191, cls: 'moderate', mmh: 4 },
            { r: 0,   g: 127, b: 180, cls: 'moderate', mmh: 4.5 },
            { r: 0,   g: 119, b: 170, cls: 'moderate', mmh: 5 },
            { r: 0,   g: 112, b: 163, cls: 'moderate', mmh: 5.5 },
            { r: 0,   g: 105, b: 156, cls: 'heavy',   mmh: 7 },
            { r: 0,   g: 98,  b: 149, cls: 'heavy',   mmh: 8 },
            { r: 0,   g: 91,  b: 142, cls: 'heavy',   mmh: 9 },
            { r: 0,   g: 85,  b: 136, cls: 'heavy',   mmh: 11 },
            { r: 0,   g: 81,  b: 128, cls: 'heavy',   mmh: 13 },
            { r: 0,   g: 78,  b: 120, cls: 'heavy',   mmh: 15 },
            { r: 0,   g: 74,  b: 112, cls: 'heavy',   mmh: 18 },
            { r: 0,   g: 71,  b: 104, cls: 'heavy',   mmh: 22 },
            { r: 255, g: 238, b: 0,   cls: 'heavy',   mmh: 30 },
            { r: 255, g: 224, b: 0,   cls: 'heavy',   mmh: 35 },
            { r: 255, g: 210, b: 0,   cls: 'heavy',   mmh: 40 },
            { r: 255, g: 197, b: 0,   cls: 'heavy',   mmh: 45 },
            { r: 255, g: 183, b: 0,   cls: 'heavy',   mmh: 50 },
            { r: 255, g: 170, b: 0,   cls: 'extreme', mmh: 60 },
            { r: 255, g: 159, b: 0,   cls: 'extreme', mmh: 70 },
            { r: 255, g: 149, b: 0,   cls: 'extreme', mmh: 80 },
            { r: 255, g: 139, b: 0,   cls: 'extreme', mmh: 90 },
            { r: 255, g: 129, b: 0,   cls: 'extreme', mmh: 100 },
            { r: 242, g: 54,  b: 0,   cls: 'extreme', mmh: 120 },
            { r: 230, g: 40,  b: 0,   cls: 'extreme', mmh: 150 },
            { r: 217, g: 27,  b: 0,   cls: 'extreme', mmh: 180 },
            { r: 205, g: 13,  b: 0,   cls: 'extreme', mmh: 220 },
            { r: 193, g: 0,   b: 0,   cls: 'extreme', mmh: 260 },
            { r: 168, g: 0,   b: 0,   cls: 'extreme', mmh: 320 },
            { r: 118, g: 0,   b: 0,   cls: 'extreme', mmh: 400 }
        ];
        // 1.16.6 (A5): guarded intensity formatting for the three radar mm/h
        // readouts (pin sources note, verdict basis, node chips). The raw
        // `${mmh}mm/h` contract had no typeof/shape guard; palette values are
        // clean numbers (0.5, 2, 400) so integers stay integer-formatted and
        // sub-10 values keep one decimal without trailing-zero noise.
        function fmtRadarMmh(v) {
            if (typeof v !== 'number' || !Number.isFinite(v)) return '--';
            return v < 10 ? v.toFixed(1).replace(/\.0$/, '') : String(Math.round(v));
        }
        // 1.16.6 (B1): build the radar legend rows from the palette constant
        // itself — one representative swatch per class + its observed mm/h span
        // (the palette entries ARE the mapping). Boot-once innerHTML write.
        function buildRadarLegend() {
            const el = document.getElementById('radar-legend-rows');
            if (!el || el.dataset.built === '1') return;
            const row = (cls) => {
                const entries = RADAR_CORE_PALETTE.filter(p => p.cls === cls);
                if (!entries.length) return '';
                const c = entries[Math.floor(entries.length / 2)];
                const lo = entries[0].mmh, hi = entries[entries.length - 1].mmh;
                return `<div class="flex items-center gap-1.5 text-[9px] font-mono font-bold uppercase tracking-widest text-gray-300">` +
                    `<span style="display:inline-block;width:14px;height:8px;border-radius:2px;background:rgb(${c.r},${c.g},${c.b});box-shadow:0 0 4px rgba(${c.r},${c.g},${c.b},0.6)"></span>` +
                    `${cls.toUpperCase()} <span class="text-gray-400">${fmtRadarMmh(lo)}–${fmtRadarMmh(hi)} mm/h</span></div>`;
            };
            el.innerHTML = row('light') + row('moderate') + row('heavy') + row('extreme');
            el.dataset.built = '1';
        }
        // 1.16.6 (B1): single funnel for legend visibility — every ON/OFF path
        // (chip toggle, initMap preference restore) routes through here.
        function syncRadarLegend() {
            const el = document.getElementById('radar-legend');
            if (!el) return;
            // 1.17.13 (a11y sweep): single funnel for the toggle's exposed state.
            if (DOM.radarOverlayBtn) DOM.radarOverlayBtn.setAttribute('aria-pressed', String(!!state.radarOverlayOn));
            el.classList.toggle('hidden', !state.radarOverlayOn);
            if (state.radarOverlayOn) { buildRadarLegend(); syncRadarStatus(); }
        }
        // 1.17.8: the overlay paints only REAL echoes, so a blank map was
        // ambiguous ("working but dry" vs "broken"). Show what the pin sample
        // actually says. Mirrors the verdict's freshness contract exactly —
        // a stale or displaced sample can never print CLEAR here:
        // frame ≤ 15 min, sample ts ≤ 30 min, ≤ 5 km from the current pin.
        let _lastRadarStatusText = '';
        function syncRadarStatus() {
            if (!DOM.radarStatusText || !state.radarOverlayOn) return;
            const r = window.__METEO_CORE_STATE && window.__METEO_CORE_STATE.radarNow;
            let txt = 'RADAR · ACQUIRING';
            if (r && Number.isFinite(r.frameTime)) {
                const nowMs = Date.now();
                const frameAge = nowMs - r.frameTime * 1000;
                const sampleAge = typeof r.ts === 'number' ? nowMs - r.ts : 0;
                const radarFresh = frameAge >= 0 && frameAge < 15 * 60 * 1000 &&
                    (typeof r.ts !== 'number' || (sampleAge >= 0 && sampleAge < 30 * 60 * 1000));
                if (!radarFresh) { txt = 'RADAR · STALE — ABSTAINED'; }
                else {
                const near = typeof r.lat === 'number' && typeof r.lon === 'number' &&
                    state.autoCoords && fastDistance(state.autoCoords.lat, state.autoCoords.lon, r.lat, r.lon) <= 5000;
                if (!near) txt = 'RADAR · POSITION UNKNOWN';
                else if (r.covered === false) txt = 'RADAR · NO COVERAGE';
                else if (r.covered === true && typeof r.cls === 'string') txt = 'RADAR · WET NOW ' + r.cls.toUpperCase() + ' ~' + fmtRadarMmh(r.mmh) + 'mm/h';
                // 1.17.15: covered-but-never-capable means the mosaic has no
                // source data here (measured over PH) - do not claim CLEAR.
                else if (r.covered === true && r.cls === null && r.capable === false) txt = 'RADAR · NO SOURCE DATA HERE';
                else if (r.covered === true && r.cls === null) txt = 'RADAR CLEAR · NO ECHO AT PIN';
                else txt = 'RADAR · CHECKING';
                }
            } else if (r) {
                txt = 'RADAR · STALE — ABSTAINED';
            }
            if (txt !== _lastRadarStatusText) {
                updateText(DOM.radarStatusText, txt);
                _lastRadarStatusText = txt;
            }
        }
        // In-memory caches — fetch cadence, never per frame.
        let _radarFramesCache = null;   // { json, ts }
        let _radarCoverageCache = null; // { key, covered, ts }
        // PF-1 (1.15.1): pooled radar decode canvas. The three decode sites
        // (coverage probe, pin sample, route tiles) each built a throwaway
        // canvas + default (GPU-backed) 2d context per call, so every
        // getImageData paid a GPU→CPU readback stall — Chrome logged the
        // willReadFrequently warning on every sample. One shared canvas +
        // CPU-backed context; same-size assigns are skipped and a resize
        // auto-clears, so no stale-pixel risk.
        // SHARING CONTRACT: every drawImage→getImageData pair is synchronous
        // (no await between, single-threaded fetch chain) — including the
        // parallel route-tile jobs, whose draw→read runs contiguously after
        // their last await. A future await inserted between a draw and its
        // read would break this; keep the pairs atomic.
        const _radarCv = document.createElement('canvas');
        const _radarCx = _radarCv.getContext('2d', { willReadFrequently: true });

        // Nearest-core-color match: sampled pixel (smoothed tiles blend edges,
        // so the RGB lands between two cores — ±1 class tolerance is acceptable
        // for a rain/clear verdict + coarse intensity).
        function radarClassForPixel(r, g, b) {
            let best = null, bestD = Infinity;
            for (const p of RADAR_CORE_PALETTE) {
                const d = (p.r - r) * (p.r - r) + (p.g - g) * (p.g - g) + (p.b - b) * (p.b - b);
                if (d < bestD) { bestD = d; best = p; }
            }
            return best;
        }

        // Coverage mask (docs: transparent = covered, black = no data). Cached
        // per ~0.5° cell for 7 days — the mask "is not updated often" per docs.
        async function fetchRadarCoverage(lat, lon) {
            const key = (Math.round(lat * 2) / 2) + ',' + (Math.round(lon * 2) / 2);
            if (_radarCoverageCache && _radarCoverageCache.key === key && (Date.now() - _radarCoverageCache.ts) < 7 * 86400000) {
                return _radarCoverageCache.covered;
            }
            try {
                const cachedRow = await localforage.getItem('radar_coverage_v1');
                if (cachedRow && cachedRow[key] && (Date.now() - cachedRow[key].ts) < 7 * 86400000) {
                    _radarCoverageCache = { key, covered: cachedRow[key].covered, ts: cachedRow[key].ts };
                    return cachedRow[key].covered;
                }
            } catch (_) { /* cache read is best-effort */ }
            let covered = null;
            try {
                const url = `${CONFIG.radarTileHost}/v2/coverage/0/256/7/${lat}/${lon}/0/0.png`;
                const r = await fetchWithRetry(url, { priority: 'low', timeout: 5000 }, 1, 500);
                const blob = await readBodyOrNull(r, 8000, x => x.blob());
                if (!blob) return null;
                const bmp = await createImageBitmap(blob);
                // PF-1 (1.15.1): pooled decode canvas (see _radarCv note).
                if (_radarCv.width !== bmp.width || _radarCv.height !== bmp.height) { _radarCv.width = bmp.width; _radarCv.height = bmp.height; }
                // 1.17.15: the pooled canvas is SHARED; drawImage leaves old
                // pixels wherever the new tile is transparent (source-over),
                // so a stale echo could make a transparent coverage pixel read
                // "not covered". Clear before every draw.
                _radarCx.clearRect(0, 0, bmp.width, bmp.height);
                _radarCx.drawImage(bmp, 0, 0);
                const px = _radarCx.getImageData(Math.floor(bmp.width / 2), Math.floor(bmp.height / 2), 1, 1).data;
                covered = px[3] === 0; // transparent = covered (docs)
                bmp.close && bmp.close();
            } catch (e) { console.debug('[radar] coverage probe failed:', e && e.message); return null; }
            if (covered !== null) {
                _radarCoverageCache = { key, covered, ts: Date.now() };
                try {
                    const row = (await localforage.getItem('radar_coverage_v1')) || {};
                    row[key] = _radarCoverageCache;
                    if (!state._purging) localforage.setItem('radar_coverage_v1', row).catch(() => {});
                } catch (_) { /* best-effort */ }
            }
            return covered;
        }

        // Shared frames catalog (5-min in-memory TTL; upstream is 10-min).
        // 1.13.2: extracted so the route sampler can refresh frames itself —
        // previously a cold frames cache (route triggered before any pin
        // sample) silently produced no route sample for up to one TTL.
        async function ensureRadarFrames() {
            if (_radarFramesCache && (Date.now() - _radarFramesCache.ts) <= 300000) return true;
            const j = await fetchSiblingJSON('radar-frames', CONFIG.radarFramesApi, 5000);
            if (!j || !j.radar || !Array.isArray(j.radar.past) || !j.radar.past.length) return false;
            _radarFramesCache = { json: j, ts: Date.now() };
            return true;
        }

        // Full point-sample: frames → latest past frame → coverage gate →
        // coordinate tile (pin at center) → 3×3 max-alpha sample → class.
        // NEVER throws; resolves null when any step fails — a missing radar
        // never blocks telemetry and never votes.
        // 1.17.15: radar DATA-CAPABILITY memory. A mosaic can claim coverage
        // (mask) while carrying no source data at all - measured over the
        // Philippines: the coverage mask said covered, yet every frame was
        // echo-free for hours while Kuala Lumpur/Bangkok lit up. "No echo" is
        // only a CLEAR measurement where the radar has demonstrated it can see
        // echoes; capability is remembered per 0.5 deg cell for 7 days (the
        // mask cadence), so one dry frame never disables it.
        const RADAR_CAPABILITY_TTL_MS = 7 * 86400000;
        const _radarCellKey = (lat, lon) => (Math.round(lat * 2) / 2) + ',' + (Math.round(lon * 2) / 2);
        async function readRadarCapability(lat, lon) {
            const key = _radarCellKey(lat, lon);
            try {
                const row = (await localforage.getItem('radar_capability_v1')) || {};
                const cell = row[key];
                return { key, capable: !!(cell && cell.sawEcho && (Date.now() - cell.ts) < RADAR_CAPABILITY_TTL_MS) };
            } catch (_) { return { key, capable: false }; }
        }
        async function markRadarCapability(key) {
            try {
                const row = (await localforage.getItem('radar_capability_v1')) || {};
                row[key] = { sawEcho: true, ts: Date.now() };
                if (!state._purging) localforage.setItem('radar_capability_v1', row).catch(() => {});
            } catch (_) { /* best-effort */ }
        }

        async function fetchRadarSample(lat, lon) {
            try {
                if (!(await ensureRadarFrames())) return null;
                const past = _radarFramesCache.json.radar.past;
                const frame = past[past.length - 1];
                if (!frame || !Number.isFinite(frame.time)) return null;
                const frameAgeMs = Date.now() - frame.time * 1000;
                if (frameAgeMs < 0 || frameAgeMs >= 15 * 60 * 1000) return null;
                const covered = await fetchRadarCoverage(lat, lon);
                if (covered === null) return null;          // unknown coverage → no vote
                const cap = await readRadarCapability(lat, lon);
                // 1.14.1: stamp the sample's position — the verdict's
                // displacement gate (fetch-side move trigger is 5 km) must be
                // able to reject a backfilled/restored sample taken up to
                // ~25 km behind the driver (fresh-by-age alone let a clear
                // sky measured 20 km back suppress model rain claims here).
                if (covered === false) return { covered: false, cls: null, mmh: null, frameTime: frame.time, ts: Date.now(), lat, lon, capable: cap.capable };
                const latS = lat.toFixed(6), lonS = lon.toFixed(6);
                const url = `${CONFIG.radarTileHost}${frame.path}/256/7/${latS}/${lonS}/2/1_1.png`;
                const r = await fetchWithRetry(url, { priority: 'low', timeout: 5000 }, 1, 500);
                const blob = await readBodyOrNull(r, 8000, x => x.blob());
                if (!blob) return null;
                const bmp = await createImageBitmap(blob);
                // PF-1 (1.15.1): pooled decode canvas (see _radarCv note).
                if (_radarCv.width !== bmp.width || _radarCv.height !== bmp.height) { _radarCv.width = bmp.width; _radarCv.height = bmp.height; }
                _radarCx.clearRect(0, 0, bmp.width, bmp.height); // 1.17.15: shared canvas - no stale pixels behind transparency
                _radarCx.drawImage(bmp, 0, 0);
                // 3×3 around center (z7 ≈ 1.2 km/px → ~2 km sample radius)
                const c0 = Math.floor(bmp.width / 2), c1 = Math.floor(bmp.height / 2);
                const img = _radarCx.getImageData(c0 - 1, c1 - 1, 3, 3).data;
                // Full-tile echo scan (~300 km across at z7) for the capability
                // memory: one early-exit pass at fetch cadence.
                const _full = _radarCx.getImageData(0, 0, _radarCv.width, _radarCv.height).data;
                let _anyEcho = false;
                for (let i = 3; i < _full.length; i += 4) { if (_full[i] > 0) { _anyEcho = true; break; } }
                bmp.close && bmp.close();
                if (_anyEcho) { void markRadarCapability(cap.key); }
                const capable = cap.capable || _anyEcho;
                let bestA = 0, bi = -1;
                // 1.13.2 audit fix: the loop bound was i < 12 (3 pixels of a
                // 9-pixel window — TOP ROW ONLY, so the sample read ~1.2 km
                // NORTH of the pin and the center pixel was never examined).
                // getImageData(3,3) = 36 bytes; scan all 9 pixels.
                for (let i = 0; i < 36; i += 4) {
                    if (img[i + 3] > bestA) { bestA = img[i + 3]; bi = i; }
                }
                if (bestA < 100) {
                    // Covered + no echo = the measurement that settles
                    // "sunny drizzle" disputes: radar-clear. `capable` tells the
                    // verdict whether this radar has ever seen an echo here.
                    return { covered: true, cls: null, mmh: 0, frameTime: frame.time, ts: Date.now(), lat, lon, capable };
                }
                const m = radarClassForPixel(img[bi], img[bi + 1], img[bi + 2]);
                return { covered: true, cls: m.cls, mmh: m.mmh, frameTime: frame.time, ts: Date.now(), lat, lon, capable: true };
            } catch (e) { console.debug('[radar] sample failed:', e && e.message); return null; }
        }

