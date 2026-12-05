        // --- COMPUTE WORKER BRIDGE ---
        let computeWorker = null;
        let workerMessageId = 0;
        const workerPending = new Map();

        function initComputeWorker() {
            if (computeWorker) return;
            try {
                computeWorker = new Worker('./worker.js');
                computeWorker.onmessage = (e) => {
                    const { messageId, result, error } = e.data;
                    const pending = workerPending.get(messageId);
                    if (!pending) return;
                    workerPending.delete(messageId);
                    if (pending.timer) clearTimeout(pending.timer);
                    if (pending.onComplete) pending.onComplete();
                    if (error) pending.reject(new Error(error));
                    else pending.resolve(result);
                };
                computeWorker.onerror = (e) => {
                    // Fatal worker error — reject every in-flight task so callers
                    // stop hanging. Previously this just logged and the promises hung
                    // forever because the message that was sent never got a reply.
                    console.warn('Compute worker fatal error:', e.message);
                    for (const [id, pending] of workerPending) {
                        if (pending.timer) clearTimeout(pending.timer);
                        if (pending.onComplete) pending.onComplete();
                        pending.reject(new Error('Worker fatal: ' + (e.message || 'unknown')));
                    }
                    workerPending.clear();
                    computeWorker = null;
                };
            } catch (e) { console.warn('Compute worker unavailable:', e); }
        }

        // Default per-task timeout. The longest worker jobs (polyline decode for
        // very long routes, overpass parsing for dense areas) finish well under
        // 5 s; anything beyond that is a hung worker we should reject rather than
        // hang the whole caller chain (e.g. an aborted route fetch awaiting
        // CALCULATE_NODES).
        const WORKER_TASK_TIMEOUT_MS = 25000;

        function workerTask(type, payload, options = {}) {
            initComputeWorker();
            if (!computeWorker) return Promise.reject(new Error('Compute worker unavailable'));
            const messageId = ++workerMessageId;
            const timeoutMs = options.timeoutMs || WORKER_TASK_TIMEOUT_MS;
            const signal = options.signal;
            if (signal && signal.aborted) return Promise.reject(new Error(`Worker task "${type}" aborted before dispatch`));
            return new Promise((resolve, reject) => {
                let timer = setTimeout(() => {
                    // PERF: onComplete() removes the abort listener — the timeout
                    // branch previously skipped it, leaving the closure (holding
                    // reject/timer) attached to the signal until the controller was
                    // replaced.
                    const p = workerPending.get(messageId);
                    if (p) {
                        workerPending.delete(messageId);
                        p.onComplete?.();
                        reject(new Error(`Worker task "${type}" timed out after ${timeoutMs}ms`));
                    }
                }, timeoutMs);
                // External abort — reject immediately and let the worker's late
                // response (if it ever arrives) be a no-op since onmessage looks up
                // by messageId and we've already deleted the pending entry.
                let abortHandler = null;
                if (signal) {
                    abortHandler = () => {
                        const p = workerPending.get(messageId);
                        if (p) {
                            workerPending.delete(messageId);
                            clearTimeout(timer);
                            p.onComplete?.();
                            reject(new Error(`Worker task "${type}" aborted`));
                        }
                    };
                    signal.addEventListener('abort', abortHandler, { once: true });
                }
                workerPending.set(messageId, {
                    resolve, reject, timer,
                    onComplete: () => {
                        if (timer) clearTimeout(timer);
                        if (abortHandler && signal) signal.removeEventListener('abort', abortHandler);
                    }
                });
                computeWorker.postMessage({ type, messageId, payload });
            });
        }

