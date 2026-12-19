import { localPdfRoute, localPdfUrl } from '../../platform/local-pdf.js';

export function createPdfWindowHandler(api, appUrl) {
    const opening = new Map();
    return (tab, command) => {
        if (opening.has(tab.id)) return opening.get(tab.id);
        const toggle = async () => {
            const route = await localPdfRoute(tab.id, localPdfUrl(tab.url));
            const url = `${appUrl}?pdfWindow=${route}`;
            const windows = await api.windows.getAll({ populate: true, windowTypes: ['popup'] });
            const existing = windows.find((win) =>
                win.tabs?.length === 1 && (win.tabs[0].pendingUrl || win.tabs[0].url) === url
            );
            if (command === 'NEW_CHAT') {
                if (existing) {
                    await api.windows.update(existing.id, { focused: true });
                    await api.runtime.sendMessage({ type: 'PDF_WINDOW_NEW_CHAT', route });
                }
                return;
            }
            if (existing) return api.windows.remove(existing.id);
            if (command === 'HIDE_FLOATING_PANEL') return;
            const owner = await api.windows.get(tab.windowId);
            const width = Math.min(450, owner.width);
            const height = Math.min(860, owner.height);
            const popup = { type: 'popup', url, width, height, incognito: !!tab.incognito };
            try {
                await api.windows.create({
                    ...popup,
                    left: owner.left + Math.max(0, owner.width - width - 16),
                    top: owner.top + Math.max(0, Math.floor((owner.height - height) / 2)),
                });
            } catch (error) {
                // A browser window can straddle monitors or extend beyond the available screen.
                if (!/bounds/i.test(error.message)) throw error;
                await api.windows.create(popup);
            }
        };
        const pending = toggle().finally(() => opening.delete(tab.id));
        opening.set(tab.id, pending);
        return pending;
    };
}
