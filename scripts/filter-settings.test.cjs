const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function extension(respond, timeoutMs = 15000, workerGlobals = {}) {
    const event = () => {
        const listeners = [];
        return {
            addListener(fn) { listeners.push(fn); },
            emit(...args) { return listeners.map(fn => fn(...args)); }
        };
    };
    const onChanged = event();
    const area = name => {
        const values = {};
        return {
            async get(keys) {
                return structuredClone(Object.fromEntries([].concat(keys).map(key => [key, values[key]])));
            },
            async set(items) {
                const changes = {};
                for (const key of Object.keys(items))
                    changes[key] = { oldValue: values[key], newValue: items[key] };
                Object.assign(values, structuredClone(items));
                await Promise.all(onChanged.emit(changes, name));
            }
        };
    };
    const tabs = [
        { id: 0, url: 'https://allowed.test/path' },
        { id: 42, url: 'https://another.test/path' }
    ];
    const messages = [];
    const browser = {
        storage: { local: area('local'), session: area('session'), onChanged },
        tabs: {
            async query() { return tabs; },
            async get(id) { return tabs.find(tab => tab.id === id); },
            async sendMessage(id, msg) { messages.push({ id, msg }); },
            onRemoved: event(), onUpdated: event()
        },
        runtime: {
            onMessage: event(),
            getURL(file) { return 'safari-web-extension://wizmage/' + file; },
            sendMessage(message, sender = {}) {
                return new Promise(resolve => this.onMessage.emit(message, sender, resolve));
            }
        }
    };
    const root = path.resolve(__dirname, '..');
    const sockets = [];
    class ClassifierSocket {
        static OPEN = 1;
        constructor(url) {
            if (!respond) throw new Error('Unexpected network request');
            this.url = url;
            sockets.push(this);
            queueMicrotask(() => { this.readyState = 1; this.onopen(); });
        }
        send(data) {
            const { requests } = JSON.parse(data);
            if (requests) respond(this, requests);
        }
        reply(results) { this.onmessage({ data: JSON.stringify({ results }) }); }
        close() { this.readyState = 3; this.onclose(); }
    }
    const context = vm.createContext({ browser, URL, clearTimeout, clearInterval,
        setTimeout: (fn, delay) => setTimeout(fn, delay === 15000 ? timeoutMs : delay),
        setInterval: (fn, delay) => setInterval(fn, delay).unref(),
        WebSocket: ClassifierSocket, ...workerGlobals,
        importScripts(...files) {
            for (const file of files)
                vm.runInContext(readFileSync(path.join(root, file), 'utf8'), context);
        }
    });
    context.importScripts('service_worker.js');
    return {
        policy: vm.runInContext('wzmFilterSettings', context),
        sockets,
        send: browser.runtime.sendMessage.bind(browser.runtime), browser, tabs, messages
    };
}

test('pause and site/tab list precedence for each image target and safe-domain mode', () => {
    const { policy, tabs: [tab] } = extension();
    for (const blockTarget of ['all', 'men', 'women', 'people']) {
        for (let flags = 0; flags < 128; flags++) {
            const [paused, pauseTab, blackList, siteListed, tabListed, alwaysBlock, allowSafe] =
                Array.from({ length: 7 }, (_, bit) => !!(flags & (1 << bit)));
            const effective = policy.effective({
                settings: { paused, blackList, alwaysBlock, blockTarget },
                urlList: siteListed ? ['allowed.test'] : [],
                allowSafeDomains: allowSafe ? ['allowed.test'] : []
            }, {
                pauseForTabs: pauseTab ? [tab.id] : [],
                excludeForTabs: tabListed ? [{ tabId: tab.id, domain: 'allowed.test' }] : []
            }, tab);
            const listed = siteListed || tabListed;
            assert.equal(effective.allowSafeDomain, allowSafe);
            assert.equal(effective.blockTarget, blockTarget);
            assert.equal(policy.isActive(effective), !paused && !pauseTab && (blackList ? listed : !listed));
        }
    }
});

test('site exceptions use hostname boundaries, ports, subdomains and URL fragments', () => {
    const { policy } = extension();
    for (const url of ['https://allowed.test/a', 'https://child.allowed.test:8080/a'])
        assert.equal(policy.matchesUrl(url, 'Allowed.Test'), true);
    for (const url of ['https://disallowed.test/', 'https://allowed.test.wrong/', 'https://wrong.test/?next=allowed.test'])
        assert.equal(policy.matchesUrl(url, 'allowed.test'), false);
    assert.equal(policy.matchesUrl('https://allowed.test/gallery/item', 'https://allowed.test/gallery'), true);
    assert.equal(policy.matchesUrl('https://wrong.test/?next=https://allowed.test/gallery', 'https://allowed.test/gallery'), false);
    assert.equal(policy.matchesUrl('https://localhost:9000', 'localhost:9001'), false);
    assert.equal(policy.matchesUrl('http://[::1]:9000', '[::1]:9000'), true);
    assert.equal(policy.matchesUrl('https://another.test/GALLERY/photo', '/gallery/'), true);
    assert.equal(policy.matchesUrl('https://another.test/path', null), false);
});

test('persisted defaults, legacy targets, invalid sizes and classifier errors fail closed', () => {
    const { policy } = extension();
    assert.equal(policy.normalize().blockTarget, 'all');
    assert.equal(policy.normalize({ unwanted: 'A Woman' }).blockTarget, 'women');
    assert.equal(policy.normalize({ unwanted: 'a man', blockTarget: 'people' }).blockTarget, 'people');
    assert.equal(policy.normalize({ blockTarget: 'unknown' }).blockTarget, 'all');
    for (const maxSafe of [0, -1, 'garbage', 1001, null])
        assert.equal(policy.normalize({ maxSafe }).maxSafe, 32);
    for (const [target, expected] of Object.entries({
        all: [1, 1, 1, 1], men: [0, 1, 0, 1], women: [0, 0, 1, 1], people: [0, 1, 1, 1]
    })) {
        expected.forEach((decision, result) => assert.equal(policy.mapResult(result, target), decision));
        for (const invalid of [-1, 4, 0.5, NaN, null, '0', false, {}, undefined])
            assert.equal(policy.mapResult(invalid, target), -1);
    }
});

test('concurrent setting writes and list deletions preserve unrelated choices', async () => {
    const { policy, send, tabs: [tab] } = extension();
    await Promise.all([
        send({ r: 'setAlwaysBlock', toggle: true }), send({ r: 'setMaxSafe', maxSafe: 84 }),
        send({ r: 'setBlockTarget', blockTarget: 'men' }), send({ r: 'setNoEye', toggle: true }),
        send({ r: 'urlListAdd', domainOnly: true, url: tab.url }), send({ r: 'urlListAdd', url: 'another.test' })
    ]);
    const settings = await send({ r: 'getSettings', tab });
    assert.equal(settings.alwaysBlock, true);
    assert.equal(settings.maxSafe, 84);
    assert.equal(settings.noEye, true);
    assert.equal(settings.blockTarget, 'men');
    assert.equal(settings.excluded, true);
    await send({ r: 'urlListRemove', entry: 'allowed.test' });
    assert.deepEqual(Array.from(await send({ r: 'getUrlList' })), ['another.test']);
    assert.equal(policy.isActive(await send({ r: 'getSettings', tab })), true);
});

test('worker uses top-level URL for child frames and releases closed tab IDs', async () => {
    const { send, tabs: [tab, other], browser, messages } = extension();
    await send({ r: 'excludeForTab', tab, toggle: true });
    await send({ r: 'pauseForTab', tabId: tab.id, toggle: true });
    const child = await send({ r: 'getSettings' }, { tab, frameId: 1, url: other.url });
    assert.equal(child.excludedForTab, true);
    assert.equal(child.pausedForTab, true);
    const changedSite = await send({ r: 'getSettings' }, { tab, frameId: 0, url: other.url });
    assert.equal(changedSite.excludedForTab, false);
    assert.equal(changedSite.pausedForTab, true);
    assert.deepEqual([...new Set(messages.map(entry => entry.id))], [tab.id]);
    await Promise.all(browser.tabs.onRemoved.emit(tab.id));
    const reopened = await send({ r: 'getSettings', tab });
    assert.equal(reopened.excludedForTab, false);
    assert.equal(reopened.pausedForTab, false);

    messages.length = 0;
    await send({ r: 'pause', toggle: true });
    assert.deepEqual(messages.map(entry => entry.id).sort(), [tab.id, other.id].sort());
    messages.length = 0;
    browser.tabs.onUpdated.emit(other.id, { url: 'https://another.test/gallery' });
    assert.deepEqual(messages.map(entry => entry.id), [other.id]);
});

test('popup reveal is acknowledged by the selected tab', async () => {
    const { send, browser, tabs: [tab, other] } = extension();
    const popup = { url: browser.runtime.getURL('popup.htm') };
    const command = { r: 'showTabMedia', tabId: tab.id };
    let deliveries = 0;
    browser.tabs.sendMessage = async (id, message) => {
        deliveries++;
        assert.equal(id, tab.id);
        assert.equal(message.r, 'showImages');
        return { ok: true };
    };
    assert.equal((await send(command, { tab: other, url: other.url })).ok, false);
    assert.equal((await send(command, popup)).ok, true);
    assert.equal(deliveries, 1);
    browser.tabs.sendMessage = async () => undefined;
    assert.equal((await send(command, popup)).ok, false);
});

test('OfferUp cross-origin photos reach native classification only from the allowed site and CDNs', async () => {
    const photo = 'https://images.offerup.com/listing.jpg';
    const sender = { url: 'https://offerup.com/search?q=computer' };
    const fetches = [];
    let response;
    const { send, browser } = extension(undefined, undefined, {
        AbortController, Blob,
        FileReader: class {
            async readAsDataURL(blob) {
                this.result = 'data:application/octet-stream;base64,' + Buffer.from(await blob.arrayBuffer()).toString('base64');
                this.onload();
            }
        },
        async fetch(url, options) {
            fetches.push(url);
            assert.equal(options.credentials, 'omit');
            assert.equal(options.redirect, 'error');
            return response;
        }
    });
    let calls = 0;
    let containsPerson = false;
    browser.runtime.sendNativeMessage = async (_app, message) => {
        calls++;
        assert.equal(message.command, 'classifyLocalImage');
        assert.equal(message.base64, Buffer.from('thumbnail').toString('base64'));
        return { ok: true, containsPerson };
    };
    const classify = (imageUrl, from = sender) => send({ r: 'classifyLocalImage', imageUrl }, from);
    for (const [imageUrl, from] of [
        [photo, {}], [photo, { url: 'https://someofferup.com/' }], [photo, { url: 'http://offerup.com/' }],
        ['https://images.offerup.com.other.test/listing.jpg'], ['https://images.offerup.com@other.test/a'],
        ['https://account@images.offerup.com/a'], ['https://offerup.com/private'], ['http://images.offerup.com/a']
    ]) assert.equal((await classify(imageUrl, from)).ok, false);
    assert.equal(fetches.length, 0);
    for (const url of [photo, 'https://static.offerup.com/photo.webp']) {
        response = new Response('thumbnail', { headers: { 'Content-Type': 'image/' + (containsPerson ? 'webp' : 'jpeg') } });
        assert.deepEqual(await classify(url, { url: 'https://www.offerup.com/listings' }), { ok: true, containsPerson });
        containsPerson = true;
    }
    assert.equal(calls, 2);
    for (const reply of [
        new Response('missing', { status: 404 }), new Response('<html>'),
        new Response('too large', { headers: { 'Content-Type': 'image/png', 'Content-Length': 4194305 } }),
        new Response(new Uint8Array(4194305), { headers: { 'Content-Type': 'image/jpeg' } })
    ]) {
        response = reply;
        assert.equal((await classify(photo)).ok, false);
    }
    assert.equal(calls, 2);
});

test('worker maps cached results to the requested target and isolates servers', async () => {
    const exchanges = [];
    const { send } = extension((socket, requests) => {
        exchanges.push(socket.url);
        socket.reply(requests.map(({ id }) => ({ id, result: socket.url === server ? 2 : 1 })));
    });
    const imgUrl = 'https://photo.test/test.jpg';
    const server = 'wss://classifier.test/ws';
    await send({ r: 'setBlockTarget', blockTarget: 'men' });
    await send({ r: 'setServerUrl', serverUrl: server });
    assert.equal(await send({ r: 'getAnalyzeResponse', imgUrl }), 0);
    assert.equal(await send({ r: 'getAnalyzeResponse', imgUrl, blockTarget: 'women' }), 1);
    assert.equal(await send({ r: 'getAnalyzeResponse', imgUrl, blockTarget: 'people' }), 1);
    await send({ r: 'setServerUrl', serverUrl: 'wss://second.test/ws' });
    assert.equal(await send({ r: 'getAnalyzeResponse', imgUrl }), 1);
    assert.deepEqual(exchanges, [server, 'wss://second.test/ws']);
});

test('silent socket times out, ignores late answers and backs off new connections', async () => {
    let lateReply;
    const { sockets, send } = extension((socket, requests) => {
        lateReply = () => socket.reply(requests.map(({ id }) => ({ id, result: 0 })));
    }, 100);
    await send({ r: 'setBlockTarget', blockTarget: 'people' });
    const request = { r: 'getAnalyzeResponse', imgUrl: 'https://photo.test/sample.png' };
    assert.equal(await send(request), -1);
    lateReply();
    assert.equal(await send(request), -1);
    assert.equal(sockets.length, 1);
});

test('concurrent classifications share exact pending sources and ignore malformed answers', async () => {
    const packets = [];
    const { send } = extension((socket, requests) => {
        packets.push(requests.map(req => req.url));
        socket.reply(requests.map(({ id, url }) => ({ id, result: url.includes('bad') ? '0' : 2 })));
    });
    await send({ r: 'setBlockTarget', blockTarget: 'people' });
    const imgUrl = 'data:image/png;base64,abc';
    const decisions = await Promise.all(['men', 'women', 'people'].map(blockTarget =>
        send({ r: 'getAnalyzeResponse', imgUrl, blockTarget })));
    assert.deepEqual(decisions, [0, 1, 1]);
    assert.deepEqual(packets, [[imgUrl]]);
    assert.equal(await send({ r: 'getAnalyzeResponse', imgUrl: imgUrl + 'bad' }), -1);
    assert.equal(await send({ r: 'getAnalyzeResponse', imgUrl }), 1);
    assert.equal(packets.length, 3);
});
