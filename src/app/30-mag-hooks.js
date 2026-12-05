        // --- MAGNETOMETER HOOKS (calibrated) ---
        // Two parallel sensor sources feed `state.rawSensorHeading`:
        //   (1) Live raw Magnetometer Sensor API —preferred. We see the raw
        //       body-frame B vector and can apply the FULL hard/soft-iron
        //       calibration transform `B' = (B - bias) * scale` BEFORE deriving
        //       a heading via yaw-plane atan2. This is the only way the 8-pattern
        //       calibration actually does anything useful.
        //   (2) deviceorientation (webkitCompassHeading / alpha) — fallback.
        //       The OS has already collapsed B to a heading; we cannot un-mix the
        //       axes, so we can only apply a *residual scalar offset* in the
        //       heading domain. That residual is learned online by MagHeadingFuser
        //       from GNSS sync points; the calibration we stored still helps the
        //       OS-side (on iOS webkitCompassHeading already consumes the saved
        //       gestural cal), but the explicit bias/scale array is only used by
        //       path (1).
        //
        // When calibration is neutral (quality=0, bias=0, scale=1) every path
        // degenerates to identity, so this costs zero performance and zero
        // accuracy regression until the user runs the 8-pattern flow.
        let hasAbsoluteOrientation = false;
        let rawMagHeading = null;        // heading from path (1), null until rawSensor fires
        let rawMagListener = null;        // live Magnetometer instance
        const _RAD2DEG = 180 / Math.PI;
        const _DEG2RAD = Math.PI / 180;

        // Cached attitude (degrees) updated from deviceorientation. Used by the
        // calibrated magnetometer path to tilt-compensate B before deriving yaw.
        let _tiltPitchDeg = 0, _tiltRollDeg = 0, _tiltAt = 0;

        // Apply full hard/soft-iron correction to a raw (x,y,z) magnetic-flux
        // sample and derive a yaw-plane heading (degrees, 0=N). Returns null when
        // the sample is degenerate (zero vector, NaN, or no horizontal component).
        //
        // Tilt-compensation: when pitch/roll have been refreshed recently (<2 s),
        // the body-frame B vector is rotated into the world frame before atan2 —
        // this preserves heading accuracy when the phone is held in a tilted mount
        // (e.g. dashboard dock), where the raw XY projection alone would be off by
        // 20-40°. Without tilt compensation the user observes "moving sideways" even
        // after a clean calibration, because the OS we'd compare against (iOS tilt
        // path) is already tilt-corrected.
        function calibratedHeadingFromB(bx, by, bz) {
            // Identity short-circuit: skip math entirely when the calibration is neutral.
            if (magCalState.quality === 0) return null;
            if (isNaN(bx) || isNaN(by) || isNaN(bz)) return null;
            // Hard-iron + soft-iron correction in body frame.
            let cx = (bx - magCalState.bias[0]) * magCalState.scale[0];
            let cy = (by - magCalState.bias[1]) * magCalState.scale[1];
            let cz = (bz - magCalState.bias[2]) * magCalState.scale[2];

            // Tilt compensate (Android SensorManager.getRotationMatrix recipe).
            // Rotate body→world by inverse pitch then inverse roll.
            const tiltFresh = (Date.now() - _tiltAt) < 2000;
            if (tiltFresh && (_tiltPitchDeg !== 0 || _tiltRollDeg !== 0)) {
                const p = _tiltPitchDeg * _DEG2RAD;
                const r = _tiltRollDeg  * _DEG2RAD;
                const cp = Math.cos(p), sp = Math.sin(p);
                const cr = Math.cos(r), sr = Math.sin(r);
                // R = R_y(pitch) · R_x(roll) — rotates body-frame B to world-frame.
                // World-frame components of B (X=East-ish, Y=North-ish, Z=Up).
                const wx =  cp * cx           + sr * sp * cy  + cr * sp * cz;
                const wy =  cr * cy           - sr * cz;
                cx = wx; cy = wy;              // cz dropped — only yaw matters
            }

            // Horizontal magnitude sanity — if the user is nearly vertical, the
            // B-vector points down and yaw heading is meaningless. Reject those.
            // PERF-12: compare squared magnitudes — `hMagSq < 25` is identical to
            // `Math.sqrt(hMagSq) < 5` for non-negative magnitudes but saves one
            // transcendental call on the 30 Hz magnetometer fast path.
            const hMagSq = cx * cx + cy * cy;
            if (hMagSq < 25) return null;      // < 5 µT horizontal (squared compare) — phone tipped
            // Vehicle-frame convention: heading 0 = magnetic north (By pointing up).
            // atan2(-Hx, -Hy) mirrors the WMM phone-frame convention used by
            // webkitCompassHeading (consistent with 360 - e.alpha below).
            let h = Math.atan2(-cx, -cy) * _RAD2DEG;
            if (h < 0) h += 360;
            return h;
        }

        // Apply residual scalar correction to an OS-derived heading (path 2).
        // We cannot decompose the OS heading back to B-vectors — but the
        // hard-iron bias has an equivalent scalar heading offset: the bias
        // X/Y components represent the magnetic distortion direction in the
        // horizontal plane. When the raw Magnetometer API is unavailable, we
        // apply this as a scalar correction to the OS-provided heading so the
        // figure-8 calibration still improves tracking-card accuracy.
        // Returns the calibrated heading.
        // PERF (OPT-1.4.1): bias constants cache — the hard-iron bias only changes when
        // the user re-runs the 8-pattern calibration, but applyCalOffset ran
        // sqrt + atan2 on EVERY deviceorientation / deviceorientationabsolute event
        // (~60-120 Hz on iOS). Keyed on the bias components; recomputed only when
        // they change. `_calBiasMagSq < 1` is exactly equivalent to the old
        // `Math.sqrt(...) < 1` (both non-negative), so behaviour is unchanged.
        let _calBiasBx = null, _calBiasBy = null, _calBiasMagSq = 0, _calBiasAngleDeg = 0;
        function applyCalOffset(alphaOrHeading) {
            if (magCalState.quality === 0) return alphaOrHeading;
            if (rawMagHeading !== null) return alphaOrHeading; // raw-path already calibrated
            const bx = magCalState.bias[0], by = magCalState.bias[1];
            if (bx !== _calBiasBx || by !== _calBiasBy) {
                _calBiasBx = bx; _calBiasBy = by;
                _calBiasMagSq = bx * bx + by * by;
                _calBiasAngleDeg = (_calBiasMagSq >= 1) ? Math.atan2(bx, by) * _RAD2DEG : 0;
            }
            if (_calBiasMagSq < 1) return alphaOrHeading; // bias too weak
            // bias angle in the body frame — the heading correction is the
            // negative of this angle (we remove the distortion, not add it)
            return (alphaOrHeading - _calBiasAngleDeg + 720) % 360;
        }

        // Forward raw-bias calibration offset to MagHeadingFuser.applyOffset
        // equivalent so the fuser doesn't double-learn what we've already removed.
        // Called once when calibration changes (not per-frame).
        function syncCalToFuser() {
            if (magCalState.quality === 0 || magCalState.quality == null) return;
            if (rawMagHeading !== null) return; // raw-path handles calibration directly
            const bx = magCalState.bias[0], by = magCalState.bias[1];
            const bMag = Math.sqrt(bx * bx + by * by);
            if (bMag < 1) return;
            const offset = Math.atan2(bx, by) * _RAD2DEG;
            MagHeadingFuser.offset = (-offset + 360) % 360;
            MagHeadingFuser.offsetConfidence = magCalState.quality;
            MagHeadingFuser.lastSyncAt = Date.now();
        }

        function handleOrientationUpdate(alphaOrHeading) {
            // Reject NaN / non-finite values — a buggy sensor producing NaN would
            // otherwise propagate through the EMA chain and corrupt liveMagHeading,
            // freezing the Aero HUD compass ring until the next page reload.
            if (!isFinite(alphaOrHeading)) return;
            // Quality-of-life: skip absurd spikes (sensor glitch) before they pollute EMA.
            // 1500°/s = a 4 RPM rotation, which exceeds any hand motion during driving.
            const now = performance.now();
            if (state._lastSampleAt && state._lastSampleHeading !== undefined) {
                const dt = (now - state._lastSampleAt) / 1000;
                if (dt > 0 && dt < 0.5) {
                    let diff = alphaOrHeading - state._lastSampleHeading;
                    if (diff > 180) diff -= 360;
                    if (diff < -180) diff += 360;
                    const rate = Math.abs(diff) / dt;
                    if (rate > 1500) {
                        // Glitch — drop sample.
                        return;
                    }
                }
            }
            state._lastSampleAt = now;
            state._lastSampleHeading = alphaOrHeading;
            state.rawSensorHeading = alphaOrHeading;
        }

        // ---- PATH 1: raw Magnetometer Sensor API (preferred) ----
        // When available, we see (Bx, By, Bz) in body frame and can apply the
        // *full* calibration transform BEFORE deriving heading. This is the
        // path the 8-pattern UI was designed to feed; it was previously orphaned.
        (function startRawMagListener() {
            if (!('Magnetometer' in window)) return;
            try {
                const sensor = new Magnetometer({ frequency: 30 });
                sensor.addEventListener('reading', () => {
                    const h = calibratedHeadingFromB(sensor.x, sensor.y, sensor.z);
                    if (h === null) return;
                    rawMagHeading = h;
                    window.__METEO_CORE_STATE.rawMagHeading = h;
                    window.__METEO_CORE_STATE.rawMagAt = Date.now();
                    // Prefer the fully-calibrated raw-B heading over the OS
                    // deviceorientation heading when both are present.
                    handleOrientationUpdate(h);
                });
                sensor.addEventListener('error', () => { /* permission denied / unavailable */ });
                sensor.start();
                rawMagListener = sensor;
            } catch(e) { console.warn('Raw Magnetometer unavailable; falling back to deviceorientation-only path.', e); }
        })();

        // ---- PATH 2: deviceorientation (fallback / complement) ----
        // Tilt telemetry refresh — feeds calibrated magnetometer's tilt-compensator.
        // We attach this once and let it always run (independent of which path is
        // producing headings); beta/gamma accuracy doesn't depend on whether the
        // OS is collapsing alpha into a heading.
        window.addEventListener('deviceorientationabsolute', (e) => {
            if (e.beta !== null && e.gamma !== null) {
                _tiltPitchDeg = e.beta;
                _tiltRollDeg  = e.gamma;
                _tiltAt = Date.now();
            }
            // Skip heading when raw-Magnetometer path is producing calibrated headings
            if (rawMagHeading !== null) return;
            if (e.alpha !== null) { hasAbsoluteOrientation = true; handleOrientationUpdate(applyCalOffset(360 - e.alpha)); }
        });

        window.addEventListener('deviceorientation', (e) => {
            // Tilt is always refreshed (cheap, and needed by raw-mag path).
            if (e.beta !== null && e.gamma !== null) {
                _tiltPitchDeg = e.beta;
                _tiltRollDeg  = e.gamma;
                _tiltAt = Date.now();
            }
            // Age out raw-mag when sensor stops firing (>3s stale). Decay happens
            // here inside the event handler rather than in setInterval to avoid
            // a TOCTOU race: the interval clearing rawMagHeading between the raw
            // sensor reading and this deviceorientation event would let an
            // uncalibrated reading through.
            if (rawMagHeading !== null && Date.now() - (window.__METEO_CORE_STATE.rawMagAt || 0) > 3000) {
                rawMagHeading = null;
            }
            // Skip heading when raw-Magnetometer path is already producing
            // calibrated headings — would double-feed the EMA and dilute the
            // calibration effect.
            if (rawMagHeading !== null) return;
            if (e.webkitCompassHeading != null) {
                handleOrientationUpdate(applyCalOffset(e.webkitCompassHeading));
            } else if (!hasAbsoluteOrientation && e.absolute && e.alpha !== null) {
                handleOrientationUpdate(applyCalOffset(360 - e.alpha));
            }
        });

        // Age out raw-mag fallback when the sensor stops firing (background tab,
        // permission revoked, hardware fault) — now handled inside the
        // 'deviceorientation' listener itself (see rawMagHeading decay check
        // at the top of the handler). No separate setInterval needed.

