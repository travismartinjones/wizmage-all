// A content script in the page world can intercept site calls, including play()
// on detached videos. The isolated content script owns the filtering decision.
(() => {
    const nativePlay = HTMLMediaElement.prototype.play;
    const nativePause = HTMLMediaElement.prototype.pause;
    const pending = new Map();
    const playing = new Set();
    const pendingAutoplay = new Set();
    const blockedAutoplay = new WeakSet();
    const watched = new WeakSet();
    let floatingVideo;

    // Exchange a private DOM event target with the isolated script once at
    // document_start. Ordinary page events cannot grant playback permission.
    const channel = document.createDocumentFragment();
    const tellIsolated = EventTarget.prototype.dispatchEvent.bind(channel);
    function connect() {
        const offer = new MouseEvent('wzm-video-channel', { relatedTarget: channel, cancelable: true });
        if (!document.dispatchEvent(offer))
            document.removeEventListener('wzm-video-connect', connect);
    }
    document.addEventListener('wzm-video-connect', connect);
    connect();

    // CSSOM edits do not produce DOM mutations. Notify the isolated scanner
    // after a batch of rule edits, including constructable stylesheets.
    let styleChangeQueued = false;
    function stylesChanged() {
        if (styleChangeQueued) return;
        styleChangeQueued = true;
        queueMicrotask(() => {
            styleChangeQueued = false;
            tellIsolated(new Event('stylesheet'));
        });
    }
    function watchStyleMethod(proto, name, ruleOnly = false) {
        const descriptor = proto && Object.getOwnPropertyDescriptor(proto, name);
        if (!descriptor || typeof descriptor.value !== 'function' || !descriptor.configurable) return;
        const original = descriptor.value;
        Object.defineProperty(proto, name, { ...descriptor, value: function (...args) {
            const result = original.apply(this, args);
            if (!ruleOnly || this.parentRule) {
                if (name === 'replace') result.then(stylesChanged, () => {});
                else stylesChanged();
            }
            return result;
        } });
    }
    function watchStyleSetter(proto, name, ruleOnly = false) {
        const descriptor = proto && Object.getOwnPropertyDescriptor(proto, name);
        if (!descriptor || !descriptor.set || !descriptor.configurable) return;
        Object.defineProperty(proto, name, { ...descriptor, set(value) {
            descriptor.set.call(this, value);
            if (!ruleOnly || this.parentRule) stylesChanged();
        } });
    }
    for (const proto of [CSSStyleSheet.prototype, globalThis.CSSGroupingRule?.prototype])
        for (const method of ['insertRule', 'deleteRule', 'replace', 'replaceSync', 'addRule', 'removeRule'])
            watchStyleMethod(proto, method);
    for (const proto of [Document.prototype, ShadowRoot.prototype])
        watchStyleSetter(proto, 'adoptedStyleSheets');
    watchStyleSetter(StyleSheet.prototype, 'disabled');
    watchStyleSetter(CSSStyleRule.prototype, 'selectorText');
    for (const method of ['setProperty', 'removeProperty'])
        watchStyleMethod(CSSStyleDeclaration.prototype, method, true);
    const imageProperties = ['background', 'backgroundImage', 'content', 'borderImage', 'borderImageSource', 'listStyleImage', 'maskImage', 'webkitMaskImage'];
    for (const proto of [CSSStyleDeclaration.prototype, globalThis.CSSStyleProperties?.prototype])
        for (const property of ['cssText', ...imageProperties])
            watchStyleSetter(proto, property, true);

    // Chromium exposes named CSS properties on the declaration itself. An
    // assignment such as rule.style.backgroundImage = url skips setProperty().
    const styleDescriptor = Object.getOwnPropertyDescriptor(CSSStyleRule.prototype, 'style');
    if (styleDescriptor?.get && styleDescriptor.configurable) {
        const watchedStyles = new WeakSet();
        Object.defineProperty(CSSStyleRule.prototype, 'style', { ...styleDescriptor, get() {
            const style = styleDescriptor.get.call(this);
            if (watchedStyles.has(style)) return style;
            watchedStyles.add(style);
            for (const property of imageProperties) {
                const own = Object.getOwnPropertyDescriptor(style, property);
                if (!own?.configurable || !own.writable) continue;
                const name = property.replace(/[A-Z]/g, c => '-' + c.toLowerCase()).replace(/^webkit-/, '-webkit-');
                Object.defineProperty(style, property, {
                    configurable: true, enumerable: own.enumerable,
                    get() { return style.getPropertyValue(name); },
                    set(value) { style.setProperty(name, value); }
                });
            }
            return style;
        } });
    }

    if (Element.prototype.animate) {
        const animate = Element.prototype.animate;
        Element.prototype.animate = function (...args) {
            const animation = animate.apply(this, args);
            const changed = () => channel.dispatchEvent(new MouseEvent('animation', {relatedTarget: this}));
            changed();
            animation.addEventListener('finish', changed, { once: true });
            animation.addEventListener('cancel', changed, { once: true });
            return animation;
        };
    }

    function query(name, video) {
        // submitter is a native element reference across execution worlds,
        // including a video inside a closed shadow root.
        return !tellIsolated(new SubmitEvent(name, { submitter: video, cancelable: true }));
    }

    function allowed(video) {
        return query('allowed', video);
    }

    function denied() {
        return new DOMException('Reveal the video to allow playback.', 'NotAllowedError');
    }

    function resumeAutoplay(video) {
        if (!blockedAutoplay.delete(video) || !video.autoplay || !video.paused || !allowed(video))
            return;
        // The browser still applies its own autoplay and user-gesture policies.
        nativePlay.call(video).catch(() => {});
    }

    function guardNativePlayback(event) {
        const video = event.target;
        if (!event.isTrusted || video.localName !== 'video')
            return;
        watch(video);
        if (event.type === 'loadstart' && video === floatingVideo)
            stopFloatingIfBlocked();
        if (event.type === 'pause' || event.type === 'ended' || event.type === 'emptied') {
            playing.delete(video);
            return;
        }
        if (allowed(video)) {
            if (!video.paused)
                playing.add(video);
            return;
        }
        if (video.autoplay) {
            blockedAutoplay.add(video);
            if (!query('ready'))
                pendingAutoplay.add(video);
        }
        // pause() at loadstart clears native autoplay eligibility before the
        // first frame. play/playing also catch native controls and media keys.
        if (!video.paused || (event.type === 'loadstart' && video.autoplay))
            nativePause.call(video);
    }

    function stopFloatingIfBlocked() {
        if (!floatingVideo || allowed(floatingVideo))
            return;
        const root = floatingVideo.getRootNode();
        if (root.pictureInPictureElement === floatingVideo)
            floatingVideo.ownerDocument.exitPictureInPicture().catch(() => {});
        else if (floatingVideo.webkitPresentationMode === 'picture-in-picture')
            floatingVideo.webkitSetPresentationMode('inline');
    }

    function presentationChanged(event) {
        if (!event.isTrusted || event.target.localName !== 'video')
            return;
        const video = event.target;
        if (event.type === 'enterpictureinpicture' || video.webkitPresentationMode === 'picture-in-picture') {
            floatingVideo = video;
            stopFloatingIfBlocked();
        } else if (video === floatingVideo) {
            floatingVideo = null;
        }
    }

    const videoPrototype = HTMLVideoElement.prototype;
    const requestPicture = videoPrototype.requestPictureInPicture;
    if (requestPicture) {
        videoPrototype.requestPictureInPicture = function () {
            return allowed(this) ? requestPicture.call(this) : Promise.reject(denied());
        };
    }
    const setPresentation = videoPrototype.webkitSetPresentationMode;
    if (setPresentation) {
        videoPrototype.webkitSetPresentationMode = function (mode) {
            if (mode === 'inline' || allowed(this))
                return setPresentation.call(this, mode);
        };
    }

    // Safari can start its native player from a click or activation key without
    // calling play(). Cancel activation before it reaches the native controls.
    // Touch events still reach the content script's tap-to-reveal handlers.
    const activationEvents = ['click', 'dblclick', 'contextmenu', 'mousedown', 'mouseup',
        'pointerdown', 'pointerup', 'keydown', 'keypress', 'keyup'];
    const playbackKeys = new Set([' ', 'Enter', 'k', 'K', 'MediaPlay', 'MediaPlayPause', 'Play']);
    function guardActivation(event) {
        const video = event.target;
        if (!(video instanceof HTMLVideoElement) || event.pointerType === 'touch' && event.type !== 'click')
            return;
        if (event.type.startsWith('key') &&
            (event.altKey || event.ctrlKey || event.metaKey || !playbackKeys.has(event.key)))
            return;
        if (!allowed(video)) {
            event.preventDefault();
            event.stopImmediatePropagation();
        }
    }

    function watch(video) {
        if (watched.has(video))
            return;
        watched.add(video);
        for (const type of activationEvents)
            video.addEventListener(type, guardActivation, true);
        for (const type of ['enterpictureinpicture', 'leavepictureinpicture', 'webkitpresentationmodechanged'])
            video.addEventListener(type, presentationChanged);
        for (const type of ['loadstart', 'play', 'playing', 'pause', 'ended', 'emptied'])
            video.addEventListener(type, guardNativePlayback);
    }

    function watchRoot(root) {
        for (const type of activationEvents)
            root.addEventListener(type, guardActivation, true);
        for (const type of ['loadstart', 'play', 'playing'])
            root.addEventListener(type, guardNativePlayback, true);
    }
    watchRoot(document);

    const attachShadow = Element.prototype.attachShadow;
    Element.prototype.attachShadow = function (options) {
        const root = attachShadow.call(this, options);
        watchRoot(root);
        // A node in the new tree lets the isolated scanner get its root even on
        // browsers without the extension-only openOrClosedShadowRoot API.
        const marker = this.ownerDocument.createElementNS('http://www.w3.org/1999/xhtml', 'span');
        root.appendChild(marker);
        tellIsolated(new SubmitEvent('shadow', { submitter: marker }));
        marker.remove();
        return root;
    };

    // Detached videos can autoplay without ever dispatching events to a document.
    for (const name of ['createElement', 'createElementNS']) {
        const create = Document.prototype[name];
        Document.prototype[name] = function (...args) {
            const element = create.apply(this, args);
            if (element.localName === 'video')
                watch(element);
            return element;
        };
    }

    HTMLMediaElement.prototype.play = function () {
        if (this.localName !== 'video')
            return nativePlay.call(this);
        watch(this);
        if (allowed(this))
            return nativePlay.call(this);
        if (query('ready'))
            return Promise.reject(denied());

        // Wait for site/tab settings so a whitelisted page keeps its original
        // startup play request. Multiple calls share the pending operation.
        if (!pending.has(this)) {
            let resolve, reject;
            const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; });
            pending.set(this, { promise, resolve, reject });
        }
        return pending.get(this).promise;
    };

    HTMLMediaElement.prototype.pause = function () {
        const request = pending.get(this);
        if (request) {
            pending.delete(this);
            request.reject(new DOMException('Playback was paused.', 'AbortError'));
        }
        return nativePause.call(this);
    };

    channel.addEventListener('release', event => {
        const video = event.submitter;
        const request = pending.get(video);
        if (request && allowed(video)) {
            pending.delete(video);
            request.resolve(nativePlay.call(video));
        }
        resumeAutoplay(video);
    });
    channel.addEventListener('rehide', stopFloatingIfBlocked);
    channel.addEventListener('changed', () => {
        stopFloatingIfBlocked();
        for (const video of playing) {
            if (!allowed(video))
                nativePause.call(video);
        }
        if (!query('ready'))
            return;
        for (const [video, request] of pending) {
            if (allowed(video))
                request.resolve(nativePlay.call(video));
            else
                request.reject(denied());
        }
        pending.clear();
        for (const video of pendingAutoplay) {
            if (allowed(video))
                resumeAutoplay(video);
        }
        pendingAutoplay.clear();
    });
})();
