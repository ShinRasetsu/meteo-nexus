        // --- PHASE W3: Brier skill log (forecast-vs-observed) ---
        // Tiny ring buffer persisted in localforage. Each fetch snap-shots a few
        // *future* hours of forecast so that future fetches can come back and verdict
        // the predictions against what the same API just reported for `now`.
        //
        // Why this matters:
        //   • Static weights (even regional+lead-time) are a hand-set prior. The right
        //     long-term answer is to let *outcomes* tell us which model actually scores
        //     better for this user's geography, then shift weight toward whoever wins.
        //   • This module is the cheapest possible first step: it persists comparisons
        //     to localforage without sending telemetry, and surfaces a per-model Brier
        //     score in the console so the user (or a future skills page) can audit.
        //
        // Brier definition: BS = mean((f - o)^2) where f ∈ [0,1] is the forecast
        // probability of "rain" (we derive it via WeatherEnsemble._precipContribution
        // — same Brier ramp used by the live consensus — so the score measures the
        // skill of *this consensus curve*), and o ∈ {0,1} is the observed yes/no.
        // Lower BS = better. A climatology baseline of "always 30%" scores ~0.21.
        //
        // Persistence key: 'meteo_brier_log_v1' = array of {hourEpoch, votesByModel,
        // observedMm}. Ring-capped at 600 entries (~24 waypoints × 25 hours) so disk
        // stays bounded.
        const BRIER_KEY = 'meteo_brier_log_v1';
        const BRIER_CAP = 600;
        let _brierCache = null;
        let _brierWriteIdx = 0;

        async function _loadBrierLog() {
            if (_brierCache) return _brierCache;
            try { _brierCache = (await localforage.getItem(BRIER_KEY)) || []; }
            catch (e) { _brierCache = []; }
            return _brierCache;
        }
        async function _saveBrierLog(arr) { _brierCache = arr; try { if (!state._purging) await localforage.setItem(BRIER_KEY, arr); } catch (e) { console.debug('Brier log save failed (intentional silencer):', e && e.message); } }

        // Append up to 3 future hours of per-model votes (hour-aligned to the
        // response's hourly.time array so we can match later observations).
        async function brierRecordForecast(dFore) {
            if (!dFore || !dFore.hourly || !dFore.hourly.time) return;
            const h = dFore.hourly;
            const nowMs = Date.now();
            const bucketLat = (state.telemetryCache && state.telemetryCache.lat != null) ? Math.round(state.telemetryCache.lat * 10) / 10 : null;
            const bucketLon = (state.telemetryCache && state.telemetryCache.lon != null) ? Math.round(state.telemetryCache.lon * 10) / 10 : null;
            if (bucketLat === null || bucketLon === null) return;
            // Record 3 hours: T+1, T+2, T+3 (skip T+0 since that's "now" and there's
            // no forecast to validate). Use T+24..T+48 too? No — 48h lead is outside
            // the EMA horizon over which we'll ever collect a meaningful sample.
            const log = await _loadBrierLog();
            for (let leadHour = 1; leadHour <= 3; leadHour++) {
                // Find the hour index in h.time closest to now + leadHour * 3600.
                // Binary search the sorted-ascending h.time array; previously
                // a per-lead O(n) linear scan ran ~3×168 iterations per call.
                const target = nowMs / 1000 + leadHour * 3600;
                const bestIdx = findHourIndexForUnixMs(h.time, target * 1000);
                const d = Math.abs(h.time[bestIdx] - target);
                if (d > 1800) continue;   // out of API range or > 30 min off
                // Per-model forecast-vote contribution 0..1, using the same ramp as the
                // live consensus. We *do not* apply regional weights here — the Brier
                // score is per-model, weights would just dilute the comparison.
                const votes = {};
                for (const _m of WeatherEnsemble.models) {
                    const arr = h[`precipitation_${_m}`];
                    if (!arr) { votes[_m] = null; continue; }
                    const v = arr[bestIdx];
                    votes[_m] = (v == null) ? null : WeatherEnsemble._precipContribution(v);
                }
                log.push({ t: nowMs, hourEpoch: h.time[bestIdx], lat: bucketLat, lon: bucketLon, votesByModel: votes, observedMm: null });
            }
            // Trim oldest entries (FIFO). Keeps ~24h × ~3 entries/cat-1 epoch.
            // At 600 entries, Array.shift() is negligible (~3-6 entries shifted
            // every hour — far cheaper than the complexity of a manual ring buffer).
            while (log.length > BRIER_CAP) log.shift();
            await _saveBrierLog(log);
        }

        // Observation pass — for every entry whose hourEpoch has already passed and
        // whose observation has not yet been recorded, take the current dCurr's
        // precipitation reading (if that hour is bracketed by dFore) and backfill
        // observedMm. Then compute the rolling Brier score per model and surface via
        // console.info + __METEO_CORE_STATE.brierScores.
        async function brierRecordObservation(dFore) {
            if (!dFore || !dFore.hourly || !dFore.hourly.time) return;
            const h = dFore.hourly;
            const nowSec = Date.now() / 1000;
            const log = await _loadBrierLog();
            if (log.length === 0) return;
            // Find current-hour precipitation from h.precipitation (best_match model).
            // Yes — observation is biased to be the same API's re-forecast, NOT a true
            // rain gauge; this is a known limitation but the *relative* skill ordering
            // of models is still meaningful because every model is now re-forecasted
            // by the same engine. With a real weather station pluggable later we'd
            // swap observation source here.
            // FIX: with &models= present, hourly carries only SUFFIXED precip
            // arrays (precipitation_ecmwf_ifs025, ...) — unsuffixed
            // h.precipitation never exists, so the old probe left nowIdx at
            // -1 and observations never recorded ("LEARNING..." forever).
            // Prefer the legacy unsuffixed array (old caches), else the first
            // available suffixed model array as the observation proxy.
            const observedBestMatch = h.precipitation
                || WeatherEnsemble.models.map((_m) => h[`precipitation_${_m}`]).find((a) => Array.isArray(a))
                || null;
            let nowIdx = -1;
            if (observedBestMatch) {
                // O(log n) binary search of the sorted-ascending h.time array;
                // previously an O(n) linear scan.
                nowIdx = findHourIndexForUnixMs(h.time, nowSec * 1000);
                const bestDiff = Math.abs(h.time[nowIdx] - nowSec);
                if (bestDiff > 3600) nowIdx = -1;
            }
            if (nowIdx < 0) return;
            const observedMm = observedBestMatch[nowIdx] || 0;
            const obsThresholdBet = WeatherEnsemble.WET_THRESHOLD_MM || 0.1;
            // For each log entry whose predicted hour is now or in the past, record
            // the observation and tag it verified. We don't try to backfill old past
            // ones (browser session may have offline-gapped); just take what we can.
            const votesByModel = WeatherEnsemble.models;
            const tally = {};
            for (const _m of votesByModel) tally[_m] = { sum: 0, n: 0 };
            let changed = false;
            // 1.16.4: geo-bucket identity — a vote recorded at bucket A must
            // never be scored against bucket B's observation. A driver
            // crosses ~11 km buckets every ~8 min at highway speed, so most
            // verifications were cross-geo pairs: noise that compressed or
            // distorted the skill ratios feeding the 1.16.0 weight adapter.
            // Same derivation as brierRecordForecast; a mismatched entry is
            // skipped (it expires unverified by the hourEpoch gate — no
            // information, no vote).
            const bucketLat = (state.telemetryCache && state.telemetryCache.lat != null) ? Math.round(state.telemetryCache.lat * 10) / 10 : null;
            const bucketLon = (state.telemetryCache && state.telemetryCache.lon != null) ? Math.round(state.telemetryCache.lon * 10) / 10 : null;
            for (const e of log) {
                if (e.observedMm !== null) continue;       // already observed
                if (Math.abs(e.hourEpoch - h.time[nowIdx]) > 1800) continue; // only verify THIS hour's predictions
                if (bucketLat === null || bucketLon === null || e.lat !== bucketLat || e.lon !== bucketLon) continue; // 1.16.4: geo-bucket identity
                e.observedMm = observedMm;
                changed = true;
                // Tally for any completed entry where this model had a non-null vote.
            }
            if (changed) {
                let totalObserved = 0;
                for (const e of log) {
                    if (e.observedMm === null) continue;
                    totalObserved++;
                    const o = (e.observedMm >= obsThresholdBet) ? 1 : 0;
                    for (const _m of votesByModel) {
                        const f = e.votesByModel && e.votesByModel[_m];
                        if (f === null || f === undefined) continue;
                        tally[_m].sum += (f - o) * (f - o);
                        tally[_m].n += 1;
                    }
                }
                const scores = {};
                for (const _m of votesByModel) {
                    scores[_m] = tally[_m].n > 0 ? tally[_m].sum / tally[_m].n : null;
                }
                window.__METEO_CORE_STATE.brierScores = scores;
                const readyCount = totalObserved;
                if (readyCount >= 3) {
                    console.info('BrierSkill (n=' + readyCount + '): ' + WeatherEnsemble.models.map(m => {
                        const s = scores[m]; return `${m}=${(s == null ? 'NA' : s.toFixed(3))}`;
                    }).join('  '));
                }
                // AC-1 (1.16.0): Brier closed loop — publish the per-model
                // skill summary the weight adapter consumes. `scores` above
                // keeps its display shape untouched; the summary carries the
                // observation counts the minObs gate needs.
                const _skill = {};
                for (const _m of votesByModel) {
                    _skill[_m] = { brier: (tally[_m].n > 0 ? tally[_m].sum / tally[_m].n : null), n: tally[_m].n };
                }
                _skillSummary = _skill;
                try { if (!state._purging) await localforage.setItem('meteo_skill_v1', { skill: _skill, ts: Date.now() }); }
                catch (e) { console.debug('Skill persist failed (intentional silencer):', e && e.message); }
                // AC-1 observability: live adaptation factors on the skill
                // line, so a device pass can verify the loop is engaged
                // (all x1.00 until models cross the minObs gate).
                try {
                    const _adapted = adaptWeightsBySkill(_skill, WeatherEnsemble.weights, null);
                    console.info('BrierAdapt: ' + WeatherEnsemble.models.map((_m2) => {
                        const _b = WeatherEnsemble.weights[_m2] || 0;
                        const _f = _b > 0 ? _adapted[_m2] / _b : 1;
                        return _m2 + 'x' + _f.toFixed(2);
                    }).join(' '));
                } catch (_) { /* display-only */ }
            }
            // PERF-15: only persist when the log was actually mutated. The
            // previous code unconditionally called `_saveBrierLog(log)` at
            // the end of every tick — re-serializing all 600 entries (the
            // whole array goes through IndexedDB structured clone on every
            // `localforage.setItem`) whenever this method runs, even if
            // nothing about `observedMm` had flipped. `brierRecordForecast`
            // still always persists (it always pushes new entries), but at
            // most observation ticks now skip the disk write entirely.
            if (changed) await _saveBrierLog(log);
        }
        // Expose a small getter for future UI usage.
        window.getMeteoBrierScores = function() { return window.__METEO_CORE_STATE.brierScores || null; };
        // AC-1 (1.16.0): boot-restore the persisted skill summary so scored
        // evidence survives a reload. Fire-and-forget from runApp: neutral
        // base weights stand until it lands; a missing row is the cold start
        // (also the correct state).
        async function loadSkillSummary() {
            try {
                const row = await localforage.getItem('meteo_skill_v1');
                // 1.16.4: age bound — a months-old row (recorded under older
                // model versions or a different climate) previously drove
                // adaptation from boot until the first Brier tick; the row's
                // own ts field exists for exactly this. Older than 14 days →
                // treat as cold start (neutral base weights).
                if (row && row.skill && typeof row.skill === 'object' &&
                    typeof row.ts === 'number' && (Date.now() - row.ts) < 14 * 24 * 3600 * 1000) _skillSummary = row.skill;
            } catch (_) { /* cold start — base weights stand */ }
        }

        // PERF: last-payload signature gate. While stationary, the SW serves the
        // byte-identical cached response every 5 min; the full normalize + render
        // pass (thousands of DOM writes across telemetry card / glance strip /
        // timeline) ran for a payload that changed nothing. Keyed on the only
        // fields that can change between SW-cached copies: the observation time,
        // the forecast window, offline state, and the cache timestamp. Brier
        // observation recording (brierRecordObservation) lives in fetchData, NOT
        // here, so a skipped pass never loses scoring data.
        // FIX-1.4.1: the signature also carries the rendered current values
        // (temperature, weather code, precip, wind speed/dir, is_day), the
        // attempted fetch location (state.telemetryCache lat/lon, set in fetchData
        // before this call), and the chart-content fingerprint below. Without
        // these, driving around in the same 15-min observation slot with an
        // SW-served byte-identical body skipped the pass — leaving the telemetry
        // card / chart / HUD showing the OLD location's weather until the
        // observation time rolled over.
        // PERF: chart-content fingerprint — hourly window bounds plus first/mid/last
        // cells of the renderer's probe arrays (temperature + precipitation from the
        // first model, solar radiation, UV index). Feeds BOTH the pass gate here
        // (chart-only revisions must still re-normalize) and the renderChart gate at
        // the bottom of the pass (a 15-min observation roll with unchanged hourly
        // content must NOT rebuild the chart). Per-fetch cost: ~14 array reads.
        let _lastPayloadSig = null;
        let _lastChartSig = null;
        // Rain countdown: first minutely_15 cell ≥0.1 mm (measurable, same
        // convention as the route timeline) → minutes out. Clean 12-cell
        // window → -1 (DRY 3H); no minutely data → null ('---'). Computed
        // at fetch cadence where minutely is published, never per frame.
        function computeRainEta() {
            try {
                const m = window.__METEO_CORE_STATE.minutely;
                const arr = (m && Array.isArray(m.precipitation)) ? m.precipitation : null;
                if (!arr || !arr.length) { window.__METEO_CORE_STATE.rainEta = null; return; }
                // FIX: anchor cells to their absolute times. Live cells are
                // ~now, but the offline/denied-cache replay paths hand over
                // cells anchored at the ORIGINAL fetch time — the old code read
                // cell k as k*15 min from NOW, so a 2 h-old cache promised
                // "RAIN ~45 MIN" for rain already past. Skip cells in the past.
                const t0 = (m && Array.isArray(m.time) && typeof m.time[0] === 'number') ? m.time[0] * 1000 : null;
                // 1.14.1: Math.floor, not Math.round — a half-elapsed current
                // cell (7.5 min in) rounded UP to 1, skipping the CURRENT cell
                // and overstating time-to-rain by up to 7.5 min. The verdict's
                // own slot search uses exact floor semantics (t <= now < t+900)
                // — the two surfaces must agree, and a driving countdown must
                // never understate urgency.
                const offset = t0 ? Math.max(0, Math.floor((Date.now() - t0) / 900000)) : 0;
                if (offset >= arr.length) { window.__METEO_CORE_STATE.rainEta = null; return; } // fully stale window — honesty over a wrong number
                for (let k = offset; k < arr.length; k++) {
                    if (typeof arr[k] === 'number' && arr[k] >= 0.1) { window.__METEO_CORE_STATE.rainEta = (k - offset) * 15; return; }
                }
                window.__METEO_CORE_STATE.rainEta = -1;
            } catch (e) { console.debug('[aero] rainEta compute failed:', e && e.message); window.__METEO_CORE_STATE.rainEta = null; }
        }

        // Sun-chip helper: next two rise/set events from the daily block,
        // ordered upcoming-first (afternoon -> SET then RISE; morning ->
        // RISE then SET). Accepts unixtime NUMBERS (what &models= returns
        // for suffixed daily sun times) and ISO strings (unsuffixed form);
        // ISO wall time is converted to epoch via utc_offset_seconds, so
        // travellers see station time, not device time — no Date.parse TZ
        // pitfalls. Null when <2 upcoming events remain (stale offline
        // cache past its window, or unparseable daily).
        function nextSunPair(daily, nowMs, offSec) {
            try {
                if (!daily || !Array.isArray(daily.sunrise) || !Array.isArray(daily.sunset)) return null;
                const off = (offSec || 0) * 1000;
                const ev = [];
                const push = (v, kind) => {
                    let t = -1;
                    if (typeof v === 'number' && Number.isFinite(v)) t = v * 1000;
                    else if (typeof v === 'string') {
                        const m = v.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/);
                        if (!m) return;
                        t = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) - off;
                    } else return;
                    const d = new Date(t + off);
                    ev.push({ kind, t, hm: String(d.getUTCHours()).padStart(2, '0') + ':' + String(d.getUTCMinutes()).padStart(2, '0') });
                };
                daily.sunrise.forEach(v => push(v, 'rise'));
                daily.sunset.forEach(v => push(v, 'set'));
                ev.sort((a, b) => a.t - b.t);
                const i = ev.findIndex(e => e.t > nowMs);
                if (i < 0 || i + 1 >= ev.length) return null;
                return [{ kind: ev[i].kind, hm: ev[i].hm }, { kind: ev[i + 1].kind, hm: ev[i + 1].hm }];
            } catch (_) { return null; }
        }

        async function processTelemetryPayload(dCurr, dFore, dSolar, isOffline = false, cachedTimestamp = null, dDaily = null) {
            if (dCurr && dCurr.elevation !== undefined) {
                window.__METEO_CORE_STATE.topoAltitude = dCurr.elevation;
            }
            const probeCells = (a) => (Array.isArray(a) && a.length > 0)
                ? a[0] + '|' + a[Math.floor(a.length / 2)] + '|' + a[a.length - 1]
                : '||';
            const _hC = dFore && dFore.hourly ? dFore.hourly : null;
            const _hS = dSolar && dSolar.hourly ? dSolar.hourly : null;
            // FIX-1.4.1: chartSig only probed models[0] while the chart datasets
            // blend all 4 models — a changed model 2+ array (or its temperature
            // crossing a probe cell) slipped past the sig and the chart kept stale
            // data. Probe every model's arrays now (2 probes x N models).
            const chartSig = (_hC && _hC.time ? _hC.time[0] + '|' + _hC.time[_hC.time.length - 1] : '') + '|' +
                             // FIX: chart window anchor — h.time is pinned to
                             // local midnight all day, so without a now-bucket
                             // the window [nowIndex, +24) silently stopped
                             // sliding between model runs (chart showed hours
                             // in the past at its left edge). One extra read
                             // per fetch; re-render ≤ 1/hour.
                             Math.floor(Date.now() / 3600000) + '|' +
                              // FIX: hourly wind arrays (windEnsemble → Aero HUD)
                              // were unprobed — a model run touching only wind
                              // left rendered wind stale until the next 15-min
                              // current-block roll. +5 array reads per fetch.
                               // 1.16.1: + weather_code + wind_gusts probes — a run
                               // touching only those lanes left the N/M AGREE badge,
                               // focus-matrix gust column and gustPeak stale (pin
                               // headline was safe via curr.weather_code in the sig).
                               // 1.16.4: + wind_direction + precipitation_probability
                               // — a run touching only those lanes left the Aero wind
                               // readout (wdBlend → CORE_STATE.windDir) and the focus
                               // prob column (nativePrecipProb) stale until the hourly
                               // anchor flipped (≤1 h).
                               WeatherEnsemble.models.map(_m => probeCells(_hC ? _hC['temperature_2m_' + _m] : null) + '|' + probeCells(_hC ? _hC['precipitation_' + _m] : null) + '|' + probeCells(_hC ? _hC['wind_speed_10m_' + _m] : null) + '|' + probeCells(_hC ? _hC['weather_code_' + _m] : null) + '|' + probeCells(_hC ? _hC['wind_gusts_10m_' + _m] : null) + '|' + probeCells(_hC ? _hC['wind_direction_10m_' + _m] : null) + '|' + probeCells(_hC ? _hC['precipitation_probability_' + _m] : null)).join('|') + '|' +
                             probeCells(_hS ? _hS.shortwave_radiation : null) + '|' +
                             probeCells(_hS ? _hS.uv_index : null);
            const payloadSig = String(dCurr?.current?.time ?? '') + '|' +
                               String(dCurr?.current?.temperature_2m ?? '') + '|' +
                               String(dCurr?.current?.apparent_temperature ?? '') + '|' +
                               String(dCurr?.current?.weather_code ?? '') + '|' +
                               String(dCurr?.current?.precipitation ?? '') + '|' +
                               String(dCurr?.current?.rain ?? '') + '|' +
                               String(dCurr?.current?.showers ?? '') + '|' +
                               String(dCurr?.current?.snowfall ?? '') + '|' +
                               String(dCurr?.current?.relative_humidity_2m ?? '') + '|' +
                               String(dCurr?.current?.pressure_msl ?? '') + '|' +
                               String(dCurr?.current?.visibility ?? '') + '|' +
                               String(dCurr?.current?.cloud_cover ?? '') + '|' +
                               String(dCurr?.current?.wind_speed_10m ?? '') + '|' +
                               String(dCurr?.current?.wind_gusts_10m ?? '') + '|' +
                               String(dCurr?.current?.wind_direction_10m ?? '') + '|' +
                               String(dCurr?.current?.is_day ?? '') + '|' +
                               (dCurr?.elevation ?? '') + '|' +
                               (isOffline ? 1 : 0) + '|' +
                               (cachedTimestamp ?? '') + '|' +
                               (state.telemetryCache ? state.telemetryCache.lat : '') + '|' +
                               (state.telemetryCache ? state.telemetryCache.lon : '') + '|' +
                               chartSig + '|' +
                               // 1.13.2: measurement fingerprint — radar/METAR state is
                               // verdict input but was NOT in the sig, so a bit-identical
                               // payload (stationary GPS, no current.time roll) could pin
                               // a stale verdict for up to 15 min after the measurement
                               // flipped. The frame/stamp keys change exactly when the
                               // measurements do.
                                String(window.__METEO_CORE_STATE.radarNow?.frameTime ?? '') + '|' +
                                String(window.__METEO_CORE_STATE.radarNow?.ts ?? '') + '|' +
                                String(window.__METEO_CORE_STATE.metarObs?.obsTime ?? '') + '|' +
                                // 1.14.1: measurement AGE buckets — the value
                                // fingerprint above re-renders when the
                                // measurements CHANGE, but a radar origin dying
                                // mid-drive changed nothing (frameTime/ts/obsTime
                                // all frozen) while the verdict's own freshness
                                // math crossed the 15-min / 100-min bounds; the
                                // sig skip then pinned the stale verdict for up
                                // to another 15 min. The bucket flips exactly at
                                // each crossing → one re-render, verdict abstains
                                // on schedule.
                                (window.__METEO_CORE_STATE.radarNow?.frameTime
                                    ? Math.floor((Date.now() - window.__METEO_CORE_STATE.radarNow.frameTime * 1000) / 900000)
                                    : '') + '|' +
                                (window.__METEO_CORE_STATE.metarObs?.obsTime
                                    ? Math.floor((Date.now() - window.__METEO_CORE_STATE.metarObs.obsTime) / (100 * 60 * 1000))
                                    : '') + '|' +
                                // 1.16.1: skill + regime + minutely fingerprints — the
                                // 5-min Brier tick publishes a new _skillSummary with a
                                // byte-identical payload (stationary, no time roll), so
                                // the sig skip pinned adapted weights for up to 15 min;
                                // a minutely-window refresh without a current.time roll
                                // left rainByMinutely stale the same way.
                                (function(){ try { return _skillSig(); } catch(_) { return ''; } })() + '|' +
                                (function(){ try { const _t = state.telemetryCache; return (_t && typeof _t.lat === 'number') ? getWeightRegime(_t.lat, _t.lon) : ''; } catch(_) { return ''; } })() + '|' +
                                (function(){ try { const _m = window.__METEO_CORE_STATE.minutely; if (!_m || !Array.isArray(_m.time) || !_m.time.length) return ''; const _p = _m.precipitation; const _pv = (a) => (Array.isArray(a) && a.length ? (a[0] + '|' + a[Math.floor(a.length/2)] + '|' + a[a.length-1]) : '||'); return _m.time[0] + '|' + _m.time.length + '|' + _pv(_p); } catch(_) { return ''; } })() + '|' +
                                // 1.16.1: radar sample-ts age bucket — the 1.14.1 buckets
                                // cover frameTime + METAR obsTime but not the sample ts;
                                // a fresh-catalog/stale-sample crossing flipped
                                // radarFresh with no fingerprint change.
                                (window.__METEO_CORE_STATE.radarNow?.ts
                                    ? Math.floor((Date.now() - window.__METEO_CORE_STATE.radarNow.ts) / 1800000)
                                    : '');
            if (payloadSig === _lastPayloadSig) return;
            // NOTE: _lastPayloadSig is stamped AFTER normalize+render below —
            // never here. A throw mid-normalize leaves the gate OPEN so the
            // identical payload is retried next fetch, not skipped forever.

            // FIX-1.4.1b (F1): compute the chart-need decision BEFORE normalize so
            // the chart-only pipeline inside it can be skipped when chartSig is
            // unchanged. Mirrors the post-render gate below exactly (nothing
            // mutates _lastChartSig between here and there).
            const needsChart = chartSig !== _lastChartSig;
            const data = await normalizeTelemetryData(dCurr, dFore, dSolar, isOffline, cachedTimestamp, needsChart);

            // FIX: Aero-Vector HUD wind/gust previously sourced from single best_match (dCurr.current).
            // Now uses the weighted 4-model ensemble. Nothing in initActiveAeroTelemetry changes —
            // it only reads __METEO_CORE_STATE, so the upgrade is transparent to the HUD.
            if (data.windEnsemble) {
                if (data.windEnsemble.dir   !== null) window.__METEO_CORE_STATE.windDir   = data.windEnsemble.dir;
                if (data.windEnsemble.speed !== null) window.__METEO_CORE_STATE.windSpeed  = data.windEnsemble.speed;
                if (data.windEnsemble.gust  !== null) window.__METEO_CORE_STATE.windGust   = data.windEnsemble.gust;
            } else if (dCurr && dCurr.current) {
                if (dCurr.current.wind_direction_10m !== undefined) window.__METEO_CORE_STATE.windDir   = dCurr.current.wind_direction_10m;
                if (dCurr.current.wind_speed_10m     !== undefined) window.__METEO_CORE_STATE.windSpeed  = dCurr.current.wind_speed_10m;
                if (dCurr.current.wind_gusts_10m     !== undefined) window.__METEO_CORE_STATE.windGust   = dCurr.current.wind_gusts_10m;
            }
            // Surface the OBSERVED weather_code + is_day flag to the Aero-Vector HUD
            // (the Aero HUD renders at 60fps and reads everything from __METEO_CORE_STATE).
            // Use the observed current.weather_code, NOT the ensemble-agreement classification,
            // so the HUD shows "RAIN NOW" exactly when the dashboard does — the two displays
            // must never diverge on whether it is actually precipitating at the user's
            // location right now.
            if (dCurr && dCurr.current) {
                if (typeof dCurr.current.weather_code === 'number')  window.__METEO_CORE_STATE.weatherCode = dCurr.current.weather_code;
                if (typeof dCurr.current.is_day         === 'number') {
                    window.__METEO_CORE_STATE.isDay = dCurr.current.is_day;
                    // Night-mode auto switch — preserves driver night vision by dimming
                    // HUD chrome + deepening map filter when the sun goes down. Toggle
                    // is idempotent so repeated telemetry refreshes don't retrigger.
                    const wantNight = (dCurr.current.is_day === 0);
                    if (wantNight && !document.body.classList.contains('night')) {
                        document.body.classList.add('night');
                    } else if (!wantNight && document.body.classList.contains('night')) {
                        document.body.classList.remove('night');
                    }
                }
                if (typeof dCurr.current.precipitation   === 'number')  window.__METEO_CORE_STATE.precipitation = dCurr.current.precipitation;
                // Precip breakdown — rain (frontal) vs showers (convective) tells you
                // whether the wet road is a persistent annoyance or a visibility hazard.
                // snowfall is cm, so the HUD can differentiate ice vs water.
                if (typeof dCurr.current.rain      === 'number') window.__METEO_CORE_STATE.rain      = dCurr.current.rain;
                if (typeof dCurr.current.showers    === 'number') window.__METEO_CORE_STATE.showers    = dCurr.current.showers;
                if (typeof dCurr.current.snowfall   === 'number') window.__METEO_CORE_STATE.snowfall   = dCurr.current.snowfall;
                if (typeof dCurr.current.cloud_cover === 'number') window.__METEO_CORE_STATE.cloudCover = dCurr.current.cloud_cover;
                if (typeof dCurr.current.relative_humidity_2m === 'number') window.__METEO_CORE_STATE.humidity = dCurr.current.relative_humidity_2m;
                if (typeof dCurr.current.pressure_msl=== 'number') window.__METEO_CORE_STATE.pressure   = dCurr.current.pressure_msl;
                if (typeof dCurr.current.visibility  === 'number') window.__METEO_CORE_STATE.visibility = dCurr.current.visibility;
                if (typeof dCurr.current.temperature_2m       === 'number') window.__METEO_CORE_STATE.temperature   = dCurr.current.temperature_2m;
                if (typeof dCurr.current.apparent_temperature === 'number') window.__METEO_CORE_STATE.apparentTemp = dCurr.current.apparent_temperature;
            }
            // Temperature trend — ensemble-blend delta between now and 1h ahead.
            // Computed in normalizeTelemetryData, plumbed through the return tuple
            // so the Aero HUD glance strip can show a compact "+3°" badge.
            if (data && typeof data.temperatureTrend === 'number') {
                window.__METEO_CORE_STATE.tempTrend = data.temperatureTrend;
            }
            // When the offline/reconstruction path reassembled `curr` from hourly
            // ensemble cells, the ensemble-blended temperature and apparent temp
            // inside that reassembled `curr` (data.curr) are MORE accurate than
            // the stale `dCurr.current` from the last online API fetch. Always
            // prefer the normalized-data temps so the glance strip, telemetry card,
            // and everything else read the same numbers from __METEO_CORE_STATE.
            if (data && data.curr) {
                if (typeof data.curr.temperature_2m === 'number')       window.__METEO_CORE_STATE.temperature   = data.curr.temperature_2m;
                if (typeof data.curr.apparent_temperature === 'number') window.__METEO_CORE_STATE.apparentTemp = data.curr.apparent_temperature;
            }
            // Also expose the active-rain verdict (boolean) for the HUD's tiny wxm chip
            // — prec-gated so LIGHT DRIZZLE at 0.0 mm no longer forces red chip + sonar.
            if (typeof window.__METEO_CORE_STATE.weatherCode === 'number') {
                const _hudCurr = { weather_code: window.__METEO_CORE_STATE.weatherCode, precipitation: window.__METEO_CORE_STATE.precipitation, rain: window.__METEO_CORE_STATE.rain, showers: window.__METEO_CORE_STATE.showers, snowfall: window.__METEO_CORE_STATE.snowfall };
                const _hudWmo = getWmoStatus(window.__METEO_CORE_STATE.weatherCode, _hudCurr);
                // HEADLINE OVERHAUL (1.10.3): publish the CONSENSUS verdict from
                // normalize, not this code-only recompute — the card, glance strip
                // and the Aero wxm chip must never diverge on "is it raining"
                // (during the 2026-09-24 storm miss they did: card OVERCAST, the
                // models the app itself fetched were soaking). _hudWmo remains the
                // fallback when the payload somehow lacks the fields.
                window.__METEO_CORE_STATE.isRainingNow = !!(data && data.isRainingNow);
                window.__METEO_CORE_STATE.wmoDetail = (data && data.wmoDetail) ? data.wmoDetail : _hudWmo;
                window.__METEO_CORE_STATE.wmoLabel = window.__METEO_CORE_STATE.wmoDetail ? window.__METEO_CORE_STATE.wmoDetail.label : (WMO_CODES[window.__METEO_CORE_STATE.weatherCode] || null);
            }
            // Focus-only diagnostics — fetch-rate, no extra 60fps allocs
            if (data && data.wmoDetail) window.__METEO_CORE_STATE.wmoDetail = data.wmoDetail;
            if (typeof WeatherEnsemble !== 'undefined' && WeatherEnsemble.getActiveRegime) window.__METEO_CORE_STATE.regime = WeatherEnsemble.getActiveRegime();
            if (data && data.tempBand && data.tempBand[0]) window.__METEO_CORE_STATE.tempSpread = data.tempBand[0].spread;
            if (data && typeof data.currentAgreement === 'number') window.__METEO_CORE_STATE.agreement = data.currentAgreement;
            if (data && typeof data.nativePrecipProb === 'number') window.__METEO_CORE_STATE.nativePrecipProb = data.nativePrecipProb;
            // Sun chip: publish the next rise/set pair every payload (fetch
            // cadence). Assigned unconditionally — a payload without daily
            // (old offline cache) clears to null so the chip shows '--'
            // instead of a stale day's times.
            window.__METEO_CORE_STATE.sunPair = (dDaily && dDaily.daily)
                ? nextSunPair(dDaily.daily, Date.now(), (dCurr && typeof dCurr.utc_offset_seconds === 'number') ? dCurr.utc_offset_seconds : 0)
                : null;

            await renderTelemetryUI(data, isOffline);
            // PERF: chart-level signature gate — the payload gate above passes on a
            // 15-min observation roll even when the hourly chart content is
            // byte-identical; renderChart rebuilds 8 datasets + forces a full
            // Chart.js redraw for data that changed nothing visible. Gated on the
            // same fingerprint (window bounds + first/mid/last probe cells); only a
            // real content change rebuilds the chart. The tooltip refs
            // (labelsRef / timesUnixRef / hourlyAgreementRef) are refreshed inside
            // renderChart, so a skipped rebuild keeps refs that still match the
            // unchanged window.
            if (chartSig !== _lastChartSig) {
                // 1.16.10 (rev3e hunt round): stamp AFTER the render — the twin
                // of the 1.4.1 `_lastPayloadSig` fix. A throw inside renderChart
                // previously left the sig stamped, so the chart was skipped
                // FOREVER for that content window (silent freeze until the next
                // hour bucket); now a failed render retries on the next fetch.
                renderChart(data.times, data.timesUnix, data.rainData, data.solarData, data.uvData, data.hourlyAgreement, data.tempBand);
                _lastChartSig = chartSig;
            }
            // 1.16.4: the per-render CACHE_STATS query is REMOVED — its only
            // consumer (#cache-gauge) was retired at 1.8.0, so the SW ran an
            // O(N) map-cache key enumeration (thousands of entries near the
            // 50 MB budget) on every telemetry render to post a reply the
            // page discarded. The resync caller after tile prefetch (which
            // also drives SW-side eviction) is the functional path and stays.
            // FIX: stamp AFTER the render succeeds. Stamping before normalize
            // meant a throw mid-render pinned the sig — every identical retry
            // early-returned, and telemetryCache.timestamp kept the fetch gate
            // happy with nothing actually on screen (the 1.4.1 stamp-before
            // class, one surface over).
            _lastPayloadSig = payloadSig;
        }

