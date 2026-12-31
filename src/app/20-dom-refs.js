        // --- DOM REFS ---
        // CHANGED: added metricTempSpread and codeAgreementBadge
        const DOM = {
            maxSpeed: document.getElementById('max-speed'), liveSpeed: document.getElementById('live-speed'),
            liveHeadingDeg: document.getElementById('live-heading-deg'), liveHeadingTxt: document.getElementById('live-heading-txt'),
            liveCompassIcon: document.getElementById('live-compass-icon'), hudMap: document.getElementById('hud-map'),
            accUi: document.getElementById('gps-acc-ui'), accText: null, statusEl: document.getElementById('route-status'),
            navBtn: document.getElementById('native-nav-btn'), timelineContainer: document.getElementById('timeline-container'),
            localTimeText: document.getElementById('local-time-text'), locationBadge: document.getElementById('location-badge'),
            metricTemp: document.getElementById('metric-temp'), metricFeels: document.getElementById('metric-feels'),
            metricTempSpread: document.getElementById('metric-temp-spread'),
            metricHum: document.getElementById('metric-hum'), metricAgree: document.getElementById('metric-agree'),
            codeAgreementBadge: document.getElementById('code-agreement-badge'),
            metricWindSpeed: document.getElementById('metric-wind-speed'), metricWindDir: document.getElementById('metric-wind-dir'),
            metricPressure: document.getElementById('metric-pressure'), metricVisibility: document.getElementById('metric-visibility'),
            metricAq: document.getElementById('metric-aq'),
            secSea: document.getElementById('sec-sea'), metricSea: document.getElementById('metric-sea'),
            geoSearchInput: document.getElementById('geo-search-input'), geoSearchResults: document.getElementById('geo-search-results'),
            metricUvVal: document.getElementById('metric-uv-val'), metricUvTime: document.getElementById('metric-uv-time'),
            metricUvBand: document.getElementById('metric-uv-band'),
            lowConfDot: document.getElementById('low-conf-dot'),
            focusModelTable: document.getElementById('focus-model-table'),
            focusOutlook: document.getElementById('focus-outlook'),
            focusEnvelope: document.getElementById('focus-envelope'),
            focusIncoming: document.getElementById('focus-incoming'),
            focusVerdictBasis: document.getElementById('focus-verdict-basis'),
            purgeGpsHint: document.getElementById('purge-gps-hint'),
            weatherDesc: document.getElementById('weather-desc'), mainCard: document.getElementById('main-status-card'),
            statusIcon: document.getElementById('status-icon'), statusText: document.getElementById('status-text'),
            tacticalBtn: document.getElementById('tactical-btn'), radarOverlayBtn: document.getElementById('radar-overlay-btn'), gmapsPasteBtn: document.getElementById('gmaps-paste-btn'),
            radarLegend: document.getElementById('radar-legend'),
            radarStatus: document.getElementById('radar-status'), radarStatusText: document.getElementById('radar-status-text'),
            zoomScaleChip: document.getElementById('zoom-scale-chip'), zoomScaleText: document.getElementById('zoom-scale-text'),
            secMap: document.getElementById('sec-map'), secTelemetry: document.getElementById('sec-telemetry'),
            secIntel: document.getElementById('sec-intel'),
            modals: { custom: document.getElementById('custom-modal'), fuelSettings: document.getElementById('fuel-settings-modal'), magCal: document.getElementById('magcal-modal') },
            fuel: { trigger: document.getElementById('fuel-trigger-btn'), save: document.getElementById('save-fuel-btn'), brand: document.getElementById('pref-brand'), variant: document.getElementById('pref-variant'), toll: document.getElementById('pref-toll'), highway: document.getElementById('pref-highway'), ferry: document.getElementById('pref-ferry'), ev: document.getElementById('pref-ev'), h2: document.getElementById('pref-h2'), openingMode: document.getElementById('pref-opening-mode'), amenitiesList: document.getElementById('pref-amenities-list'), offlineContent: document.getElementById('pref-offline-content'), offlineBrandList: document.getElementById('offline-brand-list'), downloadAllBtn: document.getElementById('download-all-btn') },
            audio: { btn: document.getElementById('audio-btn'), icon: document.getElementById('audio-icon'), text: document.getElementById('audio-text') },
            // N5: cacheMapBtn/cacheGauge removed — tile prefetch is automatic
            // (updateRouteStatus -> downloadMapCache); the CACHE_STATS reply
            // handler no-ops on the missing gauge element by design.
            statNodes: {
                eu: document.getElementById('stat-eu'),
                us: document.getElementById('stat-us'),
                de: document.getElementById('stat-de'),
                jp: document.getElementById('stat-jp'),
                ca: document.getElementById('stat-ca')
            }
        };
        if (DOM.accUi) DOM.accText = DOM.accUi.querySelector('#gps-acc-text');

        // FIX-1.4.1c (LOW-2): id→element reverse map for the modals, built once
        // at DOM-cache time. closeModal() callers pass the kebab-case element
        // ids while DOM.modals is keyed by camelCase ('fuelSettings', ...) —
        // the previous per-close getElementById was redundant work for a
        // lookup this map answers in one property read.
        // N5: map-cache/map-clear modals removed (auto tile prefetch).
        const MODAL_BY_ID = {
            'custom-modal': DOM.modals.custom,
            'fuel-settings-modal': DOM.modals.fuelSettings,
            'magcal-modal': DOM.modals.magCal
        };

        // One-time bind of the Google-Maps nav-button handler. Previously this
        // handler was reassigned inside `updateRouteStatus()` on every
        // `routesfound` event (every re-route from waypoint swap, fuel-pitstop
        // add, or navigation start), re-allocating a fresh closure each time.
        // The handler reads all consumers (state.routeCtrl / state.autoCoords)
        // fresh on every click, so a single bound handler is observability-
        // equivalent and avoids per-re-route closure allocation. Set up once
        // right after the DOM cache is built.
        function openNavInGMaps() {
            if (!state.routeCtrl) return;
            const wps = state.routeCtrl.getWaypoints();
            if (!wps || wps.length < 2) return;
            const conf = FuelManager.getConfig();
            let avoidParams = [];
            if (conf.avoidTolls) avoidParams.push('tolls');
            if (conf.avoidHighways) avoidParams.push('highways');
            if (conf.avoidFerries) avoidParams.push('ferries');
            const avoidStr = avoidParams.length > 0 ? `&avoid=${avoidParams.join(',')}` : '';
            const originStr = wps[0].latLng ? `${wps[0].latLng.lat},${wps[0].latLng.lng}` : (state.autoCoords ? `${state.autoCoords.lat},${state.autoCoords.lon}` : '');
            const destLatLng = wps[wps.length - 1].latLng;
            const destStr = destLatLng ? `${destLatLng.lat},${destLatLng.lng}` : '';
            let waypointsStr = '';
            if (wps.length > 2) {
                const via = wps.slice(1, -1).filter(wp => wp.latLng).map(wp => `${wp.latLng.lat},${wp.latLng.lng}`).join('|');
                if (via) waypointsStr = `&waypoints=${encodeURIComponent(via)}`;
            }
            const url = `https://www.google.com/maps/dir/?api=1&origin=${originStr}&destination=${destStr}&travelmode=driving${waypointsStr}${avoidStr}`;
            window.open(url, '_blank', 'noopener,noreferrer');
        }
        if (DOM.navBtn) DOM.navBtn.onclick = openNavInGMaps;

        const updateText = (el, val) => { if (el && el.textContent !== String(val)) el.textContent = val; };
        const updateHTML = (el, val) => { if (el && el.innerHTML !== String(val)) el.innerHTML = val; };
        const updateClass = (el, val) => { if (el && el.className !== val) el.className = val; };

        updateText(DOM.maxSpeed, String(state.maxSpeed).padStart(3, '0'));

        window.reportRoutingFallback = function() {
            updateText(DOM.statusEl, "ROUTE EXCLUSIONS FAILED. FALLING BACK...");
            updateClass(DOM.statusEl, "text-xs md:text-sm font-bold text-brand-orange uppercase tracking-widest bg-brand-orange/10 px-2 py-1 md:px-3 md:py-1.5 rounded-lg border-2 border-brand-orange/30 shadow-[0_0_15px_rgba(245,158,11,0.2)] whitespace-nowrap");
            // Visible toast — previously the "OSRM-FALLBACK" engine badge in the
            // dense status string was the only signal; the user could miss that
            // and wonder why their "avoid tolls/highways" preference was ignored.
            showMeteoToast('Route avoidance failed — using fallback routing. Tolls/highways/ferries may appear.', 'warning');
        };

