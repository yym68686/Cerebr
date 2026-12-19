import { localPdfUrl } from '../../platform/local-pdf.js';
import { PANEL_MODE_KEY, readPanelMode } from '../../platform/panel-mode.js';
import { createLocalPdfViewer } from './local-pdf-viewer.js';
import { createPdfWindowHandler } from './pdf-window.js';

// Chromium reports windowId -1 for SIDE_PANEL runtime contexts. Track the
// panel per window across worker restarts with the native open/close events.
function createChromePanelHandler(api) {
    if (!api.sidePanel?.open) return null;
    const key = (id) => 'cerebr_side_panel_open_' + id;
    if (api.sidePanel.onClosed) {
        api.sidePanel.onOpened.addListener(({ windowId }) => api.storage.session.set({ [key(windowId)]: true }));
        api.sidePanel.onClosed.addListener(({ windowId }) => api.storage.session.remove(key(windowId)));
    }
    return (windowId, newChat) => new Promise((resolve, reject) => {
        // Only callbacks scheduled directly from the click retain activation.
        // Awaiting a Promise or chaining the reads makes sidePanel.open fail.
        let mode, opened;
        const dispatch = async () => {
            if (newChat) {
                if (!opened && (api.sidePanel.onClosed || mode !== 'sidebar')) return 'floating';
                await api.runtime.sendMessage({ type: 'PANEL_NEW_CHAT', windowId });
                return 'handled';
            }
            if (opened && api.sidePanel.close) {
                await api.sidePanel.close({ windowId });
                return 'handled';
            }
            if (mode === 'sidebar') {
                await api.sidePanel.open({ windowId });
                return 'opened';
            }
            return 'floating';
        };
        const ready = () => {
            if (mode !== undefined && opened !== undefined) dispatch().then(resolve, reject);
        };
        api.storage.local.get(PANEL_MODE_KEY, (data) => {
            mode = data?.[PANEL_MODE_KEY] || 'floating';
            ready();
        });
        api.storage.session.get(key(windowId), (data) => {
            opened = !!data?.[key(windowId)];
            ready();
        });
    });
}

export function createSidebarCommandHandler({ api, appUrl, isTabConnected, reinjectContentScript }) {
    const chromePanel = createChromePanelHandler(api);
    const openPreview = createLocalPdfViewer(api, appUrl);
    const pdfWindow = createPdfWindowHandler(api, appUrl);
    const hideFloatingPanel = (tab) => {
        const type = 'HIDE_FLOATING_PANEL';
        const hide = localPdfUrl(tab.url) ? pdfWindow(tab, type) : api.tabs.sendMessage(tab.id, { type });
        void hide.catch(() => {});
    };

    return async (type, activeTab, info) => {
        const tab = activeTab ?? (await api.tabs.query({ active: true, currentWindow: true }))[0];
        if (!Number.isSafeInteger(tab?.id)) return;
        const newChat = type === 'NEW_CHAT';
        if (tab.url?.startsWith(`${appUrl}?pdfWindow=`)) {
            if (!newChat) return api.tabs.remove(tab.id);
            const route = new URL(tab.url).searchParams.get('pdfWindow');
            return api.runtime.sendMessage({ type: 'PDF_WINDOW_NEW_CHAT', route });
        }

        const pdf = localPdfUrl(tab.url);
        if (pdf && type === 'PREVIEW_PDF') return openPreview(tab);
        if (api.sidebarAction?.toggle) {
            // Do not await anything before toggle: Gecko requires the original user gesture.
            const panel = api.extension.getViews({ type: 'sidebar', windowId: tab.windowId })[0];
            if (newChat && panel) return panel.dispatchEvent(new panel.Event('cerebr:newChat'));
            if (!newChat && pdf && info?.modifiers?.includes('Shift')) {
                if (panel) await api.sidebarAction.close();
                return openPreview(tab);
            }
            if (!newChat && (panel || readPanelMode(api) === 'sidebar')) {
                const toggled = api.sidebarAction.toggle();
                if (!panel) hideFloatingPanel(tab);
                return toggled;
            }
            if (pdf) return pdfWindow(tab, type);
        } else if (chromePanel) {
            const result = await chromePanel(tab.windowId, newChat);
            if (result === 'opened') hideFloatingPanel(tab);
            if (result !== 'floating') return;
            if (pdf) return pdfWindow(tab, type);
        }
        if (pdf && !newChat) return openPreview(tab);
        if (await isTabConnected(tab.id) || await reinjectContentScript(tab.id)) {
            await api.tabs.sendMessage(tab.id, { type });
        }
    };
}
