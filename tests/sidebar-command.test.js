import { PANEL_MODE_KEY, setPanelMode } from '../src/platform/panel-mode.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSidebarCommandHandler } from '../src/host/background/sidebar-command.js';

const pdf = { id: 7, windowId: 2, index: 1, url: 'file:///tmp/Local%20article.PDF#page=2' };
const page = { ...pdf, url: 'https://example.org/' };
const click = 'TOGGLE_SIDEBAR_onClicked';
const shortcut = 'TOGGLE_SIDEBAR_toggle_sidebar';

afterEach(() => vi.unstubAllGlobals());

function setup(mode, chromium = false) {
    const store = {};
    vi.stubGlobal('localStorage', {
        getItem: (key) => store[key],
        setItem: (key, value) => { store[key] = value; },
    });
    if (mode) localStorage.setItem(PANEL_MODE_KEY, mode);
    const api = {
        sidebarAction: { toggle: vi.fn(), close: vi.fn() },
        extension: { getViews: vi.fn(() => []) },
        webRequest: { onResponseStarted: { addListener: vi.fn() } },
        tabs: { onRemoved: { addListener: vi.fn() }, query: vi.fn(async () => []), create: vi.fn(), sendMessage: vi.fn(async () => {}) },
    };
    if (chromium) {
        delete api.sidebarAction;
        api.sidePanel = {
            open: vi.fn(), close: vi.fn(),
            onOpened: { addListener: vi.fn() }, onClosed: { addListener: vi.fn() },
        };
        const storage = () => {
            const data = {};
            return {
                get: (_, cb) => cb ? cb(data) : Promise.resolve(data),
                set: async (patch) => Object.assign(data, patch),
                remove: async (key) => delete data[key],
            };
        };
        api.storage = { local: storage(), session: storage() };
    }
    const isTabConnected = vi.fn(async () => false);
    const reinjectContentScript = vi.fn(async () => true);
    const handle = createSidebarCommandHandler({
        api, appUrl: 'moz-extension://cerebr/dist/index.html', isTabConnected, reinjectContentScript,
    });
    return { api, handle, isTabConnected, reinjectContentScript };
}

describe('extension sidebar commands', () => {
    it.each([click, shortcut])('routes Chrome PDFs to the in-page floating panel by default for %s', async (type) => {
        const { api, handle } = setup(null, true);
        for (const url of [pdf.url, 'https://example.org/document.pdf#page=3']) {
            await handle(type, { ...pdf, url });
            expect(api.tabs.sendMessage).toHaveBeenLastCalledWith(pdf.id, { type });
        }
        await handle('NEW_CHAT', pdf);
        expect(api.tabs.sendMessage).toHaveBeenLastCalledWith(pdf.id, { type: 'NEW_CHAT' });
        expect(api.sidePanel.open).not.toHaveBeenCalled();
        expect(api.tabs.create).not.toHaveBeenCalled();
    });

    it('respects an explicit Chrome sidebar preference on local PDFs', async () => {
        const { api, handle } = setup(null, true);
        await setPanelMode(api, 'sidebar');
        await handle(click, pdf);
        expect(api.sidePanel.open).toHaveBeenCalledWith({ windowId: pdf.windowId });
        expect(api.tabs.sendMessage).toHaveBeenCalledWith(pdf.id, { type: 'HIDE_FLOATING_PANEL' });
    });

    it.each([undefined, 'floating', 'sidebar'])('forces the Gecko sidebar for PDFs with mode %s', async (mode) => {
        const { api, handle, isTabConnected } = setup(mode);
        for (const tab of [
            pdf,
            { ...page, url: 'https://example.org/Paper.PDF?dl=1#page=3' },
            { ...page, url: 'https://example.org/paper/123', favIconUrl: 'chrome://global/skin/icons/pdf.svg' },
        ]) {
            for (const type of [click, shortcut]) {
                const result = handle(type, tab);
                expect(api.sidebarAction.toggle).toHaveBeenCalledOnce();
                await result;
                api.sidebarAction.toggle.mockClear();
            }
        }
        await handle('NEW_CHAT', pdf);
        expect(api.sidebarAction.toggle).not.toHaveBeenCalled();
        expect(api.tabs.create).not.toHaveBeenCalled();
        expect(api.tabs.sendMessage).not.toHaveBeenCalled();
        expect(isTabConnected).not.toHaveBeenCalled();
    });

    it('detects extensionless PDFs and ignores unrelated PDF links and HTML in Gecko', async () => {
        const { api, handle } = setup('floating');
        const [response, filter] = api.webRequest.onResponseStarted.addListener.mock.calls[0];
        expect(filter.types).toEqual(['main_frame']);
        const document = { ...page, url: 'https://example.org/download?id=42' };
        response({ tabId: page.id, url: document.url, responseHeaders: [
            { name: 'Content-Type', value: 'Application/PDF; charset=binary' },
        ] });
        await handle(click, { ...document, url: document.url + '#page=2' });
        expect(api.sidebarAction.toggle).toHaveBeenCalledOnce();
        await handle(click, { ...page, url: page.url + '?ref=article.pdf', title: 'article.pdf' });
        const html = { ...page, url: page.url + 'ordinary.pdf' };
        response({ tabId: page.id, url: html.url, responseHeaders: [{ name: 'content-type', value: 'text/html' }] });
        await handle(click, html);
        expect(api.tabs.sendMessage).toHaveBeenCalledTimes(2);
        expect(api.sidebarAction.toggle).toHaveBeenCalledOnce();
    });

    it('honors changes made from Preferences for ordinary webpages', async () => {
        const { api, handle } = setup();
        await setPanelMode(api, 'sidebar');
        await handle(click, page);
        expect(api.sidebarAction.toggle).toHaveBeenCalledOnce();
        expect(api.tabs.sendMessage).toHaveBeenCalledWith(page.id, { type: 'HIDE_FLOATING_PANEL' });
        await setPanelMode(api, 'floating');
        await handle(click, page);
        expect(api.tabs.sendMessage).toHaveBeenLastCalledWith(page.id, { type: click });
    });

    it('uses the Chromium side panel for the right window and closes it on a second click', async () => {
        const { api, handle } = setup(null, true);
        await handle(click, page);
        expect(api.tabs.sendMessage).toHaveBeenCalledWith(page.id, { type: click });
        await setPanelMode(api, 'sidebar');
        await handle(click, page);
        expect(api.sidePanel.open).toHaveBeenCalledWith({ windowId: 2 });
        api.sidePanel.onOpened.addListener.mock.calls[0][0]({ windowId: 2 });
        await handle(click, { ...page, windowId: 3 });
        expect(api.sidePanel.close).not.toHaveBeenCalled();
        await handle(click, page);
        expect(api.sidePanel.close).toHaveBeenCalledWith({ windowId: 2 });
    });

    it('does not open an unexpected tab when the browser rejects a toggle', async () => {
        const { api, handle } = setup('sidebar');
        api.sidebarAction.toggle.mockRejectedValueOnce(new Error('Rejected'));
        await expect(handle(click, pdf)).rejects.toThrow('Rejected');
        expect(api.tabs.create).not.toHaveBeenCalled();
    });

    it('routes new chat and toggle to the same window after switching tabs', async () => {
        const { api, handle, isTabConnected } = setup();
        const panel = { Event, dispatchEvent: vi.fn() };
        api.extension.getViews.mockReturnValue([panel]);
        await handle('NEW_CHAT', pdf);
        expect(panel.dispatchEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'cerebr:newChat' }));
        await handle(click, page);
        expect(api.extension.getViews).toHaveBeenLastCalledWith({ type: 'sidebar', windowId: page.windowId });
        expect(api.sidebarAction.toggle).toHaveBeenCalledOnce();
        expect(isTabConnected).not.toHaveBeenCalled();
    });

    it('reserves Shift-click for the selection preview and closes an existing panel', async () => {
        const { api, handle } = setup();
        api.extension.getViews.mockReturnValue([{}]);
        await handle(click, pdf, { modifiers: ['Shift'] });
        expect(api.sidebarAction.close).toHaveBeenCalledOnce();
        expect(api.tabs.create).toHaveBeenCalledWith(expect.objectContaining({ openerTabId: pdf.id }));
    });

    it('keeps PDF preview an explicit action, including in browsers without a native sidebar', async () => {
        const { api, handle } = setup(null, true);
        await handle('PREVIEW_PDF', pdf);
        expect(api.tabs.create).toHaveBeenCalledWith(expect.objectContaining({ openerTabId: pdf.id }));
        expect(api.tabs.sendMessage).not.toHaveBeenCalled();
    });

    it('still recovers a missing content script on regular pages without a panel', async () => {
        const { api, handle, reinjectContentScript } = setup();
        api.tabs.query.mockResolvedValue([page]);
        await handle(shortcut);
        expect(reinjectContentScript).toHaveBeenCalledWith(page.id);
        expect(api.tabs.sendMessage).toHaveBeenCalledWith(page.id, { type: shortcut });
        expect(api.sidebarAction.toggle).not.toHaveBeenCalled();
    });
});
