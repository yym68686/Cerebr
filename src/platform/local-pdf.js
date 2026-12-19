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

export function isExtensionLocalPdf(tab) {
    return ['moz-extension:', 'chrome-extension:'].includes(globalThis.location?.protocol) && !!localPdfUrl(tab?.url);
}

// Gecko blocks file: fetches in extension pages even with a host grant.
export async function canReadLocalPdfs() {
    if (globalThis.location?.protocol !== 'chrome-extension:') return false;
    return globalThis.chrome?.extension?.isAllowedFileSchemeAccess?.().catch(() => false) ?? false;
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
        const tab = await resolvePdfTab(api, route);
        if (!tab) return null;
        const params = new URLSearchParams(new URL(tab.url).hash.slice(1));
        const page = Number(params.get('page'));
        return {
            url: localPdfUrl(tab.url).href,
            name: localPdfName(tab),
            initialPage: Number.isSafeInteger(page) && page > 0 ? page : 1,
        };
    } catch {
        return null;
    }
}

export function localPdfName(tab) {
    const name = localPdfUrl(tab.url)?.pathname.split('/').at(-1);
    if (!name) return null;
    try {
        return decodeURIComponent(name);
    } catch {
        return name;
    }
}

async function resolvePdfTab(api, route) {
    const match = /^(\d+)-[a-f\d]{64}$/.exec(route);
    if (!match) return null;
    try {
        const tab = await api.tabs.get(Number(match[1]));
        const url = localPdfUrl(tab.url);
        return url && (await localPdfRoute(tab.id, url)) === route ? tab : null;
    } catch {
        return null;
    }
}

// Store only text explicitly supplied for this document. A tab going to a
// different file (even one with the same basename) must never inherit access.
export const pdfSessionKey = (id) => `cerebr_pdf_text_v1_${id}`;
const fallback = new Map();

export async function rememberPdfText(tab, text) {
    const key = pdfSessionKey(tab.id);
    const route = await localPdfRoute(tab.id, localPdfUrl(tab.url));
    if (globalThis.chrome?.tabs?.get && !await resolvePdfTab(chrome, route)) {
        throw new Error('The original PDF is no longer open.');
    }
    try {
        await chrome.storage.session.set({ [key]: { route, text } });
        fallback.delete(key);
    } catch {
        // Very long papers can exceed the browser's session storage quota.
        fallback.clear();
        fallback.set(key, { route, text });
    }
}

export async function pdfSessionText(tab) {
    const key = pdfSessionKey(tab.id);
    const entry = fallback.get(key) ?? (await globalThis.chrome?.storage?.session?.get(key).catch(() => null))?.[key];
    if (!entry) return null;
    const route = await localPdfRoute(tab.id, localPdfUrl(tab.url));
    return entry.route === route ? entry.text : null;
}
