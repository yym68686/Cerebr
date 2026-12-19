import { describe, expect, it, vi } from 'vitest';
import { createSidebarCommandHandler } from '../src/host/background/sidebar-command.js';

const pdf = { id: 7, windowId: 2, index: 1, url: 'file:///tmp/Local%20article.PDF#page=2' };
const page = { ...pdf, url: 'https://example.org/' };
const click = 'TOGGLE_SIDEBAR_onClicked';
const shortcut = 'TOGGLE_SIDEBAR_toggle_sidebar';

function setup() {
    const api = {
        sidebarAction: { toggle: vi.fn(), close: vi.fn() },
        extension: { getViews: vi.fn(() => []) },
        tabs: { query: vi.fn(async () => []), create: vi.fn(), sendMessage: vi.fn() },
    };
    const isTabConnected = vi.fn(async () => false);
    const reinjectContentScript = vi.fn(async () => true);
    const handle = createSidebarCommandHandler({
        api, appUrl: 'moz-extension://cerebr/dist/index.html', isTabConnected, reinjectContentScript,
    });
    return { api, handle, isTabConnected, reinjectContentScript };
}

describe('extension sidebar commands', () => {
    it.each([click, shortcut])('toggles synchronously on a local PDF for %s', async (type) => {
        const { api, handle, isTabConnected } = setup();
        const result = handle(type, pdf);
        expect(api.sidebarAction.toggle).toHaveBeenCalledOnce();
        await result;
        expect(api.tabs.query).not.toHaveBeenCalled();
        expect(api.tabs.create).not.toHaveBeenCalled();
        expect(isTabConnected).not.toHaveBeenCalled();
    });

    it('does not open an unexpected tab when the browser rejects a toggle', async () => {
        const { api, handle } = setup();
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
