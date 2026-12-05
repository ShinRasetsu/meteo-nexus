        // --- WMO LOOKUP TABLES ---
        const WMO_CODES = {
            0: 'Clear Sky', 1: 'Mainly Clear', 2: 'Partly Cloudy', 3: 'Overcast',
            45: 'Fog', 48: 'Depositing Rime Fog', 51: 'Light Drizzle', 53: 'Moderate Drizzle', 55: 'Dense Drizzle',
            56: 'Light Freezing Drizzle', 57: 'Dense Freezing Drizzle',
            61: 'Slight Rain', 63: 'Moderate Rain', 65: 'Heavy Rain',
            66: 'Light Freezing Rain', 67: 'Heavy Freezing Rain',
            71: 'Slight Snow Fall', 73: 'Moderate Snow Fall', 75: 'Heavy Snow Fall', 77: 'Snow Grains',
            80: 'Slight Rain Showers', 81: 'Moderate Rain Showers', 82: 'Violent Rain Showers',
            85: 'Slight Snow Showers', 86: 'Heavy Snow Showers',
            95: 'Thunderstorm', 96: 'Thunderstorm + Hail', 99: 'Heavy Thunderstorm + Hail'
        };
        // WMO codes that indicate active precipitation is happening *now* (drizzle,
        // rain, freezing rain, snow, thunderstorm). The `current.weather_code` from
        // Open-Meteo is an observation (or near-nowcast), unlike the ensemble
        // agreement which is a forecast vote. When the observation says it is
        // raining the dashboard status must say so even if the ensemble agreement
        // is below the WET_LIKELY_PCT threshold — without this override the
        // dashboard would display "RAIN POSSIBLE" while the user is getting soaked.
        const WMO_RAIN_CODES = new Set([
            51, 53, 55, 56, 57,        // drizzle + freezing drizzle
            61, 63, 65, 66, 67,        // rain + freezing rain
            80, 81, 82,                // rain showers
            71, 73, 75, 77, 85, 86,    // snow (counts as active precip too)
            95, 96, 99                 // thunderstorms (always contain rain)
        ]);

        const WMO_ICONS = {
            0: 'fa-sun', 1: 'fa-sun', 2: 'fa-cloud-sun', 3: 'fa-cloud',
            45: 'fa-smog', 48: 'fa-smog', 51: 'fa-cloud-rain', 53: 'fa-cloud-rain', 55: 'fa-cloud-showers-heavy',
            56: 'fa-cloud-meatball', 57: 'fa-cloud-meatball',
            61: 'fa-cloud-rain', 63: 'fa-cloud-showers-heavy', 65: 'fa-cloud-showers-water',
            66: 'fa-cloud-meatball', 67: 'fa-cloud-meatball',
            71: 'fa-snowflake', 73: 'fa-snowflake', 75: 'fa-snowflake', 77: 'fa-snowflake',
            80: 'fa-cloud-rain', 81: 'fa-cloud-showers-heavy', 82: 'fa-cloud-showers-water',
            85: 'fa-snowflake', 86: 'fa-snowflake',
            95: 'fa-cloud-bolt', 96: 'fa-cloud-bolt', 99: 'fa-cloud-bolt'
        };

        // Granular observed-weather status — every WMO code gets a distinct “at a glance”
        // label so LIGHT DRIZZLE (51) never reads as RAIN NOW (61/65). The dashboard
        // previously collapsed all 16 precip codes into binary isRainingNow → "RAIN NOW"
        // (red), so a trace 0.05 mm drizzle with 32% ensemble agreement still painted
        // the card red — the exact confusion in the bug report (light drizzle vs rain).
        // Now each code maps to its own label + tone; precipitation is gated on
        // measurable precip (>=0.1 mm trace per WMO, same as WeatherEnsemble.PRECIP_MIN_MM)
        // so a stray 51 at 0.0 mm falls back to ensemble / cloud status instead of
        // false alarming.
        const WMO_STATUS = {
            0:  { label: 'CLEAR',                   tone: 'success', isPrecip: false },
            1:  { label: 'MAINLY CLEAR',            tone: 'success', isPrecip: false },
            2:  { label: 'PARTLY CLOUDY',           tone: 'success', isPrecip: false },
            3:  { label: 'OVERCAST',                tone: 'success', isPrecip: false },
            45: { label: 'FOG',                     tone: 'warning', isPrecip: false },
            48: { label: 'RIME FOG',                tone: 'warning', isPrecip: false },
            51: { label: 'LIGHT DRIZZLE',           tone: 'warning', isPrecip: true },
            53: { label: 'DRIZZLE',                 tone: 'warning', isPrecip: true },
            55: { label: 'HEAVY DRIZZLE',           tone: 'warning', isPrecip: true },
            56: { label: 'FREEZING DRIZZLE',        tone: 'danger',  isPrecip: true },
            57: { label: 'HEAVY FREEZING DRIZZLE',  tone: 'danger',  isPrecip: true },
            61: { label: 'LIGHT RAIN',              tone: 'warning', isPrecip: true },
            63: { label: 'RAIN',                    tone: 'danger',  isPrecip: true },
            65: { label: 'HEAVY RAIN',              tone: 'danger',  isPrecip: true },
            66: { label: 'FREEZING RAIN',           tone: 'danger',  isPrecip: true },
            67: { label: 'HEAVY FREEZING RAIN',     tone: 'danger',  isPrecip: true },
            71: { label: 'LIGHT SNOW',              tone: 'warning', isPrecip: true },
            73: { label: 'SNOW',                    tone: 'warning', isPrecip: true },
            75: { label: 'HEAVY SNOW',              tone: 'danger',  isPrecip: true },
            77: { label: 'SNOW GRAINS',             tone: 'warning', isPrecip: true },
            80: { label: 'LIGHT SHOWERS',           tone: 'warning', isPrecip: true },
            81: { label: 'SHOWERS',                 tone: 'danger',  isPrecip: true },
            82: { label: 'HEAVY SHOWERS',           tone: 'danger',  isPrecip: true },
            85: { label: 'LIGHT SNOW SHOWERS',      tone: 'warning', isPrecip: true },
            86: { label: 'HEAVY SNOW SHOWERS',      tone: 'danger',  isPrecip: true },
            95: { label: 'THUNDERSTORM',            tone: 'danger',  isPrecip: true },
            96: { label: 'T-STORM + HAIL',          tone: 'danger',  isPrecip: true },
            99: { label: 'SEVERE T-STORM',          tone: 'danger',  isPrecip: true }
        };
        function hasMeasurablePrecip(curr) {
            if (!curr) return false;
            const p = (typeof curr.precipitation === 'number') ? curr.precipitation : 0;
            const r = (typeof curr.rain === 'number') ? curr.rain : 0;
            const s = (typeof curr.showers === 'number') ? curr.showers : 0;
            const sn = (typeof curr.snowfall === 'number') ? curr.snowfall : 0;
            // snowfall is cm (API unit) — 0.1 cm trace ≈ 1 mm snow, matches 0.1 mm liquid
            return (p >= 0.1) || (r >= 0.1) || (s >= 0.1) || (sn >= 0.1);
        }
        function hasTracePrecip(curr) {
            if (!curr) return false;
            const p = (typeof curr.precipitation === 'number') ? curr.precipitation : 0;
            const r = (typeof curr.rain === 'number') ? curr.rain : 0;
            const s = (typeof curr.showers === 'number') ? curr.showers : 0;
            const sn = (typeof curr.snowfall === 'number') ? curr.snowfall : 0;
            const any = Math.max(p, r, s, sn);
            return any >= 0.01 && any < 0.1;
        }
        // Memoized WMO status — fetch-rate call, but HUD route nodes can call per waypoint
        // (up to 99× per 5-min intel refresh). Cache on code+precKey avoids 99× map lookups.
        const _wmoStatusCache = new Map();
        function getWmoStatus(code, curr) {
            const entry = WMO_STATUS[code];
            if (!entry) return null;
            if (!entry.isPrecip) return entry;
            const p = (typeof curr?.precipitation === 'number') ? curr.precipitation : 0;
            const r = (typeof curr?.rain === 'number') ? curr.rain : 0;
            const s = (typeof curr?.showers === 'number') ? curr.showers : 0;
            const sn = (typeof curr?.snowfall === 'number') ? curr.snowfall : 0;
            const maxPrec = Math.max(p, r, s, sn);
            const precKey = maxPrec < 0.01 ? 0 : maxPrec < 0.1 ? 1 : 2;
            const cacheKey = code + '|' + precKey;
            if (_wmoStatusCache.has(cacheKey)) return _wmoStatusCache.get(cacheKey);
            let out;
            if (maxPrec >= 0.1) out = entry;
            else if (maxPrec >= 0.01) {
                // Trace 0.01-0.09 mm: preserve at-a-glance nuance as TRACE, muted warning,
                // not hidden as ensemble. Still isPrecip for icon but not sonar-trigger.
                out = { label: 'TRACE ' + entry.label, tone: 'warning', isPrecip: true, isTrace: true };
            } else out = null;
            // Cap cache to 64 entries (28 codes × 3 buckets = 84 max, but LRU not needed)
            if (_wmoStatusCache.size > 64) _wmoStatusCache.clear();
            _wmoStatusCache.set(cacheKey, out);
            return out;
        }

