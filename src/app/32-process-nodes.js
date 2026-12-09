        // --- processNodes (hoisted out of watch callback) ---
        // Originally declared inside `navigator.geolocation.watchPosition`'s
        // success callback, which re-allocated a fresh function closure every
        // GPS fix (~1 Hz). Hoisted here to module scope; the function reads
        // only module-level identifiers (`state`, `fastDistance`,
        // `fastDistanceSqMeters`, `updateText`) so the move is observability-
        // equivalent. Closure-allocation-per-fix eliminated.
        function processNodes(lat, lon, nodesToProcess, cursorKey, withLabels = true) {
            if (!nodesToProcess || nodesToProcess.length === 0) return;
            let cursor = state[cursorKey] || 0;
            // Defensive: clamp cursor to passed-region start (handles
            // route swaps / list mutations between fixes).
            if (cursor > 0 && cursor < nodesToProcess.length && nodesToProcess[cursor - 1] && !nodesToProcess[cursor - 1].passed) {
                cursor = Math.max(0, cursor - 1);
            } else {
                while (cursor < nodesToProcess.length && nodesToProcess[cursor].passed) cursor++;
            }
            if (cursor >= nodesToProcess.length) return;
            const activeNode = nodesToProcess[cursor];
            // Fast squared-distance: 1.5km² = 2_250_000 m²
            const dSq = fastDistanceSqMeters(lat, lon, activeNode.lat, activeNode.lon);
            if (dSq > 36000000) {
                // > 6km — definitely still ahead; only update labels of near-future nodes.
                // PERF: withLabels=false (the originalRouteNodes clone) skips this —
                // the clone shares ids/coords with routeNodes, so its labels would be
                // byte-identical strings the routeNodes pass already wrote.
                if (withLabels) {
                    let count = 0;
                    for (let v = cursor; v < nodesToProcess.length && count < 15; v++) {
                        let vn = nodesToProcess[v];
                        if (vn.passed) continue;
                        let vnD = fastDistance(lat, lon, vn.lat, vn.lon);
                        if (vn.nodeRef) updateText(vn.nodeRef, (vnD/1000).toFixed(1) + ' KM');
                        else {
                            const distEl = document.getElementById(`node-dist-${vn.id}`);
                            if (distEl) { vn.nodeRef = distEl; updateText(distEl, (vnD/1000).toFixed(1) + ' KM'); }
                        }
                        count++;
                    }
                }
                state[cursorKey] = cursor;
                return;
            }
            // Bypass lookahead: up to 3 future nodes; if any is
            // significantly closer (by >=1.5 km) the user has passed
            // the current node. Use squared distances throughout:
            // x < y - 1500 ⟺ x² < y² - 2·1500·y + 1500² (not a clean
            // squared compare, so we keep one sqrt per endpoint).
            // The previous code path used `Math.sqrt(dSq)` (a lower
            // bound) and `fastDistance` (true haversine) together,
            // which made the test harder to satisfy than intended and
            // missed legit bypasses near the equator. Now both
            // comparisons use the true haversine for symmetry.
            let bypassed = false;
            const lookaheadEnd = Math.min(cursor + 4, nodesToProcess.length);
            const d = fastDistance(lat, lon, activeNode.lat, activeNode.lon);
            for (let j = cursor + 1; j < lookaheadEnd; j++) {
                const futureDist = fastDistance(lat, lon, nodesToProcess[j].lat, nodesToProcess[j].lon);
                if (futureDist < d - 1500) { bypassed = true; break; }
            }
            if (d < 1500 || bypassed) {
                nodesToProcess[cursor].passed = true;
                state.lastIntelFetch = 0;
                cursor++;
                while (cursor < nodesToProcess.length && nodesToProcess[cursor].passed) cursor++;
            }
            // Always refresh labels of next-up nodes (cheap path).
            // PERF: withLabels=false skips this for the originalRouteNodes clone —
            // identical coords/ids mean byte-identical strings already written by
            // the routeNodes pass; the cursor advance + passed-flags above still run
            // so the fuel search reads fresh state.
            if (withLabels) {
                let count = 0;
                for (let v = cursor; v < nodesToProcess.length && count < 15; v++) {
                    let vn = nodesToProcess[v];
                    if (vn.passed) continue;
                    let vnD = fastDistance(lat, lon, vn.lat, vn.lon);
                    if (vn.nodeRef) updateText(vn.nodeRef, (vnD/1000).toFixed(1) + ' KM');
                    else {
                        const distEl = document.getElementById(`node-dist-${vn.id}`);
                        if (distEl) { vn.nodeRef = distEl; updateText(distEl, (vnD/1000).toFixed(1) + ' KM'); }
                    }
                    count++;
                }
            }
            state[cursorKey] = cursor;
        }

        // GPS re-request helper (PURGE flow + denied-boot recovery): one
        // best-effort one-shot wrapped as a promise. Resolves {lat, lon,
        // accuracy} or null — never throws. Browser mechanics: when permission
        // is in "prompt" state this re-shows the browser prompt; when denied it
        // fails fast with PERMISSION_DENIED (only a site-settings flip resets
        // a denial — no in-page API can). Finite/range guards mirror the boot
        // path so garbage never resolves as a fix.
        function requestGpsFixOnce(timeoutMs = 10000) {
            return new Promise((resolve) => {
                if (!navigator.geolocation) { resolve(null); return; }
                let settled = false;
                const done = (v) => { if (!settled) { settled = true; resolve(v); } };
                try {
                    navigator.geolocation.getCurrentPosition(
                        (p) => {
                            const la = p.coords.latitude, lo = p.coords.longitude;
                            if (!Number.isFinite(la) || !Number.isFinite(lo)) { done(null); return; }
                            if (la === 0 && lo === 0) { done(null); return; }
                            if (la < -90 || la > 90 || lo < -180 || lo > 180) { done(null); return; }
                            // 1.14.1: the >3000 m gate the boot path and the
                            // live watch both enforce — the permission-recovery
                            // consumer fed this straight into initMap +
                            // fetchData, centering the map and weather on an
                            // 8 km WiFi-coarse cell that the watch would have
                            // rejected outright.
                            if (p.coords.accuracy > 3000) { done(null); return; }
                            done({ lat: la, lon: lo, accuracy: p.coords.accuracy });
                        },
                        () => done(null),
                        { timeout: timeoutMs, enableHighAccuracy: true }
                    );
                    setTimeout(() => done(null), timeoutMs + 2000);
                } catch (e) { console.debug('requestGpsFixOnce failed:', e && e.message); done(null); }
            });
        }

        // First-run denial self-recovery: nothing in-page can reset a DENIED
        // geolocation permission — only the browser's site-settings flip can.
        // But the flip IS observable: Permissions API onchange fires when the
        // user re-enables location (e.g. via the address-bar lock icon) while
        // the app is open, so the app boots into a fix without a reload.
        // 1.14.1: on a granted transition BOTH halves run — a FRESH watch is
        // started unconditionally (the old watch died on PERMISSION_DENIED
        // and nulled its id; a new watchPosition under a granted permission
        // starts cleanly on every engine), and the one-shot paints the map +
        // weather instantly while the watch warms up. initMap is idempotent
        // (mapObj guard) and fetchData is single-flight, so a racing live
        // watch is harmless. One listener per session; fires only on real
        // state transitions.
        function watchGeoPermissionRecovery() {
            if (!navigator.permissions || !navigator.permissions.query) return;
            navigator.permissions.query({ name: 'geolocation' }).then(perm => {
                perm.onchange = () => {
                    if (perm.state === 'denied') return;
                    // 1.14.1: re-arm the watch UNCONDITIONALLY on a granted
                    // transition. A mid-session deny→regrant leaves autoCoords
                    // set but the watch DEAD (the PERMISSION_DENIED error
                    // callback nulled its id) — the old `state.autoCoords`
                    // early-return stranded speed/ETA/nodes for the rest of
                    // the session. startBackgroundTracking self-blocks on a
                    // live watch, so this is a no-op when tracking runs.
                    startBackgroundTracking();
                    if (state.autoCoords) return;
                    void requestGpsFixOnce(10000).then(fix => {
                        if (!fix || state.autoCoords) return;
                        state.autoCoords = { lat: fix.lat, lon: fix.lon };
                        initMap(fix.lat, fix.lon);
                        fetchData(fix.lat, fix.lon, false);
                    }).catch(e => console.debug('GPS recovery fix failed:', e && e.message));
                };
            }).catch(e => console.debug('Geolocation permission query unsupported:', e && e.message));
        }

        // Denied-boot cache fallback: permission denied means fetchData can
        // never run (it needs lat/lon), so without this the app sits on the
        // BLOCKED card with zero weather even when a payload is on disk.
        // Mirrors the fetchData offline fallback exactly (payload + minutely +
        // siblings). The isOffline=true render path paints cached values with
        // an "OFFLINE: RTC INTERPOLATION" desc, and the GPS BLOCKED location
        // badge survives (the render never writes it — only fetchData does),
        // so the card stays honest about both halves. Never throws.
        async function renderDeniedCacheFallback() {
            try {
                if (!window.localforage) return;
                const cached = await localforage.getItem('telemetry_payload');
                if (!cached) return;
                // 1.13.2: restore the measurements BEFORE the render (same
                // ordering fix as the fetchData offline catch) — and unlike the
                // pre-1.13.2 code, radar + METAR are restored on this path too.
                try {
                    const [cRD, cMT] = await Promise.all([localforage.getItem('sibling_radar'), localforage.getItem('sibling_metar')]);
                    if (cRD && cRD.radarSample) window.__METEO_CORE_STATE.radarNow = cRD.radarSample;
                    if (cMT && cMT.metarObs) window.__METEO_CORE_STATE.metarObs = cMT.metarObs;
                    syncRadarStatus(); // 1.17.8: badge must follow the restored sample
                } catch (_) { /* best-effort */ }
                // 1.14.1: minutely restored BEFORE the render (rainByMinutely is
                // verdict input — same ordering fix as the offline catch path)
                // + verdict coords staged from the cache fetch position.
                if (cached.dMinutely && cached.dMinutely.minutely_15) {
                    try { window.__METEO_CORE_STATE.minutely = cached.dMinutely.minutely_15; state.telemetryCache.minutely = cached.dMinutely; } catch (e) { console.debug('Denied-cache minutely restore failed:', e && e.message); }
                    computeRainEta();
                } else { window.__METEO_CORE_STATE.rainEta = null; }
                state._verdictLat = (typeof state.telemetryCache.lat === 'number' && state.telemetryCache.lat !== 0) ? state.telemetryCache.lat : null;
                state._verdictLon = (typeof state.telemetryCache.lon === 'number' && state.telemetryCache.lon !== 0) ? state.telemetryCache.lon : null;
                await processTelemetryPayload(cached.dCurr, cached.dFore, cached.dSolar, true, cached.timestamp, cached.dDaily);
                // 1.16.1: same ≤10-min age guard as the offline catch above —
                // denied-boot trusted any age (same stale-sea-state class).
                try {
                    const [cAQ, cMar] = await Promise.all([localforage.getItem('sibling_aq'), localforage.getItem('sibling_marine')]);
                    const _nowMs2 = Date.now();
                    publishAirQuality(cAQ && cAQ.dAQ && (typeof cAQ.timestamp === 'number') && ((_nowMs2 - cAQ.timestamp) <= 600000) ? cAQ.dAQ : null);
                    publishMarine(cMar && cMar.dMarine && (typeof cMar.timestamp === 'number') && ((_nowMs2 - cMar.timestamp) <= 600000) ? cMar.dMarine : null);
                } catch (sibErr) { console.debug('Denied-cache sibling restore failed:', sibErr && sibErr.message); }
            } catch (cacheErr) { console.debug('Denied-cache render failed:', cacheErr && cacheErr.message); }
        }

