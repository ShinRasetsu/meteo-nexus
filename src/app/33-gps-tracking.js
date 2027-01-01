        // --- GPS TRACKING ENGINE ---
        // Visibility-gated: pauses geolocation when the tab is hidden to save
        // ~15-25% battery/hour. Resumes on visibilitychange → visible via
        // restart of the watch. Also cleans up on pagehide.

        // 1.17.11: DERIVED MOTION FALLBACK — pure kernel (unit-tested by
        // slicing these exact bytes; see tests/unit/derive-motion.test.mjs).
        // Some Android/WebView stacks emit coords.heading / coords.speed as
        // null forever. The moving rig reproduced the consequence: --hud-rot
        // stayed 0 (map never rotated) and the speed readout pinned 000,
        // because the COG authority and the speed gate had no input. Sensor
        // values ALWAYS win; this only fills the missing ones from the
        // accepted-fix history:
        //  - speed: distance/dt of the last fix, floored at 0 for < 5 m
        //    (stationary noise), capped at 250 km/h; the existing 8 km/h/s
        //    glitch gate + EMA downstream tame the noise.
        //  - course: bearing from a MOVING ORIGIN that only advances after
        //    100 m, so a 10 m-accuracy fix cannot swing it by ±30°.
        // Returns the next origin so the caller stays the single owner of
        // state; never mutates its inputs.
        function deriveMotion(fix, sensor, origin) {
            const out = { speed: sensor.speed, heading: sensor.heading, origin };
            if (!Number.isFinite(fix.prevLat) || !Number.isFinite(fix.prevLon) || fix.prevLat === 0) return out;
            const dtS = (fix.now - fix.prevTs) / 1000;
            if (!(dtS >= 0.5 && dtS <= 10)) return out;
            const movedM = fastDistance(fix.prevLat, fix.prevLon, fix.lat, fix.lon);
            if (!Number.isFinite(movedM)) return out;
            if (out.speed == null || Number.isNaN(out.speed)) {
                out.speed = (movedM < 5 ? 0 : Math.min(250, (movedM / dtS) * 3.6)) / 3.6;
            }
            if ((out.heading == null || Number.isNaN(out.heading)) && movedM >= 5) {
                if (!origin) out.origin = { lat: fix.lat, lon: fix.lon };
                else if (fastDistance(origin.lat, origin.lon, fix.lat, fix.lon) >= 100) {
                    out.heading = bearingTo(origin.lat, origin.lon, fix.lat, fix.lon);
                    out.origin = { lat: fix.lat, lon: fix.lon };
                }
            }
            return out;
        }

        function startBackgroundTracking() {
            // 1.16.4: insecure contexts (plain-HTTP LAN serves) have geolocation
            // spec-removed — navigator.geolocation is undefined there, and the
            // unguarded watchPosition call threw inside runApp, killing
            // EVERYTHING downstream (no rAF loop, no boot ladder, no honest
            // GPS-unavailable card — one silent unhandled rejection on a
            // placeholder screen). Mirrors the boot ladder's own guard.
            if (!navigator.geolocation) return;
            if (state.gpsWatchId) return;
            const EMA_ALPHA_SPEED = 0.85;  // 85 % weight towards latest sample (responsive EMA)
            state.gpsWatchId = navigator.geolocation.watchPosition(
                (pos) => {
                    const lat = pos.coords.latitude;
                    const lon = pos.coords.longitude;
                    const gpsHeading = pos.coords.heading;
                    const speed = pos.coords.speed;
                    const accuracy = pos.coords.accuracy;
                    const now = Date.now();

                    // FIX: finite-coordinate guard (mirrors the coarse-boot
                    // path) — NaN flows through every numeric comparison as
                    // false, poisoning autoCoords → initMap → fetchData.
                    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
                    if (lat === 0 && lon === 0) return;
                    if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return;
                    // FIX: cross-module publishes moved BELOW the reject gates
                    // (were here) — a glitch/>3km fix poisoned Aero/tape
                    // consumers while the local path correctly discarded it.

                    let timeDeltaSec = (now - state.lastLocationTimestamp) / 1000;
                    if (timeDeltaSec === 0 || timeDeltaSec > 10) timeDeltaSec = 1;

                    if (state.lastHudLat !== 0) {
                        const distMovedM = fastDistance(state.lastHudLat, state.lastHudLon, lat, lon);
                        const impliedSpeedKmh = (distMovedM / timeDeltaSec) * 3.6;
                        if (impliedSpeedKmh > 350 && (!Number.isFinite(accuracy) || accuracy > 10)) return;
                    }
                    // FIX: lastHudLat/lastLocationTimestamp stamped here
                    // unconditionally (before the >3000m reject below), so a
                    // bad fix corrupted the next fix's teleport check and the
                    // `lastHudLat !== 0` clause was always true post-stamp.
                    // Stamping now happens after the gate (see below).

                    if (accuracy > 3000 && state.lastHudLat !== 0) return;
                    state.renderAccuracy = accuracy;
                    // accuracy can be null on some platforms (the trust model in
                    // MagHeadingFuser already treats non-finite accuracy as neutral);
                    // without this guard the old `accuracy <= 15` classified null as
                    // HIGH (0m) — a false-positive "pinpoint" status.
                    if (!Number.isFinite(accuracy)) {
                        state.renderAccText = `Tracking | GNSS: ACQUIRING`;
                        state.renderAccClass = "text-xs md:text-sm font-bold uppercase tracking-widest text-gray-400 whitespace-nowrap bg-surface-800 px-2 py-1 md:px-3 md:py-1.5 rounded-lg border-2 border-surface-700";
                    } else if (accuracy <= 15) {
                        state.renderAccText = `Tracking | GNSS: HIGH (${Math.round(accuracy)}m)`;
                        state.renderAccClass = "text-xs md:text-sm font-bold uppercase tracking-widest text-brand-success whitespace-nowrap bg-surface-800 px-2 py-1 md:px-3 md:py-1.5 rounded-lg border-2 border-surface-700";
                    } else if (accuracy <= 60) {
                        state.renderAccText = `Tracking | GNSS: MED (${Math.round(accuracy)}m)`;
                        state.renderAccClass = "text-xs md:text-sm font-bold uppercase tracking-widest text-brand-warning whitespace-nowrap bg-surface-800 px-2 py-1 md:px-3 md:py-1.5 rounded-lg border-2 border-surface-700";
                    } else {
                        // Honest label: a degraded fix is still a GPS fix, not
                        // necessarily cellular positioning (enableHighAccuracy asks
                        // for GPS; >60m is typically urban-canyon / multi-path).
                        state.renderAccText = `Tracking | GNSS: LOW (${Math.round(accuracy)}m)`;
                        state.renderAccClass = "text-xs md:text-sm font-bold uppercase tracking-widest text-brand-orange whitespace-nowrap bg-surface-800 px-2 py-1 md:px-3 md:py-1.5 rounded-lg border-2 border-surface-700";
                    }

                    // 1.17.11: previous accepted fix (captured BEFORE the stamp
                    // below) feeds the derived-motion fallback. Sensors win.
                    const _dm = deriveMotion(
                        { prevLat: state.lastHudLat, prevLon: state.lastHudLon, prevTs: state.lastLocationTimestamp, lat, lon, now },
                        { heading: gpsHeading, speed },
                        state._cogOrigin);
                    state._cogOrigin = _dm.origin;
                    const effHeading = _dm.heading;
                    const effSpeed = _dm.speed;
                    // FIX (see above): stamp only accepted fixes; publish to
                    // cross-module state only for accepted fixes.
                    state.lastHudLat = lat; state.lastHudLon = lon;
                    state.lastLocationTimestamp = now;
                    window.__METEO_CORE_STATE.altitude = pos.coords.altitude;
                    if (effSpeed !== null) window.__METEO_CORE_STATE.speed = effSpeed;
                    window.__METEO_CORE_STATE.lastGnssUpdate = now;
                    if (effHeading !== null && !isNaN(effHeading)) window.__METEO_CORE_STATE.gnssHeading = effHeading;
                    triggerRenderPipeline();
                    state.autoCoords = { lat, lon };
                    ensureSmoothVisualsLoop(); // 1.17.16: revive a loop stopped by an exit (stationary pre-exit)

                    if (!state.mapObj) {
                        initMap(lat, lon);
                    } else {
                        // PERF: `distMovedKm` (a third haversine per fix — the same
                        // coordinate pair as distMovedM above, reversed) was dead:
                        // zero consumers anywhere. Removed; the glitch check at the
                        // top of this callback already covers movement distance.
                        // 1.16.4: offline failure backoff — with every fetch
                        // failing, the stamp-only-on-live-render freshness gate
                        // stays permanently open, so the 5 s floor re-ran the
                        // full chain (incl. the ~0.3-0.5 MB telemetry_payload IDB
                        // deserialize) every ~5-6 s for as long as the device
                        // sat offline: ~10-12 reads/min of battery on the target
                        // platform. After a failed attempt, pace retries at 30 s
                        // (reconnect recovery ≤30 s); the first success resets
                        // the normal 5 s floor.
                        const _retryFloorMs = (state._fetchFailStreak > 0) ? 30000 : 5000;
                        if ((now - state.telemetryCache.timestamp > CONFIG.cacheTTL) && (now - state.lastFetchAttempt > _retryFloorMs)) {
                            state.lastFetchAttempt = now; fetchData(lat, lon, false);
                        }

                        let rawSpeedKmh = (effSpeed !== null && effSpeed > 0 && !isNaN(effSpeed)) ? (effSpeed * 3.6) : 0;
                        let isGlitch = false;
                        if (accuracy > 120) {
                            isGlitch = true;
                        } else {
                            const maxAccelKmhPerSec = 8;  // ~0.22 g — rejects GPS speed-spike glitches while allowing legit braking/accel
                            const maxAllowedDelta = maxAccelKmhPerSec * timeDeltaSec;
                            const speedDelta = Math.abs(rawSpeedKmh - state.currentSpeed);
                            // 1.16.4: gate from standstill too — the old `> 0` bypass
                            // let a single multipath Doppler spike from 0 km/h latch a
                            // false speed for ~3 fixes (the return-to-0 fix tripped the
                            // gate, then the leaky latch held 2 more). Apply the accel
                            // gate at 0 whenever a recent ACCEPTED speed fix exists
                            // (parked at a light keeps lastSpeedTimestamp fresh at 1 Hz);
                            // true cold start (no accepted fix in 30 s) accepts
                            // unconditionally, preserving boot behavior.
                            const _speedSeededRecent = (now - (state.lastSpeedTimestamp || 0)) < 30000;
                            if ((state.currentSpeed > 0 || _speedSeededRecent) && speedDelta > maxAllowedDelta) isGlitch = true;
                        }
                        // 1.16.1: leaky glitch latch — a sustained hard accel
                        // (0-60 in 6 s ≈ 10 km/h/s) tripped the 8/s gate and then
                        // FROZE currentSpeed forever (frozen baseline → every next
                        // delta still > 8). Accept after 3 consecutive trips: a
                        // real accel persists, a multipath spike does not.
                        if (isGlitch) {
                            state._speedGlitchStreak = (state._speedGlitchStreak || 0) + 1;
                            if (state._speedGlitchStreak >= 3) isGlitch = false;
                        }
                        if (!isGlitch) {
                            state._speedGlitchStreak = 0;
                            if (state.smoothedSpeed === null) state.smoothedSpeed = rawSpeedKmh;
                            else state.smoothedSpeed = state.smoothedSpeed + EMA_ALPHA_SPEED * (rawSpeedKmh - state.smoothedSpeed);
                            const displaySpeedKmH = Math.round(state.smoothedSpeed);
                            state.currentSpeed = displaySpeedKmH; state.renderSpeed = displaySpeedKmH;
                            window.__METEO_CORE_STATE.groundSpeed = displaySpeedKmH;
                            state.lastSpeedTimestamp = now; triggerRenderPipeline();
                        } else {
                            state.smoothedSpeed = state.currentSpeed;
                        }

                        // OPTIMIZED: replaced O(n) per-fix linear scan with an anchored
                        // cursor per node list. The cursor holds the last active node
                        // index; subsequent fixes only re-test a forward-looking slice
                        // of ~8 nodes (current + lookahead). When a node is passed the
                        // cursor advances; we never re-scan from index 0.
                        // Distance comparison now uses fastSquared Meters vs. fixed
                        // 1500m and 5km cutoffs, eliminating ~200 Math.asin / sqrt
                        // calls per fix. Asin-evaluation is preserved in the bypassed
                        // branch where its correctness matters (the short-circuit
                        // fallback also scores a relative-factor decision).
state.routeNodesCursor = state.routeNodesCursor || 0;
                        state.originalRouteNodesCursor = state.originalRouteNodesCursor || 0;

                        // processNodes() is hoisted OUT of the watch callback to
                        // module scope (just above startBackgroundTracking) — this
                        // avoids re-allocating the function closure on every GPS
                        // fix (~1 Hz). The function takes (lat, lon, nodes, cursorKey)
                        // and reads only module-level helpers + `state`, so the move
                        // is observability-equivalent.

                processNodes(lat, lon, state.routeNodes, 'routeNodesCursor');
                // PERF: originalRouteNodes is a coordinate clone consumed only by the
                // fuel search (passed flags + coords). It shares ids/coords with
                // routeNodes, so its distance labels would be byte-identical strings
                // the routeNodes pass already wrote — skip the label loops (the
                // cursor advance + passed-flags still run on both lists).
                processNodes(lat, lon, state.originalRouteNodes, 'originalRouteNodesCursor', false);

                // COG waypoint steering → CORE_STATE.nav {brg, distKm,
                // xteKm} at 1 Hz GPS cadence (never per frame). Active
                // leg = previous node (or own fix at start) → next
                // unpassed node. Null = no route; {arrived:true} when
                // the cursor runs past the last node. NaN inputs collapse
                // to null so the writer below can never print NaN° (a NaN
                // key would mismatch every frame and thrash the DOM).
                let _nav = null;
                const _tC = state.targetCoords, _rN = state.routeNodes;
                if (_tC && Number.isFinite(lat) && Number.isFinite(lon) &&
                    Number.isFinite(_tC.lat) && Number.isFinite(_tC.lon)) {
                    const _cursor = state.routeNodesCursor || 0;
                    if (_rN && _rN.length && _cursor < _rN.length) {
                        const _nx = _rN[_cursor];
                        const _nxLon = (_nx.lon !== undefined ? _nx.lon : _nx.lng);
                        const _pv = _cursor > 0 ? _rN[_cursor - 1] : null;
                        let _xte = 0;
                        if (_pv) {
                            const _pvLon = (_pv.lon !== undefined ? _pv.lon : _pv.lng);
                            _xte = crossTrackKm(lat, lon, _pv.lat, _pvLon, _nx.lat, _nxLon);
                        }
                        _nav = { brg: Math.round(bearingTo(lat, lon, _nx.lat, _nxLon)), distKm: fastDistance(lat, lon, _nx.lat, _nxLon) / 1000, xteKm: _xte };
                    } else if (!_rN || !_rN.length) {
                        _nav = { brg: Math.round(bearingTo(lat, lon, _tC.lat, _tC.lon)), distKm: fastDistance(lat, lon, _tC.lat, _tC.lon) / 1000, xteKm: 0 };
                    } else {
                        _nav = { arrived: true };
                    }
                    if (_nav && !_nav.arrived && (!Number.isFinite(_nav.brg) || !Number.isFinite(_nav.distKm) || !Number.isFinite(_nav.xteKm))) _nav = null;
                }
                window.__METEO_CORE_STATE.nav = _nav;

                        const isMoving = state.currentSpeed >= 2;
                        // --- Heading pipeline (was: hard override) ---
                        // Previously the GPS tick *replaced* the magnetometer with raw
                        // `gpsHeading` whenever speed >= 2 km/h. That discontinuity at
                        // the 2 km/h threshold is exactly the "moving sideways" feeling
                        // during route-follow. The fuser now blends mag and GNSS via a
                        // smooth speed-gated circular mean with logistic crossover at
                        // ~7 km/h, and learns the residual mag offset online when both
                        // sources are reliable. See MagHeadingFuser above.
                        if (gnssHeadingValid(effHeading) && isMoving) {
                            MagHeadingFuser.sync(effHeading, state.currentSpeed, accuracy);
                            const gnssFreshMs = now - (window.__METEO_CORE_STATE.lastGnssUpdate || 0);
                            const magH = state.sensorHeading;
                            // Pass live GPS accuracy so the fuser can scale GNSS
                            // trust by fix quality. Falling-stale accuracy (a
                            // a few ticks old) is acceptable — `accuracy` updates
                            // on every GPS tick and is stable enough frame-to-frame.
                            const fused = MagHeadingFuser.fuse(effHeading, magH, state.currentSpeed, accuracy, gnssFreshMs);
                            if (fused !== null) {
                                state.renderHeading = fused;
                                window.__METEO_CORE_STATE.fusedHeading = fused;
                                triggerRenderPipeline();
                            }
                            // 1.14.0 STABLE DRIVE ROTATION — the map + arrow
                            // authority (user report: jitter + sideways arrow).
                            // GNSS course-over-ground is the ONLY accepted source
                            // at driving speed: the car-frame magnetometer is
                            // soft/hard-iron distorted, and its weight in the
                            // blend above made the MAP wobble at crawl speed.
                            // Below the gate mapHeading FREEZES (a stop light
                            // must not rotate the map). Single-fix COG spikes
                            // (urban-canyon multipath) are rejected unless they
                            // REPEAT: a real turn sustains its new course on the
                            // next fix, a glitch does not.
                            if (state.currentSpeed >= DRIVE_ROT_MIN_KMH) {
                                let hDelta = 0;
                                if (state.mapHeading !== null) {
                                    hDelta = effHeading - state.mapHeading;
                                    if (hDelta > 180) hDelta -= 360;
                                    if (hDelta < -180) hDelta += 360;
                                }
                                const prevCOG = state._prevCog;
                                let selfConsistent = false;
                                if (prevCOG !== null) {
                                    let cDiff = effHeading - prevCOG;
                                    if (cDiff > 180) cDiff -= 360;
                                    if (cDiff < -180) cDiff += 360;
                                    selfConsistent = Math.abs(cDiff) <= MAP_ROT_SELF_CONSISTENT_DEG;
                                }
                                // 1.16.1: self-consistent path capped at 90° — the old
                                // OR let a 2-fix multipath burst self-validate
                                // (spike1 rejected but stored in _prevCog, spike2
                                // within 25° of spike1 accepted despite 100°+ from
                                // the map). A real turn converges gradually
                                // (≤35°/fix accepts directly; a 90° intersection
                                // still passes the cap on its second fix) while a
                                // canyon echo pair jumping 100°+ stays rejected.
                                // _prevCog still updates every fix so genuine
                                // sustained turns build consistency.
                                const _selfConsistentCapped = selfConsistent && Math.abs(hDelta) <= 90;
                                // 1.17.3: source-side deadband. The old path wrote
                                // RAW gpsHeading on every accepted fix, so ±2-3°
                                // of ordinary COG noise was chased by the 60 Hz
                                // lerp — the map AND the position arrow oscillated
                                // continuously while driving. Sub-deadband noise
                                // is ignored; a real turn accumulates hDelta until
                                // it crosses the deadband and is then accepted
                                // normally (no response loss, just no chasing).
                                if (state.mapHeading !== null && Math.abs(hDelta) <= MAP_ROT_DEADBAND_DEG) {
                                    state._cogSustainStreak = 0;
                                } else if (state.mapHeading === null || Math.abs(hDelta) <= MAP_ROT_NEAR_CURRENT_DEG || _selfConsistentCapped) {
                                    // 1.17.9: accepted COG is EMA-smoothed at the source.
                                    // Raw ±3° fixes were fed to the 60 Hz lerp every
                                    // second, so the map AND arrow wobbled continuously.
                                    // Full accepts (>90° rescue below) stay raw so a
                                    // genuine new course still converges in 3 fixes.
                                    if (state.mapHeading === null) state.mapHeading = effHeading;
                                    else state.mapHeading = ((state.mapHeading + hDelta * MAP_COG_EMA_ALPHA) % 360 + 360) % 360;
                                    state._cogSustainStreak = 0;
                                } else if (selfConsistent) {
                                    // 1.16.4: sustained-new-course rescue. The 1.16.1 cap
                                    // has no convergence path: a heading change >90° that
                                    // accumulated while this block was dormant (parked
                                    // U-turn below the speed gate, a COG-null tunnel exit)
                                    // is permanently indistinguishable from a canyon echo
                                    // pair — the map stayed wrong until the driver steered
                                    // back within 90° of the stale heading. Distinguish by
                                    // persistence (the _speedGlitchStreak doctrine): 3
                                    // consecutive self-consistent fixes beyond the cap
                                    // accept outright. A 2-fix echo pair never reaches 3;
                                    // a real course unwedges in ~3 fixes.
                                    state._cogSustainStreak = (state._cogSustainStreak || 0) + 1;
                                    if (state._cogSustainStreak >= 3) {
                                        state.mapHeading = effHeading;
                                        state._cogSustainStreak = 0;
                                    }
                                } else {
                                    state._cogSustainStreak = 0;
                                }
                                state._prevCog = effHeading;
                            }
                        } else if (state.sensorHeading !== null) {
                            const fused = MagHeadingFuser.fuse(null, state.sensorHeading, state.currentSpeed, accuracy, 99999);
                            if (fused !== null) {
                                state.renderHeading = fused;
                                window.__METEO_CORE_STATE.fusedHeading = fused;
                                triggerRenderPipeline();
                            }
                        }
                        // 1.14.0: below driving speed the rotation follows
                        // ONLY a calibrated magnetometer — the GPS-learned
                        // residual offset must have converged (confidence
                        // >= 0.5). Uncalibrated mag inside a vehicle is
                        // tens of degrees off; freezing beats rotating to
                        // garbage. Covers handheld/pedestrian use where the
                        // phone is NOT bolted into a steel frame.
                        // 1.14.1: hoisted BELOW the COG-gate instead of inside
                        // the else-if — two audit holes closed at once:
                        // (a) the 2-8 km/h crawl band had NO writer at all:
                        //     valid COG took the branch above but failed the
                        //     >= 8 gate, and the mag path sat unreachable in
                        //     the else-if — every traffic-creep curve rotated
                        //     nothing (the documented "below the gate a
                        //     calibrated magnetometer may drive it" never
                        //     actually applied between 2 and 8 km/h);
                        // (b) with COG null at DRIVING speed the else-if ran
                        //     anyway and wrote mag straight into mapHeading
                        //     with none of the COG spike screening — a
                        //     steel-overpass deflection at 80 km/h rotated the
                        //     map. Missing COG at speed must FREEZE.
                        if (state.currentSpeed < DRIVE_ROT_MIN_KMH && state.sensorHeading !== null &&
                            MagHeadingFuser.offsetConfidence >= 0.5) {
                            state.mapHeading = MagHeadingFuser.applyOffset(state.sensorHeading);
                        }
                        

                        if (isMoving) { DOM.hudMap.classList.add('hud-moving'); DOM.hudMap.classList.remove('hud-idle'); }
                        else { DOM.hudMap.classList.add('hud-idle'); DOM.hudMap.classList.remove('hud-moving'); }

                        if (state.targetCoords && !state.routeCtrl) initRoute();

                        if (state.isMapLocked && !state.targetCoords) {
                            updateHTML(DOM.statusEl, `<i class="fa-solid fa-satellite fa-fade mr-2"></i> GPS ACTIVE`);
                            updateClass(DOM.statusEl, "text-xs md:text-sm font-bold text-brand-success uppercase tracking-widest bg-brand-success/10 px-2 py-1 md:px-3 md:py-1.5 rounded-lg border-2 border-brand-success/50 whitespace-nowrap");
                        }
                    }
                },
                (err) => {
                    updateText(DOM.statusEl, "GPS SIGNAL LOST");
                    updateClass(DOM.statusEl, "text-xs md:text-sm font-bold text-brand-red uppercase tracking-widest bg-brand-red/10 px-2 py-1 md:px-3 md:py-1.5 rounded-lg border-2 border-brand-red/30 whitespace-nowrap");
                    if (err && err.code === err.PERMISSION_DENIED) {
                        // A PERMISSION_DENIED watch is DEAD — per spec the error
                        // callback fires once and no positions ever arrive (the
                        // watch only resurrects via a NEW watchPosition after the
                        // user flips the site permission). Leaving the handle
                        // truthy latches every restart path off: the visibility
                        // resume below (`if (!state.gpsWatchId)`) and the recovery
                        // watcher's startBackgroundTracking() self-block on
                        // `if (state.gpsWatchId) return`. Clear the handle so
                        // recovery can actually re-arm. TIMEOUT/POSITION_-
                        // UNAVAILABLE are transient — the watch keeps trying —
                        // so the id stays for those.
                        if (state.gpsWatchId) { navigator.geolocation.clearWatch(state.gpsWatchId); state.gpsWatchId = null; }
                    }
                },
                { enableHighAccuracy: true, maximumAge: 1000, timeout: 15000 }
            );
        }

        // Pause GPS when the tab is hidden; resume when visible.
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'hidden' && state.gpsWatchId) {
                navigator.geolocation.clearWatch(state.gpsWatchId);
                state.gpsWatchId = null;
            } else if (document.visibilityState === 'visible') {
                if (!state.gpsWatchId) startBackgroundTracking();
                ensureSmoothVisualsLoop(); // 1.17.16: single re-arm entry (was an inline duplicate)
            }
        });
        document.addEventListener('pagehide', () => {
            if (state.gpsWatchId) { navigator.geolocation.clearWatch(state.gpsWatchId); state.gpsWatchId = null; }
        });

        window.toggleTacticalMode = function() {
            if (!state.mapObj) return;
            if (!state.isMapLocked) {
                // 1.14.1: split the unlocked case. In DRIVE MODE browse (dragged
                // free) the tap is a re-lock — and per the 1.13.2 contract it
                // must go through relockDriveMode (lock + seed + re-center,
                // NO setView), not the full mode entry whose setView(z17)
                // snapped the driver's pinch-chosen zoom. Map Mode (always
                // unlocked) still takes the full Drive Mode entry — setView is
                // correct for a genuine mode switch.
                if (state.tacticalMode > 0) { relockDriveMode(); return; }
                state.tacticalMode = 1; window.applyTacticalMode(); return;
            }
            // 1.12.0 (user-directed, Google-style): TWO modes, one cycle —
            // Drive Mode (heading-up, GPS-follow, free pinch zoom) and
            // Map Mode (north-up, free pan/zoom). The old 3-mode ladder
            // (ROUTE/NAVIGATION z17/TACTICAL z19) collapsed into one Drive
            // Mode: pinch covers the whole zoom range, and the overview
            // threshold (DRIVE_NORTH_Z) auto-eases rotation to north-up so a
            // zoomed-out map is never upside-down while driving south.
            state.tacticalMode = (state.tacticalMode + 1) % 2;
            window.applyTacticalMode();
        };

        // 1.13.2 audit fixes (recenter-chip family): a shared re-lock that
        // PRESERVES the driver's pinch-chosen zoom. The old chain routed every
        // re-lock (drag 5s timer, NOW button, unlocked toggle) through the full
        // mode-ENTRY setView(z17), destroying the overview/turn-detail zoom the
        // user had chosen — contradicting the free-zoom Drive Mode contract.
        // Lock + seed rotation + re-center, no setView.
        function relockDriveMode() {
            // 1.16.4/1.17.7: a relock makes any armed recenter deadline moot.
            // Single clear helper — the silent-recenter chain + mode-button
            // paths both land here, and the deadline must never outlive a
            // relock as a lying armed state.
            clearRecenter();
            if (state.tacticalMode > 0 && state.autoCoords) {
                state.isMapLocked = true;
                ensureSmoothVisualsLoop(); // 1.17.16: a re-lock is live-work-again, like mode entry
                // 1.17.7: restore the Drive Mode button on a silent re-lock.
                // dragstart swaps it to the grey crosshairs; without this the
                // button lied about being unlocked after every auto-relock
                // (pre-existing, masked by the old chip's feedback).
                updateHTML(DOM.tacticalBtn, `<i class="fa-solid fa-car-side text-lg md:text-xl"></i>`);
                updateClass(DOM.tacticalBtn, `tap-48 map-ctl-btn w-12 h-12 md:w-14 md:h-14 rounded-xl flex items-center justify-center font-mono`);
                DOM.tacticalBtn.setAttribute('aria-pressed', 'true');
                DOM.tacticalBtn.setAttribute('aria-label', 'Drive Mode active. Switch to Map Mode');
                const seedRot = (state.mapObj.getZoom() < DRIVE_NORTH_Z || state.visual.heading === null)
                    ? 0
                    : Math.round(state.visual.heading * 2) / 2;
                if (seedRot !== state.lastCssHeading) {
                    applyHudCssRotation(seedRot);
                    state.lastCssHeading = seedRot;
                }
                const rlat = state.visual.lat != null ? state.visual.lat : state.autoCoords.lat;
                const rlon = state.visual.lon != null ? state.visual.lon : state.autoCoords.lon;
                state.mapObj.panTo([rlat, rlon], { animate: true, duration: 0.5 });
            }
        }
        // 1.17.7: silent, inactivity-based re-center. The old visible
        // "RECENTER IN 5s" chip + NOW button are gone (user report: annoying).
        // armSilentRecenter() is called after a gesture ENDS (dragend, last
        // pointerup, wheel step); every new interaction cancels/re-arms it,
        // so the panTo can never fire under a finger. The deadline field
        // stays as the single truth for "a relock is pending" (the mode
        // button / dragstart / relock all clear it through clearRecenter).
        function clearRecenter() {
            if (state._recenterTimer) { clearTimeout(state._recenterTimer); state._recenterTimer = null; }
            if (state._recenterLockTimer) { clearTimeout(state._recenterLockTimer); state._recenterLockTimer = null; }
            state._recenterDeadline = null;
        }
        const RECENTER_QUIET_MS = 5000;
        function armSilentRecenter() {
            if (state.tacticalMode < 1 || state.isMapLocked || !state.autoCoords || !state.mapObj) return;
            clearRecenter();
            state._recenterDeadline = Date.now() + RECENTER_QUIET_MS;
            state._recenterTimer = setTimeout(() => {
                // 1.17.7: self-null on fire (hygiene — a stale id must never
                // mask the real state from the clear/arm helpers).
                state._recenterTimer = null;
                if (!state.isMapLocked && state.tacticalMode > 0 && state.autoCoords && state.mapObj) {
                    const lat = state.visual.lat != null ? state.visual.lat : state.autoCoords.lat;
                    const lon = state.visual.lon != null ? state.visual.lon : state.autoCoords.lon;
                    // Silent: no chip, no countdown, no announcement. The
                    // track returns to center and re-locks on its own.
                    state.mapObj.panTo([lat, lon], { animate: true, duration: 0.5 });
                    state._recenterLockTimer = setTimeout(() => {
                        relockDriveMode();
                        state._recenterLockTimer = null;
                        state._recenterDeadline = null;
                    }, 600);
                } else {
                    state._recenterDeadline = null;
                }
            }, RECENTER_QUIET_MS);
        }

        // 1.17.5: the 1.17.4 speed-based zoom + auto-return is REMOVED. It was
        // an inferred "Google parity" behaviour, NOT a user requirement, and
        // it contradicted the documented free-zoom Drive Mode contract
        // (1.12.0): at speed the target fell to z16, so the map zoomed OUT on
        // its own, and a manual overview was overridden after 5 s. Drive Mode
        // now opens at the close fixed framing (z18) and NEVER changes zoom
        // by itself — only the driver's gesture or a genuine navigation
        // start moves it. (PR #1's z19 reverted 1.17.16: ~4x tile fetches
        // vs z18 against the 50MB SW budget; street-level framing lost
        // navigation context in screenshot review.)
        const DRIVE_ENTRY_ZOOM = 18;

        window.applyTacticalMode = function() {
            if (!state.mapObj) return;
            ensureSmoothVisualsLoop(); // 1.17.16: mode entry wakes a loop stopped by an exit
            if (state.tacticalMode > 0) {
                state.isMapLocked = true;
                if (state.scaleCtrl) state.scaleCtrl.addTo(state.mapObj);
                // DRIVE MODE — heading-up, GPS-locked, free pinch zoom.
                // 1.17.5 contract restored 1.17.16: one close, fixed entry framing (z18). No speed
                // ladder, no timed auto-return — zoom is the driver's. The
                // DRIVE_NORTH_Z threshold still eases rotation to north-up if
                // the driver zooms well out.
                const targetZoom = DRIVE_ENTRY_ZOOM;
                updateHTML(DOM.tacticalBtn, `<i class="fa-solid fa-car-side text-lg md:text-xl"></i>`);
                updateClass(DOM.tacticalBtn, `tap-48 map-ctl-btn w-12 h-12 md:w-14 md:h-14 rounded-xl flex items-center justify-center font-mono`);
                // 1.17.13 (a11y sweep): expose mode state + the action's name.
                DOM.tacticalBtn.setAttribute('aria-pressed', 'true');
                DOM.tacticalBtn.setAttribute('aria-label', 'Drive Mode active. Switch to Map Mode');
                if (state.visual.lat !== null) {
                    state.mapObj.setView([state.visual.lat, state.visual.lon], targetZoom, { animate: false });
                    state.lastSetViewLat = state.visual.lat; state.lastSetViewLon = state.visual.lon; state._lastSetViewTS = performance.now();
                }
                else if (state.autoCoords) {
                    state.mapObj.setView([state.autoCoords.lat, state.autoCoords.lon], targetZoom, { animate: false });
                    state.lastSetViewLat = state.autoCoords.lat; state.lastSetViewLon = state.autoCoords.lon; state._lastSetViewTS = performance.now();
                }
                // 1.12.0: seed the rotation on ENTRY — the rAF follow block may
                // be dormant (stationary pre-exit when parked without a route);
                // a driver entering Drive Mode must never see a north-up map
                // with a heading present. Same single-writer helper; honors the
                // overview threshold the same way the follow block does.
                // 1.13.2: threshold guard added — the no-coords path skips the
                // setView(z17), so an entry below DRIVE_NORTH_Z (Map-Mode zoom,
                // magnetometer active, GPS denied) previously seeded a heading
                // rotation on an overview map. Mirror the zoomend target logic.
                const entryRot = (state.mapObj.getZoom() < DRIVE_NORTH_Z || state.visual.heading === null)
                    ? 0
                    : state.visual.heading;
                const entryRotR = Math.round(entryRot * 10) / 10;
                if (entryRotR !== state.lastCssHeading) {
                    applyHudCssRotation(entryRotR);
                    state.lastCssHeading = entryRotR;
                }
            } else {
                // MAP MODE — north-up, free pan/zoom, route fit-bounds.
                state.isMapLocked = false;
                if (state.scaleCtrl) state.scaleCtrl.remove();
                // Reset also clears the popup + upright pane counter-rotation —
                // previously the panes kept the stale rotate(lastHeading) after
                // leaving tactical mode, tilting popups on a north-up map.
                applyHudCssRotation(0);
                // FIX: null the CSS gate alongside the reset — lastCssHeading
                // still held e.g. 45.2, so re-entering tactical at the same
                // heading skipped the write (gate false) and the map sat at
                // 0deg until the next 0.1-degree heading change.
                state.lastCssHeading = null;
                updateHTML(DOM.tacticalBtn, `<i class="fa-solid fa-map text-lg md:text-xl"></i>`);
                updateClass(DOM.tacticalBtn, "tap-48 map-ctl-btn w-12 h-12 md:w-14 md:h-14 rounded-xl flex items-center justify-center font-mono");
                DOM.tacticalBtn.setAttribute('aria-pressed', 'false');
                DOM.tacticalBtn.setAttribute('aria-label', 'Map Mode active. Switch to Drive Mode');
                if (state.currentRouteCoords && state.currentRouteCoords.length > 0) {
                    const bounds = L.latLngBounds(state.currentRouteCoords);
                    state.mapObj.fitBounds(bounds, { padding: [50, 50], animate: true });
                } else if (state.autoCoords) state.mapObj.setView([state.autoCoords.lat, state.autoCoords.lon], 14, {animate: true});
            }
        }

        function initMap(lat = 0, lon = 0) {
            if(state.mapObj) return;
            // 1.16.10 (rev): scrollWheelZoom + touchZoom off - we drive both
            // wheel and pinch ourselves below so the zoom can be anchored ON
            // THE PIN while GPS-locked.
            // zoomAnimation stays ON (Leaflet default): the animation is the
            // fallback frame that keeps the previous tiles on screen while the
            // new zoom level's tiles load. Disabling it (first-draft 1.16.10)
            // made every zoom-out go BLANK for the duration of the tile fetch
            // (rig-measured: loaded tiles 30 -> 1 mid-gesture).
            // zoomAnimationThreshold 6 (Leaflet default 4): a fast pinch spread
            // can jump past 4 levels between processed moves, and Leaflet then
            // routes the step through _resetView — instant, discarding the old
            // frame (exactly the blanking class animate:true prevents). 6 keeps
            // the animation on for every realistic gesture.
            state.mapObj = L.map('hud-map', { zoomControl: false, scrollWheelZoom: false, touchZoom: false, zoomAnimationThreshold: 6 }).setView([lat, lon], 14);
            state.lastSetViewLat = lat; state.lastSetViewLon = lon; state._lastSetViewTS = performance.now();
            ensureSmoothVisualsLoop(); // 1.17.16: cold-boot arming point — the boot-queued loop died on its no-map exit before initMap existed
            const zoomBy = (delta) => {
                const map = state.mapObj;
                if (!map) return;
                const zoom = map.getZoom();
                const next = Math.max(map.getMinZoom(), Math.min(map.getMaxZoom(), zoom + delta));
                if (next === zoom) return;
                const locked = state.tacticalMode > 0 && state.isMapLocked && !!state.autoCoords;
                const anchor = locked
                    ? [state.visual.lat !== null ? state.visual.lat : state.autoCoords.lat,
                       state.visual.lon !== null ? state.visual.lon : state.autoCoords.lon]
                    : map.getCenter();
                map.setZoomAround(anchor, next, { animate: true });
                armSilentRecenter();
            };
            const zoomInBtn = document.getElementById('map-zoom-in');
            const zoomOutBtn = document.getElementById('map-zoom-out');
            if (zoomInBtn) zoomInBtn.onclick = () => zoomBy(1);
            if (zoomOutBtn) zoomOutBtn.onclick = () => zoomBy(-1);
            const recenterBtn = document.getElementById('map-recenter-btn');
            if (recenterBtn) recenterBtn.onclick = () => {
                if (!state.mapObj || !state.autoCoords) return;
                if (state.tacticalMode > 0) {
                    relockDriveMode();
                    return;
                }
                const center = [
                    state.visual.lat !== null ? state.visual.lat : state.autoCoords.lat,
                    state.visual.lon !== null ? state.visual.lon : state.autoCoords.lon
                ];
                state.mapObj.panTo(center, { animate: true, duration: 0.45 });
            };
            // 1.16.10 (rev): wheel zoom anchored ON THE PIN while GPS-locked.
            // Leaflet's own ScrollZoom zooms around the gesture point, so an
            // anchor away from the pin translates the whole map laterally for
            // the duration of the gesture ("when zooming out why it's moving
            // side ways" - user report 2026-10-30). Zooming around the PIN
            // means the anchor IS the pin: the slide never happens, so there is
            // nothing to correct afterwards (the zoomend re-center below stays
            // as the pinch-path safety net). Every other state (Map Mode,
            // drag-unlocked browse) replicates Leaflet's own gesture-anchored
            // behaviour by zooming around the pointer's own container point.
            // Wheel deltas accumulate to ~60px per step (Leaflet's
            // wheelPxPerZoomLevel parity): the first version stepped one full
            // level per EVENT, so a precision touchpad (60-120 events/s at
            // 1-4px) railed the zoom to max in ~1s, and deltaY === 0
            // (shift+wheel) mapped to a phantom zoom-out.
            let _wheelAcc = 0;
            const _zoomWheel = (e) => {
                if (!state.mapObj || e.ctrlKey) return; // ctrl+wheel = browser page zoom
                e.preventDefault();
                const px = e.deltaY * (e.deltaMode === 1 ? 20 : e.deltaMode === 2 ? 100 : 1);
                _wheelAcc += px;
                if (Math.abs(_wheelAcc) < 60) return;
                const dir = _wheelAcc < 0 ? 1 : -1;
                _wheelAcc = 0;
                const next = state.mapObj.getZoom() + dir;
                const locked = state.tacticalMode > 0 && state.isMapLocked && !!state.autoCoords;
                const anchor = locked
                    ? [state.visual.lat !== null ? state.visual.lat : state.autoCoords.lat,
                       state.visual.lon !== null ? state.visual.lon : state.autoCoords.lon]
                    : state.mapObj.containerPointToLatLng(state.mapObj.mouseEventToContainerPoint(e));
                state.mapObj.setZoomAround(anchor, next, { animate: true });
                // 1.17.7: every wheel step restarts the quiet window — the
                // silent recenter can never land while the driver is zooming.
                armSilentRecenter();
            };
            state.mapObj.getContainer().addEventListener('wheel', _zoomWheel, { passive: false });
            // 1.17.5: screen-locked zoom/ground-scale feedback. Leaflet's own
            // scale control is a child of the 150%-oversized, CSS-rotated
            // #hud-map (rig-measured OUTSIDE the visible wrapper and tilted),
            // so it cannot tell the driver how far they zoomed. This reads
            // Leaflet's own projection: metres across 100 container px at the
            // current zoom (the same basis Leaflet's scale control uses).
            // Writes are key-guarded and event-cadence only — never per frame.
            const _showZoomScale = () => {
                if (!DOM.zoomScaleChip || !DOM.zoomScaleText || !state.mapObj) return;
                const map = state.mapObj;
                const size = map.getSize();
                const cx = size.x / 2, cy = size.y / 2;
                const a = map.containerPointToLatLng(L.point(cx - 50, cy));
                const b = map.containerPointToLatLng(L.point(cx + 50, cy));
                const metres = map.distance(a, b);
                if (!Number.isFinite(metres) || metres <= 0) return;
                const scaleTxt = metres >= 1000
                    ? (metres / 1000).toFixed(metres >= 10000 ? 0 : 1) + ' KM'
                    : (Math.round(metres / 10) * 10) + ' M';
                const txt = 'Z' + (Math.round(map.getZoom() * 10) / 10) + ' · ' + scaleTxt;
                if (txt !== state._zoomChipText) {
                    updateText(DOM.zoomScaleText, txt);
                    state._zoomChipText = txt;
                }
                DOM.zoomScaleChip.classList.remove('hidden');
                if (state._zoomChipTimer) clearTimeout(state._zoomChipTimer);
                state._zoomChipTimer = setTimeout(() => {
                    state._zoomChipTimer = null;
                    if (DOM.zoomScaleChip) DOM.zoomScaleChip.classList.add('hidden');
                }, 3500);
            };
            // 1.17.13 (perf sweep): zoomend only. Both events carried the same
            // level per step, so every pinch step ran the projections twice.
            // The chip is visual feedback (no live region since 1.17.13) and
            // updates when the gesture settles.
            state.mapObj.on('zoomend', _showZoomScale);
            // 1.17.3: EVERY initMap caller must enter Drive Mode. The async
            // paths (watch first fix, boot one-shots, processNodes rescue) used
            // to leave the map at the z14 init zoom while tacticalMode already
            // defaulted to 1 — the driver saw an overview map with a Drive Mode
            // button. Only the "GPS fixed before boot" path called
            // applyTacticalMode. Entering here makes all paths consistent.
            if (state.tacticalMode > 0 && state.isMapLocked) window.applyTacticalMode();
// 1.16.10 (rev): pinch zoom is PIN-ANCHORED and COMMIT-ONLY. The wheel handler
// above fixed the desktop path; on the phone the zoom gesture is a PINCH, and
// Leaflet's own TouchZoom (disabled via touchZoom:false) scales around the
// touch MIDPOINT — a pinch away from the pin slides the map laterally
// ("zooming out moves my location sideways") and re-renders tiles at the
// gesture zoom, which shows as blank patches at uncached levels.
// Ours: nothing happens during the gesture (the map is frozen — there is
// nothing to slide and nothing to blank), and on gesture end ONE animated,
// pin-anchored setZoomAround commits the level, with Leaflet's animation
// holding the previous frame while the new level's tiles load.
// A live CSS-scale preview was tried first and rig-rejected: Leaflet owns the
// tile-pane transform (its panPositions/setPosition fight any preview scale —
// measured: 28-121px dot drift + coverage still dipping). Commit-only is the
// stable, honest trade: the zoom lands as a discrete animated step instead of
// a live finger-scaled zoom. If live-scale feel is ever wanted, it needs a
// gesture-owned pane layer, not Leaflet's.
const _pinch = { pts: new Map(), startDist: 0, startZoom: 0, lockedAtStart: false, lastZoom: 0, snap: 1, commitAt: 0 };
const _PINCH_ANCHOR = [0, 0]; // reused anchor buffer (Leaflet converts synchronously - _PAN_TO_LATLON precedent)
const _pinchLocked = () => state.tacticalMode > 0 && state.isMapLocked && !!state.autoCoords;
// The zoom anchor for a move: the pin while GPS-locked; otherwise the touch
// MIDPOINT so the point between the fingers stays put (the first live version
// fell back to setZoom(), which zooms around the SCREEN CENTRE - the content
// slid under the fingers in Map Mode). Mouse events are synthesised from the
// stored midpoints: mouseEventToContainerPoint reads only clientX/clientY and
// performs the container-offset conversion containerPointToLatLng alone misses.
const _pinchAnchor = (cxp, cyp) => {
    if (_pinch.lockedAtStart && state.autoCoords) {
        _PINCH_ANCHOR[0] = state.visual.lat !== null ? state.visual.lat : state.autoCoords.lat;
        _PINCH_ANCHOR[1] = state.visual.lon !== null ? state.visual.lon : state.autoCoords.lon;
        return _PINCH_ANCHOR;
    }
    return state.mapObj.containerPointToLatLng(state.mapObj.mouseEventToContainerPoint({ clientX: cxp, clientY: cyp }));
};
state.mapObj.getContainer().addEventListener('pointerdown', (e) => {
    // 1.17.7: a new touch cancels the silent-recenter quiet window — the
    // panTo can never fire while a finger is down (wheel steps re-arm it).
    clearRecenter();
    if (e.pointerType === 'mouse') return; // mouse zoom is the wheel path above
    if (e.isPrimary && _pinch.pts.size > 0) {
        // A primary pointerdown starts a NEW gesture: prune any entries a
        // missed pointerup/pointercancel left behind (a ghost entry made the
        // next first-finger touch look like the second finger of the old
        // gesture — bogus startDist, drag left disabled, stale lock snapshot —
        // and nothing ever pruned it) and restore the gesture-scope state
        // those orphans skipped.
        _pinch.pts.clear();
        _pinch.startDist = 0;
        if (state.mapObj.dragging) state.mapObj.dragging.enable();
        if (state.mapObj.options.zoomSnap !== _pinch.snap) state.mapObj.options.zoomSnap = _pinch.snap;
    }
    if (_pinch.pts.size === 0) _pinch.lockedAtStart = _pinchLocked(); // snapshot before any drag can clear the lock
    if (_pinch.pts.size >= 2) return; // track at most two pointers — a third finger must not re-baseline the gesture
    _pinch.pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (_pinch.pts.size === 2 && state.mapObj) {
        const p = Array.from(_pinch.pts.values());
        _pinch.startDist = Math.hypot(p[0].x - p[1].x, p[0].y - p[1].y);
        _pinch.startZoom = _pinch.lastZoom = state.mapObj.getZoom();
        // Fractional zoom during the gesture (what Leaflet's own TouchZoom
        // does by zeroing zoomSnap): the map responds continuously under the
        // fingers instead of waiting for the release, so the gesture never
        // reads as disconnected. Restored at gesture end.
        _pinch.snap = state.mapObj.options.zoomSnap;
        state.mapObj.options.zoomSnap = 0;
        // Freeze Leaflet's Drag — it grabs the FIRST pointer and would drag
        // the map for the whole two-finger gesture (that drag IS the sideways
        // slide). One-finger pan is restored at gesture end.
        if (state.mapObj.dragging) state.mapObj.dragging.disable();
        e.preventDefault(); // swallow the browser's native pinch-zoom
    }
}, { passive: false });
state.mapObj.getContainer().addEventListener('pointermove', (e) => {
    if (!_pinch.pts.has(e.pointerId)) return;
    _pinch.pts.set(e.pointerId, { x: e.clientX, y: e.clientY }); // always track (positions feed the release span)
    if (!state.mapObj || _pinch.pts.size < 2 || _pinch.startDist <= 0) return;
    e.preventDefault();
    const p = Array.from(_pinch.pts.values());
    const d = Math.hypot(p[0].x - p[1].x, p[0].y - p[1].y);
    if (d <= 8) return;
    // Live, anchored zoom. animate:true is load-bearing: the transition holds
    // the previous frame while the new level's tiles load, so a continuous
    // pinch never blanks. The ~110ms cooldown matches the 0.12s zoom
    // transition — Leaflet silently drops setZoomAround while a zoom
    // animation is in flight, so without it ~90% of the calls pay the full
    // prelude (projections + allocations) only to be discarded.
    const nowMs = performance.now();
    if (nowMs - _pinch.commitAt < 110) return;
    _pinch.commitAt = nowMs;
    const target = _pinch.startZoom + Math.log2(d / _pinch.startDist);
    _pinch.lastZoom = target;
    const mid = { x: (p[0].x + p[1].x) / 2, y: (p[0].y + p[1].y) / 2 };
    state.mapObj.setZoomAround(_pinchAnchor(mid.x, mid.y), target, { animate: true });
}, { passive: false });
const _pinchEnd = (e) => {
    if (!_pinch.pts.has(e.pointerId)) return;
    // Final span from BOTH fingers' LAST KNOWN positions (stored on every
    // pointermove). The pointerup event's own clientX/Y must NOT be used:
    // browsers can zero or stale them for a released touch pointer — that
    // made a pinch-IN (zoom out) compute a huge span and commit as a zoom-IN
    // (user report 2026-10-31: "when i zoom out its still zooming in").
    const both = Array.from(_pinch.pts.values());
    _pinch.pts.delete(e.pointerId);
    if (both.length === 2 && state.mapObj) {
        const dist = Math.hypot(both[0].x - both[1].x, both[0].y - both[1].y);
        const startDist = _pinch.startDist;
        _pinch.startDist = 0;
        if (state.mapObj.dragging) state.mapObj.dragging.enable();  // one-finger pan restored
        if (state.mapObj.options.zoomSnap !== _pinch.snap) state.mapObj.options.zoomSnap = _pinch.snap;
        if (dist > 8 && startDist > 0) {
            // Always end on a clean INTEGER level (the tiles for it are
            // already streaming from the live updates). The first version
            // skipped the commit when the last live target already rounded to
            // the same integer — which could leave the map at a FRACTIONAL
            // zoom forever — and its free-state anchor called
            // mapObj.containerPoint(), which is NOT a Leaflet method: every
            // free-state commit threw a TypeError before zooming. Both fixed
            // here; the commit is a near no-op when the levels already match.
            const target = Math.round(_pinch.startZoom + Math.log2(dist / startDist));
            const mid = { x: (both[0].x + both[1].x) / 2, y: (both[0].y + both[1].y) / 2 };
            state.mapObj.setZoomAround(_pinchAnchor(mid.x, mid.y), target, { animate: true });
        }
    }
    // 1.17.7: the quiet window starts only when the LAST finger leaves — a
    // sustained pinch (or a finger still down) never gets a silent pan.
    if (_pinch.pts.size === 0) armSilentRecenter();
};
state.mapObj.getContainer().addEventListener('pointerup', _pinchEnd);
state.mapObj.getContainer().addEventListener('pointercancel', _pinchEnd);
            // FIX: custom pane for markers that must stay screen-upright while
            // tactical mode rotates the map (fuel-pitstop icons, route waypoint
            // dots, intercept node labels). z=590 sits below markerPane (600) so
            // the green user dot still draws on top. applyHudCssRotation
            // counter-rotates this pane by +heading alongside the popup pane.
            const uprightPane = state.mapObj.createPane('uprightPane');
            uprightPane.style.zIndex = 590;
            // 1.17.6: TRUE-COLOR CARTOGRAPHY — no darkening filter on the tile
            // pane. The old invert(100%) CSS hack on these light OSM tiles
            // turned the WHITE roads near-black on the dark background: the
            // road the driver must follow was the darkest thing on the map
            // ("the map is too dark... the road must be very visible"). The
            // map now renders its real colors — roads are the BRIGHTEST map
            // feature, day and night (night only dims the whole pane gently
            // for glare; dimming preserves the road-over-land order). A
            // CartoDB Dark Matter swap was attempted first and rig-REJECTED:
            // its tiles answered "API KEY REQUIRED" (probe doctrine — caught
            // before ship). OSM standard stays: keyless, honest, legible.
            L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
                attribution: '© OSM', maxZoom: 22, maxNativeZoom: 18,
                // 1.17.9: detectRetina OFF. Measured 30 tile requests for two
                // wheel steps at DPR 3 — Leaflet's retina mode requests zoom+1
                // tiles (4× the fetches) for crispness the driver cannot use at
                // speed. Roads are high-contrast true-color; latency matters
                // more. keepBuffer 8 stays for fast-pan coverage.
                detectRetina: false, keepBuffer: 8, updateWhenIdle: false, updateWhenZooming: true, updateInterval: 25
                // 1.16.10 (rev3): was 100. The tile layer paces its refresh
                // during a zoom; at 100ms a live pinch waited up to a tenth of a
                // second per level before new tiles even started (the "high
                // ping" feeling). 25ms starts the fetch 4x sooner mid-gesture.
            }).addTo(state.mapObj);
            state.scaleCtrl = L.control.scale({position: 'bottomleft', metric: true, imperial: false});
            state.mapObj.on('dragstart', () => {
                // 1.17.7: single clear — cancels the quiet-window pan AND the
                // 600ms re-lock, so a new drag can never be yanked mid-finger.
                clearRecenter();
                state.isMapLocked = false;
                // Dragging must NOT rotate the map. The map's rotation is purely
                // heading-driven (smoothVisualsLoop writes rotate(-heading) when
                // isMapLocked && tacticalMode>=1). During a drag isMapLocked=false,
                // so the heading-follow block is dormant — the existing rotation
                // stays frozen at whatever heading it last wrote, regardless of
                // the pan gesture. No rotate(0deg) reset, no hud-rotating smear.
                // lastCssHeading is cleared so that on re-lock the heading-follow
                // loop re-seeds the transform from the current visual heading
                // instead of trusting a stale value from before the drag.
                state.lastCssHeading = null;
                // ROTATED-FRAME DRAG COMPENSATION
                // When tactical mode rotates #hud-map by rotate(-heading), Leaflet's
                // Draggable applies finger deltas (dx, dy) verbatim as
                // setPosition(pane, _startPos + (dx, dy)). Because the parent is
                // rotated, the on-screen shift becomes R_css(-heading) * (dx, dy) —
                // i.e. the visible motion is rotated AWAY from the finger direction
                // by the heading angle (drag-right shows as drag-down at h=90°, etc).
                // To make the on-screen motion follow the finger exactly, we rotate
                // the inner delta by +heading *before* Leaflet calls setPosition,
                // so the parent's R_css(-heading) and our R_css(+heading) cancel and
                // the on-screen delta equals the finger delta. This only touches the
                // *pan delta*, never the rotation transform — rotation stays purely
                // heading-driven. No-op when tacticalMode==0 (north-up): visual
                // heading rotation is skipped, identity transform, finger=screen.
                //
                // Hooked on the Draggable's `predrag` event — the same official
                // extension point Leaflet itself uses for worldCopyJump
                // (_onPreDragWrap). _draggable is created lazily on first
                // interaction, so we install the hook here on first dragstart.
                if (!state._panRotateHookInstalled && state.mapObj.dragging && state.mapObj.dragging._draggable) {
                    state.mapObj.dragging._draggable.on('predrag', (e) => {
                        // FIX: compensate with the rotation ACTUALLY APPLIED to
                        // the map (frozen at dragstart when isMapLocked is
                        // released) — NOT the live lerped heading, which keeps
                        // tracking the vehicle during the drag and would steer
                        // the map away from the finger by the accumulated
                        // heading delta.
                        const h = state.appliedHudRot || 0;
                        if (state.tacticalMode < 1 || h === 0) return;
                        const d = state.mapObj.dragging._draggable;
                        // _newPos = _startPos + (finger delta). Recompute the delta,
                        // rotate it by +h, re-add _startPos so Leaflet still owns
                        // the value but the on-screen motion tracks the finger.
                        const dx = d._newPos.x - d._startPos.x;
                        const dy = d._newPos.y - d._startPos.y;
                        const rad = h * (Math.PI / 180);
                        const cos = Math.cos(rad), sin = Math.sin(rad);
                        // CSS rotate matrix (y-down): (x', y') = (x cos − y sin, x sin + y cos).
                        d._newPos.x = d._startPos.x + (dx * cos - dy * sin);
                        d._newPos.y = d._startPos.y + (dx * sin + dy * cos);
                    });
                    state._panRotateHookInstalled = true;
                }
                updateHTML(DOM.tacticalBtn, `<i class="fa-solid fa-location-crosshairs text-xl md:text-2xl opacity-70 hover:opacity-100 transition-opacity"></i>`);
                updateClass(DOM.tacticalBtn, "tap-48 map-ctl-btn w-12 h-12 md:w-14 md:h-14 rounded-xl flex items-center justify-center font-mono");
                DOM.tacticalBtn.setAttribute('aria-pressed', 'false');
                DOM.tacticalBtn.setAttribute('aria-label', 'Map unlocked. Re-lock to Drive Mode');
            });
            state.mapObj.on('dragend', () => {
                // 1.17.7: silent recenter starts its quiet window when the
                // gesture ENDS. The 1.13.2 no-setView re-lock is preserved in
                // relockDriveMode (the driver's pinch-chosen zoom survives);
                // only the visible countdown/NOW chip is gone.
                armSilentRecenter();
            });
            // 1.12.0: crossing the Drive Mode overview threshold must re-evaluate
            // the rotation IMMEDIATELY. Writing via the single-writer helper
            // (applyHudCssRotation) keeps the visual-audit V1 contract — and it
            // must not depend on the rAF loop staying alive: the stationary
            // pre-exit in smoothVisualsLoop can skip the follow block entirely
            // when parked without a route, which would leave the zoomed-out map
            // upside-down until the next heading change.
            // 1.13.0: zooming in a GPS-LOCKED mode must also RE-CENTER on the
            // user — Leaflet zooms around the gesture point (cursor / pinch
            // midpoint), and with the position deadband untripped (you didn't
            // move) nothing re-centered the map afterward, so the pin drifted
            // off-center after every zoom (user report 2026-09-25). Google
            // navigation keeps you anchored; panTo on zoomend does the same.
            // 1.17.9: gesture-scoped zoom flag. Wheel/pinch emit a zoom for
            // every step; hold the follow pan for the whole burst + 250 ms.
            state.mapObj.on('zoomstart', () => {
                state._zooming = true;
                if (state._zoomResumeTimer) { clearTimeout(state._zoomResumeTimer); state._zoomResumeTimer = null; }
            });
            state.mapObj.on('zoomend', () => {
                if (state._zoomResumeTimer) clearTimeout(state._zoomResumeTimer);
                state._zoomResumeTimer = setTimeout(() => {
                    state._zoomResumeTimer = null;
                    state._zooming = false;
                }, 250);
                if (state.tacticalMode > 0) {
                    const overviewNorth = state.mapObj.getZoom() < DRIVE_NORTH_Z;
                    const target = (overviewNorth || state.visual.heading === null) ? 0 : state.visual.heading;
                    // 1.17.9: 0.5° — same gate as the rAF writer.
                    const targetR = Math.round(target * 2) / 2;
                    // 1.14.1: lock-gate the rotation write. While drag-unlocked
                    // the map's rotation is FROZEN by contract (dragstart
                    // comment: "the existing rotation stays frozen at whatever
                    // heading it last wrote") — but lastCssHeading is nulled at
                    // dragstart, so this gate was always true during a browse
                    // and a pinch snapped the map to the LIVE heading under
                    // the user's fingers while the frozen arrow stayed behind
                    // (reads as the sideways-arrow bug for up to 5s). The
                    // relock seed re-syncs rotation honoring DRIVE_NORTH_Z.
                    if (state.isMapLocked && targetR !== state.lastCssHeading) {
                        applyHudCssRotation(targetR);
                        state.lastCssHeading = targetR;
                    }
                    // Re-center while locked: keep the user anchored through zooms.
                    reAnchorZoomToUser();
                }
            });
            // 1.16.10: re-anchor on EVERY zoom step, not just the end. Leaflet
            // zooms around the gesture point (wheel position / pinch midpoint),
            // so an anchor away from the pin slides the whole map laterally
            // while the gesture runs; the 1.13.1 zoomend re-center corrected
            // only the END state — with the zoom animation enabled that landed
            // up to ~1.4s AFTER the last gesture event, so the map sat visibly
            // sideways for the entire zoom and then snapped back (user report
            // 2026-10-30: "when zooming out why it's moving side ways"). Map Mode
            // (tacticalMode 0) and drag-unlocked browsing keep the free-map
            // semantics: the gate below declines, zoom stays gesture-anchored.
            // 1.16.10 (rev): the per-step 'zoom' listener was REMOVED — with
            // the animation restored it would fight the zoom animation (a
            // panTo mid-animation cancels the fallback frame and blanks the
            // map). The wheel path no longer needs any correction (it zooms
            // about the pin, see initMap); this helper now serves only the
            // zoomend safety net for the pinch path and the dormant-loop
            // rotation re-sync.
            function reAnchorZoomToUser() {
                if (state.tacticalMode > 0 && state.isMapLocked && state.autoCoords && state.mapObj) {
                    const clat = state.visual.lat !== null ? state.visual.lat : state.autoCoords.lat;
                    const clon = state.visual.lon !== null ? state.visual.lon : state.autoCoords.lon;
                    state.mapObj.panTo([clat, clon], { animate: false, duration: 0 });
                }
            }
            // Restore the radar-overlay preference from last session and apply
            // as soon as a frame is available (frames cache fills on the first
            // radar fetch; refreshRadarOverlay is a cheap no-op until then).
            try {
                localforage.getItem('radar_overlay_on').then(on => {
                    if (on === true) {
                        state.radarOverlayOn = true;
                        if (DOM.radarOverlayBtn) {
                            updateClass(DOM.radarOverlayBtn, "tap-48 bg-surface-800 border-2 border-brand-blue text-brand-blue w-11 h-11 rounded-full flex items-center justify-center transition-all shadow-[0_0_12px_rgba(59,130,246,0.45)]");
                        }
                        syncRadarLegend();
                        refreshRadarOverlay();
                    }
                }).catch(() => {});
            } catch (_) { /* best-effort */ }
            DOM.hudMap.classList.add('hud-idle');
            visualLastMarkerTX = lat; visualLastMarkerTY = lon;
            state.userMarker = L.marker([lat, lon], {
                icon: L.divIcon({
                    className: 'bg-transparent smooth-glide',
                    html: `<div class="relative flex items-center justify-center w-8 h-8" style="transform: rotate(var(--user-heading, 0deg));"><div class="user-dot absolute bg-brand-success border-[3px] border-white rounded-full w-5 h-5 shadow-[0_0_15px_rgba(34,197,94,0.8)] transition-all duration-300"></div><svg class="user-arrow absolute w-7 h-7 drop-shadow-[0_0_12px_rgba(34,197,94,1)] opacity-0 scale-50 transition-all duration-300" viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="1.5"><path d="M12 2L20 21L12 17L4 21L12 2Z" fill="#22c55e" stroke="white" stroke-width="1.5"/></svg></div>`,
                    iconSize: [32, 32], iconAnchor: [16, 16]
                }), zIndexOffset: 1000
            }).addTo(state.mapObj);
            window.applyTacticalMode();
        }

        function handleRouteError(e) {
            console.warn("Routing error intercepted at top level:", e);
            updateText(DOM.statusEl, "ROUTING SERVER UNAVAILABLE");
            updateClass(DOM.statusEl, "text-xs md:text-sm font-bold text-brand-red uppercase tracking-widest bg-brand-red/10 px-2 py-1 md:px-3 md:py-1.5 rounded-lg border-2 border-brand-red/30");
        }

        function initRoute(existingWaypoints = null) {
            if (!state.autoCoords || !state.targetCoords || !state.mapObj) return;
            if (state.routeCtrl) state.mapObj.removeControl(state.routeCtrl);
            let wps;
            if (existingWaypoints) { wps = existingWaypoints; }
            else if (state.customRouteWaypoints && state.customRouteWaypoints.length > 1) { wps = [...state.customRouteWaypoints]; }
            else { wps = [L.latLng(state.autoCoords.lat, state.autoCoords.lon), L.latLng(state.targetCoords.lat, state.targetCoords.lon)]; }
            state.routeCtrl = L.Routing.control({
                waypoints: wps, router: new SmartRouter(),
                lineOptions: { styles: [{ color: '#3b82f6', weight: 6, opacity: 0.9 }] },
                show: false, addWaypoints: false, fitSelectedRoutes: false,
                createMarker: function(i, wp) {
                    if (i === 0) return null;
                    return L.marker(wp.latLng, { pane: 'uprightPane', icon: L.divIcon({ className: 'bg-brand-red border-2 border-white rounded-full w-5 h-5 shadow-[0_0_15px_rgba(239,68,68,0.8)] animate-pulse', iconSize: [20, 20] }) });
                }
            }).addTo(state.mapObj);
            // 1.17.13 (lifecycle sweep): identity-guard the callbacks. LRM never
            // aborts an in-flight router request on removeControl, so a CLEAR or
            // a new destination mid-route could let the OLD control's late
            // routesfound resurrect the cleared route (totals, markers, intel).
            const _ctrl = state.routeCtrl;
            _ctrl.on('routesfound', (e) => { if (state.routeCtrl === _ctrl) updateRouteStatus(e); });
            _ctrl.on('routingerror', (e) => { if (state.routeCtrl === _ctrl) handleRouteError(e); });
        }

        function updateInterceptMarkersPool(waypoints) {
            if (!state.mapObj) return;
            while (state.interceptMarkers.length < waypoints.length) {
                const marker = L.marker([0, 0], { pane: 'uprightPane', icon: L.divIcon({ className: 'bg-transparent', html: '', iconSize: [0, 0] }), zIndexOffset: 500 }).addTo(state.mapObj);
                state.interceptMarkers.push({ marker: marker, inUse: false, displayState: 'initial' });
            }
            for (let i = 0; i < waypoints.length; i++) {
                const wp = waypoints[i];
                const pItem = state.interceptMarkers[i];
                // PERF: per-item write cache — the 5-min intel refresh re-runs this
                // with byte-identical waypoints; setLatLng + setIcon (a fresh
                // L.divIcon whose createIcon re-parses the HTML template) were
                // applied unconditionally every refresh. Skipped when the id /
                // coords didn't change (ids only change on route recompute).
                if (pItem._cLat !== wp.lat || pItem._cLon !== wp.lon) {
                    pItem.marker.setLatLng([wp.lat, wp.lon]);
                    pItem._cLat = wp.lat; pItem._cLon = wp.lon;
                }
                if (pItem._cId !== wp.id) {
                    pItem.marker.setIcon(L.divIcon({
                        className: 'bg-transparent',
                        html: `<div class="relative flex items-center justify-center -ml-3 -mt-3"><div class="absolute w-4 h-4 bg-brand-teal rounded-full animate-ping opacity-60"></div><div class="relative z-10 w-2 h-2 bg-brand-teal rounded-full border border-black shadow-[0_0_8px_rgba(20,184,166,1)]"></div><div class="node-label absolute top-4 bg-surface-900 border border-brand-teal text-brand-teal text-[10px] font-black px-1.5 py-0.5 rounded shadow-lg whitespace-nowrap opacity-90">N-${sanitizeHTML(wp.id)}</div></div>`,
                        iconSize: [0, 0]
                    }));
                    pItem._cId = wp.id;
                }
                // Skip the marker.getElement() lookup when display is already 'block'
                // — getElement() is cheap (returns the cached _icon ref) but is
                // still a property-chain fcall we don't need when most passes
                // are stable. pItem.displayState tracks the last set value.
                if (pItem.displayState !== 'block') {
                    const el = pItem.marker.getElement();
                    if (el && el.style.display !== 'block') el.style.display = 'block';
                    pItem.displayState = 'block';
                }
                pItem.inUse = true;
            }
            for (let i = waypoints.length; i < state.interceptMarkers.length; i++) {
                const mi = state.interceptMarkers[i];
                if (mi.inUse) {
                    if (mi.displayState !== 'none') {
                        const el = mi.marker.getElement();
                        if (el && el.style.display !== 'none') el.style.display = 'none';
                        mi.displayState = 'none';
                    }
                    mi.inUse = false;
                }
            }
        }

        window.handlePasteAndLoad = async function() {
            try {
                let clipText = "";
                try { clipText = await navigator.clipboard.readText(); }
                catch (err) { console.warn("Clipboard restricted. Applying manual fallback.", err); clipText = prompt("Paste the target link here:"); }
                if (clipText && (clipText.includes('http') || clipText.includes('maps'))) {
                    DOM.gmapsPasteBtn.classList.add('animate-pulse');
                    await processGMapLink(clipText);
                    DOM.gmapsPasteBtn.classList.remove('animate-pulse');
                } else if (clipText) {
                    updateText(DOM.statusEl, "INVALID LINK FORMAT");
                    updateClass(DOM.statusEl, "text-xs md:text-sm font-bold text-brand-warning uppercase tracking-widest bg-brand-warning/10 px-2 py-1 md:px-3 md:py-1.5 rounded-lg border-2 border-brand-warning/30");
                }
            } catch (err) {
                console.warn("Link parsing pipeline failed:", err);
                updateText(DOM.statusEl, "SYSTEM ERROR: PASTE FAILED");
                updateClass(DOM.statusEl, "text-xs md:text-sm font-bold text-brand-red uppercase tracking-widest bg-brand-red/10 px-2 py-1 md:px-3 md:py-1.5 rounded-lg border-2 border-brand-red/30");
            }
        };

        // Geocoding search (Open-Meteo sibling, keyless): type a place name,
        // pick a result, and it enters the SAME activateLiveNavigation path
        // as a pasted link. Null-safe throughout; a failed search just shows
        // NO MATCHES and never touches navigation state.
        let _geoSeq = 0;
        window.handleGeoSearch = async function() {
            const mySeq = ++_geoSeq;
            const input = DOM.geoSearchInput, box = DOM.geoSearchResults;
            if (!input || !box) return;
            const q = (input.value || '').trim();
            if (q.length < 2) { box.classList.add('hidden'); return; }
            updateHTML(box, `<div class="px-3 py-2 text-gray-400 text-xs font-bold uppercase tracking-widest"><i class="fa-solid fa-spinner fa-spin mr-2"></i>SEARCHING...</div>`);
            box.classList.remove('hidden');
            const j = await fetchSiblingJSON('geo', `${CONFIG.geoApi}?name=${encodeURIComponent(q)}&count=5&language=en&format=json`);
            if (mySeq !== _geoSeq) return; // stale response loses to the newer search
            const list = (j && Array.isArray(j.results) ? j.results : [])
                .filter(r => typeof r.latitude === 'number' && typeof r.longitude === 'number')
                .slice(0, 5);
            if (!list.length) {
                updateHTML(box, `<div class="px-3 py-2 text-brand-warning text-xs font-bold uppercase tracking-widest"><i class="fa-solid fa-circle-xmark mr-2"></i>NO MATCHES</div>`);
                return;
            }
            // 1.16.7: distance-to-user on each row — for a driving app the "how
            // far" is the primary discriminator between same-named places (the
            // geocoder returns worldwide matches). Right-aligned, gray; hidden
            // when the position is unknown.
            updateHTML(box, list.map((r, i) => {
                const label = sanitizeHTML([r.name, r.admin1, r.country].filter(Boolean).join(', '));
                let distHtml = '';
                if (state.autoCoords && Number.isFinite(state.autoCoords.lat) && Number.isFinite(state.autoCoords.lon)) {
                    const dKm = fastDistance(state.autoCoords.lat, state.autoCoords.lon, r.latitude, r.longitude) / 1000;
                    if (Number.isFinite(dKm)) distHtml = `<span class="text-gray-400 font-mono shrink-0">${dKm < 10 ? dKm.toFixed(1) : Math.round(dKm)} km</span>`;
                }
                return `<button data-geo-i="${i}" class="flex items-center justify-between gap-3 w-full text-left px-3 py-2 text-xs font-bold text-gray-200 uppercase tracking-widest hover:bg-surface-800 hover:text-white border-b border-surface-800 last:border-0"><span class="min-w-0 truncate">${label}</span>${distHtml}</button>`;
            }).join(''));
            box.querySelectorAll('[data-geo-i]').forEach(b => b.addEventListener('click', () => {
                const r = list[Number(b.getAttribute('data-geo-i'))];
                box.classList.add('hidden'); input.value = '';
                if (r) window.activateLiveNavigation(r.latitude, r.longitude);
            }));
        };
        // Outside-dismiss for the results dropdown, bound ONCE at module eval
        // (not per search — the nodes are replaced each render and GC with
        // their per-result listeners). The search button/input/result clicks
        // are excluded so opening or picking never instantly self-closes.
        document.addEventListener('click', (e) => {
            const bx = DOM.geoSearchResults;
            if (!bx || bx.classList.contains('hidden')) return;
            const t = e.target;
            if (t && t.closest && (t.closest('#geo-search-results') || t.closest('#geo-search-input') || t.closest('#geo-search-btn'))) return;
            bx.classList.add('hidden');
        });

        async function processGMapLink(url) {
            updateText(DOM.statusEl, "DECRYPTING TARGET...");
            updateClass(DOM.statusEl, "text-xs md:text-sm font-bold text-brand-blue uppercase tracking-widest bg-brand-blue/10 px-2 py-1 md:px-3 md:py-1.5 rounded-lg border-2 border-brand-blue/30 animate-pulse");
            try {
                const res = await fetchWithRetry(`${CONFIG.edgeProxy}?url=${encodeURIComponent(url)}`, { priority: 'high', timeout: 20000 }, 2, 500);
                const payloadData = await res.json();
                if (payloadData.error) throw new Error(payloadData.error);
                let rawUrl = payloadData.url || "";
                // GMaps payloads may be already-decoded or single-encoded; both
                // shapes must pass through, so a decode failure is the "still
                // encoded once" path.
                try { rawUrl = decodeURIComponent(rawUrl); } catch(e) { console.debug('rawUrl decodeURIComponent skipped (intentional silencer):', e && e.message); }
                let rawHtml = payloadData.html || "";
                try { rawHtml = decodeURIComponent(rawHtml); } catch(e) { console.debug('rawHtml decodeURIComponent skipped (intentional silencer):', e && e.message); }
                let cleanPayload = (rawUrl + " \n" + rawHtml).replace(/%2C/gi, ',').replace(/,\s+/g, ',');
                let cleanUrl = rawUrl.replace(/%2C/gi, ',').replace(/,\s+/g, ',');
                let lat = null, lon = null, originLat = null, originLon = null, explicitWaypoints = [];

                const isValid = (tLat, tLon) => {
                    if (tLat === null || tLon === null || isNaN(tLat) || isNaN(tLon)) return false;
                    if (tLat === 0 && tLon === 0) return false;
                    if (tLat < -90 || tLat > 90 || tLon < -180 || tLon > 180) return false;
                    if (originLat !== null && originLon !== null) { if (Math.abs(tLat - originLat) < 0.0001 && Math.abs(tLon - originLon) < 0.0001) return false; }
                    return true;
                };

                let dirMatch = cleanUrl.match(/\/dir\/([^\?]+)/i);
                if (dirMatch) {
                    const pathPart = dirMatch[1].split(/\/@|\/data=/i)[0];
                    const segments = pathPart.split('/');
                    for (const seg of segments) {
                        const decodedSeg = decodeURIComponent(seg);
                        const m = decodedSeg.match(/^([+-]?\d+(?:\.\d+)?),([+-]?\d+(?:\.\d+)?)$/);
                        if (m) { const wpLat = parseFloat(m[1]); const wpLon = parseFloat(m[2]); if (isValid(wpLat, wpLon)) explicitWaypoints.push(L.latLng(wpLat, wpLon)); }
                    }
                    // If /dir/ only has an origin coordinate (destination is a named
                    // address, not lat/lon), extract the destination from the pb data
                    // embedded in the HTML proxy response. Google encodes destinations
                    // as !3m2!3d{lat}!4d{lng} pairs — the LAST such pair in the
                    // pb stream is the destination.
                    if (explicitWaypoints.length === 1) {
                        const pbDests = [...cleanPayload.matchAll(/!3m2!3d([+-]?\d+(?:\.\d+)?)!4d([+-]?\d+(?:\.\d+)?)/g)];
                        if (pbDests.length > 0) {
                            const last = pbDests[pbDests.length - 1];
                            const dLat = parseFloat(last[1]), dLon = parseFloat(last[2]);
                            if (isValid(dLat, dLon)) explicitWaypoints.push(L.latLng(dLat, dLon));
                        }
                    }
                }
                let cleanWaypoints = [];
                for (let i = 0; i < explicitWaypoints.length; i++) {
                    if (i === 0 || explicitWaypoints[i].lat !== explicitWaypoints[i-1].lat || explicitWaypoints[i].lng !== explicitWaypoints[i-1].lng) {
                        // Also filter waypoints within 50m of the last kept waypoint.
                        if (cleanWaypoints.length > 0 && fastDistance(cleanWaypoints[cleanWaypoints.length - 1].lat, cleanWaypoints[cleanWaypoints.length - 1].lng, explicitWaypoints[i].lat, explicitWaypoints[i].lng) < 50) continue;
                        cleanWaypoints.push(explicitWaypoints[i]);
                    }
                }
                explicitWaypoints = cleanWaypoints;

                if (explicitWaypoints.length >= 2) {
                    const dest = explicitWaypoints[explicitWaypoints.length - 1];
                    lat = dest.lat; lon = dest.lng;
                    let finalWaypoints = [];
                    if (state.autoCoords) {
                        finalWaypoints.push(L.latLng(state.autoCoords.lat, state.autoCoords.lon));
                        let distToOrigin = fastDistance(state.autoCoords.lat, state.autoCoords.lon, explicitWaypoints[0].lat, explicitWaypoints[0].lng);
                        let startIndex = (distToOrigin < 1000) ? 1 : 0;
                        for (let i = startIndex; i < explicitWaypoints.length; i++) finalWaypoints.push(explicitWaypoints[i]);
                    } else { finalWaypoints = explicitWaypoints; }
                    window.activateLiveNavigation(lat, lon, false, finalWaypoints);
                    return;
                }

                let candidates = [];
                if (isValid(lat, lon)) candidates.push({ lat, lon, priority: 200 });
                if (url.includes('find.shell.com') || cleanPayload.includes('find.shell.com')) {
                    const shellLat = cleanPayload.match(/"lat(?:itude)?"\s*[:=]\s*([+-]?\d+(?:\.\d+)?)/i) || cleanPayload.match(/data-lat(?:itude)?=["']([+-]?\d+(?:\.\d+)?)["']/i);
                    const shellLon = cleanPayload.match(/"l(?:on|n)g(?:itude)?"\s*[:=]\s*([+-]?\d+(?:\.\d+)?)/i) || cleanPayload.match(/data-l(?:on|n)g(?:itude)?=["']([+-]?\d+(?:\.\d+)?)["']/i);
                    if (shellLat && shellLon) candidates.push({ lat: parseFloat(shellLat[1]), lon: parseFloat(shellLon[1]), priority: 250 });
                }
                let destMatch = cleanPayload.match(RX_DEST);
                if (destMatch) candidates.push({ lat: parseFloat(destMatch[1]), lon: parseFloat(destMatch[2]), priority: 100 });
                const markerMatch = cleanPayload.match(RX_MARKERS);
                if (markerMatch) {
                    const markersList = markerMatch[1].split(/%7C|\|/i);
                    const RX_MARKER_COORD = new RegExp(`^${RX_NUM},${RX_NUM}`);
                    const validCoords = markersList.map(p => { let m = p.match(RX_MARKER_COORD); return m ? { lat: parseFloat(m[1]), lon: parseFloat(m[2]) } : null; }).filter(c => c !== null);
                    if (validCoords.length > 0) candidates.push({ ...validCoords[validCoords.length - 1], priority: 90 });
                }
                const pbMatches = [...cleanPayload.matchAll(RX_PB_EXACT)];
                if (pbMatches.length > 0) {
                    let pbCoords = pbMatches.map(m => { if (m[1] === '1') return { lat: parseFloat(m[4]), lon: parseFloat(m[2]) }; if (m[1] === '3') return { lat: parseFloat(m[2]), lon: parseFloat(m[4]) }; return null; }).filter(c => c !== null);
                    if (pbCoords.length > 0) candidates.push({ ...pbCoords[pbCoords.length - 1], priority: 80 });
                }
                let fbPriority = 70;
                for (let rx of FALLBACK_REGEXES) {
                    const match = cleanPayload.match(rx);
                    if (match) candidates.push({ lat: parseFloat(match[1]), lon: parseFloat(match[2]), priority: fbPriority });
                    fbPriority--;
                }
                candidates.sort((a, b) => b.priority - a.priority);
                for (let c of candidates) { if (isValid(c.lat, c.lon)) { lat = c.lat; lon = c.lon; break; } }
                if (lat === null && originLat !== null && originLon !== null) { lat = originLat; lon = originLon; }
                if (lat !== null && lon !== null) { window.activateLiveNavigation(lat, lon); }
                else { updateText(DOM.statusEl, "ERR: PIN NOT FOUND"); updateClass(DOM.statusEl, "text-xs md:text-sm font-bold text-brand-red uppercase tracking-widest bg-brand-red/10 px-2 py-1 md:px-3 md:py-1.5 rounded-lg border-2 border-brand-red/30"); }
            } catch(e) {
                updateText(DOM.statusEl, "ERR: DECRYPTION FAILED");
                updateClass(DOM.statusEl, "text-xs md:text-sm font-bold text-brand-red uppercase tracking-widest bg-brand-red/10 px-2 py-1 md:px-3 md:py-1.5 rounded-lg border-2 border-brand-red/30");
            }
        }

        // Persisted navigation target — survives reload / browser restart.
        // Stored alongside the cached route-intel payload (`route_intel_${lat}_${lon}`)
        // so a refreshed session both knows where to point AND has its prior intel.
        const NAV_STORAGE_KEY = 'meteo_active_nav_v1';
        function persistNavTarget() {
            try {
                if (!window.localforage) return;
                if (!state.targetCoords) { localforage.removeItem(NAV_STORAGE_KEY).catch(()=>{}); return; }
                // Strip Leaflet LatLng wrappers — they don't survive structured clone.
                const storedWaypoints = state.customRouteWaypoints
                    ? state.customRouteWaypoints.map(wp => ({ lat: wp.lat, lng: wp.lng !== undefined ? wp.lng : wp.lon }))
                    : null;
                localforage.setItem(NAV_STORAGE_KEY, {
                    targetCoords: state.targetCoords,
                    customRouteWaypoints: storedWaypoints,
                    isFuelOnlyRoute: !!state.isFuelOnlyRoute,
                    timestamp: Date.now()
                }).catch(e => console.warn('Nav target persist failed:', e));
            } catch(e) { console.warn('Nav target persist blocked:', e); }
        }
        async function restoreNavTarget() {
            try {
                if (!window.localforage) return null;
                const stored = await localforage.getItem(NAV_STORAGE_KEY);
                if (!stored || !stored.targetCoords) return null;
                // Sanity: stale check — older than 24h, drop it.
                if (Date.now() - (stored.timestamp || 0) > 86400000) {
                    localforage.removeItem(NAV_STORAGE_KEY).catch(()=>{});
                    return null;
                }
                return stored;
            } catch(e) { console.warn('Nav target restore failed:', e); return null; }
        }
        function clearPersistedNavTarget() {
            // Storage failure here is non-fatal — clearing is best-effort.
            try { if (window.localforage) localforage.removeItem(NAV_STORAGE_KEY).catch(()=>{}); } catch(e) { console.debug('NAV_STORAGE_KEY removeItem failed (intentional silencer):', e && e.message); }
        }

        window.activateLiveNavigation = function(destLat, destLon, isFuelOnly = false, customWaypoints = null) {
            state.targetCoords = { lat: destLat, lon: destLon };
            state.customRouteWaypoints = customWaypoints;
            // 1.16.10 (rev3e hunt round): new route session — bump the
            // generation token so the STOP-freeze / ETA caches cannot resurrect
            // a re-activated identical route's previous frozen clock.
            state._routeGen = (state._routeGen || 0) + 1;
            // 1.13.2 audit fix: the 1.12.0 chapter claimed navigation enters
            // Drive Mode — the code never did. Starting navigation from Map
            // Mode left the user on a free-panning north-up map with no GPS
            // follow for the whole drive. Enter Drive Mode explicitly (the
            // resetToAuto pattern).
            if (state.mapObj) {
                // 1.17.4: starting navigation ALWAYS re-frames to the driving
                // view — even when already in Drive Mode. The old
                // `tacticalMode !== 1` gate kept a far zoom (e.g. left by a
                // fuel-search fitBounds) for the entire drive. User report:
                // "the drive mode is still very far".
                state.tacticalMode = 1;
                window.applyTacticalMode();
            }
            // FIX-1.4.1 (B8): clear originalRouteNodes too — the fuel search's
            // findAllAlongRoute falls back to `originalRouteNodes || routeNodes`;
            // a stale pre-swap copy made the new route search against the OLD
            // waypoints while routeNodes was null, returning stations off-path.
            state.routeNodes = null; state.originalRouteNodes = null;
            state.routeNodesCursor = 0; state.originalRouteNodesCursor = 0;
            // FIX: reset the 5-min intel gate too. Previously a NEW destination
            // set within 5 min of the last intel fetch skipped the fetch in
            // updateRouteStatus → routeNodes stayed null → the 60 s intel loop
            // (gated on routeNodes.length > 0) could never bootstrap it. Result:
            // no node compute, no intercept markers, no timeline, no arrival
            // detection — permanently for that route.
            state.lastIntelFetch = 0;
            state.isFuelOnlyRoute = isFuelOnly;
            persistNavTarget();
            DOM.navBtn.classList.remove('hidden');
            if (state.autoCoords) {
                updateText(DOM.statusEl, "CALCULATING TACTICAL INTERCEPT...");
                updateClass(DOM.statusEl, "text-xs md:text-sm font-bold text-brand-blue uppercase tracking-widest bg-brand-blue/10 px-2 py-1 md:px-3 md:py-1.5 rounded-lg border-2 border-brand-blue/30 animate-pulse");
                if (state.routeCtrl) { state.mapObj.removeControl(state.routeCtrl); state.routeCtrl = null; }
                initRoute();
            } else {
                updateText(DOM.statusEl, "AWAITING SATELLITE LOCK...");
                updateClass(DOM.statusEl, "text-xs md:text-sm font-bold text-brand-warning uppercase tracking-widest bg-brand-warning/10 px-2 py-1 md:px-3 md:py-1.5 rounded-lg border-2 border-brand-warning/30 animate-pulse");
            }
        };

        function updateRouteStatus(e) {
            const route = e.routes[0];
            const summary = route.summary;
            const distKm = (summary.totalDistance / 1000).toFixed(1);
            // Duration in H:MM. Use floor(seconds/60) so 59m59s -> "59M" and 60m00s -> "1H 0M".
            // The previous Math.round here would have produced "60M" for any duration in
            // [59:30, 60:00), which is awkward and reads as a bug to the user.
            const totalSec = Math.floor(summary.totalTime);
            const timeHr = Math.floor(totalSec / 3600);
            const timeMin = Math.floor((totalSec % 3600) / 60);
            let timeStr = timeHr > 0 ? `${timeHr}H ${timeMin}M` : `${timeMin}M`;
            // 1.16.9: mirror the worker's short-route ladder (worker.js
            // calculateRouteNodes) so the chip can no longer print "0 NODES"
            // while the timeline + markers show the adaptive 1-2 check-ahead
            // nodes the worker just built for this same route. Below the first
            // fixed stride: <3 km -> 1 node, 3-5 km -> 2 nodes. routesfound
            // fires BEFORE the node compute, so this uses the rule itself
            // rather than routeNodes.length (still empty here).
            const _gridNodes = Math.floor(summary.totalDistance / CONFIG.routingIntervalNodeDist);
            // 1.16.10 (rev3e hunt round): the floor branch now mirrors the
            // worker's DESTINATION-NODE FLOOR too — a degenerate (0 m) route
            // still yields one node, so the chip can no longer print "0 NODES"
            // while the card shows N-1 and the timeline renders a node.
            const totalNodes = (_gridNodes > 0) ? _gridNodes
                : (summary.totalDistance > 0 && summary.totalDistance < 3000) ? 1
                : (summary.totalDistance > 0) ? 2
                : 1;
            const engineTag = window.lastWinningEngine ? `[${window.lastWinningEngine}] ` : '';
            // U2: Drive Mode consumes these instead of recomputing totals per frame.
            state.driveRouteKm = parseFloat(distKm);
            state.driveRouteMin = totalSec / 60;
            // 1.16.10 (rev3e): RAW metres alongside the 0.1-km-rounded display
            // value — the card's adaptive-stride mirror must classify with the
            // same input the worker used (floor(raw/5000)); classifying with
            // the rounded 5.0 km read a 4960 m route as fixed-grid and stretched
            // DIST to ~7.5 KM on a 4.96 km route (hunt finding, verified).
            state.driveRouteMeters = summary.totalDistance;
            // N5: automatic offline tile prefetch. Gated per route signature so a
            // NEW route (re-route, waypoint swap, pitstop insert) re-caches while
            // telemetry-refresh re-fires of the same route skip. 5s debounce lets
            // the routing UI settle; online + not-already-caching guards apply.
            const routeSig = summary.totalDistance + '|' + (route.coordinates ? route.coordinates.length : 0);
            if (navigator.onLine && routeSig !== state.lastAutoCacheSig) {
                state.lastAutoCacheSig = routeSig;
                // 1.14.1: track the debounce id — PURGE clears it alongside the
                // in-flight abort (an armed timer inside the purge window minted
                // a FRESH tile run whose cache.put re-landed tiles after
                // caches.delete, surviving the reload via the SW keep-list).
                // 1.16.4: clear any pending debounce before re-arming — two
                // routesfound events <5 s apart previously left timer A
                // orphaned (still live, untracked) whose callback nulled the
                // SHARED field while timer B was pending — breaking the
                // "field names the pending timer" invariant the purge fences
                // rely on, and re-landing tiles after caches.delete.
                if (state._prefetchDebounce) clearTimeout(state._prefetchDebounce);
                const _pfTid = setTimeout(() => {
                    if (state._prefetchDebounce === _pfTid) state._prefetchDebounce = null;
                    // FIX: call unconditionally — downloadMapCache self-guards
                    // (online/coords) and chains when busy instead of dropping.
                    if (navigator.onLine) window.downloadMapCache();
                }, 5000);
                state._prefetchDebounce = _pfTid;
            }
            const conf = FuelManager.getConfig();
            const hasExclusions = conf.avoidTolls || conf.avoidHighways || conf.avoidFerries;

            let statusText = `<i class=\"fa-solid fa-satellite fa-fade mr-2\"></i> INTERCEPT ${engineTag}| ${distKm} KM | ${timeStr} | ${totalNodes} NODES`;
            let statusClass = "text-xs md:text-sm font-bold text-brand-success uppercase tracking-widest bg-brand-success/10 px-2 py-1 md:px-3 md:py-1.5 rounded-lg border-2 border-brand-success/50 shadow-[0_0_15px_rgba(34,197,94,0.2)] whitespace-nowrap";
            if (window.lastWinningEngine === "OSRM-FALLBACK" && hasExclusions) {
                statusText = `<i class="fa-solid fa-triangle-exclamation fa-fade mr-2"></i> AVOIDANCE FAILED | ${engineTag}| ${distKm} KM | ${timeStr}`;
                statusClass = "text-xs md:text-sm font-bold text-brand-orange uppercase tracking-widest bg-brand-orange/10 px-2 py-1 md:px-3 md:py-1.5 rounded-lg border-2 border-brand-orange/30 shadow-[0_0_15px_rgba(245,158,11,0.2)] whitespace-nowrap";
            }
            updateHTML(DOM.statusEl, statusText);
            updateClass(DOM.statusEl, statusClass);

            if (route.coordinates && Array.isArray(route.coordinates)) {
                // FIX: `c.lat ?` is a falsy-zero trap — an equator-crossing node
                // (lat exactly 0) fell into the array-literal path and produced
                // L.latLng(undefined, undefined) → NaN → NaN route nodes.
                state.currentRouteCoords = route.coordinates.map(c => (c.lat !== undefined && c.lat !== null) ? c : L.latLng(c[0], c[1]));
            }

            const now = Date.now();
            if (!state.lastIntelFetch || now - state.lastIntelFetch > 300000) {
                state.lastIntelFetch = now;
                if (state.intelFetchAbortController) state.intelFetchAbortController.abort();
                state.intelFetchAbortController = new AbortController();
                void fetchRouteIntelligence(route, state.intelFetchAbortController.signal).catch(e => console.debug('intel fetch failed:', e && e.message));
            }
            // FIX: time-cadence intel refresh — updateRouteStatus fires only on
            // routesfound, so the 5-min gate above never re-fired mid-drive and
            // the timeline showed departure-time weather for the whole leg.
            // A visibility-aware 60s-poll chain re-runs the gate with the last
            // route handle; processNodes' `lastIntelFetch = 0` reset now arms a
            // real refresh instead of dead state. setTimeout recursion (never
            // setInterval) so tab-hide pauses cleanly per charter.
            state._lastRoute = route;
            if (!state._intelLoopStarted) {
                state._intelLoopStarted = true;
                const _intelTick = () => {
                    setTimeout(() => {
                        if (!document.hidden && state._lastRoute && state.routeNodes && state.routeNodes.length > 0) {
                            const now2 = Date.now();
                            if (!state.lastIntelFetch || now2 - state.lastIntelFetch > 300000) {
                                state.lastIntelFetch = now2;
                                if (state.intelFetchAbortController) state.intelFetchAbortController.abort();
                                state.intelFetchAbortController = new AbortController();
                                void fetchRouteIntelligence(state._lastRoute, state.intelFetchAbortController.signal).catch(e => console.debug('intel refresh failed:', e && e.message));
                            }
                        }
                        // 1.17.13 (perf sweep): stop the chain when the route is
                        // gone instead of waking once a minute forever;
                        // updateRouteStatus re-arms it on the next route.
                        if (!state._lastRoute) { state._intelLoopStarted = false; return; }
                        _intelTick();
                    }, 60000);
                };
                _intelTick();
            }

            // Nav-button click handler bound once at init time (see
            // openNavInGMaps near DOM cache). Removed per-routesfound rebinding.
        }
        // ======================== END OF PART 1 ========================

        // ======================== START OF PART 2 ========================

