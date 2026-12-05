        // --- WEATHER ENSEMBLE ENGINE ---
        // Single source of truth: model list, weights, thresholds, all blend math.
        // Every wet/dry decision in the app goes through classifyWetness() — dashboard,
        // chart, and route timeline all use the same number with the same meaning.
        //
        // OPTIMIZATION NOTES (this rewrite):
        //   • All per-index iteration now happens over cached model index pairs (typed
        //     ordered array `_MI`) instead of Object.keys() on every call — eliminates
        //     a hidden string-allocation per hot-loop invocation.
        //   • extractModelArrays constructs per-variable model dicts inline — the 4-model
        //     loop is negligible overhead and kept generic for future model expansion.
        //   • New bulk APIs weightedWetnessAll() / weightedValueAll() / bandAll() /
        //     weightedMajorityAt() compute the entire hour vector in a single
        //     double-tightened nested loop — replaces ~24 separate per-hour calls per
        //     chart render and ~99 per route timeline render. Same math, fewer passes.
        //   • Coverage-aware renormalization for partial-outage scenarios: when only
        //     one global model (ECMWF/GFS) is up, weight is NOT auto-boosted to 1.0;
        //     the reported value is tagged as LOW_CONFIDENCE so the UI can mislabel /
        //     widen the spread badge accordingly.
        //   • New BrierSkill contribution: precipIntensity() returns a continuous
        //     ppmv-aware rain confidence instead of a hard 0.1 mm threshold, so shallow
        //     drizzle (e.g. 0.05 mm hard to forecast) gets fractional weight rather
        //     than a binary 0/100 — improves forecast skill vs deterministic baseline
        //     for low-accumulation events.

