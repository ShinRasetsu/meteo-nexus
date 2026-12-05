        // --- CONFIG ---
        // sonarThreshold references WeatherEnsemble so they stay in sync if WET_LIKELY_PCT is tuned.
        const CONFIG = {
            weatherApi: 'https://api.open-meteo.com/v1/forecast',
            elevApi: 'https://api.open-meteo.com/v1/elevation',
            aqApi: 'https://air-quality-api.open-meteo.com/v1/air-quality',
            marineApi: 'https://marine-api.open-meteo.com/v1/marine',
            geoApi: 'https://geocoding-api.open-meteo.com/v1/search',
            reverseGeoApi: 'https://api.bigdatacloud.net/data/reverse-geocode-client',
            // Layer 2 (1.11.0) — radar ground truth (RainViewer, free, key-less,
            // CORS `*` verified live 2026-09-25). Frames JSON every 10 min;
            // coordinate tiles center the pin at pixel (128,128) at z7 (docs max).
            radarFramesApi: 'https://api.rainviewer.com/public/weather-maps.json',
            radarTileHost: 'https://tilecache.rainviewer.com',
            sonarThreshold: WeatherEnsemble.WET_LIKELY_PCT,
            edgeProxy: 'https://gmaps-proxy.strikefreedomnine.workers.dev',
            cacheTTL: 120000,
            routingIntervalNodeDist: 5000
        };

