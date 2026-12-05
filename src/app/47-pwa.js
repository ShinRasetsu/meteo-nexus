        // --- PWA ---
        (function initPWA() {
            // 1.16.1: swReg hoisted to initPWA scope — it lived inside the
            // load callback while the update-pill handler (sibling closure)
            // read it, so every tap threw ReferenceError (module strict mode)
            // before arming the fallback: a dead UPDATE button.
            let swReg = null;
            if ('serviceWorker' in navigator) {
                window.addEventListener('load', () => {
                    navigator.serviceWorker.register('./sw.js', { scope: './' })
                        .then(registration => {
                            swReg = registration;
                            registration.addEventListener('updatefound', () => {
                                const newWorker = registration.installing;
                                newWorker.addEventListener('statechange', () => {
                                    if (newWorker.state === 'installed' && navigator.serviceWorker.controller) newWorker.postMessage({ type: 'SKIP_WAITING' });
                                });
                            });
                            // 1.16.10 (rev3e hunt round): check for a new SW at
                            // boot. The update PILL only fires on a VERSION
                            // string diff — but the cache-key-only revisions
                            // (v34->v36) ship under ONE released VERSION, so a
                            // waiting SW could sit unactivated until a full app
                            // relaunch. update() rides the same
                            // updatefound->SKIP_WAITING->controllerchange chain
                            // (one reload, none when nothing is new — no loop).
                            registration.update().catch(e => console.debug('SW update check failed (intentional silencer):', e && e.message));
                        })
                        .catch(err => console.warn('ServiceWorker registration failed: ', err));
                });
let refreshing = false;
// 1.15.0: defer the self-reload out of the SW activation window. Probe
// evidence (1.14.3 rig): the immediate reload fired from inside the
// controllerchange dispatch — which lands DURING activation (clients.claim)
// — fails with net::ERR_FAILED in chrome-headless-shell and lands on
// chrome-error:// (first-install + SKIP_WAITING flows). Settled-SW manual
// reloads and fresh SW-controlled navigations are 200. One macrotask
// escapes the race; imperceptible to users.
navigator.serviceWorker.addEventListener('controllerchange', () => { if (!refreshing) { refreshing = true; setTimeout(() => window.location.reload(), 50); } });
                // Update-available detector: ./VERSION is the release marker.
                // Polled (no-store, so neither HTTP nor SW cache can lie) at
                // boot + every 5 min while visible + on foreground. A mismatch
                // with the boot-time version means a deploy landed while the
                // app was open — installed PWAs rarely re-navigate, so without
                // this the SWR shell sits stale indefinitely. One-tap reload
                // pill (JS-created inline styles like the toast, so no build
                // dependency); shown once per version, tap reloads into it.
                let _bootVersion = null, _updateSeen = null, _updateEl = null;
                async function checkAppUpdate() {
                    try {
                        const r = await fetch('./VERSION', { cache: 'no-store' });
                        if (!r.ok) return;
                        const v = (await r.text()).trim();
                        if (!v) return;
                        if (!_bootVersion) { _bootVersion = v; return; }
                        if (v !== _bootVersion && _updateSeen !== v) {
                            _updateSeen = v;
                            if (!_updateEl) {
                                _updateEl = document.createElement('button');
                                _updateEl.style.cssText = [
                                    'position:fixed', 'bottom:5.5rem', 'left:50%', 'transform:translateX(-50%)',
                                    'z-index:9999', 'padding:0.75rem 1.25rem', 'border-radius:9999px',
                                    'border:2px solid #14b8a6', 'background:rgba(10,10,10,0.95)', 'color:#14b8a6',
                                    'font:bold 12px JetBrains Mono, monospace', 'letter-spacing:0.08em',
                                    'box-shadow:0 8px 32px rgba(20,184,166,0.4)', 'cursor:pointer', 'display:none'
                                ].join(';');
                                _updateEl.addEventListener('click', () => {
                                    // Single-reload path: ask the SW for an update and
                                    // let the existing updatefound→skipWaiting→
                                    // controllerchange chain do exactly ONE reload
                                    // onto the new shell. Blind location.reload()
                                    // here double-reloads whenever sw.js changed
                                    // (reload serves stale cache, then the new SW
                                    // fires controllerchange and reloads again).
                                    // Fallback reloads after 15 s if no update
                                    // exists (e.g. index-only push with an
                                    // unchanged sw.js).
let _done = false;
// 1.15.0: same activation-window deferral as the generic controllerchange
// listener — this funnel fires from the SAME event class (SKIP_WAITING).
const _doReload = () => { if (!_done) { _done = true; setTimeout(() => window.location.reload(), 50); } };
                                    if (swReg && typeof swReg.update === 'function') {
                                        // 1.14.1: shared evict-then-reload — the 15s
                                        // fallback's shell eviction (the 1.10.2 fix
                                        // for index-only deploys re-serving the
                                        // stale shell) also covers the REJECTION
                                        // path: the old catch cancelled _fb and
                                        // reloaded bare, so a sw.js bytecheck
                                        // failing on a flaky link (after the
                                        // no-store VERSION fetch succeeded!)
                                        // silently never applied the update — the
                                        // stale shell's _bootVersion adoption hid
                                        // the pill on the reloaded page.
                                        const _evictShellThenReload = async () => {
                                            try {
                                                const ks = await caches.keys();
                                                await Promise.all(ks.filter(k => k.startsWith('meteonexus-app')).map(async k => {
                                                    try { const c = await caches.open(k); await c.delete('./index.html'); }
                                                    catch (e2) { console.debug('shell evict failed:', k, e2 && e2.message); }
                                                }));
                                            } catch (e) { console.debug('Update fallback cache clear failed:', e && e.message); }
                                            _doReload();
                                        };
                                        const _fb = setTimeout(() => { void _evictShellThenReload(); }, 15000);
                                        navigator.serviceWorker.addEventListener('controllerchange', () => clearTimeout(_fb), { once: true });
                                        swReg.update().catch(() => { clearTimeout(_fb); void _evictShellThenReload(); });
                                    } else { _doReload(); }
                                });
                                document.body.appendChild(_updateEl);
                            }
                            _updateEl.textContent = `UPDATE ${v} AVAILABLE — TAP TO RELOAD`;
                            _updateEl.style.display = 'block';
                        }
                    } catch (e) { /* offline — ignore, retry next cycle */ }
                }
                checkAppUpdate();
                const scheduleUpdateCheck = () => setTimeout(async () => {
                    if (document.visibilityState === 'visible') await checkAppUpdate();
                    scheduleUpdateCheck();
                }, 300000);
                scheduleUpdateCheck();
                document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') checkAppUpdate(); });
                // Listen for cache-stats replies from the SW. The SW counts map-cache
                // tiles and byte usage; the page renders it as a compact gauge pill.
                navigator.serviceWorker.addEventListener('message', (e) => {
                    if (e.data && e.data.type === 'CACHE_STATS_REPLY') {
                        const bytes = e.data.mapCacheBytes || 0;
                        const maxBytes = e.data.mapCacheMax || 50 * 1024 * 1024;
                        const tiles = e.data.tileCount || 0;
                        const mbUsed = (bytes / (1024 * 1024)).toFixed(1);
                        const mbMax  = (maxBytes / (1024 * 1024)).toFixed(0);
                        const el = DOM.cacheGauge;
                        if (!el) return;
                        const pct = Math.min(1.0, bytes / maxBytes);
                        let cls = 'text-gray-400';
                        if (pct > 0.9) cls = 'text-brand-red';
                        else if (pct > 0.7) cls = 'text-brand-warning';
                        else if (bytes > 0) cls = 'text-brand-teal';
                        el.textContent = `${mbUsed}/${mbMax}MB · ${tiles} tiles`;
                        el.className = `font-mono text-[10px] bg-surface-800/50 px-2 py-1 rounded border border-surface-700/50 whitespace-nowrap ${cls}`;
                        el.classList.remove('hidden');
                    }
                });
            }
            // Send a cache-stats query to the SW. Reply arrives via the message
            // listener above and renders the #cache-gauge pill. Called once at
            // telemetry refresh + after map-cache-tap confirms.
            // FIX-1.4.1b (H1/H2): resync=true asks the SW to re-seed its in-memory
            // byte counter from disk before replying — used after downloadMapCache
            // used after downloadMapCache (auto tile prefetch) mutates the on-disk
        // cache directly while
            // the SW (and its LRU/eviction bookkeeping) never sees the writes.
            window.requestCacheStats = (resync = false) => {
                if (!navigator.serviceWorker.controller) return;
                navigator.serviceWorker.controller.postMessage({ type: 'CACHE_STATS', resync: !!resync });
            };
            let deferredPrompt;
            const installBtn = document.getElementById('pwa-install-btn');
            if (!installBtn) return;
            if (window.matchMedia('(display-mode: standalone)').matches) {
                installBtn.classList.add('hidden');
            }
            window.addEventListener('appinstalled', () => { installBtn.classList.add('hidden'); installBtn.classList.remove('flex'); deferredPrompt = null; });
            window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); deferredPrompt = e; if (!window.matchMedia('(display-mode: standalone)').matches) { installBtn.classList.remove('hidden'); installBtn.classList.add('flex'); } });
            installBtn.addEventListener('click', async () => {
                if (deferredPrompt) {
                    deferredPrompt.prompt(); const { outcome } = await deferredPrompt.userChoice;
                    // 1.16.4: hide on BOTH outcomes — a dismissed prompt left
                    // the button visible but dead (deferredPrompt nulled, every
                    // next tap a no-op) until the browser happened to re-fire
                    // beforeinstallprompt.
                    installBtn.classList.add('hidden'); installBtn.classList.remove('flex');
                    deferredPrompt = null;
                }
            });
        })();

