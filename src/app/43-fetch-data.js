        // --- FETCH DATA ---
        // CHANGED: rFore adds wind_gusts_10m, uses WeatherEnsemble.models.join(',') so
        // the model list is defined in exactly one place.
        let _lastGeoLat = 0, _lastGeoLon = 0, _lastGeoName = '';
        async function fetchData(lat, lon, skipReverseGeo = false) {
            // 1.16.4: purge fence — no new telemetry chain may start inside the
            // purge window (its persists would re-land after the wipe).
            if (state._purging) return Promise.resolve();
            // PERF-3: single-flight memoization. On cold boot both the
            // `state.autoCoords`-populated path and the first geolocation fix
            // could race into simultaneous `fetchData` calls — previously 6 HTTP
            // requests instead of 3, double ensemble recompute, double Chart.update(),
            // second call stomping first's __METEO_CORE_STATE writes. After single-
            // request consolidation (3→1) the race would be 2×1 instead of 2×3, but
            // still doubles work — coalescing all concurrent callers onto the same
            // in-flight promise preserves the observable outcome (one
            // processTelemetryPayload run) while letting each caller await the same result.
            const fetchKey = `${Number(lat).toFixed(5)}|${Number(lon).toFixed(5)}|${skipReverseGeo ? 1 : 0}`;
            if (_fetchInFlight && _fetchInFlight.key === fetchKey) return _fetchInFlight.promise;
            const mySeq = ++_fetchSeq;
            const fetchRun = (async () => {
                try {
                    // 1.17.12: lastHudLat/lastHudLon are NOT stamped here anymore
                    // (audit finding, verified). They are the GPS watch's
                    // teleport-gate baseline and the derived-motion previous
                    // fix; stamping them with a coarse boot fetch position made
                    // the watch reject the first real GNSS fix as a "teleport"
                    // (300 m / forced 1 s = 1080 km/h). The fetch position lives
                    // in telemetryCache below (payloadSig consumes that).
                    // FIX-1.4.1: lat/lon stamp at fetch start (payloadSig consumes them),
                    // but the timestamp must stamp ONLY on success — a failed fetch
                    // previously left a fresh timestamp and the GPS freshness gate
                    // (fetchData entry check) suppressed the next fetch for the whole
                    // cacheTTL even though the user never got fresh data.
                    state.telemetryCache.lat = lat; state.telemetryCache.lon = lon;

                    // Reverse-geocode only when the user has moved >1km² from the last
                    // successful lookup. Eliminates ~80% of redundant BigDataCloud calls.
                    if (!skipReverseGeo && navigator.onLine) {
                        const dLat = lat - _lastGeoLat, dLon = lon - _lastGeoLon;
                        // FIX-1.4.1: 1e-7 was ~35 m (sqrt ≈ 3.16e-4 deg), not "~1 km²" —
                        // the gate fired on every small GPS jitter, defeating the
                        // 80%-reduction intent. 1e-4 ≈ 0.01 deg per axis ≈ 1.1 km.
                        if ((dLat * dLat + dLon * dLon) > 1e-4 || !_lastGeoName) { // ~1 km²
                            // FIX: out-of-order race — fire-and-forget lookup with
                            // no sequence guard, so fetch N's slow geo could
                            // resolve after fetch N+1's and repaint the badge
                            // with the older city (regressing _lastGeoLat/Lon
                            // and causing a redundant refetch). Stale loses.
                            const myGeoSeq = (state._revGeoSeq = (state._revGeoSeq || 0) + 1);
                            fetchWithRetry(`${CONFIG.reverseGeoApi}?latitude=${lat}&longitude=${lon}&localityLanguage=en`, { priority: 'high', timeout: 10000 }, 2, 500)
                                // 1.16.10 (rev3e hunt round): the last unbudgeted
                                // body read — a headers-then-stall kept this
                                // promise (and the socket) alive indefinitely.
                                .then(r => readBodyOrNull(r, 12000, x => x.json()))
                                .then(d => {
                                    if (!d) return;
                                    if (myGeoSeq !== state._revGeoSeq) return;
                                    const city = d.city || d.locality || d.principalSubdivision || 'Unknown';
                                    _lastGeoLat = lat; _lastGeoLon = lon; _lastGeoName = city;
                                    updateHTML(DOM.locationBadge, `<i class="fa-solid fa-location-dot"></i> ${sanitizeHTML(city)}`);
                                })
.catch(e => {
                                     if (myGeoSeq !== state._revGeoSeq) return;
                                     if (e && e.name === 'AbortError') return;
                                     updateHTML(DOM.locationBadge, `<i class="fa-solid fa-location-dot"></i> ${lat.toFixed(2)},${lon.toFixed(2)}`);
                                 });
                        }
                    }
                    // FIX-1.4.1: hoist the AbortController out of the try block —
                    // the catch below must be able to abort the in-flight fetch that
                    // may still be mid-retry (fetchWithRetry backoff runs ~7s after
                    // the first failure), otherwise orphaned retries keep hammering
                    // the API for the whole backoff window with no reader. Previously
                    // 2 siblings; after 3→1 consolidation it is a single fetch.
                    let weatherAbort = null;
                    try {
                        if (!navigator.onLine) throw new Error("Browser is offline.");

                        const modelList = WeatherEnsemble.models.join(',');

                        // --- Consolidated single-request fetch (Low-risk win 1: 3→1) ---
                        // Previously 3 parallel fetches (current + ensemble hourly + solar hourly)
                        // = 3 RTT + shared budget race (~22s worst-case per endpoint via Promise.all).
                        // Open-Meteo allows &current=...&hourly=...&models=... in ONE URL (open-meteo.com/en/docs).
                        // Consolidation:
                        //   • 1 RTT instead of 3 (latency win, mobile especially)
                        //   • 1 budget timer vs shared bundle race (simpler abort semantics)
                        //   • Cache still stores {dCurr,dFore,dSolar} split for backward compat with existing
                        //     IndexedDB payloads and the offline fallback path (cached.timestamp).
                        // Solar variables (shortwave_radiation, uv_index) become per-model suffixed when &models=
                        // is present (verified live: shortwave_radiation_ecmwf_ifs025, uv_index_gfs_seamless;
                        // ecmwf uv_index often null). dSolar is synthesized as weighted ensemble average via
                        // WeatherEnsemble.weightedValueAll so downstream normalizeTelemetryData keeps its
                        // unsuffixed hSol.shortwave_radiation / hSol.uv_index contract unchanged.
                        const WEATHER_FETCH_BUDGET_MS = 8000;
                        weatherAbort = new AbortController();
                        // Elevation param omitted → default 90m DEM downscaling (open-meteo.com/docs: “land” cell selection with elevation correction).
                        // Previously elevation=nan disabled downscaling (average grid-cell height) — worse on mountain peaks.
                        const singleUrl = `${CONFIG.weatherApi}?latitude=${lat}&longitude=${lon}&current=temperature_2m,relative_humidity_2m,apparent_temperature,weather_code,precipitation,rain,showers,snowfall,cloud_cover,pressure_msl,visibility,wind_speed_10m,wind_direction_10m,wind_gusts_10m,is_day&hourly=precipitation,temperature_2m,relative_humidity_2m,apparent_temperature,weather_code,wind_speed_10m,wind_direction_10m,wind_gusts_10m,shortwave_radiation,uv_index,precipitation_probability&minutely_15=precipitation,temperature_2m,wind_speed_10m,wind_gusts_10m,weather_code&models=${modelList}&forecast_days=2&forecast_minutely_15=12&daily=sunrise,sunset&timezone=auto&timeformat=unixtime`;
                        let budgetTimerId;
                        const budgetTimeout = new Promise((_, reject) => {
                            budgetTimerId = setTimeout(() => {
                                weatherAbort.abort();
                                reject(new Error('weather fetch exceeded 8s budget'));
                            }, WEATHER_FETCH_BUDGET_MS);
                        });
                        try {
                            const rAll = await Promise.race([
                                fetchWithRetry(singleUrl, { priority: 'high', timeout: 15000, signal: weatherAbort.signal }, 3, 1000),
                                budgetTimeout
                            ]);
                            // 1.14.1: clear the budget timer only AFTER the body
                            // read. fetch() resolves at headers; a
                            // headers-then-stall response left rAll.json()
                            // unprotected by BOTH timeout layers — and this
                            // await sits inside the single-flight latch, so a
                            // stalled body froze all telemetry (no retry ever
                            // fired; the browser killed the socket minutes
                            // later). With the timer armed, a stall fires
                            // weatherAbort.abort() → the body read rejects →
                            // the catch runs the offline failover.
                            const dAll = await rAll.json();
                            clearTimeout(budgetTimerId);
                            if (mySeq !== _fetchSeq) return; // 1.17.16: superseded by a newer-coordinate fetch — drop stale payload
                            // 1.16.4: the bundle + body read landed — network is alive;
                            // reset the offline backoff streak (see the GPS-tick
                            // trigger's _retryFloorMs).
                            state._fetchFailStreak = 0;
                            // Split single payload into legacy 3-part shape for processTelemetryPayload + cache compat.
                            const dCurr = { current: dAll.current, elevation: dAll.elevation, utc_offset_seconds: dAll.utc_offset_seconds, timezone: dAll.timezone, timezone_abbreviation: dAll.timezone_abbreviation };
                            const dFore = { hourly: dAll.hourly };
                            let dSolar;
                            if (dAll.hourly && Array.isArray(dAll.hourly.time)) {
                                const hasUnsuffixedSolar = dAll.hourly.shortwave_radiation !== undefined && dAll.hourly.uv_index !== undefined;
                                if (hasUnsuffixedSolar) {
                                    dSolar = { hourly: { time: dAll.hourly.time, shortwave_radiation: dAll.hourly.shortwave_radiation, uv_index: dAll.hourly.uv_index } };
                                } else {
                                    try {
                                        const solarModels = WeatherEnsemble.extractAllModelArrays(dAll.hourly, ['shortwave_radiation', 'uv_index']);
                                        const totalLen = dAll.hourly.time.length;
                                        const solArr = WeatherEnsemble.weightedValueAll(solarModels.shortwave_radiation, 0, totalLen);
                                        const uvArr = WeatherEnsemble.weightedValueAll(solarModels.uv_index, 0, totalLen);
                                        const solFixed = solArr.map(v => (v === null || v === undefined) ? 0 : Math.max(0, v));
                                        const uvFixed = uvArr.map(v => (v === null || v === undefined) ? 0 : Math.max(0, v));
                                        dSolar = { hourly: { time: dAll.hourly.time, shortwave_radiation: solFixed, uv_index: uvFixed } };
                                    } catch (synthErr) {
                                        console.warn('Solar synthesis via weightedValueAll failed, falling back to first-model pick:', synthErr);
                                        const totalLen = dAll.hourly.time.length;
                                        const solFixed = new Array(totalLen);
                                        const uvFixed = new Array(totalLen);
                                        for (let i = 0; i < totalLen; i++) {
                                            let sVal = null, uVal = null;
                                            for (const { m } of WeatherEnsemble._MI) {
                                                const sArr = dAll.hourly[`shortwave_radiation_${m}`];
                                                const uArr = dAll.hourly[`uv_index_${m}`];
                                                if (sVal === null && sArr && sArr[i] !== null && sArr[i] !== undefined) sVal = sArr[i];
                                                if (uVal === null && uArr && uArr[i] !== null && uArr[i] !== undefined) uVal = uArr[i];
                                                if (sVal !== null && uVal !== null) break;
                                            }
                                            solFixed[i] = sVal !== null ? Math.max(0, sVal) : 0;
                                            uvFixed[i] = uVal !== null ? Math.max(0, uVal) : 0;
                                        }
                                        dSolar = { hourly: { time: dAll.hourly.time, shortwave_radiation: solFixed, uv_index: uvFixed } };
                                    }
                                }
                            } else {
                                dSolar = { hourly: dAll.hourly };
                            }
                            // Sun chip (8th corner chip): daily rise/set, sliced to 2
                            // days to keep the IndexedDB row small. SHAPE TRAP
                            // (proven live): with &models= present, daily sun
                            // times come back PER-MODEL suffixed
                            // (sunrise_ecmwf_ifs025, ...) as unixtime NUMBERS —
                            // not unsuffixed ISO strings. Synthesize unsuffixed
                            // first-model picks (models agree to the minute);
                            // unsuffixed arrays are honoured when present.
                            // Old caches lack dDaily and degrade to '--' via
                            // the dDaily=null default.
                            let dDaily = null;
                            if (dAll.daily && Array.isArray(dAll.daily.time)) {
                                const nDays = Math.min(2, dAll.daily.time.length);
                                const rise = [], set = [];
                                for (let i = 0; i < nDays; i++) {
                                    let rV = null, sV = null;
                                    const rU = dAll.daily.sunrise, sU = dAll.daily.sunset;
                                    if (Array.isArray(rU) && rU[i] !== null && rU[i] !== undefined) rV = rU[i];
                                    if (Array.isArray(sU) && sU[i] !== null && sU[i] !== undefined) sV = sU[i];
                                    if (rV === null || sV === null) {
                                        for (const { m } of WeatherEnsemble._MI) {
                                            const rA = dAll.daily['sunrise_' + m], sA = dAll.daily['sunset_' + m];
                                            if (rV === null && rA && rA[i] !== null && rA[i] !== undefined) rV = rA[i];
                                            if (sV === null && sA && sA[i] !== null && sA[i] !== undefined) sV = sA[i];
                                            if (rV !== null && sV !== null) break;
                                        }
                                    }
                                    rise.push(rV); set.push(sV);
                                }
                                dDaily = { daily: { time: dAll.daily.time.slice(0, nDays), sunrise: rise, sunset: set } };
                            }
                            // --- Minutely 15 synthesis (Win5) ---
                            // Open-Meteo minutely_15 becomes per-model suffixed when &models= is present (verified live:
                            // precipitation_ecmwf_ifs025 etc.). Synthesize unsuffixed weighted ensemble for consumers
                            // that expect minutely_15.precipitation etc. Keep raw dAll.minutely_15 for Brier if needed.
                            let dMinutely = null;
                            if (dAll.minutely_15 && Array.isArray(dAll.minutely_15.time)) {
                                const m15 = dAll.minutely_15;
                                const hasUnsuffixedMin = Array.isArray(m15.precipitation) && m15.precipitation !== undefined;
                                if (hasUnsuffixedMin) {
                                    // PERF: synthesize time + precipitation only
                                    // — computeRainEta is the sole consumer of
                                    // minutely.* and reads precipitation alone
                                    // (grep-verified); the temp/wind/gust/wc
                                    // lanes were 3 weightedValueAll + 12
                                    // weightedMajorityAt calls per fetch plus
                                    // bytes in every telemetry_payload IDB
                                    // write, all unread.
                                    dMinutely = { minutely_15: { time: m15.time.slice(), precipitation: m15.precipitation.slice() } };
                                } else {
                                    try {
                                        const mm = WeatherEnsemble.extractAllModelArrays(m15, ['precipitation']);
                                        const tLen = m15.time.length;
                                        const pArr = WeatherEnsemble.weightedValueAll(mm.precipitation, 0, tLen);
                                        dMinutely = { minutely_15: { time: m15.time.slice(), precipitation: pArr.map(v=> (v===null||v===undefined)?0:v) } };
                                    } catch (minErr) {
                                        console.warn('Minutely synthesis failed, falling back to first-model pick:', minErr);
                                        const tLen = m15.time.length;
                                        const pFix = new Array(tLen);
                                        for (let i = 0; i < tLen; i++) {
                                            let pV=null;
                                            for (const { m } of WeatherEnsemble._MI) {
                                                const pA=m15[`precipitation_${m}`];
                                                if (pV===null && pA && pA[i]!==null && pA[i]!==undefined) pV=pA[i];
                                            }
                                            pFix[i]=pV!==null?pV:0;
                                        }
                                        dMinutely = { minutely_15: { time: m15.time.slice(), precipitation: pFix } };
                                    }
                                }
                                try { window.__METEO_CORE_STATE.minutely = dMinutely.minutely_15; window.__METEO_CORE_STATE.minutelyTime = Date.now(); } catch(_) {}
                                computeRainEta();
                            } else { window.__METEO_CORE_STATE.rainEta = null; }
                            const now = Date.now();
                            // LAYER 2 (1.11.0): radar ground truth — fetched BEFORE
                            // the telemetry render so the verdict chain sees the
                            // observation on the FIRST paint of a session (the
                            // whole point: a measurement must not arrive one
                            // render late). 1.13.2 audit restructure: (a) the METAR
                            // gate is DE-NESTED (it was inside the radar-stale
                            // branch, so a METAR fetch failure was never retried
                            // until radar's own TTL expired — two independent TTLs
                            // must not chain); (b) pin radar + METAR fetch in
                            // PARALLEL (independent origins — the sequential chain
                            // added ~1 RTT to first paint); (c) the ROUTE sample
                            // moved AFTER the render, fire-and-forget — it feeds
                            // only the timeline paint (its own refresh cadence),
                            // never the verdict, and its 2-9 sequential tiles were
                            // unbounded pre-render delay on degraded links;
                            // (d) IDB persists are fire-and-forget (.catch), per
                            // the 1.4.1 P6 render-before-disk-writes contract.
                            try {
                                const _radarStale = !state._lastRadarTs || (now - state._lastRadarTs > 600000) ||
                                    state._lastRadarLat === undefined ||
                                    fastDistance(lat, lon, state._lastRadarLat, state._lastRadarLon) > 5000;
                                const _metarStale = !state._lastMetarTs || (now - state._lastMetarTs > 600000) ||
                                    state._lastMetarLat === undefined ||
                                    fastDistance(lat, lon, state._lastMetarLat, state._lastMetarLon) > 5000;
                                if (_radarStale || _metarStale) {
                                    const [radarSample, metarObs] = await Promise.all([
                                        _radarStale ? fetchRadarSample(lat, lon) : null,
                                        _metarStale ? fetchMetarObs(lat, lon) : null
                                    ]);
                                    if (mySeq !== _fetchSeq) return; // superseded during radar/METAR fetch
                                    if (_radarStale) {
                                        if (radarSample) {
                                            window.__METEO_CORE_STATE.radarNow = radarSample;
                                            state._lastRadarTs = now;
                                            state._lastRadarLat = lat; state._lastRadarLon = lon;
                                            if (!state._purging) localforage.setItem('sibling_radar', { radarSample, timestamp: now }).catch(e => console.debug('Radar persist failed:', e && e.message));
                                        } else {
                                            // Backfill from cache (age-guarded AT VERDICT TIME by
                                            // radarFresh — stale radar is display-only).
                                            try {
                                                const cRD = await localforage.getItem('sibling_radar');
                                                if (cRD && cRD.radarSample) window.__METEO_CORE_STATE.radarNow = cRD.radarSample;
                                            } catch (_) { /* best-effort */ }
                                        }
                                        // Frame-swap the map overlay when a fresh frame landed
                                        // (no-op when the toggle is off or the frame is unchanged).
                                        refreshRadarOverlay();
                                    }
                                    if (_metarStale) {
                                        if (metarObs) {
                                            window.__METEO_CORE_STATE.metarObs = metarObs;
                                            state._lastMetarTs = now;
                                            state._lastMetarLat = lat; state._lastMetarLon = lon;
                                            if (!state._purging) localforage.setItem('sibling_metar', { metarObs, timestamp: now }).catch(e => console.debug('METAR persist failed:', e && e.message));
                                        } else {
                                            // Backfill from cache — staleness is re-evaluated at
                                            // verdict time from obsTime (1.13.2: the persisted
                                            // `fresh` snapshot is never trusted).
                                            try {
                                                const cMT = await localforage.getItem('sibling_metar');
                                                if (cMT && cMT.metarObs) window.__METEO_CORE_STATE.metarObs = cMT.metarObs;
                                            } catch (_) { /* best-effort */ }
                                        }
                                    }
                                }
                            } catch (radarErr) { console.debug('[radar] fetch wiring failed:', radarErr && radarErr.message); }
                            // FIX-1.4.1 (P6): render BEFORE the awaited disk writes.
                            // Previously localforage.setItem was awaited first; a
                            // rejection (disk full / handler crash) landed in the
                            // network catch below, mislabeled "Network Error", and
                            // the user was served STALE cached telemetry despite
                            // fresh bytes already in hand.
                            // FIX: processTelemetryPayload is async — without await
                            // the catch above caught only sync throws; a render
                            // throw escaped as an unhandled rejection AND the
                            // timestamp/cache writes below still proceeded.
                            // 1.14.1: stage the verdict coords — the radar
                            // displacement gate compares restored samples
                            // against the position THIS payload was fetched for.
                            state._verdictLat = lat; state._verdictLon = lon;
                            let _renderFailed = false;
                            try {
                                await processTelemetryPayload(dCurr, dFore, dSolar, false, null, dDaily);
                            } catch (renderErr) {
                                console.error('Telemetry render failed:', renderErr);
                                // 1.14.1: a caught render throw is NOT success —
                                // stamping anyway suppressed the GPS movement
                                // gate for a full cacheTTL with a stale (or
                                // half-rendered) screen. The B5 principle:
                                // stamp only when the render actually landed.
                                _renderFailed = true;
                            }
                            // FIX-1.4.1 (B5): stamp success only NOW — the GPS freshness
                            // gate reads telemetryCache.timestamp; stamping at fetch
                            // start meant a failed fetch still looked "fresh" and
                            // suppressed the next attempt for the whole cacheTTL.
                            if (!_renderFailed) state.telemetryCache.timestamp = now;
                            // Per-route-node radar (1.13.0/1.13.2): POST-RENDER,
                            // fire-and-forget — the timeline paint consumes it on
                            // its own refresh cadence; it must never delay the
                            // telemetry render (the audit's worst case was 9
                            // sequential 5s tile fetches holding first paint).
                            if (state.routeNodes && state.routeNodes.length > 0) {
                                const _nodesRef = state.routeNodes;
                                fetchRadarRouteSample(_nodesRef).then(rs => {
                                    commitRouteRadarSample(rs, _nodesRef);
                                }).catch(() => {});
                            }
                            // --- Sibling APIs (AQ + marine): parallel, null-safe, never
                            // block the latch beyond their own short timeouts. Each
                            // publishes to CORE_STATE, persists its own row, and
                            // paints its own UI row. A sick sibling degrades its
                            // row while telemetry stays live (fetchSiblingJSON
                            // never throws, so no try/catch needed here).
                            // 10-MIN TTL: both siblings update hourly upstream —
                            // refetching every ~2-min telemetry tick wastes
                            // ~80% of these requests (battery + data). Refresh
                            // when stale OR when the user moved >5 km. First
                            // boot always fetches (no timestamp yet).
                            const _sibStale = !state._lastSiblingTs || (now - state._lastSiblingTs > 600000);
                            const _sibMoved = state._lastSiblingLat === undefined ||
                                fastDistance(lat, lon, state._lastSiblingLat, state._lastSiblingLon) > 5000;
                            if (_sibStale || _sibMoved) {
                                const [jAQ, jMar] = await Promise.all([
                                    fetchSiblingJSON('aq', `${CONFIG.aqApi}?latitude=${lat}&longitude=${lon}&current=us_aqi,pm2_5,pm10,ozone&timezone=auto&forecast_days=1`),
                                    fetchSiblingJSON('marine', `${CONFIG.marineApi}?latitude=${lat}&longitude=${lon}&hourly=wave_height,wave_direction,wave_period,swell_wave_height,swell_wave_direction,ocean_current_velocity,sea_surface_temperature&timezone=auto&forecast_days=2&timeformat=unixtime`)
                                ]);
                                if (mySeq !== _fetchSeq) return; // superseded — stale run must not publish/persist siblings
                                // Stamp ONLY on partial success: a total failure
                                // leaves the timestamp alone so the next tick
                                // retries instead of showing '--' for 10 min.
                                if (jAQ || jMar) { state._lastSiblingTs = now; state._lastSiblingLat = lat; state._lastSiblingLon = lon; }
                                if (jAQ && jAQ.current) {
                                    const dAQ = { current: jAQ.current };
                                    publishAirQuality(dAQ);
                                    try { if (!state._purging) await localforage.setItem('sibling_aq', { dAQ, timestamp: now }); }
                                    catch (e) { console.debug('Sibling AQ persist failed:', e && e.message); }
                                } else {
                                    // FIX: partial-failure backfill — a failed
                                    // refresh used to null the row even when a
                                    // ≤10-min-old good row sat in IndexedDB;
                                    // the TTL stamp above then suppressed the
                                    // retry for the full window. Fall back to
                                    // the cached row before going blank.
                                    // 1.14.1: enforce the ≤10-min bound the
                                    // comment always claimed — an unguarded
                                    // >46h-old marine row made publishMarine's
                                    // now-index scan land on the LAST cell and
                                    // render a days-old 47h-ahead forecast as
                                    // the CURRENT sea state. Older → honest '--'.
                                    try { const cAQ = await localforage.getItem('sibling_aq'); publishAirQuality(cAQ && cAQ.dAQ && (now - cAQ.timestamp) <= 600000 ? cAQ.dAQ : null); }
                                    catch (e) { console.debug('Sibling AQ backfill failed:', e && e.message); publishAirQuality(null); }
                                }
                                if (jMar && jMar.hourly) {
                                    const dMarine = { hourly: jMar.hourly, utc_offset_seconds: jMar.utc_offset_seconds };
                                    publishMarine(dMarine);
                                    try { if (!state._purging) await localforage.setItem('sibling_marine', { dMarine, timestamp: now }); }
                                    catch (e) { console.debug('Sibling marine persist failed:', e && e.message); }
                                } else {
                                    // 1.14.1: same ≤10-min age guard as AQ — see above.
                                    try { const cMar = await localforage.getItem('sibling_marine'); publishMarine(cMar && cMar.dMarine && (now - cMar.timestamp) <= 600000 ? cMar.dMarine : null); }
                                    catch (e) { console.debug('Sibling marine backfill failed:', e && e.message); publishMarine(null); }
                                }
                            } // end sibling TTL gate — rows keep last values between refreshes
                            // Rate-limit localforage writes to every 60s — writing to disk on
                            // every 2-min fetch is unnecessary; the in-memory state is updated
                            // live. The cache only needs to survive a page reload, and 60s
                            // is tight enough that at most one fetch per pageload is missed.
                            if (!state._lastCacheWriteTs || (now - state._lastCacheWriteTs) > 60000) {
                                state._lastCacheWriteTs = now;
                                try { if (!state._purging) await localforage.setItem('telemetry_payload', { dCurr, dFore, dSolar, dDaily, dMinutely, timestamp: now }); }
                                catch (e) { console.warn('Telemetry cache persist failed:', e); }
                            }
                            // Publish minutely to telemetryCache for freshness gate inspection
                            if (dMinutely) state.telemetryCache.minutely = dMinutely;
                            // Rate-limit BrierScore to every 5 minutes to avoid excessive
                            // localforage writes (720 writes/day → ~288 writes/day max).
                            if (!state._lastBrierTs || (now - state._lastBrierTs) > 300000) {
                                state._lastBrierTs = now;
                                // Surface silent Brier-persistence failures (disk full,
                                // localforage handler crash, ring-buffer corruption).
                                // These don't break telemetry (we don't surface Brier in
                                // the UI yet) but should be observable for diagnosis.
                                try { await brierRecordForecast(dFore); await brierRecordObservation(dFore); } catch (e) { console.warn('Brier persistence failed:', e); }
                            }
                            // FIX-1.4.1b: duplicate processTelemetryPayload call removed —
                            // the 5400 call above already stamped _lastPayloadSig with
                            // identical inputs, so this second call was a guaranteed
                            // no-op that re-ran the whole ensemble math first (it
                            // computed payloadSig → early-returned at the sig gate,
                            // but only after the full string sig + chartSig build).
                            weatherAbort.abort();
                        } finally {
                            // PERF-1: clear the budget timer whether the race
                            // resolved via fetchBundle (normal) or via the
                            // budgetTimeout (slow network) — both paths must
                            // release the setTimeout closure to avoid the
                            // dangling 8 s leak on every successful fetch.
                            clearTimeout(budgetTimerId);
                        }
                    } catch (e) {
                        // FIX-1.4.1 (B4): abort the in-flight fetch that may still
                        // be mid-retry — without this, fetchWithRetry's backoff kept
                        // firing ~7 s of orphaned requests after the first failure
                        // with no consumer. Single-request consolidation makes this
                        // a single abort instead of the previous 3× sibling abort.
                        if (weatherAbort) weatherAbort.abort();
                        // 1.16.4: count the failure — the GPS-tick trigger paces
                        // retries at 30 s while the streak is nonzero.
                        state._fetchFailStreak = (state._fetchFailStreak || 0) + 1;
                        console.warn("Network Error. Failing over to IndexedDB LocalForage cache.", e);
                        try {
                            const cached = await localforage.getItem('telemetry_payload');
                            if (cached) {
                                // 1.13.2 audit fix: restore the MEASUREMENTS (radar +
                                // METAR) BEFORE the offline render — the previous order
                                // rendered the verdict with null measurements, so a
                                // suppressed model claim ("models claim rain —
                                // measurements clear") UNSUPPRESSED on every offline
                                // boot (RAIN NOW · MODELS + sonar on data the live
                                // session had settled as dry). Radar freshness is
                                // recomputed at verdict time so a stale restored sample
                                // still cannot falsely vote — but it can correctly
                                // suppress. Mirrors the live path's fetch-before-render.
                                try {
                                    const [cRDpre, cMTpre] = await Promise.all([localforage.getItem('sibling_radar'), localforage.getItem('sibling_metar')]);
                                    if (cRDpre && cRDpre.radarSample) window.__METEO_CORE_STATE.radarNow = cRDpre.radarSample;
                                    if (cMTpre && cMTpre.metarObs) window.__METEO_CORE_STATE.metarObs = cMTpre.metarObs;
                                    syncRadarStatus(); // 1.17.8: badge must follow the restored sample
                                } catch (_) { /* best-effort */ }
                                // 1.14.1: restore MINUTELY before the render —
                                // rainByMinutely is VERDICT input, but the old
                                // order rendered without it and then restored it
                                // behind a payloadSig that carries no minutely
                                // field, so the sig skip pinned the omission until
                                // the next hour roll: a cold-boot offline verdict
                                // could omit the cached nowcast (err-dry) for up
                                // to an hour. Mirrors the live path's
                                // publish-before-render order.
                                if (cached.dMinutely && cached.dMinutely.minutely_15) {
                                    try { window.__METEO_CORE_STATE.minutely = cached.dMinutely.minutely_15; state.telemetryCache.minutely = cached.dMinutely; } catch(_) {}
                                    computeRainEta();
                            } else {
                                // 1.16.4: a payload WITHOUT a minutely_15 block (regional
                                // lane gap, API shape change) left the previously
                                // published window live — the verdict's slot search kept
                                // finding it and rainByMinutely could fire RAIN NOW off
                                // a nowcast up to 3 h old. Clear it with the ETA.
                                window.__METEO_CORE_STATE.rainEta = null;
                                window.__METEO_CORE_STATE.minutely = null;
                            }
                                // 1.14.1: stage the verdict coords — the cache's
                                // fetch position (0 = the boot sentinel) for the
                                // radar displacement gate.
                                state._verdictLat = (typeof state.telemetryCache.lat === 'number' && state.telemetryCache.lat !== 0) ? state.telemetryCache.lat : null;
                                state._verdictLon = (typeof state.telemetryCache.lon === 'number' && state.telemetryCache.lon !== 0) ? state.telemetryCache.lon : null;
                                // FIX: same missing-await as the live path above —
                                // an async render throw must land in this catch,
                                // not escape as an unhandled rejection.
                                await processTelemetryPayload(cached.dCurr, cached.dFore, cached.dSolar, true, cached.timestamp, cached.dDaily);
                                // Restore sibling rows (backward compat: old installs have no rows → '--'/hidden).
                                // 1.16.1: same ≤10-min age guard as the live-path
                                // backfill — the offline restore trusted any age, so
                                // a days-old marine row rendered a 47h-ahead cell as
                                // CURRENT sea state (the 1.14.1 class). AQ/marine
                                // have no verdict-time freshness recompute (unlike
                                // radar/METAR), so the restore is the only gate.
                                try {
                                    const [cAQ, cMar] = await Promise.all([localforage.getItem('sibling_aq'), localforage.getItem('sibling_marine')]);
                                    const _nowMs = Date.now();
                                    publishAirQuality(cAQ && cAQ.dAQ && (typeof cAQ.timestamp === 'number') && ((_nowMs - cAQ.timestamp) <= 600000) ? cAQ.dAQ : null);
                                    publishMarine(cMar && cMar.dMarine && (typeof cMar.timestamp === 'number') && ((_nowMs - cMar.timestamp) <= 600000) ? cMar.dMarine : null);
                                } catch (sibErr) { console.debug('Sibling cache restore failed:', sibErr && sibErr.message); }
                            }
                        } catch (cacheErr) { console.error("Cache Read Failed:", cacheErr); }
                    }
                } finally {
                    // Release the single-flight latch — the next caller may
                    // re-enter with a different lat/lon (e.g. user moved > 5 km).
                    if (_fetchInFlight && _fetchInFlight.promise === fetchRun) _fetchInFlight = null;
                }
            })();
            _fetchInFlight = { key: fetchKey, promise: fetchRun };
            return fetchRun;
        }

