        // --- FOCUS ENGINE ---
        // FIX-1.4.1c (LOW-3): section descriptors hoisted once — the previous
        // code re-allocated the array and re-queried `icon-${sec.id}` on every
        // focus toggle. Static markup, static ids: build once, read forever.
        const SECTION_DESCRIPTORS = [
            {id: 'sec-telemetry', el: DOM.secTelemetry, icon: document.getElementById('icon-sec-telemetry')},
            {id: 'sec-map', el: DOM.secMap, icon: document.getElementById('icon-sec-map')},
            {id: 'sec-intel', el: DOM.secIntel, icon: document.getElementById('icon-sec-intel')}
        ];
        window.toggleFocus = function(secId) {
            const isCurrentlyFocused = state.focusedSection === secId;
            state.focusedSection = isCurrentlyFocused ? null : secId;
            SECTION_DESCRIPTORS.forEach(sec => {
                const el = sec.el;
                const iconDesktop = sec.icon;
                if (!el) return;
                if (state.focusedSection === null) {
                    el.classList.remove('section-hidden', 'section-fullscreen');
                    if (iconDesktop) updateClass(iconDesktop, 'fa-solid fa-expand text-lg');
                    document.body.classList.remove('overflow-hidden');
                } else {
                    if (sec.id === secId) {
                        el.classList.remove('section-hidden'); el.classList.add('section-fullscreen');
                        if (iconDesktop) updateClass(iconDesktop, 'fa-solid fa-compress text-lg');
                        document.body.classList.add('overflow-hidden');
                        if (sec.id === 'sec-map' && state.mapObj) requestAnimationFrame(() => requestAnimationFrame(() => state.mapObj.invalidateSize()));
                        // U3-PLOT: the chart canvas lives inside the telemetry focus
                        // block (display:none while unfocused renders it at 0x0) —
                        // after the section is revealed, wait two frames for layout
                        // then resize so Chart.js repaints at the real box size.
                        else if (sec.id === 'sec-telemetry' && state.chart) requestAnimationFrame(() => requestAnimationFrame(() => state.chart.resize()));
                    } else {
                        if (!el.classList.contains('hidden') || sec.id === 'sec-intel') {
                            el.classList.add('section-hidden'); el.classList.remove('section-fullscreen');
                        }
                    }
                }
            });
            if (state.focusedSection === null && !state.targetCoords && DOM.secIntel) DOM.secIntel.classList.add('hidden');
        };

