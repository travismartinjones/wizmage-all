const { api, call, read, change, getDomain } = wzmFilterSettings;

async function initializePopup() {
    const [tab] = await call(api.tabs, 'query', { active: true, currentWindow: true });
    const controls = document.getElementById('when-running');
    if (!tab) {
        controls.hidden = true;
        return;
    }

    const pause = document.getElementById('pauseChk');
    const pauseTab = document.getElementById('pauseTab');
    const website = document.getElementById('excludeDomain');
    const websiteTab = document.getElementById('excludeForTab');
    const allowSafe = document.getElementById('excludeAlwaysBlock');
    let settings;
    async function render() {
        settings = await read(tab);
        pause.checked = settings.paused;
        pauseTab.checked = settings.pausedForTab;
        website.checked = settings.excluded;
        websiteTab.checked = settings.excludedForTab;
        allowSafe.checked = settings.allowSafeDomain;
        const hasDomain = !!getDomain(tab.url);
        website.disabled = websiteTab.disabled = allowSafe.disabled = !hasDomain;
        document.getElementById('exclude-always-block-w').style.display = settings.alwaysBlock ? '' : 'none';
        document.querySelectorAll('i-add-exclude').forEach(label => {
            label.innerText = settings.blackList ? 'Add' : 'Exclude';
        });
    }
    async function save(message) {
        const response = await change(message);
        if (response.ok && settings.closeOnClick) window.close();
        else await render();
    }

    await render();
    api.storage.onChanged.addListener((changes) => {
        if (changes.settings || changes.urlList || changes.allowSafeDomains || changes.pauseForTabs || changes.excludeForTabs)
            render();
    });
    pause.onchange = () => save({ r: 'pause', toggle: pause.checked });
    pauseTab.onchange = () => save({ r: 'pauseForTab', tabId: tab.id, toggle: pauseTab.checked });
    website.onchange = () => save({ r: website.checked ? 'urlListAdd' : 'urlListRemove', url: tab.url, domainOnly: website.checked });
    websiteTab.onchange = () => save({ r: 'excludeForTab', tab, toggle: websiteTab.checked });
    allowSafe.onchange = () => save({ r: 'allowSafeForDomain', url: tab.url, toggle: allowSafe.checked });
    document.getElementById('showImages').onclick = async () => {
        // The worker can finish delivering the action even if Safari dismisses the popup.
        const result = await call(api.runtime, 'sendMessage', { r: 'showTabMedia', tabId: tab.id }).catch(() => null);
        const delivered = result?.ok || (await call(api.tabs, 'sendMessage', tab.id, { r: 'showImages' }).catch(() => null))?.ok;
        document.getElementById('err-msg').innerText = delivered ? '' : 'Wizmage could not reach this page.';
        if (delivered && settings.closeOnClick) window.close();
    };
}

initializePopup().catch(() => {
    document.getElementById('when-running').hidden = true;
    document.getElementById('err-msg').innerText = 'Unable to load settings for this tab.';
});
document.getElementById('still-seeing-images').onclick = () => {
    const advice = document.getElementById('advice');
    advice.style.display = advice.style.display === 'block' ? 'none' : 'block';
};
document.getElementById('close').onclick = () => window.close();
