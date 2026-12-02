import { describe, expect, it, vi } from 'vitest';
import { createLocalPdfViewer } from '../src/host/background/local-pdf-viewer.js';
import { localPdfFromOpener, localPdfRoute, localPdfUrl } from '../src/platform/local-pdf.js';

const appUrl = 'chrome-extension://cerebr/dist/index.html';
const source = {
    id: 7,
    windowId: 2,
    index: 3,
    url: 'file:///Users/test/Local%20article.PDF?revision=1#page=3',
};

describe('local PDF viewer', () => {
    it('opens a single extension tab for the same document across page changes', async () => {
        const api = { tabs: { query: vi.fn(async () => []), create: vi.fn(async () => {}) } };
        const open = createLocalPdfViewer(api, appUrl);
        const [first, second] = await Promise.all([
            open(source),
            open({ ...source, url: source.url.replace('page=3', 'page=4') }),
        ]);
        expect([first, second]).toEqual([true, true]);
        expect(api.tabs.create).toHaveBeenCalledOnce();
        const { url } = api.tabs.create.mock.calls[0][0];
        expect(url).toMatch(/^chrome-extension:\/\/cerebr\/dist\/index\.html\?localPdf=7-[a-f\d]{64}$/);
        expect(api.tabs.create).toHaveBeenCalledWith({ url, openerTabId: 7, windowId: 2, index: 4 });
        expect(await open({ ...source, url: 'https://example.org/article.pdf' })).toBe(false);
        expect(await open({ ...source, url: 'file:///Users/test/page.html#fake.pdf' })).toBe(false);
    });

    it('activates an existing viewer, and recovers when it closes mid-activation', async () => {
        const route = await localPdfRoute(source.id, localPdfUrl(source.url));
        const url = `${appUrl}?localPdf=${route}`;
        const api = {
            runtime: { sendMessage: vi.fn(async () => {}) },
            tabs: {
                query: vi.fn(async () => [{ id: 8, openerTabId: 7, url }]),
                update: vi.fn(async () => {}),
                create: vi.fn(async () => {}),
            },
        };
        const open = createLocalPdfViewer(api, appUrl);
        await open(source);
        expect(api.tabs.update).toHaveBeenCalledWith(8, { active: true });
        expect(api.runtime.sendMessage).toHaveBeenCalledWith({ type: 'REOPEN_LOCAL_PDF', route });
        expect(api.tabs.create).not.toHaveBeenCalled();
        api.tabs.update.mockRejectedValueOnce(new Error('Tab closed'));
        await open(source);
        expect(api.tabs.create).toHaveBeenCalledOnce();
    });

    it('only resolves the requested local file from the original browser tab', async () => {
        const api = { tabs: { getCurrent: vi.fn(async () => ({ openerTabId: 7 })), get: vi.fn(async () => source) } };
        const route = await localPdfRoute(source.id, localPdfUrl(source.url));
        expect(await localPdfFromOpener(api, route)).toEqual({
            url: 'file:///Users/test/Local%20article.PDF?revision=1',
            name: 'Local article.PDF',
            initialPage: 3,
        });
        api.tabs.get.mockResolvedValueOnce({ ...source, url: source.url.replace('revision=1', 'revision=2') });
        expect(await localPdfFromOpener(api, route)).toBeNull();
        api.tabs.getCurrent.mockResolvedValueOnce({ openerTabId: 10 });
        expect(await localPdfFromOpener(api, route)).toBeNull();
        expect(await localPdfFromOpener(api, 'file:///Users/test/Local%20article.PDF')).toBeNull();
    });
});
