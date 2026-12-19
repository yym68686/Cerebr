export const PANEL_MODE_KEY = 'cerebrPanelMode';
export const panelMode = (value) => value === 'sidebar' ? 'sidebar' : 'floating';

// Gecko needs the setting synchronously, even when the click wakes a suspended
// background page. Keep this browser-local preference in the background page's
// localStorage. Chromium service workers use the extension storage API.
export function readPanelMode(api) {
    if (api.sidebarAction) return panelMode(localStorage.getItem(PANEL_MODE_KEY));
    return api.storage.local.get(PANEL_MODE_KEY).then((data) => panelMode(data[PANEL_MODE_KEY]));
}

export async function setPanelMode(api, value) {
    const mode = panelMode(value);
    if (api.sidebarAction) localStorage.setItem(PANEL_MODE_KEY, mode);
    else await api.storage.local.set({ [PANEL_MODE_KEY]: mode });
    return mode;
}
