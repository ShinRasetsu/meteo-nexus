        // --- RADAR MAP OVERLAY (1.12.0) — "see the rain on the actual map" ---
        // The same RainViewer frames rendered as a Leaflet tile layer so the
        // driver sees precipitation cells ahead on the road, not just a verdict
        // number. WORLD-LOCKED by construction (it lives INSIDE #hud-map, so it
        // rotates with the map in Drive Mode — rain cells are geography).
        // Frame-swapped every refresh (frames are 10-min); toggled by the
        // cloud-rain chip in the map button stack; preference persisted.
        let _radarOverlayLayer = null;
        let _radarOverlayFramePath = null;
        function refreshRadarOverlay() {
            try {
                // 1.17.8: keep the explicit status honest on every path
                // (toggle, boot restore, post-fetch frame swap).
                syncRadarStatus();
                if (!state.mapObj) return;
                if (!state.radarOverlayOn) {
                    if (_radarOverlayLayer) { state.mapObj.removeLayer(_radarOverlayLayer); _radarOverlayLayer = null; _radarOverlayFramePath = null; }
                    return;
                }
                const frames = (_radarFramesCache && _radarFramesCache.json && _radarFramesCache.json.radar &&
                    Array.isArray(_radarFramesCache.json.radar.past)) ? _radarFramesCache.json.radar.past : null;
                if (!frames || !frames.length) return;
                const frame = frames[frames.length - 1];
                if (_radarOverlayLayer && _radarOverlayFramePath === frame.path) return;
                if (_radarOverlayLayer) {
                    // 1.13.2 perf: setUrl reuses the layer instance (prunes +
                    // reloads tiles) instead of removeLayer → new L.tileLayer,
                    // which re-wired listeners and blanked the overlay for a
                    // fetch beat every 10-min frame swap.
                    _radarOverlayLayer.setUrl(`${CONFIG.radarTileHost}${frame.path}/256/{z}/{x}/{y}/2/1_1.png`);
                } else {
                    _radarOverlayLayer = L.tileLayer(`${CONFIG.radarTileHost}${frame.path}/256/{z}/{x}/{y}/2/1_1.png`, {
                        opacity: 0.55,
                        maxNativeZoom: 7,   // docs max — Leaflet upscales beyond without new fetches
                        maxZoom: 22,
                        zIndex: 350,       // above the base OSM layer, below marker panes (600+)
                        className: 'radar-overlay'
                    }).addTo(state.mapObj);
                }
                _radarOverlayFramePath = frame.path;
            } catch (e) { console.debug('[radar] overlay refresh failed:', e && e.message); }
        }
        window.radarOverlayToggle = function() {
            state.radarOverlayOn = !state.radarOverlayOn;
            try { localforage.setItem('radar_overlay_on', state.radarOverlayOn).catch(() => {}); } catch (_) { /* best-effort */ }
            if (DOM.radarOverlayBtn) {
                updateClass(DOM.radarOverlayBtn, state.radarOverlayOn
                    ? "tap-48 bg-surface-800 border-2 border-brand-blue text-brand-blue w-11 h-11 rounded-full flex items-center justify-center transition-all shadow-[0_0_12px_rgba(59,130,246,0.45)]"
                    : "tap-48 bg-surface-800 border-2 border-surface-700 text-gray-400 hover:text-brand-blue hover:border-brand-blue w-11 h-11 rounded-full flex items-center justify-center transition-all shadow-sm");
            }
            syncRadarLegend();
            refreshRadarOverlay();
        };

        // Air Quality: US AQI + PM2.5 + ozone → telemetry sub-line. Null-safe:
        // uncovered regions, failed fetch, and old caches all render '--'.
        function publishAirQuality(dAQ) {
            const c = dAQ && dAQ.current ? dAQ.current : null;
            const aqi = c && typeof c.us_aqi === 'number' ? Math.round(c.us_aqi) : null;
            const pm = c && typeof c.pm2_5 === 'number' ? c.pm2_5 : null;
            const pm10 = c && typeof c.pm10 === 'number' ? c.pm10 : null;
            const o3 = c && typeof c.ozone === 'number' ? c.ozone : null;
            window.__METEO_CORE_STATE.aq = (aqi === null && pm === null && pm10 === null && o3 === null) ? null : { aqi, pm25: pm, pm10, o3 };
            if (!DOM.metricAq) return;
            if (aqi === null) {
                updateClass(DOM.metricAq, 'text-[10px] font-mono font-bold uppercase tracking-widest text-gray-400');
                updateText(DOM.metricAq, 'AQI --');
                DOM.metricAq.title = 'Air quality unavailable for this area';
                return;
            }
            // 1.16.6 (B5): full US-EPA band names (151+/201+/301+ previously all
            // collapsed to "UNHEALTHY") + a tone color on the line — an AQI 250
            // used to read the same as AQI 55's neighbor tier, in static gray.
            const band = aqi <= 50 ? 'GOOD' : aqi <= 100 ? 'MODERATE' : aqi <= 150 ? 'UNHEALTHY (SG)' : aqi <= 200 ? 'UNHEALTHY' : aqi <= 300 ? 'VERY UNHEALTHY' : 'HAZARDOUS';
            const bandCls = aqi <= 50 ? 'text-brand-success'
                          : aqi <= 100 ? 'text-brand-warning'
                          : aqi <= 150 ? 'text-brand-orange'
                          : 'text-brand-red';
            updateClass(DOM.metricAq, `text-[10px] font-mono font-bold uppercase tracking-widest ${bandCls}`);
            updateText(DOM.metricAq, `AQI ${aqi} ${band} · PM2.5 ${pm !== null ? pm.toFixed(0) : '--'} · PM10 ${pm10 !== null ? pm10.toFixed(0) : '--'}`);
            DOM.metricAq.title = `US AQI ${aqi} (${band}) · O3 ${o3 !== null ? o3.toFixed(0) : '--'} µg/m³ — CAMS via Open-Meteo`;
        }

        // Marine: wave height/dir/period + swell + current + SST → sea-state
        // row, shown ONLY when the ocean model reports (null over land and
        // on failed fetch → row stays hidden, never a lying '--').
        // NOTE: marine hourly.time is ISO8601 even with timeformat=unixtime
        // (verified live), so the unix binary-search helper does NOT apply —
        // a tiny ascending scan finds the now-index (≤168 iterations at
        // fetch cadence, negligible).
        function publishMarine(dMarine) {
            const h = dMarine && dMarine.hourly ? dMarine.hourly : null;
            // Location-UTC offset carried on the split (marine responses
            // include utc_offset_seconds). ISO cells without a zone suffix
            // parse as DEVICE-local — without this a traveler whose phone TZ
            // differs from the viewed coast picks the wrong hourly cell.
            // Falls back to the old device-local parse when absent (old
            // caches), plus raw unixtime numbers if the shape ever changes.
            const _mOff = (dMarine && typeof dMarine.utc_offset_seconds === 'number') ? dMarine.utc_offset_seconds : null;
            const _offStr = (() => {
                if (_mOff === null) return '';
                const s = _mOff < 0 ? '-' : '+', a = Math.abs(_mOff);
                return s + String(Math.floor(a / 3600)).padStart(2, '0') + ':' + String(Math.floor((a % 3600) / 60)).padStart(2, '0');
            })();
            const _mTime = (v) => (typeof v === 'number' && Number.isFinite(v)) ? v * 1000 : Date.parse(String(v) + _offStr);
            let m = null;
            if (h && Array.isArray(h.time) && h.time.length > 0) {
                const nowMs = Date.now();
                let idx = 0;
                for (let k = 0; k < h.time.length; k++) {
                    const t = _mTime(h.time[k]);
                    if (!Number.isFinite(t) || t > nowMs) break;
                    idx = k;
                }
                const num = (arr) => (Array.isArray(arr) && typeof arr[idx] === 'number') ? arr[idx] : null;
                const wv = num(h.wave_height);
                if (wv !== null) {
                    m = {
                        h: wv, dir: num(h.wave_direction), period: num(h.wave_period),
                        swellH: num(h.swell_wave_height), swellDir: num(h.swell_wave_direction),
                        curr: num(h.ocean_current_velocity), sst: num(h.sea_surface_temperature)
                    };
                }
            }
            window.__METEO_CORE_STATE.marine = m;
            if (DOM.secSea) {
                DOM.secSea.classList.toggle('hidden', m === null);
                DOM.secSea.classList.toggle('flex', m !== null);
            }
            if (DOM.metricSea) {
                if (!m) { updateText(DOM.metricSea, '--'); return; }
                const seg = [];
                seg.push(`${m.h.toFixed(1)}m @ ${m.period !== null ? m.period.toFixed(0) + 's' : '--'} ${m.dir !== null ? getWindDirection(m.dir) : '--'}`);
                if (m.swellH !== null) seg.push(`swell ${m.swellH.toFixed(1)}m${m.swellDir !== null ? ' ' + getWindDirection(m.swellDir) : ''}`);
                if (m.curr !== null) seg.push(`cur ${m.curr.toFixed(1)} km/h`);
                if (m.sst !== null) seg.push(`SST ${m.sst.toFixed(1)}°`);
                updateText(DOM.metricSea, seg.join(' · '));
            }
        }

        // Elevation: batch heights for the active route → min/max/ascent.
        // Route-gated (NOT telemetry-gated): keyed by route signature so
        // re-renders don't refetch. Null-safe: the timeline renders fine
        // without the strip.
        async function fetchRouteElevation() {
            try {
                const nodes = state.routeNodes;
                if (!nodes || nodes.length < 2) { state.routeElev = null; return; }
                const first = nodes[0], last = nodes[nodes.length - 1];
                const lonOf = (n) => (n.lon !== undefined ? n.lon : n.lng);
                const mid = nodes[Math.floor(nodes.length / 2)];
                const sig = nodes.length + ':' + first.lat.toFixed(3) + ',' + lonOf(first).toFixed(3) + ':' + last.lat.toFixed(3) + ',' + lonOf(last).toFixed(3) + ':' + mid.lat.toFixed(3) + ',' + lonOf(mid).toFixed(3);
                if (sig === state._lastElevSig) return;
                // FIX: Open-Meteo elevation caps at 100 coordinates per call;
                // Math.floor(N/100) sent ALL N coords for N=101..199 (and 125+
                // for N=250 etc.) → HTTP 400 → fetchSiblingJSON → null → the
                // strip silently died on exactly the long routes it exists
                // for. ceil(N/99) keeps sampled ≤ 99 so the tail append can
                // never push past 100. Tail-inclusion is INDEX-based (the
                // value compare skipped a true tail whose lat coincidentally
                // equaled the previous sample).
                const step = Math.max(1, Math.ceil(nodes.length / 99));
                const lats = [], lons = [];
                let lastSampledIdx = -1;
                for (let k = 0; k < nodes.length; k += step) { lats.push(nodes[k].lat); lons.push(lonOf(nodes[k])); lastSampledIdx = k; }
                const ln = nodes[nodes.length - 1];
                if (lastSampledIdx !== nodes.length - 1) { lats.push(ln.lat); lons.push(lonOf(ln)); }
                const j = await fetchSiblingJSON('elev', `${CONFIG.elevApi}?latitude=${lats.join(',')}&longitude=${lons.join(',')}`);
                // 1.14.1: route-identity gate (the commitRouteRadarSample
                // pattern) — a multi-second elevation fetch for a route that
                // was swapped mid-flight must not commit the OLD profile (+
                // its sig) over the new route's fresher result.
                if (state.routeNodes !== nodes) return;
                const arr = (j && Array.isArray(j.elevation) ? j.elevation : []).filter(v => typeof v === 'number');
                if (!arr.length) { state.routeElev = null; return; }
                // FIX: _lastElevSig was stamped BEFORE the fetch — a failed
                // (capped/over-limit) request permanently suppressed retries
                // for the whole route. Stamp only on a usable result.
                state._lastElevSig = sig;
                let mn = Infinity, mx = -Infinity, gain = 0, loss = 0;
                for (let k = 0; k < arr.length; k++) {
                    if (arr[k] < mn) mn = arr[k];
                    if (arr[k] > mx) mx = arr[k];
                    if (k > 0 && arr[k] > arr[k - 1]) gain += arr[k] - arr[k - 1];
                    // 1.16.6 (B7): descent total — the strip's ▼ previously showed
                    // the route MINIMUM elevation formatted exactly like a descent
                    // figure next to ▲max. Both directions now carry true summed
                    // deltas (same sampled basis as gain).
                    if (k > 0 && arr[k] < arr[k - 1]) loss += arr[k - 1] - arr[k];
                }
                // Keep a downsampled profile (≈50 pts) for the timeline
                // sparkline — the full array is fetch-rate transient, the
                // profile survives on state for re-renders.
                const prof = [];
                const pStep = Math.max(1, Math.floor(arr.length / 48));
                let profLastIdx = -1;
                for (let k = 0; k < arr.length; k += pStep) { prof.push(Math.round(arr[k])); profLastIdx = k; }
                // Index-based tail inclusion (was a VALUE compare — a tail whose
                // elevation equalled the previous sample got silently dropped).
                if (profLastIdx !== arr.length - 1) prof.push(Math.round(arr[arr.length - 1]));
                state.routeElev = { min: Math.round(mn), max: Math.round(mx), gain: Math.round(gain), loss: Math.round(loss), profile: prof };
                window.__METEO_CORE_STATE.routeElev = state.routeElev;
            } catch (e) { console.debug('[sibling:elev] failed:', e && e.message); state.routeElev = null; }
        }

