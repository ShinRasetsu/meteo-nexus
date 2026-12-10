        // --- APP MODAL A11Y (1.16.5 UI audit F3) ---------------------------
        // The three app modals were hidden/visible divs with no dialog
        // semantics, no Escape, no backdrop dismiss, no focus management and
        // no body scroll lock (grep-proven: only the Aero focus mode had an
        // Escape handler — 28 focusables inside the fuel modal, background
        // fully tabbable). role="dialog" + aria-modal + aria-labelledby ship
        // in the markup; this block supplies the behaviour half:
        //   showAppModal — stores the opener, locks body scroll, focuses the
        //     first enabled control (aria-modal hides the rest of the a11y
        //     tree, so keyboard + SR users must LAND inside the dialog; the
        //     purge modal's first control is Cancel = the cancel-first
        //     dialog convention);
        //   closeModal (above) — unlocks scroll + returns focus;
        //   one boot-once keydown — Escape dismisses; Tab wraps at the
        //     modal's focusable edges (basic focus trap);
        //   one boot-once click — a click landing on the backdrop container
        //     itself (the panel is a child, so target===container means the
        //     dark area) dismisses.
        // Escape/backdrop mirror the CLOSE button's semantics exactly: both
        // skip while every button in the modal is disabled — the 1.14.0 purge
        // progress state disables Close+Confirm for the whole wipe window,
        // and a mid-wipe dismissal would strand the narrated flow (the
        // 1.16.4 _purging fence keeps running; the reload ends it).
        const APP_MODAL_IDS = ['custom-modal', 'fuel-settings-modal', 'magcal-modal'];
        const _modalA11y = { returnFocus: null, scrollLocked: false };
        const _appModalVisible = id => {
            const el = MODAL_BY_ID[id] || document.getElementById(id);
            return !!(el && !el.classList.contains('hidden'));
        };
        const _appModalDismissible = el => {
            const btns = el.querySelectorAll('button');
            for (let k = 0; k < btns.length; k++) if (!btns[k].disabled) return true;
            return btns.length === 0;
        };
        const showAppModal = modalId => {
            const el = MODAL_BY_ID[modalId] || document.getElementById(modalId);
            if (!el || !el.classList.contains('hidden')) return;
            _modalA11y.returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
            el.classList.remove('hidden');
            // The panel scrolls internally (max-h + overflow-y-auto); the
            // page behind it must not.
            if (!_modalA11y.scrollLocked) { document.body.style.overflow = 'hidden'; _modalA11y.scrollLocked = true; }
            const f = el.querySelectorAll('button, input, select, summary');
            for (let k = 0; k < f.length; k++) {
                if (!f[k].disabled && f[k].getClientRects().length > 0) { f[k].focus(); break; }
            }
        };
        document.addEventListener('keydown', e => {
            // 1.16.7 (focus-mode parity): Escape exits section fullscreen too —
            // the three app modals and the Aero focus mode had Escape exits, but
            // sec-telemetry/sec-map/sec-intel fullscreen trapped keyboard users
            // behind a 44px icon. Mirrors toggleFocus's own toggle semantics
            // (calling it on the focused section closes it). Modals win when
            // both are open.
            if (e.key === 'Escape' && !APP_MODAL_IDS.some(_appModalVisible) && state.focusedSection) {
                e.preventDefault();
                window.toggleFocus(state.focusedSection);
                return;
            }
            const openId = APP_MODAL_IDS.find(_appModalVisible);
            if (!openId) return;
            const el = MODAL_BY_ID[openId] || document.getElementById(openId);
            if (!el) return;
            if (e.key === 'Escape') {
                if (!_appModalDismissible(el)) return;
                e.preventDefault();
                closeModal(openId);
            } else if (e.key === 'Tab') {
                const f = [];
                const all = el.querySelectorAll('button, input, select, summary');
                for (let k = 0; k < all.length; k++) if (!all[k].disabled && all[k].getClientRects().length > 0) f.push(all[k]);
                if (!f.length) return;
                const first = f[0], last = f[f.length - 1];
                const ae = document.activeElement;
                if (e.shiftKey && (ae === first || !el.contains(ae))) { e.preventDefault(); last.focus(); }
                else if (!e.shiftKey && (ae === last || !el.contains(ae))) { e.preventDefault(); first.focus(); }
            }
        });
        document.addEventListener('click', e => {
            const t = e.target;
            if (!(t instanceof Element)) return;
            const openId = APP_MODAL_IDS.find(_appModalVisible);
            if (!openId) return;
            const el = MODAL_BY_ID[openId] || document.getElementById(openId);
            if (el && t === el && _appModalDismissible(el)) closeModal(openId);
        });
        // FIX-1.4.1c (LOW-5): dedicated opener for the inline fuel-settings
        // button — the raw inline getElementById was the only modal opener not
        // routed through the cached DOM.modals map, and it threw if the markup
        // ever changed the id.
        window.openFuelSettings = function() {
            showAppModal('fuel-settings-modal');
        };

        window.executePurge = async function() {
            // Re-entry guard: the purge+GPS wait holds the modal open for up
            // to ~12 s; a frustrated second tap would run the whole wipe+reload
            // chain twice (idempotent writes, but a doubled raced reload).
            if (window._purgeRunning) return;
            window._purgeRunning = true;
            // 1.16.4: fence the IDB writers too — the purge window runs a LIVE
            // app for up to ~8 s (GPS re-ask) and the watch kept delivering
            // fixes → fetch triggers → telemetry/sibling/radar/METAR/Brier
            // persists whose IndexedDB transactions committed AFTER
            // localforage.clear(), re-landing the rows the user asked wiped.
            // (a) the flag gates every fetch-chain persist site + the two
            // fetch entry points (an in-flight chain cannot be un-run, but
            // its WRITES are fenced); (b) killing the watch removes the 1 Hz
            // trigger source entirely (requestGpsFixOnce is a one-shot and
            // needs no watch; the reload re-arms everything).
            state._purging = true;
            // 1.16.10 (rev3e hunt round): fence the fuel-dataset writer too —
            // an in-flight "Download All Brands" resolving after the wipe used
            // to re-land the datasets via fuel-stations.js (the one persist
            // path outside this module's _purging gates).
            void getFuelStationsModule()
                .then(m => { try { m.setPurgeFence && m.setPurgeFence(true); } catch (e) { console.debug('purge fence set failed (intentional silencer):', e && e.message); } })
                .catch(() => {});
            if (state.gpsWatchId !== null && state.gpsWatchId !== undefined && navigator.geolocation) {
                try { navigator.geolocation.clearWatch(state.gpsWatchId); } catch (_) { /* already dead */ }
                state.gpsWatchId = null;
            }
            // 1.14.0 IMMEDIATE FEEDBACK (user report: "purge button is broken
            // again"): the old flow sat SILENT behind the ≤12 s GPS re-ask
            // before the wipe — a tap that visibly does nothing for seconds
            // reads as a dead button, and the latch made retries look dead
            // too. The modal now flips into a progress state on the same
            // tick as the tap: body text swaps, both buttons disable, and
            // the hint line narrates each phase.
            const _pText = document.getElementById('purge-confirm-text');
            const _pHint = DOM.purgeGpsHint;
            const _pCancel = document.getElementById('purge-cancel-btn');
            const _pConfirm = document.getElementById('purge-confirm-btn');
            if (_pText) updateText(_pText, 'PURGING LOCAL DATA — THE APP WILL RESTART SHORTLY.');
            if (_pCancel) { _pCancel.disabled = true; _pCancel.style.opacity = '0.4'; _pCancel.style.pointerEvents = 'none'; }
            if (_pConfirm) { _pConfirm.disabled = true; _pConfirm.style.opacity = '0.6'; _pConfirm.textContent = 'PURGING...'; }
            if (_pHint) {
                updateClass(_pHint, 'text-xs font-mono font-bold mt-1 mb-2 text-brand-warning');
                updateText(_pHint, 'STOPPING BACKGROUND TASKS...');
            }
            // Freeze writers BEFORE the wipe: the background tile prefetcher
            // holds OPEN Cache handles (caches.open survives caches.delete —
            // the name is recreated on the next put), so a mid-purge prefetch
            // batch could RE-LAND tiles into the map cache after we delete it.
            // Abort kills the in-flight batches at the next 5-tile boundary;
            // clearing the queue flag stops the finally-chain from reviving it.
            try {
                if (state._prefetchAbort) state._prefetchAbort.abort();
                state._prefetchQueued = false;
                // 1.14.1: also clear the 5s prefetch DEBOUNCE — it is armed on
                // routesfound and untracked; firing inside the purge window it
                // minted a FRESH run (the abort only killed the old one) whose
                // cache.put re-landed tiles after caches.delete.
                if (state._prefetchDebounce) { clearTimeout(state._prefetchDebounce); state._prefetchDebounce = null; }
            }
            catch (e) { console.debug('Pre-purge prefetch abort failed:', e && e.message); }
            // GPS re-request ONLY when the permission is still "prompt" — the
            // one state where the wait has value (the browser prompt re-shows
            // and the answer persists across the reload). GRANTED gains
            // nothing from a 10 s fix wait here (the result was discarded);
            // DENIED fails fast anyway. Skipping the wait takes a granted
            // purge from ~12 s of silence to <1 s.
            let permState = null;
            try {
                if (navigator.permissions && navigator.permissions.query) {
                    permState = (await navigator.permissions.query({ name: 'geolocation' })).state;
                }
            } catch (e) { console.debug('Pre-purge permission query failed:', e && e.message); }
            if (permState === 'prompt') {
                if (_pHint) updateText(_pHint, 'RE-ASKING BROWSER FOR GPS — TAP ALLOW IF PROMPTED...');
                try { await requestGpsFixOnce(6000); } catch (e) { console.debug('Pre-purge GPS re-request failed:', e && e.message); }
            }
            if (_pHint) updateText(_pHint, 'WIPING CACHES + STORAGE...');
            // 1.14.1: watchdog. Every THROW path reloads via the finally, but a
            // HUNG await (pathological IDB / locked-db browser state) parked the
            // modal disabled forever — no Escape handler covers this modal. Race
            // the wipe: past 10 s fall through to the reload (a partially-failed
            // purge is recoverable by purging again; a parked modal is not).
            // 1.16.1: second prefetch fence — the pre-wipe abort ran BEFORE the
            // prompt-gated 6 s GPS wait, so a routesfound/timer event during the
            // wait minted a FRESH controller + debounce whose batch put tiles
            // back AFTER caches.delete. Re-abort + clear immediately before the
            // wipe; the window between the two fences is synchronous.
            try { if (state._prefetchAbort) state._prefetchAbort.abort(); } catch (_) {}
            state._prefetchQueued = false;
            try { if (state._prefetchDebounce) { clearTimeout(state._prefetchDebounce); state._prefetchDebounce = null; } } catch (_) {}
            try {
                const _wipeOps = (async () => {
                    localStorage.clear(); sessionStorage.clear();
                    if (window.localforage) await localforage.clear();
                    if ('caches' in window) { const cacheNames = await caches.keys(); await Promise.all(cacheNames.map(name => caches.delete(name))); }
                    if ('serviceWorker' in navigator) { const registrations = await navigator.serviceWorker.getRegistrations(); for (let r of registrations) await r.unregister(); }
                })();
                // A LATE rejection (after the watchdog already resolved the race)
                // must not surface as an unhandled rejection post-reload chain.
                _wipeOps.catch(() => {});
                await Promise.race([_wipeOps, new Promise(resolve => setTimeout(resolve, 10000))]);
            } catch(e) { console.error('Purge partially failed:', e); }
            finally { state._purging = false; window.location.reload(); }
        };

        async function enforcePersistentStorage() {
            if (navigator.storage && navigator.storage.persist) { const isPersisted = await navigator.storage.persisted(); if (!isPersisted) await navigator.storage.persist(); }
        }
        enforcePersistentStorage();

        window.toggleAudio = function() {
            state.audioEnabled = !state.audioEnabled;
            // 1.17.13 (a11y sweep): stateful toggle exposes its state. On a
            // 390px phone the SONAR text is hidden, so icon+color was the only cue.
            if (DOM.audio.btn) DOM.audio.btn.setAttribute('aria-pressed', String(state.audioEnabled));
            const ctx = getAudioContext();
            if (state.audioEnabled) {
                updateClass(DOM.audio.btn, 'flex items-center gap-3 px-4 py-2 md:px-6 md:py-3 rounded-xl border-4 border-brand-red bg-brand-red/20 text-brand-red text-sm md:text-base font-bold tracking-widest transition-all');
                updateClass(DOM.audio.icon, 'fa-solid fa-volume-high fa-beat-fade text-xl');
                updateText(DOM.audio.text, "SONAR ACTIVE");
                // FIX-1.4.1c (A-3): single resume — the previous branch called
                // ctx.resume() twice when suspended, and the first promise was
                // discarded without a rejection handler (an unhandled-rejection
                // class the audit chain cannot detect).
                ctx.resume().then(() => playSonarPing()).catch(err => console.error('AudioContext resume failed:', err));
            } else {
                updateClass(DOM.audio.btn, 'flex items-center gap-3 px-4 py-2 md:px-6 md:py-3 rounded-xl border-4 border-surface-700 bg-surface-900 text-gray-100 text-sm md:text-base font-bold tracking-widest transition-all');
                updateClass(DOM.audio.icon, 'fa-solid fa-volume-xmark text-xl');
                updateText(DOM.audio.text, "SONAR OFF");
                if (ctx.state === 'running') ctx.suspend();
            }
        };

        function playSonarPing() {
            if (!state.audioEnabled) return;
            if (Date.now() - state.lastPing < 60000) return;
            const ctx = getAudioContext();
            if (ctx.state !== 'running') {
                // Covers 'suspended' AND 'interrupted' (iOS Safari sets the
                // context to 'interrupted' on calls/Siri/route changes — the
                // old suspended-only check let an interrupted context play a
                // silent oscillator AND stamp lastPing, losing the alert and
                // suppressing the next 60 s).
                // Do NOT set lastPing — we didn't actually fire. The ping scheduler
                // will retry at the next opportunity (~5 seconds later). On the
                // first user gesture the context will be resumed and the still-
                // pending ping fires right then.
                ctx.resume().catch(e => console.debug('AudioContext resume failed:', e));
                return;
            }
            const osc = ctx.createOscillator(); const gain = ctx.createGain();
            osc.connect(gain); gain.connect(ctx.destination);
            osc.frequency.setValueAtTime(1200, ctx.currentTime);
            osc.frequency.exponentialRampToValueAtTime(600, ctx.currentTime + 0.2);
            gain.gain.setValueAtTime(0, ctx.currentTime);
            gain.gain.linearRampToValueAtTime(0.5, ctx.currentTime + 0.05);
            gain.gain.exponentialRampToValueAtTime(0.01, ctx.currentTime + 0.5);
            osc.start(); osc.stop(ctx.currentTime + 0.6);
            state.lastPing = Date.now();
        }

