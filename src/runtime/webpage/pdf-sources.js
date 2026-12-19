import { canReadLocalPdfs, isExtensionLocalPdf, localPdfName, pdfSessionText } from '../../platform/local-pdf.js';
import { webpageCacheIdentity } from '../../utils/webpage-identity.js';
import { PDF_TIMEOUT_MS } from '../input/pdf-limits.js';
import { readPdfBlob, readPdf } from '../input/pdf-reader.js';

export function isPdfSource(tab) {
    if (!tab || tab.cached || !['moz-extension:', 'chrome-extension:'].includes(globalThis.location?.protocol)) return false;
    if (isExtensionLocalPdf(tab)) return true;
    if (!/^https?:\/\//i.test(tab.url)) return false;
    return tab.isPdf ?? /\.pdf$/i.test(tab.url.split(/[?#]/)[0]);
}

export const pdfSourceKey = (tab) => tab.id + ':' + webpageCacheIdentity(tab);

// Keep unsent text in the active composer only. A tab event can refresh the
// picker many times while a paper is downloading or being parsed.
export function createPdfSourceLoader(refresh) {
    const entries = new Map();
    let running = 0;

    function retain(keys) {
        for (const [key, entry] of entries) {
            if (keys.has(key)) continue;
            entries.delete(key);
            entry.controller.abort();
        }
    }

    function load(tab, key) {
        // Each completion refreshes the selection and starts the next waiting read.
        if (running >= 2) return;
        running++;
        const controller = new AbortController();
        const entry = { controller };
        entries.set(key, entry);
        const timer = setTimeout(() => controller.abort(), PDF_TIMEOUT_MS);
        const url = tab.url.split('#')[0];
        void readPdfBlob(url, controller.signal)
            .then((blob) => readPdf(blob, { signal: controller.signal }))
            .then((text) => { entry.text = text; })
            .catch(() => { entry.failed = true; })
            .finally(() => {
                running--;
                clearTimeout(timer);
                refresh();
            });
        return entry;
    }

    function retry(tabs) {
        for (const tab of tabs.filter(isPdfSource)) {
            const key = pdfSourceKey(tab);
            if (entries.get(key)?.failed) entries.delete(key);
        }
    }

    async function prepare({ tabs, switches, saved, current, currentTabId }) {
        const pdfs = [];
        for (const [index, tab] of tabs.entries()) {
            if (!isPdfSource(tab)) continue;
            if (isExtensionLocalPdf(tab)) tabs[index] = { ...tab, title: localPdfName(tab) };
            if (!saved.has(webpageCacheIdentity(tab))) pdfs.push(tabs[index]);
        }
        const canRead = pdfs.some(isExtensionLocalPdf) && await canReadLocalPdfs();
        if (!current()) return;
        retain(new Set(pdfs.filter((tab) => switches[tab.id]).map(pdfSourceKey)));
        const texts = new Map();
        for (const tab of pdfs) {
            const local = isExtensionLocalPdf(tab);
            const key = pdfSourceKey(tab);
            const supplied = local && (switches[tab.id] || tab.id === currentTabId) && await pdfSessionText(tab);
            if (!current()) return;
            let entry = entries.get(key);
            if (!supplied && switches[tab.id] && (!local || canRead)) entry ??= load(tab, key);
            const text = supplied || entry?.text;
            if (text?.trim()) {
                if (switches[tab.id]) texts.set(key, text);
            } else {
                switches[tab.id] = false;
                if (local && (!canRead || entry?.failed)) tab.needsFile = true;
            }
        }
        return texts;
    }
    return { prepare, retry, clear: () => retain(new Set()) };
}
