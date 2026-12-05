        // --- FETCH WRAPPER ---
        const fetchWithRetry = async (url, options = {}, retries = 3, backoff = 500) => {
            const timeout = options.timeout || 15000;
            // PERF-17: hoist the per-retry fetch options outside the loop. The
            // previous code spread `{ ...options, signal: combinedSignal }` on
            // every iteration — under a 3-retry failure with 3 endpoints that's
            // up to 9 object spreads per weather-fetch-under-failure + per-retry
            // GC pressure on the closures the spread allocates. The hoisted
            // baseline is allocated once per `fetchWithRetry` call; only the
            // `signal` field is mutated per iteration.
            const fetchOpts = { ...options };
            for (let i = 0; i < retries; i++) {
                const controller = new AbortController();
                const id = setTimeout(() => controller.abort(), timeout);
                let combinedSignal = controller.signal;
                let abortHandler = null;
                if (options.signal) {
                    if (options.signal.aborted) { clearTimeout(id); throw new Error("Aborted before fetch initiated."); }
                    if (typeof AbortSignal !== 'undefined' && AbortSignal.any) {
                        combinedSignal = AbortSignal.any([options.signal, controller.signal]);
                    } else {
                        abortHandler = () => controller.abort();
                        options.signal.addEventListener('abort', abortHandler);
                    }
                }
                fetchOpts.signal = combinedSignal;
                try {
                    const res = await fetch(url, fetchOpts);
                    clearTimeout(id);
                    if (res.ok) return res;
                    if (res.status >= 500 || res.status === 429) {
                        if (i === retries - 1) throw new Error(`Fetch failed with status ${res.status} after ${retries} retries`);
                    } else {
                        // Client errors (4xx) are terminal — retrying won't fix a bad URL.
                        // Throw immediately so we don't waste 6s+ on doomed requests.
                        throw Object.assign(new Error(`Fetch rejected with status ${res.status}`), { status: res.status, terminal: true });
                    }
                } catch (e) {
                    clearTimeout(id);
                    // AbortError means the caller explicitly cancelled via AbortController
                    // (weatherAbort / timeout) — retrying would waste 2×backoff cycles
                    // on an intent-to-terminate condition.
                    if (e && e.name === 'AbortError') throw e;
                    if (e.terminal || i === retries - 1) throw e;
                } finally {
                    if (abortHandler && options.signal) options.signal.removeEventListener('abort', abortHandler);
                }
                await new Promise(r => setTimeout(r, backoff * Math.pow(2, i) + (Math.random() * 200)));
            }
            throw new Error(`Fetch failed after ${retries} retries: ${url}`);
        };

        // 1.14.1: body-read budget. fetch() resolves at HEADERS and
        // fetchWithRetry clears its per-attempt timer there — a response
        // whose body then stalls (torn-down mobile link, proxy hiccup)
        // left the caller awaiting body() until the browser killed the
        // socket (minutes). The radar/METAR/AQ/marine/weather callers sit
        // INSIDE the single-flight latch, so one stalled origin froze ALL
        // telemetry (no retry even fired). Race the body read against its
        // own timer; a stall resolves null — every caller already treats
        // null as "no data" (the never-throw contract).
        async function readBodyOrNull(res, ms, reader) {
            // 1.16.1: clear the race timer on settle (one live timer per body
            // read lingered past the race) + debug on catch so a malformed-but-
            // fast body is distinguishable from a stall in diagnostics.
            let _t = null;
            try {
                if (!res) return null;
                const body = await Promise.race([
                    reader(res),
                    new Promise(resolve => { _t = setTimeout(() => resolve(null), ms); })
                ]);
                return body || null;
            } catch (e) { console.debug('readBodyOrNull failed:', e && e.message); return null; }
            finally { if (_t) clearTimeout(_t); }
        }

