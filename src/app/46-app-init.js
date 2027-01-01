        // --- APP INIT ---
        async function runApp() {
            initComputeWorker();
            requestWakeLock();
            await loadMagCalibration();
            initializeCloudServices();
            loadSkillSummary().catch(() => {});
            startBackgroundTracking();
            watchGeoPermissionRecovery();
            await FuelManager.init();

            // Restore persisted navigation target — fires activateLiveNavigation()
            // which queues initRoute() the moment autoCoords arrives from the GPS
            // branch below. If the user hit Clear before reload, NAV_STORAGE_KEY is
            // gone, so the app boots straight into auto mode.
            const restored = await restoreNavTarget();
            if (restored && restored.targetCoords) {
                const wps = restored.customRouteWaypoints && restored.customRouteWaypoints.length > 1
                    ? restored.customRouteWaypoints.map(wp => L.latLng(wp.lat, wp.lng !== undefined ? wp.lng : wp.lon))
                    : null;
                // Mark routeNodes null so the route fetch recomputes fresh — the prior
                // session's node IDs and passed-flags are stale after a reload.
                window.activateLiveNavigation(restored.targetCoords.lat, restored.targetCoords.lon,
                    !!restored.isFuelOnlyRoute, wps);
            }

            ensureSmoothVisualsLoop(); // 1.17.16: no-ops until map+coords exist; initMap/GPS arm it otherwise
            if (state.autoCoords) {
                initMap(state.autoCoords.lat, state.autoCoords.lon);
                if (state.isMapLocked) window.applyTacticalMode();
                fetchData(state.autoCoords.lat, state.autoCoords.lon, false);
            } else if (navigator.geolocation) {
                // U5-GPS: honest acquisition taxonomy + auto-retry. Cold-start
                // TTFF on WiFi-only devices (no A-GPS cell assist) routinely
                // exceeds the 10s one-shot timeout; painting "GPS BLOCKED" for
                // a slow fix was both false and terminal-looking. Taxonomy:
                // PERMISSION_DENIED = genuinely blocked (terminal state);
                // TIMEOUT / POSITION_UNAVAILABLE = still acquiring → retry,
                // because startBackgroundTracking's watchPosition may deliver
                // the first fix at any moment and rescue this card anyway.
                const paintGpsDownFace = (desc, badge) => {
                    // 1.16.6 (A1): same hud-card restoration as renderTelemetryUI
                    // (night dim) + drop the stale wide-screen column class from
                    // the pre-U2-MERGE grid (#main-grid is grid-cols-1 now).
                    updateClass(DOM.mainCard, "hud-card col-span-1 rounded-2xl p-4 md:p-6 flex flex-col items-center justify-center text-center border-4 border-brand-orange/50 bg-brand-orange/10 min-h-[200px] md:min-h-[250px] relative overflow-hidden");
                    updateClass(DOM.statusIcon, 'text-6xl md:text-7xl mb-2 fa-solid fa-map-location-dot text-brand-orange');
                    updateText(DOM.statusText, "SEARCH LOCATION");
                    updateClass(DOM.statusText, 'text-3xl md:text-4xl font-black tracking-tight text-brand-orange uppercase');
                    updateText(DOM.weatherDesc, desc);
                    updateHTML(DOM.locationBadge, `<i class="fa-solid fa-location-crosshairs text-brand-red"></i> ${badge}`);
                };
                // Failed/denied boot still shows last-known weather when a
                // cache exists. The isOffline render relabels the face with
                // weather tone (renderTelemetryUI owns mainCard/statusText/
                // weatherDesc classes), so the blocked face is RE-ASSERTED
                // after the render completes — the data columns keep the
                // cached values while the status face keeps telling the user
                // WHY nothing is live. The location badge survives the render
                // untouched (only the reverse-geocode path in fetchData writes
                // it). paintGpsDownFace is pure idempotent DOM writes, so the
                // re-assert can never loop (repeat fallback renders are no-ops
                // via the payloadSig guard).
                const paintGpsDown = (desc, badge) => {
                    paintGpsDownFace(desc, badge);
                    void renderDeniedCacheFallback()
                        .then(() => paintGpsDownFace(desc, badge))
                        .catch(e => console.debug('Denied-cache fallback failed:', e && e.message));
                };
                // Coarse-first fix: a fast low-accuracy one-shot (4 s, stale
                // OK) paints map + weather immediately; the high-accuracy
                // watch refines after. Previously boot waited on the 10 s
                // high-accuracy one-shot (+retries), so cold GNSS TTFF left
                // the app dead on the SEARCH card for minutes. Accepts ANY
                // fix (even kilometre-scale — the weather grid is ~10 km and
                // the accuracy pill shows the truth); rejects only null
                // island / out-of-range garbage. No status taxonomy here —
                // the precise path below owns that; this is pure bootstrap.
                if (!state.autoCoords && navigator.geolocation) {
                    navigator.geolocation.getCurrentPosition(
                        (p) => {
                            if (state.autoCoords) return;
                            const cLat = p.coords.latitude, cLon = p.coords.longitude;
                            if (!Number.isFinite(cLat) || !Number.isFinite(cLon)) return;
                            if (cLat === 0 && cLon === 0) return;
                            if (cLat < -90 || cLat > 90 || cLon < -180 || cLon > 180) return;
                            state.autoCoords = { lat: cLat, lon: cLon };
                            initMap(cLat, cLon);
                            fetchData(cLat, cLon, false);
                        },
                        () => { /* best-effort only; the precise path below owns error taxonomy */ },
                        { timeout: 4000, maximumAge: 60000, enableHighAccuracy: false }
                    );
                }
                const GPS_BOOT_RETRIES = 2;
                const attemptGpsFix = (attempt) => {
                    if (state.autoCoords) return;
                    navigator.geolocation.getCurrentPosition(
                        p => {
                            if (state.autoCoords) return;
                            // GPS accuracy gate: the running watchPath already rejects
                            // >3000m fixes (index.html engine), but the boot one-shot
                            // used to accept ANY fix — a coarse WiFi/cell first fix could
                            // center the map and fetch weather for the wrong place. Retry
                            // a poor fix until the retry budget is gone, then accept it as
                            // last resort (a rough location beats a dead app).
                            const acc = p.coords.accuracy;
                            if ((!Number.isFinite(acc) || acc > 3000) && attempt <= GPS_BOOT_RETRIES) {
                                updateText(DOM.statusText, "ACQUIRING GPS...");
                                updateClass(DOM.statusText, 'text-3xl md:text-4xl font-black tracking-tight text-brand-teal uppercase');
                                setTimeout(() => attemptGpsFix(attempt + 1), 3000);
                                return;
                            }
                            // FIX: finite/range guard (mirrors the coarse path
                            // above) — NaN/0,0/out-of-range never becomes boot
                            // autoCoords → initMap → fetchData.
                            const pLat = p.coords.latitude, pLon = p.coords.longitude;
                            if (!Number.isFinite(pLat) || !Number.isFinite(pLon)) return;
                            if (pLat === 0 && pLon === 0) return;
                            if (pLat < -90 || pLat > 90 || pLon < -180 || pLon > 180) return;
                            state.autoCoords = { lat: pLat, lon: pLon };
                            initMap(pLat, pLon);
                            fetchData(pLat, pLon, false);
                        },
                        (err) => {
                            if (state.autoCoords) return;
                            if (err && err.code === err.PERMISSION_DENIED) {
                                paintGpsDown("LOCATION BLOCKED. ENABLE IN SITE SETTINGS — APP RESUMES AUTOMATICALLY, OR TAP PURGE.", "GPS BLOCKED");
                                return;
                            }
                            if (attempt <= GPS_BOOT_RETRIES) {
                                updateText(DOM.statusText, "ACQUIRING GPS...");
                                updateClass(DOM.statusText, 'text-3xl md:text-4xl font-black tracking-tight text-brand-teal uppercase');
                                setTimeout(() => attemptGpsFix(attempt + 1), 3000);
                                return;
                            }
                            paintGpsDown("GPS UNAVAILABLE.", "GPS SIGNAL");
                        },
                        { timeout: 10000, enableHighAccuracy: true }
                    );
                };
                attemptGpsFix(1);
            }
        }

        let _depTries = 0;
function checkDependenciesAndRun() {
            if (typeof localforage === 'undefined' || typeof Chart === 'undefined' || typeof L === 'undefined' || typeof L.Routing === 'undefined') {
                // Bounded boot wait: a dead CDN used to poll 20x/sec forever
                // on a dead boot screen with no message. After ~10 s, paint
                // an honest terminal state instead.
                _depTries++;
                if (_depTries > 200) {
                    console.warn('[boot] CDN libraries failed to load; giving up after ~10 s.');
                    const _st = document.getElementById('status-text');
                    if (_st) _st.textContent = 'LOAD FAILED';
                    const _wd = document.getElementById('weather-desc');
                    if (_wd) _wd.textContent = 'A LIBRARY FAILED TO LOAD. CHECK CONNECTION AND RELOAD.';
                    return;
                }
                setTimeout(checkDependenciesAndRun, 50); return;
            }
            runApp();
        }

