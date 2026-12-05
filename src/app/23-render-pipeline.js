        // --- RENDER PIPELINE ---
        function triggerRenderPipeline() {
            if (!state.renderPending) { state.renderPending = true; requestAnimationFrame(executeRenderPipeline); }
        }

        function executeRenderPipeline() {
            state.renderPending = false;
            if (state.rawSensorHeading !== null) {
                if (state.sensorHeading === null) {
                    state.sensorHeading = state.rawSensorHeading;
                } else {
                    let diff = state.rawSensorHeading - state.sensorHeading;
                    if (diff > 180) diff -= 360;
                    if (diff < -180) diff += 360;
                    state.sensorHeading = (state.sensorHeading + diff * 0.75 + 360) % 360;
                }
                if (Math.abs(state.sensorHeading - state.lastHeading) >= 0.5) state.renderHeading = state.sensorHeading;
                state.rawSensorHeading = null;
                // Push live heading to Aero HUD at sensor rate — zero-frame latency,
                // offset-corrected. The Aero EMA runs over this high-rate stream
                // instead of the 1 Hz fusedHeading, eliminating all jitter.
                window.__METEO_CORE_STATE.liveMagHeading = MagHeadingFuser.applyOffset(state.sensorHeading);
            }
            if (state.renderSpeed !== null) {
                const spd3 = String(state.renderSpeed).padStart(3, '0');
                updateText(DOM.liveSpeed, spd3);
                if (state.renderSpeed > state.maxSpeed && state.renderSpeed < 350 && Number.isFinite(state.renderAccuracy) && state.renderAccuracy <= 25) {
                    state.maxSpeed = state.renderSpeed; updateText(DOM.maxSpeed, String(state.maxSpeed).padStart(3, '0'));
                }
                state.renderSpeed = null;
            }
            if (state.renderAccText !== null && DOM.accUi) {
                if (DOM.accText) updateHTML(DOM.accText, state.renderAccText);
                updateClass(DOM.accUi, state.renderAccClass);
                state.renderAccText = null;
            }
            if (state.renderHeading !== null) {
                const heading = state.renderHeading;
let delta = heading - state.lastHeading;
                if (delta > 180) delta -= 360;
                if (delta < -180) delta += 360;
                state.cumulativeHeading += delta;
                state.lastHeading = heading;
                state.renderHeading = null;
            }
        }

