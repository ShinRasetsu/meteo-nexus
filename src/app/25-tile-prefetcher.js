        // --- MAP TILE PREFETCHER ---
        // N5: fully automatic now. The old manual MAP button (tap-to-cache,
        // hold-to-clear, confirm modal, progress chip) is gone; tiles for the
        // active route are prefetched in the background on every NEW route
        // signature (see updateRouteStatus). Silent: failures are tallied and
        // logged at debug level; completion logs one info line. requestCacheStats
        // resync after the run keeps the SW LRU budget truthful.
        function lon2tile(lon, zoom) { return Math.floor((lon + 180) / 360 * Math.pow(2, zoom)); }
        function lat2tile(lat, zoom) { return Math.floor((1 - Math.log(Math.tan(lat * Math.PI / 180) + 1 / Math.cos(lat * Math.PI / 180)) / Math.PI) / 2 * Math.pow(2, zoom)); }

        window.downloadMapCache = async function() {
            // FIX: swap-during-download chain — previously a route swap while a
            // download ran stamped lastAutoCacheSig at routesfound but the 5s
            // timer saw isCachingMap and dropped the new route silently (never
            // prefetched). Now the loser queues one chained run instead.
            // Abort first so the in-flight run exits at its next batch check;
            // the queued chained run below then fetches the new route.
            if (state._prefetchAbort) state._prefetchAbort.abort();
            if (state.isCachingMap) { state._prefetchQueued = true; return; }
            if (!state.currentRouteCoords || state.currentRouteCoords.length === 0) return;
            if (!navigator.onLine) return;
            // FIX: abort the previous run's fetches on re-entry (route swap) —
            // the catch below already ignored AbortError; nothing sent one.
            // (Abort now happens before the busy check above; this just mints
            // the fresh controller for this run.)
            state._prefetchAbort = new AbortController();
            const prefetchSignal = state._prefetchAbort.signal;
            state.isCachingMap = true;
            try {
                if (navigator.storage && navigator.storage.persist) await navigator.storage.persist();
                const zooms = [14, 15, 16];
                const TILE_BUDGET = 1500;
                const tileSet = new Set();
                // 1.17.12: budget cap enforced DURING the build (audit finding,
                // verified from source). Dense geometry x 3 zooms x 9 tiles was
                // fully materialised (~27 URLs per polyline point, tens of
                // thousands of template strings + Set nodes) only to be sliced
                // to 1500. Insertion order is the same, so the resulting URL
                // list is identical to the old slice.
                let budgetHit = false;
                outer: for (const coord of state.currentRouteCoords) {
                    for (const z of zooms) {
                        const x = lon2tile(coord.lng || coord.lon, z);
                        const y = lat2tile(coord.lat, z);
                        // 1.17.6: unchanged OSM host — the CartoDB swap was
                        // rig-rejected ("API KEY REQUIRED" tiles). Prefetch
                        // keeps building the same URLs the map displays.
                        const s = ['a', 'b', 'c'][Math.abs(x + y) % 3];
                        for(let dx = -1; dx <= 1; dx++) { for(let dy = -1; dy <= 1; dy++) {
                            tileSet.add(`https://${s}.tile.openstreetmap.org/${z}/${x+dx}/${y+dy}.png`);
                            if (tileSet.size >= TILE_BUDGET) { budgetHit = true; break outer; }
                        } }
                    }
                }
                const urls = Array.from(tileSet);
                if (budgetHit) console.info(`Offline tiles: route exceeds the ${TILE_BUDGET}-tile budget, capping (50 MB LRU budget).`);
                const cache = await caches.open('meteonexus-map-cache');
                let failedTiles = 0;  // Tally of tiles whose fetch/cache.put failed
                const concurrency = 5;
                for (let i = 0; i < urls.length; i += concurrency) {
                    if (prefetchSignal.aborted) { console.info('Offline tiles: superseded by a newer route, stopping.'); break; }
                    const batch = urls.slice(i, i + concurrency);
                    // 1.17.12: pacing sleep only when the batch actually hit the
                    // network (audit finding, verified). A fully cached route
                    // used to burn 50 ms x 300 batches (~15 s) holding
                    // isCachingMap true for zero traffic.
                    let fetchedInBatch = 0;
                    await Promise.all(batch.map(async (url) => {
                        // Individual tile errors never block the batch; they are
                        // tallied so the completion log can be inspected.
                        try {
                            const res = await cache.match(url);
                            if (!res) {
                                fetchedInBatch++;
                                const fetchRes = await fetch(url, { mode: 'no-cors', credentials: 'omit', signal: prefetchSignal });
                                if (fetchRes.ok || fetchRes.type === 'opaque') await cache.put(url, fetchRes.clone());
                            }
                        } catch (e) {
                            if (e && e.name === 'AbortError') return;
                            console.debug('tile fetch failed:', url, e && e.message);
                            failedTiles++;
                        }
                    }));
                    if (fetchedInBatch > 0) await new Promise(r => setTimeout(r, 50));
                }
                console.info(`Offline tiles: ${urls.length - failedTiles}/${urls.length} cached for the active route.`);
                // FIX-1.4.1b (H1): the SW never sees these tile puts (opaque,
                // no-cors fetches bypass the fetch handler), so its in-memory byte
                // counter — which drives the LRU eviction budget — would stay near
                // zero after a large download. Re-seed it from disk.
                if (typeof window.requestCacheStats === 'function') window.requestCacheStats(true);
            } catch(err) {
                console.warn('Background tile cache failed:', err && err.message);
            } finally {
                state.isCachingMap = false;
                state._prefetchAbort = null;
                // FIX: run the chained request queued while this run held the
                // latch (route swap during download) instead of dropping it.
                if (state._prefetchQueued) { state._prefetchQueued = false; void window.downloadMapCache(); }
            }
        };

