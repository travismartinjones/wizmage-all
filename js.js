const wzmRuntime = wzmFilterSettings.api.runtime;
var wzmUserAgent = (typeof navigator !== 'undefined' && navigator.userAgent) ? navigator.userAgent : '';
var wzmIsSafari = /Safari/i.test(wzmUserAgent) && !/(Chrome|Chromium|Edg|OPR|Brave)/i.test(wzmUserAgent);
var wzmIsIOS = /iP(hone|ad|od)/i.test(wzmUserAgent) || (wzmUserAgent.indexOf('Mac') > -1 && typeof navigator !== 'undefined' && navigator.maxTouchPoints > 1);
function wzmSendMessage(message, callback) {
    const delivery = wzmFilterSettings.call(wzmRuntime, 'sendMessage', message);
    delivery.then(callback, () => { if (callback) callback(); });
}
function wzmAddRuntimeListener(listener) {
    if (wzmRuntime && wzmRuntime.onMessage && wzmRuntime.onMessage.addListener) {
        wzmRuntime.onMessage.addListener(listener);
    }
}
function wzmGetURL(path) {
    return (wzmRuntime && wzmRuntime.getURL) ? wzmRuntime.getURL(path) : path;
}
function wzmShouldKeepAlive() {
    return !wzmIsSafari && !wzmIsIOS && !!wzmRuntime && !!wzmRuntime.connect;
}
function wzmKeepAlive() {
    if (!wzmShouldKeepAlive())
        return;
    try {
        let port = wzmRuntime.connect({ name: 'wzm-keepalive' });
        if (port && port.onDisconnect) {
            port.onDisconnect.addListener(() => {
                if (wzmShouldKeepAlive())
                    setTimeout(wzmKeepAlive, 1000);
            });
        }
    } catch (err) {
        // ignore
    }
}
wzmKeepAlive();
function wzmAnalyzeImage(imgUrl, callback) {
    const policy = settings;
    if (!imgUrl || !policy) { callback(-1); return; }
    if (policy.blockTarget === 'all') { callback(1); return; }
    const pageUrl = location.href;
    function direct() {
        if (!wzmFilterSettings.isActive(settings) || settings.blockTarget !== policy.blockTarget ||
            settings.serverUrl !== policy.serverUrl) {
            callback(-1);
            return;
        }
        wzmImageClassifier.classify(imgUrl, pageUrl, policy).then(callback);
    }
    if (wzmIsSafari || !wzmRuntime || !wzmRuntime.sendMessage) {
        direct();
        return;
    }

    let finished = false;
    // The worker already times out stalled classifications. Only repeat the
    // request locally when the messaging channel itself is unavailable.
    const timer = setTimeout(() => {
        if (!finished) { finished = true; direct(); }
    }, wzmImageClassifier.timeoutMs + 3000);
    wzmSendMessage({ r: 'getAnalyzeResponse', imgUrl, pageUrl, blockTarget: policy.blockTarget }, result => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        if (result === undefined || result === null) direct();
        else callback(result === 0 || result === 1 ? result : -1);
    });
}
// Bound Vision work when a feed of images falls back to on-device analysis.
const localAnalysisQueue = [];
let localAnalysesRunning = 0;
function wzmAnalyzeLocally(classify, callback, isCurrent) {
    localAnalysisQueue.push({ classify, callback, isCurrent });
    runLocalAnalyses();
}
function runLocalAnalyses() {
    while (localAnalysesRunning < 2 && localAnalysisQueue.length) {
        const { classify, callback, isCurrent } = localAnalysisQueue.shift();
        if (!isCurrent())
            continue;
        localAnalysesRunning++;
        classify().then(callback, () => callback(-1)).finally(() => {
            localAnalysesRunning--;
            runLocalAnalyses();
        });
    }
}
async function classifyLocalImage(img) {
    if (!img.complete || !img.naturalWidth || !img.naturalHeight)
        return -1;
    const canvas = document.createElementNS('http://www.w3.org/1999/xhtml', 'canvas');
    const scale = Math.min(1, 320 / Math.max(img.naturalWidth, img.naturalHeight));
    canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
    const context = canvas.getContext('2d', { alpha: false });
    if (!context)
        return -1;
    context.fillStyle = '#fff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(img, 0, 0, canvas.width, canvas.height);
    const request = { r: 'classifyLocalImage' };
    try {
        const dataUrl = canvas.toDataURL('image/jpeg', 0.7);
        request.base64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
    } catch (error) {
        if (error.name !== 'SecurityError') throw error;
        // A cross-origin photo may display normally while its pixels cannot
        // be read in the page. The worker checks the site and image origin.
        request.imageUrl = img.currentSrc || img.src;
    }
    return wzmLocalImageResult(request);
}
async function wzmLocalImageResult(request) {
    const response = await wzmFilterSettings.call(wzmRuntime, 'sendMessage', request);
    return response && response.ok && typeof response.containsPerson === 'boolean' ? Number(response.containsPerson) : -1;
}
let showAll = false;
let contentLoaded = document.readyState !== 'loading';
let settings;
const eyeCSSUrl = 'url("' + wzmGetURL('eye.svg') + '")';
const undoCSSUrl = 'url("' + wzmGetURL('undo.png') + '")';
// Keep reveal permission in the isolated world, scoped to the element and
// its selected resource. A recycled video in a feed must be revealed again.
let wzmVideoFiltering = null;
let wzmVideoPolicyReady = false;
let wzmRevealedVideos = new WeakMap();

let wzmVideoChannel;
const wzmAttachedShadowRoots = new WeakMap();
// The extension DOM API can expose browser-owned trees behind form and media
// controls. Only HTML author shadow hosts can contain page media to filter.
const authorShadowHosts = new Set([
    'article', 'aside', 'blockquote', 'body', 'div', 'footer', 'h1', 'h2', 'h3',
    'h4', 'h5', 'h6', 'header', 'main', 'nav', 'p', 'section', 'span'
]);
function pageShadowRoot(host) {
    if (!(host instanceof HTMLElement) || (!authorShadowHosts.has(host.localName) && !host.localName.includes('-')))
        return null;
    return host.shadowRoot || wzmAttachedShadowRoots.get(host) ||
        wzmFilterSettings.api.dom?.openOrClosedShadowRoot?.(host);
}
document.addEventListener('wzm-video-channel', function connect(event) {
    if (!(event.relatedTarget instanceof DocumentFragment))
        return;
    event.stopImmediatePropagation();
    event.preventDefault();
    document.removeEventListener('wzm-video-channel', connect, true);
    wzmVideoChannel = event.relatedTarget;
    wzmVideoChannel.addEventListener('stylesheet', () => {
        if (window.wzmStylesChanged) window.wzmStylesChanged();
    });
    wzmVideoChannel.addEventListener('animation', event => {
        let el = event.relatedTarget;
        if (el) el.wzmHasWebAnimation = true;
        if (window.wzmStylesChanged) window.wzmStylesChanged();
    });
    wzmVideoChannel.addEventListener('allowed', request => {
        if (wzmVideoFiltering === false || wzmVideoRevealed(request.submitter))
            request.preventDefault();
    });
    wzmVideoChannel.addEventListener('ready', request => {
        if (wzmVideoPolicyReady)
            request.preventDefault();
    });
    wzmVideoChannel.addEventListener('shadow', request => {
        const root = request.submitter.getRootNode();
        wzmAttachedShadowRoots.set(root.host, root);
        root.host.dispatchEvent(new Event('wzm-shadow-attached', { bubbles: true, composed: true }));
    });
}, true);
document.dispatchEvent(new Event('wzm-video-connect'));

function wzmSetVideoFiltering(enabled, ready = true) {
    if (wzmVideoFiltering === enabled && wzmVideoPolicyReady === ready)
        return;
    if (wzmVideoFiltering !== enabled)
        wzmRevealedVideos = new WeakMap();
    wzmVideoFiltering = enabled;
    wzmVideoPolicyReady = ready;
    if (wzmVideoChannel)
        wzmVideoChannel.dispatchEvent(new Event('changed'));
}
function wzmVideoSource(video) {
    const candidates = Array.from(video.children)
        .filter(child => child.localName === 'source')
        .map(source => [source.src, source.type, source.media]);
    return JSON.stringify([video.src, video.poster, candidates]);
}
function wzmVideoRevealed(video) {
    const consent = wzmRevealedVideos.get(video);
    if (!consent)
        return false;
    if (consent.stream !== video.srcObject || consent.sources !== wzmVideoSource(video) ||
        (consent.selected && video.currentSrc && consent.selected !== video.currentSrc)) {
        wzmForgetVideo(video);
        return false;
    }
    // currentSrc can be empty until the first resource selection completes.
    if (!consent.selected)
        consent.selected = video.currentSrc;
    return true;
}
function wzmForgetVideo(video) {
    if (wzmRevealedVideos.delete(video) && wzmVideoChannel)
        wzmVideoChannel.dispatchEvent(new Event('rehide'));
    if (!video.paused)
        video.pause();
}
function wzmRevealVideo(video) {
    if (wzmVideoFiltering) {
        wzmRevealedVideos.set(video, {
            stream: video.srcObject, sources: wzmVideoSource(video), selected: video.currentSrc
        });
    }
    if (wzmVideoChannel)
        wzmVideoChannel.dispatchEvent(new SubmitEvent('release', { submitter: video }));
}
function wzmApplyPatternAssetVars(doc) {
    if (!doc || !doc.documentElement || !doc.documentElement.style)
        return;
    let style = doc.documentElement.style;
    for (let i = 0; i < 8; i++) {
        style.setProperty('--wzm-pattern-' + i, 'url("' + wzmGetURL('pattern' + i + '.png') + '")');
        style.setProperty('--wzm-pattern-light-' + i, 'url("' + wzmGetURL('pattern-light' + i + '.png') + '")');
    }
}
//keep track of contentLoaded
window.addEventListener('DOMContentLoaded', function () { contentLoaded = true; });
// The document-start stylesheet and video guard stay active until policy is known.
let settingsRequest = 0;
let filteringActive;
const pausedRootObserver = new MutationObserver(markPausedDocument);
function markPausedDocument() {
    let root = document.documentElement;
    if (filteringActive !== false || !root)
        return;
    if (!root.classList.contains('wizmage-show-html'))
        root.classList.add('wizmage-show-html');
    pausedRootObserver.observe(root, { attributes: true, attributeFilter: ['class'] });
}
function applyEffectiveSettings(next, videoPolicyReady = true) {
    let active = wzmFilterSettings.isActive(next);
    let changed = filteringActive !== active;
    settings = next;
    filteringActive = active;
    showAll = !active;
    wzmSetVideoFiltering(active, videoPolicyReady);
    if (videoPolicyReady && window === top)
        wzmSendMessage({ r: 'setColorIcon', toggle: active });
    if (!active) {
        if (changed && window.wzmStopFiltering)
            window.wzmStopFiltering();
        pausedRootObserver.observe(document, { childList: true });
        markPausedDocument();
        return;
    }
    pausedRootObserver.disconnect();
    if (window.wzmUpdateSettings)
        window.wzmUpdateSettings(settings);
    if (changed) {
        if (document.documentElement)
            document.documentElement.classList.remove('wizmage-show-html');
        if (window.wzmRestart)
            window.wzmRestart();
        else if (document.contentType === 'image/svg+xml')
            filterStandaloneSvg();
        else
            DoWin(window);
    }
}
function RefreshSettings(done) {
    const request = ++settingsRequest;
    let resolved = false;
    let workerFailed = false;
    let fallbackRead;
    function finish(next, ready) {
        const current = request === settingsRequest;
        if (current)
            applyEffectiveSettings(next, ready);
        if (done) {
            done(current);
            done = null;
        }
    }
    async function fallback() {
        if (!fallbackRead) {
            fallbackRead = wzmFilterSettings.call(wzmFilterSettings.api.storage.local, 'get',
                ['settings', 'urlList', 'allowSafeDomains']).catch(() => ({}));
        }
        const data = await fallbackRead;
        if (resolved)
            return;
        // Only the worker knows a tab's temporary list entries. A frame also
        // cannot infer the top-level site from its own URL.
        let url;
        try { url = top.location.href; } catch (err) { /* cross-origin frame */ }
        const next = wzmFilterSettings.effective(data, {}, { url });
        if (!next.paused && (!url || (next.blackList && !next.excluded))) {
            next.blackList = false;
            next.excluded = false;
            next.allowSafeDomain = false;
        }
        // While awaiting a tab decision, keep the media covered and preserve
        // startup play requests in case the worker reports an exemption.
        finish(next, workerFailed || !wzmFilterSettings.isActive(next));
    }
    const timer = setTimeout(fallback, 800);
    wzmSendMessage({ r: 'getSettings' }, next => {
        clearTimeout(timer);
        if (next && typeof next.paused === 'boolean' && typeof next.excludedForTab === 'boolean') {
            resolved = true;
            finish(next, true);
        } else {
            workerFailed = true;
            fallback();
        }
    });
}
wzmAddRuntimeListener(function (request, sender, sendResponse) {
    if (request.r === 'showImages') {
        if (filteringActive && window.wzmRevealCurrentMedia)
            window.wzmRevealCurrentMedia();
        sendResponse({ ok: filteringActive === false || typeof window.wzmRevealCurrentMedia === 'function' });
    } else if (request.r === 'refreshSettings' || request.r === 'restart') {
        if (request.settings && typeof request.settings.excludedForTab === 'boolean' && request.topTabUrl) {
            let currentUrl;
            try { currentUrl = top.location.href; } catch (err) { /* cross-origin frame */ }
            if (!currentUrl || currentUrl === request.topTabUrl) {
                ++settingsRequest;
                applyEffectiveSettings(request.settings);
                sendResponse({ ok: true });
                return;
            }
        }
        RefreshSettings(ok => sendResponse({ ok }));
        return true;
    }
});
window.addEventListener('pageshow', event => {
    if (event.persisted)
        RefreshSettings();
});
function isImg(el) { return el instanceof HTMLImageElement; }
// Direct SVG navigations have no HTML body for the page scanner or its eye.
function filterStandaloneSvg() {
    let revealed = false, classificationKey, result, savedOpacity;
    const observer = new MutationObserver(update);
    function restoreOpacity(root) {
        if (!savedOpacity) return;
        if (root.style.opacity === '0' && root.style.getPropertyPriority('opacity') === 'important') {
            if (savedOpacity.value)
                root.style.setProperty('opacity', savedOpacity.value, savedOpacity.priority);
            else
                root.style.removeProperty('opacity');
        }
        savedOpacity = null;
    }
    function update() {
        const root = document.documentElement;
        if (!filteringActive) return;
        if (!root) {
            observer.observe(document, { childList: true });
            return;
        }
        observer.observe(root, { attributes: true, attributeFilter: ['style', 'width', 'height', 'class'] });
        const rect = root.getBoundingClientRect();
        const small = rect.width > 0 && rect.height > 0 && rect.width <= settings.maxSafe && rect.height <= settings.maxSafe;
        const key = JSON.stringify([location.href, settings.blockTarget, settings.serverUrl]);
        if (!small && !revealed && settings.blockTarget !== 'all' && key !== classificationKey) {
            classificationKey = key;
            result = undefined;
            wzmAnalyzeImage(location.href, value => {
                if (classificationKey === key && filteringActive) {
                    result = value;
                    update();
                }
            });
        }
        const safe = classificationKey === key && result === 0 && (!settings.alwaysBlock || settings.allowSafeDomain);
        const visible = revealed || small || safe;
        if (!root.classList.contains('wizmage-running'))
            root.classList.add('wizmage-running');
        root.classList.toggle('wizmage-show-html', !!visible);
        if (visible) {
            restoreOpacity(root);
        } else if (!savedOpacity || root.style.opacity !== '0' || root.style.getPropertyPriority('opacity') !== 'important') {
            savedOpacity = { value: root.style.opacity, priority: root.style.getPropertyPriority('opacity') };
            root.style.setProperty('opacity', '0', 'important');
        }
    }
    window.wzmRevealCurrentMedia = () => { revealed = true; update(); };
    window.wzmRestart = window.wzmUpdateSettings = update;
    window.wzmStopFiltering = () => {
        observer.disconnect();
        revealed = false;
        classificationKey = undefined;
        if (document.documentElement) {
            document.documentElement.classList.remove('wizmage-running');
            restoreOpacity(document.documentElement);
        }
    };
    window.addEventListener('resize', update);
    window.addEventListener('keydown', event => {
        if (!filteringActive || !event.isTrusted || !event.altKey)
            return;
        if (event.code === 'KeyA' || event.code === 'KeyZ') {
            revealed = event.code === 'KeyA';
            update();
        }
    });
    update();
}
function DoWin(win) {
    let _settings = settings, //DoWin is only called after settings is set
    doc = win.document, observers = [], eye = doc.createElementNS('http://www.w3.org/1999/xhtml', 'button'), mouseMoved = false, mouseEvent, mouseOverEl, elList = [], hasStarted = false,
    lastTapEyeEl, longPressMoveThreshold = 10, rehideTapWindow = 1000,
    allowSafeDomain = _settings.alwaysBlock ? !!_settings.allowSafeDomain : false,
    twoFingerTapState = 0, twoFingerTapPossible = false, twoFingerTapMoved = false, twoFingerStartX = 0, twoFingerStartY = 0,
    showSafeImagesForPage = (_settings.alwaysBlock && allowSafeDomain),
    rescanFrame = null, pointerTimer, rectTimer,
    imageDecisions = new WeakMap(), observedRoots = new WeakSet(), styledShadowRoots = new WeakSet();
    const svgResults = new Map();
    const stateTrees = new Set();
    const keyframeMetadata = new Set(['offset', 'computedOffset', 'easing', 'composite']);
    let resizeTargets = new WeakSet();
    let styleRescanQueued = false;
    const waitingForBody = new MutationObserver(Start);
    const resizeObserver = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(entries => {
        ScanElements(entries.map(entry => entry.target));
    }) : null;
    //global show images
    win.wzmRevealCurrentMedia = function () {
        for (let el of elList) {
            if (el.isConnected && el.wzmWizmaged)
                ShowEl.call(el);
        }
    };
    win.wzmStopFiltering = function () {
        waitingForBody.disconnect();
        if (hasStarted) {
            doc.removeEventListener('keydown', DocKeyDown);
            doc.removeEventListener('mousemove', DocMouseMove);
            doc.removeEventListener('visibilitychange', DocVisibilityChange);
            win.removeEventListener('scroll', WindowScroll);
            win.removeEventListener('focus', WindowFocus);
            win.removeEventListener('load', WindowLoad);
            win.removeEventListener('pageshow', WindowPageShow);
            if (wzmIsIOS) {
                doc.removeEventListener('touchstart', DocTouchStart, true);
                doc.removeEventListener('touchmove', DocTouchMove, true);
                doc.removeEventListener('touchend', DocTouchEnd, true);
                doc.removeEventListener('touchcancel', DocTouchCancel, true);
            }
            for (let i = 0, max = elList.length; i < max; i++)
                ShowEl.call(elList[i]);
            if (mouseOverEl) {
                DoHover(mouseOverEl, false);
                mouseOverEl = undefined;
            }
            eye.remove();
            clearInterval(pointerTimer);
            clearInterval(rectTimer);
            if (rescanFrame !== null) {
                win.cancelAnimationFrame(rescanFrame);
                rescanFrame = null;
            }
            for (let obs of observers)
                obs.disconnect();
            observers.length = 0;
            if (resizeObserver) resizeObserver.disconnect();
            resizeTargets = new WeakSet();
            observedRoots = new WeakSet();
            imageDecisions = new WeakMap();
            win.removeEventListener('resize', RescanElements);
            RemoveClass(doc.documentElement, 'wizmage-running');
            hasStarted = false;
        }
    };
    win.wzmRestart = function () {
        if (hasStarted)
            return;
        showAll = false;
        for (let i = 0, max = elList.length; i < max; i++) {
            let el = elList[i];
            if (!el)
                continue;
            el.wzmChecking = false;
            el.wzmTapState = 0;
            el.wzmLastShownAt = 0;
            el.wzmConsumeClickUntil = 0;
        }
        Start();
    };
    function DocKeyDown(e) {
        if (!e.isTrusted) return;
        if (e.altKey && e.keyCode == 80 && !_settings.paused) { //ALT-p
            wzmSendMessage({ r: 'pause', toggle: true }, () => RefreshSettings());
        }
        else if (mouseOverEl && e.altKey) {
            if (e.keyCode == 65 && mouseOverEl.wzmWizmaged) { //ALT-a
                ShowEl.call(mouseOverEl);
                eye.style.display = 'none';
            }
            else if (e.keyCode == 90 && !mouseOverEl.wzmWizmaged) { //ALT-z
                RehideEl(mouseOverEl);
                eye.style.display = 'none';
            }
        }
    }
    function DocMouseMove(e) { mouseEvent = e; mouseMoved = true; }
    let windowScrollIX = 0;
    function WindowScroll() {
        let _windowScrollIX = ++windowScrollIX;
        if (mouseOverEl)
            DoHoverVisual(mouseOverEl, false);
        setTimeout(function () {
            if (_windowScrollIX != windowScrollIX)
                return;
            windowScrollIX = 0; //Signal no pending scroll callbacks. CheckMousePosition doesn't run during scroll to avoid showing eye in wrong place.
            mouseMoved = true;
            UpdateElRects();
            CheckMousePosition();
            if (lastTapEyeEl && lastTapEyeEl.wzmTapState === 1)
                ShowEyeCentered(lastTapEyeEl);
        }, 200);
    }
    function WindowFocus() {
        ScheduleLifecycleRescan();
    }
    function WindowLoad() {
        ScheduleLifecycleRescan();
    }
    function WindowPageShow() {
        ScheduleLifecycleRescan();
    }
    function DocVisibilityChange() {
        if (!doc.hidden)
            ScheduleLifecycleRescan();
    }
    function ScheduleLifecycleRescan() {
        if (showAll || !hasStarted)
            return;
        if (rescanFrame === null) {
            rescanFrame = win.requestAnimationFrame(() => {
                rescanFrame = null;
                RescanElements();
                UpdateElRects();
            });
        }
    }
    //keep track of which image-element mouse if over
    function mouseEntered(e) {
        DoHover(this, true, e);
        e.stopPropagation();
    }
    function mouseLeft(e) {
        DoHover(this, false, e);
    }
    function IsLocalStyleEvent(event, target) {
        // SVG paint can be reused by drawings elsewhere in the document.
        if (!(target instanceof HTMLElement)) return false;
        if (event.type === 'transitionend') {
            return event.propertyName === 'background-color' || event.propertyName === 'opacity' ||
                (event.propertyName === 'color' && !target.querySelector('svg'));
        }
        if (event.type !== 'animationiteration' || event.pseudoElement || target.firstElementChild || !target.getAnimations)
            return false;

        // A repeating scale-down animation already established its containing
        // block at animationstart. Only the animated branch needs rechecking.
        const [animation, otherAnimation] = target.getAnimations();
        if (!animation || otherAnimation || animation.animationName !== event.animationName) return false;
        const effect = animation.effect;
        if (!effect?.getKeyframes || effect.composite !== 'replace') return false;
        const frames = effect.getKeyframes();
        if (frames[0]?.computedOffset !== 0 || frames[frames.length - 1].computedOffset !== 1 || !frames.every(frame =>
                /^(linear|ease(?:-in|-out|-in-out)?)$/.test(frame.easing) && (frame.composite === 'auto' || frame.composite === 'replace') &&
                /^scale\((?:0(?:\.\d+)?|1(?:\.0+)?)\)$/.test(frame.transform) &&
                Object.keys(frame).every(property => property === 'transform' || keyframeMetadata.has(property))))
            return false;
        const style = win.getComputedStyle(target);
        const [x, y] = style.transformOrigin.split(' ').map(parseFloat);
        return (!style.anchorName || style.anchorName === 'none') &&
            x >= 0 && y >= 0 && x <= target.offsetWidth && y <= target.offsetHeight;
    }
    //body can be either body, or a shadow root
    function setupBody(root) {
        if (observedRoots.has(root))
            return;
        observedRoots.add(root);
        function ensureShadowStyles() {
            if (!root.host) return false;
            let link = root.querySelector('link[data-wzm-sheet]');
            const added = !link;
            if (!link) {
                styledShadowRoots.delete(root);
                link = doc.createElementNS('http://www.w3.org/1999/xhtml', 'link');
                link.rel = 'stylesheet';
                link.href = wzmGetURL('css.css');
                link.setAttribute('data-wzm-sheet', '');
                root.prepend(link);
            }
            if (link.sheet) styledShadowRoots.add(root);
            return added;
        }
        ensureShadowStyles();
        function handleStateChange(event) {
            const target = event.target;
            if (showAll || !target || target.nodeType !== 1 || target === eye)
                return;
            const related = event.relatedTarget;
            // The corresponding mouseover checks both sides of a move within
            // the same tree. Keep mouseout when the pointer is leaving it.
            if (event.type === 'mouseout' && event.isTrusted && related && related !== eye &&
                related.getRootNode() === target.getRootNode())
                return;
            // A hover/focus/checked selector can change siblings or descendants
            // without a class or style mutation. Inspect the affected branch
            // after the browser applies the pseudo-class and before it paints.
            const local = IsLocalStyleEvent(event, target);
            let branch = target;
            if (!local && related && related.nodeType) {
                while (branch.parentElement && !branch.parentElement.contains(related))
                    branch = branch.parentElement;
                branch = branch.parentElement || branch;
            }
            else if (!local && target.parentElement)
                branch = target.parentElement;
            if (!stateTrees.size) queueMicrotask(() => {
                const elements = new Set();
                const wholeDocument = stateTrees.has(doc.documentElement) || stateTrees.has(doc.body);
                if (!showAll && !wholeDocument) CollectTrees(stateTrees, elements);
                stateTrees.clear();
                if (wholeDocument) RescanElements();
                else ScanElements(elements);
            });
            stateTrees.add(branch);
            if (!local) ScheduleLifecycleRescan();
        }
        const stateEvents = ['mouseover', 'mouseout', 'focusin', 'focusout', 'pointerdown', 'pointerup',
            'input', 'change', 'toggle', 'animationstart', 'animationiteration', 'animationend', 'transitionend'];
        for (const event of stateEvents)
            root.addEventListener(event, handleStateChange, true);
        function handleLoad(event) {
            if (event.target.matches && event.target.matches('link[data-wzm-sheet]')) {
                styledShadowRoots.add(root);
                DoElements(root, false);
            }
            else if (isImg(event.target))
                ImageLoaded(event.target);
            else if (event.target.matches && event.target.matches('link[rel~="stylesheet"]:not([data-wzm-sheet])'))
                RescanElements();
        }
        function handleShadow(event) {
            let host = event.composedPath()[0];
            let shadow = pageShadowRoot(host);
            if (shadow && shadow.host === host && !observedRoots.has(shadow)) {
                setupBody(shadow);
                DoElements(shadow, false);
            }
        }
        root.addEventListener('load', handleLoad, true);
        root.addEventListener('wzm-shadow-attached', handleShadow, true);
        let observer = new MutationObserver(mutations => {
            if (showAll)
                return;
            let trees = new Set(), elements = new Set(), stylesheetChanged = false, definitionsChanged = false;
            if (root === doc && doc.documentElement) {
                AddClassOnce(doc.documentElement, 'wizmage-running');
                AddClassOnce(doc.documentElement, 'wizmage-show-html');
            }
            for (let m of mutations) {
                let target = m.target.nodeType === 1 ? m.target : m.target.parentElement;
                if (!target && m.type === 'childList') {
                    if (ensureShadowStyles()) trees.add(root);
                    for (let node of m.addedNodes)
                        if (node.nodeType === 1) trees.add(node);
                    continue;
                }
                if (!target || target === eye)
                    continue;
                if (target.localName === 'style') {
                    stylesheetChanged = true;
                    continue;
                }
                if (m.type === 'attributes') {
                    let name = m.attributeName;
                    if (name.startsWith('data-wzm-')) {
                        // Every state uses the same covering rule. On extension
                        // updates Safari can inject a new script into a live tab.
                        // Repair a removed mask without fighting the other
                        // observer over its classification label before paint.
                        if (name === 'data-wzm-image-state' && target.wzmWizmaged && !target.hasAttribute(name))
                            elements.add(target);
                        continue;
                    }
                    if (name === 'class' && PageClasses(m.oldValue) === PageClasses(target.getAttribute('class')))
                        continue;
                    if (name === 'style' && target.wzmLastStyle === target.getAttribute('style'))
                        continue;
                    if (target.localName === 'source')
                        CollectSourceOwner(target.parentElement, elements);
                    else
                        trees.add(target);
                }
                else if (m.type === 'childList') {
                    CollectSourceOwner(target, elements);
                    for (let node of [...m.addedNodes, ...m.removedNodes]) {
                        if (node.nodeType !== 1)
                            continue;
                        if (node.matches('style,link[rel~="stylesheet"]:not([data-wzm-sheet])'))
                            stylesheetChanged = true;
                        if (node.isConnected)
                            trees.add(node);
                    }
                }
                let svg = target.closest('svg');
                if ((svg && (target.closest('defs,symbol,svg [id],svg[id]') || m.attributeName === 'id')) ||
                    (m.type === 'childList' && [...m.addedNodes, ...m.removedNodes].some(node =>
                        node.nodeType === 1 && (node.matches('symbol,defs,svg[id],svg [id]') ||
                            node.querySelector('symbol,svg[id],svg [id]')))))
                    definitionsChanged = true;
                if (svg) {
                    while (svg.ownerSVGElement) svg = svg.ownerSVGElement;
                    svg.wzmDrawingRevision = (svg.wzmDrawingRevision || 0) + 1;
                    elements.add(svg);
                }
            }
            if (definitionsChanged) {
                for (const use of root.querySelectorAll('svg use')) {
                    let drawing = use.ownerSVGElement;
                    while (drawing && drawing.ownerSVGElement) drawing = drawing.ownerSVGElement;
                    if (drawing) elements.add(drawing);
                }
            }
            if (stylesheetChanged)
                RescanElements();
            else {
                // Sibling combinators and :has() can affect a distant image. Coalesce
                // those wider checks before paint while masking direct changes now.
                if (trees.size || elements.size) ScheduleLifecycleRescan();
                CollectTrees(trees, elements);
                ScanElements(elements);
            }
        });
        observer.observe(root, { subtree: true, childList: true, attributes: true, attributeOldValue: true, characterData: true });
        observers.push({ disconnect() {
            observer.disconnect();
            for (const event of stateEvents)
                root.removeEventListener(event, handleStateChange, true);
            root.removeEventListener('load', handleLoad, true);
            root.removeEventListener('wzm-shadow-attached', handleShadow, true);
        } });
    }
    function PageClasses(value) {
        return (value || '').split(/\s+/).filter(name => name && !name.startsWith('wizmage-')).join(' ');
    }
    function CollectSourceOwner(parent, elements) {
        if (parent && parent.localName === 'picture') {
            let img = parent.querySelector('img');
            if (img) elements.add(img);
        }
        if (parent && parent.localName === 'video')
            elements.add(parent);
    }
    function ImageLoaded(img) {
        const decision = imageDecisions.get(img);
        if (!decision || !img.wzmWizmaged || !img.hasAttribute('data-wzm-image-state') ||
            !img.complete || !img.currentSrc || img.currentSrc !== decision.image.primary) {
            ScanElements([img]);
            return;
        }
        // A masked image with the same source only needs to finish classification.
        // ResizeObserver handles any size change from the newly loaded image.
        if (decision.image.pending) {
            decision.image.pending = false;
            if (decision.result === null)
                AnalyzeSources(img, decision);
        }
    }
    //process all elements with background-image, and observe mutations for new ones
    function Start() {
        if (hasStarted || showAll)
            return;
        if (!doc.body || !doc.documentElement) {
            waitingForBody.observe(doc, { childList: true, subtree: true });
            return;
        }
        waitingForBody.disconnect();
        wzmApplyPatternAssetVars(doc);
        // Read the page's own styles during the scan. The browser paints after
        // this task, once the individual masks have been applied.
        AddClass(doc.documentElement, 'wizmage-show-html wizmage-running');
        // Reveal control, also used as the touch target indicator.
        eye.type = 'button';
        eye.style.border = '0';
        eye.style.display = 'none';
        eye.style.width = eye.style.height = '16px';
        eye.style.position = wzmIsIOS ? 'absolute' : 'fixed';
        eye.style.zIndex = '100000000';
        eye.style.cursor = 'pointer';
        eye.style.padding = '0';
        eye.style.margin = '0';
        eye.style.opacity = '.5';
        doc.body.appendChild(eye);
        if (wzmIsIOS)
            eye.style.pointerEvents = 'none';
        //observer/loop elements
        setupBody(doc);
        DoElements(doc, false);
        win.addEventListener('resize', RescanElements);
        UpdateAllowSafeForPage();
        AddClassOnce(doc.documentElement, 'wizmage-show-html');
        pointerTimer = setInterval(CheckMousePosition, 250);
        rectTimer = setInterval(UpdateElRects, 3000);
        //ALT-a, ALT-z
        doc.addEventListener('keydown', DocKeyDown);
        //notice when mouse has moved (skip on iOS to avoid hover flicker)
        if (!wzmIsIOS) {
            doc.addEventListener('mousemove', DocMouseMove);
        } else {
            doc.addEventListener('touchstart', DocTouchStart, { capture: true, passive: false });
            doc.addEventListener('touchmove', DocTouchMove, { capture: true, passive: false });
            doc.addEventListener('touchend', DocTouchEnd, { capture: true, passive: false });
            doc.addEventListener('touchcancel', DocTouchCancel, { capture: true, passive: false });
        }
        win.addEventListener('scroll', WindowScroll);
        doc.addEventListener('visibilitychange', DocVisibilityChange);
        win.addEventListener('focus', WindowFocus);
        win.addEventListener('load', WindowLoad);
        win.addEventListener('pageshow', WindowPageShow);
        hasStarted = true;
    }
    win.wzmStylesChanged = function () {
        if (styleRescanQueued || showAll || !hasStarted)
            return;
        styleRescanQueued = true;
        queueMicrotask(() => { if (styleRescanQueued) RescanElements(); });
    };
    win.wzmUpdateSettings = function (next) {
        let previous = _settings;
        _settings = wzmFilterSettings.normalize(next);
        allowSafeDomain = !!_settings.allowSafeDomain;
        if (previous.alwaysBlock !== _settings.alwaysBlock || previous.allowSafeDomain !== _settings.allowSafeDomain)
            showSafeImagesForPage = _settings.alwaysBlock && allowSafeDomain;
        if (eye && _settings.noEye) eye.style.display = 'none';
        const reclassify = previous.blockTarget !== _settings.blockTarget || previous.maxSafe !== _settings.maxSafe ||
            previous.alwaysBlock !== _settings.alwaysBlock || previous.serverUrl !== _settings.serverUrl;
        if (reclassify)
            imageDecisions = new WeakMap();
        if (reclassify || previous.noPattern !== _settings.noPattern || previous.allowSafeDomain !== _settings.allowSafeDomain)
            RescanElements();
    };
    function RescanElements() {
        styleRescanQueued = false;
        if (showAll || !hasStarted)
            return;
        if (rescanFrame !== null) {
            win.cancelAnimationFrame(rescanFrame);
            rescanFrame = null;
        }
        DoElements(doc.documentElement, true);
    }
    function DoElements(root, includeRoot) {
        const elements = new Set();
        CollectElements(root, includeRoot, elements);
        ScanElements(elements);
    }
    function CollectTrees(trees, elements) {
        for (const root of trees) {
            let ancestor = root.parentNode;
            while (ancestor && !trees.has(ancestor)) ancestor = ancestor.parentNode;
            if (!ancestor) CollectElements(root, true, elements);
        }
    }
    function CollectElements(root, includeRoot, elements) {
        if (!root || !root.querySelectorAll)
            return;
        if (includeRoot && root.nodeType === 1)
            CollectElement(root, elements);
        for (let el of root.querySelectorAll('*'))
            CollectElement(el, elements);
    }
    function CollectElement(el, elements) {
        if (el === eye || !el.isConnected || /^(head|meta|link|script|style|title|source|track|noscript|template)$/.test(el.localName))
            return;
        let shadow = pageShadowRoot(el);
        if (shadow) {
            setupBody(shadow);
            CollectElements(shadow, false, elements);
        }
        if (el.namespaceURI !== 'http://www.w3.org/2000/svg' || (el.localName === 'svg' && !el.ownerSVGElement))
            elements.add(el);
    }
    function DocTouchStart(e) {
        if (!e.isTrusted) return;
        if (!wzmIsIOS)
            return;
        if (e.touches && e.touches.length >= 3) {
            RehideAll();
            twoFingerTapPossible = false;
            twoFingerTapMoved = false;
            twoFingerTapState = 0;
            e.preventDefault();
            e.stopPropagation();
            return;
        }
        if (e.touches && e.touches.length === 2) {
            twoFingerTapPossible = true;
            twoFingerTapMoved = false;
            let t1 = e.touches[0], t2 = e.touches[1];
            twoFingerStartX = (t1.clientX + t2.clientX) / 2;
            twoFingerStartY = (t1.clientY + t2.clientY) / 2;
        } else {
            twoFingerTapPossible = false;
        }
    }
    function DocTouchMove(e) {
        if (!twoFingerTapPossible)
            return;
        if (!e.touches || e.touches.length !== 2) {
            twoFingerTapPossible = false;
            return;
        }
        let t1 = e.touches[0], t2 = e.touches[1];
        let x = (t1.clientX + t2.clientX) / 2;
        let y = (t1.clientY + t2.clientY) / 2;
        let dx = Math.abs(x - twoFingerStartX);
        let dy = Math.abs(y - twoFingerStartY);
        if (dx + dy > longPressMoveThreshold)
            twoFingerTapMoved = true;
    }
    function DocTouchEnd(e) {
        if (!e.isTrusted) return;
        if (!twoFingerTapPossible)
            return;
        if (e.touches && e.touches.length > 0)
            return;
        if (!twoFingerTapMoved) {
            if (twoFingerTapState === 0) {
                ShowEyeAt(twoFingerStartX, twoFingerStartY, true);
                twoFingerTapState = 1;
            }
            else if (twoFingerTapState === 1) {
                ShowSafeImagesForPage();
                twoFingerTapState = 2;
                if (eye)
                    eye.style.display = 'none';
            }
            e.preventDefault();
            e.stopPropagation();
        }
        twoFingerTapPossible = false;
        twoFingerTapMoved = false;
    }
    function DocTouchCancel() {
        twoFingerTapPossible = false;
        twoFingerTapMoved = false;
    }
    function AddCssUrls(value, urls) {
        if (!value || !value.includes('url('))
            return;
        for (let match of value.matchAll(/url\(\s*(?:"((?:\\.|[^"])*)"|'((?:\\.|[^'])*)'|([^)]*?))\s*\)/gi)) {
            let url = (match[1] || match[2] || match[3] || '').replace(/\\(["'\\])/g, '$1');
            if (url)
                urls.add(url);
        }
    }
    function ReadImage(el) {
        let urls = new Set(), kind = 'background', selection = '', pending = false, pseudoContent = false;
        let primary = '', pseudoWidth = 0, pseudoHeight = 0, vector = false;
        if (isImg(el)) {
            kind = 'img';
            let picture = el.parentElement && el.parentElement.localName === 'picture' ? el.parentElement : null;
            selection = JSON.stringify([el.getAttribute('src'), el.srcset, el.sizes, picture && Array.from(picture.querySelectorAll('source'), source => [source.srcset, source.sizes, source.media, source.type])]);
            primary = el.currentSrc || el.src;
            if (primary) urls.add(primary);
            pending = !el.complete || (!primary && !!(el.srcset || picture));
        }
        else if (el.localName === 'input' && el.type === 'image') {
            kind = 'opaque';
            if (el.src) urls.add(el.src);
        }
        else if (el.localName === 'canvas') {
            // A live drawing surface has no stable source URL or classification.
            kind = 'opaque';
            urls.add('');
        }
        else if (el.localName === 'svg') {
            kind = 'opaque';
            selection = String(el.wzmDrawingRevision || 0);
            for (let image of el.querySelectorAll('image')) {
                let href = image.href && image.href.baseVal;
                if (href) urls.add(href);
            }
            vector = !urls.size || !!el.querySelector('path,use,text,rect,circle,ellipse,line,polygon,polyline,foreignObject');
        }
        else if (el.localName === 'object' || el.localName === 'embed') {
            let mime = (el.type || '').toLowerCase(), src = el.data || el.src || '';
            if (!mime || /^(image|video)\//.test(mime)) {
                kind = 'opaque';
                urls.add(mime.startsWith('video/') ? '' : src);
            }
        }

        let style = win.getComputedStyle(el);
        for (let prop of ['background-image', 'content', 'border-image-source'])
            AddCssUrls(style.getPropertyValue(prop), urls);
        // The inherited list image only draws on elements with a marker.
        if (style.display.includes('list-item')) AddCssUrls(style.listStyleImage, urls);
        if ((style.maskImage || style.webkitMaskImage || '').includes('url(')) {
            AddCssUrls(style.maskImage || style.webkitMaskImage, urls);
            kind = 'opaque';
        }
        let animated = style.animationName !== 'none' || el.wzmHasWebAnimation;
        for (let pseudo of ['::before', '::after']) {
            let p = win.getComputedStyle(el, pseudo);
            animated ||= p.animationName !== 'none';
            const content = p.content;
            if (!content || content === 'none' || content === 'normal')
                continue;
            if (content.includes('url(')) pseudoContent = true;
            let pseudoUrls = new Set();
            for (let prop of ['background-image', 'content', 'border-image-source'])
                AddCssUrls(p.getPropertyValue(prop), pseudoUrls);
            if (p.display.includes('list-item')) AddCssUrls(p.listStyleImage, pseudoUrls);
            let mask = p.maskImage || p.webkitMaskImage || '';
            if (mask.includes('url(')) {
                AddCssUrls(mask, pseudoUrls);
                pseudoContent = true;
            }
            if (pseudoUrls.size) {
                for (let url of pseudoUrls) urls.add(url);
                pseudoWidth = Math.max(pseudoWidth, parseFloat(p.width) || 0);
                pseudoHeight = Math.max(pseudoHeight, parseFloat(p.height) || 0);
            }
        }
        // A carousel may change URLs between animationstart and animationend.
        // Classify every URL in the running effect before exposing any frame.
        if (animated && el.getAnimations) {
            for (let animation of el.getAnimations()) {
                if (!animation.effect || !animation.effect.getKeyframes) continue;
                for (let frame of animation.effect.getKeyframes()) {
                    for (let property of ['background', 'backgroundImage', 'borderImageSource', 'listStyleImage', 'content'])
                        AddCssUrls(frame[property], urls);
                    if (frame.content && frame.content.includes('url(')) pseudoContent = true;
                    if (frame.maskImage && frame.maskImage.includes('url(')) {
                        AddCssUrls(frame.maskImage, urls);
                        kind = 'opaque';
                    }
                }
            }
        }
        if (!urls.size && !pending && !vector)
            return null;
        let resolved = Array.from(urls, value => {
            if (!value) return '';
            try { return new URL(value, el.baseURI).href; } catch { return ''; }
        });
        return { urls: resolved, vector, kind, primary, pending, pseudoContent, pseudoWidth, pseudoHeight, key: JSON.stringify([kind, selection, resolved]) };
    }
    // Preserve an author's inline !important declaration while overriding it. A page
    // can replace it while the image is masked (e.g. a virtualized background tile).
    function OverrideImageStyle(el, property, mask, force) {
        let saved = el.wzmImageOverrides || (el.wzmImageOverrides = new Map());
        let current = el.style.getPropertyValue(property), priority = el.style.getPropertyPriority(property);
        let old = saved.get(property);
        if (old && current === old.mask && priority === 'important' && old.requested === mask)
            return;
        if (!force && priority !== 'important') {
            saved.delete(property);
            return;
        }
        if (!old || current !== old.mask || priority !== 'important')
            saved.set(property, { value: current, priority });
        el.style.setProperty(property, mask, 'important');
        let override = saved.get(property);
        override.requested = mask;
        override.mask = el.style.getPropertyValue(property);
        el.wzmLastStyle = el.getAttribute('style');
    }
    function ClearImageMask(el) {
        RemoveWzmAttr(el, 'data-wzm-image-state');
        RemoveWzmAttr(el, 'data-wzm-pseudo-content');
        RemoveWzmAttr(el, 'data-wzm-no-pattern');
        if (el.wzmImageOverrides) {
            for (let [prop, old] of el.wzmImageOverrides) {
                if (el.style.getPropertyValue(prop) !== old.mask || el.style.getPropertyPriority(prop) !== 'important')
                    continue;
                if (old.value) el.style.setProperty(prop, old.value, old.priority);
                else el.style.removeProperty(prop);
            }
            el.wzmImageOverrides = null;
            el.wzmLastStyle = el.getAttribute('style');
        }
        MarkWizmaged(el, false);
    }
    function ApplyImageDecision(el, decision) {
        let result = decision.result;
        el.wzmBad = result === 1;
        el.wzmChecking = result === null;
        el.wzmUnchecked = result === null || result === -1;
        el.wzmAlwaysBlock = result === 0 && _settings.alwaysBlock && !showSafeImagesForPage;
        if (decision.revealed || (result === 0 && !el.wzmAlwaysBlock)) {
            ClearImageMask(el);
            return;
        }
        let state = el.wzmAlwaysBlock ? 'safe' : el.wzmBad ? 'blocked' : el.wzmChecking ? 'checking' : 'unchecked';
        SetWzmAttr(el, 'data-wzm-image-state', state);
        if (_settings.noPattern) SetWzmAttr(el, 'data-wzm-no-pattern', '1');
        else RemoveWzmAttr(el, 'data-wzm-no-pattern');
        if (decision.image.pseudoContent) SetWzmAttr(el, 'data-wzm-pseudo-content', '1');
        else RemoveWzmAttr(el, 'data-wzm-pseudo-content');
        if (decision.image.kind === 'img') {
            // Moving the replaced content outside its clipped object box retains
            // its intrinsic dimensions, responsive selection, loading and events.
            OverrideImageStyle(el, 'object-position', '-1000000px -1000000px', true);
        }
        let root = el.getRootNode();
        if (decision.image.kind === 'opaque' || (root.host && !styledShadowRoots.has(root)))
            OverrideImageStyle(el, 'opacity', '0', true);
        else if (el.wzmImageOverrides && el.wzmImageOverrides.has('opacity')) {
            let old = el.wzmImageOverrides.get('opacity');
            if (el.style.getPropertyValue('opacity') === old.mask)
                el.style.setProperty('opacity', old.value, old.priority);
            el.wzmImageOverrides.delete('opacity');
            el.wzmLastStyle = el.getAttribute('style');
        }
        OverrideImageStyle(el, 'background-image', 'var(--wzm-image-fill, none)', false);
        OverrideImageStyle(el, 'border-image-source', 'none', false);
        OverrideImageStyle(el, 'list-style-image', 'none', false);
        OverrideImageStyle(el, 'content', 'normal', false);
        MarkWizmaged(el, true);
        DoMouseEventListeners(el, true);
    }
    function AnalyzeSources(el, decision) {
        let unresolved = decision.image.urls.length + Number(decision.image.vector), unknown = false;
        function accept(result) {
            if (showAll || imageDecisions.get(el) !== decision || !el.isConnected || decision.result === 1)
                return;
            if (isImg(el) && el.currentSrc && el.currentSrc !== decision.image.primary) {
                ScanElements([el]);
                return;
            }
            if (result === 1) decision.result = 1;
            else {
                if (result !== 0) unknown = true;
                if (--unresolved) return;
                decision.result = unknown ? -1 : 0;
            }
            ApplyImageDecision(el, decision);
        }
        if (decision.image.vector) {
            const snapshot = decision.image.snapshot;
            const current = () => !showAll && el.isConnected && imageDecisions.get(el) === decision;
            if (!snapshot) accept(-1);
            else {
                const { blockTarget, serverUrl } = _settings;
                const key = JSON.stringify([blockTarget, serverUrl, snapshot.key]);
                wzmAnalyzeLocally(async () => {
                    if (svgResults.has(key)) return svgResults.get(key);
                    const classification = (async () => {
                        const png = await snapshot.rasterize();
                        if (showAll || _settings.blockTarget !== blockTarget || _settings.serverUrl !== serverUrl) return -1;
                        if (wzmIsSafari) return wzmLocalImageResult({ r: 'classifyLocalImage', base64: png.split(',')[1] });
                        return new Promise(resolve => wzmAnalyzeImage(png, resolve));
                    })().catch(() => -1);
                    if (svgResults.size >= 128) svgResults.delete(svgResults.keys().next().value);
                    svgResults.set(key, classification);
                    const result = await classification;
                    if (result === -1 && svgResults.get(key) === classification) svgResults.delete(key);
                    return result;
                }, accept, current);
            }
        }
        for (let url of decision.image.urls) {
            if (decision.result === 1) break;
            function finish(result) {
                const current = () => !showAll && el.isConnected && imageDecisions.get(el) === decision &&
                    (el.currentSrc || el.src) === url;
                if (result === -1 && wzmIsSafari && isImg(el) && current())
                    wzmAnalyzeLocally(() => classifyLocalImage(el), accept, current);
                else
                    accept(result);
            }
            if (/^(https?:|data:image\/)/i.test(url)) wzmAnalyzeImage(url, finish);
            else finish(-1);
        }
    }
    function ScanElements(elements) {
        if (showAll)
            return;

        // Probe and restore in batches so CSS and layout can be read without
        // invalidating style between elements. Finish all writes before paint.
        const candidates = [], probes = [], updates = [];
        try {
            for (const el of elements) {
                if (!el.isConnected || el === eye) continue;
                candidates.push(el);
                if (el instanceof HTMLVideoElement || !el.hasAttribute('data-wzm-image-state')) continue;
                const overridden = [];
                probes.push({ el, overridden });
                el.setAttribute('data-wzm-probe', '');
                // Restore the original inline cascade, including var() and relative URLs.
                for (const [prop, old] of el.wzmImageOverrides || []) {
                    if (prop === 'object-position' || prop === 'opacity' || el.style.getPropertyValue(prop) !== old.mask)
                        continue;
                    overridden.push([prop, old.mask]);
                    el.style.setProperty(prop, old.value, old.priority);
                }
            }
            for (const el of candidates) {
                const video = el instanceof HTMLVideoElement;
                const image = video ? null : ReadImage(el);
                if (video || image || imageDecisions.has(el) || resizeTargets.has(el) ||
                    el.wzmWizmaged || el.hasAttribute('data-wzm-image-state'))
                    updates.push({ el, video, image });
            }
        } finally {
            for (const { el, overridden } of probes) {
                for (const [prop, mask] of overridden) el.style.setProperty(prop, mask, 'important');
                if (overridden.length) el.wzmLastStyle = el.getAttribute('style');
                el.removeAttribute('data-wzm-probe');
            }
        }

        const maxSafe = _settings.maxSafe;
        for (const update of updates) {
            const { el, video, image } = update;
            if (video) {
                if (!el.wzmTracked) el.wzmRect = el.getBoundingClientRect();
                continue;
            }
            if (!image) continue;
            const rect = el.getBoundingClientRect();
            el.wzmRect = rect;
            update.small = rect.width > 0 && rect.height > 0 &&
                Math.max(rect.width, image.pseudoWidth) <= maxSafe && Math.max(rect.height, image.pseudoHeight) <= maxSafe;
            if (!update.small && image.vector && _settings.blockTarget !== 'all') {
                image.snapshot = wzmInlineSvg.snapshot(el);
                if (image.snapshot) image.key += image.snapshot.key;
            }
        }
        for (const { el, video, image, small } of updates)
            UpdateElement(el, video, image, small);
    }
    function UpdateElement(el, video, image, small) {
        if (video) {
            if (!wzmVideoRevealed(el))
                BlockVideoAsMatchedFilter(el);
            return;
        }
        if (image && resizeObserver && !resizeTargets.has(el)) {
            resizeObserver.observe(el);
            resizeTargets.add(el);
        }
        if (!image || small) {
            imageDecisions.delete(el);
            if (el.wzmWizmaged || el.hasAttribute('data-wzm-image-state')) ClearImageMask(el);
            if (!image && resizeTargets.delete(el)) resizeObserver.unobserve(el);
            return;
        }
        let previous = imageDecisions.get(el);
        if (previous && previous.image.key === image.key) {
            let justLoaded = previous.image.pending && !image.pending;
            previous.image = image;
            ApplyImageDecision(el, previous);
            if (justLoaded && previous.result === null) AnalyzeSources(el, previous);
            return;
        }
        if (previous || el.wzmWizmaged) ClearImageMask(el);
        let all = _settings.blockTarget === 'all';
        let decision = { image, result: all ? 1 : null, revealed: false };
        imageDecisions.set(el, decision);
        ApplyImageDecision(el, decision);
        if (!all && !image.pending)
            AnalyzeSources(el, decision);
    }
    function MarkWizmaged(el, toggle) {
        if (toggle) {
            if (el.wzmUnchecked === undefined)
                el.wzmUnchecked = true;
            el.wzmWizmaged = true;
            el.wzmBeenBlocked = true;
            if (!el.wzmTracked) {
                elList.push(el);
                el.wzmTracked = true;
                if (!el.wzmRect) el.wzmRect = el.getBoundingClientRect();
            }
        }
        else
            el.wzmWizmaged = false;
    }
    function AddClassOnce(el, c) {
        if (!HasClass(el, c))
            AddClass(el, c);
    }
    function HasClass(el, c) {
        return (' ' + GetClassName(el) + ' ').indexOf(' ' + c + ' ') > -1;
    }
    function GetClassName(el) {
        return typeof el.className == 'string' ? el.className : '';
    }
    function SetWzmAttr(el, name, value) {
        if (el && el.setAttribute && el.getAttribute(name) !== value)
            el.setAttribute(name, value);
    }
    function RemoveWzmAttr(el, name) {
        if (el && el.removeAttribute && el.hasAttribute(name))
            el.removeAttribute(name);
    }
    function BlockVideoAsMatchedFilter(el) {
        if (!el)
            return;
        if (!el.wzmVideoGuard) {
            // Native media events do not bubble out of declarative shadow roots.
            // Checking here also detects srcObject changes, which have no DOM attribute.
            el.wzmVideoGuard = function () {
                if (wzmVideoRevealed(el))
                    return;
                if (wzmVideoFiltering && !el.wzmWizmaged)
                    BlockVideoAsMatchedFilter(el);
                if (wzmVideoFiltering && !el.paused)
                    el.pause();
            };
            for (const type of ['loadstart', 'loadedmetadata', 'emptied', 'play', 'playing'])
                el.addEventListener(type, el.wzmVideoGuard);
        }
        if (!el.paused)
            el.pause();
        ApplyImageDecision(el, { result: 1, image: { kind: 'img', pseudoContent: true } });
        SetWzmAttr(el, 'data-wzm-locked', '1');
    }
    function UnlockVideo(el) {
        RemoveWzmAttr(el, 'data-wzm-locked');
        ClearImageMask(el);
        wzmRevealVideo(el);
    }
    function RehideEl(el) {
        if (!el || !el.wzmBeenBlocked)
            return;
        if (el instanceof HTMLVideoElement) {
            wzmForgetVideo(el);
            BlockVideoAsMatchedFilter(el);
        }
        else {
            let decision = imageDecisions.get(el);
            if (!decision) return;
            decision.revealed = false;
            ScanElements([el]);
        }
        el.wzmTapState = 0;
    }
    function RehideAll() {
        if (showAll || !elList.length)
            return;
        for (let el of elList)
            RehideEl(el);
        if (eye)
            eye.style.display = 'none';
        lastTapEyeEl = null;
    }
    function DoMouseEventListeners(el, toggle) {
        if (toggle && !el.wzmHasMouseEventListeners) {
            el.addEventListener('mouseover', mouseEntered);
            el.addEventListener('mouseout', mouseLeft);
            el.wzmHasMouseEventListeners = true;
            DoTouchEventListeners(el, true);
        }
        else if (!toggle && el.wzmHasMouseEventListeners) {
            el.removeEventListener('mouseover', mouseEntered);
            el.removeEventListener('mouseout', mouseLeft);
            el.wzmHasMouseEventListeners = false;
            DoTouchEventListeners(el, false);
        }
    }
    function DoTouchEventListeners(el, toggle) {
        if (!wzmIsIOS)
            return;
        if (toggle && !el.wzmHasTouchEventListeners) {
            el.wzmTouchStartHandler = function (e) {
                if (!e.isTrusted) return;
                let now = Date.now();
                let allowRehideTap = !el.wzmWizmaged && el.wzmLastShownAt && (now - el.wzmLastShownAt < rehideTapWindow);
                if (showAll || (!el.wzmWizmaged && !allowRehideTap))
                    return;
                if (e.touches && e.touches.length > 1)
                    return;
                el.wzmConsumeClickUntil = 0;
                el.wzmTouchStartedBlocked = true;
                el.wzmTapMoved = false;
                let touch = e.touches && e.touches[0];
                if (touch) {
                    el.wzmTouchStartX = touch.clientX;
                    el.wzmTouchStartY = touch.clientY;
                }
            };
            el.wzmTouchMoveHandler = function (e) {
                if (!el.wzmTouchStartedBlocked)
                    return;
                let touch = e.touches && e.touches[0];
                if (!touch)
                    return;
                let dx = Math.abs(touch.clientX - (el.wzmTouchStartX || 0));
                let dy = Math.abs(touch.clientY - (el.wzmTouchStartY || 0));
                if (dx + dy > longPressMoveThreshold)
                    el.wzmTapMoved = true;
            };
            el.wzmTouchEndHandler = function (e) {
                if (!e.isTrusted) return;
                if (el.wzmTouchStartedBlocked && !el.wzmTapMoved) {
                    let now = Date.now();
                    let state = el.wzmTapState || 0;
                    let consumed = false;
                    if (state === 0) {
                        ShowEyeCentered(el);
                        el.wzmTapState = 1;
                        consumed = true;
                    }
                    else if (state === 1) {
                        ShowEl.call(el);
                        el.wzmTapState = 2;
                        el.wzmLastShownAt = now;
                        if (eye)
                            eye.style.display = 'none';
                        consumed = true;
                    }
                    else if (state === 2) {
                        if (el.wzmLastShownAt && (now - el.wzmLastShownAt < rehideTapWindow)) {
                            RehideEl(el);
                            el.wzmLastShownAt = 0;
                            consumed = true;
                        }
                    }
                    if (consumed) {
                        el.wzmConsumeClickUntil = now + 600;
                        e.preventDefault();
                        e.stopPropagation();
                    }
                }
                el.wzmTouchStartedBlocked = false;
                el.wzmTapMoved = false;
            };
            el.wzmTouchCancelHandler = function () {
                el.wzmTouchStartedBlocked = false;
                el.wzmTapMoved = false;
            };
            el.wzmClickCaptureHandler = function (e) {
                if (el.wzmWizmaged) {
                    e.preventDefault();
                    e.stopPropagation();
                    return;
                }
                if (el.wzmConsumeClickUntil && Date.now() < el.wzmConsumeClickUntil) {
                    e.preventDefault();
                    e.stopPropagation();
                    el.wzmConsumeClickUntil = 0;
                }
            };
            el.wzmContextMenuHandler = function (e) {
                if (el.wzmWizmaged || (el.wzmConsumeClickUntil && Date.now() < el.wzmConsumeClickUntil)) {
                    e.preventDefault();
                    e.stopPropagation();
                }
            };
            el.addEventListener('touchstart', el.wzmTouchStartHandler, { capture: true, passive: false });
            el.addEventListener('touchmove', el.wzmTouchMoveHandler, { capture: true, passive: false });
            el.addEventListener('touchend', el.wzmTouchEndHandler, { capture: true, passive: false });
            el.addEventListener('touchcancel', el.wzmTouchCancelHandler, { capture: true, passive: false });
            el.addEventListener('click', el.wzmClickCaptureHandler, true);
            el.addEventListener('contextmenu', el.wzmContextMenuHandler, true);
            el.wzmHasTouchEventListeners = true;
        }
        else if (!toggle && el.wzmHasTouchEventListeners) {
            el.removeEventListener('touchstart', el.wzmTouchStartHandler, true);
            el.removeEventListener('touchmove', el.wzmTouchMoveHandler, true);
            el.removeEventListener('touchend', el.wzmTouchEndHandler, true);
            el.removeEventListener('touchcancel', el.wzmTouchCancelHandler, true);
            el.removeEventListener('click', el.wzmClickCaptureHandler, true);
            el.removeEventListener('contextmenu', el.wzmContextMenuHandler, true);
            el.wzmTouchStartHandler = null;
            el.wzmTouchMoveHandler = null;
            el.wzmTouchEndHandler = null;
            el.wzmTouchCancelHandler = null;
            el.wzmClickCaptureHandler = null;
            el.wzmContextMenuHandler = null;
            el.wzmHasTouchEventListeners = false;
        }
    }
    function DoHover(el, toggle, evt) {
        let coords = el.wzmRect;
        if (toggle && !el.wzmHasHover) {
            if (mouseOverEl && mouseOverEl != el)
                DoHover(mouseOverEl, false);
            mouseOverEl = el;
            DoHoverVisual(el, true, coords);
            el.wzmHasHover = true;
        }
        else if (!toggle && el.wzmHasHover && (!evt || !coords || !IsMouseIn(evt, coords))) {
            DoHoverVisual(el, false, coords);
            el.wzmHasHover = false;
            if (el == mouseOverEl)
                mouseOverEl = undefined;
        }
    }
    function DoHoverVisual(el, toggle, coords) {
        if (wzmIsIOS)
            return;
        if (toggle && !el.wzmHasHoverVisual && el.wzmWizmaged) {
            if (!_settings.noEye) {
                //eye
                if (!eye.parentElement) //page js may have removed it
                    doc.body.appendChild(eye);
                PositionEye(el, coords);
                eye.style.display = 'block';
                eye.style.backgroundColor = el instanceof HTMLVideoElement ? '#fff' : '';
                let setupEye = function () {
                    eye.style.backgroundImage = eyeCSSUrl;
                    eye.setAttribute('aria-label', el instanceof HTMLVideoElement ? 'Show video' : 'Show image');
                    eye.onclick = function (e) {
                        if (!e.isTrusted) return;
                        if (e && (e.ctrlKey || e.shiftKey)) {
                            e.stopPropagation();
                            ShowSafeImagesForPage();
                            DoHoverVisualClearTimer(el, true);
                            return;
                        }
                        e.stopPropagation();
                        ShowEl.call(el);
                        eye.style.backgroundImage = undoCSSUrl;
                        eye.setAttribute('aria-label', el instanceof HTMLVideoElement ? 'Hide video' : 'Hide image');
                        DoHoverVisualClearTimer(el, true);
                        eye.onclick = function (e) {
                            if (!e.isTrusted) return;
                            e.stopPropagation();
                            RehideEl(el);
                            setupEye();
                            DoHoverVisualClearTimer(el, true);
                        };
                    };
                };
                setupEye();
            }
            else {
                SetWzmAttr(el, 'data-wzm-light', '1');
                AddClass(el, 'wizmage-light');
            }
            DoHoverVisualClearTimer(el, true);
            el.wzmHasHoverVisual = true;
        }
        else if (!toggle && el.wzmHasHoverVisual) {
            if (!_settings.noEye)
                eye.style.display = 'none';
            else {
                RemoveWzmAttr(el, 'data-wzm-light');
                RemoveClass(el, 'wizmage-light');
            }
            DoHoverVisualClearTimer(el, false);
            el.wzmHasHoverVisual = false;
        }
    }
    function ShowEyeCentered(el) {
        if (!el || !el.wzmWizmaged)
            return;
        if (_settings.noEye) {
            SetWzmAttr(el, 'data-wzm-light', '1');
            AddClass(el, 'wizmage-light');
            return;
        }
        if (lastTapEyeEl && lastTapEyeEl != el) {
            RemoveWzmAttr(lastTapEyeEl, 'data-wzm-light');
            RemoveClass(lastTapEyeEl, 'wizmage-light');
            lastTapEyeEl.wzmTapState = 0;
            lastTapEyeEl.wzmLastShownAt = 0;
            lastTapEyeEl.wzmConsumeClickUntil = 0;
            if (eye)
                eye.style.display = 'none';
        }
        lastTapEyeEl = el;
        let rect = el.getBoundingClientRect();
        if (!eye.parentElement)
            doc.body.appendChild(eye);
        let scrollX = wzmIsIOS ? (win.pageXOffset || doc.documentElement.scrollLeft || doc.body.scrollLeft || 0) : 0;
        let scrollY = wzmIsIOS ? (win.pageYOffset || doc.documentElement.scrollTop || doc.body.scrollTop || 0) : 0;
        let size = 32;
        eye.style.width = eye.style.height = size + 'px';
        eye.style.left = (rect.left + scrollX + rect.width / 2 - size / 2) + 'px';
        eye.style.top = (rect.top + scrollY + rect.height / 2 - size / 2) + 'px';
        eye.style.display = 'block';
        eye.style.opacity = '.6';
        eye.style.cursor = 'default';
        eye.style.pointerEvents = 'none';
        eye.style.filter = 'none';
        eye.style.backgroundColor = el instanceof HTMLVideoElement ? '#fff' : '';
        eye.style.backgroundImage = eyeCSSUrl;
    }
    function ShowEyeAt(x, y, isGreen) {
        if (!eye.parentElement)
            doc.body.appendChild(eye);
        let scrollX = wzmIsIOS ? (win.pageXOffset || doc.documentElement.scrollLeft || doc.body.scrollLeft || 0) : 0;
        let scrollY = wzmIsIOS ? (win.pageYOffset || doc.documentElement.scrollTop || doc.body.scrollTop || 0) : 0;
        let size = 32;
        eye.style.width = eye.style.height = size + 'px';
        eye.style.left = (x + scrollX - size / 2) + 'px';
        eye.style.top = (y + scrollY - size / 2) + 'px';
        eye.style.display = 'block';
        eye.style.opacity = '.7';
        eye.style.cursor = 'default';
        eye.style.pointerEvents = 'none';
        eye.style.backgroundColor = '';
        eye.style.backgroundImage = eyeCSSUrl;
        eye.style.filter = isGreen ? 'hue-rotate(90deg) saturate(3) brightness(1.2)' : 'none';
        lastTapEyeEl = null;
    }
    function SetShowSafeImages(allow) {
        showSafeImagesForPage = !!_settings.alwaysBlock && allow;
        for (let el of elList) {
            let decision = imageDecisions.get(el);
            if (decision && decision.result === 0)
                ApplyImageDecision(el, decision);
        }
    }
    function ShowSafeImagesForPage() {
        SetShowSafeImages(true);
    }
    function UpdateAllowSafeForPage() {
        SetShowSafeImages(allowSafeDomain);
    }
    function DoHoverVisualClearTimer(el, toggle) {
        if (toggle) {
            DoHoverVisualClearTimer(el, false);
            el.wzmClearHoverVisualTimer = setTimeout(function () { DoHoverVisual(el, false); }, 2500);
        }
        else if (!toggle && el.wzmClearHoverVisualTimer) {
            clearTimeout(el.wzmClearHoverVisualTimer);
            el.wzmClearHoverVisualTimer = undefined;
        }
    }
    function PositionEye(el, coords) {
        if (!coords)
            return;
        let scrollX = wzmIsIOS ? (win.pageXOffset || doc.documentElement.scrollLeft || doc.body.scrollLeft || 0) : 0;
        let scrollY = wzmIsIOS ? (win.pageYOffset || doc.documentElement.scrollTop || doc.body.scrollTop || 0) : 0;
        eye.style.top = ((coords.top < 0 ? 0 : coords.top) + scrollY) + 'px';
        let left = coords.right;
        if (left > doc.documentElement.clientWidth)
            left = doc.documentElement.clientWidth;
        eye.style.left = (left + scrollX - 16) + 'px';
    }
    function UpdateElRects() {
        let connected = [];
        for (let el of elList) {
            if (!el || !el.isConnected) {
                if (el)
                    el.wzmTracked = false;
                continue;
            }
            connected.push(el);
            if (el.wzmBeenBlocked)
                el.wzmRect = el.getBoundingClientRect();
        }
        elList = connected;
    }
    function CheckMousePosition() {
        if (wzmIsIOS)
            return;
        if (!mouseMoved || !mouseEvent || !contentLoaded || showAll || windowScrollIX > 0)
            return;
        mouseMoved = false;
        //see if needs to defocus current
        if (mouseOverEl) {
            let coords = mouseOverEl.wzmRect;
            if (!coords || !IsMouseIn(mouseEvent, coords))
                DoHover(mouseOverEl, false);
            else if (mouseOverEl.wzmWizmaged) {
                if (!mouseOverEl.wzmHasHoverVisual)
                    DoHoverVisual(mouseOverEl, true, coords);
                else {
                    DoHoverVisualClearTimer(mouseOverEl, true);
                    PositionEye(mouseOverEl, coords);
                }
            }
        }
        //find element under mouse
        let foundEl = mouseOverEl, found = false, foundSize = (foundEl && foundEl.wzmRect) ? foundEl.wzmRect.width * foundEl.wzmRect.height : undefined;
        for (let el of elList) {
            if (el == foundEl || !el.wzmBeenBlocked)
                continue;
            let rect = el.wzmRect;
            if (rect && IsMouseIn(mouseEvent, rect)) {
                //If not foundEl yet, use this. Else if foundEl has not got wzmBG, then if ours does, use it. Else if foundEl is bigger, use this.
                let useThis = false;
                if (!foundEl)
                    useThis = true;
                else if (!foundEl.wzmWizmaged && el.wzmWizmaged) {
                    useThis = true;
                }
                else if ((!foundSize || (foundSize > rect.width * rect.height)) && foundEl.wzmWizmaged == el.wzmWizmaged)
                    useThis = true;
                if (useThis) {
                    foundEl = el;
                    foundSize = rect.width * rect.height;
                    found = true;
                }
            }
        }
        if (found && foundEl && foundEl != mouseOverEl) {
            DoHover(foundEl, true);
        }
    }
    function IsMouseIn(mouseEvt, coords) {
        return mouseEvt.x >= coords.left && mouseEvt.x < coords.right && mouseEvt.y >= coords.top && mouseEvt.y < coords.bottom;
    }
    function ShowEl() {
        let el = this;
        if (el instanceof HTMLVideoElement)
            UnlockVideo(el);
        else {
            let decision = imageDecisions.get(el);
            if (decision) decision.revealed = true;
            ClearImageMask(el);
        }
        RemoveWzmAttr(el, 'data-wzm-light');
        RemoveClass(el, 'wizmage-light');
        if (showAll) DoMouseEventListeners(el, false);
    }
    Start();
}
function RemoveClass(el, n) {
    let names = (n || '').split(/\s+/).filter(Boolean);
    if (el.classList && names.length) {
        el.classList.remove(...names);
        return;
    }
    let oldClass = el.className, newClass = el.className.replace(new RegExp('\\b' + n + '\\b'), '');
    if (oldClass != newClass) {
        el.className = newClass;
    }
}
function AddClass(el, c) {
    let names = (c || '').split(/\s+/).filter(Boolean);
    if (el.classList && names.length) {
        el.classList.add(...names);
        return;
    }
    el.className += ' ' + c;
}

// Begin observing as the parser creates the body, including shadow media
// before DOMContentLoaded. Until settings arrive even the size exception waits.
applyEffectiveSettings({ ...wzmFilterSettings.normalize(), maxSafe: 0 }, false);
RefreshSettings();
