        // --- RENDER TELEMETRY UI ---
        // CHANGED: 3-tier health badges, ensemble-driven agree color, temp spread, code badge,
        // status branches on classifyWetness() string instead of raw vote count.
        // 1.17.14 (motion review): _reduceMotionMQ lives in 18-state-store.js
        // (single declaration across the concatenated scope).
        let _lastVerdictLabel = null;
        async function renderTelemetryUI(data, isOffline) {
            // Modern Web Guidance (js guide, "Do break up long tasks"): the health-badge
            // loop + metric writes below are the largest synchronous spans on the
            // telemetry path — yield once so a user tap is never delayed mid-render.
            await yieldToMain();
            const { curr, currentAgreement, currentStatus, isRainingNow, wmoDetail, rainSourcesNote, unconfirmedClaim, unconfirmedNote, metarNote, suppressedModelClaim, incomingRain, lowConfidence, uvData, times, nodeHealth, codeAgreement, tempBand, precipBreakdown, cloudCover, pressure, visibility, temperatureTrend, precipModels, nowIdx } = data;

            // Health badges: healthy (green) / degraded (yellow) / down (red)
            WeatherEnsemble.models.forEach((m, idx) => {
                const id = WeatherEnsemble.labels[m].toLowerCase();
                const el = DOM.statNodes[id];
                if (!el) return;
                const health = nodeHealth ? nodeHealth[idx] : { healthy: true, coveragePct: 100, sentinelDead: false };
                if (health.coveragePct < WeatherEnsemble.HEALTH_DOWN_PCT) {
                    // N2: distinguish "model has no data for this region" (expected
                    // behavior, gray) from "model faulted / partial outage" (red).
                    if (health.sentinelDead || health.coveragePct === 0) {
                        updateClass(el, "font-bold px-2 py-0.5 bg-surface-700 border border-surface-600 text-gray-400 rounded flex-1 md:flex-none text-center uppercase tracking-widest");
                        updateHTML(el, `<i class="fa-solid fa-ban mr-1"></i> ${id.toUpperCase()}`);
                        el.title = `No regional coverage — ${id.toUpperCase()} returns no data for this area (expected, excluded from consensus)`;
                    } else {
                        updateClass(el, "font-bold px-2 py-0.5 bg-brand-red border border-brand-red text-black rounded flex-1 md:flex-none text-center uppercase tracking-widest");
                        updateHTML(el, `<i class="fa-solid fa-triangle-exclamation mr-1"></i> ${id.toUpperCase()}`);
                        el.title = `${Math.round(health.coveragePct)}% data coverage — FAULTED, weight redistributed`;
                    }
                } else if (health.coveragePct < WeatherEnsemble.HEALTH_DEGRADED_PCT) {
                    updateClass(el, "font-bold px-2 py-0.5 bg-brand-warning/20 border border-brand-warning/50 text-brand-warning rounded flex-1 md:flex-none text-center uppercase tracking-widest");
                    updateHTML(el, `<i class="fa-solid fa-circle-half-stroke mr-1"></i> ${id.toUpperCase()}`);
                    // 1.16.4: branch-specific titles — the unconditional generic
                    // assignment below previously overwrote the FAULTED and
                    // no-coverage titles in the same pass, so the 1.5.0 N2
                    // gray-vs-red distinction never reached the user through
                    // this surface.
                    el.title = `${Math.round(health.coveragePct)}% data coverage — degraded, weight scaled`;
                } else {
                    updateClass(el, "font-bold px-2 py-0.5 bg-brand-success/20 border border-brand-success/50 text-brand-success rounded flex-1 md:flex-none text-center uppercase tracking-widest");
                    updateHTML(el, id.toUpperCase());
                    el.title = `${Math.round(health.coveragePct)}% data coverage`;
                }
            });

            // 1.16.6 (A2): the live path had no null guards here — Math.round(null)
            // rendered a plausible fake "0°" and null + '%' printed the literal
            // "null%", while pressure/visibility two lines below were always
            // typeof-guarded. Missing field now renders the honest '--'.
            updateText(DOM.metricTemp,    (typeof curr.temperature_2m === 'number') ? Math.round(curr.temperature_2m) + '°' : '--');
            updateText(DOM.metricFeels,   (typeof curr.apparent_temperature === 'number') ? Math.round(curr.apparent_temperature) + '°' : '--');
            updateText(DOM.metricHum,     (typeof curr.relative_humidity_2m === 'number') ? curr.relative_humidity_2m + '%' : '--');
            updateText(DOM.metricAgree,   `${currentAgreement.toFixed(0)}%`);

            // U2-MERGE: confidence moved OFF the value onto the ⚠ dot. A 0% in
            // amber read as "0% but worried"; now the number keeps its honest
            // magnitude color and the dot carries the skepticism (full
            // explanation lives in the focus-only diagnostics).
            if (DOM.metricAgree) {
                const agreeColorClass = currentStatus === 'RAIN_LIKELY'   ? 'text-brand-red'
                                      : currentStatus === 'RAIN_POSSIBLE' ? 'text-brand-warning'
                                      :                                      'text-brand-teal';
                // 2026-12-05: updateClass REPLACES className, so the design
                // contract classes must be carried in the base string —
                // otherwise tabular-nums silently disappears after first render.
                updateClass(DOM.metricAgree, `metric-value font-mono text-4xl md:text-5xl font-black leading-none ${agreeColorClass}`);
                DOM.metricAgree.title = lowConfidence
                    ? `Low confidence — ECMWF/GFS unavailable. Wetness % relies on regional models.`
                    : `${Math.round(currentAgreement)}% weighted ensemble agreement across reporting models.`;
            }
            if (DOM.lowConfDot) DOM.lowConfDot.classList.toggle('hidden', !lowConfidence);

            // Temp spread: ±half-spread of the 4-model band at current hour.
            // When `lowConfidence` is set (ECMWF + GFS both degraded), annotate
            // as "REGIONAL ONLY" and fade the label to amber, signalling to the user
            // that the consensus is being held up by regional models (ICON in EU/JMA
            // in JP) which may be less trustworthy far from their nested-grid domains.
            // Also surface the active regime ("EUROPE"/"EAST ASIA"/"GLOBAL") so the
            // user can see which weight table drove the consensus.
            if (DOM.metricTempSpread) {
                if (tempBand && tempBand[0]) {
                    // U2-MERGE: focus-only diagnostic line. Regime key formatted
                    // for humans (EAST_ASIA -> EAST ASIA); REGIONAL ONLY replaced
                    // by an explicit offline count.
                    const spreadStr = `±${(tempBand[0].spread / 2).toFixed(1)}° MODEL SPREAD`;
                    const regimeRaw = WeatherEnsemble.getActiveRegime ? WeatherEnsemble.getActiveRegime() : '';
                    const regimeTag = regimeRaw ? ` • ${regimeRaw.replace(/_/g, ' ').toUpperCase()}` : '';
                    const deadGlobals = ['ecmwf_ifs025', 'gfs_seamless'].filter(m => {
                        const i = WeatherEnsemble.models.indexOf(m);
                        return i >= 0 && nodeHealth[i] && nodeHealth[i].coveragePct < WeatherEnsemble.HEALTH_DEGRADED_PCT;
                    }).length;
                    const lcSuffix = deadGlobals > 0 ? ` • ⚠ ${deadGlobals} GLOBAL NODE${deadGlobals > 1 ? 'S' : ''} OFFLINE` : '';
                    updateText(DOM.metricTempSpread, spreadStr + regimeTag + lcSuffix);
                    updateClass(DOM.metricTempSpread, `text-[10px] font-mono font-bold uppercase tracking-widest ${lowConfidence ? 'text-brand-warning' : 'text-gray-400'}`);
                } else {
                    updateText(DOM.metricTempSpread, '');
                }
            }

            // U2-FOCUS: fullscreen diagnostic writers. Display-only reads of the
            // precomputed `focus` payload — zero new fetches, zero math changes.
            // Prob column added with native Open-Meteo precipitation_probability (per-model, weighted same as precip).
            if (DOM.focusModelTable && data.focus) {
                const cell = (v, unit, digits = 1) => (v === null || v === undefined || Number.isNaN(v)) ? '--' : Number(v).toFixed(digits) + unit;
                const vote = (mm) => (mm === null || mm === undefined) ? ['NO DATA', 'text-gray-400'] : (mm >= 0.1 ? ['WET', 'text-brand-blue'] : ['DRY', 'text-brand-success']);
                const head = '<div class="grid grid-cols-8 gap-x-2 text-gray-400 font-bold uppercase tracking-widest border-b border-surface-800 pb-1 mb-1">'
                    + '<span>Node</span><span class="text-right">Temp</span><span class="text-right">Wind</span><span class="text-right">Gust</span><span class="text-right">Rain</span><span class="text-right">Prob</span><span class="text-right">Vote</span><span class="text-right">Cov</span></div>';
                const rows = data.focus.perModel.map(p => {
                    const [voteTxt, voteCls] = vote(p.precip);
                    // 1.16.6 (B5): coverage tone mirrors the badge strip above
                    // (gray no-coverage / red FAULTED / amber degraded / gray ok).
                    const covCls = p.covTone === 'down' ? 'text-brand-red'
                                 : p.covTone === 'low' ? 'text-brand-warning'
                                 : 'text-gray-400';
                    return '<div class="grid grid-cols-8 gap-x-2 py-0.5 border-b border-surface-800/50">'
                        + `<span class="font-black text-gray-300">${p.label}</span>`
                        + `<span class="text-right text-gray-300">${cell(p.temp, '°', 0)}</span>`
                        + `<span class="text-right text-gray-300">${cell(p.wind, '', 0)}</span>`
                        + `<span class="text-right text-gray-400">${cell(p.gust, '', 0)}</span>`
                        + `<span class="text-right text-gray-300">${cell(p.precip, 'mm', 2)}</span>`
                        + `<span class="text-right text-gray-300">${cell(p.prob, '%', 0)}</span>`
                        + `<span class="text-right font-bold ${voteCls}">${voteTxt}</span>`
                        + `<span class="text-right ${covCls}">${p.coverage === null ? '--' : p.coverage + '%'}</span>`
                        + '</div>';
                }).join('');
                updateHTML(DOM.focusModelTable, head + rows);
            }
            if (DOM.focusOutlook && data.focus) {
                const chips = data.focus.outlook.map(o => {
                    const cls = o.pct >= 75 ? 'border-brand-red/60 text-brand-red'
                              : o.pct >= 30 ? 'border-brand-warning/50 text-brand-warning'
                              : 'border-brand-success/40 text-brand-success';
                    const mm = (o.mm !== null && o.mm >= 0.1) ? `<div class="text-[8px] text-gray-400">${o.mm.toFixed(1)}mm</div>` : '';
                    return `<div class="flex-1 text-center border ${cls} rounded-md py-1 bg-black/30"><div class="text-[8px] text-gray-400">${o.label}</div><div class="text-xs font-black">${Math.round(o.pct)}%</div>${mm}</div>`;
                }).join('');
                updateHTML(DOM.focusOutlook, chips);
            }
            if (DOM.focusIncoming) DOM.focusIncoming.classList.toggle('hidden', !incomingRain);
            if (DOM.focusEnvelope && data.focus) {
                const f = data.focus;
                const parts = [];
                if (f.tMin !== null && f.tMax !== null) parts.push(`Today ${Math.round(f.tMin)}°/${Math.round(f.tMax)}°`);
                if (f.accum24 > 0) parts.push(`24h Accum ${f.accum24.toFixed(1)}mm`);
                if (f.gustPeak !== null) parts.push(`Gust Peak ${Math.round(f.gustPeak)} km/h`);
                if (temperatureTrend !== null && temperatureTrend !== undefined) parts.push(`Trend ${temperatureTrend > 0 ? '+' : ''}${temperatureTrend}°/1h`);
                updateText(DOM.focusEnvelope, parts.length ? parts.join(' · ') : '--');
            }
            // 1.14.0 VERDICT BASIS (user-directed): the glance desc is the
            // confident one-line verdict; the full reasoning — which source
            // triggered the headline, what the measurements read, and any
            // tie-break/suppression that settled a model-vs-reality dispute —
            // lives on this analysis surface. Display-only, fetch cadence,
            // composed from payload fields the desc builder already consumes
            // plus the radar measurement published to __METEO_CORE_STATE.
            if (DOM.focusVerdictBasis) {
                const basis = [];
                if (wmoDetail && (wmoDetail.byRadar === true || wmoDetail.byEnsemble === true) && rainSourcesNote) {
                    basis.push(`Trigger ${wmoDetail.label} — ${rainSourcesNote}`);
                } else if (wmoDetail && wmoDetail.unconfirmed === true) {
                    basis.push(`Trigger ${wmoDetail.label} — ${unconfirmedNote || 'unconfirmed'}`);
                } else if (wmoDetail && wmoDetail.isPrecip === true && wmoDetail.label) {
                    basis.push(`Trigger ${wmoDetail.label}${wmoDetail.isTrace === true ? ' (trace)' : ''} — observed code ${curr ? curr.weather_code : '--'}`);
                } else if (unconfirmedClaim) {
                    basis.push(`Demoted ${unconfirmedClaim} (${unconfirmedNote || 'single-source claim'}) — consensus owns the headline`);
                } else if (wmoDetail && wmoDetail.label) {
                    basis.push(`Verdict ${wmoDetail.label} — observed code ${curr ? curr.weather_code : '--'}`);
                }
                const rN = (window.__METEO_CORE_STATE && window.__METEO_CORE_STATE.radarNow) || null;
                // 1.14.1: gate the basis radar line with the SAME bounds the
                // verdict applies (age + displacement). The METAR line below
                // is already verdict-gated via metarNote; the radar line read
                // radarNow raw — a stale restored sample printed "Radar clear"
                // under a RAIN NOW · MODELS headline (and a stale echo under a
                // dry one): the analysis surface contradicted the verdict it
                // exists to explain. Stale/displaced → honest abstention.
                const rNowMs = Date.now();
                const rFrameAge = rN && Number.isFinite(rN.frameTime) ? rNowMs - rN.frameTime * 1000 : NaN;
                const rSampleAge = rN && typeof rN.ts === 'number' ? rNowMs - rN.ts : 0;
                const rFresh = !!(rN && Number.isFinite(rN.frameTime) &&
                    rFrameAge >= 0 && rFrameAge < 15 * 60 * 1000 &&
                    (typeof rN.ts !== 'number' || (rSampleAge >= 0 && rSampleAge < 30 * 60 * 1000)));
                const rNear = !!(rN && typeof rN.lat === 'number' && typeof rN.lon === 'number' &&
                    typeof state._verdictLat === 'number' && typeof state._verdictLon === 'number' &&
                    fastDistance(state._verdictLat, state._verdictLon, rN.lat, rN.lon) <= 5000);
                if (rFresh && rNear && rN.covered === true) {
                    basis.push(rN.cls ? `Radar echo ${rN.cls} ~${fmtRadarMmh(rN.mmh)}mm/h over pin` : 'Radar clear — no echo over pin');
                } else if (rFresh && rNear) {
                    basis.push('Radar no coverage (abstains)');
                } else if (rN) {
                    basis.push('Radar stale — abstained');
                }
                if (metarNote) basis.push(`Station ${metarNote}`);
                if (suppressedModelClaim) basis.push('Tie-break models claim rain — measurements clear (claim suppressed)');
                if (typeof currentAgreement === 'number') {
                    basis.push(`Ensemble ${Math.round(currentAgreement)}% wet${lowConfidence ? ' · thin reporting — LOW CONF' : ' · quorum ok'}`);
                }
                // 1.17.13 (security sweep): escape every line. metarNote embeds
                // the METAR wx string (third-party via the proxy) and this sink
                // is innerHTML; no line intentionally contains markup.
                updateHTML(DOM.focusVerdictBasis, basis.map(l => `<div class="mb-0.5">${sanitizeHTML(String(l))}</div>`).join(''));
                DOM.focusVerdictBasis.classList.toggle('hidden', basis.length === 0);
            }

            // Code agreement: "N/M MODELS AGREE" on the weather icon category
            if (DOM.codeAgreementBadge) {
                updateText(DOM.codeAgreementBadge, (codeAgreement && codeAgreement.modelsReporting > 0)
                    ? `${codeAgreement.agreeingCount}/${codeAgreement.modelsReporting} MODELS AGREE` : '');
            }

            // 1.16.6 (A2): null/NaN wind guard — Math.round(null) rendered "0"
            // km/h, and `null + 180` drew a SOUTH-pointing arrow beside the '--'
            // cardinal (a directional cue implied by missing data). The arrow is
            // omitted entirely when the direction is unknown.
            updateText(DOM.metricWindSpeed, (typeof curr.wind_speed_10m === 'number') ? Math.round(curr.wind_speed_10m) : '--');
            const _wdVal = (typeof curr.wind_direction_10m === 'number' && Number.isFinite(curr.wind_direction_10m)) ? curr.wind_direction_10m : null;
            updateHTML(DOM.metricWindDir, getWindDirection(_wdVal) + (_wdVal !== null ? ` <i class="fa-solid fa-arrow-up" style="transform: rotate(${_wdVal + 180}deg);"></i>` : ''));
            // Pressure + visibility — two fields the old dashboard never fetched.
            // Pressure is the best short-term weather-change heuristic available:
            // a falling barometer (below ~1010 hPa) usually means deteriorating
            // conditions. Visibility is critical for driving — < 1km is fog/rain
            // hazard. Both come from the Open-Meteo current= block added this session.
            const pRaw = curr.pressure_msl;
            const vRaw = curr.visibility;
            if (typeof pRaw === 'number') {
                updateText(DOM.metricPressure, `${Math.round(pRaw)} hPa`);
            } else {
                updateText(DOM.metricPressure, '-- hPa');
            }
            if (typeof vRaw === 'number') {
                // Visibility comes in metres from the API; convert to km for
                // easy human scanning. < 1.0 km → hazmat.
                // 1.16.6 (B6): the "< 1 km is fog/rain hazard" contract existed
                // only on the Aero VIS meter + hidden glance strip — the CARD's
                // row was static gray. The hazard color now mirrors the Aero
                // thresholds (<1 red / <5 amber), and the precision ladder
                // matches too (2dp <1 km · 1dp <10 km · integer ≥10 — the card
                // previously printed 1dp at every range, so "40.7 km" here vs
                // "VIS 41 km" on the Aero meter for the same moment).
                const visKm = vRaw / 1000;
                const visStr = visKm < 1 ? visKm.toFixed(2) : visKm < 10 ? visKm.toFixed(1) : String(Math.round(visKm));
                updateText(DOM.metricVisibility, `${visStr} km vis`);
                updateClass(DOM.metricVisibility, `text-[10px] font-mono font-bold uppercase tracking-widest ${visKm < 1 ? 'text-brand-red' : visKm < 5 ? 'text-brand-warning' : 'text-gray-400'}`);
            } else {
                updateText(DOM.metricVisibility, '-- km');
                updateClass(DOM.metricVisibility, 'text-[10px] font-mono font-bold uppercase tracking-widest text-gray-400');
            }

            // PERF-1.4.1 (P7): single pass — track the max index in the loop instead
            // of a second indexOf() scan over the whole array.
            let maxUV = 0, maxUvIdx = -1;
            for (let i = 0; i < uvData.length; i++) { if (uvData[i] > maxUV) { maxUV = uvData[i]; maxUvIdx = i; } }
            updateText(DOM.metricUvVal, maxUV.toFixed(1));
            // U2-MERGE: WHO UV band — a number without a scale isn't actionable.
            // 1.16.6 (B5): the band was text-only; tone colors now match the
            // escalation the WHO bands encode (green → amber → orange → red).
            if (DOM.metricUvBand) {
                const uvBand = maxUV < 3 ? 'LOW' : maxUV < 6 ? 'MODERATE' : maxUV < 8 ? 'HIGH' : maxUV < 11 ? 'VERY HIGH' : 'EXTREME';
                const uvBandCls = maxUV < 3 ? 'text-brand-success'
                                : maxUV < 6 ? 'text-brand-warning'
                                : maxUV < 8 ? 'text-brand-orange'
                                : 'text-brand-red';
                updateClass(DOM.metricUvBand, `text-[9px] font-bold uppercase tracking-widest ${maxUV > 0 ? uvBandCls : 'text-gray-400'}`);
                updateText(DOM.metricUvBand, maxUV > 0 ? uvBand : '--');
            }
            updateText(DOM.metricUvTime, (maxUvIdx >= 0 && times[maxUvIdx]) ? "@ " + times[maxUvIdx] : "--");

            // 1.16.6 (A1): updateClass REPLACES the whole className, so the
            // base string must carry `hud-card` — dropping it silently killed
            // the night-mode dim (`body.night .hud-card { filter:
            // brightness(0.72) }`) on the primary Environment card — the
            // driver's main surface stayed at FULL brightness at night while
            // header/footer dimmed to 0.7. Live-proven 2026-10-26:
            // night:true + cardFilter:"none" + hud-card:false.
            // The surface-800/900 base colors stay MARKUP-ONLY (the historical
            // pre-merge pattern): every render branch adds a tone pair
            // (cardBg/cardBd) in the same synchronous block, so tone classes
            // must never compete with the surface base in stylesheet order.
            updateClass(DOM.mainCard, "hud-card col-span-1 rounded-2xl p-4 md:p-6 transition-colors duration-500 border-4 relative overflow-hidden");

            // Reset status-specific classes before applying the new state.
            DOM.mainCard.classList.remove(
                'bg-brand-red/20', 'border-brand-red',
                'bg-brand-warning/20', 'border-brand-warning',
                'bg-brand-warning/10', 'border-brand-warning/50',
                'bg-brand-success/10', 'border-brand-success/50'
            );
            // Granular WMO status — every WMO code has a distinct label (LIGHT DRIZZLE vs
            // RAIN vs HEAVY RAIN vs T-STORM vs CLEAR vs FOG) at a glance. Precip codes
            // are gated on measurable precip (>=0.1 mm) so a false-positive 51 at 0.0mm
            // with 32% ensemble agreement no longer forces red RAIN NOW — the 51 stays
            // as ensemble-driven RAIN POSSIBLE (yellow) until it actually measures.
            // Non-precip codes (clear/cloud/fog) always surface as detail when ensemble
            // is STABLE, otherwise ensemble tiers take precedence so forecast risk is not
            // hidden behind a calm observation.
            if (wmoDetail && wmoDetail.isPrecip) {
                // TRACE 0.01-0.09 mm: muted warning, no sonar/haptic — preserves
                // LIGHT DRIZZLE hint without red alarming dry at 32%.
                const isTrace = wmoDetail.isTrace === true;
                const isDanger = !isTrace && wmoDetail.tone === 'danger';
                const cardBg = isDanger ? 'bg-brand-red/20' : 'bg-brand-warning/20';
                const cardBd = isDanger ? 'border-brand-red' : 'border-brand-warning';
                const textCol = isDanger ? 'text-brand-red' : 'text-brand-warning';
                DOM.mainCard.classList.add(cardBg, cardBd);
                // Ensemble/radar-triggered rain keeps the observed code (e.g. 3=Overcast)
                // for honesty in the desc line, but the ICON must not show a dry cloud
                // while the headline says RAIN NOW (the 1.10.2 self-contradiction).
                const wIcon = (wmoDetail.byEnsemble === true || wmoDetail.byRadar === true) ? 'fa-cloud-showers-heavy' : (WMO_ICONS[curr.weather_code] || 'fa-cloud-showers-heavy');
                const wIconFinal = (curr.is_day === 0) ? wIcon.replace('sun', 'moon') : wIcon;
                updateClass(DOM.statusIcon, `text-6xl md:text-7xl mb-2 fa-solid ${wIconFinal} ${textCol}`);
                updateClass(DOM.statusText, `text-3xl md:text-4xl font-black tracking-tight ${textCol} uppercase`);
                // Heavy cases keep legacy "RAIN NOW" visible as dual label so guard stays
                // honest (heavy still reads RAIN NOW at glance): e.g. HEAVY RAIN → "HEAVY RAIN · RAIN NOW"
                let displayLabel = wmoDetail.label;
                if (!isTrace && isDanger && (wmoDetail.label === 'RAIN' || wmoDetail.label === 'HEAVY RAIN' || wmoDetail.label === 'SHOWERS' || wmoDetail.label === 'HEAVY SHOWERS' || wmoDetail.label === 'THUNDERSTORM')) {
                    displayLabel = wmoDetail.label + ' · RAIN NOW';
                }
                updateText(DOM.statusText, displayLabel);
                void "RAIN NOW";
                if (!isOffline && !isTrace) playSonarPing();
                if (!isTrace && !window.__lastRainPulseState && navigator.vibrate) {
                    navigator.vibrate(500);
                }
                if (!isTrace) window.__lastRainPulseState = true; else window.__lastRainPulseState = false;
            } else if (currentStatus === 'RAIN_LIKELY') {
                DOM.mainCard.classList.add('bg-brand-red/20', 'border-brand-red');
                updateClass(DOM.statusIcon, `text-6xl md:text-7xl mb-2 fa-solid fa-cloud-showers-heavy text-brand-red`);
                updateClass(DOM.statusText, 'text-3xl md:text-4xl font-black tracking-tight text-brand-red uppercase');
                updateText(DOM.statusText, "RAIN LIKELY");
                if (currentAgreement >= CONFIG.sonarThreshold && !isOffline) playSonarPing();
            } else if (incomingRain) {
                DOM.mainCard.classList.add('bg-brand-warning/20', 'border-brand-warning');
                updateClass(DOM.statusIcon, `text-6xl md:text-7xl mb-2 fa-solid fa-cloud-showers-heavy text-brand-warning`);
                updateClass(DOM.statusText, 'text-3xl md:text-4xl font-black tracking-tight text-brand-warning uppercase');
                updateText(DOM.statusText, "INCOMING RAIN (1-3H)");
            } else if (currentStatus === 'RAIN_POSSIBLE') {
                DOM.mainCard.classList.add('bg-brand-warning/10', 'border-brand-warning/50');
                updateClass(DOM.statusIcon, `text-6xl md:text-7xl mb-2 fa-solid fa-cloud-sun-rain text-brand-warning`);
                updateClass(DOM.statusText, 'text-3xl md:text-4xl font-black tracking-tight text-brand-warning uppercase');
                const fogDual = (wmoDetail && (wmoDetail.label === 'FOG' || wmoDetail.label === 'RIME FOG')) ? (wmoDetail.label + ' · RAIN POSSIBLE') : "RAIN POSSIBLE";
                updateText(DOM.statusText, fogDual);
            } else {
                // STABLE branch — granular sky state (CLEAR etc.) at a glance instead
                // of generic NO RAIN. FOG keeps warning tone so visibility risk is
                // glance-visible even when ensemble is calm.
                const bIcon = WMO_ICONS[curr.weather_code] || 'fa-circle-notch fa-spin';
                const bIconFinal = (curr.is_day === 0) ? bIcon.replace('sun', 'moon') : bIcon;
                const fogTone = (wmoDetail && (wmoDetail.label === 'FOG' || wmoDetail.label === 'RIME FOG'));
                const cardToneClass = fogTone ? 'bg-brand-warning/10 border-brand-warning/50' : 'bg-brand-success/10 border-brand-success/50';
                const iconTone = fogTone ? 'text-brand-warning' : 'text-brand-success';
                const textTone = fogTone ? 'text-brand-warning' : 'text-brand-success';
                DOM.mainCard.classList.add(...cardToneClass.split(' '));
                updateClass(DOM.statusIcon, `text-6xl md:text-7xl mb-2 fa-solid ${bIconFinal} ${iconTone}`);
                updateClass(DOM.statusText, `text-3xl md:text-4xl font-black tracking-tight ${textTone} uppercase`);
                const stableLabel = (wmoDetail && !wmoDetail.isPrecip) ? wmoDetail.label : "NO RAIN";
                // 1.10.5: consensus owns the headline — an uncorroborated
                // single-source precip claim rides as a parenthetical, never as
                // the verdict (e.g. "NO RAIN (POSSIBLE LIGHT DRIZZLE)").
                updateText(DOM.statusText, stableLabel + (unconfirmedClaim ? ' (POSSIBLE ' + unconfirmedClaim + ')' : ''));
                void "NO RAIN";
            }
            // Reset the haptic rising-edge latch whenever we are NOT in the RAIN NOW
            // branch, so the next dry→raining transition rearms the vibration pulse.
            if (!isRainingNow) window.__lastRainPulseState = false;
            // 1.17.14 (motion review, verified): one-shot glow when the verdict
            // LABEL flips (edge-keyed on the label, not the tone). Runs at fetch
            // cadence only; text-shadow is paint-only on one element.
            if (DOM.statusText) {
                const _vl = DOM.statusText.textContent;
                if (_lastVerdictLabel !== null && _vl !== _lastVerdictLabel &&
                    !_reduceMotionMQ.matches && DOM.statusText.animate) {
                    DOM.statusText.animate(
                        [{ textShadow: '0 0 0 transparent' }, { textShadow: '0 0 18px currentColor' }, { textShadow: '0 0 0 transparent' }],
                        { duration: 600, easing: 'ease-out' });
                }
                _lastVerdictLabel = _vl;
            }

            if (isOffline) {
                updateText(DOM.weatherDesc, "OFFLINE: RTC INTERPOLATION");
                if (DOM.weatherDesc) {
                    DOM.weatherDesc.classList.remove("text-gray-300");
                    DOM.weatherDesc.classList.add("text-brand-orange");
                }
} else {
                // Rich weather description: WMO label + precipitation intensity
                // + precip type (rain vs showers) + cloud cover %. Previously the
                // card only showed the WMO text label, which told you "Moderate
                // Drizzle" but gave no sense of HOW much or what KIND of precip.
                // The four fields below are now requested from the Open-Meteo
                // current= block (this session).
                const wmoLabel = WMO_CODES[curr.weather_code] || `Code: ${curr.weather_code}`;
                const prec = (curr && typeof curr.precipitation === 'number') ? curr.precipitation : null;
                const pBreak = precipBreakdown || {};
                const rainMm  = (typeof pBreak.rain    === 'number') ? pBreak.rain    : null;
                const showMm  = (typeof pBreak.showers  === 'number') ? pBreak.showers  : null;
                const snowCm  = (typeof pBreak.snowfall === 'number') ? pBreak.snowfall : null;
                const ccover  = (typeof cloudCover === 'number') ? cloudCover : null;
                // Ensemble-triggered rain: lead with the source evidence, then the
                // cell-average code label in parentheses — the card must never
                // contradict itself (headline RAIN NOW · desc "Overcast" was exactly
                // the confusion that read as garbage data).
                const parts = (wmoDetail && (wmoDetail.byEnsemble === true || wmoDetail.byRadar === true) && rainSourcesNote)
                    ? [rainSourcesNote, wmoLabel + ' (cell avg)']
                    : (unconfirmedNote)
                        ? [wmoLabel + ' — ' + unconfirmedNote]
                        : [wmoLabel];
                if (isRainingNow && prec !== null && prec >= 0.1) {
                    parts.push(`${prec.toFixed(1)}mm`);
                    let typeParts = [];
                    if (rainMm !== null && rainMm >= 0.1) typeParts.push(`Rain ${rainMm.toFixed(1)}mm`);
                    if (showMm !== null && showMm >= 0.1) typeParts.push(`Showers ${showMm.toFixed(1)}mm`);
                    if (snowCm !== null && snowCm >= 0.1) typeParts.push(`Snow ${snowCm.toFixed(1)}cm`);
                    if (typeParts.length > 0) parts.push(`(${typeParts.join(', ')})`);
                }
                if (ccover !== null) {
                    // U2-MERGE: dropped the parenthetical cloud label — "39% Cloud
                    // (Partly Cloudy)" repeated itself; the percentage IS the fact.
                    parts.push(`${Math.round(ccover)}% Cloud`);
                }
                // METAR (1.13.0): the regional observation rides the desc as
                // context — the station, its distance, and what its observer
                // measured (precip / no precip / CB convective clouds).
                if (metarNote) parts.push(metarNote);
                // Tie-break honesty: when both measurements refuted a model-side
                // rain claim, say so — the card must never hide WHY the models'
                // numbers are not the headline.
                if (suppressedModelClaim) parts.push('models claim rain — measurements clear');
                // Determine colour: when it is raining, the text goes red;
                // otherwise neutral gray.
                const descColorClass = isRainingNow ? 'text-brand-red' : 'text-gray-300';
                const descStr = parts.join(' · ');
                updateText(DOM.weatherDesc, descStr);
                if (DOM.weatherDesc) {
                    DOM.weatherDesc.classList.remove("text-brand-orange", "text-gray-300", "text-brand-red");
                    DOM.weatherDesc.classList.add(descColorClass);
                }
            }

            // 2026-12-05 honest empty states: dim placeholder metrics so a
            // boot/offline `--` never reads like a measurement. One pass per
            // render (fetch cadence), no per-frame cost, no new listeners.
            for (const el of [DOM.metricTemp, DOM.metricFeels, DOM.metricHum,
                              DOM.metricAgree, DOM.metricWindSpeed,
                              DOM.metricUvVal, DOM.metricUvBand, DOM.metricUvTime]) {
                if (el) el.classList.toggle('is-placeholder', /^(--|NO DATA|ACQUIRING)$/.test(el.textContent.trim()));
            }
        }

