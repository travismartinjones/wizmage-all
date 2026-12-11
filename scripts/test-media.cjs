// Browser regression tests. Requires playwright, ws, and Playwright's Chromium.
// Run with node --test scripts/test-media.cjs after playwright install chromium.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { chromium } = require('playwright');
const { WebSocketServer } = require('ws');

const fixture = `<!doctype html><style>
    img,video,.photo { width: 100px; height: 80px }
    .photo { background: url(/women.svg) center / cover }
    #tiny { width: 24px; height: 24px }
</style>
<img id="men" src="/men.svg"><img id="women" src="/women.svg">
<img id="safe" src="/safe.svg"><img id="unknown" src="/unknown.svg">
<img id="tiny" src="/men.svg">
<picture><source srcset="/men.svg"><img id="responsive" src="/safe.svg"></picture>
<main id="bg" class="photo"></main><video id="clip" muted autoplay></video>`;

const shapes = '<symbol id="green" viewBox="0 0 20 20"><path fill="lime" d="M0 0h20v20H0z"/></symbol>' +
    '<symbol id="red" viewBox="0 0 20 20"><circle fill="red" cx="10" cy="10" r="9"/></symbol>';
const vectors = `<!doctype html><style>svg.icon {width:20px;height:20px;--tint:lime}</style>
    <svg width="0" height="0"><defs>${shapes}</defs></svg>
    <svg class="icon" id="path" viewBox="0 0 20 20"><path fill="var(--tint)" d="M0 0h20v20H0z"/></svg>
    <svg class="icon" id="local" viewBox="0 0 20 20"><use href="#green"/></svg>
    <svg class="icon" id="external" viewBox="0 0 20 20"><use href="/sprite.svg#green"/></svg>
    <svg class="icon" id="match" viewBox="0 0 20 20"><use href="/sprite.svg#red"/></svg>
    <svg class="icon" id="missing"><use href="/sprite.svg#missing"/></svg>
    <svg class="icon" id="gradient" viewBox="0 0 20 20"><style>#gradient stop {stop-color:lime}</style>
        <defs><linearGradient id="paint"><stop offset="0"/><stop offset="1"/></linearGradient>
        <clipPath id="bounds"><rect width="20" height="20"/></clipPath></defs>
        <g clip-path="url(#bounds)"><path d="M0 0h20v20H0z" fill="url(#paint)"/></g></svg>
    <svg class="icon" id="blank"><path/></svg>
    <svg class="icon" id="dynamic"><circle r="4"><animate attributeName="r" values="1;4" dur="1s"/></circle></svg>
    <video id="clip" autoplay muted></video>`;
const videoFixture = `<!doctype html><video id="startup" controls autoplay muted width="320" height="160"></video>
<script>
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 16;
    const ctx = canvas.getContext('2d');
    function makeStream() {
        const stream = canvas.captureStream(10);
        requestAnimationFrame(() => ctx.fillRect(0, 0, 16, 16));
        return stream;
    }
    const first = document.getElementById('startup');
    window.nativeStarts = 0;
    first.addEventListener('play', () => nativeStarts++);
    first.srcObject = makeStream();
    window.playResult = video => video.play().then(() => 'playing', error => error.name);
    window.initialPlayback = playResult(first);
</script>`;

test('filtering settings, source changes, reveal and live tab policy in Chromium', {timeout: 120000}, async t => {
    const server = http.createServer((req, res) => {
        if (req.url === '/vectors') {
            res.setHeader('Content-Type', 'text/html');
            res.end(vectors);
        } else if (req.url === '/sprite.svg') {
            res.setHeader('Content-Type', 'image/svg+xml');
            res.end('<svg xmlns="http://www.w3.org/2000/svg">' + shapes + '</svg>');
        } else if (req.url.includes('.svg')) {
            res.setHeader('Content-Type', 'image/svg+xml');
            res.end('<svg xmlns="http://www.w3.org/2000/svg" width="100" height="80"><rect width="100%" height="100%" fill="red"/></svg>');
        } else if (req.url === '/xhtml') {
            res.setHeader('Content-Type', 'application/xhtml+xml');
            res.end('<html xmlns="http://www.w3.org/1999/xhtml"><head><title>XHTML</title></head><body><img id="men" width="100" height="80" src="/men.svg"/><video id="clip" poster="/safe.svg"/></body></html>');
        } else {
            res.setHeader('Content-Type', 'text/html');
            res.end(req.url === '/single' ? '<img id="men" width="100" height="80" src="/men.svg">' : req.url === '/video-startup' ? videoFixture : fixture);
        }
    });
    const classifier = new WebSocketServer({server});
    classifier.on('connection', connection => connection.on('message', async message => {
        const packet = JSON.parse(message);
        if (!packet.requests) return;
        const results = await Promise.all(packet.requests.map(async ({id, url}) => {
            if (url.startsWith('data:image/png;base64,')) {
                const result = await page.evaluate(async png => {
                    const img = new Image();
                    img.src = png;
                    await img.decode();
                    const ctx = document.createElement('canvas').getContext('2d');
                    ctx.drawImage(img, 0, 0, 10, 10);
                    const [r, g] = ctx.getImageData(5, 5, 1, 1).data;
                    return g > 240 && r < 15 ? 0 : r > 240 && g < 15 ? 1 : -1;
                }, url);
                return {id, result};
            }
            const file = new URL(url).pathname;
            const result = {'/safe.svg': 0, '/men.svg': 1, '/women.svg': 2}[file] ?? -1;
            return {id, result};
        }));
        connection.send(JSON.stringify({results}));
    }));
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => {
        for (const connection of classifier.clients) connection.terminate();
        classifier.close();
        server.closeAllConnections();
        server.close();
    });
    const origin = 'http://127.0.0.1:' + server.address().port;
    const extension = path.resolve(process.env.WIZMAGE_EXTENSION_PATH || path.join(__dirname, '..'));
    const context = await chromium.launchPersistentContext('', {
        channel: 'chromium', headless: true,
        args: ['--disable-extensions-except=' + extension, '--load-extension=' + extension, '--autoplay-policy=no-user-gesture-required']
    });
    t.after(() => context.close());
    const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const serverUrl = origin.replace('http:', 'ws:');
    await worker.evaluate(serverUrl => chrome.storage.local.set({settings: {serverUrl}}), serverUrl);
    await page.goto(origin);

    async function configure(settings, exceptions = {}) {
        await worker.evaluate(({settings, exceptions}) => chrome.storage.local.set({
            settings, urlList: [], allowSafeDomains: [], ...exceptions
        }), {settings: {...settings, serverUrl}, exceptions});
    }
    async function assertMasks(expected, target = page) {
        await target.waitForFunction(expected => Object.entries(expected).every(([id, blocked]) => {
            const el = document.getElementById(id);
            if (!el) return false;
            const style = getComputedStyle(el);
            const masked = el.tagName === 'MAIN' ? !style.backgroundImage.includes('/women.svg')
                : parseFloat(style.objectPosition) <= -1000000 || style.opacity === '0' || style.visibility === 'hidden' || style.content.includes('data:image/');
            return masked === blocked;
        }), expected, {timeout: 5000}).catch(async error => {
            const actual = await target.locator('[id]').evaluateAll(nodes => nodes.map(el => {
                const style = getComputedStyle(el);
                return [el.id, el.getAttribute('data-wzm-image-state'), style.opacity, style.objectPosition, style.content, style.backgroundImage];
            }));
            throw new Error('Expected ' + JSON.stringify(expected) + ', observed ' + JSON.stringify(actual) + ', errors ' + JSON.stringify(errors), {cause:error});
        });
    }
    await assertMasks({men:true, women:true, safe:true, tiny:false, responsive:true, bg:true, clip:true});
    await page.evaluate(() => {
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 16;
        const ctx = canvas.getContext('2d');
        ctx.fillRect(0, 0, 16, 16);
        window.testStream = canvas.captureStream(10);
        document.getElementById('clip').srcObject = window.testStream;
        ctx.fillRect(0, 0, 16, 16);
    });
    async function playResult() {
        return page.locator('#clip').evaluate(v => v.play().then(() => 'playing', error => error.name));
    }
    assert.equal(await playResult(), 'NotAllowedError');

    // The independent classifier answers let safe, matching, nonmatching and
    // unknown images be exercised on the same page under every target.
    for (const target of ['all', 'people', 'men', 'women']) {
        for (const alwaysBlock of [false, true]) {
            for (const allow of [false, true]) {
                const keepSafe = alwaysBlock && !allow;
                await configure({blockTarget:target, alwaysBlock, noEye:allow, noPattern:alwaysBlock},
                    {allowSafeDomains:allow ? ['127.0.0.1'] : []});
                await assertMasks({
                    men:target !== 'women' || keepSafe, women:target !== 'men' || keepSafe,
                    safe:target === 'all' || keepSafe, unknown:true, tiny:false,
                    responsive:target !== 'women' || keepSafe, bg:target !== 'men' || keepSafe, clip:true
                });
            }
        }
    }
    await configure({blockTarget:'men'});
    await assertMasks({men:true, women:false, safe:false});
    await page.locator('#safe').evaluate(img => { img.src = '/men.svg'; });
    await assertMasks({safe:true});
    await page.locator('source').evaluate(source => { source.srcset = '/safe.svg'; });
    await assertMasks({responsive:false});
    assert.equal(await page.locator('source').getAttribute('srcset'), '/safe.svg');

    await page.locator('#clip').hover();
    await page.keyboard.press('Alt+a');
    await assertMasks({clip:false});
    assert.equal(await playResult(), 'playing');
    await page.keyboard.press('Alt+z');
    await assertMasks({clip:true});
    assert.equal(await page.locator('#clip').evaluate(v => v.paused), true);

    const tabId = await worker.evaluate(async origin => (await chrome.tabs.query({})).find(t => t.url.startsWith(origin)).id, origin);
    for (const bypass of ['global pause', 'tab pause', 'website', 'tab website', 'blacklist']) {
        await configure({paused:bypass === 'global pause', blackList:bypass === 'blacklist'},
            {urlList:bypass === 'website' ? ['127.0.0.1'] : []});
        await worker.evaluate(({tabId, domain, bypass}) => chrome.storage.session.set({
            pauseForTabs:bypass === 'tab pause' ? [tabId] : [],
            excludeForTabs:bypass === 'tab website' ? [{tabId, domain}] : []
        }), {tabId, domain:new URL(origin).host, bypass});
        await assertMasks({men:false, clip:false});
        assert.equal(await playResult(), 'playing');
        await worker.evaluate(() => chrome.storage.session.set({pauseForTabs:[], excludeForTabs:[]}));
        await configure({});
        await assertMasks({men:true, clip:true});
        assert.equal(await playResult(), 'NotAllowedError');
        assert.equal(await page.locator('#clip').evaluate(v => v.paused), true);
    }
    await page.goto(origin + '/video-startup');
    assert.equal(await page.evaluate(() => initialPlayback), 'NotAllowedError');
    assert.deepEqual(await page.locator('#startup').evaluate(v => [v.paused, v.currentTime]), [true, 0]);

    // Native controls can start playback without calling the script play() hook.
    // Exercise a real mouse and keyboard, then allow queued media events to run.
    const nativeVideo = page.locator('#startup');
    const before = await page.evaluate(() => nativeStarts);
    assert.equal(await nativeVideo.evaluate(v => v.controls), true);
    await nativeVideo.click({position:{x:160, y:80}});
    await nativeVideo.click({position:{x:20, y:140}});
    await nativeVideo.focus();
    await page.keyboard.press('Space');
    await page.keyboard.press('Enter');
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.deepEqual(await nativeVideo.evaluate(v => [nativeStarts, v.paused, v.currentTime]), [before, true, 0]);
    await nativeVideo.evaluate(v => { v.autoplay = false; });
    await worker.evaluate(id => chrome.tabs.sendMessage(id, {r:'showImages'}), tabId);
    await nativeVideo.click({position:{x:160, y:80}});
    await page.waitForFunction(before => nativeStarts > before && !first.paused, before, {timeout:5000});

    // A worker waking slowly can miss the local fallback deadline. Keep the
    // original play request pending until the worker confirms this tab's pause.
    await worker.evaluate(id => chrome.storage.session.set({pauseForTabs: [id]}), tabId);
    await assertMasks({startup:false});
    await worker.evaluate(() => {
        const read = wzmFilterSettings.read;
        let release;
        const gate = new Promise(resolve => { release = resolve; });
        wzmFilterSettings.read = async tab => { await gate; return read(tab); };
        self.releaseSettings = () => { wzmFilterSettings.read = read; release(); };
    });
    await page.reload();
    await page.waitForSelector('#startup[data-wzm-locked]', {state:'attached'});
    const waiting = await page.evaluate(() => Promise.race([
        initialPlayback, new Promise(resolve => setTimeout(() => resolve('waiting'), 30))
    ]));
    assert.equal(waiting, 'waiting');
    await worker.evaluate(() => self.releaseSettings());
    assert.equal(await page.evaluate(() => initialPlayback), 'playing');
    await worker.evaluate(() => chrome.storage.session.set({pauseForTabs: []}));

    await configure({}, {urlList: ['127.0.0.1']});
    await page.reload();
    assert.equal(await page.evaluate(() => initialPlayback), 'playing');
    assert.equal(await page.evaluate(() => {
        window.detached = document.createElement('video');
        detached.muted = true;
        detached.srcObject = makeStream();
        return window.playResult(detached);
    }), 'playing');

    await configure({});
    await assertMasks({startup:true});
    assert.equal(await page.evaluate(() => detached.paused), true);
    assert.equal(await page.evaluate(() => window.playResult(detached)), 'NotAllowedError');
    await nativeVideo.evaluate(v => { v.controls = false; v.controlsList.add('nodownload'); });
    await worker.evaluate(id => chrome.tabs.sendMessage(id, {r:'showImages'}), tabId);
    assert.equal(await page.evaluate(() => window.playResult(first)), 'playing');
    assert.deepEqual(await nativeVideo.evaluate(v => [v.controls, v.controlsList.contains('nodownload')]), [false, true]);
    assert.equal(await page.evaluate(() => {
        const peer = document.createElement('video');
        peer.id = 'peer';
        peer.muted = true;
        peer.srcObject = first.srcObject;
        document.body.appendChild(peer);
        return window.playResult(peer);
    }), 'NotAllowedError');
    await assertMasks({startup:false, peer:true});
    if (await page.evaluate(() => document.pictureInPictureEnabled)) {
        await page.locator('#startup').evaluate(v => v.requestPictureInPicture().then(() => true));
        assert.equal(await page.evaluate(() => document.pictureInPictureElement === first), true);
    }
    assert.equal(await page.evaluate(() => {
        first.srcObject = makeStream();
        return window.playResult(first);
    }), 'NotAllowedError');
    await assertMasks({startup:true});
    await page.waitForFunction(() => !document.pictureInPictureElement);

    await page.evaluate(() => {
        const frame = document.createElement('iframe');
        frame.srcdoc = '<img id="nested" width="100" height="80" src="/women.svg"><video id="subvideo"></video>';
        document.body.append(frame);
    });
    const nested = page.frames().find(frame => frame.parentFrame()) || await page.waitForEvent('frameattached');
    await assertMasks({nested:true, subvideo:true}, nested);
    await configure({paused:true});
    await assertMasks({nested:false, subvideo:false}, nested);
    await configure({});
    await page.evaluate(() => {
        const container = document.createElement('section');
        container.innerHTML = '<canvas width="100" height="80"></canvas><span class="switch"></span>' +
            '<article class="sibling"></article><article class="animated"></article>';
        document.body.append(container);
        const style = document.createElement('style');
        document.head.append(style);
        style.sheet.insertRule('article {width:100px; height:80px}');
        style.sheet.insertRule('.switch.on + .sibling {background-image:url(/women.svg) !important}');
        container.querySelector('.animated').animate(
            [{backgroundImage:'none'}, {backgroundImage:'url(/men.svg)'}], 60000);
    });
    await page.waitForFunction(() => getComputedStyle(document.querySelector('section canvas')).opacity === '0' &&
        document.querySelector('.animated').getAttribute('data-wzm-image-state') === 'blocked');
    await page.locator('.switch').evaluate(el => el.classList.add('on'));
    await page.waitForFunction(() => document.querySelector('.sibling').getAttribute('data-wzm-image-state') === 'blocked' &&
        !getComputedStyle(document.querySelector('.sibling')).backgroundImage.includes('/women.svg'));
    await page.goto(origin + '/single');
    await assertMasks({men:true});
    // During a Safari update a previous filter can still own a covered
    // image. Bound the simulated old observer so a regression fails without
    // hanging the test runner's renderer indefinitely.
    const relabels = await page.locator('#men').evaluate(async img => {
        let count = 0;
        const observer = new MutationObserver(() => {
            if (img.dataset.wzmImageState !== 'checking' && count < 32) {
                count++;
                img.dataset.wzmImageState = 'checking';
            }
        });
        observer.observe(img, {attributes:true, attributeFilter:['data-wzm-image-state']});
        img.dataset.wzmImageState = 'checking';
        await new Promise(resolve => setTimeout(resolve, 0));
        observer.disconnect();
        return count;
    });
    assert.ok(relabels < 32, 'mask observers kept one another running until the cutoff');
    await assertMasks({men:true});
    await page.locator('#men').evaluate(img => img.removeAttribute('data-wzm-image-state'));
    await page.waitForFunction(() => document.querySelector('#men').dataset.wzmImageState === 'blocked');
    await page.evaluate(() => {
        const controls = document.createElement('section');
        controls.innerHTML = '<input type="range"><input type="file"><textarea></textarea><video controls></video>';
        document.body.append(controls);
        controls.querySelector('input[type=range]').value = '75';
        controls.querySelector('input[type=file]').disabled = true;
        controls.querySelector('textarea').value = 'native controls';
        const host = document.createElement('div');
        const root = host.attachShadow({mode:'closed'});
        root.innerHTML = '<img width="100" height="80" src="/men.svg">';
        window.shadowPhoto = root.firstElementChild;
        document.body.append(host);
    });
    await page.waitForFunction(() => window.shadowPhoto.getAttribute('data-wzm-image-state') === 'blocked');
    const cdp = await context.newCDPSession(page);
    const { root } = await cdp.send('DOM.getDocument', { depth:-1, pierce:true });
    function checkTree(node, inBrowserControl = false) {
        const native = inBrowserControl || node.shadowRootType === 'user-agent';
        if (native) assert.ok(!node.attributes?.includes('data-wzm-sheet'), 'Wizmage entered a browser-owned control');
        for (const child of [...node.children || [], ...node.shadowRoots || []]) checkTree(child, native);
    }
    checkTree(root);
    await cdp.detach();
    await page.goto(origin + '/xhtml');
    await assertMasks({men:true, clip:true});
    await page.goto(origin + '/safe.svg');
    await page.waitForFunction(() => document.documentElement.classList.contains('wizmage-running') &&
        getComputedStyle(document.documentElement).opacity === '0');
    await page.keyboard.press('Alt+a');
    await page.waitForFunction(() => getComputedStyle(document.documentElement).opacity === '1');
    await page.keyboard.press('Alt+z');
    await page.waitForFunction(() => getComputedStyle(document.documentElement).opacity === '0');
    await configure({blockTarget:'people'});
    await page.waitForFunction(() => getComputedStyle(document.documentElement).opacity === '1');
    await configure({blockTarget:'people', alwaysBlock:true, maxSafe:1});
    await page.goto(origin + '/vectors');
    await page.waitForFunction(() => document.querySelector('#external').dataset.wzmImageState === 'safe');
    await assertMasks({path:true, local:true, external:true, match:true, blank:true, missing:true, dynamic:true, clip:true});
    await configure({blockTarget:'people', alwaysBlock:true, maxSafe:1}, {allowSafeDomains:['127.0.0.1']});
    await assertMasks({path:false, local:false, external:false, gradient:false, match:true, blank:true, missing:true, dynamic:true, clip:true});
    await page.addStyleTag({content:'#gradient stop {stop-color:red !important}'});
    await page.waitForFunction(() => document.getElementById('gradient').dataset.wzmImageState === 'blocked');
    await page.locator('#green path').evaluate(p => p.setAttribute('fill', 'red'));
    await page.locator('#external use').evaluate(u => u.setAttribute('href', '/sprite.svg#red'));
    await page.locator('#path path').evaluate(p => p.style.fill = 'red');
    await page.waitForFunction(() => ['path','local','external'].every(id =>
        document.getElementById(id).dataset.wzmImageState === 'blocked'));
    await page.addStyleTag({content:'#green path {fill: lime}'});
    await assertMasks({local:false, external:true});
    await page.locator('#green path').evaluate(p => p.style.setProperty('fill', 'red', 'important'));
    await page.waitForFunction(() => document.getElementById('local').dataset.wzmImageState === 'blocked');
    await configure({blockTarget:'all', alwaysBlock:true, maxSafe:1}, {allowSafeDomains:['127.0.0.1']});
    await page.locator('#external use').evaluate(u => u.setAttribute('href', '/sprite.svg#green'));
    await assertMasks({external:true, clip:true});

    await t.test('stylesheet changes batch style reads and keep tiles masked before paint', async () => {
        await page.goto(origin + '/single');
        await assertMasks({men:true});
        const tileCount = 64;
        await page.evaluate(count => {
            const style = document.createElement('style');
            style.id = 'batch-style';
            style.textContent = 'body {--batch-image:url(/men.svg)} .batch-tile {width:100px; height:80px}';
            document.head.append(style);
            document.body.insertAdjacentHTML('beforeend',
                '<div class="batch-tile" style="background-image:var(--batch-image) !important"></div>'.repeat(count));
        }, tileCount);
        await page.waitForFunction(count => document.querySelectorAll('.batch-tile[data-wzm-image-state="blocked"]').length === count,
            tileCount);

        const perf = await context.newCDPSession(page);
        try {
            await perf.send('Performance.enable');
            const styleRecalcs = async () => (await perf.send('Performance.getMetrics')).metrics
                .find(metric => metric.name === 'RecalcStyleCount').value;
            const before = await styleRecalcs();
            async function changeSourceAndCheckMask(url) {
                return page.evaluate(async url => {
                    const rule = document.querySelector('#batch-style').sheet.cssRules[0];
                    rule.style.setProperty('--batch-image', 'url(' + url + ')');
                    await new Promise(resolve => requestAnimationFrame(resolve));
                    return [...document.querySelectorAll('.batch-tile')].every(el =>
                        el.hasAttribute('data-wzm-image-state') && !el.hasAttribute('data-wzm-probe') &&
                        !getComputedStyle(el).backgroundImage.includes(url));
                }, url);
            }
            assert.equal(await changeSourceAndCheckMask('/women.svg'), true);
            const recalcs = await styleRecalcs() - before;
            assert.ok(recalcs < tileCount, 'expected batched style recalculations, got ' + recalcs);

            await configure({blockTarget:'people', maxSafe:1});
            await page.evaluate(() => {
                document.querySelector('#batch-style').sheet.cssRules[0].style.setProperty('--batch-image', 'url(/safe.svg)');
            });
            await page.waitForFunction(() => [...document.querySelectorAll('.batch-tile')].every(el =>
                !el.hasAttribute('data-wzm-image-state') && getComputedStyle(el).backgroundImage.includes('/safe.svg') &&
                el.style.backgroundImage === 'var(--batch-image)' && el.style.getPropertyPriority('background-image') === 'important'));
            assert.equal(await changeSourceAndCheckMask('/men.svg'), true);

            await page.evaluate(() => document.body.insertAdjacentHTML('beforeend',
                '<ul style="list-style-image:url(/men.svg)"><li id="marker"><span id="label">Label</span></li></ul>'));
            await page.waitForFunction(() => {
                const marker = document.querySelector('#marker');
                return marker.dataset.wzmImageState === 'blocked' && getComputedStyle(marker).listStyleImage === 'none' &&
                    !document.querySelector('#label').hasAttribute('data-wzm-image-state');
            });
        } finally {
            await perf.detach();
        }
    });

    await t.test('spinner iterations stay local and hover still checks distant images', async () => {
        await configure({blockTarget:'all', maxSafe:1});
        await page.goto(origin + '/single');
        await assertMasks({men:true});
        await page.addStyleTag({content:`
            #spinner {width:20px; height:20px; animation: pulse 10s ease-in-out infinite paused}
            @keyframes pulse {from, to {transform:scale(0)} 50% {transform:scale(1)}}
            #remote {width:100px; height:80px}
            body:has(#trigger:hover) #remote {background-image:url(/women.svg)}
        `});
        await page.evaluate(() => document.body.insertAdjacentHTML('beforeend',
            '<section><button id="trigger">Hover</button></section><div id="remote"></div><div id="spinner"></div>'));
        const probes = await page.evaluate(async () => {
            const nextFrame = () => new Promise(resolve => requestAnimationFrame(resolve));
            await nextFrame();
            await nextFrame();
            const spinner = document.querySelector('#spinner');
            const image = document.querySelector('#men');
            let probes = 0;
            const observer = new MutationObserver(records => { probes += records.length; });
            observer.observe(image, {attributes:true, attributeFilter:['data-wzm-probe']});
            spinner.dispatchEvent(new AnimationEvent('animationiteration', {animationName:'pulse', bubbles:true}));
            await nextFrame();
            await nextFrame();
            observer.disconnect();
            return probes;
        });
        assert.equal(probes, 0, 'a repeating spinner should leave unrelated image masks alone');

        await page.locator('#trigger').hover();
        await page.waitForFunction(() => document.querySelector('#remote').dataset.wzmImageState === 'blocked');
        await page.locator('#remote').hover();
        await page.waitForFunction(() => !document.querySelector('#remote').hasAttribute('data-wzm-image-state'));
    });

    await t.test('a masked image finishing load classifies without re-probing its styles', async () => {
        await configure({blockTarget: 'people', maxSafe: 1});
        await page.goto(origin + '/single');
        await assertMasks({men: true});

        const url = origin + '/safe.svg?held=1';
        let finishLoad;
        const ready = new Promise(resolve => { finishLoad = resolve; });
        const hold = async route => {
            await ready;
            await route.continue();
        };
        await page.route(url, hold);
        try {
            await page.evaluate(url => document.body.insertAdjacentHTML('beforeend',
                '<img id="held" width="100" height="80" src="' + url + '">'), url);
            await page.waitForFunction(() => {
                const img = document.querySelector('#held');
                return !img.complete && img.dataset.wzmImageState === 'checking';
            });
            await page.evaluate(async () => {
                await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
                const img = document.querySelector('#held');
                const observer = new MutationObserver(() => {});
                img.addEventListener('load', () => {
                    img.dataset.loadProbes = String(observer.takeRecords().length);
                    observer.disconnect();
                }, {once: true});
                observer.observe(img, {attributeFilter: ['data-wzm-probe']});
            });
            finishLoad();
            await assertMasks({held: false});
            assert.equal(await page.locator('#held').getAttribute('data-load-probes'), '0');
        } finally {
            finishLoad();
            await page.unroute(url, hold);
        }
    });
    assert.deepEqual(errors, []);
});
