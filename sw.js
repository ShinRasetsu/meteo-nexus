// APP_CACHE MUST be bumped on every release (v7 → v8 → …): the SW update
// detector only fires when sw.js bytes change, and an unchanged SW serves
// the old shell indefinitely — no index.html change alone ever reaches an
// installed client. MAP/API/CDN names stay fixed so tiles + telemetry
// survive version bumps (activate purges only unknown names).
const APP_CACHE = 'meteonexus-app-v56';
const API_CACHE = 'meteonexus-api-cache-v2';
const MAP_CACHE = 'meteonexus-map-cache';
const CDN_CACHE = 'meteonexus-cdn-cache-v1';

const STATIC_ASSETS = [
    './',
    './index.html',
    './manifest.json',
    './worker.js',
    './sw.js',
    './tailwind.min.css',
    './icon-192.png',
    './icon-512.png',
    './icon-180.png',
    // FIX-1.4.1c (A-2): the offline fuel-station datasets (2.8 MB Shell +
    // 0.65 MB Caltex) are the core of the fuel-intercept feature but were
    // never precached — a fresh offline install had zero fuel data and the
    // feature silently degraded to Overpass-network. Precache them like the
    // app shell; the 7-day localforage freshness layer is unchanged.
    './shell_stations.json',
    './caltex_stations.json',
    // 1.13.2 audit fix: the station ADAPTER MODULE was missing from the
    // precache — the datasets ship offline but the dynamic import that reads
    // them did not, so a fresh install that went offline before any fuel
    // search had the data but no code to parse it.
    './fuel-stations.js'
];

// CDN assets that ship the app shell. Pre-caching them on install lets the app
// boot fully offline the first time it loads after SW install, and shrinks the
// network-dependent critical path on repeat loads to ~0 bytes.
const CDN_PRECACHE = [
    'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js',
    'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css',
    'https://unpkg.com/leaflet-routing-machine@3.2.12/dist/leaflet-routing-machine.js',
    'https://unpkg.com/leaflet-routing-machine@3.2.12/dist/leaflet-routing-machine.css',
    'https://cdn.jsdelivr.net/npm/chart.js@4.4.1/dist/chart.umd.min.js',
    'https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.4.0/css/all.min.css',
    'https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.4.0/webfonts/fa-brands-400.woff2',
    'https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.4.0/webfonts/fa-regular-400.woff2',
    'https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.4.0/webfonts/fa-solid-900.woff2',
    'https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.4.0/webfonts/fa-v4compatibility.woff2',
    'https://cdnjs.cloudflare.com/ajax/libs/localforage/1.10.0/localforage.min.js',
    // 1.15.0 CLS fix: the HUD brand fonts (the two exact latin woff2 the
    // CWV trace showed swapping post-paint) join the precache so repeat
    // boots render them instantly — display=optional only uses a font that
    // is available pre-paint, so the SW cache makes every post-install
    // visit typographically correct AND shift-free.
    'https://fonts.gstatic.com/s/inter/v20/UcC73FwrK3iLTeHuS_nVMrMxCp50SjIa1ZL7.woff2',
    'https://fonts.gstatic.com/s/jetbrainsmono/v24/tDbv2o-flEEny0FZhsfKu5WU4zr3E_BX0PnT8RD8yKwBNntkaToggR7BYRbKPxDcwg.woff2'
];

self.addEventListener('install', (e) => {
    e.waitUntil((async () => {
        // Pre-cache app shell + leaflet/routing/chart/tailwind/fontawesome/localforage libs.
        // Each precache is wrapped in a try/catch so a single offline CDN failing
        // (e.g. jsdelivr down) does not block SW activation.
        const appCache = await caches.open(APP_CACHE);
        await Promise.all(STATIC_ASSETS.map(async (url) => {
            try { await appCache.add(url); } catch { /* no-op */ }
        }));
        const cdnCache = await caches.open(CDN_CACHE);
        await Promise.all(CDN_PRECACHE.map(async (url) => {
            try { await cdnCache.add(url); } catch { /* no-op */ }
        }));
        // Defer activation — skipWaiting is handled by SKIP_WAITING message
        // from the updatefound controllerchange listener in the main thread.
    })());
});

// Seed the in-memory MAP_CACHE byte counter from on-disk entries. Shared by
// activate (so the LRU budget survives SW restarts) and the CACHE_STATS
// resync path (so offline tile downloads / map-cache clears — which the SW
// never sees via fetch — are reflected in the counter and gauge immediately).
async function seedMapCacheBytes() {
    try {
        const mapCache = await caches.open(MAP_CACHE);
        const tileReqs = await mapCache.keys();
        // PF-2 (1.15.1): the sequential await-per-tile made resync/activate
        // O(N) serialized cache-backend round-trips (thousands after a large
        // prefetch — the keep-alive comment on the CACHE_STATS handler
        // below exists because of this). Bounded parallel batches: same sum,
        // ~batch-size× fewer stalls. Sum order is irrelevant (pure addition).
        const BATCH = 32;
        for (let i = 0; i < tileReqs.length; i += BATCH) {
            const batch = await Promise.all(tileReqs.slice(i, i + BATCH).map(r => mapCache.match(r)));
            for (const res of batch) {
                if (res) _mapCacheBytes += parseInt(res.headers.get('content-length'), 10) || 15000;
            }
        }
    } catch { /* seed fails silently — counter starts at 0, self-heals over time */ }
}

self.addEventListener('activate', (e) => {
    e.waitUntil((async () => {
        const keys = await caches.keys();
        await Promise.all(keys.map(k => {
            if (![APP_CACHE, API_CACHE, MAP_CACHE, CDN_CACHE].includes(k)) return caches.delete(k);
        }));
        // Seed the in-memory byte counter from the on-disk MAP_CACHE so the
        // LRU budget survives SW restarts and version bumps. Without this,
        // the counter resets to 0 and the cache grows unbounded until the
        // eviction logic catches up from scratch.
        await seedMapCacheBytes();
        // FIX: runtime tile traffic is opaque/no-cors (Leaflet <img> without
        // crossOrigin) so putTileInCache's `netRes.ok` gate NEVER fires and
        // the in-fetch LRU evict was dead code — the map cache grew unbounded
        // (page-side prefetch is the only writer). Evict post-seed so the
        // budget holds on every activate. evictOldestTiles has its own
        // _tileEvicting latch.
        if (_mapCacheBytes > MAP_CACHE_MAX_BYTES) {
            try { await evictOldestTiles(await caches.open(MAP_CACHE)); }
            catch { /* eviction failure is non-fatal — next activate retries */ }
        }
        // Same seeding for the API byte counter (entries carry content-length
        // headers, so no body cloning is needed).
        try {
            const apiCache = await caches.open(API_CACHE);
            const apiReqs = await apiCache.keys();
            // PF-2 (1.15.1): same bounded-batch treatment as seedMapCacheBytes.
            for (let i = 0; i < apiReqs.length; i += 32) {
                const batch = await Promise.all(apiReqs.slice(i, i + 32).map(r => apiCache.match(r)));
                for (const res of batch) {
                    if (res) _apiCacheBytes += parseInt(res.headers.get('content-length'), 10) || 15000;
                }
            }
        } catch { /* seed fails silently — counter starts at 0, self-heals over time */ }
        await self.clients.claim();
    })());
});

self.addEventListener('message', (e) => {
    if (e.data && e.data.type === 'SKIP_WAITING') self.skipWaiting();
});

// Helper: timestamp-tagged cache entries so SWR can decide freshness without
// re-fetching the entire response body.
async function swrFetch(request, cacheName, maxAgeMs) {
    const cache = await caches.open(cacheName);
    const cachedRaw = await cache.match(request);
    let cachedTime = 0;
    if (cachedRaw) {
        const tsStr = cachedRaw.headers.get('X-SW-Cached-At');
        cachedTime = tsStr ? parseInt(tsStr, 10) : 0;
    }
    // Fresh enough — return cached immediately, update cache in background.
    const isFresh = cachedRaw && (Date.now() - cachedTime) < maxAgeMs;
    if (isFresh) {
        // Background refresh — checks freshness to avoid overwriting a tag
        // the main path just stored (stale-then-fresh race). Deduplicated so
        // rapid repeat requests only spawn one background fetch.
        _bgRefreshRequests = _bgRefreshRequests || new Map();
        const bgUrl = request.url;
        if (!_bgRefreshRequests.has(bgUrl)) {
            _bgRefreshRequests.set(bgUrl, true);
            const bgController = new AbortController();
            const bgTimeout = setTimeout(() => bgController.abort(), 10000);
            fetch(request, { signal: bgController.signal }).then(netRes => {
                clearTimeout(bgTimeout);
                _bgRefreshRequests.delete(bgUrl);
                if (netRes && netRes.ok) {
                    caches.open(cacheName).then(bgCache => bgCache.match(request).then(existing => {
                        if (existing) {
                            const tsStr = existing.headers.get('X-SW-Cached-At');
                            const existingTime = tsStr ? parseInt(tsStr, 10) : 0;
                            if (existingTime > Date.now() - maxAgeMs) return;
                        }
                        const clone = netRes.clone();
                        const headers = new Headers(clone.headers);
                        headers.set('X-SW-Cached-At', String(Date.now()));
                        const tagged = new Response(clone.body, { status: clone.status, statusText: clone.statusText, headers });
                        const _prevB = _respBytes(existing);
                        bgCache.put(request, tagged)
                            .then(() => trackApiCachePut(bgCache, tagged, _prevB))
                            .catch((e) => { console.debug('SW bg cache.put failed (intentional silencer):', e && e.message); });
                    }).catch(() => {}))
                    .catch(() => {});
                }
            }).catch(() => { _bgRefreshRequests.delete(bgUrl); });
        }
        return cachedRaw;
    }
    // Stale or no cache — wait on network, fall back to cached if it fails.
    try {
        const netRes = await fetch(request);
        if (netRes && netRes.ok) {
            const clone = netRes.clone();
            const headers = new Headers(clone.headers);
            headers.set('X-SW-Cached-At', String(Date.now()));
            const tagged = new Response(clone.body, { status: clone.status, statusText: clone.statusText, headers });
            cache.put(request, tagged)
                .then(() => trackApiCachePut(cache, tagged, _respBytes(cachedRaw)))
                .catch((e) => { console.debug('SW cache.put failed (intentional silencer):', e && e.message); });
            return netRes;
        }
    } catch { /* network unreachable — fall through to cached or 503 */ }
    if (cachedRaw) return cachedRaw;
    return new Response('{"error":"offline"}', { status: 503, headers: { 'Content-Type': 'application/json' } });
}

// MAP_CACHE byte-budget tracking — maintains a running total so the
// LRU prune never needs to clone+measure every cached response body (which
// spikes ~30 MB on a 2000-tile cache). Each cache.put reads Content-Length
// from the fetch response; each cache.delete decrements the counter.
// Soft cap at 50 MB keeps the origin well under the shared Cache-Storage quota.
let _mapCacheBytes = 0;
let _tileEvicting = null;
const MAP_CACHE_MAX_BYTES = 50 * 1024 * 1024;
let _bgRefreshRequests = null;  // Map<url, boolean> — SWR background fetch dedup

// API_CACHE byte-budget tracking — same running-total scheme as the tile
// cache, evicting oldest-first by X-SW-Cached-At tag (URL sort is meaningless
// for telemetry/route-intel responses). Unbounded before: telemetry URLs embed
// float-precision coords and never repeat, so the cache grew ~11-18 MB/day on
// the move and ~100-150 MB/day while navigating. 25 MB keeps the origin well
// under quota while covering a multi-day offline horizon.
let _apiCacheBytes = 0;
let _apiEvicting = null;  // in-flight eviction promise (latch) — see FIX-1.4.1 (B12)
const API_CACHE_MAX_BYTES = 25 * 1024 * 1024;

// 1.17.12: a put on an existing URL REPLACES the entry, so the replaced
// entry's bytes must be subtracted first (audit finding, verified). Without
// this, every SWR refresh of the same telemetry URL added a full copy to the
// counter while the cache held one entry - after hours the counter dwarfed
// the real cache and eviction deleted genuinely cached API responses.
const _respBytes = (res) => {
    if (!res) return 0;
    const cl = parseInt(res.headers.get('content-length'), 10);
    return cl > 0 ? cl : 15000;  // consistent fallback for insert and evict
};
async function trackApiCachePut(cache, response, replacedBytes = 0) {
    _apiCacheBytes = Math.max(0, _apiCacheBytes - replacedBytes);
    _apiCacheBytes += _respBytes(response);
    if (_apiCacheBytes > API_CACHE_MAX_BYTES) await evictOldestApiEntries(cache);
}
async function evictOldestApiEntries(cache) {
    // FIX-1.4.1 (B12): promise latch instead of boolean — the old
    // `if (_isApiEvicting) return;` let a second concurrent caller skip
    // eviction entirely, leaving _apiCacheBytes over budget until the next
    // put happened to trigger eviction again. Callers now await the in-flight
    // eviction and re-check the budget after it settles.
    if (_apiEvicting) {
        await _apiEvicting;
        if (_apiCacheBytes <= API_CACHE_MAX_BYTES) return;
    }
    const task = (async () => {
        const keys = await cache.keys();
        const entries = [];
        // 1.16.1: bounded-batch match (PF-2 class) — the sequential await per
        // entry paid ~1700 serialized backend round-trips at eviction; same
        // sum/sort after collect, ~32x fewer stalls. Order irrelevant.
        for (let i = 0; i < keys.length; i += 32) {
            const batch = await Promise.all(keys.slice(i, i + 32).map(r => cache.match(r)));
            for (let j = 0; j < batch.length; j++) {
                const res = batch[j];
                if (!res) continue;
                const tsStr = res.headers.get('X-SW-Cached-At');
                const ts = tsStr ? parseInt(tsStr, 10) : 0;
                const cl = parseInt(res.headers.get('content-length'), 10) || 15000;
                entries.push({ req: keys[i + j], cl, ts });
            }
        }
        entries.sort((a, b) => a.ts - b.ts); // oldest first
        for (const ent of entries) {
            if (_apiCacheBytes <= API_CACHE_MAX_BYTES) break;
            await cache.delete(ent.req);
            _apiCacheBytes = Math.max(0, _apiCacheBytes - ent.cl);
        }
    })();
    _apiEvicting = task;
    try { await task; } finally { if (_apiEvicting === task) _apiEvicting = null; }
}

async function putTileInCache(cache, req, fetchRes) {
    const cl = parseInt(fetchRes.headers.get('content-length'), 10);
    _mapCacheBytes += cl > 0 ? cl : 15000;  // consistent fallback for insert and evict
    try {
        await cache.put(req, fetchRes.clone());
    } catch (e) {
        // FIX-1.4.1 (B11): a failed put (quota exceeded, etc.) must not leave
        // the byte budget inflated — the phantom bytes would trigger premature
        // evictions of perfectly good tiles on the next insert.
        _mapCacheBytes = Math.max(0, _mapCacheBytes - (cl > 0 ? cl : 15000));
        throw e;
    }
    if (_mapCacheBytes > MAP_CACHE_MAX_BYTES) await evictOldestTiles(cache);
}
async function evictOldestTiles(cache) {
    if (_tileEvicting) {
        await _tileEvicting;
        if (_mapCacheBytes <= MAP_CACHE_MAX_BYTES) return;
    }
    const task = (async () => {
        // 1.14.1: numeric zoom sort. The old `keys.sort()` stringified the
        // Request objects — lexicographic order puts '/14/…' BEFORE '/2/…'
        // ('1' < '2'), so the eviction deleted the z10-17 DRIVING tiles first
        // and kept the coarse z2-9 overviews until last — the exact inverse
        // of the stated "coarser detail first" intent, and it ate freshly
        // prefetched route corridors on the re-route that crossed the byte
        // budget. True response-header LRU is impossible for these entries
        // (no-cors opaque responses cannot carry X-SW-Cached-At), so zoom
        // order is the deterministic policy: coarse evicts first, the
        // turn-detail coverage survives.
        const zoomOf = (req) => {
            const m = ((req && req.url) || '').match(/\/(\d{1,2})\/-?\d+\/-?\d+(?:\.\w+)?(?:\?|$)/i);
            return m ? parseInt(m[1], 10) : 99;
        };
        const keys = await cache.keys();
        keys.sort((a, b) => zoomOf(a) - zoomOf(b)); // ascending zoom — coarse first
        // 1.16.1: batched size collection first (PF-2 class), then delete in
        // policy order — the old match-then-delete interleaving serialized a
        // backend round-trip per tile inside the eviction loop.
        const _sizes = new Map();
        for (let i = 0; i < keys.length; i += 32) {
            const batch = await Promise.all(keys.slice(i, i + 32).map(r => cache.match(r)));
            for (let j = 0; j < batch.length; j++) {
                const res = batch[j];
                if (!res) continue;
                _sizes.set(keys[i + j], parseInt(res.headers.get('content-length'), 10) || 15000);
            }
        }
        for (const req of keys) {
            if (_mapCacheBytes <= MAP_CACHE_MAX_BYTES) break;
            if (!_sizes.has(req)) continue;
            const cl = _sizes.get(req);
            await cache.delete(req);
            _mapCacheBytes = Math.max(0, _mapCacheBytes - cl);
        }
    })();
    _tileEvicting = task;
    try { await task; } finally { if (_tileEvicting === task) _tileEvicting = null; }
}

self.addEventListener('fetch', (e) => {
    if (e.request.method !== 'GET') return;

    const url = new URL(e.request.url);

// MAP TILE CACHE: Cache First, Network Fallback.
        // Byte-budget tracked in-memory; tile bodies are never cloned just to
        // measure size. Existence checked before cache.put to skip wasteful
        // Response.clone() on already-cached tiles.
        if (url.hostname === 'tile.openstreetmap.org' || url.hostname.endsWith('.tile.openstreetmap.org')) {
            e.respondWith((async () => {
                // 1.17.13 (perf sweep): tiles live ONLY in MAP_CACHE - probe it
                // directly instead of scanning all four caches per request.
                const cache = await caches.open(MAP_CACHE);
                const cached = await cache.match(e.request);
                if (cached) return cached;
                try {
                    const netRes = await fetch(e.request);
                    if (netRes.ok) {
                        const hit = await cache.match(e.request);
                        if (!hit) await putTileInCache(cache, e.request, netRes);
                    }
                    return netRes;
                } catch {
                    return new Response(
                        '<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256"><rect width="256" height="256" fill="#111"/><text x="128" y="128" fill="#333" font-family="monospace" font-size="14" text-anchor="middle">OFFLINE</text></svg>',
                        { headers: { 'Content-Type': 'image/svg+xml' } }
                    );
                }
            })());
        return;
    }

    // API REQUESTS — Stale-While-Revalidate with 5 minute freshness window.
    // Replaces the old "8s timeout race" pattern which waited for the *entire*
    // 8s before falling back to cache. SWR returns cached immediately if it's
    // recent, and refreshes in the background — much faster perceived speed for
    // repeated telemetry hits.
    if (url.hostname === 'api.open-meteo.com' ||
        url.hostname === 'air-quality-api.open-meteo.com' ||
        url.hostname === 'marine-api.open-meteo.com' ||
        url.hostname === 'geocoding-api.open-meteo.com' ||
        url.hostname === 'overpass-api.de' ||
        url.hostname === 'valhalla1.openstreetmap.de' ||
        url.hostname === 'router.project-osrm.org' ||
        url.hostname === 'api.bigdatacloud.net') {
        e.respondWith(swrFetch(e.request, API_CACHE, 5 * 60 * 1000));
        return;
    }

    // CDN vendor assets (tailwind/leaflet/chart/font-awesome/localforage/firebase/gstatic/fonts):
    // Cache First, Network Fallback. These are versioned & rare-change — perfect
    // for cache-first. Validates against CDN_CACHE so the precache survives.
    if (
        url.hostname === 'cdn.tailwindcss.com' ||
        url.hostname === 'unpkg.com' ||
        url.hostname === 'cdn.jsdelivr.net' ||
        url.hostname === 'cdnjs.cloudflare.com' ||
        url.hostname === 'fonts.googleapis.com' ||
        url.hostname === 'fonts.gstatic.com' ||
        url.hostname === 'www.gstatic.com'
    ) {
        e.respondWith((async () => {
            const cache = await caches.open(CDN_CACHE);
            const cached = await cache.match(e.request);
            if (cached) return cached;
            try {
                const res = await fetch(e.request);
                if (res && res.ok) {
                    const clone = res.clone();
                    const headers = new Headers(clone.headers);
                    headers.set('X-SW-Cached-At', String(Date.now()));
                    const tagged = new Response(clone.body, { status: clone.status, statusText: clone.statusText, headers });
                    await cache.put(e.request, tagged);
                }
                return res;
            } catch (err) {
                if (cached) return cached;
                throw err;
            }
        })());
        return;
    }

    // APP SHELL & SAME-ORIGIN.
    // P3: NAVIGATIONS (HTML documents) use stale-while-revalidate: the cached
    // shell answers INSTANTLY (precached at install, so even first offline
    // boot is fast) and the network copy refreshes the cache in the
    // background. Previous Network-First strategy paid a full HTML round-trip
    // before every online boot rendered. Freshness cost: one load behind,
    // covered by the existing SKIP_WAITING update flow. All other same-origin
    // assets stay Network-First with cache fallback (freshness matters more
    // than latency for worker.js/tailwind).
    if (url.origin === self.location.origin) {
        if (e.request.mode === 'navigate') {
            e.respondWith((async () => {
                const cache = await caches.open(APP_CACHE);
                const cached = await cache.match('./index.html');
                // 1.17.13 (security sweep): only the APP document may refresh the
                // shell cache. Any other same-origin HTML navigation (e.g. a
                // tracked reference snapshot opened in an iframe) used to
                // overwrite ./index.html with that page.
                const _navPath = new URL(e.request.url).pathname;
                const _isAppDoc = _navPath === '/' || _navPath === '/index.html' || _navPath === '/index';
                if (cached) {
                    // Background refresh — never blocks the response; failures are
                    // swallowed (offline boots fall through to the cached shell).
                    if (_isAppDoc) fetch(e.request).then(async (response) => {
                        if (response && response.status === 200 &&
                            (response.headers.get('content-type') || '').includes('text/html')) {
                            await cache.put('./index.html', response.clone());
                        }
                    }).catch(() => { /* offline — cached shell already served */ });
                    return cached;
                }
                // FIX: on a cache MISS the old code fired the background refresh
                // (above) AND then awaited a second identical fetch — two GET
                // /index.html on the very first post-purge boot. On miss, one
                // fetch serves AND seeds the cache.
                try {
                    const response = await fetch(e.request);
                    if (_isAppDoc && response && response.status === 200 &&
                        (response.headers.get('content-type') || '').includes('text/html')) {
                        await cache.put('./index.html', response.clone());
                    }
                    return response || Response.error();
                } catch {
                    return Response.error();
                }
            })());
            return;
        }
        e.respondWith((async () => {
            try {
                const response = await fetch(e.request);
                if (!response || response.status !== 200) return response;
                const cType = response.headers.get('content-type') || '';
                if (cType.includes('text/html') || cType.includes('text/css') ||
                    cType.includes('application/javascript') || cType.includes('image/')) {
                    const cache = await caches.open(APP_CACHE);
                    cache.put(e.request, response.clone()).catch((err) => { console.debug('SW app cache.put failed (intentional silencer):', err && err.message); });
                }
                return response;
            } catch {
                const cached = await caches.match(e.request);
                return cached || Response.error();
            }
        })());
        return;
    }

    // All other cross-origin requests: network only. FIX: the old code ended
    // with a caches.match fallback across ALL caches on these origins — but
    // NO code path ever cache.put()s them (identitytoolkit / firestore REST /
    // misc), so every unmatched cross-origin GET paid a guaranteed-miss
    // lookup before failing. Dead fallback removed.
    e.respondWith((async () => {
        const response = await fetch(e.request);
        return response;
    })());
});

// Cache stats query: page sends {type:'CACHE_STATS'} and the SW replies
// with {mapCacheBytes, max, tileCount} so the UI can render a compact
// gauge ("23/50MB · 142 tiles"). The user can see whether offline tiles
// are sufficient before driving into a dead zone.
// FIX-1.4.1b (H1/H2): the page can pass {resync:true} after it has written
// or deleted map-cache entries directly (downloadMapCache / executeMapClear
// mutate the on-disk cache the SW never sees via fetch) — the counter is
// re-seeded from disk before the reply so the gauge and LRU budget never
// drift from reality.
self.addEventListener('message', (e) => {
    if (e.data && e.data.type === 'CACHE_STATS') {
        // FIX: keep the SW alive across the resync — previously this ran as a
        // detached async listener; Chrome may terminate the SW mid-seed
        // (thousands of sequential cache.match reads after a large prefetch),
        // silently dropping the reply and leaving the gauge stale.
        e.waitUntil((async () => {
            if (e.data.resync) {
                _mapCacheBytes = 0;
                await seedMapCacheBytes();
                // FIX: runtime tile traffic is opaque/no-cors (Leaflet <img>
                // without crossOrigin) so putTileInCache's `netRes.ok` gate
                // NEVER fires and the in-fetch LRU evict is dead code — the
                // cache grew unbounded (page-side prefetch is the only
                // writer). Evict post-seed here + at activate so the budget
                // holds. evictOldestTiles has its own _tileEvicting latch.
                if (_mapCacheBytes > MAP_CACHE_MAX_BYTES) {
                    try { await evictOldestTiles(await caches.open(MAP_CACHE)); }
                    catch { /* eviction failure is non-fatal — next resync retries */ }
                }
            }
            let tileCount;
            try {
                const c = await caches.open(MAP_CACHE);
                tileCount = (await c.keys()).length;
            } catch (_err) { tileCount = -1; } // eslint-disable-line no-unused-vars
            // 1.16.4: the resync can outlive its client (seconds of seeding;
            // the user taps UPDATE / purges mid-resync) — posting to a dead
            // Client can reject inside the waitUntil promise as an unhandled
            // SW rejection and silently drop the reply anyway.
            try {
                e.source.postMessage({
                    type: 'CACHE_STATS_REPLY',
                    mapCacheBytes: _mapCacheBytes,
                    mapCacheMax: MAP_CACHE_MAX_BYTES,
                    tileCount
                });
            } catch (_err) { /* dead client — reply discarded, non-fatal */ } // eslint-disable-line no-unused-vars
        })());
    }
});
