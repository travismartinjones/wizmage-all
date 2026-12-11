importScripts('filter-settings.js', 'image-classifier.js');
const { api, call } = wzmFilterSettings;
const storageLocal = api.storage.local;
const storageSession = api.storage.session || storageLocal;

const swLogKey = 'wzmSwLog';
function recordSwLog(event, detail) {
    try {
        call(storageLocal, 'set', {
            [swLogKey]: {
                ts: Date.now(),
                event,
                detail: detail || null
            }
        }).catch(() => {});
    } catch (err) {
        // Ignore logging failures.
    }
}

try {
    recordSwLog('start', { ua: (typeof navigator !== 'undefined' && navigator.userAgent) ? navigator.userAgent : '' });
} catch (err) {
    // ignore
}

if (typeof self !== 'undefined' && self.addEventListener) {
    self.addEventListener('error', (e) => {
        recordSwLog('error', {
            message: e && e.message ? e.message : 'unknown',
            filename: e && e.filename ? e.filename : '',
            lineno: e && e.lineno ? e.lineno : 0,
            colno: e && e.colno ? e.colno : 0
        });
    });
    self.addEventListener('unhandledrejection', (e) => {
        recordSwLog('unhandledrejection', {
            reason: e && e.reason ? (e.reason.message || String(e.reason)) : 'unknown'
        });
    });
}

if (api.runtime.onConnect) {
    api.runtime.onConnect.addListener((port) => {
        recordSwLog('connect', { name: port && port.name ? port.name : '' });
        if (port && port.onDisconnect) {
            port.onDisconnect.addListener(() => {
                recordSwLog('disconnect', { name: port && port.name ? port.name : '' });
            });
        }
    });
}

if (api.tabs.onRemoved) api.tabs.onRemoved.addListener(wzmFilterSettings.forgetTab);
if (storageSession === storageLocal && api.runtime.onStartup) {
    api.runtime.onStartup.addListener(() => call(storageLocal, 'remove', ['pauseForTabs', 'excludeForTabs']));
}

function refreshTab(tabId) {
    // Internal browser pages and tabs mid-navigation have no content receiver.
    return call(api.tabs, 'sendMessage', tabId, { r: 'refreshSettings' }).catch(() => {});
}

api.storage.onChanged.addListener(async (changes, area) => {
    if (area === 'local' && (changes.settings || changes.urlList || changes.allowSafeDomains)) {
        if (changes.settings && changes.settings.oldValue?.serverUrl !== changes.settings.newValue?.serverUrl)
            wzmImageClassifier.reset();
        const tabs = await call(api.tabs, 'query', {});
        await Promise.all(tabs.map(tab => refreshTab(tab.id)));
        return;
    }
    if (area !== 'session' && !(area === 'local' && storageSession === storageLocal)) return;
    const tabIds = new Set();
    for (const key of ['pauseForTabs', 'excludeForTabs']) {
        const change = changes[key];
        if (!change) continue;
        for (const entry of [...(change.oldValue || []), ...(change.newValue || [])])
            tabIds.add(key === 'pauseForTabs' ? entry : entry.tabId);
    }
    await Promise.all(Array.from(tabIds, refreshTab));
});

if (api.tabs.onUpdated) {
    api.tabs.onUpdated.addListener((tabId, change) => {
        if (change.url) refreshTab(tabId);
    });
}

api.runtime.onMessage.addListener(function (request, sender, sendResponse) {
    const responseMessages = [
        'wzmPing',
        'showTabMedia',
        'getUrlList',
        'getSettings',
        'getAnalyzeResponse',
        'classifyLocalImage',
        ...wzmFilterSettings.changeRoutes
    ];
    const shouldRespond = !!request && typeof request.r === 'string' && responseMessages.indexOf(request.r) !== -1;

    Promise.resolve(handle()).catch((err) => {
        recordSwLog('message-error', { route: request && request.r, message: err && err.message ? err.message : String(err) });
        if (shouldRespond) {
            try { sendResponse(request && request.r === 'getAnalyzeResponse' ? -1 : { ok: false }); } catch (sendErr) { /* ignore */ }
        }
    });
    return shouldRespond;

    async function handle() {
        if (!request || typeof request.r !== 'string')
            return;

        if (wzmFilterSettings.changeRoutes.has(request.r)) {
            const response = await wzmFilterSettings.applyChange(request);
            sendResponse(response);
            return;
        }

        switch (request.r) {
            case 'showTabMedia': {
                if (sender.url !== api.runtime.getURL('popup.htm') || !Number.isInteger(request.tabId)) {
                    sendResponse({ ok: false });
                    break;
                }
                const result = await call(api.tabs, 'sendMessage', request.tabId, { r: 'showImages' });
                sendResponse(result || { ok: false });
                break;
            }
            case 'wzmPing':
                sendResponse({ ok: true, ts: Date.now(), hasWebSocket: typeof WebSocket !== 'undefined' });
                break;
            case 'getUrlList': {
                let { urlList } = await call(storageLocal, 'get', 'urlList');
                sendResponse(Array.isArray(urlList) ? urlList : []);
                break;
            }
            case 'getSettings': {
                let tab = request.tab || (sender && sender.tab);
                if (!request.tab && tab && sender.frameId === 0 && sender.url)
                    tab = { ...tab, url: sender.url };
                if (tab && !tab.url)
                    tab = await call(api.tabs, 'get', tab.id);
                sendResponse(await wzmFilterSettings.read(tab));
                break;
            }
            case 'setColorIcon':
                if (!sender || !sender.tab || typeof sender.tab.id !== 'number')
                    break;
                if (api.action && api.action.setIcon)
                    api.action.setIcon({ path: request.toggle ? 'icon.png' : 'icon-d.png', tabId: sender.tab.id });
                else if (api.browserAction && api.browserAction.setIcon)
                    api.browserAction.setIcon({ path: request.toggle ? 'icon.png' : 'icon-d.png', tabId: sender.tab.id });
                break;
            case 'getAnalyzeResponse': {
                if (!request.imgUrl || typeof WebSocket === 'undefined') {
                    sendResponse(-1);
                    break;
                }
                const data = await call(storageLocal, 'get', 'settings');
                const current = wzmFilterSettings.normalize(data.settings);
                const blockTarget = request.blockTarget || current.blockTarget;
                if (current.blockTarget === 'all' || blockTarget === 'all') {
                    sendResponse(1);
                    break;
                }
                sendResponse(await wzmImageClassifier.classify(request.imgUrl, request.pageUrl, { ...current, blockTarget }));
                break;
            }
            case 'classifyLocalImage': {
                const base64 = request.base64 ?? await readOfferUpImage(request.imageUrl, sender.url);
                sendResponse(typeof base64 === 'string' && base64 ? await classifyLocalImage(base64) : { ok: false });
                break;
            }
        }
    }
});

// OfferUp loads photos from a separate public origin without canvas CORS
// access. Only the classification result goes back to the content script.
async function readOfferUpImage(imageUrl, pageUrl) {
    if (!imageUrl || !pageUrl) return null;
    const page = new URL(pageUrl), image = new URL(imageUrl);
    if (page.protocol !== 'https:' || !(page.hostname === 'offerup.com' || page.hostname.endsWith('.offerup.com')) ||
        !['https://images.offerup.com', 'https://static.offerup.com'].includes(image.origin) || image.username || image.password)
        return null;

    const limit = 4 * 1024 * 1024;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000);
    try {
        const response = await fetch(image.href, {
            credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', signal: controller.signal
        });
        if (!response.ok || !response.body || !/^image\/(jpeg|png|webp)(?:;|$)/i.test(response.headers.get('Content-Type') || '') ||
            Number(response.headers.get('Content-Length')) > limit)
            return null;
        const reader = response.body.getReader();
        const chunks = [];
        let size = 0;
        for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            size += value.byteLength;
            if (size > limit) return null;
            chunks.push(value);
        }
        const file = new FileReader();
        const encoded = new Promise((resolve, reject) => {
            file.onload = () => resolve(file.result.slice(file.result.indexOf(',') + 1));
            file.onerror = () => reject(file.error);
        });
        file.readAsDataURL(new Blob(chunks));
        return await encoded;
    } finally {
        clearTimeout(timeout);
        controller.abort();
    }
}

function classifyLocalImage(base64) {
    return new Promise(resolve => {
        const sendNativeMessage = api.runtime.sendNativeMessage;
        if (typeof sendNativeMessage !== 'function') {
            resolve({ ok: false });
            return;
        }

        let completed = false;
        const finish = response => {
            if (completed)
                return;
            completed = true;
            clearTimeout(timer);
            resolve(response && response.ok && typeof response.containsPerson === 'boolean' ? response : { ok: false });
        };
        const timer = setTimeout(() => finish({ ok: false }), 10000);

        call(api.runtime, 'sendNativeMessage', 'com.travismartinjones.WizmageImageHider',
            { command: 'classifyLocalImage', base64 }).then(finish, () => finish({ ok: false }));
    });
}
