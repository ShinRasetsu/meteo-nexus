        // --- FUEL MANAGER ---
        // PERF: single-flight latch for Overpass fallback fetches — findAllAlongRoute
        // fires on every fix while the route fuel panel is open; without a latch, a
        // route through 15 sampled nodes hammered the public Overpass mirror with
        // concurrent identical queries (same cacheKey) on every position update.
        // Concurrent identical requests now share one in-flight promise instead.
        const _overpassInFlight = new Map();
        const FuelManager = {
            storageKey: 'meteo_fuel_prefs',
            // 1.17.0: ev/h2 became HARD filters (user decision). Defaults are
            // FALSE so a normal search stays broad — with ev:true the default
            // Shell search collapsed 27 stations to 1 (only EV-capable ones).
            memoryConfig: { brand: 'Shell', variant: 'V-Power Racing', avoidTolls: false, avoidHighways: false, avoidFerries: false, amenities: [], openingMode: 'all', useLocalData: true, ev: false, h2: false },
            _isInitialized: false,
            getConfig: function() { return this.memoryConfig; },
            loadConfig: async function() {
                try {
                    if (isCloudActive && state.userAuth && firestoreOps) {
                        const docRef = firestoreOps.doc(db, 'artifacts', appId, 'users', state.userAuth.uid, 'settings', 'fuel_prefs');
                        const docSnap = await firestoreOps.getDoc(docRef);
                        if (docSnap.exists()) { this.memoryConfig = { ...this.memoryConfig, ...docSnap.data() }; return; }
                    }
                    const stored = await localforage.getItem(this.storageKey);
                    if (stored) this.memoryConfig = { ...this.memoryConfig, ...stored };
                } catch (e) { console.warn("Storage fetch failed. Using hard defaults.", e); }
            },
            saveConfig: async function(conf) {
                this.memoryConfig = conf;
                try {
                    if (isCloudActive && state.userAuth && firestoreOps) {
                        const docRef = firestoreOps.doc(db, 'artifacts', appId, 'users', state.userAuth.uid, 'settings', 'fuel_prefs');
                        await firestoreOps.setDoc(docRef, conf, { merge: true });
                    }
                    await localforage.setItem(this.storageKey, conf);
                    updateText(DOM.statusEl, "FUEL CONFIG SAVED");
                    updateClass(DOM.statusEl, "text-xs md:text-sm font-bold text-brand-orange uppercase tracking-widest bg-brand-orange/10 px-2 py-1 md:px-3 md:py-1.5 rounded-lg border-2 border-brand-orange/50 whitespace-nowrap");
                } catch(e) { console.error("Config save failed", e); }
            },
            findAllAlongRoute: async function(lat, lon, routeNodes) {
                const conf = this.getConfig();
                if (conf.useLocalData) {
                    try {
                        const mod = await getFuelStationsModule();
                        let upcoming = [];
                        for (let i = 0; i < routeNodes.length; i++) { if (!routeNodes[i].passed) upcoming.push(routeNodes[i]); }
                        if (upcoming.length === 0) return await this.findAllNearest(lat, lon);
                        let sampled = [], step = Math.max(1, Math.floor(upcoming.length / 15));
                        for(let i=0; i<upcoming.length; i+=step) sampled.push(upcoming[i]);
                        if(sampled[sampled.length-1] !== upcoming[upcoming.length-1]) sampled.push(upcoming[upcoming.length-1]);
                        
                        // Parallel search at all sampled points (much faster than sequential)
                        const searchPromises = sampled.map(node => mod.SearchEngine.findNearby({
                            lat: node.lat,
                            lon: node.lon,
                            brand: conf.brand,
                            variant: conf.variant,
                            amenities: [...(conf.amenities || []), ...(conf.ev ? ['ev'] : []), ...(conf.h2 ? ['hydrogen'] : [])],
                            openingMode: conf.openingMode || 'all',
                            radiusKm: 3.5
                        }));
                        const results = await Promise.all(searchPromises);

                        // FIX: findNearby swallows StationLoader.load failures
                        // into a success-shaped { stations: [], error } result —
                        // brands with NO local dataset (8 of 10 catalog brands)
                        // rendered "NO … DETECTED" under a LOCAL badge while
                        // Overpass sat reachable. Treat an all-errors sweep as
                        // a load failure and take the fallback below.
                        if (results.length && results.every(r => r.error)) throw new Error(`Local dataset unavailable: ${results[0].error}`);

                        // Merge and deduplicate results
                        const allStations = new Map();
                        for (const result of results) {
                            result.stations.forEach(s => {
                                if (!allStations.has(s.id) || s.dist < allStations.get(s.id).dist) {
                                    allStations.set(s.id, s);
                                }
                            });
                        }
                        const stations = Array.from(allStations.values()).sort((a,b) => a.dist - b.dist);
                        return { stations, isStrict: false, source: 'local' };
                    } catch (e) {
                        console.warn('[FuelManager] Local search failed, falling back to Overpass:', e);
                    }
                }
                // Fallback to Overpass
                let upcoming = [];
                for (let i = 0; i < routeNodes.length; i++) { if (!routeNodes[i].passed) upcoming.push(routeNodes[i]); }
                if (upcoming.length === 0) return await this.findAllNearest(lat, lon);
                let sampled = [], step = Math.max(1, Math.floor(upcoming.length / 15));
                for(let i=0; i<upcoming.length; i+=step) sampled.push(upcoming[i]);
                if(sampled[sampled.length-1] !== upcoming[upcoming.length-1]) sampled.push(upcoming[upcoming.length-1]);
                // FIX: variant in the key — the cached payload embeds the
                // strict `isExact` filter for the REQUESTED variant (reqOsmTag);
                // switching variant within the 1h TTL used to silently serve
                // the previous variant's list.
                // 1.17.13 (lifecycle sweep): endpoints alone collided for any two
                // roads inside the same ~1.1 km cell (a pitstop detour kept the
                // same first/last sample and served the pre-detour list for the
                // whole TTL). Midpoint + node count make the key route-specific
                // (the route_intel_ precedent).
                const _midSample = sampled[Math.floor(sampled.length / 2)];
                const cacheKey = `fuel_route_all_${conf.brand}_${conf.variant || ''}_${sampled[0].lat.toFixed(2)}_${sampled[0].lon.toFixed(2)}_${_midSample.lat.toFixed(3)}_${_midSample.lon.toFixed(3)}_${sampled[sampled.length - 1].lat.toFixed(2)}_${sampled[sampled.length - 1].lon.toFixed(2)}_${sampled.length}`;
                try { const cached = await localforage.getItem(cacheKey); if (cached && (Date.now() - cached.timestamp < 3600000)) return cached.data; } catch(e) { console.debug('fuel findAllAlong cache read failed (intentional silencer):', e && e.message); }
                let queryParts = [];
                sampled.forEach(node => {
                    queryParts.push(`node["amenity"="fuel"]["brand"~"${conf.brand}",i](around:3500,${node.lat},${node.lon});`);
                    queryParts.push(`way["amenity"="fuel"]["brand"~"${conf.brand}",i](around:3500,${node.lat},${node.lon});`);
                });
                const query = `[out:json][timeout:25];(${queryParts.join('')});out center;`;
                const url = `https://overpass-api.de/api/interpreter?data=${encodeURIComponent(query)}`;
                try {
                    // Single-flight: identical concurrent queries (same cacheKey)
                    // share one fetch+worker pass instead of N overlapping ones.
                    let inFlight = _overpassInFlight.get(cacheKey);
                    if (!inFlight) {
                        inFlight = (async () => {
                            const res = await fetchWithRetry(url, { timeout: 25000 }, 2, 500);
                            const data = await res.json();
                            const processedData = await workerTask('PROCESS_OVERPASS', { data, lat, lon, targetBrand: conf.brand, targetVariant: conf.variant, reqOsmTag: VARIANT_OSM_MAP[conf.variant] || null });
                            // FIX-1.4.1 (B7): a setItem rejection (quota, handler crash)
                            // must not discard a successful Overpass query — previously
                            // the throw rejected the single-flight promise and the
                            // caller's catch returned {stations: [], isStrict: false},
                            // blanking the fuel list despite fresh data in hand.
                            try { await localforage.setItem(cacheKey, { data: processedData, timestamp: Date.now() }); }
                            catch (e) { console.warn('[FuelManager] cache persist failed (ignored, results returned):', e && e.message); }
                            return processedData;
                        })().finally(() => { _overpassInFlight.delete(cacheKey); });
                        _overpassInFlight.set(cacheKey, inFlight);
                    }
                    return await inFlight;
                } catch(e) {
                    console.warn('[FuelManager] Overpass route search failed:', e && e.message);
                    return { stations: [], isStrict: false };
                }
            },
            findAllNearest: async function(lat, lon) {
                const conf = this.getConfig();
                if (conf.useLocalData) {
                    try {
                        const mod = await getFuelStationsModule();
                        const result = await mod.SearchEngine.findNearby({
                            lat,
                            lon,
                            brand: conf.brand,
                            variant: conf.variant,
                            amenities: [...(conf.amenities || []), ...(conf.ev ? ['ev'] : []), ...(conf.h2 ? ['hydrogen'] : [])],
                            openingMode: conf.openingMode || 'all',
                            radiusKm: 20
                        });
                        // FIX: same swallow as findAllAlongRoute — a load
                        // failure arrives success-shaped ({ error }), so
                        // rethrow it INTO this try's catch → Overpass fallback.
                        if (result.error) throw new Error(`Local dataset unavailable: ${result.error}`);
                        return { stations: result.stations, isStrict: false, source: 'local' };
                    } catch (e) {
                        console.warn('[FuelManager] Local search failed, falling back to Overpass:', e);
                    }
                }
                // Fallback to Overpass
                // 1.17.13: 3-decimal (~110 m) precision - 2 decimals made any two stops
                // within ~1.1 km share a 24 h cache entry.
                const cacheKey = `fuel_nearest_all_${conf.brand}_${conf.variant || ''}_${lat.toFixed(3)}_${lon.toFixed(3)}`;
                try { const cached = await localforage.getItem(cacheKey); if (cached && (Date.now() - cached.timestamp < 86400000)) return cached.data; } catch(e) { console.debug('fuel findAllNearest cache read failed (intentional silencer):', e && e.message); }
                const query = `[out:json][timeout:15];(node["amenity"="fuel"]["brand"~"${conf.brand}",i](around:20000,${lat},${lon});way["amenity"="fuel"]["brand"~"${conf.brand}",i](around:20000,${lat},${lon}););out center;`;
                const url = `https://overpass-api.de/api/interpreter?data=${encodeURIComponent(query)}`;
                try {
                    // Single-flight — see findAllAlongRoute above.
                    let inFlight = _overpassInFlight.get(cacheKey);
                    if (!inFlight) {
                        inFlight = (async () => {
                            const res = await fetchWithRetry(url, { timeout: 15000 }, 2, 500);
                            const data = await res.json();
                            const processedData = await workerTask('PROCESS_OVERPASS', { data, lat, lon, targetBrand: conf.brand, targetVariant: conf.variant, reqOsmTag: VARIANT_OSM_MAP[conf.variant] || null });
                            // FIX-1.4.1 (B7): same pattern as findAllAlongRoute — a cache
                            // persist failure must not blank a valid search result.
                            try { await localforage.setItem(cacheKey, { data: processedData, timestamp: Date.now() }); }
                            catch (e) { console.warn('[FuelManager] cache persist failed (ignored, results returned):', e && e.message); }
                            return processedData;
                        })().finally(() => { _overpassInFlight.delete(cacheKey); });
                        _overpassInFlight.set(cacheKey, inFlight);
                    }
                    return await inFlight;
                } catch(e) {
                    console.warn('[FuelManager] Overpass nearest search failed:', e && e.message);
                    return { stations: [], isStrict: false };
                }
            },
            triggerIntercept: async function() {
                if (!state.autoCoords) {
                    updateText(DOM.statusEl, "NO GPS LOCK FOR FUEL");
                    updateClass(DOM.statusEl, "text-xs md:text-sm font-bold text-brand-red uppercase tracking-widest bg-brand-red/10 px-2 py-1 md:px-3 md:py-1.5 rounded-lg border-2 border-brand-red/50 whitespace-nowrap");
                    return;
                }
                if (!state.mapObj) return;
                // 2026-12-05: one cached module import so the popup can use the
                // SAME open-now engine the filter used — no badge/filter drift.
                // 1.17.13 (lifecycle sweep): the import can reject (offline /
                // corrupt SW copy). The click listener is fire-and-forget, so
                // the rejection was unhandled AND the button silently did
                // nothing. Paint an honest error instead (renderOfflineBrandList
                // precedent).
                let mod;
                try { mod = await getFuelStationsModule(); }
                catch (err) {
                    console.error('Fuel stations module failed to load:', err);
                    updateHTML(DOM.statusEl, `<i class="fa-solid fa-triangle-exclamation mr-2"></i> STATION MODULE UNAVAILABLE — RECONNECT AND RETRY`);
                    updateClass(DOM.statusEl, "text-xs md:text-sm font-bold text-brand-red uppercase tracking-widest bg-brand-red/10 px-2 py-1 md:px-3 md:py-1.5 rounded-lg border-2 border-brand-red/50 whitespace-nowrap");
                    return;
                }
                // FIX: double-tap / route-swap race — two overlapping searches
                // interleaved marker pushes (tap 2 clears, tap 1 resolves late
                // and pushes stale-config results over tap 2's). Generation
                // counter drops every superseded search after its awaits.
                const myGen = (state._fuelSearchGen = (state._fuelSearchGen || 0) + 1);
                updateHTML(DOM.statusEl, `<i class="fa-solid fa-satellite-dish fa-fade mr-2"></i> SCANNING FOR ${this.getConfig().brand}...`);
                updateClass(DOM.statusEl, "text-xs md:text-sm font-bold text-brand-orange uppercase tracking-widest bg-brand-orange/10 px-2 py-1 md:px-3 md:py-1.5 rounded-lg border-2 border-brand-orange/50 animate-pulse whitespace-nowrap");
                let searchNodes = state.originalRouteNodes || state.routeNodes;
                let payload = { stations: [], isStrict: false };
                if (searchNodes && searchNodes.some(n => !n.passed)) {
                    payload = await this.findAllAlongRoute(state.autoCoords.lat, state.autoCoords.lon, searchNodes);
                    if (myGen !== state._fuelSearchGen) return;
                    if (!payload.stations || payload.stations.length === 0) payload = await this.findAllNearest(state.autoCoords.lat, state.autoCoords.lon);
                } else { payload = await this.findAllNearest(state.autoCoords.lat, state.autoCoords.lon); }
                if (myGen !== state._fuelSearchGen) return;
                if (state.fuelMarkers && state.fuelMarkers.length > 0) { if (state.mapObj) state.fuelMarkers.forEach(m => state.mapObj.removeLayer(m)); }
                state.fuelMarkers = [];

                if (payload.stations && payload.stations.length > 0) {
                    // 1.17.2: local catalog results already filter by variant,
                    // amenities and hours — calling them "BRAND MATCH" (an OSM
                    // fallback term) understated what was actually verified.
                    const strictBadgeTxt = payload.source === 'local'
                        ? `<span class="text-brand-success uppercase" title="Exact match from the downloaded Shell/Caltex catalog: fuel variant, amenities and hours all matched"><i class="fa-solid fa-check"></i> CATALOG MATCH</span>`
                        : payload.isStrict
                            ? `<span class="text-brand-success uppercase"><i class="fa-solid fa-check"></i> EXACT FUEL</span>`
                            : `<span class="text-brand-warning uppercase" title="OSM knows the brand but not this exact fuel variant">BRAND MATCH</span>`;
                    const sourceBadge = payload.source === 'local'
                        ? `<span class="text-brand-success uppercase"><i class="fa-solid fa-database mr-1"></i> LOCAL</span>`
                        : `<span class="text-brand-warning uppercase"><i class="fa-solid fa-globe mr-1"></i> OSM</span>`;
                    updateHTML(DOM.statusEl, `<i class="fa-solid fa-gas-pump mr-2"></i> FOUND ${payload.stations.length} ${sanitizeHTML(this.getConfig().brand).toUpperCase()} <span class="hidden md:inline">|</span> <span class="text-[10px] bg-black/40 px-2 py-1 rounded ml-1 tracking-widest">${strictBadgeTxt}</span> <span class="hidden md:inline">|</span> <span class="text-[10px] bg-black/40 px-2 py-1 rounded ml-1 tracking-widest">${sourceBadge}</span>`);
                    updateClass(DOM.statusEl, "text-xs md:text-sm font-bold text-brand-orange uppercase tracking-widest bg-brand-orange/10 px-2 py-1 md:px-3 md:py-1.5 rounded-lg border-2 border-brand-orange/50 whitespace-nowrap flex items-center");

                    payload.stations.forEach((station) => {
                        const marker = L.marker([station.lat, station.lon], {
                            pane: 'uprightPane',
                            icon: L.divIcon({
                                className: 'custom-fuel-icon',
                                html: `<div class="bg-brand-orange text-black border-2 border-black rounded-full w-8 h-8 flex items-center justify-center shadow-[0_0_15px_rgba(245,158,11,0.8)] cursor-pointer hover:scale-110 transition-transform"><i class="fa-solid fa-gas-pump"></i></div>`,
                                iconSize: [32, 32], iconAnchor: [16, 16]
                            }), zIndexOffset: 2000
                        }).addTo(state.mapObj);

                        const popupContent = document.createElement('div');
                        popupContent.className = "p-1";
                        const matchBadgeUI = (payload.source === 'local' || station.strictFilterActive || station.isExact)
                            ? `<span class="text-[9px] bg-brand-success text-black px-2 py-1 rounded font-black uppercase tracking-widest shadow-[0_0_10px_rgba(34,197,94,0.4)]" title="${payload.source === 'local' ? 'Matched from the downloaded station catalog (variant + amenities + hours)' : 'Exact OSM fuel-variant match'}"><i class="fa-solid fa-check-double mr-1"></i> ${payload.source === 'local' ? 'Catalog Match' : 'Exact Match'}</span>`
                            : `<span class="text-[9px] bg-surface-700 text-gray-400 px-2 py-1 rounded font-bold uppercase tracking-widest" title="OSM knows the brand but not this exact fuel variant."><i class="fa-solid fa-circle-info mr-1"></i> Brand Match Only</span>`;
                        // 2026-12-05: surface the station data the local JSON
                        // actually carries — fuels, real hours, amenities,
                        // address. Everything is sanitized before it reaches
                        // innerHTML (the feed is third-party content).
                        const os = mod.getOpenState(station, this.getConfig().brand);
                        const osLabel = sanitizeHTML(os.label);
                        const hoursDetail = (!station.is24_7 && station.hours && station.hours.operating)
                            ? ` <span class="text-gray-400">${sanitizeHTML(String(station.hours.operating).slice(0, 34))}</span>` : '';
                        const fuelList = Array.isArray(station.fuels) ? station.fuels : [];
                        const fuelChips = fuelList.slice(0, 4).map(f =>
                            `<span class="bg-surface-700 px-1 rounded mr-1">${sanitizeHTML(String(f))}</span>`).join('')
                            + (fuelList.length > 4 ? `<span class="text-gray-400">+${fuelList.length - 4}</span>` : '')
                            || '<span class="text-gray-400">Not listed</span>';
                        const amenityNames = Object.entries(station.amenities || {}).filter(([, v]) => v).map(([k]) => k);
                        const amenityText = amenityNames.length
                            ? amenityNames.slice(0, 4).map(a => sanitizeHTML(a)).join(' &bull; ')
                              + (amenityNames.length > 4 ? ` +${amenityNames.length - 4}` : '')
                            : '<span class="text-gray-400">None listed</span>';
                        const addressLine = station.address
                            ? `<div class="truncate" title="${sanitizeAttr(String(station.address))}">${sanitizeHTML(String(station.address))}</div>` : '';
                        popupContent.innerHTML = `
                            <div class="text-center font-sans w-44">
                                <b class="text-brand-orange text-xs uppercase tracking-widest block mb-1 truncate" title="${sanitizeAttr(station.name)}">${sanitizeHTML(station.name)}</b>
                                <div class="text-[10px] text-gray-400 font-mono mb-2">${sanitizeHTML(this.getConfig().variant)} &bull; ${sanitizeHTML(Number(station.dist).toFixed(1))}km</div>
                                <div class="text-left text-[9px] font-mono text-gray-400 mb-2 leading-relaxed space-y-0.5 text-wrap">
                                    <div><span class="uppercase tracking-widest mr-1">Fuels</span>${fuelChips}</div>
                                    <div><span class="uppercase tracking-widest mr-1">Hours</span><span class="${os.open ? 'text-brand-success' : 'text-brand-warning'}">${osLabel}</span>${hoursDetail}</div>
                                    <div><span class="uppercase tracking-widest mr-1">Amenities</span>${amenityText}</div>
                                    ${addressLine}
                                </div>
                                <div class="mb-2">${matchBadgeUI}</div>
                                <div class="flex gap-1.5 mb-2 w-full">
                                    <button aria-label="Official Source Verification" class="verify-official-btn bg-surface-700 text-gray-300 font-bold text-[9px] py-3 rounded uppercase tracking-widest flex-1 hover:bg-surface-600 transition-colors border border-surface-600"><i class="fa-solid fa-globe text-brand-orange mb-0.5 block text-xs"></i>Official</button>
                                    <button aria-label="Google Maps Verification" class="verify-gmaps-btn bg-surface-700 text-gray-300 font-bold text-[9px] py-3 rounded uppercase tracking-widest flex-1 hover:bg-surface-600 transition-colors border border-surface-600"><i class="fa-solid fa-map-location-dot text-brand-blue mb-0.5 block text-xs"></i>GMaps</button>
                                </div>
                                <button aria-label="Route to Pit Stop" class="set-pitstop-btn bg-brand-orange text-black font-black text-[10px] px-3 py-3 rounded-md uppercase tracking-widest shadow-[0_0_10px_rgba(245,158,11,0.4)] w-full hover:bg-orange-400 transition-colors"><i class="fa-solid fa-route mr-1"></i> Route Here</button>
                            </div>
                        `;
                        marker.bindPopup(popupContent, { className: 'custom-popup-dark', offset: [0, -10] });
                        // Bind popup button handlers ONCE at marker creation
                        // (previously re-assigned on every `popupopen` event —
                        // redundant work on each re-open; the buttons were re-
                        // assigned to the SAME closures so the visible behavior
                        // was unchanged but the closure allocation repeated).
                        const btn = popupContent.querySelector('.set-pitstop-btn');
                        if (btn) btn.onclick = () => { marker.closePopup(); this.setPitstopRoute(station); };
                        const offBtn = popupContent.querySelector('.verify-official-btn');
                        if (offBtn) offBtn.onclick = () => { window.open(BRAND_LINKS[this.getConfig().brand] || "https://www.google.com/search?q=" + encodeURIComponent(this.getConfig().brand + " gas station locator"), '_blank', 'noopener,noreferrer'); };
                        const gmapsBtn = popupContent.querySelector('.verify-gmaps-btn');
                        if (gmapsBtn) gmapsBtn.onclick = () => { window.open(`https://www.google.com/maps/search/${encodeURIComponent(station.name)}+Gas+Station/@${station.lat},${station.lon},17z`, '_blank', 'noopener,noreferrer'); };
                        state.fuelMarkers.push(marker);
                    });

                    let boundsCoords = payload.stations.map(s => L.latLng(s.lat, s.lon));
                    boundsCoords.push(L.latLng(state.autoCoords.lat, state.autoCoords.lon));
                    state.mapObj.fitBounds(L.latLngBounds(boundsCoords), { padding: [50, 50], maxZoom: 14, animate: true });
                } else {
                    updateHTML(DOM.statusEl, `<i class="fa-solid fa-triangle-exclamation mr-2"></i> NO ${sanitizeHTML(this.getConfig().brand).toUpperCase()} DETECTED`);
                    updateClass(DOM.statusEl, "text-xs md:text-sm font-bold text-brand-red uppercase tracking-widest bg-brand-red/10 px-2 py-1 md:px-3 md:py-1.5 rounded-lg border-2 border-brand-red/50 whitespace-nowrap");
                }
            },
            setPitstopRoute: function(station) {
                updateHTML(DOM.statusEl, `<i class="fa-solid fa-route fa-fade mr-2"></i> ROUTING TO PITSTOP...`);
                updateClass(DOM.statusEl, "text-xs md:text-sm font-bold text-brand-blue uppercase tracking-widest bg-brand-blue/10 px-2 py-1 md:px-3 md:py-1.5 rounded-lg border-2 border-brand-blue/50 animate-pulse whitespace-nowrap");
                if (state.routeCtrl) {
                    if (state.isFuelOnlyRoute) {
                        window.activateLiveNavigation(station.lat, station.lon, true);
                    } else {
                        let wps = state.routeCtrl.getWaypoints();
                        const origin = wps[0].latLng || L.latLng(state.autoCoords.lat, state.autoCoords.lon);
                        const dest = wps[wps.length - 1].latLng;
                        state.routeNodes = null; state.originalRouteNodes = null; state.routeNodesCursor = 0; state.originalRouteNodesCursor = 0; state.lastIntelFetch = 0; state._lastRoute = null;
                        // 1.17.12: clear the card totals + bump the route generation too
                        // (audit finding) — otherwise DIST showed the OLD total with the
                        // new cursor, and a same-total re-route could resurrect a frozen
                        // STOP clock. Mirrors resetToAuto.
                        state.driveRouteKm = null; state.driveRouteMeters = null;
                        state._routeGen = (state._routeGen || 0) + 1;
                        if (state.intelFetchAbortController) state.intelFetchAbortController.abort();
                        state.routeCtrl.setWaypoints([origin, L.latLng(station.lat, station.lon), dest]);
                        // FIX: persist the inserted waypoint — a reload mid-
                        // pitstop ended in restoreNavTarget replaying the
                        // PRE-pitstop target and silently dropping the stop.
                        state.customRouteWaypoints = [origin, L.latLng(station.lat, station.lon), dest];
                        persistNavTarget();
                    }
                } else { window.activateLiveNavigation(station.lat, station.lon, true); }
            },
            init: async function() {
                if (this._isInitialized) return;
                this._isInitialized = true;
                await this.loadConfig();
                const conf = this.getConfig();
                
                // Populate brand dropdown
                DOM.fuel.brand.innerHTML = '';
                Object.keys(FUEL_CATALOG).forEach(brand => { 
                    const opt = document.createElement('option'); 
                    opt.value = brand; 
                    opt.textContent = brand; 
                    DOM.fuel.brand.appendChild(opt); 
                });
                
                // Update variant dropdown based on selected brand
                const updateVariants = (selectedBrand) => {
                    DOM.fuel.variant.innerHTML = '';
                    const brandData = FUEL_CATALOG[selectedBrand];
                    const variants = brandData?.fuels || ["Any"];
                    variants.forEach(variant => { 
                        const opt = document.createElement('option'); 
                        opt.value = variant; 
                        opt.textContent = variant; 
                        DOM.fuel.variant.appendChild(opt); 
                    });
                    // Add "Any" option at the end if not present
                    if (!variants.includes('Any')) {
                        const opt = document.createElement('option'); 
                        opt.value = 'Any'; 
                        opt.textContent = 'Any'; 
                        DOM.fuel.variant.appendChild(opt); 
                    }
                };
                
                // Update amenity checkboxes based on selected brand
                const updateAmenities = (selectedBrand) => {
                    const brandData = FUEL_CATALOG[selectedBrand];
                    const availableAmenities = brandData?.amenities || [];
                    const list = DOM.fuel.amenitiesList;
                    if (!list) return;
                    list.innerHTML = '';
                    availableAmenities.forEach(key => {
                        const meta = AMENITY_CATALOG[key];
                        if (!meta) return;
                        const disabled = !brandData?.ev && (key === 'ev' || key === 'hydrogen');
                        const label = document.createElement('label');
                        // 1.16.5 (F4): label is relative + the check mark is a
                        // SIBLING of the sr-only input — peer-checked compiles to
                        // :where(.peer):checked~* (sibling-only), so the old
                        // nested-inside-the-box mark never matched and the
                        // checked glyph never showed (state was carried only by
                        // the green fill). Mirrors the static EV/H2 markup.
                        label.className = 'relative flex items-center gap-2 cursor-pointer group' + (disabled ? ' opacity-40 pointer-events-none' : '');
                        label.innerHTML = `
                            <input type="checkbox" data-amenity="${key}" class="peer sr-only" ${disabled ? 'disabled' : ''}>
                            <div class="w-6 h-6 bg-surface-800 rounded border-2 border-surface-600 transition-colors group-hover:border-brand-orange peer-checked:bg-brand-orange peer-checked:border-brand-orange flex items-center justify-center"></div>
                            <div class="absolute left-1.5 top-1.5 w-3 h-3 bg-black rounded transition-opacity peer-checked:opacity-100 opacity-0"></div>
                            <i class="fa-solid ${meta.icon} text-[10px] text-gray-400"></i>
                            <span class="text-xs font-bold text-gray-300 uppercase tracking-widest">${meta.label}</span>
                        `;
                        list.appendChild(label);
                    });
                    // Set checked state from config
                    const savedAmenities = conf.amenities || [];
                    list.querySelectorAll('input[data-amenity]').forEach(cb => {
                        cb.checked = savedAmenities.includes(cb.dataset.amenity);
                    });
                };
                
                // Populate opening mode dropdown
                if (DOM.fuel.openingMode) {
                    DOM.fuel.openingMode.innerHTML = '';
                    Object.values(OPENING_MODES).forEach(mode => {
                        const opt = document.createElement('option');
                        opt.value = mode.key;
                        opt.textContent = mode.label;
                        DOM.fuel.openingMode.appendChild(opt);
                    });
                    DOM.fuel.openingMode.value = conf.openingMode || 'all';
                }
                
                // Brand change handler
                const onBrandChange = (selectedBrand) => {
                    updateVariants(selectedBrand);
                    updateAmenities(selectedBrand);
                    // Update EV/H2 toggles availability
                    const brandData = FUEL_CATALOG[selectedBrand];
                    if (DOM.fuel.ev) {
                        const supported = !!brandData?.ev;
                        DOM.fuel.ev.disabled = !supported;
                        if (!supported) DOM.fuel.ev.checked = false;
                        DOM.fuel.ev.closest('label')?.classList.toggle('opacity-40', !supported);
                        DOM.fuel.ev.closest('label')?.classList.toggle('pointer-events-none', !supported);
                    }
                    if (DOM.fuel.h2) {
                        const supported = !!brandData?.hydrogen;
                        DOM.fuel.h2.disabled = !supported;
                        if (!supported) DOM.fuel.h2.checked = false;
                        DOM.fuel.h2.closest('label')?.classList.toggle('opacity-40', !supported);
                        DOM.fuel.h2.closest('label')?.classList.toggle('pointer-events-none', !supported);
                    }
                    // Update offline brand list
                    renderOfflineBrandList();
                };
                
                DOM.fuel.brand.addEventListener('change', (e) => onBrandChange(e.target.value));
                
                // Initialize with current config
                DOM.fuel.brand.value = FUEL_CATALOG[conf.brand] ? conf.brand : 'Shell';
                onBrandChange(DOM.fuel.brand.value);
                
                if (Array.from(DOM.fuel.variant.options).some(opt => opt.value === conf.variant)) DOM.fuel.variant.value = conf.variant;
                
                // EV/H2 checkboxes
                if (DOM.fuel.ev) DOM.fuel.ev.checked = conf.ev !== false;
                if (DOM.fuel.h2) DOM.fuel.h2.checked = conf.h2 === true;
                
                // Opening mode
                if (DOM.fuel.openingMode) DOM.fuel.openingMode.value = conf.openingMode || 'all';
                
                // Routing toggles
                DOM.fuel.toll.checked = conf.avoidTolls;
                DOM.fuel.highway.checked = conf.avoidHighways;
                DOM.fuel.ferry.checked = conf.avoidFerries;
                
                // Official locator button
                const officialBtn = document.getElementById('btn-official-locator');
                if (officialBtn) officialBtn.addEventListener('click', () => { 
                    const currentBrand = DOM.fuel.brand.value; 
                    window.open(BRAND_LINKS[currentBrand] || "https://www.google.com/search?q=" + encodeURIComponent(currentBrand + " gas station locator Philippines"), '_blank', 'noopener,noreferrer');
                });
                
                // Save button
                DOM.fuel.save.addEventListener('click', () => {
                    const amenities = [];
                    DOM.fuel.amenitiesList?.querySelectorAll('input[data-amenity]:checked').forEach(cb => {
                        amenities.push(cb.dataset.amenity);
                    });
                    FuelManager.saveConfig({ 
                        brand: DOM.fuel.brand.value, 
                        variant: DOM.fuel.variant.value, 
                        avoidTolls: DOM.fuel.toll.checked, 
                        avoidHighways: DOM.fuel.highway.checked, 
                        avoidFerries: DOM.fuel.ferry.checked,
                        amenities,
                        openingMode: DOM.fuel.openingMode?.value || 'all',
                        useLocalData: true,
                        ev: (DOM.fuel.ev?.checked !== false) && !!FUEL_CATALOG[DOM.fuel.brand.value]?.ev,
                        h2: (DOM.fuel.h2?.checked === true) && !!FUEL_CATALOG[DOM.fuel.brand.value]?.hydrogen
                    });
                    closeModal('fuel-settings-modal');
                    if (state.routeCtrl) { 
                        const wps = state.routeCtrl.getWaypoints(); 
                        state.mapObj.removeControl(state.routeCtrl); 
                        state.routeCtrl = null;
                        // 1.16.10 (rev3e hunt round): a config change (avoid
                        // toggles etc.) re-routes to possibly different
                        // geometry — reset the node grid so the check-ahead
                        // nodes, timeline, radar samples and progress are
                        // recomputed for the NEW path instead of describing the
                        // old one for the rest of the session (the pitstop /
                        // activate paths always did this; this branch missed it).
                        state.routeNodes = null; state.originalRouteNodes = null;
                        state.routeNodesCursor = 0; state.originalRouteNodesCursor = 0;
                        state.lastIntelFetch = 0; state._lastRoute = null;
                        // 1.17.12: same totals/generation reset as the pitstop branch.
                        state.driveRouteKm = null; state.driveRouteMeters = null;
                        state._routeGen = (state._routeGen || 0) + 1;
                        if (state.intelFetchAbortController) { state.intelFetchAbortController.abort(); state.intelFetchAbortController = null; }
                        initRoute(wps); 
                    }
                    else if (state.targetCoords && state.autoCoords) window.activateLiveNavigation(state.targetCoords.lat, state.targetCoords.lon, state.isFuelOnlyRoute);
                });
                
                // Trigger button
                DOM.fuel.trigger.addEventListener('click', () => this.triggerIntercept());
                
                // Download all button
                if (DOM.fuel.downloadAllBtn) {
                    DOM.fuel.downloadAllBtn.addEventListener('click', async () => {
                        const btn = DOM.fuel.downloadAllBtn;
                        btn.disabled = true;
                        btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Downloading...';
                        try {
                            const mod = await getFuelStationsModule();
                            await mod.StationLoader.downloadAll((brand, status) => {
                                renderOfflineBrandList();
                            });
                            renderOfflineBrandList();
                        } catch (e) {
                            console.error('Download all failed:', e);
                        } finally {
                            btn.disabled = false;
                            btn.innerHTML = '<i class="fa-solid fa-download"></i> Download All Brands';
                        }
                    });
                }
                
                // Initial render of offline brand list
                renderOfflineBrandList();

                // PERF: prune stale fuel/route-intel cache keys. The read paths
                // carry TTLs (1h route / 24h nearest) but nothing ever deleted
                // superseded keys — each route recompute OR'd a new
                // fuel_route_all_*/route_intel_* key onto the previous ones,
                // accumulating gigabytes of dead localforage rows. One fire-and-
                // forget sweep per boot. TTLs are deliberately generous relative
                // to the read-side TTLs: route_intel_ has NO read TTL, so
                // 7 days of history stays available for restored nav sessions.
                // FIX: keys()-first sweep. localforage.iterate DESERIALIZES
                // every stored value just to hand us the key — including the
                // fuel_stations_shell (~2.8 MB) and caltex (~0.65 MB) datasets —
                // per boot, competing with boot-rendering on the main thread.
                // Read the cheap key list, then getItem only the 3 swept prefixes.
                localforage.keys()
                    .then(ks => Promise.all(ks
                        .filter(k => k.startsWith('fuel_route_all_') || k.startsWith('fuel_nearest_all_') || k.startsWith('route_intel_'))
                        .map(async k => {
                            const val = await localforage.getItem(k);
                            const ttl = k.startsWith('fuel_route_all_') ? 3600000 : k.startsWith('fuel_nearest_all_') ? 86400000 : 604800000;
                            if (val && val.timestamp && (Date.now() - val.timestamp > ttl)) localforage.removeItem(k).catch(() => {});
                        })))
                    .catch(e => console.warn('Fuel cache sweep failed (non-fatal):', e && e.message));
            }
        };

