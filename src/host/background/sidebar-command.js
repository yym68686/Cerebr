import { localPdfUrl } from '../../platform/local-pdf.js';
import { PANEL_MODE_KEY, readPanelMode } from '../../platform/panel-mode.js';
import { createLocalPdfViewer } from './local-pdf-viewer.js';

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

// Gecko requires a synchronous decision inside the click/shortcut handler.
// Remember the main document's MIME type for URLs such as /pdf/1234.5678.
// The viewer icon and pathname also work for tabs opened before the extension.
function createGeckoPdfDetector(api) {
    const documents = new Map();
    api.webRequest?.onResponseStarted?.addListener(
        ({ tabId, url, responseHeaders, statusCode }) => {
            if (tabId < 0 || statusCode === 304) return;
            const mime = responseHeaders?.find((h) => h.name.toLowerCase() === 'content-type')?.value;
            if (!mime) {
                documents.delete(tabId);
                return;
            }
            const pdf = mime.split(';')[0].trim().toLowerCase() === 'application/pdf';
            documents.set(tabId, { url: url.split('#')[0], pdf });
        },
        { urls: ['http://*/*', 'https://*/*'], types: ['main_frame'] },
        ['responseHeaders']
    );
    api.tabs.onRemoved?.addListener((id) => documents.delete(id));
    return (tab) => {
        if (tab.favIconUrl === 'chrome://global/skin/icons/pdf.svg') return true;
        const url = tab.url?.split('#')[0];
        if (!url || !/^https?:\/\//i.test(url)) return false;
        const document = documents.get(tab.id);
        if (document?.url === url) return document.pdf;
        return /\.pdf$/i.test(url.split('?')[0]);
    };
}

export function createSidebarCommandHandler({ api, appUrl, isTabConnected, reinjectContentScript }) {
    const chromePanel = createChromePanelHandler(api);
    const geckoPdf = api.sidebarAction?.toggle && createGeckoPdfDetector(api);
    const openPreview = createLocalPdfViewer(api, appUrl);
    const hideFloatingPanel = (tab) => {
        void api.tabs.sendMessage(tab.id, { type: 'HIDE_FLOATING_PANEL' }).catch(() => {});
    };

    return async (type, activeTab, info) => {
        const tab = activeTab ?? (await api.tabs.query({ active: true, currentWindow: true }))[0];
        if (!Number.isSafeInteger(tab?.id)) return;
        const newChat = type === 'NEW_CHAT';
        const localPdf = localPdfUrl(tab.url);
        if (type === 'PREVIEW_PDF') return openPreview(tab);
        if (geckoPdf) {
            const panel = api.extension.getViews({ type: 'sidebar', windowId: tab.windowId })[0];
            if (newChat && panel) return panel.dispatchEvent(new panel.Event('cerebr:newChat'));
            if (!newChat && localPdf && info?.modifiers?.includes('Shift')) {
                if (panel) await api.sidebarAction.close();
                return openPreview(tab);
            }
            // The built-in Firefox/Zen PDF viewer cannot host an injected panel.
            if (localPdf || geckoPdf(tab)) {
                if (!newChat) return api.sidebarAction.toggle();
                return;
            }
            if (!newChat && (panel || readPanelMode(api) === 'sidebar')) {
                const toggled = api.sidebarAction.toggle();
                if (!panel) hideFloatingPanel(tab);
                return toggled;
            }
        } else if (chromePanel) {
            const result = await chromePanel(tab.windowId, newChat);
            if (result === 'opened') hideFloatingPanel(tab);
            if (result !== 'floating') return;
        }
        if (await isTabConnected(tab.id) || await reinjectContentScript(tab.id)) {
            await api.tabs.sendMessage(tab.id, { type });
        }
    };
}
