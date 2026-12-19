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
        tabs: { query: vi.fn(async () => []), create: vi.fn(), sendMessage: vi.fn(async () => {}) },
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
    it('opens a floating window bound to the PDF by default and toggles it without navigating', async () => {
        const { api, handle } = setup();
        api.windows = {
            getAll: vi.fn(async () => []),
            get: vi.fn(async () => ({ width: 1400, height: 900, left: 0, top: 0 })),
            create: vi.fn(), remove: vi.fn(), update: vi.fn(),
        };
        api.runtime = { sendMessage: vi.fn() };
        await handle(click, pdf);
        const [{ url, type }] = api.windows.create.mock.calls[0];
        expect(type).toBe('popup');
        expect(url).toMatch(/index.html\?pdfWindow=7-[a-f0-9]{64}$/);
        expect(api.tabs.create).not.toHaveBeenCalled();
        expect(api.sidebarAction.toggle).not.toHaveBeenCalled();
        api.windows.getAll.mockResolvedValue([{ id: 10, tabs: [{ url }] }]);
        await handle('NEW_CHAT', pdf);
        expect(api.runtime.sendMessage).toHaveBeenCalledWith({
            type: 'PDF_WINDOW_NEW_CHAT', route: new URL(url).searchParams.get('pdfWindow'),
        });
        await handle(shortcut, { ...pdf, url: pdf.url.replace('page=2', 'page=4') });
        expect(api.windows.remove).toHaveBeenCalledWith(10);
        expect(api.windows.create).toHaveBeenCalledOnce();
    });

    it('lets Chrome position the floating window if the requested bounds are off screen', async () => {
        const { api, handle } = setup(null, true);
        api.windows = {
            getAll: async () => [],
            get: async () => ({ width: 1400, height: 900, left: 0, top: 0 }),
            create: vi.fn().mockRejectedValueOnce(new Error('Invalid value for bounds.')),
        };
        await handle(click, pdf);
        expect(api.windows.create).toHaveBeenCalledTimes(2);
        expect(api.windows.create.mock.calls[1][0]).not.toHaveProperty('left');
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

    it.each([click, shortcut])('toggles synchronously on a local PDF for %s', async (type) => {
        const { api, handle, isTabConnected } = setup('sidebar');
        const result = handle(type, pdf);
        expect(api.sidebarAction.toggle).toHaveBeenCalledOnce();
        await result;
        expect(api.tabs.query).not.toHaveBeenCalled();
        expect(api.tabs.create).not.toHaveBeenCalled();
        expect(isTabConnected).not.toHaveBeenCalled();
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

    it('keeps the preview on browsers without a native Gecko panel', async () => {
        const { api, handle } = setup();
        delete api.sidebarAction;
        await handle(click, pdf);
        expect(api.tabs.create).toHaveBeenCalledOnce();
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
