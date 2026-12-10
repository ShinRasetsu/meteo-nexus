        // --- findHourIndexForUnixMs ---
        // Returns the index `i` in a SORTED-ASCENDING array of unix-second
        // timestamps (`times`) whose wall-clock is closest to `unixMsTarget`
        // (a Unix millisecond value). O(log n) binary search — previously
        // open-coded as a per-frame O(n) loop in `renderRouteIntelTimeline`
        // (up to 99 nodes × 168 hourly entries = ~16k iterations per render)
        // and again in `normalizeTelemetryData` (per telemetry fetch). Open-
        // Meteo guarantees hourly.time is ascending in unix seconds.
        function findHourIndexForUnixMs(times, unixMsTarget) {
            const len = times.length;
            if (len === 0) return 0;
            // Convert target to seconds to compare apples to apples.
            const targetSec = unixMsTarget / 1000;
            // Upper-bound binary search: find first index whose time >= target.
            let lo = 0, hi = len - 1, best = 0, bestAbs = Infinity;
            while (lo <= hi) {
                const mid = (lo + hi) >> 1;
                const v = times[mid];
                const a = Math.abs(v - targetSec);
                if (a < bestAbs) { bestAbs = a; best = mid; }
                if (v === targetSec) return mid;
                if (v < targetSec) lo = mid + 1;
                else hi = mid - 1;
            }
            // After the loop, `lo` may have moved past `hi` — verify against
            // the neighbour on the off chance the true closest sits there.
            // (best could be off by 1 for arrays with duplicate entries, but
            // hourly.times are unique; we keep this for safety.)
            if (lo < len && lo !== best) {
                const a = Math.abs(times[lo] - targetSec);
                if (a < bestAbs) best = lo;
            }
            if (best > 0) {
                const a = Math.abs(times[best - 1] - targetSec);
                if (a < bestAbs) best = best - 1;
            }
            return best;
        }

        // Format unix seconds to local HH:MM using cached utcOffsetSec.
        // Hoisted to module scope to avoid per-fetch closure allocation.
        // Takes explicit offset so callers can pass the cached value directly.
        function fmtHour(unixSec, utcOffsetSec = 0) {
            const localSec = ((unixSec + utcOffsetSec) % 86400 + 86400) % 86400;
            const hh = String(Math.floor(localSec / 3600)).padStart(2, '0');
            const mm = String(Math.floor((localSec % 3600) / 60)).padStart(2, '0');
            return `${hh}:${mm}`;
        }

        const sanitizeHTML = (str) => {
            const temp = document.createElement('div');
            temp.textContent = str;
            return temp.innerHTML;
        };
        // 1.17.12: ATTRIBUTE-context escaper (audit finding, verified). The
        // text-node round trip above escapes & < > but never quotes, so it is
        // unsafe inside title="...". OSM station names are third-party input;
        // with 'unsafe-inline' in the CSP an injected handler would execute.
        const sanitizeAttr = (str) => sanitizeHTML(str).replace(/"/g, '&quot;').replace(/'/g, '&#39;');

