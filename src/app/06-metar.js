        // --- METAR GROUND TRUTH (1.13.0) — the human/instrument observation ---
        // aviationweather.gov serves no CORS headers, so the browser cannot
        // fetch it directly — the user's Cloudflare Worker proxies it
        // (/metar route, deployed 2026-09-25, verified live). Station table
        // coords verified against the live API. METAR is a REGIONAL truth
        // (nearest station may be tens of km away), so it participates on the
        // WET side only — corroborating rain claims — and never refutes:
        // a 40 km-away clear observation cannot dry a real drizzle at the pin
        // (the same displacement honesty as the quorum rule).
        const METAR_STATIONS = [
            { id: 'RPLL', lat: 14.507, lon: 121.004, name: 'Manila/Aquino Intl' },
            { id: 'RPLB', lat: 14.794, lon: 120.271, name: 'Subic Bay Intl' },
            { id: 'RPLI', lat: 18.178, lon: 120.532, name: 'Laoag Intl' },
            { id: 'RPVM', lat: 10.308, lon: 123.978, name: 'Mactan-Cebu Intl' },
            { id: 'RPMZ', lat: 6.92,  lon: 122.063, name: 'Zamboanga Intl' }
        ];
        async function fetchMetarObs(lat, lon) {
            try {
                let best = null, bestD = Infinity;
                for (const s of METAR_STATIONS) {
                    const d = fastDistance(lat, lon, s.lat, s.lon);
                    if (d < bestD) { bestD = d; best = s; }
                }
                if (!best || bestD > 150000) return null; // >150 km — no representative station
                const r = await fetchWithRetry(`${CONFIG.edgeProxy}/metar?ids=${best.id}`, { priority: 'low', timeout: 5000 }, 1, 500);
                const j = await readBodyOrNull(r, 8000, x => x.json());
                if (!j) return null;
                const m = Array.isArray(j) ? j[0] : (j && j.icaoId ? j : null);
                if (!m || !m.icaoId) return null;
                const obsTime = (typeof m.obsTime === 'number') ? m.obsTime * 1000 : null;
                // Freshness: METARs publish hourly (+SPECI on changes); older than
                // 100 min = stale — publish for diagnostics but never vote.
                if (!obsTime) return null;
                const fresh = (Date.now() - obsTime) <= 100 * 60 * 1000;
                const wx = Array.isArray(m.wx) ? m.wx.join(' ') : '';
                // Present-weather precip groups (RA/DZ/TS/SH/SN/UP/GR/GS) as
                // substrings of the joined codes — 'TSRA' hits RA+TS, '-RA' hits RA,
                // non-precip codes (BR/HZ/FU/FG) never match.
                const wet = /RA|DZ|TS|SH|SN|UP|GR|GS/.test(wx);
                const cb = (typeof m.rawOb === 'string') && /\bCB\b/.test(m.rawOb); // cumulonimbus reported
                return {
                    station: best.id, name: best.name,
                    distKm: Math.round(bestD / 1000),
                    fresh, wet, cb,
                    wx: wx || 'none', cover: (typeof m.cover === 'string' ? m.cover : null),
                    raw: (typeof m.rawOb === 'string' ? m.rawOb : null),
                    obsTime
                };
            } catch (e) { console.debug('[metar] fetch failed:', e && e.message); return null; }
        }

