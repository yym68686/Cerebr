import { LOCAL_PDF_PARAM, REOPEN_LOCAL_PDF, localPdfUrl, localPdfRoute } from '../../platform/local-pdf.js';

export function createLocalPdfViewer(api, appUrl) {
    const opening = new Map();
    return async (tab) => {
        const pdf = localPdfUrl(tab?.url);
        if (!pdf || !Number.isSafeInteger(tab.id)) return false;
        const key = `${tab.id}:${pdf.href}`;
        if (!opening.has(key)) {
            const open = async () => {
                const url = new URL(appUrl);
                const route = await localPdfRoute(tab.id, pdf);
                url.searchParams.set(LOCAL_PDF_PARAM, route);
                const href = url.href;
                const tabs = await api.tabs.query({ windowId: tab.windowId });
                const existing = tabs.find((view) =>
                    view.openerTabId === tab.id && (view.pendingUrl || view.url) === href
                );
                if (existing) {
                    try {
                        await api.tabs.update(existing.id, { active: true });
                        // A page that is still starting will open the preview from its URL.
                        void api.runtime.sendMessage({ type: REOPEN_LOCAL_PDF, route }).catch(() => {});
                        return;
                    } catch {
                        // A viewer can be closed while the browser is activating it.
                    }
                }
                await api.tabs.create({ url: href, openerTabId: tab.id, windowId: tab.windowId, index: tab.index + 1 });
            };
            opening.set(key, open().finally(() => opening.delete(key)));
        }
        await opening.get(key);
        return true;
    };
}
