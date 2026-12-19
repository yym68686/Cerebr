import { localPdfUrl } from '../../platform/local-pdf.js';
import { createLocalPdfViewer } from './local-pdf-viewer.js';

export function createSidebarCommandHandler({ api, appUrl, isTabConnected, reinjectContentScript }) {
    const openPreview = createLocalPdfViewer(api, appUrl);
    return async (type, activeTab, info) => {
        // Use the tab from the click/command event. Gecko requires a direct user
        // gesture for sidebarAction, which can be lost across an async query.
        const tab = activeTab ?? (await api.tabs.query({ active: true, currentWindow: true }))[0];
        if (!Number.isSafeInteger(tab?.id)) return;

        const pdf = localPdfUrl(tab.url);
        if (api.sidebarAction?.toggle) {
            // The native panel belongs to the window. After a tab switch, route
            // commands to that panel instead of creating a second in-page UI.
            const panel = api.extension.getViews({ type: 'sidebar', windowId: tab.windowId })[0];
            if (type === 'NEW_CHAT') {
                if (panel) panel.dispatchEvent(new panel.Event('cerebr:newChat'));
                if (panel || pdf) return;
            } else if (pdf && info?.modifiers?.includes('Shift')) {
                if (panel) await api.sidebarAction.close();
                return openPreview(tab);
            } else if (pdf || panel) {
                return api.sidebarAction.toggle();
            }
        }
        if (pdf && type !== 'NEW_CHAT') return openPreview(tab);
        if (await isTabConnected(tab.id) || await reinjectContentScript(tab.id)) {
            await api.tabs.sendMessage(tab.id, { type });
        }
    };
}
