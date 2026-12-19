export const LOCAL_PDF_PARAM = 'localPdf';
export const REOPEN_LOCAL_PDF = 'REOPEN_LOCAL_PDF';

export function localPdfUrl(value) {
    if (typeof value !== 'string') return null;
    try {
        const url = new URL(value);
        if (url.protocol !== 'file:' || !/\.pdf$/i.test(url.pathname)) return null;
        url.hash = '';
        return url;
    } catch {
        return null;
    }
}

// Gecko's built-in PDF viewer cannot host the extraction content script.
export function requiresLocalPdfAttachment(tab) {
    return globalThis.location?.protocol === 'moz-extension:' && !!localPdfUrl(tab?.url);
}

// Bind the viewer to a specific document without putting a local path in its URL.
export async function localPdfRoute(tabId, url) {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(url.href));
    const id = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
    return `${tabId}-${id}`;
}

export async function localPdfFromOpener(api, route) {
    const match = /^(\d+)-[a-f\d]{64}$/.exec(route);
    if (!match) return null;
    try {
        const view = await api.tabs.getCurrent();
        const tabId = Number(match[1]);
        if (view?.openerTabId !== tabId) return null;
        const tab = await api.tabs.get(tabId);
        const url = localPdfUrl(tab.url);
        if (!url || (await localPdfRoute(tabId, url)) !== route) return null;
        const name = url.pathname.split('/').at(-1);
        const params = new URLSearchParams(new URL(tab.url).hash.slice(1));
        const page = Number(params.get('page'));
        let decodedName = name;
        try {
            decodedName = decodeURIComponent(name);
        } catch {
            // Keep the name usable even when it contains malformed percent escapes.
        }
        return { url: url.href, name: decodedName, initialPage: Number.isSafeInteger(page) && page > 0 ? page : 1 };
    } catch {
        return null;
    }
}
