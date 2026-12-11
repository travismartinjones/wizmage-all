// Shared by the service worker, content scripts, popup and options page.
const wzmFilterSettings = (() => {
    const targets = ['all', 'men', 'women', 'people'];
    const booleanSettings = {
        pause: 'paused', setNoEye: 'noEye', setNoPattern: 'noPattern',
        setBlackList: 'blackList', setCloseOnClick: 'closeOnClick', setAlwaysBlock: 'alwaysBlock'
    };
    const changeRoutes = new Set([...Object.keys(booleanSettings), 'setBlockTarget', 'setMaxSafe',
        'setServerUrl', 'urlListAdd', 'urlListRemove', 'setUrlList', 'pauseForTab', 'excludeForTab', 'allowSafeForDomain']);
    const api = globalThis.browser || globalThis.chrome;
    const local = api.storage.local;
    const session = api.storage.session || local;
    let pendingWrite = Promise.resolve();

    function normalize(raw = {}) {
        const settings = { ...raw };
        for (const key of Object.values(booleanSettings))
            settings[key] = settings[key] === true;
        const legacy = String(settings.unwanted || '').trim().toLowerCase();
        const target = settings.blockTarget || ({
            women: 'women', woman: 'women', 'a woman': 'women', female: 'women', females: 'women',
            men: 'men', man: 'men', 'a man': 'men', male: 'men', males: 'men',
            people: 'people', person: 'people', 'a person': 'people', crowd: 'people', 'a crowd': 'people', 'crowd of people': 'people'
        })[legacy];
        settings.blockTarget = targets.includes(target) ? target : 'all';
        const size = Number(settings.maxSafe);
        settings.maxSafe = size >= 1 && size <= 1000 ? size : 32;
        return settings;
    }

    function getDomain(url) {
        try { return new URL(url).host.toLowerCase(); }
        catch { return ''; }
    }

    function websiteEntry(url) {
        const domain = getDomain(url);
        // A single-label intranet name would otherwise be an ambiguous URL fragment.
        return /^[\w-]+(?::\d+)?$/.test(domain) && !/^localhost(?::|$)/.test(domain) ? '//' + domain : domain;
    }

    function matchesUrl(url, entry) {
        if (typeof url !== 'string' || !url || typeof entry !== 'string' || !entry.trim()) return false;
        const pattern = entry.trim().toLowerCase();
        if (/^[a-z][a-z0-9+.-]*:\/\//.test(pattern)) {
            try {
                const site = new URL(url.toLowerCase());
                const expected = new URL(pattern);
                const page = site.pathname + site.search + site.hash;
                return site.protocol === expected.protocol && site.host === expected.host &&
                    page.startsWith(expected.pathname + expected.search + expected.hash);
            } catch { return false; }
        }
        if (/^\/\/[\w-]+(?::\d+)?$/.test(pattern)) {
            const host = getDomain(url);
            return (pattern.includes(':') ? host : host.split(':')[0]) === pattern.slice(2);
        }
        // A website exception applies to that host and its subdomains. Other
        // free-text entries retain the documented URL-substring behavior.
        if (/^(?:localhost|[\w-]+(?:\.[\w-]+)+|\[[0-9a-f:]+\])(?::\d+)?$/i.test(pattern)) {
            try {
                const site = new URL(url);
                const host = /:\d+$/.test(pattern) ? site.host : site.hostname;
                return host === pattern || host.endsWith('.' + pattern);
            } catch { return false; }
        }
        return url.toLowerCase().includes(pattern);
    }

    function list(value) { return Array.isArray(value) ? value : []; }

    function effective(localData = {}, sessionData = {}, tab = {}) {
        const domain = getDomain(tab.url);
        return Object.assign(normalize(localData.settings), {
            pausedForTab: list(sessionData.pauseForTabs).includes(tab.id),
            excludedForTab: !!domain && list(sessionData.excludeForTabs).some(entry =>
                entry && entry.tabId === tab.id && entry.domain === domain),
            excluded: list(localData.urlList).some(entry => matchesUrl(tab.url, entry)),
            allowSafeDomain: list(localData.allowSafeDomains).some(entry => matchesUrl(tab.url, entry))
        });
    }

    function isActive(settings) {
        return !settings.paused && !settings.pausedForTab
            && settings.blackList === !!(settings.excluded || settings.excludedForTab);
    }

    function mapResult(result, blockTarget) {
        if (![0, 1, 2, 3].includes(result)) return -1;
        if (blockTarget === 'men') return Number(result === 1 || result === 3);
        if (blockTarget === 'women') return Number(result === 2 || result === 3);
        if (blockTarget === 'people') return Number(result !== 0);
        return 1;
    }

    function call(object, method, ...args) {
        if (globalThis.browser)
            return object[method](...args);
        return new Promise((resolve, reject) => {
            object[method](...args, value => {
                const error = api.runtime.lastError;
                if (error) reject(new Error(error.message));
                else resolve(value);
            });
        });
    }

    async function read(tab) {
        const [localData, sessionData] = await Promise.all([
            call(local, 'get', ['settings', 'urlList', 'allowSafeDomains']),
            call(session, 'get', ['pauseForTabs', 'excludeForTabs'])
        ]);
        return effective(localData, sessionData, tab);
    }

    function serialize(operation) {
        const result = pendingWrite.then(operation);
        pendingWrite = result.catch(() => {});
        return result;
    }

    async function updateList(area, key, update) {
        const data = await call(area, 'get', key);
        await call(area, 'set', { [key]: update(list(data[key])) });
    }

    function toggleEntry(entries, value, enabled, matches) {
        if (!enabled) return entries.filter(entry => !matches(entry));
        return entries.some(matches) ? entries : [...entries, value];
    }

    function applyChange(message) {
        return serialize(async () => {
            switch (message.r) {
                case 'setUrlList':
                    await call(local, 'set', { urlList: list(message.urlList) });
                    break;
                case 'urlListAdd':
                case 'urlListRemove': {
                    const adding = message.r === 'urlListAdd';
                    const entry = message.domainOnly ? websiteEntry(message.url) : message.entry || message.url;
                    if (entry) {
                        const value = entry.trim().toLowerCase();
                        await updateList(local, 'urlList', entries => toggleEntry(entries, value, adding, existing =>
                            !adding && message.url ? matchesUrl(message.url, existing) : existing.toLowerCase() === value));
                    } else if (!adding && Number.isInteger(message.index)) {
                        await updateList(local, 'urlList', entries => entries.filter((_, i) => i !== message.index));
                    } else {
                        return { ok: false };
                    }
                    break;
                }
                case 'allowSafeForDomain': {
                    const value = message.domain || websiteEntry(message.url);
                    if (!value) return { ok: false };
                    await updateList(local, 'allowSafeDomains', entries => toggleEntry(entries, value, message.toggle, entry =>
                        !message.toggle && message.url ? matchesUrl(message.url, entry) : entry.toLowerCase() === value.toLowerCase()));
                    break;
                }
                case 'pauseForTab':
                    if (!Number.isInteger(message.tabId)) return { ok: false };
                    await updateList(session, 'pauseForTabs', entries => toggleEntry(entries, message.tabId, message.toggle, id => id === message.tabId));
                    break;
                case 'excludeForTab': {
                    const domain = message.tab && getDomain(message.tab.url);
                    if (!domain || !Number.isInteger(message.tab.id)) return { ok: false };
                    const tabId = message.tab.id;
                    await updateList(session, 'excludeForTabs', entries => toggleEntry(entries, { tabId, domain }, message.toggle,
                        entry => entry && entry.tabId === tabId && entry.domain === domain));
                    break;
                }
                default: {
                    if (!changeRoutes.has(message.r)) return { ok: false };
                    const { settings } = await call(local, 'get', 'settings');
                    const next = normalize(settings);
                    if (Object.prototype.hasOwnProperty.call(booleanSettings, message.r)) next[booleanSettings[message.r]] = !!message.toggle;
                    if (message.r === 'setBlockTarget') next.blockTarget = targets.includes(message.blockTarget) ? message.blockTarget : 'all';
                    if (message.r === 'setMaxSafe') next.maxSafe = message.maxSafe;
                    if (message.r === 'setServerUrl') next.serverUrl = message.serverUrl;
                    await call(local, 'set', { settings: normalize(next) });
                }
            }
            return { ok: true };
        });
    }

    async function change(message) {
        // The worker serializes overlapping popup/options writes. Keep the
        // local fallback for browsers where the background worker is asleep.
        let response;
        try { response = await call(api.runtime, 'sendMessage', message); }
        catch { /* No worker receiver. */ }
        if (response) return response;
        const result = await applyChange(message);
        if (result.ok) {
            const affected = message.r === 'pauseForTab' ? message.tabId : message.tab && message.tab.id;
            const tabs = affected == null ? await call(api.tabs, 'query', {}) : [await call(api.tabs, 'get', affected)];
            await Promise.all(tabs.map(async tab => {
                const settings = await read(tab);
                await call(api.tabs, 'sendMessage', tab.id, { r: 'refreshSettings', topTabUrl: tab.url, settings }).catch(() => {});
            }));
        }
        return result;
    }

    function forgetTab(tabId) {
        return serialize(async () => {
            const data = await call(session, 'get', ['pauseForTabs', 'excludeForTabs']);
            const pauses = list(data.pauseForTabs);
            const excludes = list(data.excludeForTabs);
            if (pauses.includes(tabId) || excludes.some(entry => entry && entry.tabId === tabId)) {
                await call(session, 'set', {
                    pauseForTabs: pauses.filter(id => id !== tabId),
                    excludeForTabs: excludes.filter(entry => entry && entry.tabId !== tabId)
                });
            }
        });
    }

    return { normalize, effective, matchesUrl, getDomain, isActive, mapResult,
        api, call, read, change, applyChange, changeRoutes, forgetTab };
})();
