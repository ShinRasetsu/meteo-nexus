        // --- WAKE LOCK ---
        let wakeLock = null;
        async function requestWakeLock() {
            try {
                if ('wakeLock' in navigator) {
                    const l = await navigator.wakeLock.request('screen');
                    // FIX-1.4.1c (A-4): two rapid visible-transitions can resolve
                    // two requests out of order — the second assignment used to
                    // overwrite `wakeLock`, orphaning lock A, whose release
                    // listener then nulled the variable while lock B was still
                    // held (so B was never released on hide). Adopt only the
                    // first; release the surplus immediately.
                    if (!wakeLock) {
                        wakeLock = l;
                        wakeLock.addEventListener('release', () => { wakeLock = null; });
                    } else {
                        l.release().catch(() => {});
                    }
                }
            } catch (err) { console.warn('Wake Lock request failed:', err); }
        }

        document.addEventListener('visibilitychange', async () => {
            if (document.visibilityState === 'visible' && wakeLock === null) {
                requestWakeLock();
            } else if (document.visibilityState === 'hidden' && wakeLock !== null) {
                // 1.17.13 (lifecycle sweep): null the field BEFORE awaiting.
                // A quick hide→show used to see wakeLock non-null in the visible
                // branch (so it requested nothing) and then the await's
                // continuation nulled it - leaving no lock while visible.
                const l = wakeLock;
                wakeLock = null;
                try { await l.release(); } catch (e) { /* browser already released */ }
            }
        });
        document.addEventListener('pagehide', async () => {
            // pagehide handlers should be silent & fast (the page is about to
            // unload), but a console.debug lets triage see why a wakeLock
            // release rejected (browser already released, context lost,
            // etc) without making release failures truly invisible.
            if (wakeLock !== null) {
                try { await wakeLock.release(); } catch (e) { console.debug('wakeLock release on pagehide rejected:', e); }
                wakeLock = null;
            }
        });

        document.body.addEventListener('click', function initSensors() {
            if (typeof DeviceOrientationEvent !== 'undefined' && typeof DeviceOrientationEvent.requestPermission === 'function') {
                DeviceOrientationEvent.requestPermission().then(response => { if (response === 'granted') console.log('Magnetometer Hooked.'); }).catch(console.error);
            }
            const ctx = getAudioContext();
            if (ctx.state === 'suspended') ctx.resume();
            // NOTE: the { once: true } option above auto-removes this listener
            // after first fire, so the removeEventListener below is redundant.
            // Kept defensively so a future edit that drops the { once: true }
            // option does not regress (the body would otherwise keep firing
            // initSensors on every click for the session).
            document.body.removeEventListener('click', initSensors);
        }, { once: true });

