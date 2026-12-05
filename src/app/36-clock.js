        // --- CLOCK ---
        // PERF-18: hoisted format-options literal. The previous code built a
        // fresh `{ hour, minute, second, hour12 }` literal on every second —
        // over a day that's 86,400 short-lived option objects + their backing
        // Intl.DateTimeFormat cache probe. Hoisting drops to a single shared
        // options object that the V8_PROPERTY_BOX stays warm on.
        const _CLOCK_FMT_OPTS = { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false };
        // PERF: the per-tick `{ timeZone, ..._CLOCK_FMT_OPTS }` spread re-allocated
        // the merged options object 86,400 times/day even though the timezone
        // changes at most a handful of times per session — the 1.3.10 hoist was
        // defeated by the spread. Cache the last merged literal instead.
        let _lastClockTz = null, _lastClockOpts = null;
        // FIX-1.4.1c (L1): the paddle call from visibilitychange (below) started
        // a NEW 1s timer chain without cancelling the pending hidden-cycle timer
        // (30s), so every hide/show added +1 permanent chain of new Date() +
        // toLocaleTimeString per second, forever. Track the id and clear before
        // every reschedule so exactly one chain exists at any time.
        let _clockTimer = null;
        function syncClock() {
            // Bail in background to avoid 3600 wakeups/hour. Drop to a slow
            // 30s keep-alive so the clock is correct when the tab resumes.
            if (document.visibilityState === 'hidden') {
                clearTimeout(_clockTimer);
                _clockTimer = setTimeout(syncClock, 30000);
                return;
            }
            const now = new Date();
            if (state.targetTimezone) {
                try {
                    if (state.targetTimezone !== _lastClockTz) {
                        _lastClockTz = state.targetTimezone;
                        _lastClockOpts = { timeZone: state.targetTimezone, ..._CLOCK_FMT_OPTS };
                    }
                    const timeStr = now.toLocaleTimeString('en-US', _lastClockOpts);
                    // PERF-18: direct `updateText` instead of wrapping in rAF.
                    // `updateText` already short-circuits the DOM write when
                    // the new string equals the current textContent (its
                    // null-guard + identical-string compare at line ~1316),
                    // so the rAF was only adding a one-frame wakeup latency
                    // without batching anything. Single text-node writes
                    // don't cause layout thrash we'd want to coalesce.
                    updateText(DOM.localTimeText, timeStr);
                } catch(e) { console.debug('syncClock toLocaleTimeString failed for tz=' + state.targetTimezone + ' (intentional silencer):', e && e.message); }
            }
            clearTimeout(_clockTimer);
            _clockTimer = setTimeout(syncClock, 1000 - (now.getTime() % 1000));
        }
        syncClock();
        // Paddle syncClock on tab-resume so the wall-clock updates
        // immediately when the tab becomes visible again, instead of waiting
        // up to 30s for the previously-scheduled hidden-cycle setTimeout to
        // fire. The other `visibilitychange` listener chain (GPS-watch + RAF
        // restart) covers a different state path and did NOT re-kick
        // syncClock; if any of those listeners gets dropped or overridden in a
        // future refactor, syncClock's own loop keeps it alive even when the
        // tab starts hidden, but a paddle here short-circuits the latency.
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'visible') { clearTimeout(_clockTimer); syncClock(); }
        });

        const WIND_DIR_ARR = ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE", "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"];
        function getWindDirection(deg) {
            if (deg == null || isNaN(deg)) return '--';
            const idx = Math.floor((((deg % 360) + 360) % 360) / 22.5 + 0.5) % 16;
            return WIND_DIR_ARR[idx];
        }

        window.purgeSystem = function() {
            showAppModal('custom-modal');
            // GPS-aware purge: executePurge re-requests a fix via
            // requestGpsFixOnce, but that only re-prompts while the browser
            // permission is still "prompt" — a DENIED permission lives in the
            // site-settings store, not the caches we wipe, so purging would
            // boot straight back onto the blocked card. The modal must say
            // which world the user is in BEFORE they commit the wipe.
            const hint = DOM.purgeGpsHint;
            if (!hint) return;
            if (!navigator.permissions || !navigator.permissions.query) {
                updateText(hint, ''); updateClass(hint, 'hidden');
                return;
            }
            updateText(hint, 'GPS: CHECKING PERMISSION...');
            updateClass(hint, 'text-xs font-mono font-bold mt-1 mb-2 text-gray-400');
            navigator.permissions.query({ name: 'geolocation' }).then(p => {
                if (p.state === 'granted') {
                    updateText(hint, 'GPS: PERMISSION OK — RE-VERIFIED DURING RESET.');
                    updateClass(hint, 'text-xs font-mono font-bold mt-1 mb-2 text-brand-success');
                } else if (p.state === 'prompt') {
                    updateText(hint, 'GPS: BROWSER WILL RE-ASK — TAP PURGE ALL, THEN ALLOW.');
                    updateClass(hint, 'text-xs font-mono font-bold mt-1 mb-2 text-brand-warning');
                } else {
                    updateText(hint, 'GPS: BLOCKED BY BROWSER — ONLY SITE SETTINGS RESET THIS; PURGE ALONE WILL NOT RESTORE GPS.');
                    updateClass(hint, 'text-xs font-mono font-bold mt-1 mb-2 text-brand-red');
                }
            }).catch(e => {
                console.debug('Geolocation permission query failed:', e && e.message);
                updateText(hint, ''); updateClass(hint, 'hidden');
            });
        };
        window.closeModal = function(modalId) {
            // FIX-1.4.1c (LOW-2): MODAL_BY_ID answers the lookup in one property
            // read; getElementById remains only as a degraded fallback for ids
            // that are not in the map. Also no longer throws on unknown ids.
            const el = MODAL_BY_ID[modalId] || document.getElementById(modalId);
            if (!el || el.classList.contains('hidden')) return;
            el.classList.add('hidden');
            // 1.16.10 (rev3e hunt round): closing the magcal modal CANCELS a
            // running capture. It previously kept sampling for up to 12 s after
            // the close (invisible), then auto-stopped and SAVED — which could
            // even re-land the calibration row after a PURGE wiped it.
            if (modalId === 'magcal-modal' && magCalState.capturing) {
                magCalState.capturing = false;
                if (magCalState.magSensor) { try { magCalState.magSensor.stop(); } catch (e) { console.debug('magSensor.stop failed (intentional silencer):', e && e.message); } magCalState.magSensor = null; }
                window.removeEventListener('deviceorientation', magCalDevOrientHandler, true);
                if (magCalState.autoStopTimer) { clearTimeout(magCalState.autoStopTimer); magCalState.autoStopTimer = null; }
                if (magCalState.rafId) { cancelAnimationFrame(magCalState.rafId); magCalState.rafId = null; }
                updateMagCalUI();
            }
            // 1.16.5 modal-a11y close half (UI audit F3): unlock body scroll
            // once no app modal is open, and return focus to the opener.
            // Return ONLY while focus is still inside the just-closed modal
            // (or on body) — never steal it from an unrelated element the
            // user moved to meanwhile.
            if (_modalA11y.scrollLocked && !APP_MODAL_IDS.some(_appModalVisible)) {
                document.body.style.overflow = '';
                _modalA11y.scrollLocked = false;
            }
            const _rf = _modalA11y.returnFocus;
            if (_rf) {
                _modalA11y.returnFocus = null;
                if (el.contains(document.activeElement) || document.activeElement === document.body) _rf.focus();
            }
        };
