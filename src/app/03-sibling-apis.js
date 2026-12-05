        // --- SIBLING APIs (Open-Meteo family: air-quality, marine, geocoding,
        // elevation) ---
        // Same conventions as the forecast API (free, keyless, same JSON
        // shapes) on their own hosts (see CONFIG + CSP connect-src).
        // fetchSiblingJSON NEVER throws — a sick sibling resolves null so it
        // can never break the main telemetry render. Each sibling publishes
        // to __METEO_CORE_STATE, persists its own IndexedDB row, and paints
        // its own UI row directly (siblings land after the main render; they
        // don't ride processTelemetryPayload).
        async function fetchSiblingJSON(label, url, timeoutMs = 10000) {
            try {
                const r = await fetchWithRetry(url, { priority: 'low', timeout: timeoutMs }, 1, 500);
                // 1.14.1: body raced (see readBodyOrNull) — siblings sit inside
                // the fetch latch; a headers-then-stall body must not freeze it.
                return await readBodyOrNull(r, timeoutMs + 3000, x => x.json());
            } catch (e) { console.debug(`[sibling:${label}] unavailable:`, e && e.message); return null; }
        }

