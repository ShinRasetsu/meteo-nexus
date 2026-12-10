        // --- RESET ---
        window.resetToAuto = function() {
            if (state.intelFetchAbortController) { state.intelFetchAbortController.abort(); state.intelFetchAbortController = null; }
            if (state.routeCtrl && state.mapObj) { state.mapObj.removeControl(state.routeCtrl); state.routeCtrl = null; }
            state.targetCoords = null; state.customRouteWaypoints = null; state.routeNodes = null; state.originalRouteNodes = null;
            state.routeNodesCursor = 0; state.originalRouteNodesCursor = 0;
            clearPersistedNavTarget();
            if (state.fuelMarkers && state.fuelMarkers.length > 0) { if (state.mapObj) state.fuelMarkers.forEach(m => state.mapObj.removeLayer(m)); state.fuelMarkers = []; }
            if (state.mapObj) for (let item of state.interceptMarkers) { if (item.marker) state.mapObj.removeLayer(item.marker); }
            state.interceptMarkers = [];
            state.lastIntelFetch = 0; state.currentRouteCoords = null; state.isFuelOnlyRoute = false;
            state._lastRoute = null;
            // U2: clear the Drive Mode route snapshot with the route itself.
            state.driveRouteKm = null; state.driveRouteMin = null; state.driveRouteMeters = null;
            // 1.16.10 (rev3e hunt round): every route lifecycle change bumps the
            // generation token so the STOP-freeze / ETA caches can never survive
            // into a re-created route, and the tracking surfaces are force-hidden
            // (the parked pre-exit can skip the loop's own hide path).
            state._routeGen = (state._routeGen || 0) + 1;
            hideTrackingSurfaces();
            updateHTML(DOM.statusEl, `<i class="fa-solid fa-satellite fa-fade mr-2"></i> GPS ACTIVE`);
            updateClass(DOM.statusEl, "text-xs md:text-sm font-bold text-brand-success uppercase tracking-widest bg-brand-success/10 px-2 py-1 md:px-3 md:py-1.5 rounded-lg border-2 border-brand-success/50 whitespace-nowrap");
            DOM.navBtn.classList.add('hidden');
            if (state.focusedSection === 'sec-intel') toggleFocus('sec-intel');
            if (DOM.secIntel) DOM.secIntel.classList.add('hidden');
            state.tacticalMode = 1;
            window.applyTacticalMode();
        };

        // Render offline brand list with freshness status
        // 1.17.12: re-entrancy guard (audit finding, verified). Init called this
        // twice in one tick (onBrandChange + an "initial render" line) and rapid
        // brand switches fire it again; the two async runs interleaved at their
        // awaits and appended every row twice. A generation token makes the
        // newest run the only one allowed to write.
        let _offlineListGen = 0;
        async function renderOfflineBrandList() {
            const list = DOM.fuel.offlineBrandList;
            if (!list) return;
            const gen = ++_offlineListGen;
            list.innerHTML = '';
            let mod = null;
            // 1.16.4: the dynamic import CAN reject (corrupt SW-cached copy,
            // offline before install completes) — every caller is
            // fire-and-forget, so the rejection escaped as unhandled AND the
            // list sat silently blank. Render an honest error row instead.
            try { mod = await getFuelStationsModule(); }
            catch (err) {
                console.error('Fuel stations module failed to load:', err);
                list.innerHTML = '<div class="text-brand-red text-xs font-bold uppercase tracking-widest p-2"><i class="fa-solid fa-triangle-exclamation mr-1"></i>OFFLINE DATASET MODULE FAILED TO LOAD — RECONNECT AND REOPEN THIS TAB.</div>';
                return;
            }
            const brands = ['shell', 'caltex'];
            
            for (const brand of brands) {
                const freshness = await mod.StationLoader.getFreshness(brand);
                if (gen !== _offlineListGen) return; // a newer render owns the list now
                const brandName = brand.charAt(0).toUpperCase() + brand.slice(1);
                const sizeMB = (freshness.size / (1024 * 1024)).toFixed(1);
                let statusHtml, btnHtml;
                
                if (freshness.status === 'never') {
                    statusHtml = `<span class="text-brand-red"><i class="fa-solid fa-circle-xmark mr-1"></i>Never downloaded</span>`;
                    btnHtml = `<button data-brand="${brand}" class="download-brand-btn bg-brand-orange/20 text-brand-orange hover:bg-brand-orange hover:text-black px-2.5 py-1.5 rounded-lg text-xs font-bold uppercase tracking-widest transition-colors"><i class="fa-solid fa-download mr-1"></i>${brandName} (${sizeMB} MB)</button>`;
                } else if (freshness.status === 'fresh') {
                    const hoursAgo = (freshness.ageMs / (1000 * 60 * 60)).toFixed(1);
                    statusHtml = `<span class="text-brand-success"><i class="fa-solid fa-circle-check mr-1"></i>Cached ${hoursAgo}h ago</span>`;
                    btnHtml = `<button data-brand="${brand}" class="download-brand-btn bg-brand-teal/20 text-brand-teal hover:bg-brand-teal hover:text-black px-2.5 py-1.5 rounded-lg text-xs font-bold uppercase tracking-widest transition-colors"><i class="fa-solid fa-sync mr-1"></i>Refresh ${brandName}</button>`;
                } else if (freshness.status === 'stale') {
                    const daysAgo = (freshness.ageMs / (1000 * 60 * 60 * 24)).toFixed(1);
                    statusHtml = `<span class="text-brand-warning"><i class="fa-solid fa-triangle-exclamation mr-1"></i>${daysAgo}d old</span>`;
                    btnHtml = `<button data-brand="${brand}" class="download-brand-btn bg-brand-warning/20 text-brand-warning hover:bg-brand-warning hover:text-black px-2.5 py-1.5 rounded-lg text-xs font-bold uppercase tracking-widest transition-colors"><i class="fa-solid fa-sync mr-1"></i>Update ${brandName}</button>`;
                } else {
                    statusHtml = `<span class="text-brand-red"><i class="fa-solid fa-circle-exclamation mr-1"></i>Error</span>`;
                    btnHtml = `<button data-brand="${brand}" class="download-brand-btn bg-brand-red/20 text-brand-red hover:bg-brand-red hover:text-black px-2.5 py-1.5 rounded-lg text-xs font-bold uppercase tracking-widest transition-colors"><i class="fa-solid fa-retry mr-1"></i>Retry ${brandName}</button>`;
                }
                
                const item = document.createElement('div');
                item.className = 'flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 p-2 bg-surface-800 rounded border border-surface-700';
                item.innerHTML = `
                    <div class="flex items-center gap-2">
                        <i class="fa-solid fa-gas-pump text-brand-orange"></i>
                        <span class="font-bold text-sm">${brandName}</span>
                        <span class="text-[10px] text-gray-400">${sizeMB} MB</span>
                    </div>
                    <div class="flex items-center gap-2">
                        ${statusHtml}
                        ${btnHtml}
                    </div>
                `;
                list.appendChild(item);
            }
            
            // Attach click handlers
            list.querySelectorAll('.download-brand-btn').forEach(btn => {
                btn.addEventListener('click', async (e) => {
                    // 1.17.12: capture the button NOW (audit finding, verified).
                    // e.currentTarget is null after the first await (dispatch is
                    // over), so the finally block threw and the list never
                    // re-rendered while the button stayed disabled.
                    const btn = e.currentTarget;
                    const brand = btn.dataset.brand;
                    const origText = btn.innerHTML;
                    btn.disabled = true;
                    btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin mr-1"></i>Downloading...';
                    try {
                        const mod = await getFuelStationsModule();
                        // force: the button literally says Refresh/Update —
                        // without it a fresh-cache tap was a silent no-op
                        // (load() early-returns while within the TTL).
                        await mod.StationLoader.load(brand, { force: true });
                    } catch (err) {
                        console.error(`Download ${brand} failed:`, err);
                    } finally {
                        btn.disabled = false;
                        renderOfflineBrandList();
                    }
                });
            });
        }

