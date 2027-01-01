        // --- STATE STORE ---
        // Per-frame scratch fields are pre-declared as numbers (or null/0) so V8
        // builds a single compact hidden class on the very first transition, and
        // the rAF hot path skips `|| -999` undefined-coercion branches on every
        // frame. The seed values preserve the existing cold-boot fallback
        // semantics — the first visual heading update always differs from the
        // seed by >= 0.1 deg, exactly as the `|| 0` / `|| -999` paths did.
        let state = {
            autoCoords: null, targetCoords: null,
            visual: { lat: null, lon: null, heading: null },
            isMapLocked: true, lastHudLat: 0, lastHudLon: 0, cumulativeHeading: 0,
            // 1.14.0 STABLE DRIVE ROTATION: mapHeading is the rotation authority
            // for the map + position arrow (see the smoothVisualsLoop follow
            // block). GNSS course-over-ground at driving speed; freezes at
            // stops; calibrated-mag fallback below the gate. _prevCog feeds
            // the single-fix spike filter. Null until a source first speaks —
            // the follow block then falls back to cumulativeHeading (1.13.x
            // boot parity).
            mapHeading: null, _prevCog: null, _cogSustainStreak: 0,
            // 1.17.11: moving origin for the derived-course fallback (devices
            // that never emit coords.heading) — pre-declared per the
            // hidden-class doctrine.
            _cogOrigin: null,
            // Idempotency flag for the rotated-drag predrag hook. Leaflet's Drag
            // handler creates _draggable lazily on first interaction, so the hook
            // must be installed the first time dragstart fires — not at initMap().
            _panRotateHookInstalled: false,
            lastHeading: 0, currentSpeed: 0, smoothedSpeed: null, sensorHeading: null, rawSensorHeading: null, maxSpeed: 0, _speedGlitchStreak: 0,
            routeNodes: null, originalRouteNodes: null, targetTimezone: null, chart: null, audioEnabled: false,
            appliedHudRot: 0,  // rotation actually written to the map (predrag compensation base)
            driveRouteKm: null, driveRouteMin: null, driveRouteMeters: null, _routeGen: 0, lastAutoCacheSig: null,
            lastPing: 0, mapObj: null, routeCtrl: null, gpsWatchId: null,
            userMarker: null, interceptMarkers: [], userAuth: null, lastIntelFetch: 0, intelFetchAbortController: null,
            tacticalMode: 1, scaleCtrl: null, radarOverlayOn: false, routeNodesRadar: null, currentRouteCoords: null, focusedSection: null,
            // 1.13.2: pre-declared observation-TTL scratch fields (hidden-class
            // doctrine — these were ad-hoc first-written at fetch time).
            _lastRadarTs: 0, _lastRadarLat: undefined, _lastRadarLon: undefined,
            _lastMetarTs: 0, _lastMetarLat: undefined, _lastMetarLon: undefined,
            // 1.13.2: recenter-chain timers (were ad-hoc; F4-1.4.1b tracked these
            // from the start but never declared them).
            _recenterTimer: null, _recenterLockTimer: null, _recenterDeadline: null,
            // 1.17.5: zoom-feedback chip timer + text cache (screen-locked scale readout).
            _zoomChipTimer: null, _zoomChipText: '',
            // 1.17.9: gesture-scoped zoom flag — the 60 Hz follow pan must not
            // fight a zoom animation while tiles are streaming in.
            _zooming: false, _zoomResumeTimer: null,
            // 1.14.1: verdict-coord scratch — the coords the CURRENT payload was
            // fetched for; the radar displacement gate compares restored samples
            // against these, not against Date-of-sample (a fresh-but-25km-back
            // sample must not vote on this pin). Null until a render is staged.
            _verdictLat: null, _verdictLon: null,
            // 1.14.1: the auto-prefetch 5s debounce timer id — purge must clear
            // it (an armed timer inside the purge window mints a FRESH tile run
            // whose cache.put re-lands tiles after caches.delete).
            _prefetchDebounce: null,
            lastSpeedTimestamp: 0, lastLocationTimestamp: 0, telemetryCache: { timestamp: 0, lat: 0, lon: 0 }, _fetchFailStreak: 0, _purging: false,
            lastFetchAttempt: 0, isCachingMap: false, fuelMarkers: [],
            isFuelOnlyRoute: false, customRouteWaypoints: null,
            renderPending: false, renderAccuracy: null, renderSpeed: null, renderHeading: null,
            renderAccText: null, renderAccClass: null,
            // Per-frame scratch (was previously ad-hoc properties on state, inflating
            // hidden class transitions on the first second of motion). Pre-declared
            // here so reads on the rAF hot path are monomorphic from frame 1.
            lastCssHeading: null,        // null = stale; the smoothed-heading loop re-seeds on first write
            lastArrowHeading: 0,        // 0 = sentinel (heading 0 is a valid value, but the > 0.1 deg deadband fires on the first non-zero frame anyway)
            _lastCmpRot: -999,           // -999 = sentinel (compass rotation always differs by >= 0.1 deg from any real heading)
            _lastHeadText: -999,        // -999 = sentinel for the integer display string
            _lastSampleAt: 0,
            _lastSampleHeading: 0,
            _smoothLoopActive: false
        };

        // Module-scope singletons for the fetch + Brier layers (kept off `state`
        // because they don't participate in cross-module publish/subscribe and
        // don't need to inflate `state`'s hidden class).
        // _fetchInFlight (PERF-3): single-flight memoization of fetchData — when
        // an in-flight promise exists, second callers await it instead of
        // duplicating the network + render work (boot-race fix).
        let _fetchInFlight = null;
        // 1.17.16: generation counter for keyed coalescing — a run superseded
        // by a different-coordinate fetch drops its payload at the await
        // boundaries instead of rendering/persisting stale coords last.
        let _fetchSeq = 0;

        // Lazy-loaded fuel stations module
        let _fuelStationsModule = null;
        async function getFuelStationsModule() {
            if (!_fuelStationsModule) {
                _fuelStationsModule = await import('./fuel-stations.js');
            }
            return _fuelStationsModule;
        }

        // 1.17.14 (motion review): boot-time reduced-motion guard for WAAPI
        // one-shots (WAAPI ignores the CSS media query). Declared ONCE here -
        // the fragments share one concatenated scope, so per-fragment copies
        // would be a duplicate-const SyntaxError (caught by the marker
        // verifier before release).
        const _reduceMotionMQ = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : { matches: false };

        function fastDistance(lat1, lon1, lat2, lon2) {
            const p = 0.017453292519943295;
            const c = Math.cos;
            const a = 0.5 - c((lat2 - lat1) * p)/2 +
                      c(lat1 * p) * c(lat2 * p) * (1 - c((lon2 - lon1) * p))/2;
            return 12742000 * Math.asin(Math.sqrt(a));
        }

        // Squared equirectangular approximation in meters — for fast rejection only.
        // Uses a constant cos(midLat) scale; the result is close to haversine² but
        // NOT guaranteed to be strictly less than it at all latitudes (the comment
        // previously claimed "lower bound" which is inaccurate). Callers compare
        // against fixed cutoffs (1500 / 2000 m) only, never the absolute figure,
        // so the ±few-% error relative to true haversine is acceptable.
        // Hot path: called 100+ times per GPS fix (per-node distance evaluation).
        // Initial bearing (degrees 0..360) between two WGS84 points.
        // Standard great-circle formula; verified by fixtures (N/E/S/W +
        // diagonal), not by inspection.
        function bearingTo(lat1, lon1, lat2, lon2) {
            const r = Math.PI / 180;
            const dLon = (lon2 - lon1) * r;
            const y = Math.sin(dLon) * Math.cos(lat2 * r);
            const x = Math.cos(lat1 * r) * Math.sin(lat2 * r) -
                      Math.sin(lat1 * r) * Math.cos(lat2 * r) * Math.cos(dLon);
            return (Math.atan2(y, x) / r + 360) % 360;
        }

        // Signed cross-track error in km: lateral distance of P from the
        // great-circle path A→B. Sign convention (fixture-derived): positive
        // = RIGHT of the direction of travel, negative = LEFT.
        function crossTrackKm(latP, lonP, lat1, lon1, lat2, lon2) {
            const R = 6371000;
            const d13 = fastDistance(lat1, lon1, latP, lonP) / R;
            const t13 = bearingTo(lat1, lon1, latP, lonP) * Math.PI / 180;
            const t12 = bearingTo(lat1, lon1, lat2, lon2) * Math.PI / 180;
            return Math.asin(Math.sin(d13) * Math.sin(t13 - t12)) * R / 1000;
        }

        const _DEG2M = 111320;
        function fastDistanceSqMeters(lat1, lon1, lat2, lon2) {
            const dLat = (lat2 - lat1) * _DEG2M;
            const cosLat = Math.cos((lat1 + lat2) * 0.5 * 0.017453292519943295);
            const dLon = (lon2 - lon1) * _DEG2M * cosLat;
            return dLat * dLat + dLon * dLon;
        }

