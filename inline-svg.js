// Render static inline drawings in an isolated SVG image. Only the selected
// symbol is copied from a sprite, and the snapshot never enters the page DOM.
const wzmInlineSvg = (() => {
    const ns = 'http://www.w3.org/2000/svg';
    const shapes = new Set('svg symbol use g path rect circle ellipse line polygon polyline clipPath linearGradient radialGradient stop'.split(' '));
    const geometry = 'viewBox preserveAspectRatio x y x1 y1 x2 y2 width height d points cx cy r rx ry pathLength transform gradientUnits gradientTransform spreadMethod clipPathUnits offset fx fy fr'.split(' ');
    const paint = 'color stop-color stop-opacity clip-path fill fill-rule clip-rule fill-opacity stroke stroke-width stroke-opacity stroke-linecap stroke-linejoin stroke-miterlimit stroke-dasharray stroke-dashoffset opacity visibility display vector-effect paint-order'.split(' ');
    const properties = new Set([...geometry, ...paint]);
    const sheets = new Map();
    const limit = 2 * 1024 * 1024;

    async function readSheet(url) {
        if (sheets.has(url)) return sheets.get(url);
        const read = (async () => {
            const response = await fetch(url, { mode: 'same-origin', redirect: 'error', signal: AbortSignal.timeout(8000) });
            if (!response.ok || !/^image\/svg\+xml\b/i.test(response.headers.get('Content-Type') || '') ||
                Number(response.headers.get('Content-Length')) > limit || !response.body) throw Error('Unreadable sprite');
            const reader = response.body.getReader(), decoder = new TextDecoder();
            let xml = '', bytes = 0;
            for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                bytes += value.byteLength;
                if (bytes > limit) { await reader.cancel(); throw Error('Oversized sprite'); }
                xml += decoder.decode(value, { stream: true });
            }
            xml += decoder.decode();
            if (/<!DOCTYPE|<\?xml-stylesheet/i.test(xml)) throw Error('Unsupported sprite');
            const sheet = new DOMParser().parseFromString(xml, 'image/svg+xml');
            if (sheet.documentElement.namespaceURI !== ns || sheet.documentElement.localName !== 'svg' ||
                sheet.querySelector('parsererror,style')) throw Error('Unsupported sprite');
            return sheet;
        })();
        if (sheets.size >= 6) sheets.delete(sheets.keys().next().value);
        sheets.set(url, read);
        try { return await read; }
        catch (error) { if (sheets.get(url) === read) sheets.delete(url); throw error; }
    }

    function snapshot(svg) {
        try {
            const xml = document.implementation.createDocument(ns, 'svg');
            const refs = [], paintIds = new Map();
            if (svg.querySelector('animate,animateTransform,animateMotion,set,foreignObject,script'))
                return null;
            let nodes = 0, characters = 0;
            function set(node, name, value, css = false) {
                characters += value.length;
                if (characters > 96000 || /url\s*\(|var\s*\(|[\\]/i.test(value)) throw Error('Unsupported paint');
                if (css) node.style.setProperty(name, value);
                else node.setAttribute(name, value);
            }
            function copyPaint(node, source, name, value) {
                if (!value.includes('url(')) { set(node, name, value); return; }
                const match = /^url\(\s*(["']?)(.*?)\1\s*\)$/i.exec(value);
                if (!match) throw Error('Unsupported paint reference');
                const ref = new URL(match[2], source.baseURI);
                const id = decodeURIComponent(ref.hash.slice(1));
                ref.hash = '';
                const target = ref.href === location.href.split('#')[0] && source.getRootNode().getElementById(id);
                if (!target || !(name === 'clip-path' ? target.localName === 'clipPath' :
                    (name === 'fill' || name === 'stroke') && ['linearGradient','radialGradient'].includes(target.localName)))
                    throw Error('Unresolved paint reference');
                if (!paintIds.has(target)) {
                    const paintId = 'wzm-paint-' + paintIds.size;
                    paintIds.set(target, null);
                    addDefinition(target, paintId, 'definition');
                    paintIds.set(target, paintId);
                }
                if (!paintIds.get(target)) throw Error('Circular paint reference');
                node.setAttribute(name, 'url(#' + paintIds.get(target) + ')');
            }
            function copy(source, node, mode) {
                const live = mode !== 'external';
                if (++nodes > 160 || source.namespaceURI !== ns || !shapes.has(source.localName)) throw Error('Unsupported drawing');
                for (const attr of source.attributes) {
                    if (properties.has(attr.name)) {
                        // Theme variables are resolved by the live cascade below.
                        if (live && paint.includes(attr.name) && /(?:url|var)\s*\(/i.test(attr.value)) continue;
                        set(node, attr.name, attr.value);
                    }
                    else if ((attr.localName === 'href' && source.localName !== 'use') ||
                        (!live && !['id','xmlns','href','xlink:href'].includes(attr.name) &&
                        !attr.name.startsWith('aria-') && !attr.name.startsWith('data-'))) throw Error('Unsupported symbol styling');
                }
                if (live) {
                    const style = getComputedStyle(source);
                    // A shadow instance inherits paint from <use>. Keep that
                    // inheritance while preserving CSS applied to its source.
                    const parentStyle = mode === 'definition' && source.parentElement && getComputedStyle(source.parentElement);
                    if (style.animationName !== 'none' || source.getAnimations?.().length ||
                        ['filter','mask-image','marker-start','marker-mid','marker-end'].some(p => {
                            const value = style.getPropertyValue(p);
                            return value && value !== 'none';
                        })) throw Error('Unsupported effect');
                    for (const name of paint) {
                        if (name === 'opacity' && source === svg) continue; // The live root is masked.
                        const value = style.getPropertyValue(name);
                        if (!value || (parentStyle && !source.hasAttribute(name) && parentStyle.getPropertyValue(name) === value)) continue;
                        if (parentStyle && source.getAttribute(name) === 'currentColor' && value === style.color) continue;
                        copyPaint(node, source, name, value);
                    }
                    // CSS geometry can override presentation attributes.
                    for (const name of ['x','y','width','height','cx','cy','r','rx','ry','d','transform','transform-origin','transform-box']) {
                        const value = style.getPropertyValue(name);
                        if (value && value !== 'auto' && value !== 'none')
                            set(node, name, value, true);
                    }
                }
                if (source.localName === 'use') {
                    const href = source.href.baseVal;
                    const url = new URL(href, source.baseURI);
                    const id = decodeURIComponent(url.hash.slice(1));
                    url.hash = '';
                    if (!id || mode !== 'drawing' || url.origin !== location.origin) throw Error('Unresolved reference');
                    const local = url.href === location.href.split('#')[0];
                    if (!local && !['http:', 'https:'].includes(url.protocol)) throw Error('Unsupported sprite URL');
                    const target = local && source.getRootNode().getElementById(id);
                    if (local && !target) throw Error('Missing symbol');
                    const refId = 'wzm-ref-' + refs.length;
                    node.setAttribute('href', '#' + refId);
                    refs.push({ refId, id, url: local ? null : url.href });
                    if (target) addDefinition(target, refId, 'definition');
                }
                for (const child of source.children) {
                    // Static stylesheet rules have already been computed on each live node.
                    if (['title','desc','defs','symbol'].includes(child.localName) || (live && child.localName === 'style')) continue;
                    const next = xml.createElementNS(ns, child.localName);
                    copy(child, next, mode);
                    node.append(next);
                }
            }
            const root = xml.documentElement, defs = xml.createElementNS(ns, 'defs');
            function addDefinition(source, refId, mode) {
                if (!source || !shapes.has(source.localName)) throw Error('Missing symbol');
                const definition = xml.createElementNS(ns, source.localName);
                copy(source, definition, mode);
                definition.id = refId;
                defs.append(definition);
            }
            copy(svg, root, 'drawing');
            const style = getComputedStyle(svg);
            const width = parseFloat(style.width), height = parseFloat(style.height);
            if (!(width > 0 && height > 0) || !root.childElementCount) return null;
            if (!root.hasAttribute('viewBox')) root.setAttribute('viewBox', '0 0 ' + width + ' ' + height);
            const scale = 256 / Math.max(width, height);
            root.setAttribute('width', Math.max(1, Math.round(width * scale)));
            root.setAttribute('height', Math.max(1, Math.round(height * scale)));
            root.style.removeProperty('width');
            root.style.removeProperty('height');
            root.removeAttribute('opacity');
            root.prepend(defs);
            const serialize = () => new XMLSerializer().serializeToString(root);
            const external = refs.filter(ref => ref.url);
            return { key: JSON.stringify([serialize(), external]), async rasterize() {
                for (const { url, id, refId } of external)
                    addDefinition((await readSheet(url)).getElementById(id), refId, 'external');
                const img = new Image();
                img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(serialize());
                await img.decode();
                const canvas = document.createElementNS('http://www.w3.org/1999/xhtml', 'canvas');
                canvas.width = img.naturalWidth;
                canvas.height = img.naturalHeight;
                const ctx = canvas.getContext('2d', { willReadFrequently: true });
                ctx.drawImage(img, 0, 0);
                const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
                let weight = 0, brightness = 0;
                for (let i = 0; i < pixels.length; i += 4) {
                    const alpha = pixels[i + 3];
                    weight += alpha;
                    brightness += alpha * (pixels[i] + pixels[i + 1] + pixels[i + 2]);
                }
                if (!weight) throw Error('Empty drawing');
                // White theme icons can be white-on-transparent in dark mode.
                ctx.globalCompositeOperation = 'destination-over';
                ctx.fillStyle = brightness > weight * 3 * 128 ? '#171717' : '#fff';
                ctx.fillRect(0, 0, canvas.width, canvas.height);
                return canvas.toDataURL('image/png');
            } };
        } catch { return null; }
    }
    return { snapshot };
})();
