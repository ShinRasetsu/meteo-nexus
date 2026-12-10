        // --- ROUTE INTELLIGENCE FETCH ---
        // Per-waypoint CURRENT weather fetch — replaces the previous "ETA-shifted hourly"
        // approach. Open-Meteo returns one `current` block per coordinate when
        // `latitude`/`longitude` are comma-separat, so a single batched call gives us
        // the live reading at every node's location (not an estimated future hour).
        //
        // Caches by destination key (stable for the whole nav session) — same as before.
        // PERF: last-write signature per destination key — while stationary the SW
        // serves the identical cached response, so the 0.3-0.5 MB localforage write
        // fired every 5 min for byte-identical data (no change gate existed).
        let _lastIntelWriteSig = null;
        async function fetchRouteIntelligence(route, signal) {
            if (signal && signal.aborted) return;
            // 1.16.4: purge fence — the 60 s intel loop may fire inside the
            // purge window; its route_intel cache write would re-land after
            // the wipe.
            if (state._purging) return;

            if ((state.focusedSection === null || state.focusedSection === 'sec-intel') && DOM.secIntel) DOM.secIntel.classList.remove('hidden');

            let scrollPos = 0;
            const scrollTrack = document.getElementById('timeline-scroll-track');
            if (scrollTrack) scrollPos = scrollTrack.scrollTop;
            if (!scrollTrack) {
                updateHTML(DOM.timelineContainer, `<div class="w-full text-center py-8 text-gray-400 font-bold uppercase tracking-widest animate-pulse"><i class="fa-solid fa-microchip mr-3"></i> Processing Route Telemetry...</div>`);
            }

            if (!state.routeNodes || state.routeNodes.length === 0) {
                const coords = state.currentRouteCoords;
                if (coords && coords.length > 0) {
                    const coordsPlain = coords.map(c => ({ lat: c.lat, lng: c.lng !== undefined ? c.lng : c.lon }));
                    try {
                        state.routeNodes = await workerTask('CALCULATE_NODES', {
                            totalDistance: route.summary.totalDistance,
                            coords: coordsPlain,
                            intervalDist: CONFIG.routingIntervalNodeDist
                        }, { signal });   // Pass AbortSignal so a route swap cancels
                                         // the stale compute before it poisons state.
                    } catch (e) {
                        // 1.14.1: an ABORTED compute is not a failure — a pitstop
                        // insert / destination change rejects the worker task
                        // with "aborted", and the old catch wrote
                        // routeNodes = [] + cleared every node marker + logged
                        // a false "calculation failed" before the later abort
                        // check could fire (the 1-3s marker blip mid-swap).
                        if (signal && signal.aborted) return;
                        console.warn('Route node calculation failed:', e); state.routeNodes = [];
                    }
                } else { state.routeNodes = []; }
                state.routeNodesCursor = 0;
                // 1.13.0: fire the per-node radar sample the moment nodes exist —
                // a route activated mid-session must not wait up to one radar TTL
                // (10 min) for its WET NOW sampling. Fire-and-forget; the 10-min
                // frame TTL in fetchData keeps it fresh afterwards. 1.13.2: routed
                // through the shared commit (route-identity + frame gates).
                if (state.routeNodes && state.routeNodes.length > 0) {
                    const _nodesRef = state.routeNodes;
                    fetchRadarRouteSample(_nodesRef).then(rs => {
                        commitRouteRadarSample(rs, _nodesRef);
                    }).catch(() => {});
                }
                // Always refresh originalRouteNodes to mirror the freshly-computed
                // routeNodes — the previous `fuelMarkers.length === 0` guard skipped
                // this when fuel markers were on screen, which left originalRouteNodes
                // pointing at the PREVIOUS route after a swap. The next fuel search
                // then read stale nodes (line `findAllAlongRoute` consumes
                // `originalRouteNodes || routeNodes`) and scanned the wrong path.
                state.originalRouteNodes = state.routeNodes.map(node => ({ ...node }));
                state.originalRouteNodesCursor = 0;
                // Route elevation profile (Open-Meteo elevation sibling):
                // one batched call per NEW route signature; repeats are free
                // via the sig gate inside. Renders into the timeline header.
                await fetchRouteElevation();
            }
            // 1.17.13 (lifecycle sweep): a superseded pass must stop HERE.
            // The old check sat after updateInterceptMarkersPool, so an
            // aborted route could still hide every intercept marker (or
            // re-apply its lookahead to the NEW route's node list).
            if (signal && signal.aborted) return;

            let unpassedNodes = [];
            if (state.routeNodes && state.autoCoords) {
                // PERF-5: cursor-anchored tail scan. processNodes already runs at
                // ~1 Hz from `watchPosition` and advances `state.routeNodesCursor`
                // + flips the `passed` flag on every node the user drives past.
                // The previous implementation re-iterated ALL ~99 route nodes
                // here on every 5-min refresh, calling fastDistance × ~4 per node
                // = ~400 haversine invocations per refresh AND mutating
                // `state.routeNodes[i].passed` from a second code path that
                // raced the 1 Hz watchPosition writer (no observable bug today
                // since both paths set `true`, but the duplicated mutation logic
                // was a maintenance landmine).
                //
                // The cursor-anchored path:
                //   1) For the ~4-node lookahead past the cursor, do a fresh
                //      bypass/distance check (mirrors processNodes's lookahead
                //      so a 2 s GPS gap can't miss a transient pass-bys.
                //   2) For the long tail beyond the lookahead, just emit all
                //      nodes that processNodes HASN'T already marked `passed`.
                //      Their `distKm` is set to '?' because computing it
                //      correctly would repeat the exact work we are eliding;
                //      the UI displays `${distKm} KM` as a fallback that
                //      archives the same information — "this node is unpassed
                //      and ahead somewhere on the route" — without a fresh
                //      haversine. The match against `updateInterceptMarkersPool`
                //      and `renderRouteIntelTimeline` only requires the distKm
                //      field be STRING-coercible, and '?' survives that path.
                const cursor = state.routeNodesCursor || 0;
                const lookaheadEnd = Math.min(cursor + 4, state.routeNodes.length);
                for (let i = cursor; i < lookaheadEnd; i++) {
                    if (state.routeNodes[i].passed) continue;
                    const n = state.routeNodes[i];
                    const d = fastDistance(state.autoCoords.lat, state.autoCoords.lon, n.lat, n.lon);
                    let bypassed = false;
                    for (let j = i + 1; j < Math.min(i + 3, state.routeNodes.length); j++) {
                        const futureDist = fastDistance(state.autoCoords.lat, state.autoCoords.lon, state.routeNodes[j].lat, state.routeNodes[j].lon);
                        if (futureDist < d - 1500) { bypassed = true; break; }
                    }
                    if (d < 1500 || bypassed) { state.routeNodes[i].passed = true; }
                    else {
                        unpassedNodes.push({ lat: n.lat, lon: n.lon, id: n.id, passed: false, distKm: (d / 1000).toFixed(1), type: 'upcoming' });
                    }
                }
                for (let i = lookaheadEnd; i < state.routeNodes.length; i++) {
                    if (state.routeNodes[i].passed) continue;
                    const n = state.routeNodes[i];
                    unpassedNodes.push({ lat: n.lat, lon: n.lon, id: n.id, passed: false, distKm: '?', type: 'upcoming' });
                }
            }

            updateInterceptMarkersPool(unpassedNodes);

            const waypoints = [];
            if (state.autoCoords) waypoints.push({ lat: state.autoCoords.lat, lon: state.autoCoords.lon, type: 'current', offsetKm: 0 });
            const MAX_API_NODES = 99;
            for (let i = 0; i < Math.min(MAX_API_NODES, unpassedNodes.length); i++) waypoints.push(unpassedNodes[i]);

            if (signal && signal.aborted) return;
            if (waypoints.length <= 1) {
                // FIX: empty waypoints after a node-compute FAILURE (worker error
                // path above sets routeNodes = []) also landed here and painted a
                // false "TARGET REACHED" on a route the engine never built. The
                // arrival banner is only honest when nodes exist and every one
                // was passed.
                if (state.routeNodes && state.routeNodes.length > 0) {
                    updateHTML(DOM.timelineContainer, `<div class="w-full text-center py-4 text-brand-success uppercase tracking-widest font-black"><i class="fa-solid fa-flag-checkered mr-2"></i> TARGET REACHED / FINAL APPROACH</div>`);
                } else {
                    updateHTML(DOM.timelineContainer, `<div class="w-full text-center py-4 text-brand-red uppercase tracking-widest font-black"><i class="fa-solid fa-triangle-exclamation mr-2"></i> ROUTE NODE COMPUTE FAILED</div>`);
                }
                return;
            }

            // Keyed on destination + route signature (totalDistance + coord
            // count, mirroring the prefetch sig) — stable for re-fetches of
            // the SAME route, but a pitstop insert / different origin changes
            // the geometry. 1.16.4: the old destination-only key made the
            // offline fallback render a DIFFERENT route's cached waypoints
            // (e.g. the pre-pitstop node list) under the OFFLINE banner.
            const routeIntelCacheKey = state.targetCoords
                ? `route_intel_${state.targetCoords.lat.toFixed(3)}_${state.targetCoords.lon.toFixed(3)}_${route && route.summary ? Math.round(route.summary.totalDistance) : 0}m${route && route.coordinates ? route.coordinates.length : 0}`
                : null;

            try {
                const lats = waypoints.map(w => w.lat).join(',');
                const lons = waypoints.map(w => w.lon).join(',');

                // One batched call — `current` block per location handles live conditions
                // for every node. `hourly=precipitation&models=...` gives ensemble member
                // data; we read index 0 (the hour bracketing "now") so the bulk wetness
                // API can be used per-waypoint without per-node iteration.
                // Uses allSettled so a transient failure on one endpoint doesn't discard
                // the successful response from the other.
                const results = await Promise.allSettled([
                    fetchWithRetry(`${CONFIG.weatherApi}?latitude=${lats}&longitude=${lons}&current=temperature_2m,apparent_temperature,weather_code,precipitation,is_day,wind_speed_10m,wind_direction_10m,relative_humidity_2m&hourly=temperature_2m,weather_code,precipitation,uv_index&timezone=auto&timeformat=unixtime`, { priority: 'high', timeout: 15000, signal }, 3, 500),
                    fetchWithRetry(`${CONFIG.weatherApi}?latitude=${lats}&longitude=${lons}&hourly=precipitation&models=${WeatherEnsemble.models.join(',')}&timezone=auto&timeformat=unixtime`, { priority: 'high', timeout: 15000, signal }, 3, 500)
                ]);
                if (signal && signal.aborted) return;
                if (results.every(r => r.status === 'rejected')) throw new Error('Both route intel fetches failed');
                const baseResOk = results[0].status === 'fulfilled';
                const modelResOk = results[1].status === 'fulfilled';
                // PERF: parallel JSON parse — the telemetry path got this treatment
                // (PERF-16); these two intel responses were still parsed serially.
                // 1.16.4: budget the reads too — fetchWithRetry clears its
                // per-attempt timer at HEADERS, so a headers-then-stall parked
                // these .json() awaits until the 60 s intel loop's 5-min gate
                // re-fired and aborted (the last unbudgeted body-read site;
                // the 1.16.1 readBodyOrNull class). 15 s matches the fetch
                // timeout; null renders the honest partial-failure path.
                const [baseData, modelData] = await Promise.all([
                    baseResOk ? readBodyOrNull(results[0].value, 15000, x => x.json()) : Promise.resolve(null),
                    modelResOk ? readBodyOrNull(results[1].value, 15000, x => x.json()) : Promise.resolve(null)
                ]);

                // FIX: also drop the render if the route was superseded DURING
                // the JSON parse — the last abort check ran before it, so a
                // route swap landing inside .json() still painted the old
                // route's timeline + cache row.
                if (signal && signal.aborted) return;

                // Write to cache before rendering — if offline fallback fires later, this is what it reads.
                // PERF: gated on a payload signature so byte-identical SW-cached refreshes skip the
                // ~0.3-0.5 MB structured-clone write. FIX-1.4.1: multi-location / multi-model
                // responses arrive as ARRAYS — indexing into [0] mirrors the renderer's
                // `Array.isArray(x) ? x : [x]` normalization at line 3937, so the signature no
                // longer degenerates to waypoint-ids alone (which skipped the cache write for the
                // whole session, leaving the offline fallback stale).
                if (routeIntelCacheKey) {
                    const baseArr = Array.isArray(baseData) ? baseData : [baseData];
                    const modelArr = Array.isArray(modelData) ? modelData : [modelData];
                    const b0 = baseArr[0] || null;
                    const m0 = modelArr[0] || null;
                    const m0h = m0 && m0.hourly ? m0.hourly : null;
                    const m0t = m0h && m0h.time ? m0h.time : null;
                    const m0p = m0h ? (m0h['precipitation_' + WeatherEnsemble.models[0]] || null) : null;
                    const intelSig = waypoints.map(w => w.id).join(',') + '|' +
                        (b0 && b0.current ? (b0.current.time || '') + '|' + (b0.current.temperature_2m ?? '') : '') + '|' +
                        (m0t ? m0t[0] + '|' + m0t[m0t.length - 1] : '') + '|' +
                        (m0p ? m0p[0] + '|' + m0p[m0p.length - 1] : '');
                    const prevSig = _lastIntelWriteSig && _lastIntelWriteSig.key === routeIntelCacheKey ? _lastIntelWriteSig.sig : null;
                    if (intelSig !== prevSig && !state._purging) {
                        // 1.17.13 (lifecycle sweep): stamp only AFTER the write
                        // succeeds — a quota failure used to mark the sig as
                        // persisted, suppressing every retry for the session.
                        localforage.setItem(routeIntelCacheKey, { waypoints, baseData, modelData, timestamp: Date.now() })
                            .then(() => { _lastIntelWriteSig = { key: routeIntelCacheKey, sig: intelSig }; })
                            .catch(e => console.warn('Route intel cache write failed:', e));
                    }
                }

                renderRouteIntelTimeline(waypoints, baseData, modelData, false, scrollPos);

            } catch (err) {
                if (signal && signal.aborted) return;
                console.warn(err);

                // Attempt offline fallback
                if (routeIntelCacheKey) {
                    try {
                        const cached = await localforage.getItem(routeIntelCacheKey);
                        if (cached) {
                            renderRouteIntelTimeline(cached.waypoints, cached.baseData, cached.modelData, true, scrollPos);
                            return;
                        }
                    } catch (cacheErr) { console.warn('Route intel cache read failed:', cacheErr); }
                }

                updateHTML(DOM.timelineContainer, `<div class="w-full text-center text-brand-red font-bold uppercase tracking-widest py-4">Intelligence Data Fetch Failed</div>`);
            }
        }

