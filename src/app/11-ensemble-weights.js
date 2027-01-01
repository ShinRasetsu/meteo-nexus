        // --- REGION-AWARE ENSEMBLE WEIGHTS ---
        // Global static weights in ENSEMBLE_WEIGHTS are a reasonable "anywhere" default
        // but model skill is strongly geographic:
        //   • ICON-EU (icon_seamless) is competitive with — or better than — ECMWF for
        //     precip placement inside Europe (DWD nests at 6km), and degrades quickly
        //     outside Europe/MENA.
        //   • JMA (jma_seamless) leads ECMWF solidly in the Western Pacific (Japan,
        //     Korea, coastal East Asia), but skill drops to GFS-level globally.
        //   • ECMWF IFS leads globally, particularly outside those sweet-spots.
        // We compute per-region weight tables so the consensus reflects *who actually
        // knows*, summarised by three rectangular buffels:
        //
        //   EUROPE_BOX:        35° N..72° N,   -15° E..40° E   (Europe + parts of MENA)
        //   EAST_ASIA_BOX:     10° N..55° N,  110° E..180° E  (JP/KR/coastal CN + W Pac)
        //   DEFAULT:           everywhere else
        //
        // Each regime's weights sum to 1.0 so downstream renormalisation math is
        // unchanged. Regime is determined once per fetch and cached for the duration
        // of the call (no per-waypoint recomputation needed for typical routes ≤ 99
        // nodes that mostly sit in one regime; buy-node reach is limited).
        const REGIONAL_WEIGHTS = {
            default:   { ecmwf_ifs025: 0.38, gfs_seamless:  0.28, icon_seamless: 0.16, jma_seamless: 0.12, gem_seamless: 0.06 },
            europe:    { ecmwf_ifs025: 0.30, gfs_seamless:  0.21, icon_seamless: 0.34, jma_seamless: 0.09, gem_seamless: 0.06 },
            east_asia: { ecmwf_ifs025: 0.34, gfs_seamless:  0.21, icon_seamless: 0.13, jma_seamless: 0.26, gem_seamless: 0.06 }
        };

        // Long-lead weights (~+72h+): ECMWF's lead shrinks; GFS converges; ICON/JMA
        // are not competitive at long range outside their nested domains. Used as the
        // far-end interpolation target by setActiveWeightsAtLead(). GEM keeps a small
        // flat seat at every regime/lead (independence vote, see ENSEMBLE_WEIGHTS).
        const LONG_LEAD_WEIGHTS = {
            default:   { ecmwf_ifs025: 0.38, gfs_seamless:  0.38, icon_seamless: 0.11, jma_seamless: 0.07, gem_seamless: 0.06 },
            europe:    { ecmwf_ifs025: 0.34, gfs_seamless:  0.34, icon_seamless: 0.21, jma_seamless: 0.05, gem_seamless: 0.06 },
            east_asia: { ecmwf_ifs025: 0.38, gfs_seamless:  0.34, icon_seamless: 0.09, jma_seamless: 0.13, gem_seamless: 0.06 }
        };

        function _inEurope(lat, lon)   { return lat >= 35 && lat <= 72 && lon >= -15 && lon <= 40; }
        function _inEastAsia(lat, lon){ return lat >= 10 && lat <= 55 && lon >= 110 && lon <= 180; }

        // Returns the weight regime key for a (lat, lon) — exposed so callers can
        // display "REGIONAL ONLY • EUROPE" in the UI when ECMWF/GFS dip out.
        function getWeightRegime(lat, lon) {
            if (lat == null || lon == null) return 'default';
            if (_inEastAsia(lat, lon)) return 'east_asia';
            if (_inEurope(lat, lon))   return 'europe';
            return 'default';
        }

        // Public entry — returns a *fresh* weights object for the regime that contains
        // the requested coordinates. Callers must not mutate the result (or just be
        // done with it before the next regime switch — the captive caller path is
        // fetch-then-render, no caching beyond one tick).
        function getEnsembleWeights(lat, lon) {
            return REGIONAL_WEIGHTS[getWeightRegime(lat, lon)] || REGIONAL_WEIGHTS.default;
        }

        // AC-1 (1.16.0): Brier closed loop — adapt ensemble weights from
        // measured skill. PURE: no DOM, state, IO, or time — only args plus
        // Math plus Object, so tests/unit/skill-adapt.test.mjs can slice this
        // exact function out of the shipped file and execute it. Keep the
        // body free of unbalanced braces inside strings or comments (the
        // test slicer counts braces naively).
        // Contract: skillByModel maps model key to brier mean in [0,1] plus
        // observation count; baseW maps model key to static weight. Returns
        // a fresh renormalized weights object (sums to 1); returns base
        // values unchanged when evidence is thin (cold start), unanimous,
        // or degenerate — neutrality is the safe default, never a guess.
        function adaptWeightsBySkill(skillByModel, baseW, opts) {
            const o = opts || {};
            const minObs = (typeof o.minObs === 'number' && o.minObs > 0) ? o.minObs : 30;
            const clampLo = (typeof o.clampLo === 'number' && o.clampLo > 0) ? o.clampLo : 0.6;
            const clampHi = (typeof o.clampHi === 'number' && o.clampHi >= 1) ? o.clampHi : 1.4;
            const minDelta = (typeof o.minDelta === 'number' && o.minDelta >= 0) ? o.minDelta : 0.10;
            const keys = baseW ? Object.keys(baseW) : [];
            const neutral = {};
            for (const k of keys) neutral[k] = baseW[k];
            if (!skillByModel || keys.length === 0) return neutral;
            // Skill is 1 minus Brier; only models with enough scored hours vote.
            const skillOf = {};
            let sumSkill = 0, qualCount = 0;
            for (const k of keys) {
                const s = skillByModel[k];
                const b = s ? s.brier : null;
                const n = s ? s.n : 0;
                if (typeof b !== 'number' || !(b >= 0) || !(b <= 1) || typeof n !== 'number' || n < minObs) continue;
                const sk = 1 - b;
                skillOf[k] = sk;
                sumSkill += sk;
                qualCount++;
            }
            if (qualCount === 0 || !(sumSkill > 0)) return neutral;
            const meanSkill = sumSkill / qualCount;
            if (!(meanSkill > 0)) return neutral;
            const factors = {};
            let maxDev = 0;
            for (const k of keys) {
                let f = 1;
                if (skillOf[k] !== undefined) {
                    f = skillOf[k] / meanSkill;
                    if (f < clampLo) f = clampLo;
                    else if (f > clampHi) f = clampHi;
                }
                factors[k] = f;
                const dev = f >= 1 ? f - 1 : 1 - f;
                if (dev > maxDev) maxDev = dev;
            }
            // Hysteresis: sub-threshold gaps keep the static tables — no
            // churn, no feedback-loop dither on noise.
            if (maxDev < minDelta) return neutral;
            const out = {};
            let total = 0;
            for (const k of keys) { out[k] = baseW[k] * factors[k]; total += out[k]; }
            if (!(total > 0)) return neutral;
            for (const k of keys) out[k] = out[k] / total;
            return out;
        }

        // Skill-overlay state: the Brier tick publishes _skillSummary as
        // per-model brier mean plus observation count; the setters consume it.
        let _skillSummary = null;
        // Stable signature of the current summary (rounded, key-ordered) so
        // the setActiveWeights memo stays free on repeat calls.
        function _skillSig() {
            if (!_skillSummary) return '';
            return Object.keys(_skillSummary).sort().map((k) => {
                const s = _skillSummary[k] || {};
                const b = (typeof s.brier === 'number') ? s.brier.toFixed(4) : 'x';
                const n = (typeof s.n === 'number') ? s.n : -1;
                return k + ':' + b + ':' + n;
            }).join('|');
        }
        // Applies the skill overlay to a plain weights object. Returns the
        // input unchanged when no skill data exists (cold start keeps the
        // static tables, provably neutral). Never mutates its input.
        function applySkillAdaptation(wObj) {
            if (!_skillSummary || !wObj) return wObj;
            return adaptWeightsBySkill(_skillSummary, wObj, null);
        }

        // Linear-interpolate two weight tables by factor f in [0,1].
        // f=0 returns shortLead weights, f=1 returns longLead weights. Both inputs
        // must share the same keys; result is *not* guaranteed to sum to 1.0 unless
        // both inputs do (which they do by construction).
        function _lerpWeights(shortLead, longLead, f) {
            const out = {};
            for (const k of Object.keys(shortLead)) {
                out[k] = shortLead[k] * (1 - f) + longLead[k] * f;
            }
            return out;
        }
        const ENSEMBLE_WEIGHTS = {
            ecmwf_ifs025: 0.38,  // ECMWF IFS 0.25° — verified leader on 24-72h precip
                                // skill (WMO SVSNA 2023-2024, Open-Meteo validation).
            gfs_seamless:  0.28,  // GFS seamless — solid global #2.
            icon_seamless: 0.16,  // ICON seamless — very competitive in Europe/MENA
                                // (where ICON-EU nested runs lead ECMWF for precip
                                // placement).
            jma_seamless:  0.12,  // JMA seamless — leads over Japan/Western Pacific,
                                // weaker globally.
            gem_seamless:  0.06   // GEM (CMC, Canada) — N4 addition: mid-tier global
                                // skill but fully INDEPENDENT physics/assimilation,
                                // so its vote decorrelates from the ECMWF/GFS pair.
                                // Weight is deliberately small: enough to break
                                // ties, never enough to drag consensus. If Brier
                                // history shows no skill gain, revert this number.
        };
        const ENSEMBLE_LABELS = { ecmwf_ifs025: 'EU', gfs_seamless: 'US', icon_seamless: 'DE', jma_seamless: 'JP', gem_seamless: 'CA' };

        const WeatherEnsemble = {
            models: Object.keys(ENSEMBLE_WEIGHTS),
            weights: ENSEMBLE_WEIGHTS,
            labels: ENSEMBLE_LABELS,
            // Pre-computed, frozen arrays — used as the canonical iteration order.
            // Object.keys() on hot paths was responsible for ~12% of the WeatherEnsemble
            // CPU time; freezing the index order means JS engines can inline the loop.
            _MI: Object.entries(ENSEMBLE_WEIGHTS).map(([m, w]) => ({ m, w })),
            // The geographic context that active weights reflect. Defaults to 'default'
            // (global); call setActiveWeights(lat, lon) before rendering to switch the
            // regime, and restoreWeights() afterwards. Active weight table is the same
            // shape as ENSEMBLE_WEIGHTS and used unchanged by every bulk/per-index API
            // — no per-API changes needed; they all read this._MI.
            _activeRegime: 'default',
            // AC-1 (1.16.0): memo key for the skill overlay — pre-declared so
            // the first skill-aware recompute does not transition the hidden
            // class (the 1.3.10 state-literal doctrine, applied to this object).
            _activeSkillSig: '',
            _defaultMI: Object.entries(ENSEMBLE_WEIGHTS).map(([m, w]) => ({ m, w })),
            _defaultACK : ENSEMBLE_WEIGHTS.ecmwf_ifs025 + ENSEMBLE_WEIGHTS.gfs_seamless,
            // setActiveWeights(lat, lon) — sets this._MI from REGIONAL_WEIGHTS and
            // recomputes _GLOBAL_ACK so lowConfidence math stays consistent with the
            // active regime (e.g. in Europe, ECMWF+GFS account for 0.54 instead of
            // 0.70, so a "regional-only" verdict is reached only at lower thresholds).
            setActiveWeights(lat, lon) {
                const regime = getWeightRegime(lat, lon);
                // AC-1 (1.16.0): the memo spans regime AND skill — a fresh
                // Brier summary must recompute even inside one regime.
                const sig = _skillSig();
                if (regime === this._activeRegime && sig === this._activeSkillSig) return;
                this._activeRegime = regime;
                this._activeSkillSig = sig;
                const w = getEnsembleWeights(lat, lon);
                // AC-1: skill overlay — adapted weights feed _MI AND the
                // _GLOBAL_ACK quorum baseline together, so the quorum rule
                // stays coherent with the weights that cast the votes.
                const wEff = applySkillAdaptation(w);
                this._MI = Object.entries(wEff).map(([m, wVal]) => ({ m, w: wVal }));
                this._GLOBAL_ACK = (wEff.ecmwf_ifs025 || 0) + (wEff.gfs_seamless || 0);
            },
            // Lead-time-aware variant — used by long-range route timelines where
            // tail hours (+36h .. +48h) drift toward the long-lead weight table.
            // `leadHours` is the hour offset from "now". Below 12h uses short-lead
            // (regional) weights unchanged; above 72h uses long-lead weights; in
            // between we linear-interpolate so there's no discontinuity at the
            // crossings.
            setActiveWeightsAtLead(lat, lon, leadHours) {
                const regime = getWeightRegime(lat, lon);
                const shortW = REGIONAL_WEIGHTS[regime] || REGIONAL_WEIGHTS.default;
                const longW  = LONG_LEAD_WEIGHTS[regime] || LONG_LEAD_WEIGHTS.default;
                const LEAD_START_HRS = 12;     // below 12h: pure short-lead weights
                const LEAD_WINDOW_HRS = 60;    // 12..72h: linear interpolation
                const f = Math.max(0, Math.min(1, ((leadHours || 0) - LEAD_START_HRS) / LEAD_WINDOW_HRS));
                const w = _lerpWeights(shortW, longW, f);
                // AC-1 (1.16.0): same skill overlay as setActiveWeights —
                // long-lead tables adapt too; sig kept coherent for the memo.
                const wEff = applySkillAdaptation(w);
                this._MI = Object.entries(wEff).map(([m, wVal]) => ({ m, w: wVal }));
                this._activeRegime = regime;
                this._activeSkillSig = _skillSig();
                this._GLOBAL_ACK = (wEff.ecmwf_ifs025 || 0) + (wEff.gfs_seamless || 0);
                // 1.16.4: poison the memo — this variant (currently uncalled)
                // stamps regime+skill while leaving LEAD-BLENDED weights in
                // _MI; a following setActiveWeights in the same regime+skill
                // would hit the memo and run the short-lead verdict on
                // long-lead-blended tables. The sentinel (never equal to a
                // real _skillSig()) forces exactly one recompute — the
                // restoreWeights doctrine.
                this._activeSkillSig = '\0';
            },
            restoreWeights() {
                this._MI = this._defaultMI;
                this._GLOBAL_ACK = this._defaultACK;
                this._activeRegime = 'default';
                // 1.16.1: reset the skill memo too — otherwise a default-regime
                // caller restoring then re-setting hits the memo (regime +
                // stale sig both match) and keeps STATIC weights while skill
                // evidence says adapt. Sentinel forces exactly one recompute.
                this._activeSkillSig = '\0';
            },
            getActiveRegime() { return this._activeRegime; },
            WET_THRESHOLD_MM: 0.1,    // Brier-skill observation threshold — used by brierRecordObservation
            // WET_POSSIBLE threshold of 30% requires at least two models (e.g. ECMWF+GFS,
            // or ECMWF+ICON, or GFS+ICON, combined weight ≥ 30%) to agree on measurable
            // rain — that is genuinely "possible". A single-model vote (e.g. JMA alone
            // at 12% weight) is below threshold and classified as STABLE.
            WET_POSSIBLE_PCT: 30,     // weighted % → RAIN_POSSIBLE
            WET_LIKELY_PCT:   75,     // weighted % → RAIN_LIKELY + sonar trigger
            HEALTH_DEGRADED_PCT: 80,  // below this coverage → "degraded" (yellow badge)
            HEALTH_DOWN_PCT:     20,  // below this coverage → "down" (red badge)
            // Continuous Brier contribution: 0 below MIN_MM, ramps to 1 by FULL_MM.
            // Replaces the binary >0.1mm cutoff without damaging detection of light rain.
            //
            // OLD VALUES: MIN=0.05, FULL=0.30 — too permissive. A 0.20mm model vote
            // produced a 0.60 Brier contribution, pushing the consensus to "RAIN LIKELY"
            // even when every model predicted an isolated brief drizzle that would not
            // actually wet a windshield. The user-visible symptom was "RAIN LIKELY"
            // appearing on dry days.
            //
            // NEW VALUES: MIN=0.10, FULL=1.00 — aligned to WMO meteorological
            // convention: < 0.1 mm/1h is "trace" (not measurable); ≥ 1.0 mm/1h is
            // "wet/rain". Between the two, the consensus ramps continuously so
            // ensemble still preserves light-vs-heavy rain discrimination.
            PRECIP_MIN_MM: 0.10,
            PRECIP_FULL_MM: 1.00,
            // Per-model skill adjustments applied during coverage renormalization.
            // When a model is fully down, its weight is redistributed; when partial,
            // its contribution is scaled by coverage. ACK represents fractional weight
            // of the global models in the healthy baseline — used to flag low confidence.
            _GLOBAL_ACK: ENSEMBLE_WEIGHTS.ecmwf_ifs025 + ENSEMBLE_WEIGHTS.gfs_seamless,

            // Open-Meteo suffixes every hourly field when >1 model is requested.
            // e.g. temperature_2m → temperature_2m_ecmwf_ifs025, temperature_2m_gfs_seamless, ...
            // Cached by (ref,varName); ref is a stable identity for the hourly block.
            extractModelArrays(hourly, varName, _ref) {
                const out = {};
                const n = this._MI.length;
                for (let i = 0; i < n; i++) {
                    const m = this._MI[i].m;
                    out[m] = hourly[`${varName}_${m}`] || null;
                }
                return out;
            },

            // PERF-8: bulk extractor — single pass over `_MI` and the variable list
            // replaces the previous 8 separate `extractModelArrays` calls from
            // normalizeTelemetryData (each of which allocated one dict + 4 template
            // literals). The single-pass version allocates one dict per variable
            // and uses `'_' +` string concatenation (cheaper on V8 than template
            // literal in the inner loop). API-equivalent — same dict shape, same
            // null fallback, same per-variable key set.
            extractAllModelArrays(hourly, varNames) {
                const n = this._MI.length;
                const out = {};
                for (let v = 0; v < varNames.length; v++) {
                    const varName = varNames[v];
                    const d = {};
                    for (let i = 0; i < n; i++) {
                        const m = this._MI[i].m;
                        d[m] = hourly[varName + '_' + m] || null;
                    }
                    out[varName] = d;
                }
                return out;
            },

            // Coverage-aware health: partial degradation reads as degraded, not healthy.
            // Var-aware sentinel semantics (1.17.16 review): an all-zero array
            // flags sentinelDead HERE, but that alone never condemns a model —
            // precip all-zero is a legitimate dry forecast (routine in dry
            // season), while a FAULTED model zero-fills precip+temp+wind
            // together. nodeHealth (39) takes the best effective coverage
            // across the three variables, so a dry model stays healthy via
            // temp/wind and only the all-vars-zero fault reads as down.
            // Precip-only consumers must NOT null on this probe alone.
            // N3: optional now-window — when nowIdx >= 0, coverage is measured
            // over a +-halfWindow-hour slice around "now" instead of the full
            // 48h array, so the badge reflects whether the node is alive NOW
            // rather than whether it reported at some point this week.
            checkHealth(arr, nowIdx = -1, halfWindow = 3) {
                if (!arr || !Array.isArray(arr) || arr.length === 0) return { healthy: false, coveragePct: 0 };
                let valid = 0, sumAbs = 0;
                let start = 0, len = arr.length;
                if (nowIdx >= 0) {
                    start = Math.max(0, nowIdx - halfWindow);
                    len = Math.min(arr.length, nowIdx + halfWindow + 1) - start;
                    if (len <= 0) { start = 0; len = arr.length; }
                }
                for (let i = 0; i < len; i++) {
                    const v = arr[start + i];
                    if (this._finiteNumber(v)) {
                        valid++;
                        sumAbs += Math.abs(v);
                    }
                }
                const coveragePct = (valid / len) * 100;
                // All-zero sentinel probe (finite cells only). The 1e-9 floor
                // prevents an fp-noise false negative where -0.0 + 0.0 == 1e-15.
                // Consumers: nodeHealth best-of-var effective coverage (above);
                // precip-only paths must not treat this alone as dead.
                const sentinelDead = valid > 0 && sumAbs < 1e-9;
                const healthy = !sentinelDead && coveragePct >= this.HEALTH_DEGRADED_PCT;
                return { healthy, coveragePct: sentinelDead ? 0 : coveragePct, sentinelDead };
            },

            // Early-exit all-zero probe (boolean-only consumer). Real arrays
            // almost always contain a nonzero cell within the first few
            // slots, so the scan terminates after a handful of reads.
            // WARNING (1.17.16): precip all-zero is a VALID dry vote — this
            // probe alone must never null a precip model; fault exclusion
            // happens cross-variable in checkHealth/nodeHealth.
            isSentinelDead(arr) {
                if (!arr || !Array.isArray(arr) || arr.length === 0) return false;
                let valid = 0, sumAbs = 0;
                const len = arr.length;
                for (let i = 0; i < len; i++) {
                    const v = arr[i];
                    if (this._finiteNumber(v)) {
                        valid++;
                        sumAbs += Math.abs(v);
                        if (sumAbs >= 1e-9) return false;
                    }
                }
                return valid > 0;
            },

            // Continuous wetness contribution for one precip value. Returns 0..1.
            // Linear ramp from PRECIP_MIN_MM to PRECIP_FULL_MM — Brier-style fractional
            // vote keeps a 0.08mm/0.05mm model divergence from being a binary flip.
            _precipContribution(mm) {
                if (!Number.isFinite(mm)) return 0;
                if (mm <= this.PRECIP_MIN_MM) return 0;
                if (mm >= this.PRECIP_FULL_MM) return 1;
                return (mm - this.PRECIP_MIN_MM) / (this.PRECIP_FULL_MM - this.PRECIP_MIN_MM);
            },

            _finiteNumber(v) {
                return typeof v === 'number' && Number.isFinite(v);
            },

            // Weighted average at one time index. Null models are excluded — weight
            // renormalizes over whoever reported. A null is never a zero vote.
            weightedValueAt(modelArrays, idx) {
                let sum = 0, weightSum = 0, count = 0;
                const n = this._MI.length;
                for (let i = 0; i < n; i++) {
                    const { m, w } = this._MI[i];
                    const arr = modelArrays[m];
                    if (!arr) continue;
                    const v = arr[idx];
                    if (!this._finiteNumber(v)) continue;
                    sum += v * w; weightSum += w; count++;
                }
                if (count === 0) return { value: null, modelsReporting: 0, lowConfidence: false };
                return { value: sum / weightSum, modelsReporting: count, lowConfidence: weightSum < this._GLOBAL_ACK };
            },

            // Bulk version: returns the full hour-vector averaged across reporting models.
            // Replaces ~24 separate calls in the chart path. Same math, fewer function calls.
            weightedValueAll(modelArrays, startIdx, endIdx) {
                const len = endIdx - startIdx;
                const out = new Array(len);
                const n = this._MI.length;
                const arrs = new Array(n);
                for (let i = 0; i < n; i++) arrs[i] = modelArrays[this._MI[i].m];
                for (let k = 0; k < len; k++) {
                    const idx = startIdx + k;
                    let sum = 0, weightSum = 0, count = 0;
                    for (let i = 0; i < n; i++) {
                        const arr = arrs[i];
                        if (!arr) continue;
                        const v = arr[idx];
                        if (!this._finiteNumber(v)) continue;
                        const { w } = this._MI[i];
                        sum += v * w; weightSum += w; count++;
                    }
                    out[k] = count === 0 ? null : sum / weightSum;
                }
                return out;
            },

            // Weighted circular mean for direction variables (degrees). Same null exclusion.
            weightedCircularMeanAt(modelArrays, idx) {
                let sx = 0, sy = 0, weightSum = 0, count = 0;
                const n = this._MI.length;
                for (let i = 0; i < n; i++) {
                    const { m, w } = this._MI[i];
                    const arr = modelArrays[m];
                    if (!arr) continue;
                    const v = arr[idx];
                    if (!this._finiteNumber(v)) continue;
                    const rad = v * (Math.PI / 180);
                    sx += Math.cos(rad) * w; sy += Math.sin(rad) * w;
                    weightSum += w; count++;
                }
                if (count === 0) return null;
                let deg = Math.atan2(sy / weightSum, sx / weightSum) * (180 / Math.PI);
                if (deg < 0) deg += 360;
                return deg;
            },

            // Min/max spread across reporting models at one index. Feeds temp confidence band.
            bandAt(modelArrays, idx) {
                let min = Infinity, max = -Infinity, count = 0;
                const n = this._MI.length;
                for (let i = 0; i < n; i++) {
                    const arr = modelArrays[this._MI[i].m];
                    if (!arr) continue;
                    const v = arr[idx];
                    if (!this._finiteNumber(v)) continue;
                    if (v < min) min = v;
                    if (v > max) max = v;
                    count++;
                }
                if (count === 0) return null;
                return { min, max, spread: max - min };
            },

            // Bulk version of bandAt — one pass over the hour vector.
            bandAll(modelArrays, startIdx, endIdx) {
                const len = endIdx - startIdx;
                const out = new Array(len);
                const n = this._MI.length;
                const arrs = new Array(n);
                for (let i = 0; i < n; i++) arrs[i] = modelArrays[this._MI[i].m];
                for (let k = 0; k < len; k++) {
                    const idx = startIdx + k;
                    let min = Infinity, max = -Infinity, count = 0;
                    for (let i = 0; i < n; i++) {
                        const arr = arrs[i];
                        if (!arr) continue;
                        const v = arr[idx];
                        if (!this._finiteNumber(v)) continue;
                        if (v < min) min = v;
                        if (v > max) max = v;
                        count++;
                    }
                    out[k] = count === 0 ? null : { min, max, spread: max - min };
                }
                return out;
            },

            // Weighted wetness consensus 0-100 at one index.
            // Hybrid: Brier fractional contribution (precipContribution) replaces the
            // binary >0.1mm cutoff so model divergence on light events is preserved.
            weightedWetnessAt(modelArrays, idx) {
                let wetWeight = 0, totalWeight = 0, modelsReporting = 0;
                const n = this._MI.length;
                for (let i = 0; i < n; i++) {
                    const { m, w } = this._MI[i];
                    const arr = modelArrays[m];
                    if (!arr) continue;
                    const v = arr[idx];
                    if (!this._finiteNumber(v)) continue;
                    totalWeight += w; modelsReporting++;
                    wetWeight += w * this._precipContribution(v);
                }
                if (totalWeight === 0) return { pct: 0, modelsReporting: 0, valid: false };
                return { pct: (wetWeight / totalWeight) * 100, modelsReporting, valid: true };
            },

            // Bulk version — one pass over hour range. Returns Float32Array (memory-friendly
            // for cache, faster iterate for chart rendering) plus a parallel modelsReporting
            // Uint8Array so route timeline nodes can surface model-count context.
            weightedWetnessAll(modelArrays, startIdx, endIdx) {
                const len = endIdx - startIdx;
                const out = new Float32Array(len);
                const modelsRpt = new Uint8Array(len);
                const n = this._MI.length;
                const arrs = new Array(n);
                for (let i = 0; i < n; i++) arrs[i] = modelArrays[this._MI[i].m];
                for (let k = 0; k < len; k++) {
                    const idx = startIdx + k;
                    let wetWeight = 0, totalWeight = 0, rptCount = 0;
                    for (let i = 0; i < n; i++) {
                        const arr = arrs[i];
                        if (!arr) continue;
                        const v = arr[idx];
                        if (!this._finiteNumber(v)) continue;
                        const { w } = this._MI[i];
                        totalWeight += w;
                        wetWeight += w * this._precipContribution(v);
                        rptCount++;
                    }
                    out[k] = totalWeight === 0 ? 0 : (wetWeight / totalWeight) * 100;
                    modelsRpt[k] = rptCount;
                }
                return { wet: out, modelsReporting: modelsRpt };
            },

            // Weighted majority vote for categorical fields (WMO weather_code).
            weightedMajorityAt(modelArrays, idx) {
                const tally = new Map();
                let totalWeight = 0, modelsReporting = 0;
                const n = this._MI.length;
                for (let i = 0; i < n; i++) {
                    const { m, w } = this._MI[i];
                    const arr = modelArrays[m];
                    if (!arr) continue;
                    const v = arr[idx];
                    if (!this._finiteNumber(v)) continue;
                    const entry = tally.get(v) || { weight: 0, count: 0 };
                    entry.weight += w; entry.count += 1;
                    tally.set(v, entry);
                    totalWeight += w; modelsReporting++;
                }
                if (totalWeight === 0) return { code: null, agreementPct: 0, agreeingCount: 0, modelsReporting: 0 };
                let bestCode = null, bestWeight = -1, bestCount = 0;
                for (const [code, entry] of tally.entries()) {
                    if (entry.weight > bestWeight || (entry.weight === bestWeight && entry.count > bestCount)) {
                        bestWeight = entry.weight; bestCode = code; bestCount = entry.count;
                    }
                }
                return { code: bestCode, agreementPct: (bestWeight / totalWeight) * 100, agreeingCount: bestCount, modelsReporting };
            },

            // THE single wet/dry classifier used by dashboard, chart, and route timeline.
            classifyWetness(pct) {
                if (pct >= this.WET_LIKELY_PCT)   return 'RAIN_LIKELY';
                if (pct >= this.WET_POSSIBLE_PCT) return 'RAIN_POSSIBLE';
                return 'STABLE';
            }
        };

