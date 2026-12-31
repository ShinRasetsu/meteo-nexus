// --- ACTIVE AERO TELEMETRY EXTENSION ---
// UNCHANGED — reads __METEO_CORE_STATE only, picks up ensemble wind automatically.
(function initActiveAeroTelemetry() {
    if (window.__aeroMounted) return;
    window.__aeroMounted = true;

    const st = window.__METEO_CORE_STATE;
    st.quaternionActive = false;
    st.deviceHeading    = null;
    st.pitch            = 0;
    st.roll             = 0;

    function computeRobustHeading(alpha, beta, gamma) {
        const rad = Math.PI / 180;
        const a = alpha * rad, b = beta * rad, g = gamma * rad;
        const cA = Math.cos(a), sA = Math.sin(a);
        const cB = Math.cos(b);
        const cG = Math.cos(g), sG = Math.sin(g);
        const yX = -sA * cB, yY = cA * cB;
        const zX = -cA * sG - sA * Math.sin(b) * cG;
        const zY = -sA * sG + cA * Math.sin(b) * cG;
        const wY = Math.abs(Math.cos(b)), wZ = Math.abs(Math.sin(b));
        const dirX = yX * wY + zX * wZ, dirY = yY * wY + zY * wZ;
        let heading = Math.atan2(dirX, dirY) * (180 / Math.PI);
        if (heading < 0) heading += 360;
        return heading;
    }

    (async function () {
        if (!('AbsoluteOrientationSensor' in window)) return;
        try {
            const perms = await Promise.all([
                navigator.permissions.query({ name: 'accelerometer' }),
                navigator.permissions.query({ name: 'magnetometer' }),
                navigator.permissions.query({ name: 'gyroscope' })
            ]);
            if (perms.every(p => p.state !== 'denied')) {
                const sensor = new AbsoluteOrientationSensor({ frequency: 60 });
                sensor.addEventListener('reading', () => {
                    // 1.17.13 (perf sweep): deviceHeading is only consumed when
                    // BOTH liveMagHeading and fusedHeading are null (boot race).
                    // Stop the 60 Hz fused hardware stream once either exists -
                    // it previously ran for the whole session on battery.
                    if (st.liveMagHeading !== null || st.fusedHeading !== null) { sensor.stop(); return; }
                    st.quaternionActive = true;
                    const q = sensor.quaternion;
                    const vx = -2 * (q[0] * q[2] + q[3] * q[1]);
                    const vy =  2 * (q[3] * q[0] - q[1] * q[2]);
                    let heading = Math.atan2(vx, vy) * (180 / Math.PI);
                    st.deviceHeading = (heading + 360) % 360;
                });
                sensor.start();
            }
        } catch (e) { console.warn('AeroHUD: AbsoluteOrientationSensor unavailable:', e); }
    })();

    // PITCH/ROLL BLOCK — the roll/pitch math was dead: st.roll/st.pitch have
    // ZERO consumers anywhere in the app (the real tilt-compensation reads
    // _tiltPitchDeg/_tiltRollDeg from the main module's deviceorientation path,
    // a completely independent channel). At 30-60 Hz this was ~5 transcendental
    // calls per sensor event, 100% wasted. The null-check gate is kept as a
    // no-op so event handling is unchanged. Re-add the trig if a roll/pitch
    // consumer ever appears (the fields stay pre-declared for API-shape
    // stability).
    function aeroApplyTilt(e) {
        if (e.beta !== null && e.gamma !== null) { /* roll/pitch deliberately not computed — no consumers */ }
    }

    window.addEventListener('deviceorientation', (e) => {
        // Fallback heading ONLY when the main pipeline is silent.
        if (st.fusedHeading === null) {
            if (e.webkitCompassHeading != null) st.deviceHeading = e.webkitCompassHeading;
            else if (e.absolute && e.alpha !== null && e.beta !== null && e.gamma !== null && !st.quaternionActive) st.deviceHeading = computeRobustHeading(e.alpha, e.beta, e.gamma);
        }
        aeroApplyTilt(e);
    });

    window.addEventListener('deviceorientationabsolute', (e) => {
        if (st.fusedHeading === null && e.alpha !== null && !st.quaternionActive) {
            st.deviceHeading = computeRobustHeading(e.alpha, e.beta ?? 0, e.gamma ?? 0);
        }
        aeroApplyTilt(e);
    });

    function mountActiveAeroUI() {
        // Use requestAnimationFrame to ensure DOM is fully settled after hydration
        requestAnimationFrame(() => {
            // Explicit anchor: the main layout grid. The old class heuristic
            // (first .grid with grid-cols-* + gap) matched the Pit Stop modal's
            // "grid grid-cols-2 gap-2" Fuels row and mounted the HUD card inside
            // the hidden modal.
            const targetGrid = document.getElementById('main-grid');
            if (!targetGrid) {
                console.warn('[AeroHUD] No #main-grid container found — radar card not mounted');
                return;
            }
            // Belt-and-braces: never mount into a hidden ancestor (the old class
            // heuristic silently mounted the card inside the display:none Pit Stop
            // modal). A hidden target means the anchor regressed — fail loudly.
            if (targetGrid.closest('.hidden')) {
                console.error('[AeroHUD] #main-grid is inside a hidden container — refusing to mount radar card inside the Pit Stop modal');
                return;
            }

            const aeroContainer = document.createElement('div');
            aeroContainer.id = 'aero-vector-card';
            // NOTE: main-grid is grid-cols-1 since the U2-MERGE — a col-span-12
            // child here would create 11 implicit auto columns and squeeze the
            // merged card's 1fr track (the desktop width-imbalance bug).
            aeroContainer.className = "w-full mt-2";

            const radarCard = document.createElement('div');
            radarCard.id = 'aero-radar-card';
            radarCard.className = "bg-surface-900 border-4 border-surface-800 rounded-2xl p-4 flex flex-col justify-center items-center relative overflow-hidden min-h-[220px] transition-all duration-300";
            radarCard.innerHTML = `
                <div class="absolute top-3 left-4 flex justify-between items-start w-[calc(100%-2rem)] z-30 pointer-events-none">
                    <div class="flex flex-col">
                        <span class="text-sm font-bold tracking-widest uppercase text-brand-teal"><i class="fa-solid fa-jet-fighter mr-2"></i> Aero-Vector HUD</span>
                        <div class="flex items-center gap-1.5 mt-1">
                            <i id="ui-radar-wxm-icon" class="fa-solid fa-circle-notch fa-spin text-sm text-gray-400" title="weather code"></i>
                            <span id="ui-radar-wxm-text" class="text-[10px] font-black uppercase tracking-widest text-gray-300">--</span>
                        </div>
                        <span id="ui-radar-gust" class="aero-focus-only text-[10px] font-black text-brand-red uppercase tracking-widest mt-1 opacity-0 transition-opacity drop-shadow-md">GUST WARNING</span>
                    </div>
                    <div class="flex items-start gap-4">
                        <button id="radar-expand-btn" class="tap-48 text-brand-teal hover:text-white transition-colors p-2 bg-surface-800 border-2 border-surface-700 rounded-lg flex items-center justify-center pointer-events-auto shadow-sm" aria-label="Expand Aero HUD">
                            <i class="fa-solid fa-expand text-base"></i>
                        </button>
                    </div>
                </div>

                <div id="aero-tape-hdg" class="aero-focus-only hidden w-full flex-col items-center pointer-events-none" style="margin-top:0.25rem">
                    <div id="ui-tape-hdg-num" class="font-mono text-lg font-black text-brand-teal tracking-widest drop-shadow-md">---°</div>
                    <div id="aero-tape-hdg-win" style="position:relative;width:100%;max-width:320px;height:2.25rem;overflow:hidden">
                        <div id="ui-tape-hdg-strip" class="tape-strip"></div>
                        <div class="tape-caret-down"></div>
                    </div>
                    <div id="ui-tape-steer" class="font-mono text-[11px] font-bold text-gray-300 tracking-widest" style="min-height:1rem"></div>
                </div>
                <div id="aero-dial-stage" class="w-full flex-1 flex items-center justify-center relative">
                <div id="radar-dial-scaler" class="relative w-32 h-32 transition-transform duration-500 ease-[cubic-bezier(0.34,1.56,0.64,1)] origin-center">
                    
                    <div id="ui-radar-ring" class="absolute inset-0 rounded-full border-[3px] border-surface-700/80 pointer-events-none shadow-[inset_0_0_15px_rgba(0,0,0,0.4)] z-10">
                        <div class="absolute -top-3 left-1/2 -translate-x-1/2 text-[8px] text-brand-red font-black bg-surface-900 px-1 rounded border border-surface-700">N</div>
                        <div class="absolute -bottom-3 left-1/2 -translate-x-1/2 text-[8px] text-gray-400 font-black bg-surface-900 px-1 rounded border border-surface-700">S</div>
                        <div class="absolute top-1/2 -left-3 -translate-y-1/2 text-[8px] text-gray-400 font-black bg-surface-900 py-0.5 rounded border border-surface-700">W</div>
                        <div class="absolute top-1/2 -right-3 -translate-y-1/2 text-[8px] text-gray-400 font-black bg-surface-900 py-0.5 rounded border border-surface-700">E</div>
                    </div>
                    <div class="absolute inset-0 flex flex-col items-center justify-center z-20 pointer-events-none">
                        <div class="w-0 h-0 border-l-[5px] border-r-[5px] border-b-[8px] border-transparent border-b-cyan-500 mb-1 drop-shadow-[0_0_10px_rgba(6,182,212,1)]"></div>
                        <div class="w-3 h-3 bg-cyan-500 rounded-full shadow-[0_0_10px_rgba(6,182,212,1)] border-2 border-surface-900"></div>
                    </div>
                    <div id="ui-radar-wind-ghost-3" class="absolute inset-0 transition-transform duration-1000 flex items-start justify-center z-10 pointer-events-none opacity-10">
                        <div class="flex flex-col items-center"><div class="w-[2px] h-6 bg-brand-blue -mt-[18px]"></div><div class="w-0 h-0 border-l-[3px] border-r-[3px] border-t-[5px] border-transparent border-t-brand-blue"></div></div>
                    </div>
                    <div id="ui-radar-wind-ghost-2" class="absolute inset-0 transition-transform duration-1000 flex items-start justify-center z-10 pointer-events-none opacity-20">
                        <div class="flex flex-col items-center"><div class="w-[2px] h-6 bg-brand-blue -mt-[18px]"></div><div class="w-0 h-0 border-l-[3px] border-r-[3px] border-t-[5px] border-transparent border-t-brand-blue"></div></div>
                    </div>
                    <div id="ui-radar-wind-ghost-1" class="absolute inset-0 transition-transform duration-1000 flex items-start justify-center z-10 pointer-events-none opacity-40">
                        <div class="flex flex-col items-center"><div class="w-[2px] h-6 bg-brand-blue -mt-[18px]"></div><div class="w-0 h-0 border-l-[3px] border-r-[3px] border-t-[5px] border-transparent border-t-brand-blue"></div></div>
                    </div>
                    <div id="ui-radar-wind-layer" class="absolute inset-0 flex items-start justify-center z-30 pointer-events-none">
                        <div class="flex flex-col items-center">
                            <i class="fa-solid fa-wind text-brand-blue text-xs -mt-6 mb-0.5 drop-shadow-[0_0_5px_rgba(59,130,246,0.8)]"></i>
                            <div class="w-[2px] h-4 bg-brand-blue shadow-[0_0_8px_rgba(59,130,246,1)]"></div>
                            <div class="w-0 h-0 border-l-[2px] border-r-[2px] border-t-[4px] border-transparent border-t-brand-blue"></div>
                        </div>
                    </div>
                    <div style="position:absolute;left:50%;top:63%;transform:translateX(-50%);text-align:center;z-index:20;pointer-events:none">
                        <div class="font-mono font-bold text-brand-blue uppercase" style="font-size:8px;letter-spacing:0.2em">WIND</div>
                        <div id="ui-radar-wind-speed" class="font-mono font-black text-brand-blue" style="font-size:16px;line-height:1.1;text-shadow:0 0 8px rgba(59,130,246,0.5)">--</div>
                        <div id="ui-tape-wind-unit" class="font-mono font-bold text-gray-400" style="font-size:7px;letter-spacing:0.1em">KM/H</div>
                    </div>
                </div>
                <!-- SPEED TAPE (stage-left edge) — readout stacked BELOW the
                     strip (not beside it): side-by-side boxes cost ~100px per
                     side and overlapped the compass on 390px screens. Stacked
                     costs 48px; the shrunk dial target clears it exactly. -->
                <div id="aero-tape-spd" class="aero-focus-only" style="position:absolute;left:-1rem;top:50%;transform:translateY(-50%);z-index:20;pointer-events:none;flex-direction:column;align-items:center;gap:4px">
                    <div style="position:relative;width:44px;height:180px;overflow:hidden">
                        <div id="ui-tape-spd-strip" class="tape-strip"></div>
                        <div class="tape-caret-right"></div>
                    </div>
                    <!-- 1.17.13 (a11y sweep): real button semantics - it was a click-only div. -->
                    <!-- 1.17.13 (a11y sweep): real button semantics - it was a click-only div.
                         No aria-label: the accessible name is the visible speed+unit text
                         (WCAG 2.5.3 label-in-name); title carries the hint. -->
                    <div id="ui-tape-spd-box" role="button" tabindex="0" title="Toggle km/h · knots" style="position:relative;width:56px;background:rgba(0,0,0,0.85);border:1px solid #3b82f6;border-radius:6px;text-align:center;padding:3px 0;cursor:pointer;pointer-events:auto">
                        <div id="ui-tape-spd-num" class="font-mono text-base font-black text-brand-blue" style="line-height:1.1">---</div>
                        <div id="ui-tape-spd-unit" class="font-mono font-bold text-gray-400" style="font-size:8px;letter-spacing:0.1em">KM/H</div>
                    </div>
                </div>
                <div id="aero-tape-alt" class="aero-focus-only" style="position:absolute;right:-1rem;top:50%;transform:translateY(-50%);z-index:20;pointer-events:none;flex-direction:column;align-items:center;gap:4px">
                    <div style="position:relative;width:44px;height:180px;overflow:hidden">
                        <div id="ui-tape-alt-strip" class="tape-strip"></div>
                        <div class="tape-caret-left"></div>
                    </div>
                    <div style="width:56px;background:rgba(0,0,0,0.85);border:1px solid #f59e0b;border-radius:6px;text-align:center;padding:3px 0">
                        <div id="ui-tape-alt-num" class="font-mono text-base font-black text-brand-orange" style="line-height:1.1">---</div>
                        <div class="font-mono font-bold text-gray-400" style="font-size:8px;letter-spacing:0.1em">ALT M</div>
                    </div>
                </div>
                </div>

                <div class="absolute bottom-4 left-4 right-4 flex justify-end items-end z-30 pointer-events-none">
                    <span id="ui-radar-visibility" class="aero-focus-only text-[9px] font-mono font-bold text-gray-400 uppercase tracking-widest mt-1 block opacity-0 transition-opacity">VIS 99 km</span>
                </div>
                <div id="aero-row-top" class="aero-focus-only hidden absolute left-4 right-4 top-20 flex-row justify-between gap-2 pointer-events-none">
                    <div id="aero-corner-tl" class="flex flex-col gap-2 w-40 md:w-44">
                        <div class="aero-chip bg-surface-800/80 border border-surface-700 rounded-lg px-2.5 py-2"><div class="text-[9px] text-gray-400 uppercase tracking-widest"><i class="fa-solid fa-gauge-high mr-1"></i>Pressure</div><div id="ui-radar-pressure" class="text-sm font-mono font-bold text-gray-300">-- hPa</div><div id="ui-radar-pressub" class="text-[10px] font-mono text-gray-400 leading-tight">--</div></div>
                        <div class="aero-chip bg-surface-800/80 border border-surface-700 rounded-lg px-2.5 py-2"><div class="text-[9px] text-gray-400 uppercase tracking-widest"><i class="fa-solid fa-droplet mr-1"></i>Humidity</div><div id="ui-radar-humidity" class="text-sm font-mono font-bold text-gray-300">--%</div><div id="ui-radar-dewpoint" class="text-[10px] font-mono text-gray-400 leading-tight">--</div></div>
                    </div>
                    <div id="aero-corner-tr" class="flex flex-col gap-2 w-40 md:w-44">
                        <div class="aero-chip bg-surface-800/80 border border-surface-700 rounded-lg px-2.5 py-2"><div class="text-[9px] text-gray-400 uppercase tracking-widest"><i class="fa-solid fa-temperature-half mr-1"></i>Temp</div><div id="ui-radar-temp" class="text-sm font-mono font-bold text-gray-300">--°</div><div id="ui-radar-feels" class="text-[10px] font-mono text-gray-400 leading-tight">--</div></div>
                        <div class="aero-chip bg-surface-800/80 border border-surface-700 rounded-lg px-2.5 py-2"><div class="text-[9px] text-gray-400 uppercase tracking-widest"><i class="fa-solid fa-wind mr-1"></i>Wind</div><div id="ui-radar-winddir" class="text-sm font-mono font-bold text-gray-300">--</div><div id="ui-radar-windgust" class="text-[10px] font-mono text-gray-400 leading-tight">--</div></div>
                    </div>
                </div>
                <div id="aero-row-bottom" class="aero-focus-only hidden absolute left-4 right-4 bottom-24 flex-row justify-between gap-2 pointer-events-none">
                    <div id="aero-corner-bl" class="flex flex-col gap-2 w-40 md:w-44">
                        <div class="aero-chip bg-surface-800/80 border border-surface-700 rounded-lg px-2.5 py-2"><div class="text-[9px] text-gray-400 uppercase tracking-widest"><i class="fa-solid fa-cloud mr-1"></i>Cloud</div><div id="ui-radar-cloud" class="text-sm font-mono font-bold text-gray-300">--%</div><div id="ui-radar-oktas" class="text-[10px] font-mono text-gray-400 leading-tight">--</div></div>
                        <div class="aero-chip bg-surface-800/80 border border-surface-700 rounded-lg px-2.5 py-2"><div class="text-[9px] text-gray-400 uppercase tracking-widest"><i class="fa-solid fa-eye mr-1"></i>Visibility</div><div id="ui-radar-vis2" class="text-sm font-mono font-bold text-gray-300">--</div></div>
                    </div>
                    <div id="aero-corner-br" class="flex flex-col gap-2 w-40 md:w-44">
                        <div class="aero-chip bg-surface-800/80 border border-surface-700 rounded-lg px-2.5 py-2"><div class="text-[9px] text-gray-400 uppercase tracking-widest"><i class="fa-solid fa-cloud-rain mr-1"></i>Rain</div><div id="ui-radar-rain" class="text-[11px] font-mono font-bold text-gray-400 leading-tight">---</div></div>
                        <div class="aero-chip bg-surface-800/80 border border-surface-700 rounded-lg px-2.5 py-2"><div class="text-[9px] text-gray-400 uppercase tracking-widest"><i class="fa-solid fa-sun mr-1"></i>Sun</div><div id="ui-radar-sun-a" class="text-[11px] font-mono font-bold text-brand-orange leading-tight">--</div><div id="ui-radar-sun-b" class="text-[11px] font-mono font-bold text-gray-400 leading-tight">--</div></div>
                    </div>
                </div>
            `;

            aeroContainer.appendChild(radarCard);
            targetGrid.appendChild(aeroContainer);

            const _el = {
                ring:         document.getElementById('ui-radar-ring'),
                wind:         document.getElementById('ui-radar-wind-layer'),
                windSpeed:    document.getElementById('ui-radar-wind-speed'),
                hdgStrip:     document.getElementById('ui-tape-hdg-strip'),
                hdgNum:       document.getElementById('ui-tape-hdg-num'),
                hdgWin:       document.getElementById('aero-tape-hdg-win'),
                spdStrip:     document.getElementById('ui-tape-spd-strip'),
                spdNum:       document.getElementById('ui-tape-spd-num'),
                spdUnit:      document.getElementById('ui-tape-spd-unit'),
                steer:        document.getElementById('ui-tape-steer'),
                altStrip:     document.getElementById('ui-tape-alt-strip'),
                altNum:       document.getElementById('ui-tape-alt-num'),
                gust:         document.getElementById('ui-radar-gust'),
                wxmIcon:      document.getElementById('ui-radar-wxm-icon'),
                wxmText:      document.getElementById('ui-radar-wxm-text'),
                visibility:   document.getElementById('ui-radar-visibility'),
                ghost: [
                    document.getElementById('ui-radar-wind-ghost-1'),
                    document.getElementById('ui-radar-wind-ghost-2'),
                    document.getElementById('ui-radar-wind-ghost-3')
                ],
                focusPressure: document.getElementById('ui-radar-pressure'),
                focusPressSub: document.getElementById('ui-radar-pressub'),
                focusHumidity: document.getElementById('ui-radar-humidity'),
                focusDewpoint: document.getElementById('ui-radar-dewpoint'),
                focusCloud: document.getElementById('ui-radar-cloud'),
                focusOktas: document.getElementById('ui-radar-oktas'),
                focusVis2: document.getElementById('ui-radar-vis2'),
                focusTemp: document.getElementById('ui-radar-temp'),
                focusFeels: document.getElementById('ui-radar-feels'),
                focusWindDir: document.getElementById('ui-radar-winddir'),
                focusWindGust: document.getElementById('ui-radar-windgust'),
                focusRain: document.getElementById('ui-radar-rain'),
                focusSunA: document.getElementById('ui-radar-sun-a'),
                focusSunB: document.getElementById('ui-radar-sun-b'),
                glanceRain: document.getElementById('hud-glance-rain'),
                glanceWind: document.getElementById('hud-glance-wind'),
                glanceVis:  document.getElementById('hud-glance-vis'),
                glanceTemp: document.getElementById('hud-glance-temp'),
                glanceTrend: document.getElementById('hud-glance-trend')
            };

            // AERO TAPES (Garmin G3X-style): heading tape above the dial,
            // speed/altitude vertical tapes at viewport edges flanking the
            // centred compass. Geometry: HDG window responsive; SPD/ALT tapes
            // fixed 44x180 real-px at the stage edges (stage is unscaled, so
            // tape px need no scale compensation). Vertical tapes run 0/low
            // at the BOTTOM (Garmin convention). Ticks/labels build ONCE at
            // mount; per-frame cost is one gated transform per strip.
            const HDG_PPD = 4, HDG_COPY = 1440;
            // Speed-tape unit configs. Knots shortens the domain (190 kt ≈
            // 352 km/h) so the tape keeps full travel; MIN -50 centres rest
            // in both units. Ticks/labels stay every 5/10 in the ACTIVE unit.
            const SPD_KMH = { min: -50, max: 350, ppd: 2 };
            const SPD_KT = { min: -50, max: 190, ppd: 2 };
            const spdCfg = () => ((window.__METEO_CORE_STATE.units === 'kt') ? SPD_KT : SPD_KMH);
            function buildSpdTape() {
                const cfg = spdCfg();
                const spd = document.getElementById('ui-tape-spd-strip');
                if (!spd) return;
                let s = '';
                for (let v = cfg.min; v <= cfg.max; v += 5) {
                    const y = (cfg.max - v) * cfg.ppd, maj = (v % 10 === 0);
                    // Dead band: below-zero speeds are impossible — tint
                    // them dark red so rest (0 centred) reads instantly.
                    const neg = (v < 0) ? ' tape-neg' : '';
                    s += `<div class="tape-tick${maj ? ' tape-major' : ''}${neg}" style="left:0;top:${y}px;width:${maj ? 16 : 10}px;height:2px"></div>`;
                    if (maj) s += `<div class="tape-vlabel${neg}" style="left:19px;top:${y - 7}px;font-size:10px">${v}</div>`;
                }
                spd.innerHTML = s;
                spd.style.height = ((cfg.max - cfg.min) * cfg.ppd) + 'px';
            }
            const ALT_PPD = 0.4, ALT_MIN = -500, ALT_MAX = 6000;
            const TAPE_WIN = 180, TAPE_CTR = 90; // vertical window px, matches template
            const HDG_CARDS = { 0: 'N', 90: 'E', 180: 'S', 270: 'W' };
            let hdgCtr = 150;
            const measureTapes = () => {
                // Event-time layout read (open/resize) — never per frame.
                if (_el.hdgWin && _el.hdgWin.clientWidth > 0) hdgCtr = _el.hdgWin.clientWidth / 2;
            };
            function buildTapeTicks() {
                const hdg = document.getElementById('ui-tape-hdg-strip');
                if (hdg) {
                    let s = '';
                    for (let c = 0; c < 3; c++) for (let d = 0; d < 360; d += 5) {
                        const x = (c * 360 + d) * HDG_PPD, maj = (d % 10 === 0);
                        s += `<div class="tape-tick${maj ? ' tape-major' : ''}" style="left:${x}px;top:${maj ? 20 : 26}px;width:2px;height:${maj ? 16 : 10}px"></div>`;
                        if (maj) {
                            // 2026-12-05 Aero detail pass: the old `d/10` label
                            // showed 170° as "17" beside a literal "S" — a
                            // cryptic mix of scales. Full 3-digit degrees read
                            // unambiguously at HDG_PPD=4 (40px/major, ~20px wide).
                            const lbl = HDG_CARDS[d] !== undefined ? HDG_CARDS[d] : String(d).padStart(3, '0');
                            s += `<div class="tape-label" style="left:${x}px;top:0;font-size:11px">${lbl}</div>`;
                        }
                    }
                    hdg.innerHTML = s;
                    hdg.style.width = (3 * 360 * HDG_PPD) + 'px';
                }
                buildSpdTape();
                const alt = document.getElementById('ui-tape-alt-strip');
                if (alt) {
                    let s = '';
                    for (let v = ALT_MIN; v <= ALT_MAX; v += 25) {
                        const y = (ALT_MAX - v) * ALT_PPD, maj = (v % 50 === 0);
                        s += `<div class="tape-tick${maj ? ' tape-major' : ''}" style="right:0;top:${y}px;width:${maj ? 16 : 10}px;height:2px"></div>`;
                        if (maj) s += `<div class="tape-vlabel" style="right:19px;top:${y - 7}px;font-size:10px">${v}</div>`;
                    }
                    alt.innerHTML = s;
                    alt.style.height = ((ALT_MAX - ALT_MIN) * ALT_PPD) + 'px';
                }
            }
            buildTapeTicks();
            // Resize re-measures the responsive heading window (measureTapes
            // keeps the last good centre when hidden — no forward reference
            // to isRadarFullscreen, which is declared below).
            window.addEventListener('resize', measureTapes);

            // Units toggle lives ON the speed-tape readout box (tap to flip
            // km/h ↔ kt, persisted). Only the tape + its caption follow; the
            // in-dial wind readout stays km/h always (helm decision) and the
            // tracking card stays km/h (driving view) — documented splits.
            const paintUnitCaptions = () => {
                if (_el.spdUnit) _el.spdUnit.textContent = (window.__METEO_CORE_STATE.units === 'kt') ? 'KT' : 'KM/H';
            };
            paintUnitCaptions();
            const spdBox = radarCard?.querySelector('#ui-tape-spd-box');
            const _toggleUnits = async () => {
                const nxt = (window.__METEO_CORE_STATE.units === 'kt') ? 'kmh' : 'kt';
                window.__METEO_CORE_STATE.units = nxt;
                try { await localforage.setItem('aero_units', nxt); }
                catch (e) { console.debug('[aero] units persist failed:', e && e.message); }
                paintUnitCaptions();
                buildSpdTape();
            };
            if (spdBox) {
                spdBox.addEventListener('click', _toggleUnits);
                // 1.17.13: keyboard path for the unit toggle (was click-only).
                spdBox.addEventListener('keydown', (e) => {
                    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); _toggleUnits(); }
                });
            }
            localforage.getItem('aero_units').then(v => {
                if (v !== 'kt' && v !== 'kmh') return;
                window.__METEO_CORE_STATE.units = v;
                paintUnitCaptions();
                buildSpdTape();
            }).catch(e => console.debug('[aero] units restore failed:', e && e.message));

            const expandBtn  = radarCard?.querySelector('#radar-expand-btn');
            const dialScaler = radarCard?.querySelector('#radar-dial-scaler');
            let isRadarFullscreen = false;
            // AERO fullscreen dial fit: the dial box is w-32 (128px), centred
            // by the flex-1 #aero-dial-stage while the corner rows pin to the
            // top/bottom bands. Transform scale does NOT affect layout, so
            // fitAeroDial pads the layout box by the bleed to stay honest.
            // Narrow (<768px): edge-anchored speed/alt tapes cost ~52px per
            // side, so the dial takes ~0.56 of the width to clear them with
            // gutters (390px: 218px dial ≈ heading-tape scale, 52px tapes +
            // ~30px gutters each side). Wide: absolute corner rows flank it —
            // target minDim*0.66 renders byte-identical to
            // the old formula (128 * 0.66/128 = 0.66).
            const fitAeroDial = () => {
                if (!isRadarFullscreen || !dialScaler) return;
                const W = window.innerWidth, H = window.innerHeight;
                const target = (W < 768)
                    ? Math.min(W * 0.56, H * 0.28)
                    : Math.min(W, H) * 0.66;
                dialScaler.style.transform = `scale(${target / 128})`;
                const bleed = Math.max(0, (target - 128) / 2);
                dialScaler.style.marginTop = (24 + bleed) + 'px';
                dialScaler.style.marginBottom = bleed + 'px';
            };
            // Rotation / orientation change while open re-fits (single mount,
            // single listener; no-op unless fullscreen).
            window.addEventListener('resize', fitAeroDial);
            if (expandBtn && radarCard) {
                expandBtn.addEventListener('click', () => {
                    isRadarFullscreen = !isRadarFullscreen;
                    // FIX: marker class on the container lets CSS exclude the
                    // Aero card from Local-Telemetry fullscreen (it is DOM-nested
                    // in main-grid but owns an independent focus mode).
                    aeroContainer.classList.toggle('aero-fullscreen', isRadarFullscreen);
                    if (isRadarFullscreen) {
                        radarCard.classList.add('fixed', 'inset-0', 'z-[9999]', 'h-[100dvh]', 'rounded-none', 'bg-surface-900/95', 'backdrop-blur-md');
                        radarCard.classList.remove('relative', 'rounded-2xl', 'min-h-[220px]', 'bg-surface-900', 'border-4');
                        fitAeroDial();
                        measureTapes();
                        expandBtn.innerHTML = '<i class="fa-solid fa-compress text-base"></i>';
                        // 1.17.13 (a11y sweep): expose the state, not just the glyph.
                        expandBtn.setAttribute('aria-expanded', 'true');
                        expandBtn.setAttribute('aria-label', 'Collapse Aero HUD');
                        document.body.classList.add('overflow-hidden');
                    } else {
                        radarCard.classList.remove('fixed', 'inset-0', 'z-[9999]', 'h-[100dvh]', 'rounded-none', 'bg-surface-900/95', 'backdrop-blur-md');
                        radarCard.classList.add('relative', 'rounded-2xl', 'min-h-[220px]', 'bg-surface-900', 'border-4');
                        dialScaler.style.transform = 'scale(1)';
                        dialScaler.style.marginTop = '';
                        dialScaler.style.marginBottom = '';
                        expandBtn.innerHTML = '<i class="fa-solid fa-expand text-base"></i>';
                        expandBtn.setAttribute('aria-expanded', 'false');
                        expandBtn.setAttribute('aria-label', 'Expand Aero HUD');
                        document.body.classList.remove('overflow-hidden');
                    }
                });
                // Escape + map drag auto-exit — focus stuck with body overflow-hidden
                // blocks scroll + hides glance strip. Map drag implies user wants to
                // navigate, not inspect diagnostics.
                const exitAeroFocus = () => {
                    if (!isRadarFullscreen) return;
                    isRadarFullscreen = false;
                    aeroContainer.classList.remove('aero-fullscreen');
                    radarCard.classList.remove('fixed', 'inset-0', 'z-[9999]', 'h-[100dvh]', 'rounded-none', 'bg-surface-900/95', 'backdrop-blur-md');
                    radarCard.classList.add('relative', 'rounded-2xl', 'min-h-[220px]', 'bg-surface-900', 'border-4');
                    dialScaler.style.transform = 'scale(1)';
                    dialScaler.style.marginTop = '';
                    dialScaler.style.marginBottom = '';
                    expandBtn.innerHTML = '<i class="fa-solid fa-expand text-base"></i>';
                    expandBtn.setAttribute('aria-expanded', 'false');
                    expandBtn.setAttribute('aria-label', 'Expand Aero HUD');
                    document.body.classList.remove('overflow-hidden');
                };
                document.addEventListener('keydown', (e) => { if (e.key === 'Escape') exitAeroFocus(); });
                // NOTE: the old `#hud-map` DOM 'dragstart' listener was dead —
                // Leaflet fires dragstart on the MAP object (L.Evented), not as
                // a DOM event, and the fullscreen overlay covers the map anyway.
                // Escape + the expand button remain the exit paths.
                // Expose for manual close from other focus toggles
                window.exitAeroFocus = exitAeroFocus;
            }

            // Pre-allocated ring buffer for wind trail — no GC on update
            const windHistory   = new Float32Array([-1, -1, -1]);
            let historyIdx      = 0;
            let lastHistoryTime = 0;

            // UI write-cache — prevents DOM thrash at 60fps
            const _uiCache = {
                windSpeed: '', gust: 'hidden',
                ringTrans: '',
                windTrans: '', head: '', cross: '',
                wxm: '', vis: '',
                glanceRain: '', glanceWind: '', glanceVis: '', glanceTemp: '', glanceTrend: '',
                // PERF-2: ghost trail transform cache. The windHistory ring buffer
                // only refreshes every 10 s, so for the 600 frames between
                // updates we were previously rebuilding identical `rotate(X.Ydeg)`
                // strings and forcing style recalc on the ghost elements 3 x per
                // frame — 180 wasted allocations + style writes per second
                // *forever*, and the writes also interrupted the ghosts' 1 s CSS
                // transition. The cache slots short-circuit the write when the
                // discretized angle string is unchanged.
                ghostTrans: ['', '', ''],
                // PERF-AERO-KEYS: numeric cache keys for the remaining transform /
                // innerHTML sites. The existing string-compare gates (`_uiCache.X !== str`)
                // skipped the DOM write but still built the template literal on every
                // frame — ~300 transient strings / sec during steady-state driving.
                // Following the altKey/wxmKey precedent (PERF-7 at index.html:5605),
                // these keys quantise the inputs BEFORE the template literal is
                // built; the string is only allocated when the rounded numeric
                // input actually changes. Each key is a single Number; comparing
                // two Numbers is one of the cheapest V8 operations (no hashing,
                // no flattening), and the keys are written back to _uiCache on miss.
                // Ring rotation is 0.1 deg resolution (already the displayed res).
                ringKey: -Infinity,
                // Wind-vector rotation, 0.1 deg resolution.
                windKey: -Infinity,
                // Heading/speed/altitude tape strip offsets (px-rounded) +
                // readout keys. Strips translate 1x/frame max; readouts build
                // only when the displayed integer changes.
                hdgX: -Infinity, hdgNumKey: -Infinity,
                spdY: -Infinity, spdNumKey: -Infinity,
                altY: -Infinity, altNumKey: -Infinity,
                steerKey: '',
                // Ghost trail rotation per slot, 0.1 deg resolution.
                ghostKey: [-Infinity, -Infinity, -Infinity],
                // PERF-AERO-KEYS-2: numeric pre-keys for the remaining text/HTML
                // sites that still built their display strings every frame before
                // comparing (wind speed, gust, visibility, glance strip x5, wxm
                // chip). Each key quantises the raw inputs to exactly
                // the displayed resolution, so the toFixed / template-literal
                // build only runs when the rendered text can actually change.
                // -Infinity seeds force a first-frame build for every site.
                wxmKeyHi: -Infinity, wxmKeyLo: -Infinity,
                wsKey: -Infinity,
                gustKey: -Infinity,
                visKey: -Infinity,
                glRainKey: -Infinity,
                glWindKey: -Infinity,
                glVisKey: -Infinity,
                glTempKey: -Infinity,
                glTrendKey: -Infinity,
                focusPressureKey: -Infinity,
                focusHumidityKey: -Infinity,
                focusDpInKey: -999999,
                focusCloudKey: -Infinity,
                focusVis2Key: -Infinity,
                focusTempKey: -Infinity,
                focusWindKey: -Infinity,
                focusRainKey: '',
                focusSunKey: ''
            };

            // Visual EMA state — ONLY values written to DOM transforms.
            // visualHeading   → compass ring  (TC=120ms)
            // visualWindAngle → wind vector   (TC=300ms)
            let visualHeading   = null;
            let visualWindAngle = null;
            let lastRenderTime  = performance.now();

            const getCardinalStr = getWindDirection;  // reuse module-level 16-point compass (avoids per-frame array alloc)

            // PHYSICS RENDER LOOP — 60fps, frame-rate-independent via dt
            // Visibility-gated: bails when the tab is hidden to save battery/CPU,
            // resumes on the next frame after the tab becomes visible again.
            let aeroRafScheduled = false;
            function renderAero() {
                if (document.visibilityState === 'hidden') {
                    aeroRafScheduled = false;
                    return;
                }
                const frameNow = performance.now();
                const dt = Math.min(frameNow - lastRenderTime, 100); // clamp: prevents explosion on tab resume
                lastRenderTime = frameNow;

                // FIX-1.4.1c (B-3): the ring guard ran AFTER the rAF was
                // re-scheduled — a failed mount (missing #main-grid) left a
                // no-op 60 fps loop spinning for the whole session. Guard first.
                // FIX: clear the latch on mount failure — otherwise the flag
                // stays true forever and the visibilitychange rescheduler
                // (if (!aeroRafScheduled)) never revives the HUD until reload.
                if (!_el.ring) { aeroRafScheduled = false; return; }
                requestAnimationFrame(renderAero);

                const now = Date.now();
                let activeHeading = 0;
                let headingValid  = false;
                let headingLinkedToMap = false;

                // (Altimeter header readout retired — altitude now lives on the
                // right vertical tape. The GNSS→topo fallback logic moved into
                // the altitude tape writer below.)

                // WIND SPEED — numeric pre-key: the toString build only runs when
                // the rounded value actually changes (fetch-rate, not frame-rate).
                if (_el.windSpeed) {
                    // Marine format: base speed with gust factor appended
                    // (9G15) when gusts exceed base by 5+. Wind readout is
                    // ALWAYS km/h (helm decision) — only the speed tape
                    // follows the knots toggle. Inline-styled span (not
                    // Tailwind) so a stale precompiled stylesheet can't eat
                    // the suffix.
                    const ws = (typeof st.windSpeed === 'number') ? Math.round(st.windSpeed) : null;
                    const gf = (typeof st.windGust === 'number') ? Math.round(st.windGust) : null;
                    const showG = (ws !== null && gf !== null && (gf - ws) >= 5);
                    const wKey = ws === null ? -1 : (ws + 1) * 100000 + (showG ? gf : 9999);
                    if (_uiCache.wsKey !== wKey) {
                        _uiCache.wsKey = wKey;
                        if (ws === null) { _el.windSpeed.textContent = '--'; _uiCache.windSpeed = '--'; }
                        else {
                            const wStr = showG
                                ? `${ws}<span style="font-size:0.55em;color:#ef4444">G${gf}</span>`
                                : String(ws);
                            _el.windSpeed.innerHTML = wStr;
                            _uiCache.windSpeed = wStr;
                        }
                    }
                }

                // GUST BOUNDARY — keyed on the rounded gust-delta; -1 encodes the
                // hidden state (gustDiff >= 5 implies round(diff) >= 5, no clash).
                if (_el.gust) {
                    let gustKey = -1;
                    if (st.windGust > 0) {
                        const gustDiff = st.windGust - st.windSpeed;
                        if (gustDiff >= 5) gustKey = Math.round(gustDiff);
                    }
                    if (_uiCache.gustKey !== gustKey) {
                        _uiCache.gustKey = gustKey;
                        if (gustKey >= 0) {
                            const gStr = `GUST +${gustKey}`;
                            _el.gust.classList.remove('opacity-0');
                            _el.gust.textContent = gStr;
                            _uiCache.gust = gStr;
                        } else {
                            _el.gust.classList.add('opacity-0');
                            _uiCache.gust = 'hidden';
                        }
                    }
                }

                // WEATHER NOW (observed) — chip rendered below the "Aero-Vector HUD" title.
                // Uses the OBSERVED current.weather_code from __METEO_CORE_STATE (set by
                // processTelemetryPayload), NOT the ensemble agreement forecast vote. This
                // keeps the Aero HUD in lockstep with the dashboard's RAIN NOW status —
                // the two displays must never disagree on whether it is precipitating now.
                if (_el.wxmIcon && _el.wxmText) {
                    const code = st.weatherCode;
                    // PERF-7: short-circuit the entire build when the inputs that
                    // feed the cache key haven't changed. The previous code built
                    // `wxmStr` (5+ template strings + icon lookup + .toFixed()
                    // calls) every frame at 60 Hz, only to throw it away via
                    // `_uiCache.wxm !== wxmStr`. During steady rain the build
                    // allocates ~7 transient strings per frame for nothing; the
                    // cache-check serie is the dominant cost, not the DOM write
                    // it guards. The key below lists every input that feeds the
                    // build (code, isDay, isRainingNow, precip, rain, showers,
                    // snowfall). Quantized to 0.1 mm so a 0.50 -> 0.51 mm drift
                    // doesn't thrash (the display only renders 1 decimal anyway).
                    // PERF-AERO-KEYS-2: the key is two Numbers now — the old
                    // '|'-joined 7-segment string rebuilt 5-6 strings per frame
                    // even in steady-state rain; Number compare is allocation-free.
                    // 0 = input missing; 1+ = present (quantised value + 1) so the
                    // missing-vs-0.0mm distinction survives the packing.
                    // FIX-1.4.1: the old single-Number packing was non-injective —
                    // pQ (round(precip*10)+1) is unbounded and its low digits
                    // carried into the isDay slot at 0.9 mm and the isRainingNow
                    // slot at 9.9 mm (e.g. isDay=1 + 0.9 mm collided with
                    // isDay=0 + 1.9 mm), leaving a stale wxm chip on digit-carry.
                    // Now each Q field owns a fixed 4-digit slot (clamped at 9999 =
                    // 999.9 mm, beyond any real hourly precipitation), disjoint
                    // from the code/flags digits:
                    //   wxmKeyHi = (code+1)*1e6 + isRainingNow*1e5 + (isDay===0)*1e4 + pQ
                    //   wxmKeyLo = rQ*1e8 + sQ*1e4 + nQ
                    // Max values 100,119,999 and ~1.0000e12 — far below 2^53.
                    const pQ = (typeof st.precipitation === 'number') ? Math.min(Math.round(st.precipitation * 10) + 1, 9999) : 0;
                    const rQ = (typeof st.rain       === 'number') ? Math.min(Math.round(st.rain       * 10) + 1, 9999) : 0;
                    const sQ = (typeof st.showers    === 'number') ? Math.min(Math.round(st.showers    * 10) + 1, 9999) : 0;
                    const nQ = (typeof st.snowfall   === 'number') ? Math.min(Math.round(st.snowfall   * 10) + 1, 9999) : 0;
                    const wxmKeyHi = ((typeof code === 'number' ? code : -1) + 1) * 1000000 +
                                     (st.isRainingNow ? 1 : 0) * 100000 +
                                     (st.isDay === 0 ? 1 : 0) * 10000 +
                                     pQ;
                    const wxmKeyLo = rQ * 100000000 + sQ * 10000 + nQ;
                    if (_uiCache.wxmKeyHi !== wxmKeyHi || _uiCache.wxmKeyLo !== wxmKeyLo) {
                        let wxmStr = '';
                        let wxmIconClass = 'fa-circle-notch fa-spin text-gray-400';
                        let wxmTextClass = 'text-gray-300';
                        if (typeof code === 'number') {
                            // Same icon mapping the dashboard uses, with night-code remap.
                            let icon = WMO_ICONS[code] || 'fa-cloud';
                            if (st.isDay === 0) icon = icon.replace('sun', 'moon');
                            // Prefer granular WMO_STATUS label (LIGHT DRIZZLE vs RAIN) when
                            // available, fallback to legacy WMO_CODES. Keeps glance distinct
                            // for 51 vs 63 at same 0.2 mm.
                            let label = (st.wmoDetail && st.wmoDetail.label) ? st.wmoDetail.label : (WMO_CODES[code] || `Code: ${code}`);
                            // Compose a single cached cache string: iconClass|textClass|label
                            // When precip is active, append the precip type in a compact
                            // "Rain 0.1mm" format so pilots can differentiate between
                            // steady frontal rain and convective showers without leaving
                            // the HUD. Falls back gracefully to the plain WMO label when
                            // the new fields haven't been fetched yet (old cache).
                            // 1.16.4: the older intensity append above was REMOVED —
                            // both blocks fired on the same build pass during active
                            // rain, printing the mm total twice ("... 0.3mm 0.3mm
                            // (R:0.2 S:0.1)"). This block already carries the total.
                            const prec = (st.precipitation !== null && typeof st.precipitation === 'number')
                                         ? st.precipitation : null;
                            if (st.precipitation !== null && st.isRainingNow) {
                                const pLabel = `${(prec !== null ? prec : 0).toFixed(1)}mm`;
                                let pType = '';
                                if (typeof st.rain === 'number' && st.rain >= 0.1) pType += `R:${st.rain.toFixed(1)} `;
                                if (typeof st.showers === 'number' && st.showers >= 0.1) pType += `S:${st.showers.toFixed(1)} `;
                                if (typeof st.snowfall === 'number' && st.snowfall >= 0.1) pType += `Sn:${st.snowfall.toFixed(1)}`;
                                label = pType ? `${label} ${pLabel} (${pType.trim()})` : `${label} ${pLabel}`;
                            }
                            if (st.isRainingNow) {
                                const tone = st.wmoDetail ? st.wmoDetail.tone : 'danger';
                                const isTraceHud = st.wmoDetail && st.wmoDetail.isTrace;
                                if (isTraceHud) { wxmIconClass = `${icon} text-brand-warning drop-shadow-md`; wxmTextClass = 'text-brand-warning'; }
                                else if (tone === 'warning') { wxmIconClass = `${icon} text-brand-warning drop-shadow-md`; wxmTextClass = 'text-brand-warning'; }
                                else { wxmIconClass = `${icon} text-brand-red drop-shadow-md`; wxmTextClass = 'text-brand-red'; }
                            } else {
                                wxmIconClass = `${icon} text-gray-300`;
                                wxmTextClass = 'text-gray-300';
                            }
                            wxmStr = `${wxmIconClass}\u0001${wxmTextClass}\u0001${label}`;
                        }
                        if (_uiCache.wxm !== wxmStr) {
                            _el.wxmIcon.className = `fa-solid ${wxmStr ? wxmStr.split('\u0001')[0] : 'fa-circle-notch fa-spin text-gray-400'}`;
                            _el.wxmText.className = `text-[10px] font-black uppercase tracking-widest ${wxmStr ? wxmStr.split('\u0001')[1] : 'text-gray-300'}`;
                            _el.wxmText.textContent = wxmStr ? wxmStr.split('\u0001')[2] : '--';
                            _uiCache.wxm = wxmStr;
                        }
                        _uiCache.wxmKeyHi = wxmKeyHi; _uiCache.wxmKeyLo = wxmKeyLo;
                    }
                }

                // VISIBILITY — single-line meter at the bottom-right of the HUD card.
                // Show as "VIS 10 km" etc. below 5 km turns the text yellow; below
                // 1 km turns red. Visibility in metres from Open-Meteo; convert to km
                // for scanability. The element starts opacity-0 and becomes visible
                // only when a real value arrives from __METEO_CORE_STATE.
                if (_el.visibility) {
                    let visKey = -1;
                    if (typeof st.visibility === 'number') {
                        const km = st.visibility / 1000;
                        // Key = class bucket (0 red <1km, 1 warning <5km, 2 gray) shifted
                        // above the displayed-resolution quantisation. The bucket is in
                        // the key because km=4.99 vs km=5.01 render the same "5.0 km"
                        // text but different colours — text-only gating would miss the
                        // class switch. 1.16.4: the ≥10 km tail quantises at 0.1 km too —
                        // the old `Math.round(km)` tail aliased with the [5,10) bucket's
                        // round(km*10) range (7.0 km and 70 km produced the IDENTICAL
                        // key 2000070), so a fog-to-clear 10× jump left the stale string.
                        const vBucket = km < 1.0 ? 0 : km < 5.0 ? 1 : 2;
                        visKey = vBucket * 1000000 + (km < 1.0 ? Math.round(km * 100) : Math.round(km * 10));
                    }
                    // FIX-1.4.1 (P1): the toFixed + template builds moved inside the
                    // gate — four allocations ran every frame regardless of change.
                    if (_uiCache.visKey !== visKey) {
                        let visStr = '', visClass = '';
                        if (visKey >= 0) {
                            const km = st.visibility / 1000;
                            const label = km < 1.0 ? km.toFixed(2) : km.toFixed(1);
                            const whole = km < 10 ? `${label} km` : `${Math.round(km)} km`;
                            visStr = `VIS ${whole}`;
                            if (km < 1.0)       visClass = 'text-brand-red';
                            else if (km < 5.0)   visClass = 'text-brand-warning';
                            else                 visClass = 'text-gray-400';
                        }
                        if (visStr) {
                            _el.visibility.textContent = visStr;
                            _el.visibility.className = `text-[9px] font-mono font-bold uppercase tracking-widest mt-1 block opacity-100 transition-opacity ${visClass}`;
                        } else {
                            _el.visibility.classList.add('opacity-0');
                        }
                        _uiCache.vis = visStr; _uiCache.visKey = visKey;
                    }
                }

                // FOCUS-ONLY PANELS — dense diagnostics visible only when Aero HUD is
                // fullscreen. Fetch-rate inputs (pressure, cloud, visibility, regime,
                // spread, Brier) so numeric keys gate string builds exactly like the
                // alt/wxm chips above. Hidden in non-focus via .aero-focus-only CSS.
                if (_el.focusPressure) {
                    const pKey = (typeof st.pressure === 'number') ? Math.round(st.pressure) : -999;
                    if (_uiCache.focusPressureKey !== pKey) {
                        _uiCache.focusPressureKey = pKey;
                        _el.focusPressure.textContent = (pKey !== -999) ? (pKey + ' hPa') : '-- hPa';
                        // Altimeter setting in inches of mercury — aviation
                        // unit for the ALTIMETER-themed HUD. Pure conversion,
                        // same gate as the hPa value above.
                        if (_el.focusPressSub) _el.focusPressSub.textContent = (pKey !== -999) ? ((pKey * 0.02953).toFixed(2) + ' IN') : '--';
                    }
                }
                if (_el.focusHumidity) {
                    const hKey = (typeof st.humidity === 'number') ? Math.round(st.humidity) : -999;
                    if (_uiCache.focusHumidityKey !== hKey) {
                        _uiCache.focusHumidityKey = hKey;
                        _el.focusHumidity.textContent = (hKey !== -999) ? (hKey + '%') : '--%';
                    }
                }
                if (_el.focusDewpoint) {
                    // Magnus dew point from air temp + RH (both already in
                    // CORE_STATE — no new fetch). Numeric input key so the
                    // Math.log runs only when the quantised inputs change,
                    // never at 60fps.
                    const tQ = (typeof st.temperature === 'number') ? Math.round(st.temperature * 10) : null;
                    const hQ = (typeof st.humidity === 'number') ? Math.round(st.humidity) : null;
                    const inKey = (tQ === null || hQ === null) ? -999999 : tQ * 1000 + hQ;
                    if (_uiCache.focusDpInKey !== inKey) {
                        _uiCache.focusDpInKey = inKey;
                        let dpTxt = '--';
                        if (tQ !== null && hQ !== null && hQ > 0) {
                            const T = tQ / 10, a = 17.27, b = 237.7;
                            const al = (a * T) / (b + T) + Math.log(hQ / 100);
                            dpTxt = 'DP ' + ((b * al) / (a - al)).toFixed(1) + '°';
                        }
                        _el.focusDewpoint.textContent = dpTxt;
                    }
                }
                if (_el.focusCloud) {
                    const cKey = (typeof st.cloudCover === 'number') ? Math.round(st.cloudCover) : -999;
                    if (_uiCache.focusCloudKey !== cKey) {
                        _uiCache.focusCloudKey = cKey;
                        _el.focusCloud.textContent = (cKey !== -999) ? (cKey + '%') : '--%';
                        // Oktas (eighths of sky cover) — the aviation unit
                        // for the same observation. Pure conversion.
                        if (_el.focusOktas) _el.focusOktas.textContent = (cKey !== -999) ? (Math.round(cKey / 12.5) + '/8') : '--';
                    }
                }
                if (_el.focusVis2) {
                    let v2Key = -1;
                    if (typeof st.visibility === 'number') {
                        const km = st.visibility / 1000;
                        // 1.16.4: uniform 0.1 km quantisation above 1 km — the old
                        // `Math.round(km)` tail aliased with the [5,10) range's
                        // round(km*10) values INSIDE the same ≥5 bucket (7.0 km
                        // and 70 km produced the identical key 200070). Same
                        // packing as the VIS meter fix.
                        v2Key = km < 1 ? Math.round(km*100) : Math.round(km*10);
                        v2Key += (km < 1 ? 0 : km < 5 ? 100000 : 200000);
                    }
                    if (_uiCache.focusVis2Key !== v2Key) {
                        _uiCache.focusVis2Key = v2Key;
                        if (v2Key >= 0 && typeof st.visibility === 'number') {
                            const km = st.visibility / 1000;
                            _el.focusVis2.textContent = (km < 1 ? km.toFixed(2) : km.toFixed(1)) + ' km';
                        } else _el.focusVis2.textContent = 'NO DATA';
                    }
                }
                if (_el.focusTemp) {
                    // Temp chip: observed air temp + feels-like, both already
                    // in CORE_STATE. Single numeric key over the pair.
                    const tS = (typeof st.temperature === 'number') ? Math.round(st.temperature) : null;
                    const fS = (typeof st.apparentTemp === 'number') ? Math.round(st.apparentTemp) : null;
                    const tfKey = (tS === null ? 9999 : tS + 200) * 1000 + (fS === null ? 9999 : fS + 200);
                    if (_uiCache.focusTempKey !== tfKey) {
                        _uiCache.focusTempKey = tfKey;
                        _el.focusTemp.textContent = (tS !== null) ? (tS + '°') : '--°';
                        if (_el.focusFeels) _el.focusFeels.textContent = (fS !== null) ? ('FEELS ' + fS + '°') : '--';
                    }
                }
                if (_el.focusWindDir) {
                    // Wind chip: compass direction + gust from CORE_STATE.
                    const wd = (typeof st.windDir === 'number') ? Math.round(st.windDir) % 360 : null;
                    const wg = (typeof st.windGust === 'number') ? Math.round(st.windGust) : null;
                    const wdKey = (wd === null ? 9999 : wd) * 100000 + (wg === null ? 99999 : wg + 1000);
                    if (_uiCache.focusWindKey !== wdKey) {
                        _uiCache.focusWindKey = wdKey;
                        _el.focusWindDir.textContent = (wd !== null) ? (`${getWindDirection(wd)} ${wd}°`) : '--';
                        if (_el.focusWindGust) _el.focusWindGust.textContent = (wg !== null) ? ('GUST ' + wg) : '--';
                    }
                }
                if (_el.focusSunA) {
                    // Sun chip (8th corner chip): next two rise/set events,
                    // upcoming-first (SET 18:42 then RISE 06:11 in the
                    // afternoon; RISE then SET in the morning). Single string
                    // key so both lines write only when the pair changes
                    // (fetch cadence, not 60fps).
                    const sp = st.sunPair;
                    // 1.16.4: identity gate — the pair object is replaced only at
                    // fetch cadence (nextSunPair builds a fresh array per
                    // publish), so comparing the reference replaces the old
                    // 3-strings-per-frame key build (~180 transient
                    // allocations/sec, the one site the PERF-AERO-KEYS pass
                    // missed).
                    if (_uiCache._sunPairRef !== sp) {
                        _uiCache._sunPairRef = sp;
                        const aTxt = (sp && sp[0]) ? ((sp[0].kind === 'rise' ? 'RISE ' : 'SET ') + sp[0].hm) : '--';
                        const bTxt = (sp && sp[1]) ? ((sp[1].kind === 'rise' ? 'RISE ' : 'SET ') + sp[1].hm) : '--';
                        _el.focusSunA.textContent = aTxt;
                        if (_el.focusSunB) _el.focusSunB.textContent = bTxt;
                    }
                }

                // QUICK-GLANCE SUMMARY STRIP — top-center of map overlay.
                // Single condensed line for driving mode: RAIN | WIND | VIS | °C.
                // Each field only writes to DOM when its compact string changes,
                // so the 60fps loop stays cheap.
                if (_el.glanceRain) {
                    // -1 = DRY, -2 = RAIN NOW (no precip value yet), >=0 = RAIN x.xmm
                    // (quantised to 0.1 mm — the display's precision). Numeric key
                    // means the toFixed + template build only runs on change.
                    const glRainKey = st.isRainingNow
                        ? ((typeof st.precipitation === 'number') ? Math.round(st.precipitation * 10) : -2) + ((typeof st.weatherCode === 'number' ? st.weatherCode : -1) * 10000)
                        : -1;
                    if (_uiCache.glRainKey !== glRainKey) {
                        _uiCache.glRainKey = glRainKey;
                        let rainStr, rainClass;
                        if (st.isRainingNow) {
                            const prec = (typeof st.precipitation === 'number') ? st.precipitation : null;
                            // Granular glance: LIGHT DRIZZLE vs RAIN vs TRACE distinction
                            const lbl = (st.wmoDetail && st.wmoDetail.label) ? st.wmoDetail.label : 'RAIN';
                            rainStr = prec !== null ? `${lbl} ${prec.toFixed(1)}mm` : lbl + ' NOW';
                            const tone = st.wmoDetail ? st.wmoDetail.tone : 'danger';
                            rainClass = tone === 'warning' ? 'text-brand-warning' : 'text-brand-red';
                        } else {
                            rainStr = 'DRY';
                            rainClass = 'text-brand-success';
                        }
                        _el.glanceRain.textContent = rainStr;
                        _el.glanceRain.className = `transition-colors ${rainClass}`;
                        _uiCache.glanceRain = rainStr;
                    }
                }
                if (_el.glanceWind) {
                    const ws = (typeof st.windSpeed === 'number') ? Math.round(st.windSpeed) : null;
                    const wd = (typeof st.windDir === 'number') ? Math.round(st.windDir) : null;
                    // Numeric key: (ws+1)*1000+wd distinguishes all three display
                    // forms ('--', 'WIND ws', 'WIND ws@wd°') with no collisions.
                    const glWindKey = (ws !== null) ? (ws + 1) * 1000 + (wd !== null ? wd : 999) : -1;
                    if (_uiCache.glWindKey !== glWindKey) {
                        _uiCache.glWindKey = glWindKey;
                        const wStr = (ws !== null) ? (wd !== null) ? `WIND ${ws}@${wd}°` : `WIND ${ws}` : '--';
                        _el.glanceWind.textContent = wStr;
                        _uiCache.glanceWind = wStr;
                    }
                }
                if (_el.glanceVis) {
                    let glVisKey = -1;
                    if (typeof st.visibility === 'number') {
                        const km = st.visibility / 1000;
                        // Same bucket+quantisation scheme as the VIS meter above
                        // (1.16.4: 0.1 km tail — no 10× aliasing).
                        const vBucket = km < 1.0 ? 0 : km < 5 ? 1 : 2;
                        glVisKey = vBucket * 1000000 + (km < 1.0 ? Math.round(km * 100) : Math.round(km * 10));
                    }
                    // FIX-1.4.1 (P1): toFixed/template builds moved inside the gate.
                    if (_uiCache.glVisKey !== glVisKey) {
                        _uiCache.glVisKey = glVisKey;
                        let vStr = 'VIS --', vClass = 'text-gray-300';
                        if (glVisKey >= 0) {
                            const km = st.visibility / 1000;
                            const label = km < 1.0 ? km.toFixed(2) : km < 10 ? km.toFixed(1) : `${Math.round(km)}`;
                            vStr = `VIS ${label}km`;
                            if (km < 1.0)    vClass = 'text-brand-red';
                            else if (km < 5)  vClass = 'text-brand-warning';
                        }
                        _el.glanceVis.textContent = vStr;
                        _el.glanceVis.className = `transition-colors ${vClass}`;
                        _uiCache.glanceVis = vStr;
                    }
                }
                if (_el.glanceTemp) {
                    const t = (typeof st.temperature === 'number') ? Math.round(st.temperature) : null;
                    const glTempKey = (t !== null) ? t : -999;
                    if (_uiCache.glTempKey !== glTempKey) {
                        _uiCache.glTempKey = glTempKey;
                        const tStr = (t !== null) ? `${t}°C` : '--°C';
                        _el.glanceTemp.textContent = tStr;
                        _uiCache.glanceTemp = tStr;
                    }
                }
                if (_el.glanceTrend) {
                    // Raw float key — tempTrend renders unquantised (e.g. "+2.7°"),
                    // so only a raw-value compare can gate the build exactly.
                    const trend = (typeof st.tempTrend === 'number') ? st.tempTrend : null;
                    const glTrendKey = (trend !== null) ? trend : -999;
                    if (_uiCache.glTrendKey !== glTrendKey) {
                        _uiCache.glTrendKey = glTrendKey;
                        let trStr = '--', trClass = 'text-gray-400';
                        if (trend !== null) {
                            if (trend > 0) { trStr = `+${trend}°`; trClass = 'text-brand-red'; }
                            else if (trend < 0) { trStr = `${trend}°`; trClass = 'text-brand-blue'; }
                            else { trStr = '0°'; trClass = 'text-gray-400'; }
                        }
                        _el.glanceTrend.textContent = trStr;
                        _el.glanceTrend.className = `transition-colors ${trClass}`;
                        _uiCache.glanceTrend = trStr;
                    }
                }

                // In locked Drive Mode, use the same already-smoothed heading
                // that rotates the map. A separate live-magnetometer stream
                // made the Aero compass visibly disagree with the road view.
                if (state.tacticalMode > 0 && state.isMapLocked && state.visual.heading !== null) {
                    activeHeading = ((state.visual.heading % 360) + 360) % 360;
                    headingValid = true;
                    headingLinkedToMap = true;
                }

                // HEADING PRIORITY CHAIN
                // Aero compass ring runs at 60fps — feeds from the continuous
                // liveMagHeading (magnetometer + learned offset, EMA-smoothed at
                // 30-60 Hz) instead of fusedHeading (GPS-tick rate, 1 Hz). This
                // eliminates the freeze→jump→freeze→jump jitter.
                // When liveMagHeading is not yet seeded (boot race), fall back to
                // fusedHeading then deviceHeading.
                if (!headingLinkedToMap) {
                    if (st.liveMagHeading !== null) {
                        activeHeading = st.liveMagHeading; headingValid = true;
                    } else if (st.fusedHeading !== null) {
                        activeHeading = st.fusedHeading; headingValid = true;
                    } else {
                        // Fused heading not yet available (boot race) — use whatever
                        // the device provides, but prefer the less-noisy absolute path.
                        if (st.gnssHeading !== null && (now - st.lastGnssUpdate < 3000)) {
                            activeHeading = st.gnssHeading; headingValid = true;
                        } else if (st.deviceHeading !== null) {
                            activeHeading = st.deviceHeading; headingValid = true;
                        }
                    }
                }

                // COMPASS RING — EMA in JS, no CSS transition (stops the stop-dance)
                // TC=120ms at 60fps → lerpA≈0.127/frame → 99% of target in ~550ms
                if (headingValid) {
                    if (headingLinkedToMap) {
                        visualHeading = activeHeading;
                    } else if (visualHeading === null) {
                        visualHeading = activeHeading;
                    } else {
                        let hdiff = activeHeading - visualHeading;
                        if (hdiff >  180) hdiff -= 360;
                        if (hdiff < -180) hdiff += 360;
                        // A4: turn-rate-adaptive TC. Small corrections stay snappy
                        // at 120ms; per-frame swings >=8deg widen toward 360ms so
                        // magnetometer noise spikes integrate out instead of
                        // kicking the ring. Genuine hard turns (~1.5deg/frame)
                        // barely notice the widening.
                        const tc = 120 * (1 + Math.min(2, Math.abs(hdiff) / 8));
                        const lerpA = 1 - Math.exp(-dt / tc);
                        visualHeading = (visualHeading + hdiff * lerpA + 360) % 360;
                    }
                    // PERF-AERO-KEYS — gate the ring rotation on the rounded
                    // 0.1-deg numeric (already the displayed resolution) BEFORE
                    // building the template-literal. The previous gate ran
                    // `(-visualHeading).toFixed(1)` then compared the resulting
                    // string against _uiCache.ringTrans — the template-literal
                    // allocation + .toFixed() ran every frame regardless, ~60
                    // transient strings/sec during steady-state (the rounded
                    // value flips only a handful of times per minute of driving).
                    const ringKey = Math.round(-visualHeading * 10);
                    if (_uiCache.ringKey !== ringKey) {
                        const ringT = `rotate(${(ringKey / 10).toFixed(1)}deg)`;
                        _el.ring.style.transform = ringT;
                        _uiCache.ringTrans = ringT;
                        _uiCache.ringKey = ringKey;
                    }
                    // Expose polished heading for tracking-card consumption
                    window.__METEO_CORE_STATE.smoothedHeading = visualHeading;

                    // HEADING TAPE — same visualHeading as the ring: zero
                    // divergence by construction. Strip holds 3x360° copies;
                    // the middle copy keeps the window covered across the
                    // 0° wrap. Pixel-rounded gate: one transform per frame max.
                    if (_el.hdgStrip) {
                        const hx = Math.round(HDG_COPY + visualHeading * HDG_PPD - hdgCtr);
                        if (_uiCache.hdgX !== hx) {
                            _uiCache.hdgX = hx;
                            _el.hdgStrip.style.transform = `translateX(${-hx}px)`;
                        }
                    }
                    if (_el.hdgNum) {
                        // % 360: rounding 359.6° yields 360 — a one-frame "360°"
                        // flash on every north crossing before the fix.
                        const hnKey = Math.round(visualHeading) % 360;
                        if (_uiCache.hdgNumKey !== hnKey) {
                            _uiCache.hdgNumKey = hnKey;
                            _el.hdgNum.textContent = hnKey + '°';
                        }
                    }
                }

                // STEER LINE — COG waypoint steering from the 1 Hz GPS tick
                // (CORE_STATE.nav): bearing + distance to the next unpassed
                // node + cross-track error with R/L side. Fully numeric key:
                // bearing 0..359, dist quantised 0.1 km (capped), XTE ±0.1 km
                // window with ARRIVED/NO-ROUTE sentinels outside the range.
                if (_el.steer) {
                    const nv = st.nav;
                    let stKey = -3;
                    if (nv) {
                        if (nv.arrived) stKey = -2;
                        else {
                            const dQ = Math.min(19999, Math.round(nv.distKm * 10));
                            const xQ = Math.max(-999, Math.min(999, Math.round(nv.xteKm * 10))) + 999;
                            stKey = nv.brg * 40000000 + dQ * 2000 + xQ;
                        }
                    }
                    if (_uiCache.steerKey !== stKey) {
                        _uiCache.steerKey = stKey;
                        if (!nv) { _el.steer.textContent = ''; _el.steer.style.display = 'none'; }
                        else {
                            _el.steer.style.display = '';
                            if (nv.arrived) _el.steer.textContent = 'ARRIVED';
                            else {
                                const d = nv.distKm < 10 ? nv.distKm.toFixed(1) : String(Math.round(nv.distKm));
                                const ax = Math.abs(nv.xteKm);
                                const x = ax < 0.05 ? '' : ` X${ax < 10 ? ax.toFixed(1) : Math.round(ax)}${nv.xteKm >= 0 ? 'R' : 'L'}`;
                                _el.steer.textContent = `→${nv.brg}° ${d}KM${x}`;
                            }
                        }
                    }
                }

                // RAIN COUNTDOWN — minutely_15 precip already in CORE_STATE
                // (fetch cadence). First ≥0.1 mm cell → minutes out; clean
                // window → DRY 3H (12 cells × 15 min); no data → '---'.
                if (_el.focusRain) {
                    // Rain chip (moved here from the heading band): countdown
                    // text with urgency color. Chip base classes live in the
                    // template; only the tone class swaps here.
                    const re = st.rainEta;
                    const rKey = (typeof re === 'number') ? (re < 0 ? -1 : Math.round(re)) : -2;
                    if (_uiCache.focusRainKey !== rKey) {
                        _uiCache.focusRainKey = rKey;
                        _el.focusRain.textContent = (rKey === -2) ? '---' : (rKey < 0 ? 'DRY 3H' : `RAIN ~${rKey} MIN`);
                        _el.focusRain.className = `text-[11px] font-mono font-bold leading-tight ${rKey >= 0 ? 'text-brand-warning' : 'text-gray-400'}`;
                    }
                }

                // SPEED + ALTITUDE TAPES — linear (no wrap): value clamped to
                // the strip range, caret pins at the rail end past it while
                // the digital readout keeps showing the true value. Same
                // pixel-rounded single-transform discipline as the ring.
                if (_el.spdStrip) {
                    const gs = (typeof st.groundSpeed === 'number') ? st.groundSpeed : null;
                    const kt = st.units === 'kt';
                    const cfg = kt ? SPD_KT : SPD_KMH;
                    const gv = (gs !== null) ? (kt ? gs / 1.852 : gs) : null;
                    if (gv !== null) {
                        const vc = Math.min(cfg.max, Math.max(cfg.min, gv));
                        const sy = Math.round(Math.min((cfg.max - cfg.min) * cfg.ppd - TAPE_WIN, Math.max(-TAPE_CTR, (cfg.max - vc) * cfg.ppd - TAPE_CTR)));
                        if (_uiCache.spdY !== sy) {
                            _uiCache.spdY = sy;
                            _el.spdStrip.style.transform = `translateY(${-sy}px)`;
                        }
                    }
                    if (_el.spdNum) {
                        const snKey = (gv !== null) ? Math.round(gv) : -1;
                        if (_uiCache.spdNumKey !== snKey) {
                            _uiCache.spdNumKey = snKey;
                            // 1.16.6 (B10): 3-digit pad matches the tracking card's
                            // speed pill (005 vs 5 for the same reading) and pins the
                            // digital box width against per-frame layout jitter.
                            _el.spdNum.textContent = (snKey >= 0) ? String(snKey).padStart(3, '0') : '---';
                        }
                    }
                }
                if (_el.altStrip) {
                    // GNSS altitude → topo fallback — the retired header
                    // altimeter's path logic, now feeding the right tape.
                    let altVal = null;
                    if (typeof st.altitude === 'number') altVal = st.altitude;
                    else if (typeof st.topoAltitude === 'number') altVal = st.topoAltitude;
                    if (altVal !== null) {
                        const vc = Math.min(ALT_MAX, Math.max(ALT_MIN, altVal));
                        const ay = Math.round(Math.min((ALT_MAX - ALT_MIN) * ALT_PPD - TAPE_WIN, Math.max(-TAPE_CTR, (ALT_MAX - vc) * ALT_PPD - TAPE_CTR)));
                        if (_uiCache.altY !== ay) {
                            _uiCache.altY = ay;
                            _el.altStrip.style.transform = `translateY(${-ay}px)`;
                        }
                    }
                    if (_el.altNum) {
                        const anKey = (altVal !== null) ? Math.round(altVal) : -99999;
                        if (_uiCache.altNumKey !== anKey) {
                            _uiCache.altNumKey = anKey;
                            _el.altNum.textContent = (anKey !== -99999) ? String(anKey) : '---';
                        }
                    }
                }

                // WIND VECTOR MATH + SMOOTHING
                const wDir = st.windDir;
                if (headingValid && wDir !== null) {
                    // relAngle: 0=headwind, 90=from right, 180=tailwind
                    const relAngle = (wDir - activeHeading + 360) % 360;

                    // (Rel-angle bottom-left readout retired — heading now lives
                    // on the top tape. The relAngle variable above still drives
                    // the wind-vector EMA below.)

                    // Wind vector EMA — TC=300ms (meteorological, slower than compass)
                    if (visualWindAngle === null) {
                        visualWindAngle = relAngle;
                    } else {
                        let wdiff = relAngle - visualWindAngle;
                        if (wdiff >  180) wdiff -= 360;
                        if (wdiff < -180) wdiff += 360;
                        const lerpW = 1 - Math.exp(-dt / 300);
                        visualWindAngle = (visualWindAngle + wdiff * lerpW + 360) % 360;
                    }

                    if (_el.wind) {
                        // PERF-AERO-KEYS — gate wind-vector rotation on the rounded
                        // 0.1-deg numeric BEFORE building the template-literal.
                        const windKey = Math.round(visualWindAngle * 10);
                        if (_uiCache.windKey !== windKey) {
                            const wT = `rotate(${(windKey / 10).toFixed(1)}deg)`;
                            _el.wind.style.transform = wT;
                            _uiCache.windTrans = wT;
                            _uiCache.windKey = windKey;
                        }
                    }

                    // (CRS/TAL crosswind + head/tail chips retired with the
                    // bottom wind bar — the wind readout now lives inside the
                    // compass. The relAngle variable above still drives the
                    // wind-vector EMA + ghost trail below.)

                    // TEMPORAL SHIFT TRAIL — ring buffer sampled at 10s intervals
                    if (now - lastHistoryTime > 10000) {
                        // FIX-1.4.1 (B12): the ring index advanced even when the
                        // sample was discarded (relAngle NaN) — a bad sample silently
                        // "eats" a ring slot, aging the trail one step faster and
                        // letting a stale angle display one slot longer.
                        if (!isNaN(relAngle)) {
                            windHistory[historyIdx] = relAngle;
                            historyIdx = (historyIdx + 1) % 3;
                        }
                        lastHistoryTime = now;
                    }

                    for (let i = 0; i < 3; i++) {
                        const age = (historyIdx - 1 - i + 3) % 3;
                        const histAngle = windHistory[age];
                        if (histAngle !== -1 && !isNaN(histAngle) && _el.ghost[i]) {
                            // PERF-2 + PERF-AERO-KEYS: gate on the discretized 0.1-deg
                            // numeric BEFORE building the rotation template-literal.
                            // The windHistory ring only refreshes every 10 s, so the
                            // 600 intermediate frames previously rebuilt the identical
                            // `rotate(X.Ydeg)` string just to compare it away.
                            const ghostKey = Math.round(histAngle * 10);
                            if (_uiCache.ghostKey[i] !== ghostKey) {
                                const gT = `rotate(${(ghostKey / 10).toFixed(1)}deg)`;
                                _el.ghost[i].style.transform = gT;
                                _uiCache.ghostTrans[i] = gT;
                                _uiCache.ghostKey[i] = ghostKey;
                            }
                        }
                    }
                }
            }

            if (!aeroRafScheduled) {
                aeroRafScheduled = true;
                lastRenderTime = performance.now();
                requestAnimationFrame(renderAero);
            }

            // Resume the HUD render loop when the tab returns to the foreground.
            document.addEventListener('visibilitychange', () => {
                if (document.visibilityState === 'visible' && !aeroRafScheduled) {
                    aeroRafScheduled = true;
                    lastRenderTime = performance.now();
                    requestAnimationFrame(renderAero);
                }
            });
        // FIX-1.4.1c (B-1): removed the stray `, 1000` second argument —
        // requestAnimationFrame ignores extra args, so this read as a failed
        // setTimeout conversion; the mount-anchor + hidden-ancestor guards
        // below are the real readiness checks.
        });
    }

    if (document.readyState === 'loading') {
        window.addEventListener('DOMContentLoaded', mountActiveAeroUI);
    } else {
        mountActiveAeroUI();
    }
})();

        checkDependenciesAndRun();
    