        // --- 60FPS VISUAL LOOP ---
        // OPTIMIZATION SUMMARY:
        //   • Stationary pre-exit: when speed < 2 km/h AND no sensor heading update AND
        //     compass drift < 0.5° accumulated, the entire frame body is skipped.
        //     Previously every frame unconditionally called setLatLng + transform
        //     checks even when nothing had moved — now most idle frames exit early.
        //   • Marker redraw gated by a small deadband (~1.1 m² — VISUAL_DEADBAND_SQ = 1e-10
        //     deg² ≈ (1e-5°)²) — Leaflet.setLatLng
        //     triggers an internal layer transform recalculation; calling it
//     unconditionally translates to ~60 recalc/s of pure wasted work when
    //     the user is stopped or moving below noise floor.
    let lastVisualFrameTime = performance.now();
    const VISUAL_DEADBAND_SQ = 1e-10;
    let visualLastMarkerTX = 0, visualLastMarkerTY = 0;
        // PERF-PAN — hoist the panTo() options + LatLng array out of the 60 Hz
        // smoothVisualsLoop tactical-mode branch. The previous call site
        // `state.mapObj.panTo([lat, lon], { animate: false, duration: 0 })`
        // allocated BOTH a fresh 2-element array AND a fresh options object on
        // every frame while driving in tactical mode (>=1) — ~120 short-lived
        // objects/sec just to pan the map by sub-meter deltas. The array is
        // reused by mutating its two slots; Leaflet's panTo reads the coords
        // out of the array synchronously, so reuse is safe (no async retention).
        // Options object is immutable so a single shared instance is canonical
        // for all panTo calls in this codebase.
        const _PAN_TO_OPTS = { animate: false, duration: 0 };
        const _PAN_TO_LATLON = [0, 0];
        // PERF: hoisted LatLng buffer for the user-marker redraw (same reuse
        // rationale as _PAN_TO_LATLON — setLatLng reads the array synchronously).
        const _MARKER_LATLON = [0, 0];
        // PERF: last-pan position cache for the panTo deadband (OPT-1.4.1) — the
        // last lat/lon we actually panned to, so stationary frames skip panTo.
        let _lastPanLat = 0, _lastPanLon = 0;
        // 1.17.7: `countdown` retired with the visible recenter chip — re-centering is silent.
        // 1.17.14 (motion review): _reduceMotionMQ (boot-time WAAPI guard) is
        // declared ONCE in 18-state-store.js - this fragment and 40 both use it
        // in the same concatenated scope.
        let _distAnim = null;
        let _trackingEtaKeys = { eta: null, dist: null, next: null, locked: null, prog: null,
            distKey: null, minsQ: -1, etaRkm: -1, progKey: null, progCached: null, nextCached: null, etaCached: null, distQ: null, distCached: null,
            // 1.16.8: route-identity key for the stopped-ETA freeze (GPS wander
            // must not invalidate a frozen clock — only a route change may) and
            // the bar's bottom progress edge (visibility + width keys).
            etaLiveRoute: null, edgeShow: null, edgeProg: null,
            // 1.16.10 (rev3e hunt round): route-sig memo inputs + outputs, the
            // route-generation tie-in for the live-ETA key, and the cached STOP
            // composition (all pre-declared per the hidden-class doctrine).
            sigKm: null, sigCur: null, sigTLat: null, sigTLon: null, sigGen: null, routeSig: null,
            etaGen: null, stopSrc: null, stopTxt: null,
            // 1.17.10: screen-reader announcement key + shown flag.
            srKey: null, srShown: false };

        // 1.16.10 (rev3e hunt round): force-hide the tracking surfaces outside
        // the rAF loop. The loop's own hide path lives inside the shouldShow
        // gate, which the stationary pre-exit can skip for the whole parked
        // window (speed < 2, no sensor event, heading converged) — so a CLEAR
        // while parked could leave the bar + tapes visible with stale text
        // until the next heading change. Called from resetToAuto.
        function hideTrackingSurfaces() {
            const te = state._trackingEls;
            if (te) {
                if (te.bar) { te.bar.classList.add('hidden'); te.bar.classList.remove('flex'); }
                if (te.pbar) te.pbar.classList.add('hidden');
                if (te.progEdge) te.progEdge.classList.add('hidden');
            }
            _trackingEtaKeys.locked = 0;   // sentinel: the loop re-evaluates visibility on the next route
            _trackingEtaKeys.pshow = false;
            _trackingEtaKeys.edgeShow = false;
            // 1.17.10: close the spoken session HERE on the reset path too —
            // the loop's else-branch may be dormant while parked, so it cannot
            // be relied on to announce the end. Keys go to their idle state so
            // the next route starts a fresh session.
            if (_trackingEtaKeys.srShown && te && te.sr) updateText(te.sr, 'Navigation ended.');
            _trackingEtaKeys.srKey = '0'; _trackingEtaKeys.srShown = false;
            _trackingEtaKeys.prog = null; _trackingEtaKeys.edgeProg = null;
            _trackingEtaKeys.progKey = null; _trackingEtaKeys.progCached = null;
        }

        // PERF-P2: single-write rotation. One custom property drives ALL map
        // rotation transforms (see the stylesheet rules next to the
        // .custom-popup-dark block): #hud-map rotates by calc(-1*var), every
        // managed overlay pane by +var. One JS write per gated frame instead
        // of three style writes + two querySelector calls.
        function applyHudCssRotation(deg) {
            DOM.hudMap.style.setProperty('--hud-rot', `${deg}deg`);
            // Track the rotation ACTUALLY APPLIED to the map subtree. The
            // predrag hook must compensate with this, not with live
            // state.visual.heading: on dragstart the lock releases and
            // --hud-rot freezes (writes are gated on isMapLocked), so reading
            // the live heading during a drag rotates finger deltas by a
            // growing error (heading delta accumulated since dragstart).
            state.appliedHudRot = deg;
        }

        // DRIVE MODE zoom contract (1.12.0, user-directed — the "zoomed out
        // map is upside down" report): at/above this zoom the Drive Mode map
        // is heading-up (turn detail); below it the map eases to NORTH-UP so
        // the whole-city overview reads like a map, not like a windshield.
        // Same threshold class as Google Maps' navigation overview behavior.
        const DRIVE_NORTH_Z = 15;

        // 1.14.0 STABLE DRIVE ROTATION gates (user report: "the map jitters,
        // the arrow is pointing sideways, near google map feel is none
        // existent"). Root cause: the rotation chased the MagHeadingFuser
        // output, which is magnetometer-weighted below ~10 km/h — and the
        // magnetometer in a CAR is distorted by the vehicle frame itself
        // (tens of degrees, oscillating), while at a stop the fusion fell
        // back to pure mag. Every crawl wobbled the whole map; every stop
        // latched it to a wrong angle (the arrow points up by construction,
        // so a wrongly-rotated map reads as an arrow pointing sideways ON
        // the road). Google rotates from GNSS course and freezes when
        // stopped; these gates implement exactly that:
        const DRIVE_ROT_MIN_KMH = 8;          // COG accepted only at/above this (below: freeze)
        const MAP_ROT_MAX_DEG_S = 30;         // rotation rate cap — planted feel; one
                                              // noisy COG fix moves the map ~0.5° before
                                              // the next fix corrects it
        const MAP_ROT_DEADBAND_DEG = 2.5;      // 1.17.3: ignore sub-noise COG drift at the source (arrow/map jitter)
        const MAP_COG_EMA_ALPHA = 0.35;        // 1.17.9: smooth accepted COG at the 1 Hz source — the 60 Hz lerp
                                              // was chasing raw ±3° fix-to-fix noise (~5°/s of visible wobble).
        const MAP_ROT_NEAR_CURRENT_DEG = 35;  // single-fix jump tolerance vs current rotation
        const MAP_ROT_SELF_CONSISTENT_DEG = 25; // repeat tolerance: a real turn sustains its
                                              // new course on the NEXT fix, a glitch does not

        // 1.17.16: single re-arm entry for the visual loop. The loop stops
        // rescheduling itself on its exits (hidden / no map / stationary
        // pre-exit) to save battery, so every path that makes live work
        // possible again MUST come through here: GPS fix, initMap, mode
        // entry/re-lock, tab-visible. Boot alone is NOT sufficient — runApp
        // queues the loop before the map/first fix on a cold boot, and the
        // first frame's no-map exit used to kill the loop until a tab
        // hide/show (PR #1 regression — its "GPS fixes re-arm" comment
        // named a path that did not exist).
        function ensureSmoothVisualsLoop() {
            if (!state.mapObj || !state.autoCoords || state._smoothLoopActive) return;
            lastVisualFrameTime = performance.now();
            state._smoothLoopActive = true;
            requestAnimationFrame(smoothVisualsLoop);
        }

        function smoothVisualsLoop(time) {
            // Do not reschedule when hidden — idle ~15% battery/hour saved.
            // The visibilitychange listener restarts the loop when the tab is visible.
            if (document.visibilityState === 'hidden') {
                state._smoothLoopActive = false;
                return;
            }
            // Reschedule only while live work remains (end of loop). The
            // exits below stop the loop; ensureSmoothVisualsLoop() re-arms
            // it from GPS fixes, initMap, mode entry, and tab-visible.
            const dt = Math.min(time - lastVisualFrameTime, 32);
            lastVisualFrameTime = time;
            if (!state.mapObj || !state.autoCoords) {
                state._smoothLoopActive = false;
                return;
            }
            if (state.rawSensorHeading !== null) triggerRenderPipeline();

            // Cheap stationary pre-exit. Compass can still drift while stopped, so
            // allow a small accumulated-heading delta to fall through.
            // FIX: narrowed — the old unconditional return froze the
            // tracking-ETA block and the compass text while parked with an
            // active route (cursor advances but the display never updated).
            // 1.17.7: the recenter countdown it also froze no longer exists
            // (silent inactivity-based relock), so it is no longer a consumer.
            // Skip only when no tracking UI can be visible.
            // 1.14.0: the rotation target is mapHeading when a stable source
            // has ever spoken (COG / calibrated mag), else the live cumulative
            // heading (1.13.x boot parity). Computed once; the pre-exit below
            // and the follow block below both consume it.
            const _rotTarget = state.mapHeading !== null ? state.mapHeading : state.cumulativeHeading;
            // 1.16.4: the unlocked term is Drive-Mode-gated — Map Mode is
            // unlocked BY DESIGN, so without the gate this pre-exit never
            // fired there (full 60 fps frames while parked with no route =
            // pure battery cost; no silent recenter arms in mode 0 either,
            // so the term buys nothing in Map Mode).
            const _needTrackingUi = !!(state.routeCtrl || (state.routeNodes && state.routeNodes.length > 0)) || (!state.isMapLocked && state.tacticalMode > 0 && !!state.autoCoords);
            if (!_needTrackingUi && state.currentSpeed < 2 && state.rawSensorHeading === null) {
                // 1.14.1: wrap-safe compare. visual.heading is an UNBOUNDED
                // accumulator (only ever += shortest-path deltas) while
                // _rotTarget can be an absolute [0,360) mapHeading — the raw
                // |target - visual| compare re-fired on nothing after the
                // first north-seam crossing (|10 - 370| = 360 > 0.5 forever),
                // permanently disabling this pre-exit: full 60 fps frames
                // while parked, the exact battery cost this exit saves.
                if (state.visual.heading !== null &&
                    Math.abs(((_rotTarget - state.visual.heading) % 360 + 540) % 360 - 180) <= 0.5) {
                    state._smoothLoopActive = false;
                    return;
                }
            }

            let targetLat = state.autoCoords.lat;
            let targetLon = state.autoCoords.lon;
            const timeSinceFix = Date.now() - state.lastLocationTimestamp;
            const moving = state.currentSpeed >= 2;
            if (moving && timeSinceFix > 0 && timeSinceFix < 3000) {
                const speedMs = state.currentSpeed / 3.6;
                // 1.14.0: prefer the STABLE rotation authority (GNSS course,
                // frozen at stops) for the dead-reckoning heading — the fused
                // lastHeading is mag-influenced at city speeds and projected
                // the visual position sideways between fixes, snapping back on
                // every 1 Hz fix (the "extreme corrective heading" lateral
                // jitter). Falls back to the legacy chain until a stable
                // source has ever spoken.
                const rawHeading = (state.mapHeading !== null)
                    ? state.mapHeading
                    : ((state.lastHeading !== null && !isNaN(state.lastHeading))
                        ? state.lastHeading
                        : (state.visual.heading !== null ? state.visual.heading : (state.cumulativeHeading || 0)));
                if (!isNaN(rawHeading)) {
                    const headingRad = rawHeading * (Math.PI / 180);
                    const projectedDistanceM = speedMs * (timeSinceFix / 1000);
                    const oldTargetLat = targetLat;
                    targetLat += (projectedDistanceM * Math.cos(headingRad)) / 111320;
                    // Use the pre-projection latitude for lon-degree width, not the
                    // already-advanced one — avoids a ~meter order error on short
                    // dead-reckoning hops.
                    targetLon += (projectedDistanceM * Math.sin(headingRad)) / (40075000 * Math.cos(oldTargetLat * Math.PI / 180) / 360);
                }
            }
            if (state.visual.lat === null) {
                state.visual.lat = targetLat; state.visual.lon = targetLon;
            } else {
                const dLat = targetLat - state.visual.lat;
                const dLon = targetLon - state.visual.lon;
                const distSq = (dLat * dLat) + (dLon * dLon);
                if (distSq > 0.000025) { state.visual.lat = targetLat; state.visual.lon = targetLon; }
                else if (distSq > 1e-12) {
                    // Speed-proportional visual lerp: TC shrinks at higher speeds so
                    // the map keeps pace with the user. At 0 km/h: TC=180ms (capped, was 400ms floaty),
                    // at 60 km/h: TC=80ms (tight, fast).
                    const speedClamped = Math.min(state.currentSpeed, 80);
                    const tc = Math.min(180, 400 - (speedClamped * (320 / 80)));
                    const lerpPos = 1 - Math.exp(-dt / Math.max(tc, 16));
                    state.visual.lat += dLat * lerpPos; state.visual.lon += dLon * lerpPos;
                }
            }
            // Marker redraw gate — only when the actual visual lat/lon has moved past
            // the deadband. Saves ~60 wasted setLatLng transforms/sec when stationary.
            if (state.userMarker) {
                const dLatT = state.visual.lat - visualLastMarkerTX;
                const dLonT = state.visual.lon - visualLastMarkerTY;
                if ((dLatT * dLatT + dLonT * dLonT) > VISUAL_DEADBAND_SQ) {
                    _MARKER_LATLON[0] = state.visual.lat;
                    _MARKER_LATLON[1] = state.visual.lon;
                    state.userMarker.setLatLng(_MARKER_LATLON);
                    visualLastMarkerTX = state.visual.lat; visualLastMarkerTY = state.visual.lon;
                }
            }
            if (state.visual.heading === null) {
                state.visual.heading = _rotTarget;
            } else {
                // Wrap-safe shortest-path delta: mapHeading arrives as an
                // absolute 0..360 angle (GNSS COG) while visual.heading lives
                // in accumulator space — shortest-path keeps the turn
                // direction correct across the north seam.
                // 1.14.1: true modulo normalization. The old single ±360
                // correction only handled |raw| ≤ 540° — after parking-lot
                // laps / net turns accumulate >540° of offset, the first
                // mapHeading write made the map cartwheel one-plus FULL 360°
                // turns at the rate cap instead of taking the shortest path
                // (a 720°-offset transition = a 12s spin at 30°/s, exactly
                // when the driver starts moving). The modulo form maps ANY
                // magnitude into (-180, 180].
                let dHeading = ((_rotTarget - state.visual.heading) % 360 + 540) % 360 - 180;
                if (Math.abs(dHeading) > 0.5) {
                    // 1.14.0 planted feel: slow TC + a hard rate cap so a
                    // single noisy COG fix barely moves the map before the
                    // next fix corrects it, while a real 90° turn still
                    // converges in ~2-3 s. The cap shrinks the effective
                    // lerp alpha — same monotonic exp-lerp family (no
                    // overshoot), just bounded in velocity.
                    const timeConstant = moving ? 600 : 250;
                    let lerpHeading = 1 - Math.exp(-dt / timeConstant);
                    const maxStepD = (dt / 1000) * MAP_ROT_MAX_DEG_S;
                    if (Math.abs(dHeading * lerpHeading) > maxStepD) lerpHeading = maxStepD / Math.abs(dHeading);
                    state.visual.heading += dHeading * lerpHeading;
                }
            }
            if (state.isMapLocked && state.tacticalMode > 0) {
                // Continuous pan-to-center — the visual lerp produces
                // microscopic deltas per frame (~0.28m at 60 km/h) so each panTo is a
                // tiny CSS translate. No rate limiter, no animation — the frame-by-frame
                // accumulation IS the smooth motion, exactly proportional to movement
                // speed. The tile streamer preloads edges.
                // PERF (OPT-1.4.1): panTo deadband — while stationary the distSq gate
                // above freezes state.visual, so panTo received byte-identical coords
                // 60x/s; Leaflet re-projects + re-lays the world transform on every
                // call even with animate:false. Gated on the same VISUAL_DEADBAND_SQ
                // the marker uses: while moving (delta per frame ~0.28m >> band) it
                // fires every frame; when stopped it fires once then skips until the
                // accumulated delta crosses the band again (~7cm of resumed motion).
                const dPanLat = state.visual.lat - _lastPanLat;
                const dPanLon = state.visual.lon - _lastPanLon;
                // 1.17.9: hold still during a zoom gesture. A 60 Hz panTo while
                // Leaflet is animating/streaming zoom tiles makes the map slide
                // under the gesture and stalls the fallback frame (the 1.16.10
                // blank/10s-latency class). Resume 250 ms after the last zoom.
                if ((dPanLat * dPanLat + dPanLon * dPanLon) > VISUAL_DEADBAND_SQ && !state._zooming) {
                    _PAN_TO_LATLON[0] = state.visual.lat;
                    _PAN_TO_LATLON[1] = state.visual.lon;
                    state.mapObj.panTo(_PAN_TO_LATLON, _PAN_TO_OPTS);
                    _lastPanLat = state.visual.lat; _lastPanLon = state.visual.lon;
                }
                // Pinch-zoom works freely without breaking lock — panTo doesn't touch zoom.
                // Drive Mode rotates map to heading, EXCEPT below DRIVE_NORTH_Z
                // where the overview eases to north-up (1.12.0 — the zoomed-out
                // map must never read upside-down while driving south).
                if (state.tacticalMode >= 1) {
                    // PERF-4: gate on the *rounded* heading (0.1 deg discretization).
                    // The previous gate `Math.abs(heading - lastCssHeading) > 0.1`
                    // fired on every frame while driving because visual.heading
                    // lerps continuously — each gate-pass rebuilt a fresh template
                    // string and forced a style recalc on the #hud-map subtree.
                    // By gating on the rounded value, two consecutive frames at
                    // 12.34 deg and 12.37 deg (both -> 12.3 deg) now skip the
                    // write — ~10x fewer style writes during steady-state driving
                    // with no perceptible difference (the user-visible resolution
                    // was already 0.1 deg at the dashboard layer).
                    const overviewNorth = state.mapObj.getZoom() < DRIVE_NORTH_Z;
                    // 1.17.9: 0.5° gate (was 0.1°). Measured ~48 style writes/s
                    // on a moving phone; 0.5° is sub-pixel at road zoom and
                    // cuts the map+2-pane recalc storm ~5×.
                    const cssRotRounded = state.visual.heading !== null
                        ? Math.round((overviewNorth ? 0 : state.visual.heading) * 2) / 2
                        : null;
                    if (cssRotRounded !== null && cssRotRounded !== state.lastCssHeading) {
                        // Single writer: map + popup pane + upright marker pane
                        // counter-rotation stay in sync on the same gated write.
                        applyHudCssRotation(cssRotRounded);
                        state.lastCssHeading = cssRotRounded;
                    }
                }
            }
            // PERF-4/PERF-11: same discretization for the --user-heading CSS var.
            // Pre-declared numeric state fields eliminate the `|| 0` coercion.
            // Round-gate so the lerp tail doesn't trigger a write every frame.
            // 1.14.0: freeze the arrow while a Drive Mode drag holds the map
            // unlocked — --hud-rot is frozen there (its writes are lock-gated),
            // so a live-tracking arrow would rotate ON the frozen map and read
            // sideways to the geography until re-lock. Map Mode (mode 0) always
            // updates: north-up map, the arrow must follow the true heading.
            const _arrowFrozen = state.tacticalMode > 0 && !state.isMapLocked;
            if (!_arrowFrozen && state.visual.heading !== null) {
                // 1.17.9: same 0.5° gate as the map rotation — the arrow and
                // map must stay in lockstep, with no 0.1° micro-step wobble.
                const arrowRounded = Math.round(state.visual.heading * 2) / 2;
                if (arrowRounded !== state.lastArrowHeading) {
                    // 1.17.13 (perf sweep): write on the MARKER element, not
                    // #hud-map. The sole consumer is the 32px arrow inside the
                    // marker; setting it on the map root invalidated style for
                    // the whole subtree (~360 retained tiles + every marker)
                    // on each step. Fallback keeps boot-time behavior.
                    const _arrowHost = state.userMarker && state.userMarker.getElement ? state.userMarker.getElement() : null;
                    (_arrowHost || DOM.hudMap).style.setProperty('--user-heading', `${arrowRounded}deg`);
                    state.lastArrowHeading = arrowRounded;
                }
            }
            // Tracking ETA bar — Google Maps level sticky header (ETA + remaining + next maneuver).
            // Visible only when a route exists; gated on rounded values so 60fps loop stays cheap.
            {
                // FIX (P1): static-element cache — 5 unconditional
                // getElementById/frame (~300/s) for nodes that never
                // re-render. Lazy-init once; all eight ids are static markup.
                const _te = state._trackingEls || (state._trackingEls = {
                    bar: document.getElementById('tracking-eta-bar'),
                    pbar: document.getElementById('tracking-progress-bar'),
                    pfill: document.getElementById('tracking-progress-fill'),
                    next: document.getElementById('tracking-eta-next'),
                    dist: document.getElementById('tracking-eta-dist'),
                    eta: document.getElementById('tracking-eta-eta'),
                    progEdge: document.getElementById('tracking-eta-prog'),
                    progEdgeFill: document.getElementById('tracking-eta-prog-fill'),
                    // 1.17.10: dedicated live region for spoken navigation
                    // announcements (the bar itself is no longer live).
                    sr: document.getElementById('tracking-sr-status')
                });
                const etaBar = _te.bar;
                if (etaBar) {
                    const hasRoute = !!(state.routeCtrl || (state.routeNodes && state.routeNodes.length > 0));
                    const shouldShow = hasRoute && state.autoCoords;
                    const showKey = shouldShow ? 1 : 0;
                    if (_trackingEtaKeys.locked !== showKey) {
                        _trackingEtaKeys.locked = showKey;
                        etaBar.classList.toggle('hidden', !shouldShow);
                        etaBar.classList.toggle('flex', shouldShow);
                    }
                    if (shouldShow) {
                        // Next node — same cursor logic Drive Mode uses, distance via fastDistanceSqMeters
                        const curIdx = state.routeNodesCursor || 0;
                        const n = (state.routeNodes && state.routeNodes[curIdx]) ? state.routeNodes[curIdx] : null;
                        // FIX (P4): key the sqrt+cos distance math on (cursor,
                        // quantized position) — inputs move at 1 Hz GPS, not
                        // 60 fps; display resolution is 10 m / 0.1 km.
                        const _qLat = state.visual.lat ?? state.autoCoords.lat;
                        const _qLon = state.visual.lon ?? state.autoCoords.lon;
                        const _nodeSig = n ? (n.id != null ? n.id : '') + ',' + Math.round(n.lat * 10000) + ',' + Math.round(n.lon * 10000) : 'x';
                        const _distKey = curIdx + '|' + Math.round(_qLat * 10000) + '|' + Math.round(_qLon * 10000) + '|' + (state.targetCoords ? Math.round(state.targetCoords.lat * 10000) + '|' + Math.round(state.targetCoords.lon * 10000) : '') + '|' + _nodeSig;
                        let nextTxt = 'NEXT --';
                        if (_distKey !== _trackingEtaKeys.distKey) {
                            _trackingEtaKeys.distKey = _distKey;
                            if (n && state.autoCoords) {
                                const displayLat = state.visual.lat ?? state.autoCoords.lat;
                                const displayLon = state.visual.lon ?? state.autoCoords.lon;
                                const displayDistance = Math.sqrt(fastDistanceSqMeters(displayLat, displayLon, n.lat, n.lon));
                                if (Number.isFinite(displayDistance)) {
                                    // 1.16.6 (B9): space between value and unit — the
                                    // adjacent remaining field reads "128.4 KM"; NEXT
                                    // read "1.2KM"/"120M".
                                    const distStr = displayDistance >= 1000 ? (displayDistance/1000).toFixed(1)+' KM' : Math.round(displayDistance/10)*10+' M';
                                    nextTxt = (n.id!=null ? 'N-'+n.id+' ' : '') + distStr;
                                }
                            } else if (state.targetCoords && state.autoCoords) {
                                const displayLat2 = state.visual.lat ?? state.autoCoords.lat;
                                const displayLon2 = state.visual.lon ?? state.autoCoords.lon;
                                const displayDistance2 = Math.sqrt(fastDistanceSqMeters(displayLat2, displayLon2, state.targetCoords.lat, state.targetCoords.lon));
                                // 1.16.8: honesty — the node grid does not exist
                                // yet (worker still computing, or it failed), so
                                // this is the straight-line distance to the
                                // DESTINATION. The old code printed it under the
                                // "NEXT" label: a node-relative word describing
                                // a destination-relative number.
                                if (Number.isFinite(displayDistance2)) nextTxt = 'DEST ' + (displayDistance2 >= 1000 ? (displayDistance2/1000).toFixed(1)+' KM' : Math.round(displayDistance2/10)*10+' M');
                            }
                            _trackingEtaKeys.nextCached = nextTxt;
                        } else {
                            nextTxt = _trackingEtaKeys.nextCached || 'NEXT --';
                        }
                        if (_trackingEtaKeys.next !== nextTxt) { _trackingEtaKeys.next = nextTxt; const el=_te.next; if(el) el.textContent=nextTxt; }
                        // Remaining distance + ETA from driveRouteKm.
                        // 1.13.2 (perf): toFixed+' KM' was built EVERY frame —
                        // the last unquantized per-frame string in this block.
                        // Quantize to 0.1 km first, build only on change.
                        // 1.16.1: REMAINING not total — driveRouteKm is the
                        // departure total (set once per route) but was displayed
                        // verbatim, so DIST never counted down and ETA drifted
                        // forward as you drove. Remaining = live leg (nav.distKm
                        // to the next node, 1 Hz) + untouched tail; nav-absent
                        // first frames fall back to total-minus-covered.
                        let rKm2 = (typeof state.driveRouteKm === 'number') ? state.driveRouteKm : null;
                        if (rKm2 !== null) {
                            const _navRem = window.__METEO_CORE_STATE ? window.__METEO_CORE_STATE.nav : null;
                            const _totalN = (state.routeNodes && state.routeNodes.length) ? state.routeNodes.length : 0;
                            const _cur2 = state.routeNodesCursor || 0;
                            // 1.16.9: mirror of the worker's short-route ladder
                            // (worker.js calculateRouteNodes). When the fixed
                            // grid would emit zero nodes the worker re-strides
                            // at total/count (1 node below 3 km, 2 below 5 km),
                            // so this tail math must use the ACTUAL stride or
                            // DIST lies. Derived as total/nodes.length — exact
                            // by construction, no count mirror needed; the only
                            // shared predicate is floor(total/interval) === 0.
                            // Raw metres when available (the worker's input);
                            // the rounded display total only as a fallback.
                            const _totalM = (typeof state.driveRouteMeters === 'number' && state.driveRouteMeters > 0)
                                ? state.driveRouteMeters : rKm2 * 1000;
                            const _intervalKm = (_totalN > 0 && Math.floor(_totalM / (CONFIG.routingIntervalNodeDist || 5000)) === 0)
                                ? (_totalM / 1000) / _totalN
                                : (CONFIG.routingIntervalNodeDist || 5000) / 1000;
                            // 1.16.4: the worker grid ends at N×interval — the un-gridded
                            // tail (total − N×interval, up to 5 km short of the
                            // destination) was dropped from the leg branch, so DIST
                            // visibly DROPPED the moment nodes+nav populated (pre-nav
                            // frames showed the true total) and the arrived branch
                            // pinned 0.0 KM / "1M" up to ~5 km early.
                            const _tailKm = Math.max(0, _totalM / 1000 - _totalN * _intervalKm);
                            if (_navRem && _navRem.arrived) {
                                // Past the last node: remaining = straight-line to the
                                // destination itself (the grid never covered this leg;
                                // road curvature can overstate it, but an honest
                                // countdown beats a frozen 0.0 KM with 2 km to drive).
                                rKm2 = (state.autoCoords && state.targetCoords &&
                                    Number.isFinite(state.autoCoords.lat) && Number.isFinite(state.autoCoords.lon) &&
                                    Number.isFinite(state.targetCoords.lat) && Number.isFinite(state.targetCoords.lon))
                                    ? Math.max(0, fastDistance(state.autoCoords.lat, state.autoCoords.lon, state.targetCoords.lat, state.targetCoords.lon) / 1000)
                                    : 0;
                            }
                            // 1.16.9 follow-up: single adaptive node. When the
                            // ladder emits exactly ONE node (sub-3 km route),
                            // that node IS the destination, and the straight-line
                            // leg (nav.distKm) understates a winding road — a
                            // 2.2 km road read as 0.9 KM (regression vs the
                            // pre-ladder route-true total). With nothing covered
                            // yet (cursor 0), the departure total is the honest
                            // remaining; the arrived branch owns the last
                            // straight-line metres once the node is passed.
                            else if (_navRem && Number.isFinite(_navRem.distKm) && _totalN > 0 &&
                                     !(_totalN === 1 && _cur2 === 0 && Math.floor(rKm2 * 1000 / (CONFIG.routingIntervalNodeDist || 5000)) === 0)) {
                                rKm2 = Math.max(0, _navRem.distKm + Math.max(0, _totalN - _cur2 - 1) * _intervalKm + _tailKm);
                            } else if (_totalN > 0) {
                                rKm2 = Math.max(0, state.driveRouteKm - _cur2 * _intervalKm);
                            }
                        }
                        const _distQ2 = rKm2 !== null ? Math.round(rKm2 * 10) : -1;
                        let distTxt = _trackingEtaKeys.distCached || '-- KM';
                        if (_distQ2 !== _trackingEtaKeys.distQ) {
                            _trackingEtaKeys.distQ = _distQ2;
                            distTxt = rKm2 !== null ? rKm2.toFixed(1) + ' KM' : '-- KM';
                            _trackingEtaKeys.distCached = distTxt;
                        }
                        if (_trackingEtaKeys.dist !== distTxt) {
                            _trackingEtaKeys.dist = distTxt;
                            const el = _te.dist;
                            if (el) {
                                el.textContent = distTxt;
                                // 1.17.14: one-shot opacity dip on change (compositor-only,
                                // 160 ms). Change-gated, so no per-frame work; reduced-motion
                                // users get the plain text swap.
                                if (!_reduceMotionMQ.matches && el.animate) {
                                    if (_distAnim) _distAnim.cancel();
                                    _distAnim = el.animate([{ opacity: 1 }, { opacity: 0.35 }, { opacity: 1 }], { duration: 160, easing: 'ease-out' });
                                }
                            }
                        }
                        // FIX (P2): quantize minutes BEFORE the Date/ICU build —
                        // the old code ran `new Date` + toLocaleTimeString (+ a
                        // fresh options literal) 60x/s for a string that flips
                        // 1x/min, then discarded it in the key compare below.
                        const _minsQ = (rKm2 !== null && state.currentSpeed >= 5) ? Math.max(1, Math.round((rKm2 / state.currentSpeed) * 60)) : -1;
                        const _rKmQ = rKm2 !== null ? Math.round(rKm2 * 10) : -1;
                        // 1.16.8: the freeze validity key is ROUTE IDENTITY
                        // (route total + destination + node cursor), not the live
                        // remaining distance. The 1.16.6 signature compared
                        // etaLiveRkm === _rKmQ — remaining quantized to 100 m —
                        // so ordinary GPS wander while parked >100 m dropped the
                        // frozen clock to '--:--'. A frozen clock means frozen:
                        // only a genuine route change (new route, re-route,
                        // destination swap) or real node-cursor progress may
                        // invalidate it.
                        // Memoized on its inputs — rebuilt per frame otherwise
                        // (the 1.13.2 per-frame-string class). Includes the
                        // route-generation token so a RE-ACTIVATED identical
                        // route (same total + destination, cursor 0) can never
                        // resurrect the previous session's frozen STOP clock.
                        const _tC = state.targetCoords;
                        const _sigKm = state.driveRouteKm, _sigCur = state.routeNodesCursor || 0;
                        const _sigTLat = _tC ? Math.round(_tC.lat * 10000) : 0;
                        const _sigTLon = _tC ? Math.round(_tC.lon * 10000) : 0;
                        const _sigGen = state._routeGen || 0;
                        if (_trackingEtaKeys.sigKm !== _sigKm || _trackingEtaKeys.sigCur !== _sigCur ||
                            _trackingEtaKeys.sigTLat !== _sigTLat || _trackingEtaKeys.sigTLon !== _sigTLon ||
                            _trackingEtaKeys.sigGen !== _sigGen) {
                            _trackingEtaKeys.sigKm = _sigKm; _trackingEtaKeys.sigCur = _sigCur;
                            _trackingEtaKeys.sigTLat = _sigTLat; _trackingEtaKeys.sigTLon = _sigTLon;
                            _trackingEtaKeys.sigGen = _sigGen;
                            _trackingEtaKeys.routeSig = (_sigKm != null ? _sigKm : -1) + '|' +
                                (_tC ? _sigTLat + ',' + _sigTLon : '') + '|' + _sigCur + '|' + _sigGen;
                        }
                        const _routeSigKey = _trackingEtaKeys.routeSig;
                        let etaTxt2 = '--:--';
                        if (_minsQ >= 0 && (_minsQ !== _trackingEtaKeys.minsQ || _rKmQ !== _trackingEtaKeys.etaRkm || _trackingEtaKeys.etaGen !== _sigGen)) {
                            _trackingEtaKeys.minsQ = _minsQ;
                            _trackingEtaKeys.etaRkm = _rKmQ;
                            _trackingEtaKeys.etaGen = _sigGen;
                            const etaDate = new Date(Date.now() + _minsQ * 60000);
                            _trackingEtaKeys.etaCached = etaDate.toLocaleTimeString('en-US', {hour:'2-digit', minute:'2-digit', hour12:false}) + ' · ' + (_minsQ>=60 ? Math.floor(_minsQ/60)+'H '+Math.round(_minsQ%60)+'M' : _minsQ+'M');
                            _trackingEtaKeys.etaLiveTxt = _trackingEtaKeys.etaCached;
                            _trackingEtaKeys.etaLiveRoute = _routeSigKey;
                        }
                        if (_minsQ < 0) {
                            _trackingEtaKeys.minsQ = -1;
                            // 1.16.6 (A3): stopped (<5 km/h) no longer flips the bar
                            // to the static TOTAL-trip minutes (driveRouteMin) —
                            // that was mixed semantics inside one bar (the adjacent
                            // DIST counts down while ETA jumped to a departure-time
                            // total, re-jumping at every stop light). Now the last
                            // live wall clock freezes with a STOP qualifier; a route
                            // swap while stopped (route-identity change) or no
                            // live ETA yet falls back to the honest '--:--'.
                            if (rKm2 !== null && _trackingEtaKeys.etaLiveTxt && _trackingEtaKeys.etaLiveRoute === _routeSigKey) {
                                // Split/compose only when the frozen source string
                                // changes — this ran per frame at every stop light.
                                if (_trackingEtaKeys.stopSrc !== _trackingEtaKeys.etaLiveTxt) {
                                    _trackingEtaKeys.stopSrc = _trackingEtaKeys.etaLiveTxt;
                                    _trackingEtaKeys.stopTxt = String(_trackingEtaKeys.etaLiveTxt).split(' · ')[0] + ' · STOP';
                                }
                                etaTxt2 = _trackingEtaKeys.stopTxt;
                            }
                        } else {
                            etaTxt2 = _trackingEtaKeys.etaCached;
                        }
                        if (_trackingEtaKeys.eta !== etaTxt2) { _trackingEtaKeys.eta = etaTxt2; const el=_te.eta; if(el) el.textContent=etaTxt2; }
                        // Progress bar — Google Maps remaining/total tape in telemetry header
                        const totalNodes = (state.routeNodes && state.routeNodes.length) ? state.routeNodes.length : 0;
                        const curCursor = state.routeNodesCursor || 0;
                        // FIX (P4): key on the int pair before the toFixed —
                        // cursor moves at GPS rate, not frame rate.
                        // 1.17.12: progress is REMAINING-based when possible (audit
                        // finding, verified). The worker's last node sits at
                        // N x stride, not at the destination (up to 5 km short),
                        // so the cursor ratio hit 100% while kilometres remained.
                        // Same quantity the DIST field shows -> tape and distance
                        // can never disagree. Cursor ratio stays as the fallback.
                        const _progTotalKm = (typeof state.driveRouteKm === 'number' && state.driveRouteKm > 0) ? state.driveRouteKm : null;
                        const _rawProg = (rKm2 !== null && _progTotalKm !== null)
                            ? Math.max(0, Math.min(100, (1 - rKm2 / _progTotalKm) * 100))
                            : (totalNodes ? (curCursor / totalNodes) * 100 : 0);
                        const _progKey = Math.round(_rawProg * 10) + '/' + curCursor + '/' + totalNodes;
                        let prog = 0;
                        if (_progKey !== _trackingEtaKeys.progKey) {
                            _trackingEtaKeys.progKey = _progKey;
                            prog = _trackingEtaKeys.progCached = Number(_rawProg.toFixed(1));
                        } else {
                            prog = _trackingEtaKeys.progCached || 0;
                        }
                        // 1.16.8: hoisted OUT of the `if (bar && fill)` guard —
                        // the first draft declared shouldShowBar inside that
                        // block and referenced it in the progress-edge writer
                        // below (outside it): ReferenceError every frame, the
                        // whole frame body past the edge write dead, caught only
                        // by the live runtime pass (TDZ scanner models
                        // same-scope use-before-declare, not cross-block scope).
                        const shouldShowBar = shouldShow && totalNodes > 0;
                        const bar = _te.pbar;
                        const fill = _te.pfill;
                        if (bar && fill) {
                            // 1.16.4: gate the visibility toggle too — the fill write
                            // below was key-gated but this classList.toggle ran (a
                            // DOMTokenList contains-check) every frame while a route
                            // was active. Sibling toggles in this block are all keyed.
                            if (_trackingEtaKeys.pshow !== shouldShowBar) {
                                _trackingEtaKeys.pshow = shouldShowBar;
                                bar.classList.toggle('hidden', !shouldShowBar);
                            }
                            if (shouldShowBar && _trackingEtaKeys.prog !== prog) { _trackingEtaKeys.prog = prog; if (fill) fill.style.width = prog+'%'; }
                        }
                        // 1.16.8: the same keyed value as a bottom edge on the
                        // fixed ETA bar — the driving surface's progress signal
                        // (the card tape above is off-screen while navigating).
                        const progEdge = _te.progEdge;
                        const progEdgeFill = _te.progEdgeFill;
                        if (progEdge && progEdgeFill) {
                            if (_trackingEtaKeys.edgeShow !== shouldShowBar) {
                                _trackingEtaKeys.edgeShow = shouldShowBar;
                                progEdge.classList.toggle('hidden', !shouldShowBar);
                            }
                            if (shouldShowBar && _trackingEtaKeys.edgeProg !== prog) { _trackingEtaKeys.edgeProg = prog; progEdgeFill.style.width = prog+'%'; }
                        }
                        // 1.17.10: spoken announcements, rate-limited to MEANINGFUL
                        // transitions only (route start, next-node change, arrival).
                        // Keyed on node identity + arrived flag — NEVER on the
                        // distance text, which changes every ~10 m. The distance is
                        // read once at announcement time from the already-built
                        // nextTxt, so no extra math runs per frame.
                        const _navSr = window.__METEO_CORE_STATE ? window.__METEO_CORE_STATE.nav : null;
                        const _srArrived = !!(_navSr && _navSr.arrived);
                        const _srNextNode = state.routeNodes && state.routeNodes[state.routeNodesCursor || 0];
                        const _srNextKey = _srArrived ? 'ARRIVED'
                            : (_srNextNode ? (_srNextNode.id != null ? 'N-' + _srNextNode.id : 'NEXT') : 'DEST');
                        const _srKey = '1|' + _srNextKey;
                        if (_srKey !== _trackingEtaKeys.srKey) {
                            _trackingEtaKeys.srKey = _srKey;
                            const srEl = _te.sr;
                            if (srEl) {
                                // Speech-friendly fragments: the display string
                                // ('N-3 1.2 KM') split into a label and a spoken
                                // distance (units expanded for TTS).
                                const spokenDist = String(nextTxt || '')
                                    .replace(/^(N-\d+|DEST) /, '')
                                    .replace(' KM', ' kilometers').replace(' M', ' meters');
                                const what = _srNextKey === 'DEST' ? 'Destination'
                                    : _srNextKey === 'NEXT' ? 'Next waypoint'
                                    : 'Node ' + _srNextKey.slice(2);
                                const withDist = /^[\d.]/.test(spokenDist) ? what + ', ' + spokenDist : what;
                                const msg = _srArrived
                                    ? 'Arrived at destination.'
                                    : (_trackingEtaKeys.srShown ? '' : 'Navigation active. ') + withDist + ' ahead.';
                                updateText(srEl, msg);
                            }
                        }
                        _trackingEtaKeys.srShown = true;
                    }
                    // 1.16.8: hide + reset the two progress surfaces when the
                    // route is gone. Everything above is gated behind
                    // shouldShow, so without this else both kept their last
                    // visibility + width after Clear (a stale tape sitting in
                    // the card header — pre-existing since the bar-gating was
                    // added; the edge behind a hidden bar — this release). The
                    // first draft put this else on `if (bar && fill)` (never
                    // false) so it never fired — caught by the live pass again.
                    // Width/prog caches reset so a stale percentage can never
                    // satisfy the next route's first key compare.
                    else {
                        if (_trackingEtaKeys.pshow !== false) {
                            _trackingEtaKeys.pshow = false;
                            if (_te.pbar) _te.pbar.classList.add('hidden');
                        }
                        if (_trackingEtaKeys.edgeShow !== false) {
                            _trackingEtaKeys.edgeShow = false;
                            if (_te.progEdge) _te.progEdge.classList.add('hidden');
                        }
                        _trackingEtaKeys.prog = null; _trackingEtaKeys.edgeProg = null;
                        _trackingEtaKeys.progKey = null; _trackingEtaKeys.progCached = null;
                        // 1.17.10: close the spoken session exactly once.
                        if (_trackingEtaKeys.srKey !== '0') {
                            _trackingEtaKeys.srKey = '0';
                            if (_trackingEtaKeys.srShown && _te.sr) updateText(_te.sr, 'Navigation ended.');
                            _trackingEtaKeys.srShown = false;
                        }
                    }
                }
                // 1.17.7: the recenter countdown chip is REMOVED. Re-centering
                // after an unlocked drag is silent + inactivity-based in
                // 33-gps-tracking.js (armSilentRecenter); no per-frame visibility
                // or 1 Hz text work exists for a UI the driver asked to drop.
            }
            // Compass icon + heading text driven by Aero HUD's polished visualHeading
            // (TC=120ms EMA, same as Aero compass ring). No duplicate smoothing.
            const aeroHeading = window.__METEO_CORE_STATE.smoothedHeading;
            if (aeroHeading !== null) {
                // PERF-4: gate on the rounded display value (1 deg resolution for
                // the text gate, 0.1 deg for the compass icon). Pre-declared
                // `_lastCmpRot` / `_lastHeadText` seed values (-999) guarantee the
                // first frame triggers a write.
                // FIX (P3): gate compared rounded but wrote the raw float —
                // sub-0.1-degree strings forced compositor work the gate was
                // built to suppress. Write the rounded value.
                const _cmpR = Math.round(aeroHeading * 10) / 10;
                if (DOM.liveCompassIcon && _cmpR !== state._lastCmpRot) {
                    DOM.liveCompassIcon.style.transform = `rotate(${_cmpR}deg)`;
                    state._lastCmpRot = _cmpR;
                }
                const aeroHeadingInt = ((Math.round(aeroHeading) % 360) + 360) % 360; // 1.17.13: never "0-80"
                if (aeroHeadingInt !== state._lastHeadText) {
                    updateText(DOM.liveHeadingDeg, aeroHeadingInt.toString().padStart(3, '0') + '°');
                    updateText(DOM.liveHeadingTxt, getWindDirection(aeroHeading));
                    state._lastHeadText = aeroHeadingInt;
                }
            } else if (state.visual.heading !== null) {
                // Boot fallback: Aero HUD not yet mounted, use local visual heading
                // FIX (P3): same rounded-write fix as the primary branch above.
                const _visR = Math.round(state.visual.heading * 10) / 10;
                if (DOM.liveCompassIcon && _visR !== state._lastCmpRot) {
                    DOM.liveCompassIcon.style.transform = `rotate(${_visR}deg)`;
                    state._lastCmpRot = _visR;
                }
                const visHeadingInt = ((Math.round(state.visual.heading) % 360) + 360) % 360; // 1.17.13: accumulator is unbounded
                if (visHeadingInt !== state._lastHeadText) {
                    updateText(DOM.liveHeadingDeg, visHeadingInt.toString().padStart(3, '0') + '°');
                    updateText(DOM.liveHeadingTxt, getWindDirection(state.visual.heading));
                    state._lastHeadText = visHeadingInt;
                }
            }
            state._smoothLoopActive = true;
            requestAnimationFrame(smoothVisualsLoop);
        }

