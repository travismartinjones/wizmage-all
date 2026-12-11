// Each extension context owns one connection. The worker shares results across
// tabs; Safari and contexts without a worker use the same protocol directly.
const wzmImageClassifier = (() => {
    const defaultServer = 'wss://aiserver.wizmage.com:5002/ws';
    const timeoutMs = 15000;
    const batchSize = 32;
    const cache = new Map();
    const byUrl = new Map();
    const byId = new Map();
    let serverUrl, socket, flushTimer, heartbeat, nextId = 0;
    let queue = [], retryAt = 0, retryDelay = 1000, lastRequest = 0;

    function finish(request, result) {
        clearTimeout(request.timer);
        byUrl.delete(request.url);
        byId.delete(request.id);
        const valid = [0, 1, 2, 3].includes(result);
        if (valid && !request.url.startsWith('data:')) {
            if (cache.size >= 10000) cache.delete(cache.keys().next().value);
            cache.set(request.url, result);
        }
        request.resolve(valid ? result : -1);
    }

    function disconnect(failed) {
        const previous = socket;
        socket = null;
        clearTimeout(flushTimer);
        clearInterval(heartbeat);
        flushTimer = null;
        queue = [];
        for (const request of byId.values()) finish(request, -1);
        if (previous) {
            try { previous.close(); } catch { /* Already closed. */ }
        }
        if (failed) {
            retryAt = Date.now() + retryDelay;
            retryDelay = Math.min(30000, retryDelay * 2);
        }
    }

    function reset() {
        disconnect(false);
        cache.clear();
        retryAt = 0;
        retryDelay = 1000;
    }

    function flush() {
        clearTimeout(flushTimer);
        flushTimer = null;
        if (!socket || socket.readyState !== WebSocket.OPEN) return;
        try {
            while (queue.length) {
                const requests = queue.splice(0, batchSize).map(({ id, url, pageUrl }) => ({ id, url, pageUrl }));
                socket.send(JSON.stringify({ requests }));
            }
        } catch { disconnect(true); }
    }

    function connect() {
        if (socket) return true;
        if (Date.now() < retryAt) return false;
        let connection;
        try { connection = new WebSocket(serverUrl); }
        catch { disconnect(true); return false; }
        socket = connection;
        connection.onopen = () => {
            if (socket !== connection) return;
            flush();
            if (socket !== connection) return;
            heartbeat = setInterval(() => {
                if (Date.now() - lastRequest >= 5 * 60000) {
                    disconnect(false);
                    return;
                }
                try { connection.send(JSON.stringify({ ping: 1 })); }
                catch { disconnect(true); }
            }, 25000);
        };
        connection.onclose = connection.onerror = () => {
            if (socket === connection) disconnect(true);
        };
        connection.onmessage = event => {
            if (socket !== connection) return;
            let message;
            try { message = JSON.parse(event.data); } catch { return; }
            if (!message || !Array.isArray(message.results)) return;
            for (const item of message.results) {
                const request = item && byId.get(item.id);
                if (request) {
                    finish(request, item.result);
                    retryDelay = 1000;
                }
            }
        };
        return true;
    }

    async function classify(url, pageUrl, settings) {
        if (settings.blockTarget === 'all') return 1;
        if (typeof url !== 'string' || !url) return -1;
        const endpoint = settings.serverUrl || defaultServer;
        if (endpoint !== serverUrl) {
            reset();
            serverUrl = endpoint;
        }
        if (cache.has(url)) return wzmFilterSettings.mapResult(cache.get(url), settings.blockTarget);
        if (!connect()) return -1;
        lastRequest = Date.now();
        let request = byUrl.get(url);
        if (!request) {
            request = { id: ++nextId, url, pageUrl };
            request.promise = new Promise(resolve => { request.resolve = resolve; });
            request.timer = setTimeout(() => disconnect(true), timeoutMs);
            byUrl.set(url, request);
            byId.set(request.id, request);
            queue.push(request);
            if (queue.length >= batchSize) flush();
            else if (!flushTimer) flushTimer = setTimeout(flush, 50);
        }
        return wzmFilterSettings.mapResult(await request.promise, settings.blockTarget);
    }

    return { classify, reset, timeoutMs };
})();
