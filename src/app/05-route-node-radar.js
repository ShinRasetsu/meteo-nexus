        // --- PER-ROUTE-NODE RADAR (1.13.0) — "WET NOW per node" ---
        // The radar is SPATIAL: one decoded tile batch covers a whole route,
        // so every node's rain check costs ~2-9 tile fetches total (not 99
        // point API calls). Samples are keyed by rounded lat/lon so the
        // timeline renderer aligns by geography, not array order. A radar
        // echo at a node is a MEASUREMENT — tier-0 on the node verdict, same
        // doctrine as the pin. Transparent pixels never claim "dry" — radar
        // only ADDS wetness to nodes (missing ≠ clear, per node).
        // Adaptive zoom: z7 (~1.2 km/px) when the route fits ≤9 tiles, else
        // z6, else z5; spans beyond 9 tiles at z5 (~2800 km, flight-class)
        // are skipped honestly.
        async function fetchRadarRouteSample(nodes) {
            try {
                if (!nodes || !nodes.length || !state.mapObj) return null;
                // 1.13.2: self-refresh frames (cold-cache routes previously
                // silently abstained for up to one TTL).
                if (!(await ensureRadarFrames())) return null;
                const frames = _radarFramesCache.json.radar.past;
                const frame = frames[frames.length - 1];
                let minLat = 90, maxLat = -90, minLon = 180, maxLon = -180;
                for (const n of nodes) {
                    if (typeof n.lat !== 'number' || typeof n.lon !== 'number') continue;
                    if (n.lat < minLat) minLat = n.lat;
                    if (n.lat > maxLat) maxLat = n.lat;
                    if (n.lon < minLon) minLon = n.lon;
                    if (n.lon > maxLon) maxLon = n.lon;
                }
                const tileFor = (lat, lon, z) => {
                    const n2 = Math.pow(2, z);
                    const tx = Math.floor((lon + 180) / 360 * n2);
                    const latRad = lat * Math.PI / 180;
                    const ty = Math.floor((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2 * n2);
                    return { tx, ty, n2 };
                };
                let z = 7, t0 = null;
                for (const zc of [7, 6, 5]) {
                    const a = tileFor(maxLat, minLon, zc), b = tileFor(minLat, maxLon, zc);
                    const span = (b.tx - a.tx + 1) * (b.ty - a.ty + 1);
                    if (span <= 9) { z = zc; t0 = { x0: a.tx, y0: a.ty, x1: b.tx, y1: b.ty }; break; }
                }
                if (!t0) { console.debug('[radar] route span exceeds tile budget — skipping route sample'); return null; }
                // Fetch + decode the tile batch. 1.13.2 perf: tiles fetch in
                // PARALLEL (Promise.all, ≤9 bounded — was a sequential loop,
                // ~9× RTT on degraded links) and each tile is read back ONCE
                // (one getImageData per tile instead of one per node — 99 → ≤9
                // GPU→CPU syncs per sample). A failed tile makes its nodes
                // abstain (missing ≠ clear).
                const tileData = new Map(); // key "tx,ty" -> Uint8ClampedArray (full 256×256 RGBA)
                const tileJobs = [];
                for (let tx = t0.x0; tx <= t0.x1; tx++) {
                    for (let ty = t0.y0; ty <= t0.y1; ty++) {
                        tileJobs.push((async () => {
                            const url = `${CONFIG.radarTileHost}${frame.path}/256/${z}/${tx}/${ty}/2/1_1.png`;
                            try {
                                const r = await fetchWithRetry(url, { priority: 'low', timeout: 5000 }, 1, 500);
                                // 1.16.1: body raced — fetchWithRetry's timer covers
                                // headers only; a headers-then-stall tile hung this
                                // Promise.all forever (every other body read rides
                                // readBodyOrNull). Null blob → tile skipped, its
                                // nodes abstain (missing ≠ clear).
                                const blob = await readBodyOrNull(r, 8000, x => x.blob());
                                if (!blob) return;
                                const bmp = await createImageBitmap(blob);
                                // PF-1 (1.15.1): pooled decode canvas — draw→read is
                                // synchronous (no await between), so sharing the module
                                // canvas across the parallel tile jobs is safe (see
                                // the _radarCv sharing contract).
                                if (_radarCv.width !== bmp.width || _radarCv.height !== bmp.height) { _radarCv.width = bmp.width; _radarCv.height = bmp.height; }
                                _radarCx.clearRect(0, 0, bmp.width, bmp.height); // 1.17.15: shared canvas - no stale pixels behind transparency
                                _radarCx.drawImage(bmp, 0, 0);
                                // 1.17.12: size captured BEFORE close (audit
                                // finding, verified). An ImageBitmap's
                                // width/height read 0 once detached, so the old
                                // order made getImageData(0,0,0,0) throw for
                                // EVERY tile job and the route-node radar
                                // silently produced nothing.
                                const _bw = bmp.width, _bh = bmp.height;
                                bmp.close && bmp.close();
                                tileData.set(tx + ',' + ty, _radarCx.getImageData(0, 0, _bw, _bh).data);
                            } catch (e) { console.debug('[radar] route tile fetch failed:', e && e.message); }
                        })());
                    }
                }
                await Promise.all(tileJobs);
                if (!tileData.size) return null;
                // Sample every node: 3x3 max-alpha window around its pixel,
                // read from the tile's full pixel buffer with edge clamping.
                // 1.13.2 audit fix: the window loop previously scanned i < 12
                // (top row only — every node was sampled ~1 pixel NORTH).
                const samples = new Map();
                const n2 = Math.pow(2, z);
                for (const n of nodes) {
                    if (typeof n.lat !== 'number' || typeof n.lon !== 'number') continue;
                    const gxF = (n.lon + 180) / 360 * n2 * 256;
                    const latRad = n.lat * Math.PI / 180;
                    const gyF = (1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2 * n2 * 256;
                    const tx = Math.floor(gxF / 256), ty = Math.floor(gyF / 256);
                    const data = tileData.get(tx + ',' + ty);
                    if (!data) continue;   // tile fetch failed — node abstains, never claims dry
                    const lx = Math.floor(gxF) - tx * 256, ly = Math.floor(gyF) - ty * 256;
                    let bestA = 0, bestPx = -1, bestPy = -1;
                    for (let wy = Math.max(0, ly - 1); wy <= Math.min(255, ly + 1); wy++) {
                        for (let wx = Math.max(0, lx - 1); wx <= Math.min(255, lx + 1); wx++) {
                            const a = data[(wy * 256 + wx) * 4 + 3];
                            if (a > bestA) { bestA = a; bestPx = wx; bestPy = wy; }
                        }
                    }
                    if (bestA < 100) {
                        const key = Math.round(n.lat * 10000) + ',' + Math.round(n.lon * 10000);
                        samples.set(key, { cls: null, mmh: 0 });
                        continue;
                    }
                    const base = (bestPy * 256 + bestPx) * 4;
                    const m = radarClassForPixel(data[base], data[base + 1], data[base + 2]);
                    const key = Math.round(n.lat * 10000) + ',' + Math.round(n.lon * 10000);
                    samples.set(key, { cls: m.cls, mmh: m.mmh });
                }
                return { frameTime: frame.time, ts: Date.now(), map: samples };
            } catch (e) { console.debug('[radar] route sample failed:', e && e.message); return null; }
        }

        // 1.13.2: shared commit for route samples — applies BOTH gates the
        // audit found missing: (a) route identity (a slow sample for an old
        // route can no longer clobber a newer route's result — capture the
        // nodes ref at initiation, discard if the route changed mid-flight)
        // and (b) frame version (re-sampling an unchanged frame for unchanged
        // nodes was a pure redundant re-download, ~1MB/hr at highway speed).
        function commitRouteRadarSample(rs, sampledNodesRef) {
            try {
                if (!rs) return false;
                if (state.routeNodes !== sampledNodesRef) return false; // route swapped mid-flight
                // 1.16.1: frame recency — a hung sample for frame T1 resolving
                // after T2 (same route) regressed the timeline to older weather
                // with no log. Older frameTime never overwrites newer.
                if (state.routeNodesRadar && typeof rs.frameTime === 'number' &&
                    typeof state.routeNodesRadar.frameTime === 'number' &&
                    rs.frameTime < state.routeNodesRadar.frameTime) return false;
                if (state.routeNodesRadar &&
                    state.routeNodesRadar.frameTime === rs.frameTime &&
                    state.routeNodesRadar.nodesRef === sampledNodesRef) return false; // same frame, same route
                state.routeNodesRadar = rs;
                state.routeNodesRadar.nodesRef = sampledNodesRef;
                try {
                    let _wet = 0;
                    for (const v of rs.map.values()) if (v.cls) _wet++;
                    window.__METEO_CORE_STATE.routeNodesRadarSummary = { nodes: rs.map.size, wet: _wet, frameTime: rs.frameTime };
                } catch (_) { /* best-effort */ }
                return true;
            } catch (_) { return false; }
        }

