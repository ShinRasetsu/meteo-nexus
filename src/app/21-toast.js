        // --- Lightweight toast ---
        // Reusable non-blocking notification; floats above everything (z-[10001]),
        // auto-dismisses after `durationMs` (default 4 s). One instance at a time —
        // a newer toast replaces an older one. Used by OSRM-FALLBACK and any other
        // robustness path that needs an obvious user signal beyond the status badge.
        let _toastEl = null, _toastTimer = null;
        function showMeteoToast(message, kind = 'info', durationMs = 4000) {
            if (!_toastEl) {
                _toastEl = document.createElement('div');
                // 1.16.7: role="status" (implicit aria-live=polite) — the toast
                // previously never reached screen readers; top honors the notch
                // inset in landscape (env()=0 on desktop is a no-op).
                _toastEl.setAttribute('role', 'status');
                _toastEl.style.cssText = [
                    'position:fixed','top:max(1rem, env(safe-area-inset-top))','left:50%','transform:translateX(-50%)',
                    'z-index:10001','padding:0.75rem 1rem','border-radius:0.75rem',
                    'border:2px solid','background:rgba(15,15,15,0.95)','backdrop-filter:blur(8px)',
                    'max-width:90vw','font:bold 12px JetBrains Mono, monospace',
                    'text-transform:uppercase','letter-spacing:0.08em','text-align:center',
                    'box-shadow:0 8px 32px rgba(0,0,0,0.6)','transition:opacity 0.3s, transform 0.3s',
                    'opacity:0','pointer-events:none'
                ].join(';');
                document.body.appendChild(_toastEl);
            }
            const palette = {
                warning: { color:'#f59e0b', border:'#f59e0b', shadow:'rgba(245,158,11,0.4)', icon:'fa-triangle-exclamation' },
                error:   { color:'#ef4444', border:'#ef4444', shadow:'rgba(239,68,68,0.4)', icon:'fa-circle-exclamation' },
                success: { color:'#22c55e', border:'#22c55e', shadow:'rgba(34,197,94,0.4)', icon:'fa-circle-check' },
                info:    { color:'#38bdf8', border:'#38bdf8', shadow:'rgba(56,189,248,0.4)', icon:'fa-circle-info' }
            };
            const p = palette[kind] || palette.info;
            _toastEl.style.color = p.color;
            _toastEl.style.borderColor = p.border;
            _toastEl.style.boxShadow = `0 8px 32px ${p.shadow}`;
            // 1.16.7: leading kind icon — color was the only kind signal on a
            // color-vision-dependent surface. Icon element + text node (never
            // innerHTML with the message — the textContent safety contract holds).
            _toastEl.textContent = '';
            const _ti = document.createElement('i');
            _ti.className = 'fa-solid ' + (p.icon || 'fa-circle-info') + ' mr-2';
            _toastEl.appendChild(_ti);
            _toastEl.appendChild(document.createTextNode(message));
            // Reset transform synchronously so a mid-fade previous toast doesn't
            // carry its translateY(-8px) into the new one's initial frame.
            _toastEl.style.transition = 'none';
            _toastEl.style.transform = 'translateX(-50%) translateY(0)';
            // Force a style recalc, then re-enable transitions before the RAF opacity fade-in.
            _toastEl.offsetHeight;
            _toastEl.style.transition = 'opacity 0.3s, transform 0.3s';
            _toastEl.style.opacity = '1';
            if (_toastTimer) clearTimeout(_toastTimer);
            _toastTimer = setTimeout(() => {
                _toastEl.style.opacity = '0';
                _toastEl.style.transform = 'translateX(-50%) translateY(-8px)';
            }, durationMs);
        }

