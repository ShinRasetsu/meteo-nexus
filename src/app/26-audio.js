        // --- AUDIO ---
        let globalAudioCtx = null;
        function getAudioContext() {
            if (!globalAudioCtx) globalAudioCtx = new (window.AudioContext || window.webkitAudioContext)();
            return globalAudioCtx;
        }

