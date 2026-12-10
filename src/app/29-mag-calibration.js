        // --- MAGNETOMETER CALIBRATION MODULE ---
        // Captures the magnetometer's hard-iron bias and approximate soft-iron scale
        // via an 8-pattern (figure-8) gesture. The figure-8 maximizes the volume of
        // the (x,y,z) ellipsoid swept by the magnetometer as the phone rotates — its
        // bounding box gives us a per-axis affine correction.
        //
        // Why this matters:
        //   Every phone has a fixed magnetic bias from its own components (hard-iron)
        //   plus a non-uniform response curve (soft-iron). The OS does a rough global
        //   correction but it drifts with mounting orientation, cases, mounts in car
        //   docks, etc. Without per-app calibration the heading can be off by 30-60°,
        //   which is what produces the "moving sideways" feeling during route-follow.
        //
        // Storage: persisted in localforage so one calibration survives reloads.
        // Detected sensors in priority order:
        //   1. Magnetometer Sensor API (raw µT, when available)
        //   2. deviceorientation magnetic-field API (webkitCompassMagnitude*)
        //   3. Synthetic field vector from fused heading + |B| (fallback only)
        const MAGCAL_KEY = 'meteo_magcal_v1';
        const magCalState = {
            // Live calibration capture state
            capturing: false,
            samples: null,           // Float64Array [N*3] for x,y,z
            sampleCount: 0,
            sampleStride: 3,
            min: [ Infinity,  Infinity,  Infinity],
            max: [-Infinity, -Infinity, -Infinity],
            canvasCtx: null,
            rafId: null,
            magSensor: null,
            // Loaded/persisted calibration
            bias: [0, 0, 0],          // hard-iron offset per axis (µT)
            scale: [1, 1, 1],         // soft-iron scale per axis
            quality: 0,               // 0..1 — coverage across axes
            timestamp: 0,
            // Scratch fields written at capture start — pre-declared so the
            // shape never transitions at runtime (hidden-class doctrine).
            _countEl: null,
            // FIX-1.4.1c (MED-1): hoisted magcal UI refs. updateMagCalUI() ran
            // 5 getElementById calls per rAF tick during capture (~3600 DOM
            // lookups per 12s capture session) even though the five elements
            // change at most a handful of times per capture. Populated once in
            // openMagCalModal.
            _qEl: null, _rxEl: null, _ryEl: null, _rzEl: null, _statusEl: null, _goBtnEl: null,
            autoStopTimer: null
        };

        // Approximate geomagnetic field magnitude for sanity checks. World Magnetic
        // Model gives ~25-65 µT total; outside that range we're seeing something
        // other than the Earth's field (e.g. a magnet nearby) — calibration is invalid.
        const REF_B_MIN = 20, REF_B_MAX = 75;

        async function loadMagCalibration() {
            try {
                if (!window.localforage) return;
                const stored = await localforage.getItem(MAGCAL_KEY);
                if (!stored || !stored.bias) return;
                magCalState.bias = stored.bias;
                magCalState.scale = stored.scale;
                magCalState.quality = stored.quality || 0;
                magCalState.timestamp = stored.timestamp || 0;
                console.info('MagCal: loaded calibration, quality=' + (magCalState.quality * 100).toFixed(0) + '%');
                syncCalToFuser();
            } catch(e) { console.warn('MagCal load failed:', e); }
        }
        async function saveMagCalibration() {
            try {
                if (!window.localforage) return;
                // 1.16.10 (rev3e hunt round): a capture started before PURGE can
                // auto-stop AFTER the wipe (the 12s timer kept running while the
                // modal was closed) and re-land the calibration row — fence it
                // like every fetch-chain persist site.
                if (state._purging) return;
                await localforage.setItem(MAGCAL_KEY, {
                    bias: magCalState.bias, scale: magCalState.scale,
                    quality: magCalState.quality, timestamp: magCalState.timestamp
                });
            } catch(e) { console.warn('MagCal save failed:', e); }
        }
        async function clearMagCalibrationStored() {
            try { if (window.localforage) await localforage.removeItem(MAGCAL_KEY); } catch(e) { console.debug('MAGCAL_KEY removeItem failed (intentional silencer):', e && e.message); }
            magCalState.bias = [0, 0, 0];
            magCalState.scale = [1, 1, 1];
            magCalState.quality = 0;
            magCalState.timestamp = 0;
        }

        // UI entry point (invoked by the compass button)
        window.openMagCalModal = function() {
            showAppModal('magcal-modal');
            // FIX-1.4.1c (MED-1): cache the five UI refs once here — updateMagCalUI
            // reads them per rAF tick during capture.
            if (!magCalState._qEl) {
                magCalState._qEl = document.getElementById('magcal-quality');
                magCalState._rxEl = document.getElementById('magcal-x-range');
                magCalState._ryEl = document.getElementById('magcal-y-range');
                magCalState._rzEl = document.getElementById('magcal-z-range');
                magCalState._statusEl = document.getElementById('magcal-status');
                magCalState._goBtnEl = document.getElementById('magcal-go-btn');
            }
            // Wire canvas context once.
            const canvas = document.getElementById('magcal-canvas');
            if (canvas && !magCalState.canvasCtx) {
                const dpr = Math.min(window.devicePixelRatio || 1, 2);
                canvas.width = canvas.clientWidth * dpr;
                canvas.height = canvas.clientHeight * dpr;
                magCalState.canvasCtx = canvas.getContext('2d');
                magCalState.canvasCtx.scale(dpr, dpr);
            }
            updateMagCalUI();
            drawMagCalCanvas();
        };
        window.clearMagCalibration = function() {
            clearMagCalibrationStored().then(() => {
                updateMagCalUI();
                drawMagCalCanvas();
            }).catch(err => console.error('clearMagCalibration failed:', err));
        };

        function updateMagCalUI() {
            const qStr = magCalState.quality >= 0.8 ? 'CALIBRATED'
                       : magCalState.quality >= 0.4 ? 'PARTIAL'
                       : magCalState.quality >  0   ? 'LOW'
                       :                              'UNCALIBRATED';
            const qEl = magCalState._qEl;
            if (qEl) {
                qEl.textContent = qStr;
                qEl.className = 'text-[10px] font-mono font-bold uppercase tracking-widest pt-2 border-t border-surface-700 ' +
                    (magCalState.quality >= 0.8 ? 'text-brand-success' :
                     magCalState.quality >= 0.4 ? 'text-brand-warning' : 'text-brand-red');
            }
            // Range read-out of current calibration
            const fmtRange = (i) => {
                const b = magCalState.bias[i], s = magCalState.scale[i];
                if (magCalState.quality === 0) return '--';
                return `bias ${b.toFixed(1)} • scale ${(1/s).toFixed(2)}`;
            };
            const rx = magCalState._rxEl, ry = magCalState._ryEl, rz = magCalState._rzEl;
            if (rx) rx.textContent = fmtRange(0);
            if (ry) ry.textContent = fmtRange(1);
            if (rz) rz.textContent = fmtRange(2);
            // Status
            const statusEl = magCalState._statusEl;
            if (statusEl) {
                const span = statusEl.querySelector('span');
                // 1.17.13 (a11y sweep): the status span is a live region now -
                // write only on change (this runs at the capped draw cadence,
                // and a same-text textContent assignment still mutates the node).
                const statusTxt = magCalState.capturing ? 'CAPTURING...' : (magCalState.quality >= 0.8 ? 'READY' : 'NEEDS CAL');
                if (span && magCalState._lastStatusTxt !== statusTxt) {
                    magCalState._lastStatusTxt = statusTxt;
                    span.textContent = statusTxt;
                }
            }
            const goBtn = magCalState._goBtnEl;
            if (goBtn) {
                goBtn.textContent = magCalState.capturing ? 'Finish' : 'Start';
                goBtn.classList.toggle('bg-brand-red', magCalState.capturing);
                goBtn.classList.toggle('bg-brand-purple', !magCalState.capturing);
            }
        }

        function drawMagCalCanvas() {
            const ctx = magCalState.canvasCtx;
            if (!ctx) return;
            const canvas = ctx.canvas;
            const w = canvas.clientWidth, h = canvas.clientHeight;
            ctx.clearRect(0, 0, w, h);

            // Grid
            ctx.strokeStyle = 'rgba(42,42,42,0.6)';
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.moveTo(w/2, 0); ctx.lineTo(w/2, h);
            ctx.moveTo(0, h/2); ctx.lineTo(w, h/2);
            ctx.stroke();

            // Plot current sample cloud (xy projection)
            if (magCalState.samples && magCalState.sampleCount > 0) {
                // Use the running min/max to normalize.
                const rangeX = Math.max(1e-3, magCalState.max[0] - magCalState.min[0]);
                const rangeY = Math.max(1e-3, magCalState.max[1] - magCalState.min[1]);
                ctx.fillStyle = 'rgba(168,85,247,0.7)';
                const n = Math.min(magCalState.sampleCount, 600);
                for (let i = 0; i < n; i++) {
                    const idx = i * magCalState.sampleStride;
                    const px = ((magCalState.samples[idx]     - magCalState.min[0]) / rangeX) * (w - 16) + 8;
                    const py = ((magCalState.samples[idx + 1] - magCalState.min[1]) / rangeY) * (h - 16) + 8;
                    ctx.fillRect(px - 1, py - 1, 2, 2);
                }
                // Draw bounding ellipse center (post-calibration correction point)
                const cx = w/2, cy = h/2;
                ctx.strokeStyle = 'rgba(20,184,166,0.9)';
                ctx.lineWidth = 1.5;
                ctx.beginPath();
                ctx.arc(cx, cy, Math.min(w, h) * 0.25, 0, Math.PI * 2);
                ctx.stroke();
                // Coverage %
                const coverage = coverageScore();
                ctx.fillStyle = '#14b8a6';
                ctx.font = 'bold 11px JetBrains Mono, monospace';
                ctx.textAlign = 'center';
                ctx.fillText(`${(coverage*100).toFixed(0)}% COVERAGE`, cx, h - 8);
            } else {
                ctx.fillStyle = '#555';
                ctx.font = 'bold 11px JetBrains Mono, monospace';
                ctx.textAlign = 'center';
                ctx.fillText('PRESS START AND TRACE FIGURE-8', w/2, h/2);
            }
        }

        // Coverage score 0..1 — fraction of the unit sphere the samples cover.
        // Cheap approximation: normalize each axis' range to a fixed reference B
        // range and take the min (worst axis). Bias-corrected post-capture.
        function coverageScore() {
            const rangeX = magCalState.max[0] - magCalState.min[0];
            const rangeY = magCalState.max[1] - magCalState.min[1];
            const rangeZ = magCalState.max[2] - magCalState.min[2];
            if (rangeX <= 0 || rangeY <= 0 || rangeZ <= 0) return 0;
            // Reference — full sphere sweep yields ~2×|B| range per axis
            // (each axis dips from -|B| to +|B|). Use midpoint |B|≈45 µT.
            const REF = 45 * 2;
            const sx = Math.min(1, rangeX / REF);
            const sy = Math.min(1, rangeY / REF);
            const sz = Math.min(1, rangeZ / REF);
            // Cube-root product gives equal weight to each axis (volume covered).
            return Math.cbrt(sx * sy * sz);
        }

        // Start / finish capture
        async function startMagCalCapture() {
            if (magCalState.capturing) {
                finishMagCalCapture();
                return;
            }
            // Reset accumulators
            magCalState.capturing = true;
            magCalState.samples = new Float64Array(2000 * 3); // 10s @ 200Hz max
            magCalState.sampleCount = 0;
            magCalState.min = [ Infinity,  Infinity,  Infinity];
            magCalState.max = [-Infinity, -Infinity, -Infinity];
            // Cache the sample-count DOM element so PushMagSample (up to 60Hz)
            // doesn't re-walk the DOM looking for #magcal-count every frame.
            magCalState._countEl = document.getElementById('magcal-count');
            try {
                if ('Magnetometer' in window) {
                    magCalState.magSensor = new Magnetometer({ frequency: 60 });
                    magCalState.magSensor.addEventListener('reading', () => {
                        pushMagSample(magCalState.magSensor.x, magCalState.magSensor.y, magCalState.magSensor.z);
                    });
                    magCalState.magSensor.start();
                }
            } catch(e) { console.warn('Magnetometer sensor unavailable, using deviceorientation fallback', e); }
            // Fallback: deviceorientation gives us webkitCompassMagnitude* on iOS
            // and a synthesized field vector elsewhere. We attach a listener that
            // triggers the same pushMagSample path.
            window.addEventListener('deviceorientation', magCalDevOrientHandler, true);

            // Auto-stop after 12 seconds — long enough to walk an 8.
            magCalState.autoStopTimer = setTimeout(() => {
                if (magCalState.capturing) finishMagCalCapture();
            }, 12000);

            // Make sure the canvas repaints during capture.
            // 1.17.12: capped at ~15 Hz (audit finding, verified). At 60 Hz this
            // redrew up to 600 rects + rewrote ~12 DOM nodes per frame for a
            // 12 s capture whose visible state changes a handful of times.
            // Sampling is unaffected (it happens in the sensor handler).
            let _lastDraw = 0;
            const tick = (t) => {
                if (!magCalState.capturing) return;
                if (t - _lastDraw >= 66) {
                    _lastDraw = t;
                    drawMagCalCanvas();
                    updateMagCalUI();
                }
                magCalState.rafId = requestAnimationFrame(tick);
            };
            magCalState.rafId = requestAnimationFrame(tick);
            updateMagCalUI();
        }

        function magCalDevOrientHandler(e) {
            if (!magCalState.capturing) return;
            // iOS exposes magnetic field via deviceorientation: webkitCompassAccuracy
            // and magnitude are non-standard but widely available.
            const mx = e.webkitCompassMagnitude || e.webkitCompassMagnitudeX || 0;
            const my = e.webkitCompassMagnitudeY || 0;
            const mz = e.webkitCompassMagnitudeZ || (e.webkitCompassMagnitude ? e.webkitCompassMagnitude : 0);
            if (mx || my || mz) pushMagSample(mx, my, mz);
            else if (e.alpha !== null) {
                // Best-effort: project (alpha, beta, gamma) into a synthetic µT vector
                // using a hardcoded |B|=45 µT reference. This captures orientation
                // coverage even when raw B is missing; bias calibration is approximate.
                const rad = Math.PI / 180;
                const cA = Math.cos(e.alpha * rad), sA = Math.sin(e.alpha * rad);
                const cB = Math.cos((e.beta  || 0) * rad), sB = Math.sin((e.beta  || 0) * rad);
                const cG = Math.cos((e.gamma || 0) * rad), sG = Math.sin((e.gamma || 0) * rad);
                pushMagSample(45 * sB, 45 * sG * cA, 45 * cB * cG);
            }
        }

        function pushMagSample(x, y, z) {
            if (!magCalState.capturing) return;
            const i = magCalState.sampleCount;
            if (i * 3 >= magCalState.samples.length) return;   // buffer full
            const idx = i * 3;
            magCalState.samples[idx]     = x;
            magCalState.samples[idx + 1] = y;
            magCalState.samples[idx + 2] = z;
            magCalState.sampleCount++;
            if (x < magCalState.min[0]) magCalState.min[0] = x;
            if (x > magCalState.max[0]) magCalState.max[0] = x;
            if (y < magCalState.min[1]) magCalState.min[1] = y;
            if (y > magCalState.max[1]) magCalState.max[1] = y;
            if (z < magCalState.min[2]) magCalState.min[2] = z;
            if (z > magCalState.max[2]) magCalState.max[2] = z;
            const cEl = magCalState._countEl;
            if (cEl && (i & 7) === 0) cEl.textContent = i + ' samples';
        }

        function finishMagCalCapture() {
            if (!magCalState.capturing) return;
            magCalState.capturing = false;
            if (magCalState.magSensor) {
                // Sensor API stop() can throw if already stopped / sensor context gone.
                try { magCalState.magSensor.stop(); } catch(e) { console.debug('magSensor.stop failed (intentional silencer):', e && e.message); }
                magCalState.magSensor = null;
            }
            window.removeEventListener('deviceorientation', magCalDevOrientHandler, true);
            if (magCalState.autoStopTimer) { clearTimeout(magCalState.autoStopTimer); magCalState.autoStopTimer = null; }
            if (magCalState.rafId) { cancelAnimationFrame(magCalState.rafId); magCalState.rafId = null; }

            // --- Least-squares ellipsoid fit (Merayo 2000 closed-form) ---
            // Previous heuristic: bias = midpoint of axis range, scale = 1/halfRange.
            // That works ONLY when the figure-8 swept all axes symmetrically. In
            // practice a phone-flat 8-pattern gives full coverage on X,Y but little
            // on Z, so the midpoint (max+min)/2 is heavily skewed by the very thin
            // Z range. The Merayo estimator fits the ellipsoid:
            //     ||B_i||² ≈ 2 B_i · c + k
            // which linearises to a 3×3 least-squares system:
            //     M · c = v ;  M = Σ (B_i B_i^T) ,  v = ½ Σ (||B_i||² · B_i)
            // Solved by Cramer's rule on the 3×3 matrix (no SVD/Jacobi needed).
            //
            // For rod/sparse cases the system is regularised by a small diagonal
            // term borrowing the running axis-wise min/max so an under-covered axis
            // collapses the bias toward the historic range midpoint rather than NaN.
            const coverage = coverageScore();
            if (coverage > 0.15 && magCalState.sampleCount >= 30) {
                // Compute matrix M and vector v from the captured samples.
                let sumXX=0, sumYY=0, sumZZ=0, sumXY=0, sumXZ=0, sumYZ=0;
                let vX=0, vY=0, vZ=0;
                const N = magCalState.sampleCount;
                for (let i = 0; i < N; i++) {
                    const idx = i * 3;
                    const x = magCalState.samples[idx];
                    const y = magCalState.samples[idx + 1];
                    const z = magCalState.samples[idx + 2];
                    const norm2 = x*x + y*y + z*z;
                    sumXX += x*x; sumYY += y*y; sumZZ += z*z;
                    sumXY += x*y; sumXZ += x*z; sumYZ += y*z;
                    vX  += 0.5 * norm2 * x;
                    vY  += 0.5 * norm2 * y;
                    vZ  += 0.5 * norm2 * z;
                }
                // Regularise — adds a tiny ridge so degenerate axes (e.g. flat Z)
                // don't zero out the determinant. The ridge is sized to a tiny
                // fraction of the diagonal so it's negligible when the sweep was full.
                const ridge = Math.max(sumXX, sumYY, sumZZ) * 1e-6;
                const Mxx = sumXX/N + ridge, Myy = sumYY/N + ridge, Mzz = sumZZ/N + ridge;
                const Mxy = sumXY/N, Mxz = sumXZ/N, Myz = sumYZ/N;
                const bvX = vX/N, bvY = vY/N, bvZ = vZ/N;
                // Cofactor expansion for det(M) → inverse via adjugate / det.
                const det = Mxx*(Myy*Mzz - Myz*Myz)
                          - Mxy*(Mxy*Mzz - Myz*Mxz)
                          + Mxz*(Mxy*Myz - Myy*Mxz);
                let biasX, biasY, biasZ, usedFit = false;
                if (Math.abs(det) > 1e-9) {
                    // Adjugate / det = inverse. Multiply inverse by v to get bias.
                    const invDet = 1 / det;
                    const A11 =  (Myy*Mzz - Myz*Myz) * invDet;
                    const A12 = -(Mxy*Mzz - Mxz*Myz) * invDet;
                    const A13 =  (Mxy*Myz - Mxz*Myy) * invDet;
                    const A22 =  (Mxx*Mzz - Mxz*Mxz) * invDet;
                    const A23 = -(Mxx*Myz - Mxy*Mxz) * invDet;
                    const A33 =  (Mxx*Myy - Mxy*Mxy) * invDet;
                    biasX = A11*bvX + A12*bvY + A13*bvZ;
                    biasY = A12*bvX + A22*bvY + A23*bvZ;
                    biasZ = A13*bvX + A23*bvY + A33*bvZ;
                    usedFit = true;
                }
                // Always keep a safe midpoint fallback per axis if the fit blew up.
                let fitOk = usedFit;
                for (let i = 0; i < 3; i++) {
                    if (!fitOk || !isFinite([biasX,biasY,biasZ][i])) {
                        if (fitOk) { fitOk = false; }
                        magCalState.bias[i] = (magCalState.max[i] + magCalState.min[i]) / 2;
                    }
                }
                if (usedFit && fitOk) { magCalState.bias[0] = biasX; magCalState.bias[1] = biasY; magCalState.bias[2] = biasZ; }
                // Per-axis soft-iron scale: corrected-X std / reference scale.
                // Sample variance of each axis post-bias removal is the spread
                // the actual |B| sweep produced; we normalise the smallest-variance
                // axis (the weakest, e.g. Z on a flat 8) to match the strongest one
                // and then both to the reference |B|. This de-skews partial coverage.
                let varX=0, varY=0, varZ=0;
                for (let i = 0; i < N; i++) {
                    const idx = i * 3;
                    const cx = magCalState.samples[idx]     - magCalState.bias[0];
                    const cy = magCalState.samples[idx + 1] - magCalState.bias[1];
                    const cz = magCalState.samples[idx + 2] - magCalState.bias[2];
                    varX += cx*cx; varY += cy*cy; varZ += cz*cz;
                }
                varX = Math.sqrt(varX/N); varY = Math.sqrt(varY/N); varZ = Math.sqrt(varZ/N);
                // Reference |B| — derived from mean corrected magnitude.
                let meanCorrMag = 0;
                for (let i = 0; i < N; i++) {
                    const idx = i * 3;
                    const cx = magCalState.samples[idx]     - magCalState.bias[0];
                    const cy = magCalState.samples[idx + 1] - magCalState.bias[1];
                    const cz = magCalState.samples[idx + 2] - magCalState.bias[2];
                    meanCorrMag += Math.sqrt(cx*cx + cy*cy + cz*cz);
                }
                meanCorrMag /= N;
                // Per-axis scale = (mean |B|) / (3 × std-of-axis); the factor 3
                // arrives because variance over each axis of a sphere = (mean|B|)²/3.
                const denom = (x) => x > 1e-3 ? x : 1;
                magCalState.scale[0] = meanCorrMag / (Math.sqrt(3) * denom(varX));
                magCalState.scale[1] = meanCorrMag / (Math.sqrt(3) * denom(varY));
                magCalState.scale[2] = meanCorrMag / (Math.sqrt(3) * denom(varZ));
                // Sanity: average field magnitude should fall within plausible geo range.
                // If not (e.g. user was near a magnet), reject the calibration.
                let valid = true;
                if (magCalState.magSensor !== undefined || magCalState.samples[0] !== 0 || magCalState.samples[1] !== 0 || magCalState.samples[2] !== 0) {
                    // Compute post-calibration |B| for a few samples — if outside [REF_B_MIN, REF_B_MAX] reject.
                    let sumB = 0, cnt = 0;
                    for (let i = 0; i < Math.min(magCalState.sampleCount, 100); i++) {
                        const idx = i * 3;
                        const x = (magCalState.samples[idx]     - magCalState.bias[0]) * magCalState.scale[0];
                        const y = (magCalState.samples[idx + 1] - magCalState.bias[1]) * magCalState.scale[1];
                        const z = (magCalState.samples[idx + 2] - magCalState.bias[2]) * magCalState.scale[2];
                        sumB += Math.sqrt(x*x + y*y + z*z); cnt++;
                    }
                    const avgB = cnt > 0 ? sumB / cnt : 0;
                    if (avgB < REF_B_MIN || avgB > REF_B_MAX) {
                        console.warn('MagCal rejected: avg |B|=' + avgB.toFixed(1) + ' µT outside plausible range');
                        valid = false;
                    }
                }
                if (valid) {
                    magCalState.quality = Math.min(1, coverage);
                    magCalState.timestamp = Date.now();
                    saveMagCalibration();
                    syncCalToFuser();
                    console.info('MagCal saved: bias=(' + magCalState.bias.map(v => v.toFixed(1)).join(',') + ') scale=(' + magCalState.scale.map(v => v.toFixed(2)).join(',') + ') quality=' + (coverage*100).toFixed(0) + '%');
                } else {
                    magCalState.quality = 0;
                    updateMagCalStatusSpan('REJECTED — magnetic interference');
                }
            } else {
                console.warn('MagCal capture too sparse: ' + magCalState.sampleCount + ' samples, coverage=' + (coverage*100).toFixed(0) + '%');
                magCalState.quality = 0;
                updateMagCalStatusSpan('CAPTURE TOO SHORT');
            }
            updateMagCalUI();
            drawMagCalCanvas();
        }
        function updateMagCalStatusSpan(text) {
            const wrap = document.getElementById('magcal-status');
            if (!wrap) return;
            const span = wrap.querySelector('span');
            if (span) span.textContent = text;
        }

