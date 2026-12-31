        // --- NORMALIZE TELEMETRY ---
        // OPTIMIZATION SUMMARY (this rewrite):
        //   • Uses WeatherEnsemble bulk APIs (weightedValueAll / bandAll /
        //     weightedWetnessAll) instead of ~24 separate per-hour calls.
        //   • UV/Solar arrays cleaned in-place via a single tight loop (formerly an
        //     intermediate new Array + .fill(0)). Avoids a per-render second copy.
        //   • Rain chart arrays are cleaned directly inline (no map+splice chain).
        //   • Wind ensemble computation now runs over the full hour vector instead of
        //     single-shot at nowIndex — so future-hour chart access & aeroHUD lookup
        //     both share one computation. Cache stays on state for reuse.
        //   • Accurate low-confidence flag: if global model weight contribution drops
        //     below ACK baseline, curr is tagged lowConfidence and UI can show a more
        //     conservative rounded value (e.g. "+" half-degree uncertainty badge).
        // Modern Web Guidance (js guide, "Do break up long tasks"): anything
        // above the ~50ms INP rule is sliced with scheduler.yield() so pending
        // user input is never starved between heavy synchronous phases.
        async function yieldToMain() {
            if (typeof scheduler !== 'undefined' && scheduler && typeof scheduler.yield === 'function') {
                try { return await scheduler.yield(); } catch (_) { /* fall through to the setTimeout path */ }
            }
            return await new Promise(resolve => setTimeout(resolve, 0));
        }

        async function normalizeTelemetryData(dCurr, dFore, dSolar, isOffline, cachedTimestamp = null, needsChart = true) {
            // 1.16.4: degenerate-payload guard — a 200 response whose hourly
            // block is missing/empty previously threw a raw TypeError at
            // `dFore.hourly.time` deep inside the normalize with half-executed
            // state. The explicit throw lands in fetchData's render catch
            // (console.error + _renderFailed → no freshness stamp → honest 5 s
            // retry) with a message that names the defect, instead of the
            // frozen screen + cryptic stack the implicit path gave.
            if (!dFore || !dFore.hourly || !Array.isArray(dFore.hourly.time) || !dFore.hourly.time.length) {
                throw new Error('degenerate telemetry payload: hourly.time missing/empty');
            }
            if (dCurr.timezone) state.targetTimezone = dCurr.timezone;
            // Cache the API-reported UTC offset (seconds) so the hour-strip in the chart
            // can render LOCAL hours instead of UTC hours. Without this fix the chart
            // labels displayed UTC time-marks while the user's wall clock + status text
            // rendered local time — producing the "I'm at 06:47 but the chart says 23:00"
            // confusion. Open-Meteo guarantees utc_offset_seconds when timezone=auto.
            if (typeof dCurr.utc_offset_seconds === 'number') state.utcOffsetSec = dCurr.utc_offset_seconds;
            // 1.17.12: finite check, not truthiness (audit finding) — lat exactly
            // 0.0 at the equator kept the PREVIOUS region's weight table.
            if (state.telemetryCache && Number.isFinite(state.telemetryCache.lat)) {
                WeatherEnsemble.setActiveWeights(state.telemetryCache.lat, state.telemetryCache.lon);
            }
            let curr = dCurr.current;
            const h    = dFore.hourly;
            const hSol = dSolar ? dSolar.hourly : null;

            const currentUnixMs = isOffline && cachedTimestamp ? cachedTimestamp : Date.now();
            let nowIndex = 0;
            if (h && h.time) {
                // O(log n) binary search replaces the prior O(n) loop;
                // the `h.time` array is sorted ascending in unix seconds.
                nowIndex = findHourIndexForUnixMs(h.time, currentUnixMs);
            }

            // Extract every model's view of every variable in one pass.
            // Raw nulls preserved here — nothing gets zeroed until chart-line cosmetics below.
            // PERF-8: single bulk pass over `_MI` instead of 8 separate calls —
            // the previous 8 `extractModelArrays(h, 'varName')` calls each ran a
            // 4-iteration loop, allocated one fresh dict, and built 4 template
            // literal strings per call (32 template strings per fetch + 8 dict
            // frames + 32 function-call frames). The bulk API emits all 8 dicts
            // in one pass with one closure frame + 32 plain string-concat keys
            // (cheaper than template literals on V8's interpreter path).
            const _allModels = WeatherEnsemble.extractAllModelArrays(h, [
                'temperature_2m', 'apparent_temperature', 'relative_humidity_2m',
                'weather_code', 'wind_speed_10m', 'wind_direction_10m',
                'wind_gusts_10m', 'precipitation', 'precipitation_probability'
            ]);
            const tempModels     = _allModels.temperature_2m;
            const feelsModels    = _allModels.apparent_temperature;
            const humidModels    = _allModels.relative_humidity_2m;
            const codeModels     = _allModels.weather_code;
            const windSpdModels  = _allModels.wind_speed_10m;
            const windDirModels  = _allModels.wind_direction_10m;
            const windGustModels = _allModels.wind_gusts_10m;
            const precipModels   = _allModels.precipitation;
            const precipProbModels = _allModels.precipitation_probability;

            const totalLen = h.time.length;
            // Modern Web Guidance (js guide): yield after the bulk pass so the
            // model-ensemble consensus work below starts on a free main thread.
            await yieldToMain();
            // 1.17.12: re-assert the regime table after the yield (audit finding,
            // verified) — a concurrent timeline render can call restoreWeights()
            // inside this window, silently swapping the weights used below.
            // Memoized per regime, so this is free when nothing changed.
            if (state.telemetryCache && Number.isFinite(state.telemetryCache.lat)) WeatherEnsemble.setActiveWeights(state.telemetryCache.lat, state.telemetryCache.lon);
            const maxSlice = Math.min(nowIndex + 24, totalLen);
            const sliceLen = maxSlice - nowIndex;

            // FIX-1.4.1b (F1): the full chart-only pipeline (times strings, timesUnix,
            // solarData, rainData Float64Arrays, bandAll, weightedWetnessAll) was
            // rebuilt on EVERY fetch even when chartSig proved the chart content
            // byte-identical — ~150 allocs + ~400 numeric ops per fetch with zero
            // consumer. The caller now passes needsChart = (chartSig changed);
            // when false, only the UI-consumed cells are computed (see below).
            const needsChartArg = (typeof needsChart === 'boolean') ? needsChart : true;
            const times      = new Array(sliceLen);
            const timesUnix  = needsChartArg ? new Array(sliceLen) : null;
            const uvData = new Array(sliceLen);
            const solarData = needsChartArg ? new Array(sliceLen) : null;
            // Solar arrays: prefer unsuffixed (legacy 3-request or synthesized single-request).
            // Fallback for raw per-model suffixed (defense in depth if synthesis is bypassed or old cache shape):
            // synthesize unsuffixed via weighted ensemble average (same weights as precip, e.g. uv_index_ecmwf null → weight renormalizes to gfs).
            let uvArr, solArr;
            if (hSol && Array.isArray(hSol.uv_index)) {
                uvArr = hSol.uv_index;
            } else if (hSol && WeatherEnsemble.models.some(m => hSol[`uv_index_${m}`] !== undefined)) {
                try {
                    const uvModels = WeatherEnsemble.extractAllModelArrays(hSol, ['uv_index']);
                    const wUv = WeatherEnsemble.weightedValueAll(uvModels.uv_index, 0, totalLen);
                    uvArr = wUv.map(v => (v === null || v === undefined) ? 0 : Math.max(0, v));
                } catch (_) {
                    const fb = new Array(totalLen).fill(0);
                    for (let i = 0; i < totalLen; i++) {
                        for (const { m } of WeatherEnsemble._MI) { const a = hSol[`uv_index_${m}`]; if (a && a[i] !== null && a[i] !== undefined) { fb[i] = Math.max(0, a[i]); break; } }
                    }
                    uvArr = fb;
                }
            } else {
                uvArr = new Array(totalLen).fill(0);
            }
            if (hSol && Array.isArray(hSol.shortwave_radiation)) {
                solArr = hSol.shortwave_radiation;
            } else if (hSol && WeatherEnsemble.models.some(m => hSol[`shortwave_radiation_${m}`] !== undefined)) {
                try {
                    const solModels = WeatherEnsemble.extractAllModelArrays(hSol, ['shortwave_radiation']);
                    const wSol = WeatherEnsemble.weightedValueAll(solModels.shortwave_radiation, 0, totalLen);
                    solArr = wSol.map(v => (v === null || v === undefined) ? 0 : Math.max(0, v));
                } catch (_) {
                    const fb = new Array(totalLen).fill(0);
                    for (let i = 0; i < totalLen; i++) {
                        for (const { m } of WeatherEnsemble._MI) { const a = hSol[`shortwave_radiation_${m}`]; if (a && a[i] !== null && a[i] !== undefined) { fb[i] = Math.max(0, a[i]); break; } }
                    }
                    solArr = fb;
                }
            } else {
                solArr = new Array(totalLen).fill(0);
            }
            // BUG FIX: Open-Meteo with timezone=auto returns hourly timestamps in unix
            // SECONDS aligned to LOCAL midnights — the unix seconds encode the actual
            // UTC instant for "06:00 Asia/Manila" (e.g. 22:00 UTC the previous day).
            // Computing (t % 86400) / 3600 produces the UTC hour (22 in that example),
            // NOT the local hour (06). Add utcOffsetSec before mod to recover local
            // hour-of-day. Without this fix the chart labels displayed UTC time while
            // the user's wall clock + status text rendered local time — producing the
            // "I am at 06:47 local but the chart says 23:00" confusion.
            const utcOffsetSec = (typeof state.utcOffsetSec === 'number') ? state.utcOffsetSec : 0;
            let uvMaxVal = -1, uvMaxIdx = -1;
            for (let i = 0, j = nowIndex; j < maxSlice; i++, j++) {
                const t = h.time[j]; // unix seconds (UTC instant)
                if (needsChartArg) {
                    timesUnix[i] = t;
                    times[i] = fmtHour(t, utcOffsetSec);
                    const so = solArr[j];
                    // Physical clamp: Open-Meteo occasionally emits a small negative
                    // shortwave_radiation (e.g. -1.5 at 01:00 between zero night cells).
                    // One such cell dragged y_solar min below zero and Chart.js drew a
                    // "-200" tick. Solar irradiance can never be negative, so floor at 0.
                    solarData[i] = (so === null || so === undefined) ? 0 : Math.max(0, so);
                }
                const uv = uvArr[j];
                uvData[i] = (uv === null || uv === undefined) ? 0 : Math.max(0, uv);
                if (uvData[i] > uvMaxVal) { uvMaxVal = uvData[i]; uvMaxIdx = i; }
            }
            // The UV metric's "@ HH:MM" label reads times[maxUvIdx] — when the chart
            // is skipped, format only that single cell instead of the full strip.
            if (!needsChartArg && uvMaxIdx >= 0) {
                times[uvMaxIdx] = fmtHour(h.time[nowIndex + uvMaxIdx], utcOffsetSec);
            }

            // Bulk wetness / band / wind over the full hour vector via single-pass loops.
            // Pre-filter: any model whose precip array came back all-zero (sentinel pattern
            // for "this model is out of region / faulted") is treated as a null contributor
            // so the renormalisation excludes it entirely. Without this, dead models
            // were counted as fully-healthy 0 mm votes, which would push the consensus
            // silently toward "STABLE" even when the actually-live models agreed on rain.
            await yieldToMain();
            if (state.telemetryCache && Number.isFinite(state.telemetryCache.lat)) WeatherEnsemble.setActiveWeights(state.telemetryCache.lat, state.telemetryCache.lon); // 1.17.12: same re-assert as above
            for (const _m of WeatherEnsemble.models) {
                const a = precipModels[_m];
                // OPT-1.4.1: isSentinelDead is the exact sentinelDead probe extracted
                // from checkHealth (sumAbs < 1e-9 && valid > 0) without building the
                // full health record — checkHealth was allocating a coveragePct
                // computation + object per dead-model check per render pass.
                if (a && WeatherEnsemble.isSentinelDead(a)) precipModels[_m] = null;
            }
            // Full-vector blended wetness band over the slice — consumed by
            // renderChart (which uses .map() over the full vector to build the
            // chart's wetness datasets) and by `incomingRain` lookahead (which
            // reads indices 1..3). Also `hourlyAgreementRef` is stored on the
            // chart instance so the tooltip callback at 4047 can index it by
            // arbitrary hour. Cannot be per-index when the chart renders — the
            // full chart spans the 24h slice and any cell may be looked up on
            // hover. FIX-1.4.1b (F1): when the chart is skipped (chartSig
            // unchanged), only cells 0..3 are consumed (currentAgreement +
            // incomingRain), so the per-index API replaces the bulk allocation.
            let hourlyAgreement, tempBand;
            if (needsChartArg) {
                const wetResult       = WeatherEnsemble.weightedWetnessAll(precipModels, nowIndex, maxSlice);
                hourlyAgreement       = wetResult.wet;
                // Full min/max confidence band — renderChart's tempMin/tempMax
                // datasets come from `tempBand.map(b => b ? b.min/max : null)`,
                // so the full slice vector is required.
                tempBand              = WeatherEnsemble.bandAll(tempModels, nowIndex, maxSlice);
            } else {
                const maxK = Math.min(4, totalLen - nowIndex);
                hourlyAgreement = new Float32Array(maxK);
                for (let k = 0; k < maxK; k++) {
                    const w = WeatherEnsemble.weightedWetnessAt(precipModels, nowIndex + k);
                    hourlyAgreement[k] = w.pct;
                }
                const b0 = WeatherEnsemble.bandAt(tempModels, nowIndex);
                tempBand = b0 ? [b0] : null;
            }

            // Clean (zero-fill nulls) each model's precip range for chart lines — done inline
            // so we avoid both the old `clean(arr).slice(...)` chain and a duplicate pass.
            // Float64Array: zero-GC fixed memory, tight numeric access, 8x faster in TurboFan.
            // FIX-1.4.1b (F1): chart-only — skipped entirely when the chart is not re-rendered.
            let rainData = null, rEU = null, rUS = null, rDE = null, rJP = null, rCA = null;
            if (needsChartArg) {
                const rEUNull = precipModels.ecmwf_ifs025, rUSNull = precipModels.gfs_seamless,
                      rDENull = precipModels.icon_seamless, rJPNull = precipModels.jma_seamless,
                      rCANull = precipModels.gem_seamless;
                rEU = new Float64Array(sliceLen); rUS = new Float64Array(sliceLen);
                rDE = new Float64Array(sliceLen); rJP = new Float64Array(sliceLen);
                rCA = new Float64Array(sliceLen);
                for (let i = 0, j = nowIndex; j < maxSlice; i++, j++) {
                    rEU[i] = !rEUNull ? 0 : (rEUNull[j] === null || rEUNull[j] === undefined ? 0 : rEUNull[j]);
                    rUS[i] = !rUSNull ? 0 : (rUSNull[j] === null || rUSNull[j] === undefined ? 0 : rUSNull[j]);
                    rDE[i] = !rDENull ? 0 : (rDENull[j] === null || rDENull[j] === undefined ? 0 : rDENull[j]);
                    rJP[i] = !rJPNull ? 0 : (rJPNull[j] === null || rJPNull[j] === undefined ? 0 : rJPNull[j]);
                    rCA[i] = !rCANull ? 0 : (rCANull[j] === null || rCANull[j] === undefined ? 0 : rCANull[j]);
                }
                rainData = { eu: rEU, us: rUS, de: rDE, jp: rJP, ca: rCA };
            }

            // PERF-9: only `windSpdAll[nowIndex]` / `windGustAll[nowIndex]` are
            // actually consumed (line ~4308 below, where wsNow/wgNow are built).
            // The previous code allocated two Array(totalLen) objects and ran
            // 2 x totalLen x 4 = ~384 array reads for two scalars — replaced
            // with the per-index API that returns the same scalar in 4 reads
            // and zero output allocations. The `modelsReporting` counter the
            // old code recomputed by re-scanning at lines 4304-4310 is already
            // returned by `weightedValueAt` on its `modelsReporting` field.
            // (Comment above said "reused by aeroHUD via state for sub-hour pick"
            // but `state.windEnsemble` only publishes the now-index scalars —
            // no consumer reads a full vector.)
            const wsNow = WeatherEnsemble.weightedValueAt(windSpdModels, nowIndex);
            const wgNow = WeatherEnsemble.weightedValueAt(windGustModels, nowIndex);
            // Wind direction at now — circular mean via the shared API (P5).
            // PERF-1.4.1 (P5): the inline circular-mean loop below was an exact
            // duplicate of the dead `weightedCircularMeanAt` API (zero callers,
            // same math, same null exclusion) — dead code drifting separately
            // from its twin. Single source of truth now: if the mean math ever
            // changes (e.g. axis wrap), only the API needs touching.
            const wdBlend = WeatherEnsemble.weightedCircularMeanAt(windDirModels, nowIndex);

            const windEnsemble = (wsNow.value !== null || wdBlend !== null || wgNow.value !== null)
                ? { speed: wsNow.value, dir: wdBlend, gust: wgNow.value, modelsReporting: wsNow.modelsReporting }
                : null;

            // WMO code majority vote at "now" — feeds code-agreement badge.
            const codeAgreement = WeatherEnsemble.weightedMajorityAt(codeModels, nowIndex);

            // FIX-1.4.1b (F3): hoisted blend-now — previously the offline branch
            // recomputed weightedValueAt(tempModels, nowIndex) (as tBlend) and
            // temperatureTrend's IIFE below recomputed it AGAIN (as blendNow).
            // Same inputs, same index — one call, three consumers.
            const blendNow = WeatherEnsemble.weightedValueAt(tempModels, nowIndex);

            if (isOffline || !curr) {
                const fBlend   = WeatherEnsemble.weightedValueAt(feelsModels, nowIndex);
                const hBlend   = WeatherEnsemble.weightedValueAt(humidModels, nowIndex);
                // FIX-1.4.1b (F3): codeBlend is byte-identical to codeAgreement
                // (same arrays, same index, same Map tally) — alias it instead of
                // re-running the vote.
                const codeBlend = codeAgreement;
                // In OFFLINE mode the ensembles' hourly cells are the only live hours
                // we have (no freshly-fetched current.weather_code). But when !curr
                // happens while *online* (rare, e.g. empty API response payload),
                // the original dCurr.current may still hold the observed weather_code /
                // is_day — prefer those over the ensemble vote because the status card
                // and Aero HUD both display the observed precipitation condition, not
                // the forecast-driven agreement vote.
                const origCurr = (dCurr && dCurr.current) ? dCurr.current : null;
                const codeObs = (origCurr && typeof origCurr.weather_code === 'number') ? origCurr.weather_code : null;
                const isDayObs = (origCurr && typeof origCurr.is_day === 'number') ? origCurr.is_day : null;
                curr = {
                    temperature_2m:     blendNow.value !== null ? blendNow.value : null,
                    apparent_temperature: fBlend.value !== null ? fBlend.value  : (blendNow.value !== null ? blendNow.value : null),
                    relative_humidity_2m: hBlend.value !== null ? hBlend.value  : null,
                    weather_code:        codeBlend.code !== null ? codeBlend.code : null,
                    wind_speed_10m:      wsNow.value !== null ? wsNow.value : null,
                    wind_direction_10m:  wdBlend !== null ? wdBlend : null,
                    is_day: isDayObs !== null ? isDayObs : (() => {
                        const tz = state.targetTimezone || 'UTC';
                        try {
                            const h = parseInt(new Date().toLocaleTimeString('en-US', { timeZone: tz, hour: '2-digit', hour12: false }), 10);
                            return (h > 6 && h < 18) ? 1 : 0;
                        } catch (_) { return 1; }
                    })()
                };
                // When we have a real observed weather_code from the last API fetch,
                // prefer it over the ensemble vote for the RAIN-NOW check + Aero HUD.
                // The ensemble codeBlend can disagree with what the raw observation
                // actually was (cold start, re-constructing from hourly forecast cells).
                if (codeObs !== null) {
                    curr.weather_code = codeObs;
                    curr._offlineWxFromObserved = true;
                }
            }

            // Coverage-% health per model — partial degradation now shows as yellow, not green.
            // N1: health is sampled across THREE variables (precip + temp + wind speed)
            // and takes the best effective coverage — previously a model with live
            // temp/wind but a gapped precip feed was painted red as "offline" even
            // though the node was reporting. N3: measured over a +-3h window around
            // "now", so the badge answers "is this node alive now".
            const nodeHealth = WeatherEnsemble.models.map(m => {
                let best = WeatherEnsemble.checkHealth(precipModels[m], nowIndex);
                const alt = [tempModels[m], windSpdModels[m]];
                for (let k = 0; k < alt.length; k++) {
                    const h = WeatherEnsemble.checkHealth(alt[k], nowIndex);
                    const hEff = h.sentinelDead ? 0 : h.coveragePct;
                    const bEff = best.sentinelDead ? 0 : best.coveragePct;
                    if (hEff > bEff) best = h;
                }
                return best;
            });

            // Low-confidence flag — set when the active precip weight falls below the
            // global ACK baseline (ECMWF + GFS both unavailable/down). The UI follows
            // up by annotating the model-spread badge "±X° MODEL SPREAD (REGIONAL ONLY)".
            // Without this, a regional-only ensemble (ICON+JMA at full weight) reported
            // the same confidence as a full ensemble, which was misleading on long-haul
            // routes outside ICON's and JMA's skill areas.
            let precipActiveWeight = 0;
            for (let i = 0; i < WeatherEnsemble._MI.length; i++) {
                const { m, w } = WeatherEnsemble._MI[i];
                const arr = precipModels[m];
                if (!arr || arr[nowIndex] === null || arr[nowIndex] === undefined) continue;
                precipActiveWeight += w;
            }
            const lowConfidence = precipActiveWeight < WeatherEnsemble._GLOBAL_ACK;

            // Native Open-Meteo precipitation_probability (per-model, e.g. 0-100). Added with single-request
            // consolidation: `hourly=...,precipitation_probability`. When &models= is present the field is
            // per-model suffixed (precipitation_probability_ecmwf_ifs025), else unsuffixed. Weighted average
            // via same ensemble weights (with null-skipping) gives the native ensemble probability for diagnostics;
            // it is NOT the same as our weighted wetness pct (which is derived from precip mm via _precipContribution
            // ramp), but the two should correlate — exposed for future UI cross-check and Brier-style verification.
            let nativePrecipProb = null;
            try {
                if (precipProbModels) {
                    const ppAt = WeatherEnsemble.weightedValueAt(precipProbModels, nowIndex);
                    if (ppAt && ppAt.value !== null && ppAt.value !== undefined) nativePrecipProb = Math.round(ppAt.value);
                }
            } catch(_) { nativePrecipProb = null; }

            // U2-FOCUS: precompute the fullscreen diagnostic payload. Pure reads
            // of arrays already extracted above — no new fetches, no math changes.
            const focusPerModel = WeatherEnsemble.models.map((m, idx) => {
                // 1.16.6 (B5): the matrix Cov column gains the badge strip's
                // tone tiers (it previously merged a <20% FAULTED node into the
                // same amber as an 79% degraded one, and showed no-coverage as
                // degraded). Gray sentinel / red faulted / amber degraded / gray ok.
                const _cov = nodeHealth[idx] ? Math.round(nodeHealth[idx].coveragePct) : null;
                const _nocov = nodeHealth[idx] ? (nodeHealth[idx].sentinelDead || _cov === 0) : false;
                return {
                    label: WeatherEnsemble.labels[m],
                    temp:    tempModels[m]     ? tempModels[m][nowIndex]     : null,
                    wind:    windSpdModels[m]  ? windSpdModels[m][nowIndex]  : null,
                    gust:    windGustModels[m] ? windGustModels[m][nowIndex] : null,
                    precip:  precipModels[m]   ? precipModels[m][nowIndex]   : null,
                    prob:    precipProbModels && precipProbModels[m] ? precipProbModels[m][nowIndex] : null,
                    coverage: _cov,
                    covTone: _nocov ? 'none'
                           : (_cov !== null && _cov < WeatherEnsemble.HEALTH_DOWN_PCT) ? 'down'
                           : (_cov !== null && _cov < WeatherEnsemble.HEALTH_DEGRADED_PCT) ? 'low' : 'ok'
                };
            });
            // U2-FOCUS FIX (found at the 1.6.1 release gate): rainData is an
            // OBJECT ({eu,us,de,jp} Float64Arrays), not a flat array — the first
            // draft indexed it numerically (rainData[i] → undefined → mm never
            // rendered) and read .length off it (undefined → accLen=NaN →
            // accum24 frozen at 0). Build the consensus mm vector straight from
            // precipModels instead: slice-aligned with hourlyAgreement (index 0
            // = now), covers every _MI node incl. GEM, excludes sentinel-dead
            // models via the pre-filter above, and does not depend on the
            // needsChartArg gate (rainData itself is chart-only).
            const mmAll = WeatherEnsemble.weightedValueAll(precipModels, nowIndex, maxSlice);
            const outlookHours = [];
            const outlookLen = Math.min(6, mmAll.length);
            // 1.16.6 (B8): the label language was per-chip — times[] is only fully
            // populated on chart renders, so on chart-skip fetches a single
            // UV-formatted cell could render "14:00" next to "+3h" neighbors, and
            // consecutive renders oscillated between the two grammars. All-or-
            // nothing: absolute times only when the whole strip can carry them.
            const outlookAbs = needsChartArg && Array.isArray(times) && times.length >= outlookLen;
            for (let i = 0; i < outlookLen; i++) {
                const pct = (i < hourlyAgreement.length) ? hourlyAgreement[i]
                          : WeatherEnsemble.weightedWetnessAt(precipModels, nowIndex + i).pct;
                outlookHours.push({
                    label: outlookAbs ? String(times[i]).slice(-5) : `+${i}h`,
                    pct,
                    mm: mmAll[i]
                });
            }
            let accum24 = 0, tMin = null, tMax = null, gustPeak = null;
            const accLen = Math.min(24, mmAll.length);
            for (let i = 0; i < accLen; i++) { if (mmAll[i]) accum24 += mmAll[i]; }
            const tempBlend = WeatherEnsemble.weightedValueAll(tempModels, 0, Math.min(24, totalLen));
            for (const v of tempBlend) { if (v !== null && v !== undefined) { if (tMin === null || v < tMin) tMin = v; if (tMax === null || v > tMax) tMax = v; } }
            const gustBlend = WeatherEnsemble.weightedValueAll(windGustModels, 0, Math.min(24, totalLen));
            for (const v of gustBlend) { if (v !== null && v !== undefined) { if (gustPeak === null || v > gustPeak) gustPeak = v; } }
            const focus = { perModel: focusPerModel, outlook: outlookHours, accum24, tMin, tMax, gustPeak };

            const currentAgreement = hourlyAgreement[0] || 0;
            const currentStatus    = WeatherEnsemble.classifyWetness(currentAgreement);
            // Granular observed status: every WMO code maps to a distinct label (LIGHT
            // DRIZZLE vs HEAVY RAIN vs THUNDERSTORM vs CLEAR vs FOG) instead of the
            // old binary "RAIN NOW" that collapsed 16 precip codes. Precip WMO codes
            // are gated on measurable precip (>=0.1 mm trace) so a false-positive 51
            // at 0.0 mm with 32% ensemble agreement no longer paints the card red — it
            // falls back to ensemble / cloud status. Non-precip codes (clear/cloud/fog)
            // are always valid and surface as at-a-glance detail when ensemble is STABLE.
            const wmoDetail = (curr && typeof curr.weather_code === 'number')
                ? getWmoStatus(curr.weather_code, curr) : null;
            // HEADLINE OVERHAUL (1.10.3): the observed-code gate alone let a ~25 km
            // ECMWF cell-average veto every richer source during a live convective
            // storm (proven at the user's pin 2026-09-24: current block said
            // "Overcast, 0.0 mm" while GFS reported 1.8 mm @97% prob, JMA 0.3 mm,
            // and the minutely_15 now-slot 0.20 mm — the card stayed green
            // OVERCAST). Active rain is now a four-way OR:
            //   (a) observed precip code + measurable value [legacy, incl. TRACE nuance]
            //   (b) the current block's own VALUE >=0.1 mm even when its code stays
            //       non-precip (code 3 + 2.0 mm must never read OVERCAST)
            //   (c) the minutely_15 ensemble's CURRENT 15-min slot >=0.1 mm — the
            //       closest-to-now data we fetch, previously ignored by the headline
            //   (d) >=2 models reporting >=0.3 mm at nowIndex (value consensus; a
            //       single noisy model cannot fire this alone)
            // The observed-code verdict keeps label precedence; triggers (b)-(d)
            // synthesize a source-honest "RAIN NOW" detail so the card can no longer
            // contradict every model it fetches.
            const rainByCurrentCode = !!(wmoDetail && wmoDetail.isPrecip);
            const rainByCurrentValue = !rainByCurrentCode && !!(curr && hasMeasurablePrecip(curr));
            let maxObsPrec = 0;
            if (curr) {
                maxObsPrec = Math.max(
                    (typeof curr.precipitation === 'number') ? curr.precipitation : 0,
                    (typeof curr.rain === 'number') ? curr.rain : 0,
                    (typeof curr.showers === 'number') ? curr.showers : 0,
                    (typeof curr.snowfall === 'number') ? curr.snowfall : 0
                );
            }
            let rainByMinutely = false, minutelyNowMm = null;
            const _m15 = window.__METEO_CORE_STATE.minutely;
            if (_m15 && Array.isArray(_m15.time) && Array.isArray(_m15.precipitation) && _m15.time.length) {
                // Live path: CORE_STATE.minutely is the fresh window (published in
                // fetchData before processTelemetryPayload runs). Offline path:
                // currentUnixMs is the cached timestamp, so a stale-era window that
                // no longer covers it finds no slot — honesty over a false fire.
                const nowS = Math.floor(currentUnixMs / 1000);
                for (let i = 0; i < _m15.time.length; i++) {
                    const t = _m15.time[i];
                    if (typeof t === 'number' && t <= nowS && nowS < t + 900) {
                        const v = _m15.precipitation[i];
                        if (typeof v === 'number' && v >= 0.1) { rainByMinutely = true; minutelyNowMm = v; }
                        break;
                    }
                }
            }
            let consensusCount = 0, reportingCount = 0; const consensusParts = [];
            for (const m of WeatherEnsemble.models) {
                const arr = precipModels[m];
                const v = arr ? arr[nowIndex] : null;
                if (typeof v === 'number') {
                    reportingCount++;
                    if (v >= 0.3) {
                        consensusCount++;
                        consensusParts.push((ENSEMBLE_LABELS[m] || m) + ' ' + v.toFixed(1) + 'mm');
                    }
                }
            }
            const rainByConsensus = consensusCount >= 2;
            // LAYER 2 (1.11.0): radar ground truth — a measurement outranks every
            // model in the chain. Freshness bound: frames are 10-min; older than
            // 15 min → the radar neither triggers nor refutes (stale honesty).
            // covered=false (coverage mask says no radar data here) → the radar
            // abstains entirely. radarClear is the measurement that settles
            // "sunny drizzle" disputes: covered + no echo over the pin.
            const _rd = window.__METEO_CORE_STATE.radarNow;
            const radarNowMs = Date.now();
            const radarFrameAge = _rd && Number.isFinite(_rd.frameTime) ? radarNowMs - (_rd.frameTime * 1000) : NaN;
            const radarSampleAge = _rd && Number.isFinite(_rd.ts) ? radarNowMs - _rd.ts : 0;
            const radarFresh = !!(_rd && Number.isFinite(_rd.frameTime) &&
                radarFrameAge >= 0 && radarFrameAge < 15 * 60 * 1000 &&
                (typeof _rd.ts !== 'number' || (radarSampleAge >= 0 && radarSampleAge < 30 * 60 * 1000)));
            // 1.14.1: DISPLACEMENT gate. Radar is pin-local truth — the fetch
            // side already moves on > 5 km — but backfills/restores re-entered
            // a sample taken up to ~25 km behind the driver (15-min frame age
            // at highway speed) with only the AGE bound checked. A clear sky
            // measured 20 km back must not fire the measuredClear tie-break
            // on THIS pin ("a measurement beats a vote" is only valid when
            // the measurement is of this place). Legacy rows without coords
            // abstain until the next successful sample re-stamps them.
            const radarNear = !!(_rd && typeof _rd.lat === 'number' && typeof _rd.lon === 'number' &&
                typeof state._verdictLat === 'number' && typeof state._verdictLon === 'number' &&
                fastDistance(state._verdictLat, state._verdictLon, _rd.lat, _rd.lon) <= 5000);
            const rainByRadar = radarFresh && radarNear && _rd.covered === true && typeof _rd.cls === 'string';
            const radarClear = radarFresh && radarNear && _rd.covered === true && _rd.cls === null;
            // 1.17.15: a CLEAR reading only carries weight where this radar has
            // demonstrated it can see echoes (capability memory). Measured over
            // the Philippines: mask "covered", zero echoes in every frame, while
            // other tropical regions lit up - treating that as clear let a
            // dataless radar suppress correct model rain claims. Legacy samples
            // without the field keep the old behavior (`!== false`).
            const radarCapable = !!(radarClear && _rd.capable !== false);
            const radarNote = rainByRadar
                ? 'radar ' + _rd.cls + ' ~' + fmtRadarMmh(_rd.mmh) + 'mm/h'
                : (radarClear ? (_rd.capable === false ? 'radar: no source data here' : 'radar: clear') : null);
            // METAR (1.13.0): the regional station observation. WET side only —
            // a station reporting precip independently corroborates a rain claim
            // (a second human/instrument source); a CLEAR station never refutes
            // (displacement honesty: the station can be 40 km from the pin).
            const _mt = window.__METEO_CORE_STATE.metarObs;
            // 1.13.2 audit fix: METAR freshness RECOMPUTED from the persisted
            // obsTime at verdict time — the row's `fresh` flag is a fetch-time
            // snapshot; a cached/backfilled/offline-restored row could carry
            // fresh:true for hours while the proxy was down, letting a stale
            // wet METAR corroborate rain (and a stale clear one block the
            // tie-break). Radar already recomputed this way; now METAR does too.
            const metarFresh = !!(_mt && typeof _mt.obsTime === 'number' &&
                (Date.now() - _mt.obsTime) <= 100 * 60 * 1000);
            const rainByMetar = metarFresh && _mt.wet === true;
            // 1.14.1: recompute the displayed station distance at verdict time
            // — the stored distKm was measured at fetch; after driving 100 km
            // the note still said "RPLL 36km". Falls back to the stored value
            // when the station table or verdict coords are unavailable.
            let _mtDistKm = _mt ? _mt.distKm : null;
            if (metarFresh && typeof state._verdictLat === 'number' && typeof state._verdictLon === 'number') {
                const _st = METAR_STATIONS.find(s => s.id === _mt.station);
                if (_st) _mtDistKm = Math.round(fastDistance(state._verdictLat, state._verdictLon, _st.lat, _st.lon) / 1000);
            }
            const metarNote = metarFresh
                ? (_mt.station + ' ' + _mtDistKm + 'km: ' + (_mt.wet ? 'precip (' + _mt.wx + ')' : 'no precip') + (_mt.cb ? ' · CB reported' : ''))
                : null;
            // TIE-BREAK (1.13.0, user-directed after the live "sunny RAIN NOW ·
            // MODELS" report): when BOTH fresh measurements read CLEAR — radar
            // covered with no echo over the pin AND the nearest station
            // observing no precip — MODEL-side rain triggers (minutely nowcast,
            // 2-model consensus, >=30% vote) no longer fire RAIN NOW. The
            // measurements settle the dispute they were built for; the model
            // claims ride the desc line instead. NEVER suppressed: a measured
            // wet (radar echo / METAR precip) and substantial (>=0.5 mm)
            // observed claims (err-loud stays for real-strength claims).
            const measuredClear = radarCapable && metarFresh && !rainByMetar;
            const rainByMinutelyEff = rainByMinutely && !measuredClear;
            const rainByConsensusEff = rainByConsensus && !measuredClear;
            const suppressedModelClaim = measuredClear && (rainByMinutely || rainByConsensus || rainByCurrentValue);
            const corroborated = rainByMinutelyEff || rainByConsensusEff || (currentAgreement >= 30 && !measuredClear) || rainByRadar || rainByMetar;
            // CORROBORATION GATE (2026-09-25 mirror incident: "very sunny" on the
            // ground, card amber "LIGHT DRIZZLE" — the ECMWF current block carried
            // 0.1 mm post-storm residual drizzle against 3/5 models dry, a 0.04 mm
            // minutely now-slot and its own 38% cloud cover). A MARGINAL (<0.5 mm)
            // precip claim from the current block alone no longer fires the full
            // rain state: it must be corroborated by a second independent signal —
            // the minutely now-slot, the >=2-model value consensus, a >=30%
            // ensemble wetness vote, or the radar measurement. Substantial claims
            // (>=0.5 mm) and TRACE (already muted) stand alone. Symmetric lesson to
            // the four-way OR: yesterday the block's dry veto hid real rain; today
            // its lone wet cell invented rain. Neither direction may act
            // uncorroborated at the margin.
            const obsStrong = maxObsPrec >= 0.5;
            // 1.13.2 audit fix: TRACE no longer stands against BOTH clear
            // measurements — a trace (0.01-0.09mm) code claim with radar clear
            // over the pin AND the station clear must not set isRainingNow
            // (the glance strip / Aero chip claimed RAIN for a 0.05mm trace —
            // the exact class 1.10.4 documented as fixed). Sonar/haptic were
            // already muted for trace; the flag now follows.
            const codeClaimStands = rainByCurrentCode && (obsStrong || (wmoDetail.isTrace === true && !measuredClear) || corroborated);
            const valueClaimStands = rainByCurrentValue && (obsStrong || corroborated) && !measuredClear;
            const isRainingNow = codeClaimStands || valueClaimStands || rainByMinutelyEff || rainByConsensusEff || rainByRadar;
            let headlineDetail = wmoDetail;
            let rainSourcesNote = null;
            let unconfirmedClaim = null;
            let unconfirmedNote = null;
            if (rainByCurrentCode && !codeClaimStands) {
                // QUORUM RULE (user-directed, 1.10.6): silence is not a
                // vote. Null cells never vote wet — but they must not EMPOWER a
                // thin dry majority either: "2 models dry, 3 silent" is not
                // "3/5 dry". The dry consensus may demote the observed claim only
                // when the reporting quorum is authoritative — precipActiveWeight
                // >= the global ACK baseline (ECMWF+GFS), the same signal that
                // flags the LOW CONF dot. With a thin quorum the claim keeps the
                // hedged amber (UNCONFIRMED) headline and the desc states how
                // many models were actually heard.
                // LAYER 2: a CLEAR RADAR measurement IS the authoritative quorum —
                // it refutes the marginal model claim regardless of how many models
                // were heard (a measurement beats a vote).
                const quorumMet = !lowConfidence || radarCapable;
                if (quorumMet) {
                    // 1.10.5 display semantics (user-directed): the consensus verdict
                    // OWNS the headline — with 3/5 models dry and the nowcast dry, the
                    // card must not lead with the one dissenting source's claim. The
                    // marginal uncorroborated code claim is demoted to a (POSSIBLE …)
                    // parenthetical on the STABLE label plus a desc note; no rain
                    // branch, no sonar/haptic, isRainingNow stays false.
                    headlineDetail = null;
                    unconfirmedClaim = wmoDetail.label;
                    unconfirmedNote = radarCapable
                        ? 'single-source claim, refuted by clear radar'
                        : 'single-source claim, unconfirmed by ensemble';
                } else {
                    headlineDetail = {
                        label: wmoDetail.label + ' (UNCONFIRMED)',
                        tone: 'warning',
                        isPrecip: true,
                        isTrace: true,
                        unconfirmed: true
                    };
                    unconfirmedNote = 'unconfirmed — only ' + reportingCount + '/' + WeatherEnsemble.models.length + ' models reporting';
                }
            } else if (!rainByCurrentCode && (rainByRadar || valueClaimStands || rainByMinutelyEff || rainByConsensusEff)) {
                const src = [];
                if (valueClaimStands && curr) {
                    src.push('obs ' + Math.max(
                        (typeof curr.precipitation === 'number') ? curr.precipitation : 0,
                        (typeof curr.rain === 'number') ? curr.rain : 0,
                        (typeof curr.showers === 'number') ? curr.showers : 0,
                        (typeof curr.snowfall === 'number') ? curr.snowfall : 0
                    ).toFixed(1) + 'mm');
                }
                if (rainByRadar) src.push(radarNote);
                if (rainByMinutelyEff) src.push('15-min ' + minutelyNowMm.toFixed(2) + 'mm');
                if (rainByConsensusEff) src.push('models ' + consensusParts.join(' '));
                // Radar outranks the ensemble in the label: it measured the pin's
                // air; models only predicted it. Radar + no observed claim →
                // "RAIN NOW · RADAR" (the tier-0 verdict).
                headlineDetail = {
                    label: rainByRadar ? 'RAIN NOW · RADAR' : (rainByCurrentValue ? 'RAIN NOW' : 'RAIN NOW · MODELS'),
                    tone: 'danger',
                    isPrecip: true,
                    byRadar: rainByRadar === true,
                    byEnsemble: rainByRadar !== true,
                    sources: src.join(' · ')
                };
                rainSourcesNote = src.join(' · ');
            }
            let incomingRain = false;
            for (let i = 1; i <= 3 && i < hourlyAgreement.length; i++) {
                if (WeatherEnsemble.classifyWetness(hourlyAgreement[i]) === 'RAIN_LIKELY') { incomingRain = true; break; }
            }

            return { curr, rEU, rUS, rDE, rJP, rainData, uvData, solarData, times, timesUnix, hourlyAgreement,
                     tempBand, currentAgreement, currentStatus, isRainingNow, wmoDetail: headlineDetail, rainSourcesNote, unconfirmedClaim, unconfirmedNote, metarNote, suppressedModelClaim, incomingRain, lowConfidence,
                     nodeHealth, codeAgreement, windEnsemble, nativePrecipProb,
                     // U2-FOCUS: fullscreen diagnostic payload (display layer only
                     // — the ensemble math above is untouched).
                     precipModels, precipProbModels, nowIdx: nowIndex, focus,
                     // Extra atmospheric fields from the API current block that the
                     // offline-reconstructed `curr` object doesn't carry. These are
                     // only useful when displaying live observed data (precip breakdown,
                     // cloud cover) — if null, the display surfaces degrade gracefully.
                     precipBreakdown: {
                         rain:    (dCurr && dCurr.current && typeof dCurr.current.rain    === 'number') ? dCurr.current.rain    : null,
                         showers: (dCurr && dCurr.current && typeof dCurr.current.showers  === 'number') ? dCurr.current.showers  : null,
                         snowfall:(dCurr && dCurr.current && typeof dCurr.current.snowfall === 'number') ? dCurr.current.snowfall : null,
                     },
                     cloudCover: (dCurr && dCurr.current && typeof dCurr.current.cloud_cover === 'number') ? dCurr.current.cloud_cover : null,
                     pressure:   (dCurr && dCurr.current && typeof dCurr.current.pressure_msl=== 'number') ? dCurr.current.pressure_msl : null,
                     visibility: (dCurr && dCurr.current && typeof dCurr.current.visibility === 'number') ? dCurr.current.visibility : null,

                     // Temperature horizon trend: ensemble-blend temp at nowIndex+1
                     // (1 hour ahead) minus blend at nowIndex. Null when no models
                     // contribute (all null/down). Used by the HUD glance strip as a
                     // compact trend badge (+3° in 1h / --°).
                      temperatureTrend: (() => {
                          // FIX: with &models= present, hourly carries only SUFFIXED
                          // temp arrays — h.temperature_2m never exists, so the old
                          // guard returned null on every fetch (dead trend badge).
                          // Size the window off totalLen (authoritative h.time.length).
                          if (!h || !h.time || nowIndex + 1 >= Math.min(maxSlice, totalLen)) return null;
                         // FIX-1.4.1b (F3): blendNow is the hoisted call above — the
                         // IIFE previously re-ran weightedValueAt(tempModels, nowIndex).
                         const blendNext = WeatherEnsemble.weightedValueAt(tempModels, nowIndex + 1);
                         // FIX-1.4.1: weightedValueAt returns {value, modelsReporting, lowConfidence},
                         // not a bare number — subtracting the objects yielded NaN and the glance
                         // strip always rendered the grey "0°" fallback.
                         if (blendNow.value == null || blendNext.value == null) return null;
                         return Math.round(blendNext.value - blendNow.value);
                     })()
                    };
        }

