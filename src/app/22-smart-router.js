        // --- SMART ROUTER ---
        const SmartRouter = L.Class.extend({
            initialize: function(options) {
                this.osrm = L.Routing.osrmv1({ serviceUrl: 'https://router.project-osrm.org/route/v1' });
            },
            route: async function(waypoints, callback, context, options) {
                const conf = FuelManager.getConfig();
                const hasExclusions = conf.avoidTolls || conf.avoidHighways || conf.avoidFerries;

                // OSRM can hold a connection open effectively forever if the
                // server stalls mid-route. Leaflet Routing Machine has no
                // timeout of its own. Race it against a 12s wall clock so we
                // always progress to the Valhalla fallback within bounded time.
                const OSRM_TIMEOUT_MS = 12000;
                const fetchOSRM = () => new Promise((resolve, reject) => {
                    let settled = false;
                    const timer = setTimeout(() => {
                        if (settled) return;
                        settled = true;
                        reject(new Error(`OSRM timed out after ${OSRM_TIMEOUT_MS}ms`));
                    }, OSRM_TIMEOUT_MS);
                    try {
                        this.osrm.route(waypoints, (err, routes) => {
                            if (settled) return;
                            settled = true;
                            clearTimeout(timer);
                            if (err || !routes || routes.length === 0) reject(err || new Error("OSRM failed"));
                            else { let r = routes[0]; r.engine = 'OSRM'; r.mode = 'STD'; resolve(r); }
                        }, context, options);
                    } catch (e) {
                        if (!settled) { settled = true; clearTimeout(timer); reject(e); }
                    }
                });

                const getValhallaPayload = () => ({
                    locations: waypoints.map(wp => ({ lat: wp.latLng.lat, lon: wp.latLng.lng })),
                    costing: "auto", units: "kilometers",
                    directions_type: "instructions",
                    costing_options: { auto: {
                        toll_booth_penalty: conf.avoidTolls ? 999999 : 0,
                        toll_booth_cost: conf.avoidTolls ? 999999 : 0,
                        use_tolls: conf.avoidTolls ? 0 : 1,
                        use_highways: conf.avoidHighways ? 0 : 1,
                        use_ferry: conf.avoidFerries ? 0 : 1
                    }}
                });

                // FIX-1.4.1c (M1): fetch+validate only — the decode is deferred
                // until after the winner is chosen (below). Both Valhalla
                // requests previously decoded every leg in the worker at
                // fetch-time, then only the faster route was used: the loser's
                // full decode chain (worker round-trip + coords concat) was 100%
                // wasted on every route request. Winning is decided by
                // summary.totalTime, which needs no decoding.
                const fetchValhallaMeta = async (endpoint) => {
                    const req = getValhallaPayload();
                    const res = await fetchWithRetry(endpoint, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
                        body: JSON.stringify(req), timeout: 12000
                    }, 2, 500);
                    if (!res.ok) throw new Error(`Valhalla HTTP ${res.status}`);
                    const data = await res.json();
                    if (!data.trip || !Array.isArray(data.trip.legs) || data.trip.legs.length === 0) throw new Error('Valhalla response missing trip.legs');
                    let totalDist = 0, totalTime = 0;
                    for (const leg of data.trip.legs) {
                        if (!leg.summary || !leg.shape) throw new Error('Valhalla leg missing summary or shape');
                        totalDist += leg.summary.length * 1000;
                        totalTime += leg.summary.time;
                    }
                    return { data, totalDist, totalTime };
                };

                if (!hasExclusions) {
                    try {
                        const osrmRoute = await fetchOSRM();
                        window.lastWinningEngine = `${osrmRoute.engine}-${osrmRoute.mode}`;
                        callback.call(context, null, [osrmRoute]);
                        return;
                    } catch (e) { console.warn("OSRM Primary Engine Failed. Attempting Valhalla fallback.", e); }
                }

try {
                    // FIX: the "redundant" pair were byte-identical POSTs to the
                    // SAME host — correlated failures (host down = both fail)
                    // at 2x load for a winner decision (totalTime) that needs
                    // no comparison. Single fetch; the OSRM-fallback catch
                    // below still covers failure.
                    const optimal = await fetchValhallaMeta('https://valhalla1.openstreetmap.de/route');
                    // FIX-1.4.1c (M1): decode only the winning route's legs now.
                    let coords = [];
                    for (const leg of optimal.data.trip.legs) {
                        const rawCoords = await workerTask('DECODE_VALHALLA', { shape: leg.shape });
                        coords = coords.concat(rawCoords.map(c => L.latLng(c.lat, c.lng)));
                    }
                    const optimalRoute = {
                        name: `Valhalla Tactical Route (auto)`, engine: 'VALHALLA', mode: 'FAST',
                        coordinates: coords, instructions: [],
                        summary: { totalDistance: optimal.totalDist, totalTime: optimal.totalTime },
                        inputWaypoints: waypoints, waypoints: waypoints
                    };
                    window.lastWinningEngine = `${optimalRoute.engine}-${optimalRoute.mode}`;
                    callback.call(context, null, [optimalRoute]);
                } catch(e) {
                    console.warn("Optimal Routing Engine Consensus Failed. Attempting pure OSRM fallback (Exclusions Ignored).", e);
                    if (window.reportRoutingFallback) window.reportRoutingFallback();
                    window.lastWinningEngine = "OSRM-FALLBACK";
                    this.osrm.route(waypoints, callback, context, options);
                }
            }
        });

