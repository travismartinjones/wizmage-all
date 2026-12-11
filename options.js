{
    const { api, call, change, normalize } = wzmFilterSettings;
    let addName = document.getElementById('addName'),
        noPattern = document.getElementById('noPattern'),
        noEye = document.getElementById('noEye'),
        alwaysBlock = document.getElementById('always-block'),
        list = document.getElementById('list'),
        allowSafeSection = document.getElementById('always-block-exclusions-section'),
        allowSafeForm = document.getElementById('allow-safe-form'),
        allowSafeAdd = document.getElementById('allow-safe-add'),
        allowSafeList = document.getElementById('allow-safe-list'),
        whiteList = document.getElementById('white-list'),
        blackList = document.getElementById('black-list'),
        form = document.getElementById('form'),
        freeText = document.getElementById('free-text'),
        maxSafe = document.getElementById('max-safe'),
        closeOnClick = document.getElementById('close-on-click'),
        blockTargetRadios = document.querySelectorAll('input[name="block-target"]'),
        isFreeText = false,
        iosDone = document.getElementById('ios-done'),
        iosCloseHint = document.getElementById('ios-close-hint');

    let isIOS = /iP(hone|ad|od)/i.test(navigator.userAgent) || (navigator.userAgent.indexOf('Mac') > -1 && navigator.maxTouchPoints > 1);
    let infoTooltip;
    if (isIOS) {
        document.addEventListener('click', (ev) => {
            let icon = ev.target.closest('.info-icon');
            if (!icon) {
                if (infoTooltip) infoTooltip.classList.remove('show');
                return;
            }
            ev.preventDefault();
            ev.stopPropagation();
            let text = icon.getAttribute('title') || icon.getAttribute('data-title') || '';
            if (!text) return;
            if (!infoTooltip) {
                infoTooltip = document.createElement('div');
                infoTooltip.className = 'ios-info-tooltip';
                document.body.appendChild(infoTooltip);
            }
            if (!icon.dataset.tooltipId)
                icon.dataset.tooltipId = Math.random().toString(36).slice(2);
            infoTooltip.dataset.anchor = icon.dataset.tooltipId;
            infoTooltip.textContent = text;
            infoTooltip.style.visibility = 'hidden';
            infoTooltip.classList.add('show');
            infoTooltip.style.left = '0px';
            infoTooltip.style.top = '0px';
            let rect = icon.getBoundingClientRect();
            let tooltipWidth = infoTooltip.offsetWidth;
            let tooltipHeight = infoTooltip.offsetHeight;
            let scrollX = window.pageXOffset || document.documentElement.scrollLeft || 0;
            let scrollY = window.pageYOffset || document.documentElement.scrollTop || 0;
            let left = rect.left + rect.width / 2 + scrollX - tooltipWidth / 2;
            let minLeft = 8 + scrollX;
            let maxLeft = scrollX + document.documentElement.clientWidth - tooltipWidth - 8;
            if (left < minLeft) left = minLeft;
            if (left > maxLeft) left = maxLeft;
            let top = rect.bottom + 8 + scrollY;
            if (top + tooltipHeight > scrollY + window.innerHeight - 8)
                top = rect.top - tooltipHeight - 8 + scrollY;
            infoTooltip.style.left = left + 'px';
            infoTooltip.style.top = top + 'px';
            infoTooltip.style.visibility = 'visible';
        }, true);
        window.addEventListener('scroll', () => { if (infoTooltip) infoTooltip.classList.remove('show'); }, { passive: true });
        window.addEventListener('resize', () => { if (infoTooltip) infoTooltip.classList.remove('show'); });
        document.addEventListener('touchstart', (ev) => {
            if (!ev.target.closest('.info-icon') && infoTooltip)
                infoTooltip.classList.remove('show');
        }, { passive: true });
    }
    if (iosDone) {
        iosDone.onclick = () => {
            if (history.length > 1) {
                history.back();
                return;
            }
            try { window.close(); } catch (err) { }
            if (iosCloseHint) {
                setTimeout(() => {
                    if (document.visibilityState !== 'hidden') {
                        iosCloseHint.classList.add('show');
                        setTimeout(() => iosCloseHint.classList.remove('show'), 2500);
                    }
                }, 150);
            }
        };
    }
    if (addName)
        addName.focus();

    function renderSettings(raw) {
        const settings = normalize(raw);
        for (const r of blockTargetRadios)
            r.checked = r.value === settings.blockTarget;
        noPattern.checked = settings.noPattern;
        noEye.checked = settings.noEye;
        alwaysBlock.checked = settings.alwaysBlock;
        allowSafeSection.style.display = settings.alwaysBlock ? '' : 'none';
        closeOnClick.checked = settings.closeOnClick;
        (settings.blackList ? blackList : whiteList).checked = true;
        maxSafe.value = settings.maxSafe;
    }

    api.storage.onChanged.addListener((changes, area) => {
        if (area !== 'local') return;
        if (changes.settings) renderSettings(changes.settings.newValue);
        if (changes.urlList) CreateList(changes.urlList.newValue || []);
        if (changes.allowSafeDomains) renderAllowSafeList(changes.allowSafeDomains.newValue || []);
    });
    call(api.storage.local, 'get', ['settings', 'urlList', 'allowSafeDomains']).then(data => {
        renderSettings(data.settings);
        CreateList(data.urlList || []);
        renderAllowSafeList(data.allowSafeDomains || []);
    });

    for (const r of blockTargetRadios)
        r.onchange = () => change({ r: 'setBlockTarget', blockTarget: r.value });
    for (const [control, route] of [[noPattern, 'setNoPattern'], [noEye, 'setNoEye'],
        [alwaysBlock, 'setAlwaysBlock'], [closeOnClick, 'setCloseOnClick']])
        control.onchange = () => change({ r: route, toggle: control.checked });
    whiteList.onchange = blackList.onchange = () => change({ r: 'setBlackList', toggle: blackList.checked });
    maxSafe.onchange = () => {
        maxSafe.value = normalize({ maxSafe: maxSafe.value }).maxSafe;
        change({ r: 'setMaxSafe', maxSafe: Number(maxSafe.value) });
    };
    window.onunload = () => maxSafe.blur();

    form.onsubmit = function () {
        let url = addName.value.trim().toLowerCase();
        if (!url.length) return false;
        change({ r: 'urlListAdd', url });
        addName.value = '';
        return false;
    };
    list.onclick = ev => {
        let del = ev.target.closest('.delete');
        if (del) {
            let item = ev.target.closest('.item');
            change({ r: 'urlListRemove', entry: item.dataset.entry });
        }
    };
    function appendListEntry(container, value) {
        const item = document.createElement('div');
        item.className = 'item';
        item.dataset.entry = value;
        const remove = document.createElement('span');
        remove.className = 'delete';
        remove.textContent = 'X';
        const entry = document.createElement('span');
        entry.className = 'url';
        entry.textContent = value;
        item.append(remove, entry);
        container.appendChild(item);
    }

    function CreateList(urlList) {
        list.replaceChildren();
        if (!isFreeText) {
            for (const entry of urlList) appendListEntry(list, entry);
            return;
        }
        const textarea = document.createElement('textarea');
        textarea.style.width = '100%';
        textarea.rows = 15;
        textarea.value = urlList.join('\n');
        list.appendChild(textarea);
        textarea.onchange = () => change({
            r: 'setUrlList',
            urlList: textarea.value.split('\n').map(line => line.trim()).filter(Boolean)
        });
    }
    freeText.onclick = async () => {
        isFreeText = freeText.checked;
        const { urlList } = await call(api.storage.local, 'get', 'urlList');
        CreateList(urlList || []);
    };

    function renderAllowSafeList(entries) {
        allowSafeList.replaceChildren();
        for (const entry of entries) appendListEntry(allowSafeList, entry);
    }
    function addAllowSafeEntry() {
        if (!allowSafeAdd)
            return false;
        let url = allowSafeAdd.value.trim().toLowerCase();
        if (!url.length)
            return false;
        change({ r: 'allowSafeForDomain', domain: url, toggle: true });
        allowSafeAdd.value = '';
        return true;
    }
    if (allowSafeForm) {
        allowSafeForm.addEventListener('submit', function (ev) {
            if (ev) {
                ev.preventDefault();
                ev.stopPropagation();
            }
            addAllowSafeEntry();
            return false;
        });
    }
    if (allowSafeAdd) {
        allowSafeAdd.addEventListener('keydown', function (ev) {
            if (ev.key === 'Enter') {
                ev.preventDefault();
                ev.stopPropagation();
                addAllowSafeEntry();
            }
        });
    }
    if (allowSafeList) {
        allowSafeList.onclick = ev => {
            let del = ev.target.closest('.delete');
            if (del) {
                let item = ev.target.closest('.item');
                change({ r: 'allowSafeForDomain', domain: item.dataset.entry, toggle: false });
            }
        };
    }
}
