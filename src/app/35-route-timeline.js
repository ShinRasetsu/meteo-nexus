        // --- ROUTE INTEL TIMELINE RENDERER ---
        // CURRENT-CONDITIONS MODE:
        //   Each node shows the live weather at its own location, NOT an estimated
        //   arrival-time forecast. Open-Meteo returns one `current` block per coordinate
        //   in a comma-list query, so a single batched call gives every node's real-time
        //   reading (temperature, weather_code, precip, wind, feels-like, humidity).
        //
        //   UV Index is not available in `current`, so we read it from `hourly[baseNowIndex]`
        //   — the hour bracketing "now" at the node's location. That's the closest the API
        //   offers to a current UV reading.
        //
        //   Ensemble precipitation consensus uses the hourly window anchored at each
        //   node's "now" hour. All nodes use leadHours=0 (short-lead regional weights)
        //   because we display live conditions, not arrival-time forecasts. The dashboard
        //   and timeline use identical math (same thresholds, same Brier contribution)
        //   without per-node lead-hour blending.
        function renderRouteIntelTimeline(waypoints, baseData, modelData, isOffline, scrollPos) {
            // Graceful partial-data: if one endpoint failed, still render what we have.
            // The model endpoint (`results[1]`) provides per-model precipitation arrays
            // for ensemble wetness consensus — if it fails we can still display the base
            // weather (temp/wind/code/UV) from `results[0]` independently. Previously
            // `N` was clamped by `modelPoints.length`, which zeroed the timeline
            // silently on partial failure. Now N is driven by `waypoints` ∩
            // `weatherPoints`; ensemble-dependent nodes get a null-safety gate below.
            const weatherPoints = (baseData && (Array.isArray(baseData) ? baseData : [baseData]))
                .filter(Boolean);
            const modelPoints   = ((modelData && (Array.isArray(modelData) ? modelData : [modelData])) || [])
                .filter(Boolean);
            const N = Math.min(waypoints.length, weatherPoints.length || 0);

            let htmlBuffer = '';
            if (isOffline) {
                htmlBuffer += `<div class="w-full text-center py-2 mb-2 text-brand-orange font-mono font-bold uppercase tracking-widest text-xs bg-brand-orange/10 border-2 border-brand-orange/30 rounded-lg"><i class="fa-solid fa-triangle-exclamation mr-2"></i> OFFLINE — LAST KNOWN ROUTE WEATHER</div>`;
            }
            // Route elevation strip (batch-fetched per route signature; absent
            // on first load, failed fetch, or cleared route — never blocks).
            if (state.routeElev) {
                const re = state.routeElev;
                // Climb-profile sparkline from the kept elevation samples —
                // block elements, zero deps, no canvas. Flat routes (max==min)
                // render a level mid-line instead of dividing by zero.
                let spark = '';
                if (re.profile && re.profile.length > 1) {
                    const blocks = ['▁','▂','▃','▄','▅','▆','▇','█'];
                    const span = (re.max > re.min) ? (re.max - re.min) : 1;
                    spark = `<div class="font-mono text-brand-teal" style="font-size:10px;line-height:1.2;letter-spacing:0">` +
                        re.profile.map(v => blocks[Math.min(7, Math.max(0, Math.round((v - re.min) / span * 7)))]).join('') + `</div>`;
                }
                // 1.16.6 (B7): ▲/▼ now show summed ASCENT/DESCENT (true deltas);
                // the min–max range reads as a range, not as a fake ▼ figure.
                // The 'CLIMB +' sanity pin is consciously revised to 'ELEV &#9650;'
                // per §1.6 — the contract (an elevation strip with totals) is
                // unchanged, only the label grammar.
                htmlBuffer += `<div class="w-full text-center py-1.5 mb-2 text-brand-teal font-mono font-bold uppercase tracking-widest text-xs bg-brand-teal/10 border-2 border-brand-teal/30 rounded-lg"><i class="fa-solid fa-mountain mr-2"></i> ELEV &#9650;${re.gain} m &#9660;${re.loss || 0} m &middot; ${re.min}&ndash;${re.max} m${spark}</div>`;
            }
            htmlBuffer += `<div id="timeline-scroll-track" class="flex flex-col overflow-y-auto gap-3 pb-4 pt-2 vertical-scroll scroll-smooth w-full relative max-h-[50vh] pr-2">`;

            // Pre-compute per-waypoint hour-boundary indices (for UV lookup) and per-node
            // ensemble wetness in a single bulk pass. Done up-front so the render loop is
            // pure DOM building with no WeatherEnsemble math in it.
            const nodeStats = new Array(N);
            const currentUnixMs = Date.now();
            for (let k = 0; k < N; k++) {
                const p = weatherPoints[k];
                const m = (modelPoints.length > k) ? modelPoints[k] : null;
                const wp = waypoints[k];
                // Per-waypoint regional weighting — routes typically stay in one regime
                // but long-haul (e.g. EU→JP) cross-buckets and each crossing needs a
                // different weight vector. Since we display live CURRENT weather at
                // each node (not arrival-time forecast), every node uses leadHours=0
                // (pure short-lead regional weights — ECMWF, ICON, JMA per-region).
                //
                // setActiveWeights handles regime detection; the active _MI vector
                // swap cost is negligible vs the wetness bulk pass that follows.
                //
                // "nowIndex" for the current sample's hourly block may not be 0 — we
                // locate the closest hourly timestamp to wall-clock now and use that
                // one hour window for the ensemble wetness consensus per node.
                let waypointNowIndex = 0;
                if (p.hourly && p.hourly.time) {
                    // O(log n) binary search replaces the prior per-node O(n)
                    // loop; the hourly `time` array is sorted ascending.
                    waypointNowIndex = findHourIndexForUnixMs(p.hourly.time, currentUnixMs);
                }
                if (wp) {
                    // leadHours=0 for every node — live current conditions, not arrival-time forecast.
                    WeatherEnsemble.setActiveWeights(wp.lat, wp.lon);
                }
                const baseNowIndex = waypointNowIndex;
                const mH = (m && m.hourly) ? m.hourly : null;
                const precipModels = mH ? WeatherEnsemble.extractModelArrays(mH, 'precipitation') : [];
                // Pre-filter sentinel-dead precip arrays (all-zero Open-Meteo out-of-region
                // pattern) so the renormalisation math excludes them as nulls. Mirrors the
                // dashboard consensus path. PERF: uses the early-exit isSentinelDead
                // (boolean-only consumer) instead of checkHealth's full-array pass.
                for (const _m of WeatherEnsemble.models) {
                    if (precipModels[_m] && WeatherEnsemble.isSentinelDead(precipModels[_m])) precipModels[_m] = null;
                }
                // Wetness verdict — current-hour only, matching the dashboard's
                // `hourlyAgreement[0]` instead of a 3-hour rolling average. The rolling
                // average was incompatible with dashboard verdicts: light showers that
                // passed within a half hour were *flagged* by the dashboard but the
                // 3-hour window averaged them out into "STABLE" on the route timeline, so
                // the user saw radar switching from RAIN_LIKELY → STABLE across the same
                // route step. Now both UI surfaces agree on the same metric.
                // We also keep `wetPctShortWindow` for an extra tooltip — short-lived
                // (~2h) post-rain wetness that may show on radar but already be over.
                //
                // PERF-6: use the per-index `weightedWetnessAt` instead of the bulk
                // `weightedWetnessAll`. The window is at most 3 cells, but the bulk
                // API pre-allocated 3 output arrays (Float32Array, Uint8Array, Array(n))
                // per waypoint — for 99 waypoints that was ~300 short-lived typed
                // arrays per timeline render. The per-index API does the same math
                // with zero output allocations.
                const winStart = Math.max(0, baseNowIndex - 1);
                const winEnd = Math.min((mH?.time || p.hourly?.time || []).length || 0, baseNowIndex + 2);
                let currentWetPct = 0, currentModelsReporting = 0;
                let sumShort = 0, cntShort = 0;
                for (let k = winStart; k < winEnd; k++) {
                    const r = WeatherEnsemble.weightedWetnessAt(precipModels, k);
                    if (!r.valid) continue;
                    if (k === baseNowIndex) {
                        currentWetPct = r.pct;
                        currentModelsReporting = r.modelsReporting;
                    }
                    sumShort += r.pct; cntShort++;
                }
                const shortWindowWet = cntShort > 0 ? sumShort / cntShort : 0;
                nodeStats[k] = { baseNowIndex, wetPct: currentWetPct, wetPctShortWindow: shortWindowWet, precipModels, winStart, winEnd, modelsReporting: currentModelsReporting };
            }

            for (let idx = 0; idx < N; idx++) {
                const wp = waypoints[idx];
                const p  = weatherPoints[idx];
                const stats = nodeStats[idx];
                const safeIdx = stats.baseNowIndex;

                // Per-waypoint CURRENT block — this is the live reading at the node's location.
                let code = 0, temp = 0, prec = 0, feels = null, hum = null, wd = null, ws = null, isDay = 1;
                if (p.current) {
                    code = p.current.weather_code ?? 0;
                    temp = Math.round(p.current.temperature_2m ?? 0);
                    prec = p.current.precipitation || 0;
                    feels = (p.current.apparent_temperature != null) ? Math.round(p.current.apparent_temperature) : null;
                    hum = p.current.relative_humidity_2m ?? null;
                    wd  = p.current.wind_direction_10m != null ? p.current.wind_direction_10m : null;
                    ws  = p.current.wind_speed_10m != null ? Math.round(p.current.wind_speed_10m) : null;
                    isDay = (p.current.is_day != null) ? p.current.is_day : 1;
                } else if (p.hourly) {
                    // Fallback (older API responses, or current block missing): use hour-0.
                    code = p.hourly.weather_code[safeIdx]; temp = Math.round(p.hourly.temperature_2m[safeIdx]); prec = p.hourly.precipitation[safeIdx] || 0;
                }
                // UV not available in `current` — read the hour bracketing "now".
                const uv = p.hourly ? ((p.hourly.uv_index && p.hourly.uv_index[safeIdx]) || 0).toFixed(1) : '0.0';

                let icon = WMO_ICONS[code] || 'fa-cloud';
                if (isDay === 0) icon = icon.replace('sun', 'moon');

                // Granular observation: LIGHT DRIZZLE (51) vs HEAVY RAIN (65) now distinct.
                // Precip-gated (measurable precip >=0.1 mm) so a false-positive drizzle
                // at 0.0 mm with 32% agreement no longer forces RAIN_NOW (100%) — it
                // stays ensemble-driven. Route-node analogue of the dashboard's wmoDetail
                // override. When active precip is observed, status becomes the granular
                // WMO label (LIGHT DRIZZLE etc.) and rainProb locks to 100 for the chip.
                const _nodeCurr = { precipitation: prec, rain: prec, showers: prec, snowfall: prec, weather_code: code };
                const _nodeWmo = getWmoStatus(code, _nodeCurr);
                const isRainingNowNode = !!(_nodeWmo && _nodeWmo.isPrecip);
                // PER-NODE RADAR (1.13.0) — tier-0 on the node verdict: a radar echo
                // at the node is a measurement and outranks the model vote, same
                // doctrine as the pin. Keyed by rounded lat/lon so alignment
                // survives any waypoint ordering. Transparent = no vote (missing
                // radar never claims a node is dry).
                const _radarKey = (typeof wp.lat === 'number' && typeof wp.lon === 'number')
                    ? Math.round(wp.lat * 10000) + ',' + Math.round(wp.lon * 10000) : null;
                const _nodeRadar = (_radarKey && state.routeNodesRadar && state.routeNodesRadar.map)
                    ? (state.routeNodesRadar.map.get ? state.routeNodesRadar.map.get(_radarKey) : state.routeNodesRadar.map[_radarKey]) : null;
                // 1.16.4: freshness-gate the tier-0 paint. The stored sample map
                // carried no age bound, so a RainViewer catalog outage kept
                // painting "WET NOW · RADAR" from arbitrarily old frames while
                // the pin's own verdict honestly abstained ("Radar stale —
                // abstained") — two radar surfaces contradicting each other.
                // Mirror the pin's bounds exactly: frame ≤15 min, sample
                // commit ≤30 min.
                const _rrFresh = !!(state.routeNodesRadar && typeof state.routeNodesRadar.frameTime === 'number' &&
                    (Date.now() - state.routeNodesRadar.frameTime * 1000) < 15 * 60 * 1000 &&
                    (typeof state.routeNodesRadar.ts === 'number' ? (Date.now() - state.routeNodesRadar.ts) < 30 * 60 * 1000 : true));
                const isWetNowByRadar = !!(_nodeRadar && _nodeRadar.cls && _rrFresh);
                const status   = (isRainingNowNode || isWetNowByRadar) ? 'RAIN_NOW' : WeatherEnsemble.classifyWetness(stats.wetPct);
                const rainProb = (isRainingNowNode || isWetNowByRadar) ? 100 : stats.wetPct;
                const isWet    = isRainingNowNode || isWetNowByRadar || status !== 'STABLE';
                // Keep granular label for node subtitle (e.g. "LIGHT DRIZZLE" vs generic NOW).
                // Radar-sourced wetness is source-labelled (measurement, not model vote)
                // with the intensity estimate so the driver reads HOW wet the segment is.
                const nodePrecipLabel = isWetNowByRadar
                    ? ('WET NOW · RADAR' + (_nodeRadar.mmh ? ' ~' + fmtRadarMmh(_nodeRadar.mmh) + 'mm/h' : ''))
                    : (isRainingNowNode ? _nodeWmo.label : null);

                // 1.16.6 (A4): RAIN_LIKELY previously rendered BLUE in this bottom
                // status row while the top block of the SAME chip rendered RED —
                // two severity colors for one verdict on one card. The main card
                // paints RAIN_LIKELY red (alert tier, sonar ≥75%); the chip now
                // agrees. NOW vs LIKELY stays distinguished by the label text +
                // icon, as RAIN_NOW vs RAIN_LIKELY already are in the top block.
                const pathColor = status === 'RAIN_NOW'       ? 'text-brand-red font-black drop-shadow-md'
                                : status === 'RAIN_LIKELY'    ? 'text-brand-red font-black drop-shadow-md'
                                : status === 'RAIN_POSSIBLE'  ? 'text-brand-warning font-black drop-shadow-md'
                                :                               'text-brand-success drop-shadow-md';
                const pathIcon  = status === 'RAIN_NOW'       ? 'fa-cloud-showers-heavy'
                                : status === 'RAIN_LIKELY'    ? 'fa-water'
                                : status === 'RAIN_POSSIBLE'  ? 'fa-cloud-rain'
                                :                               'fa-road';
                const uvColor = +uv >= 8 ? 'text-brand-red font-black drop-shadow-md' : (+uv >= 5 ? 'text-brand-orange drop-shadow-md' : 'text-brand-purple drop-shadow-md');

                let bgClass = "bg-surface-800", textClass = "text-gray-400", iconClass = "text-gray-300", borderLeft = "border-surface-600";
                let displayPrimary = "", displayLabel = "", titleBadge = "", glow = "";
                let extraMeta = "";

                if (wp.type === 'upcoming') {
                    borderLeft = "border-brand-teal";
                    displayPrimary = `N-${wp.id}`;
                    displayLabel   = `<span id="node-dist-${wp.id}">${wp.distKm} KM</span>`;
                    // 1.16.7: the teal LIVE•NOW badge now marks ONLY the nearest
                    // upcoming node — every card previously carried an identical
                    // gray badge (dozens per timeline), which diluted the "live"
                    // meaning and added a badge row of noise per card. The node id
                    // (right column) already identifies the others.
                    if (idx === 1 || (idx === 0 && !state.autoCoords)) {
                        titleBadge = `<span class="bg-brand-teal text-black text-[10px] font-black px-2 py-0.5 rounded-sm uppercase tracking-widest mb-1 self-start"><i class="fa-solid fa-broadcast-tower mr-1"></i>LIVE • NOW</span>`;
                        glow = "ring-1 ring-brand-teal/30 shadow-[0_0_20px_rgba(20,184,166,0.15)] scale-[1.01]";
                    }
                    if (status === 'RAIN_NOW') {
                        const isWarn = _nodeWmo && _nodeWmo.tone === 'warning' && !_nodeWmo.isTrace;
                        const isTraceNode = _nodeWmo && _nodeWmo.isTrace;
                        if (isTraceNode) { bgClass = "bg-brand-warning/10"; textClass = "text-brand-warning"; iconClass = "text-brand-warning"; borderLeft = "border-brand-warning/50"; }
                        else if (isWarn) { bgClass = "bg-brand-warning/20"; textClass = "text-brand-warning"; iconClass = "text-brand-warning"; borderLeft = "border-brand-warning"; }
                        else { bgClass = "bg-brand-red/10"; textClass = "text-brand-red"; iconClass = "text-brand-red"; borderLeft = "border-brand-red"; }
                    } else if (status === 'RAIN_LIKELY') {
                        bgClass = "bg-brand-red/10"; textClass = "text-brand-red"; iconClass = "text-brand-red"; borderLeft = "border-brand-red";
                    } else if (status === 'RAIN_POSSIBLE') {
                        bgClass = "bg-brand-warning/10"; textClass = "text-brand-warning"; iconClass = "text-brand-warning"; borderLeft = "border-brand-warning";
                    }
                    // Extra meta strip for upcoming nodes — feels-like / humidity / wind.
                    const feelsStr = (feels != null) ? `Feels ${feels}°` : '';
                    const humStr   = (hum != null) ? `${hum}% RH` : '';
                    const windStr  = (ws != null && wd != null) ? `${ws}km/h ${getWindDirection(wd)}` : '';
                    const parts = [feelsStr, humStr, windStr].filter(Boolean);
                    if (parts.length > 0) {
                        extraMeta = `<div class="text-[10px] font-mono font-bold text-gray-400 uppercase tracking-widest mt-1">${parts.join('  ·  ')}</div>`;
                    }
                } else if (wp.type === 'current') {
                    bgClass = "bg-brand-blue/10"; borderLeft = "border-brand-blue";
                    titleBadge = `<span class="bg-brand-blue text-black text-[10px] font-black px-2 py-0.5 rounded-sm uppercase tracking-widest mb-1 self-start"><i class="fa-solid fa-crosshairs"></i> Current Pos</span>`;
                    glow = "ring-2 ring-brand-blue/50 shadow-[0_0_25px_rgba(59,130,246,0.25)] scale-[1.02]";
                    iconClass = "text-brand-blue"; textClass = "text-brand-blue";
                    displayPrimary = "LIVE"; displayLabel = "POS";
                    const feelsStr = (feels != null) ? `Feels ${feels}°` : '';
                    const humStr   = (hum != null) ? `${hum}% RH` : '';
                    const windStr  = (ws != null && wd != null) ? `${ws}km/h ${getWindDirection(wd)}` : '';
                    const parts = [feelsStr, humStr, windStr].filter(Boolean);
                    if (parts.length > 0) {
                        extraMeta = `<div class="text-[10px] font-mono font-bold text-gray-400 uppercase tracking-widest mt-1">${parts.join('  ·  ')}</div>`;
                    }
                }

                htmlBuffer += `
                    <div class="w-full ${bgClass} border-l-[8px] ${borderLeft} rounded-r-2xl rounded-l-md shadow-xl ${glow} z-10 p-4 flex flex-col justify-between gap-4 relative shrink-0">
                        <div class="flex items-start justify-between w-full gap-3">
                            <div class="flex items-center gap-3 shrink-0">
                                <div class="w-16 h-16 md:w-[72px] md:h-[72px] rounded-full bg-surface-900 flex items-center justify-center border-2 border-surface-700 shrink-0 shadow-inner">
                                    <i class="fa-solid ${icon} ${iconClass} text-3xl"></i>
                                </div>
                                <div class="flex flex-col text-left">
                                    ${titleBadge}
                                    <div class="flex items-baseline gap-2 mt-1">
                                        <span class="text-4xl font-black text-white font-mono leading-none">${temp}°</span>
                                        <span class="text-lg font-black ${textClass} uppercase tracking-tighter">
                                            ${prec > 0 ? `<i class="fa-solid fa-droplet"></i> ${prec}mm` : 'CLEAR'}
                                        </span>
                                    </div>
                                    ${extraMeta}
                                </div>
                            </div>
                            <div class="text-right flex flex-col items-end justify-start shrink-0 pt-1">
                                <span class="text-xl md:text-2xl font-black uppercase tracking-widest text-white whitespace-nowrap">${displayPrimary}</span>
                                <span class="text-xs font-black uppercase tracking-widest text-gray-400 mt-1">${displayLabel}</span>
                            </div>
                        </div>
                        <div class="w-full flex items-center justify-between text-sm md:text-base font-mono font-black uppercase tracking-widest pt-3 border-t border-surface-700/50">
                            <span class="${pathColor} flex items-center gap-2"><i class="fa-solid ${pathIcon} text-lg opacity-90"></i> <span>${status === 'RAIN_NOW' ? (nodePrecipLabel || 'NOW') : (status === 'RAIN_LIKELY' ? 'WET' : (status === 'RAIN_POSSIBLE' ? 'DAMP' : 'DRY'))}</span></span>
                            <span class="${isWet ? 'text-brand-blue font-black drop-shadow-md' : 'text-white drop-shadow-md'} flex items-center gap-2"><i class="fa-solid fa-cloud-rain text-lg opacity-90"></i> ${Math.round(rainProb)}%</span>
                            <span class="${uvColor} flex items-center gap-2"><i class="fa-solid fa-sun text-lg opacity-90"></i> UV ${uv}</span>
                        </div>
                    </div>
                `;
            }

            htmlBuffer += '</div>';
            updateHTML(DOM.timelineContainer, htmlBuffer);
            // FIX-1.4.1 (B6): updateHTML rebuilds the timeline DOM whenever the
            // buffer differs; nodeRefs cached in processNodes (getElementById at
            // construction) then point at DETACHED spans and every subsequent
            // updateText writes to dead nodes — distance labels freeze on screen
            // while the cursor keeps advancing. Re-link by id after any rebuild.
            // Same ids exist in the originalRouteNodes clone, so a single pass
            // over routeNodes covers both arrays.
            if (state.routeNodes) {
                for (const _rn of state.routeNodes) {
                    _rn.nodeRef = document.getElementById(`node-dist-${_rn.id}`) || null;
                }
            }
            if (scrollPos > 0) {
                // Defer the scrollTop write so the browser has a full frame to parse
                // the new innerHTML before we force a synchronous layout read.
                requestAnimationFrame(() => {
                    const newScrollTrack = document.getElementById('timeline-scroll-track');
                    if (newScrollTrack) newScrollTrack.scrollTop = scrollPos;
                });
            }
            // Restore default weights so the dashboard consensus (which does not
            // call setActiveWeights before every render) starts from a clean slate.
            WeatherEnsemble.restoreWeights();
        }

