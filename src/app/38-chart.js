        // --- CHART ---
        // CHANGED: gains tempBand param, adds Temp Min/Max datasets (indices 6+7) as a
        // shaded confidence band without adding a legend entry or tooltip line.
        // PERF-19: hoisted date-format options literal. The x-axis tick
        // callback at the long-form `toLocaleDateString` branch (used for chart
        // ticks farther out than Today/Tomorrow/Yesterday, typically ~9 of 12
        // visible ticks on a 7-day slice) was previously allocating the literal
        // `{ weekday, month, day }` object literal on every callback
        // invocation. Chart.js calls the tick callback both on redraw and on
        // hover; the literal allocation now lives at module scope.
        const _DATE_FMT_LONG_OPTS = { weekday: 'short', month: 'short', day: 'numeric' };
        const _DATE_FMT_SHORT_OPTS = { weekday: 'short' };
        // 1.16.6 (B3): "now" vertical marker. The 24h slice always starts at the
        // current hour (maxSlice = nowIndex + 24), so "now" is data index 0 — but
        // nothing drew it: the left edge was only IMPLICITLY now. A dashed line +
        // NOW tag anchors the plot (no new CDN dependency — a 20-line inline
        // plugin, the annotation plugin was deliberately not added).
        const _nowLinePlugin = {
            id: 'nowLine',
            afterDatasetsDraw(chart) {
                const xScale = chart.scales && chart.scales.x;
                if (!xScale) return;
                const x = xScale.getPixelForValue(0);
                if (!Number.isFinite(x)) return;
                const area = chart.chartArea;
                if (!area) return;
                const g = chart.ctx;
                g.save();
                g.strokeStyle = 'rgba(255,255,255,0.55)';
                g.lineWidth = 1;
                g.setLineDash([4, 4]);
                g.beginPath();
                g.moveTo(x, area.top);
                g.lineTo(x, area.bottom);
                g.stroke();
                g.setLineDash([]);
                g.fillStyle = 'rgba(255,255,255,0.8)';
                g.font = 'bold 9px "JetBrains Mono", monospace';
                g.textAlign = 'left';
                g.textBaseline = 'top';
                g.fillText('NOW', x + 4, area.top + 4);
                g.restore();
            }
        };
        function renderChart(labels, timesUnix, rainData, solarData, uvData, hourlyAgreement, tempBand) {
            const tc = THEME_COLORS;
            // FIX-1.4.1b (F6): two .map() passes over the band became one loop —
            // both datasets read the same source array, so the second map was
            // re-walking it for identical traversal cost.
            const tempMin = new Array(tempBand.length);
            const tempMax = new Array(tempBand.length);
            for (let i = 0; i < tempBand.length; i++) {
                const b = tempBand[i];
                tempMin[i] = b ? b.min : null;
                tempMax[i] = b ? b.max : null;
            }

            if (state.chart) {
                const L = labels.length;
                const oldL = state.chart.data.labels.length;
                if (L !== oldL || solarData.length !== L || uvData.length !== L || rainData.eu.length !== L ||
                    rainData.us.length !== L || rainData.de.length !== L || rainData.jp.length !== L ||
                    (rainData.ca && rainData.ca.length !== L) ||
                    tempMin.length !== L || tempMax.length !== L) {
                    state.chart.destroy(); state.chart = null;
                }
            }
            if (state.chart) {
                // 1.16.6 (runtime-found, live stack-proven): the rain datasets
                // are Float64Arrays (zero-GC normalize output) and Chart.js 4.4
                // installs its array-listener shim on EVERY dataset data object —
                // the shim wraps 'splice' with `s.apply(this, e)` where s is the
                // native method captured at install time. Float64Array HAS no
                // splice, so s is undefined and the first same-length chart
                // update threw "Cannot read properties of undefined (reading
                // 'apply')" from inside chart.umd.min.js (line 13, the ot/forEach
                // shim) — LATENT SINCE 1.4.1: it only fires when a chart
                // re-render keeps the same window length (a model-run content
                // change), which short sessions never hit. Plain-array datasets
                // keep the in-place splice (the shim works there); typed arrays
                // swap by reference — verified live: Chart.js re-listens the new
                // object and unlistens the old.
                const _setDsData = (idx, arr) => {
                    const ds = state.chart.data.datasets[idx];
                    if (!ds) return;
                    if (Array.isArray(ds.data)) ds.data.splice(0, ds.data.length, ...arr);
                    else ds.data = arr;
                };
                state.chart.data.labels.splice(0, state.chart.data.labels.length, ...labels);
                _setDsData(0, solarData);
                _setDsData(1, uvData);
                _setDsData(2, rainData.eu);
                _setDsData(3, rainData.us);
                _setDsData(4, rainData.de);
                _setDsData(5, rainData.jp);
                _setDsData(6, tempMin);
                _setDsData(7, tempMax);
                // 1.16.6 (B4): GEM rides as the LAST dataset (index 8) — the
                // tooltip footer reads [6]/[7] for the temp band, so inserting
                // mid-array would silently re-point it. Guarded for the
                // one-session-old chart shape (never happens in-session: the
                // create path builds all 9 before any splice).
                _setDsData(8, rainData.ca || []);
                state.chart.hourlyAgreementRef = hourlyAgreement;
                // Raw unix-second timestamps for chart hours — refreshed on every
                // payload so the tick callback can always read the actual local date
                // bucket for "Today" / "Tomorrow" labels below the hour strip even
                // when cache-stale telemetry spans a midnight rollover.
                state.chart.timesUnixRef = timesUnix;
                state.chart.update('none');
                return;
            }

            const ctx = document.getElementById('mainChart').getContext('2d');
            state.chart = new Chart(ctx, {
                // 1.16.6 (B3): inline NOW marker plugin (no new CDN dep).
                plugins: [_nowLinePlugin],
                data: {
                    labels: labels,
                    datasets: [
                        { type: 'bar',  label: 'Solar (W/m²)', data: solarData, backgroundColor: tc.orange + '40', borderColor: tc.orange, borderWidth: 2, categoryPercentage: 0.6, barPercentage: 0.8, order: 3, yAxisID: 'y_solar', grouped: true },
                        { type: 'bar',  label: 'UV Index',     data: uvData,    backgroundColor: tc.purple + '40', borderColor: tc.purple, borderWidth: 2, categoryPercentage: 0.6, barPercentage: 0.8, order: 2, yAxisID: 'y_uv',    grouped: true },
                        // 1.16.6 (B4): precipitation switched from area-FILLED lines
                        // (ECMWF/GFS carried fill:true + 0x33 backgrounds) to thin
                        // lines — at the 0–2 mm consensus scale the filled areas
                        // occluded each other and the dash patterns were the only
                        // per-model signal. Per-model identity now reads from
                        // color + dash alone; the consensus story stays in the
                        // tooltip footer + node chips. GEM (B4) joins as a 5th
                        // line so the chart matches the consensus math the
                        // footer prints (it already included GEM's vote).
                        { type: 'line', label: 'ECMWF', data: rainData.eu, borderColor: tc.blue,    borderWidth: 2, tension: 0.3, pointRadius: 0, order: 1, yAxisID: 'y_rain' },
                        { type: 'line', label: 'GFS',   data: rainData.us, borderColor: tc.teal,    borderWidth: 2, borderDash: [6,6], tension: 0.3, pointRadius: 0, order: 1, yAxisID: 'y_rain' },
                        { type: 'line', label: 'ICON',  data: rainData.de, borderColor: tc.warning,  borderWidth: 2, borderDash: [4,4], tension: 0.3, pointRadius: 0, order: 1, yAxisID: 'y_rain' },
                        { type: 'line', label: 'JMA',   data: rainData.jp, borderColor: '#ec4899',   borderWidth: 2, tension: 0.3, pointRadius: 0, order: 1, yAxisID: 'y_rain' },
                        // Temp band: floor line (hidden from legend + tooltip)
                        { type: 'line', label: 'Temp Min', data: tempMin, borderWidth: 0, pointRadius: 0, fill: false, tension: 0.3, order: 4, yAxisID: 'y_temp' },
                        // Temp band: ceiling fills back to floor with teal tint
                        { type: 'line', label: 'Temp Range', data: tempMax, borderWidth: 0, pointRadius: 0, fill: '-1', backgroundColor: tc.teal + '22', tension: 0.3, order: 4, yAxisID: 'y_temp' },
                        // 1.16.6 (B4): GEM — LAST dataset (index 8; the tooltip
                        // footer reads [6]/[7] for the temp band).
                        { type: 'line', label: 'GEM',   data: rainData.ca || [], borderColor: '#a3a3a3', borderWidth: 2, borderDash: [2,3], tension: 0.3, pointRadius: 0, order: 1, yAxisID: 'y_rain' }
                    ]
                },
                options: {
                    animation: false, responsive: true, maintainAspectRatio: false,
                    interaction: { mode: 'index', intersect: false },
                    plugins: {
                        legend: {
                            display: true, position: 'bottom',
                            labels: { color: '#9ca3af', font: {family: 'Inter', weight: 'bold', size: 12}, boxWidth: 16, usePointStyle: true,
                                // Hide the two temp band entries from the legend
                                filter: (item) => !['Temp Min', 'Temp Range'].includes(item.text)
                            }
                        },
                        tooltip: {
                            backgroundColor: '#000', titleColor: '#fff', bodyColor: '#d1d5db',
                            borderColor: '#333', borderWidth: 2, padding: 16,
                            // Hide temp band from tooltip body lines
                            filter: (item) => !['Temp Min', 'Temp Range'].includes(item.dataset.label),
                            callbacks: {
                                // 1.16.6 (B10): title gains the weekday — a cache-stale
                                // slice could hover "01:00" with no day context (the
                                // disambiguation existed only on the x ticks).
                                title: function(t) {
                                    if (!t || !t.length) return '';
                                    const i = t[0].dataIndex;
                                    const unixArr = (state.chart && state.chart.timesUnixRef) ? state.chart.timesUnixRef : null;
                                    if (!unixArr || unixArr[i] === undefined) return String(t[0].label);
                                    const off = state.utcOffsetSec || 0;
                                    const dayLabel = new Date((unixArr[i] + off) * 1000).toLocaleDateString('en-US', _DATE_FMT_SHORT_OPTS);
                                    return `${t[0].label} · ${dayLabel}`;
                                },
                                label: function(c) {
                                    // 1.16.6 (B10): the old `label + ': ' || ''` could
                                    // never take the || branch (concatenation is always
                                    // truthy) — an unfinished guard, now written as
                                    // intended.
                                    let l = c.dataset.label ? c.dataset.label + ': ' : '';
                                    if(c.parsed.y !== null) { l += c.parsed.y.toFixed(1); if(c.dataset.yAxisID==='y_solar') l+=' W/m²'; else if(c.dataset.yAxisID==='y_uv') l+=' Index'; else l+=' mm'; }
                                    return l;
                                },
                                footer: function(t) {
                                    if (!state.chart) return '';
                                    const i = t[0].dataIndex;
                                    const rainAgr = state.chart.hourlyAgreementRef[i];
                                    const tMin  = state.chart.data.datasets[6].data[i];
                                    const tMax  = state.chart.data.datasets[7].data[i];
                                    // 1.16.6 (B10): dropped the leading "\n" (blank
                                    // first footer line) and the "Peak UV/Solar" echo —
                                    // both duplicate body lines the tooltip already
                                    // prints for the UV/Solar datasets.
                                    const spreadStr = (tMin !== null && tMax !== null) ? `\nModel Temp Spread: ${tMin.toFixed(1)}°–${tMax.toFixed(1)}°` : '';
                                    return `Rain Consensus: ${rainAgr.toFixed(0)}%${spreadStr}`;
                                }
                            },
                            titleFont: { family: 'JetBrains Mono', size: 14, weight: 'bold' },
                            bodyFont:  { family: 'JetBrains Mono', size: 12 },
                            footerFont: { family: 'JetBrains Mono', size: 12, weight: 'bold' },
                            footerColor: tc.teal
                        }
                    },
                    scales: {
                        // X-axis tick callback injects a 2nd line "Today"/"Tomorrow" label
                        // below each local HH:MM tick. Chart.js renders array-valued tick
                        // strings as multi-line labels. The day label comes from the actual
                        // epoch bucket (timesUnixRef) — yields a single human label per
                        // day, applied only on the FIRST tick that belongs to that day so
                        // the strip doesn't repeat "Today" under every hour of the slice.
                        // Without this row the user could not tell whether a 24-tick plot
                        // started at last night's 23:00 (cache-stale fetch) or today's
                        // 06:00 — only the day label disambiguates.
                        x: {
                            grid: { display: false },
                            ticks: {
                                color: '#6b7280',
                                maxTicksLimit: 12,
                                font: {family: 'JetBrains Mono', size: 11, weight: 'bold'},
                                callback: function(value, index) {
                                    // Recover the raw label (HH:MM string) from the chart data
                                    const label = (this.chart && this.chart.data && this.chart.data.labels)
                                                  ? this.chart.data.labels[index]
                                                  : null;
                                    if (!label) return '';
                                    const unixArr = (this.chart && this.chart.timesUnixRef)
                                                    ? this.chart.timesUnixRef
                                                    : null;
                                    if (!unixArr || unixArr[index] === undefined) return label;
                                    // Treat unix seconds as UTC epoch instant; apply cached
                                    // utcOffsetSec for local-day classification. Falls back
                                    // to 0 offset when state.utcOffsetSec was never seeded
                                    // (cold boot, fetch failure).
                                    const utcOffsetSec = (state.utcOffsetSec) || 0;
                                    const tSec = unixArr[index] + utcOffsetSec;
                                    // Day index since epoch-local-midnight. 86400 sec/day.
                                    const dayIdx = Math.floor(tSec / 86400);
                                    // Compute today's dayIdx = same division on Date.now().
                                    const todayIdx = Math.floor((Date.now() / 1000 + utcOffsetSec) / 86400);
                                    let dayLabel = '';
                                    if (dayIdx === todayIdx) dayLabel = 'TODAY';
                                    else if (dayIdx === todayIdx + 1) dayLabel = 'TOMORROW';
                                    else if (dayIdx === todayIdx - 1) dayLabel = 'YESTERDAY';
                                    else dayLabel = new Date(unixArr[index] * 1000).toLocaleDateString('en-US', _DATE_FMT_LONG_OPTS);
                                    // Only render the day label on the FIRST tick whose
                                    // dayIdx differs from the previous rendered tick.
                                    let prevDayIdx = null;
                                    if (unixArr[index - 1] !== undefined) {
                                        prevDayIdx = Math.floor((unixArr[index - 1] + utcOffsetSec) / 86400);
                                    }
                                    if (index > 0 && prevDayIdx === dayIdx) {
                                        // Same day as previous tick — show hour only, no day repeat
                                        return label;
                                    }
                                    // First tick of a new day OR index 0: render [HH:MM, DAY]
                                    return [label, dayLabel];
                                }
                            }
                        },
                        y_rain:  { type: 'linear', display: true, position: 'left', title: { display: true, text: 'Precipitation (mm)', color: '#6b7280', font: {family:'Inter', size: 12, weight: 'bold'} }, grid: { color: '#2a2a2a' }, ticks: {color: '#9ca3af', font: {family: 'JetBrains Mono', size: 11, weight: 'bold'}}, suggestedMin: 0, suggestedMax: 2 },
                        y_solar: { type: 'linear', display: true, position: 'right', title: { display: true, text: 'Solar (W/m²)', color: tc.orange, font: {family:'Inter', size: 12, weight: 'bold'} }, grid: { drawOnChartArea: false }, ticks: {color: tc.orange, font: {family: 'JetBrains Mono', size: 11, weight: 'bold'}}, suggestedMin: 0, suggestedMax: 1000 },
                        y_uv:    { type: 'linear', display: false, min: 0, max: 15 },
                        // 1.16.6 (B2): the temperature band previously lived on a
                        // HIDDEN axis with no scale — the teal area rendered as an
                        // unreadable decoration (live screenshot proof: a shapeless
                        // blob). A visible, compact right axis (° ticks, teal to
                        // match the band fill) makes the band actually readable.
                        // Chart.js offsets the two right axes automatically.
                        y_temp:  { type: 'linear', display: true, position: 'right', grid: { drawOnChartArea: false }, border: { display: false }, ticks: { color: tc.teal, font: { family: 'JetBrains Mono', size: 10, weight: 'bold' }, maxTicksLimit: 5, callback: function(v) { return Math.round(v) + '°'; } } }
                    }
                }
            });
            state.chart.hourlyAgreementRef = hourlyAgreement;
            state.chart.timesUnixRef = timesUnix;
        }

