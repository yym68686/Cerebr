import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IDBKeyRange } from 'fake-indexeddb';
import { createTestSyncDatabase } from './helpers/sync-database.js';

const state = vi.hoisted(() => ({ memory: new Map(), chatId: 'chat-a', messages: undefined, extension: true, db: null }));
vi.mock('../src/utils/storage-adapter.js', () => ({
    getDb: async () => state.db,
    get isExtensionEnvironment() { return state.extension; },
    storageAdapter: {
        get: vi.fn(async (keys) =>
            Object.fromEntries(
                (Array.isArray(keys) ? keys : [keys]).map((key) => [
                    key,
                    structuredClone(state.memory.get(key)),
                ])
            )
        ),
        set: vi.fn(async (data) => {
            for (const [key, value] of Object.entries(data)) state.memory.set(key, structuredClone(value));
        }),
        remove: vi.fn(async (keys) => {
            for (const key of Array.isArray(keys) ? keys : [keys]) state.memory.delete(key);
        }),
    },
    browserAdapter: {
        getAllTabs: vi.fn(),
        getCurrentTab: vi.fn(),
        isTabConnected: vi.fn(),
        reloadTab: vi.fn(),
        sendMessage: vi.fn(),
    },
}));
vi.mock('../src/domain/chat/chat-store.js', () => ({
    chatManager: { getCurrentChat: () => ({ id: state.chatId, messages: state.messages }) },
}));
vi.mock('../src/utils/i18n.js', () => ({ t: (key, values = []) => `${key} ${values.join(' ')}`.trim() }));

import { browserAdapter, storageAdapter } from '../src/utils/storage-adapter.js';
import { getEnabledTabsContent } from '../src/runtime/webpage/webpage-context.js';
import {
    getWebpageSwitchesForChat,
    updateWebpageSwitchesForChat,
    setWebpageSwitchesForChat,
    webpagePreferenceKey,
    isNewWebpageConversation,
    getCachedWebpagesForChat,
} from '../src/utils/webpage-switches.js';
import { createPdfSourceLoader } from '../src/runtime/webpage/pdf-sources.js';
import { rememberPdfText } from '../src/platform/local-pdf.js';
import { callAPI } from '../src/runtime/chat/api-client.js';
import { desktopBrowserStore } from '../src/platform/desktop-browser.js';
import { applyRemoteRecord } from '../src/runtime/sync/replica.js';
import { readWebpageSourceRecord } from '../src/runtime/sync/webpage-sources.js';

it('desktop reads explicit choices without initializing the current page, including before sending', async () => {
    state.extension = false;
    state.messages = [];
    const selections = new Map();
    const browserRequest = vi.fn(async ({message}) => {
        if (message.type === 'UPDATE_WEBPAGE_SWITCHES') {
            selections.set(message.chatId, {...selections.get(message.chatId), ...message.patch});
            return true;
        }
        return selections.get(message.chatId) || {};
    });
    vi.stubGlobal('cerebrDesktop', {browserRequest});
    desktopBrowserStore.set({session:'test-browser'});
    try {
        expect(await getWebpageSwitchesForChat('desktop-new', {currentTab:papers[0],initialize:true})).toEqual({});
        expect(browserRequest).toHaveBeenLastCalledWith({session:'test-browser',message:{type:'GET_WEBPAGE_SWITCHES',chatId:'desktop-new',initialize:false}});
        expect(await getEnabledTabsContent()).toBeNull();
        expect(browserAdapter.sendMessage).not.toHaveBeenCalled();
        await updateWebpageSwitchesForChat('chat-a', {1:true}, {tabs:[papers[0]]});
        expect((await getEnabledTabsContent()).pages).toHaveLength(1);
        expect(await getWebpageSwitchesForChat('desktop-another', {currentTab:papers[0],initialize:true})).toEqual({});
    } finally { desktopBrowserStore.set({session:null}); }
});

it('web pages do not automatically initialize a source either', async () => {
    state.extension = false;
    expect(await getWebpageSwitchesForChat('web-new', {currentTab:papers[0],initialize:true})).toEqual({});
});

const papers = [
    { id: 1, title: 'YM_V5.pdf', url: 'https://example.org/YM_V5.pdf', lastAccessed: 2 },
    { id: 2, title: 'Math_Topology.pdf', url: 'https://example.org/Math_Topology.pdf', lastAccessed: 1 },
];
const textById = { 1: 'First PDF: mass gap analysis.', 2: 'Second PDF: topology analysis.' };
const key = (id) => `cerebr_webpage_switches_v1_${id}`;
const cacheKey = (id) => `cerebr_webpage_cache_v1_${id}`;
const deferred = () => {
    let resolve;
    const promise = new Promise((r) => {
        resolve = r;
    });
    return { promise, resolve };
};

beforeEach(async () => {
    vi.stubGlobal('IDBKeyRange', IDBKeyRange);
    state.db = await createTestSyncDatabase();
    vi.clearAllMocks();
    state.chatId = 'chat-a';
    state.messages = undefined;
    state.extension = true;
    state.memory.clear();
    storageAdapter.set.mockImplementation(async (data) => {
        for (const [name, value] of Object.entries(data)) state.memory.set(name, structuredClone(value));
    });
    state.memory.set(key('chat-a'), { 1: true, 2: true });
    browserAdapter.getAllTabs.mockResolvedValue(structuredClone(papers));
    browserAdapter.getCurrentTab.mockResolvedValue(papers[0]);
    browserAdapter.isTabConnected.mockResolvedValue(true);
    browserAdapter.sendMessage.mockImplementation(async ({ tabId }) => ({
        title: papers.find((tab) => tab.id === tabId).title,
        content: textById[tabId],
    }));
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
    state.db.close();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

describe('Bilibili subtitles in persistent webpage context', () => {
    const tab = { id: 1, title: 'B站视频 P2', url: 'https://www.bilibili.com/video/BV1xx411c7mD/?p=2' };
    const subtitle = { bvid: 'BV1xx411c7mD', page: 2, cid: 222, lang: 'ai-zh', text: 'AI 字幕第一句\nAI 字幕第二句' };
    beforeEach(() => {
        state.memory.set(key('chat-a'), { 1: true });
        browserAdapter.getAllTabs.mockResolvedValue([tab]);
        browserAdapter.getCurrentTab.mockResolvedValue(tab);
        browserAdapter.sendMessage.mockResolvedValue({ title: tab.title, url: tab.url, content: '', bilibiliSubtitle: subtitle });
    });

    it('includes a subtitle-only video in the model request and the versioned page cache', async () => {
        const webpageInfo = await getEnabledTabsContent();
        expect(webpageInfo.pages[0].content).toContain(subtitle.text);
        expect((await getCachedWebpagesForChat('chat-a'))[0]).toMatchObject({ bilibiliSubtitle: subtitle });
        let request;
        vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
            request = JSON.parse(init.body);
            return new Response('data: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
        }));
        const { processStream } = await callAPI({ apiConfig: { baseUrl: 'https://model.test/v1', apiKey: 'test-only', modelName: 'test' },
            messages: [{ role: 'user', content: '总结视频' }], webpageInfo });
        await processStream();
        expect(request.messages.at(-1)).toMatchObject({ role: 'user' });
        expect(request.messages.at(-1).content).toContain(subtitle.text.replaceAll('\n', '\\n'));
    });

    it('retains subtitles on the standalone web app after closing the tab for over 30 days', async () => {
        await getEnabledTabsContent();
        vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31 * 24 * 60 * 60 * 1000);
        state.extension = false;
        browserAdapter.getAllTabs.mockResolvedValue([]);
        browserAdapter.getCurrentTab.mockResolvedValue(null);
        browserAdapter.sendMessage.mockClear();
        expect((await getEnabledTabsContent('chat-a', { cachedOnly: true })).pages[0].content).toContain(subtitle.text);
        expect(browserAdapter.sendMessage).not.toHaveBeenCalled();
    });

    it('keeps cached subtitles during failed refreshes without duplicating them in refreshed page text', async () => {
        await getEnabledTabsContent();
        browserAdapter.sendMessage.mockResolvedValue({ title: tab.title, content: 'New video description' });
        for (let i = 0; i < 2; i++) {
            const page = (await getEnabledTabsContent()).pages[0];
            expect(page.content).toContain('New video description');
            expect(page.content.split(subtitle.text)).toHaveLength(2);
            expect(page.bilibiliSubtitle).toEqual(subtitle);
        }
    });

    it('replaces old subtitles with the newest successfully fetched version', async () => {
        await getEnabledTabsContent();
        browserAdapter.sendMessage.mockResolvedValue({ title: tab.title, content: '',
            bilibiliSubtitle: { ...subtitle, text: 'Updated subtitles' } });
        expect((await getEnabledTabsContent()).pages[0].content).not.toContain(subtitle.text);
        expect((await getCachedWebpagesForChat('chat-a'))[0].content).toContain('Updated subtitles');
    });

    it('ignores subtitles for a different part or video', async () => {
        for (const wrong of [{ ...subtitle, page: 1 }, { ...subtitle, bvid: 'BV1yy411c7mD' }]) {
            browserAdapter.sendMessage.mockResolvedValue({ title: tab.title, content: 'Video description', bilibiliSubtitle: wrong });
            const page = (await getEnabledTabsContent()).pages[0];
            expect(page.content).toBe('Video description');
            expect(page.bilibiliSubtitle).toBeUndefined();
        }
    });

    it('does not resurrect a removed source when subtitle extraction finishes later', async () => {
        const waiting = deferred();
        browserAdapter.sendMessage.mockImplementation(async () => { await waiting.promise; return {
            title: tab.title, content: '', bilibiliSubtitle: subtitle,
        }; });
        const gathering = getEnabledTabsContent();
        await vi.waitFor(() => expect(browserAdapter.sendMessage).toHaveBeenCalled());
        await updateWebpageSwitchesForChat('chat-a', { 1: false }, { tabs: [tab] });
        waiting.resolve();
        expect(await gathering).toBeNull();
        expect(await getCachedWebpagesForChat('chat-a')).toEqual([]);
    });
});

describe('selected PDF context', () => {
    it('skips unreadable files, reuses supplied Gecko PDF text and omits private paths', async () => {
        vi.stubGlobal('location', { protocol: 'moz-extension:' });
        const session = {};
        vi.stubGlobal('chrome', { storage: { session: {
            get: async () => session,
            set: async (data) => Object.assign(session, data),
        } } });
        const pdf = { ...papers[0], url: 'file:///Users/private/My%20Paper.pdf#page=1' };
        state.memory.clear();
        state.messages = [];
        browserAdapter.getAllTabs.mockResolvedValue([pdf]);
        browserAdapter.getCurrentTab.mockResolvedValue({ ...pdf, url: 'file://' });
        const read = async () => {
            const pdfTexts = await createPdfSourceLoader(vi.fn()).prepare({
                tabs: [pdf], switches: { 1: true }, saved: new Set(), current: () => true,
            });
            return getEnabledTabsContent(state.chatId, { pdfTexts });
        };
        expect(await read()).toBeNull();
        await rememberPdfText(pdf, 'Local reference contents');
        expect((await read()).pages[0].content).toBe('Local reference contents');
        state.chatId = 'another';
        pdf.url = pdf.url.replace('page=1', 'page=7');
        const webpageInfo = await read();
        expect(webpageInfo.pages).toHaveLength(1);
        expect(webpageInfo.pages[0]).toMatchObject({ title: 'My Paper.pdf', isCurrent: true });
        const fetchMock = vi.fn(async () => new Response('data: [DONE]\n\n', {
            headers: { 'Content-Type': 'text/event-stream' },
        }));
        vi.stubGlobal('fetch', fetchMock);
        const { processStream } = await callAPI({
            apiConfig: { baseUrl: 'https://model.test/v1', apiKey: 'test-only', modelName: 'test' },
            messages: [{ role: 'user', content: 'Summarize' }], webpageInfo,
        });
        await processStream();
        const prompt = JSON.parse(fetchMock.mock.calls[0][1].body).messages.at(-1).content;
        expect(prompt).toContain('Local reference contents');
        expect(prompt).not.toContain('/Users/private');
        state.chatId = 'different';
        pdf.url = pdf.url.replace('private', 'other');
        expect(await read()).toBeNull();
        expect(browserAdapter.sendMessage).not.toHaveBeenCalled();
    });

    it('uses imported cached webpage text on the standalone web app without browser access', async () => {
        state.extension = false;
        state.messages = [{ role: 'user', content: 'Previously shared question' }];
        state.memory.set(cacheKey('chat-a'), [{ url: papers[0].url, title: papers[0].title, content: 'Shared page text' }]);
        browserAdapter.getAllTabs.mockResolvedValue([]);
        browserAdapter.getCurrentTab.mockResolvedValue(null);
        const result = await getEnabledTabsContent('chat-a', { cachedOnly: true });
        expect(result.pages.map(page => page.content)).toEqual(['Shared page text']);
        expect(browserAdapter.sendMessage).not.toHaveBeenCalled();
    });
    it('reads, caches and removes same-URL tabs independently, including after they close', async () => {
        const duplicate = { ...papers[0], id: 2, sourceId: 'second-document' };
        browserAdapter.getAllTabs.mockResolvedValue([papers[0], duplicate]);
        const result = await getEnabledTabsContent();
        expect(result.pages.map((page) => page.content).sort()).toEqual(Object.values(textById).sort());
        expect(result.pages.find((page) => !page.sourceId).isCurrent).toBe(true);
        expect(result.pages.find((page) => page.sourceId).isCurrent).toBe(false);
        expect(await getCachedWebpagesForChat('chat-a')).toHaveLength(2);
        await updateWebpageSwitchesForChat('chat-a', { 2: false }, { tabs: [duplicate] });
        browserAdapter.getAllTabs.mockResolvedValue([]);
        browserAdapter.getCurrentTab.mockResolvedValue(null);
        expect((await getEnabledTabsContent()).pages.map((page) => page.content)).toEqual([textById[1]]);
    });

    it('refreshes only previously used pages while browsing, even if another source is selected', async () => {
        state.memory.set(cacheKey('chat-a'), [{ ...papers[0], tabId: 1, content: 'Earlier page content' }]);
        const result = await getEnabledTabsContent('chat-a', { cachedOnly: true });
        expect(result.pages.map((page) => page.url)).toEqual([papers[0].url]);
        expect(browserAdapter.sendMessage).toHaveBeenCalledTimes(1);
        expect((await getCachedWebpagesForChat('chat-a')).map((page) => page.url)).toEqual([papers[0].url]);
        expect((await getEnabledTabsContent()).pages.map((page) => page.url)).toEqual(papers.map((page) => page.url));
    });

    it('reuses a saved local PDF while browsing and reads it when asking a question', async () => {
        const pdf = { ...papers[0], url: 'file:///Users/test/Paper.PDF' };
        const viewer = { ...pdf, url: pdf.url + '#page=2' };
        state.memory.set(cacheKey('chat-a'), [{ ...pdf, tabId: pdf.id, content: 'Saved PDF text' }]);
        browserAdapter.getAllTabs.mockResolvedValue([viewer]);
        browserAdapter.getCurrentTab.mockResolvedValue(viewer);
        browserAdapter.sendMessage.mockResolvedValue({ url: viewer.url, title: pdf.title, content: 'Updated PDF text' });

        expect((await getEnabledTabsContent('chat-a', { cachedOnly: true })).pages).toMatchObject([
            { content: 'Saved PDF text', isCurrent: true },
        ]);
        expect(browserAdapter.sendMessage).not.toHaveBeenCalled();

        expect((await getEnabledTabsContent('chat-a')).pages).toMatchObject([
            { content: 'Updated PDF text', isCurrent: true },
        ]);
        expect(browserAdapter.sendMessage).toHaveBeenCalledOnce();
    });

    it('does not transfer a used source to a new URL in the same tab, including legacy selections', async () => {
        state.messages = [{ role: 'user', content: 'Explain the first paper' }];
        state.memory.set(key('chat-a'), { 1: true });
        state.memory.set(cacheKey('chat-a'), [{ ...papers[0], tabId: 1, content: textById[1] }]);
        const nextPage = { ...papers[0], url: 'https://example.org/unasked' };
        browserAdapter.getAllTabs.mockResolvedValue([nextPage]);
        browserAdapter.getCurrentTab.mockResolvedValue(nextPage);
        expect((await getEnabledTabsContent()).pages.map((page) => page.url)).toEqual([papers[0].url]);
        expect(browserAdapter.sendMessage).not.toHaveBeenCalled();
    });

    it('lets the background reconnect a selected page without reloading it', async () => {
        browserAdapter.isTabConnected.mockResolvedValue(false);
        const result = await getEnabledTabsContent();
        expect(result.pages).toHaveLength(2);
        expect(browserAdapter.reloadTab).not.toHaveBeenCalled();
        expect(browserAdapter.sendMessage).toHaveBeenCalledWith({
            type: 'GET_PAGE_CONTENT_FROM_SIDEBAR',
            tabId: 1,
            skipWaitContent: true,
        });
    });

    it('waits for both PDFs and serializes both texts in the outgoing model request', async () => {
        const second = deferred();
        browserAdapter.sendMessage.mockImplementation(async ({ tabId }) => {
            if (tabId === 2) await second.promise;
            return { title: papers.find((tab) => tab.id === tabId).title, content: textById[tabId] };
        });
        let settled = false;
        const gathering = getEnabledTabsContent().then((result) => {
            settled = true;
            return result;
        });
        await vi.waitFor(() => expect(browserAdapter.sendMessage).toHaveBeenCalledTimes(2));
        expect(settled).toBe(false);
        second.resolve();
        const webpageInfo = await gathering;
        expect(webpageInfo.pages.map((p) => p.content).sort()).toEqual(Object.values(textById).sort());
        expect(webpageInfo.pages.find((p) => p.url === papers[0].url).isCurrent).toBe(true);
        expect(webpageInfo.pages.find((p) => p.url === papers[1].url).isCurrent).toBe(false);
        let request;
        vi.stubGlobal(
            'fetch',
            vi.fn(async (_url, init) => {
                request = JSON.parse(init.body);
                return new Response(
                    'data: {"choices":[{"delta":{"content":"Compared both PDFs"}}]}\n\ndata: [DONE]\n',
                    {
                        headers: { 'Content-Type': 'text/event-stream' },
                    }
                );
            })
        );
        const { processStream } = await callAPI({
            apiConfig: { baseUrl: 'https://model.test/v1', apiKey: 'test-only', modelName: 'test' },
            messages: [{ role: 'user', content: 'Compare both papers' }],
            userLanguage: 'zh-CN',
            webpageInfo,
        });
        await processStream();
        expect(request.messages.at(-1)).toMatchObject({ role: 'user' });
        const user = request.messages.at(-1).content;
        for (const paper of papers) {
            expect(user).toContain(paper.title);
            expect(user).toContain(paper.url);
            expect(user).toContain(textById[paper.id]);
        }
    });

    it('keeps a page available after its tab closes, with no expiry, and refreshes it when seen again', async () => {
        expect((await getEnabledTabsContent()).pages.map((page) => page.content).sort()).toEqual(Object.values(textById).sort());
        expect(await getCachedWebpagesForChat('chat-a')).toHaveLength(2);
        vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31 * 24 * 60 * 60 * 1000);
        browserAdapter.getAllTabs.mockResolvedValue([]);
        browserAdapter.getCurrentTab.mockResolvedValue(null);
        browserAdapter.sendMessage.mockClear();

        const afterClosing = await getEnabledTabsContent();
        expect(afterClosing.pages.map((page) => page.content).sort()).toEqual(Object.values(textById).sort());
        expect(browserAdapter.sendMessage).not.toHaveBeenCalled();

        const reopened = { ...papers[0], id: 91 };
        browserAdapter.getAllTabs.mockResolvedValue([reopened]);
        browserAdapter.getCurrentTab.mockResolvedValue(reopened);
        browserAdapter.sendMessage.mockResolvedValue({ title: papers[0].title, content: 'Updated page content' });
        const afterReopening = await getEnabledTabsContent();
        expect(afterReopening.pages.find((page) => page.url === papers[0].url).content).toBe('Updated page content');
        expect((await getCachedWebpagesForChat('chat-a')).find((page) => page.url === papers[0].url).content).toBe(
            'Updated page content'
        );
    });

    it('falls back to the previously cached page if refreshing an open tab fails', async () => {
        await getEnabledTabsContent();
        browserAdapter.sendMessage.mockRejectedValue(new Error('Page unavailable'));
        const result = await getEnabledTabsContent();
        expect(result.pages.map((page) => page.content).sort()).toEqual(Object.values(textById).sort());
    });

    it('uses cached page context when the browser connection is no longer available', async () => {
        await getEnabledTabsContent();
        browserAdapter.getAllTabs.mockRejectedValue(new Error('Browser disconnected'));
        const result = await getEnabledTabsContent();
        expect(result.pages.map((page) => page.content).sort()).toEqual(Object.values(textById).sort());
    });

    it('does not restore a source when the user removes it during an in-flight extraction', async () => {
        const extraction = deferred();
        browserAdapter.sendMessage.mockImplementation(async ({ tabId }) => {
            if (tabId === 1) await extraction.promise;
            return { title: papers.find((tab) => tab.id === tabId).title, content: textById[tabId] };
        });
        const gathering = getEnabledTabsContent();
        await vi.waitFor(() => expect(browserAdapter.sendMessage).toHaveBeenCalled());
        await updateWebpageSwitchesForChat('chat-a', { 1: false }, { tabs: [papers[0]] });
        extraction.resolve();
        await gathering;
        expect(await getCachedWebpagesForChat('chat-a')).toEqual([
            expect.objectContaining({ url: papers[1].url, content: textById[2] }),
        ]);
    });

    it('deletes cached page content when that source is explicitly deselected', async () => {
        await getEnabledTabsContent();
        await updateWebpageSwitchesForChat('chat-a', { 1: false }, { tabs: [papers[0]] });
        expect((await getCachedWebpagesForChat('chat-a')).map((page) => page.url)).toEqual([papers[1].url]);
    });

    it('discards an extraction when another device removes its source before it finishes', async () => {
        await getEnabledTabsContent();
        const source = await readWebpageSourceRecord(state.db, 'chat-a', papers[0].url);
        const extraction = deferred();
        browserAdapter.sendMessage.mockClear();
        browserAdapter.sendMessage.mockImplementation(async ({ tabId }) => {
            if (tabId === 1) await extraction.promise;
            return { title: papers.find((tab) => tab.id === tabId).title, content: textById[tabId] };
        });
        const gathering = getEnabledTabsContent();
        await vi.waitFor(() => expect(browserAdapter.sendMessage).toHaveBeenCalled());
        await applyRemoteRecord(state.db, {
            ...source, value: null, deleted: true,
            version: { clock: source.version.clock + 1, actor: 'another-device' },
        });
        extraction.resolve();
        expect((await gathering).pages.map((page) => page.url)).toEqual([papers[1].url]);
        expect((await getCachedWebpagesForChat('chat-a')).map((page) => page.url)).toEqual([papers[1].url]);
    });

    it.each(['empty', 'error'])('rejects incomplete context when a selected PDF returns %s', async (kind) => {
        browserAdapter.sendMessage.mockImplementation(async ({ tabId }) => {
            if (tabId === 2) {
                if (kind === 'error') throw new Error('PDF unavailable');
                return { title: papers[1].title, content: '  ' };
            }
            return { title: papers[0].title, content: textById[1] };
        });
        await expect(getEnabledTabsContent()).rejects.toMatchObject({
            code: 'WEBPAGE_CONTEXT_INCOMPLETE',
            message: expect.stringContaining('Math_Topology.pdf'),
            failedTabs: [{ id: 2, title: papers[1].title, url: papers[1].url }],
        });
    });

    it('does not implicitly include the current page or explicitly disabled pages', async () => {
        state.memory.set(key('chat-a'), {});
        expect(await getEnabledTabsContent()).toBeNull();
        expect(browserAdapter.sendMessage).not.toHaveBeenCalled();
        state.memory.set(key('chat-a'), { 1: false, 2: false });
        browserAdapter.sendMessage.mockClear();
        expect(await getEnabledTabsContent()).toBeNull();
        expect(browserAdapter.sendMessage).not.toHaveBeenCalled();
    });

    it('keeps a selected page when a more recent unselected tab has the same URL', async () => {
        state.memory.set(key('chat-a'), { 1: true });
        browserAdapter.getAllTabs.mockResolvedValue([{ ...papers[0], id: 3, lastAccessed: 100 }, ...papers]);
        const result = await getEnabledTabsContent();
        expect(result.pages).toHaveLength(1);
        expect(browserAdapter.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ tabId: 1 }));
    });

    it('waits for rapid checkbox updates before reading the selected PDF set', async () => {
        state.memory.set(key('chat-a'), { 1: false, 2: false });
        const saving = deferred();
        storageAdapter.set.mockImplementationOnce(async (data) => {
            await saving.promise;
            for (const [name, value] of Object.entries(data)) state.memory.set(name, value);
        });
        const first = updateWebpageSwitchesForChat('chat-a', { 1: true });
        const second = updateWebpageSwitchesForChat('chat-a', { 2: true });
        const gathering = getEnabledTabsContent();
        await vi.waitFor(() => expect(storageAdapter.set).toHaveBeenCalledOnce());
        expect(browserAdapter.sendMessage).not.toHaveBeenCalled();
        saving.resolve();
        await Promise.all([first, second]);
        expect((await gathering).pages).toHaveLength(2);
        expect(await getWebpageSwitchesForChat('chat-a')).toEqual({ 1: true, 2: true });
    });

    it('does not mix writes for different chats and permits later updates after a failed save', async () => {
        const failure = new Error('Storage unavailable');
        storageAdapter.set.mockRejectedValueOnce(failure);
        await expect(updateWebpageSwitchesForChat('chat-a', { 1: false })).rejects.toBe(failure);
        await Promise.all([
            updateWebpageSwitchesForChat('chat-a', { 2: false }),
            setWebpageSwitchesForChat('chat-b', { 1: false, 2: true }),
        ]);
        expect(await getWebpageSwitchesForChat('chat-a')).toEqual({ 1: true, 2: false });
        expect(await getWebpageSwitchesForChat('chat-b')).toEqual({ 1: false, 2: true });
    });
});

describe('per-conversation default source choice', () => {
    const initialize = (id, currentTab = papers[0]) =>
        getWebpageSwitchesForChat(id, { currentTab, initialize: true });
    it('includes the current page even when sending before the composer has finished loading', async () => {
        state.messages = [];
        state.memory.delete(key('chat-a'));
        const result = await getEnabledTabsContent();
        expect(result.pages.map((page) => page.url)).toEqual([papers[0].url]);
        expect(state.memory.get(key('chat-a'))).toEqual({ 1: true });
    });
    it('initializes a new chat independently of a pending removal in another chat', async () => {
        const gate = deferred();
        storageAdapter.set.mockImplementation(async (values) => {
            if (Object.hasOwn(values, key('chat-a'))) await gate.promise;
            for (const [name, value] of Object.entries(values)) state.memory.set(name, value);
        });
        const removal = updateWebpageSwitchesForChat('chat-a', { 1: false }, { tabs: [papers[0]] });
        const nextChat = initialize('next');
        expect(await nextChat).toEqual({ 1: true });
        gate.resolve();
        await removal;
        expect(await initialize('after-reenable', { ...papers[0], id: 91 })).toEqual({ 91: true });
        expect(await initialize('chat-a')).toEqual({ 1: false, 2: true });
    });
    it('keeps opposite choices for the same page independent across conversations', async () => {
        const gate = deferred();
        storageAdapter.set.mockImplementation(async (values) => {
            if (Object.hasOwn(values, key('chat-a'))) await gate.promise;
            for (const [name, value] of Object.entries(values)) state.memory.set(name, value);
        });
        const remove = updateWebpageSwitchesForChat('chat-a', { 1: false }, { tabs: [papers[0]] });
        const reenable = updateWebpageSwitchesForChat('chat-b', { 1: true }, { tabs: [papers[0]] });
        const next = initialize('next');
        expect(await next).toEqual({ 1: true });
        gate.resolve();
        await Promise.all([remove, reenable]);
        expect(await initialize('chat-a')).toEqual({ 1: false, 2: true });
        expect(await initialize('chat-b')).toEqual({ 1: true });
    });
    it('uses the full URL from the tab list when the current-tab adapter abbreviates local PDF paths', async () => {
        state.messages = [];
        state.memory.delete(key('chat-a'));
        const pdf = { ...papers[0], url: 'file:///Users/test/private.pdf' };
        browserAdapter.getAllTabs.mockResolvedValue([pdf]);
        browserAdapter.getCurrentTab.mockResolvedValue({ ...pdf, url: 'file://' });
        state.memory.set(webpagePreferenceKey(pdf.url), false);
        expect((await getEnabledTabsContent()).pages.map((page) => page.url)).toEqual([pdf.url]);
        expect(browserAdapter.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ tabId: pdf.id }));
    });
    it('does not overwrite a manual change queued during default initialization', async () => {
        const first = initialize('first');
        const removal = updateWebpageSwitchesForChat('first', { 1: false }, { tabs: [papers[0]] });
        await Promise.all([first, removal]);
        expect(await initialize('first')).toEqual({ 1: false });
        expect(await initialize('second')).toEqual({ 1: true });
    });
    it('preserves this chat\'s choices on a failed save without suppressing new chats', async () => {
        await updateWebpageSwitchesForChat('chat-a', { 1: false, 2: false }, { tabs: papers });
        expect(await initialize('paper-one')).toEqual({ 1: true });
        expect(await initialize('paper-two', papers[1])).toEqual({ 2: true });
        storageAdapter.set.mockRejectedValueOnce(new Error('storage failed'));
        await expect(
            updateWebpageSwitchesForChat('chat-a', { 1: true }, { tabs: [papers[0]] })
        ).rejects.toThrow('storage failed');
        expect(await initialize('chat-a')).toEqual({ 1: false, 2: false });
        expect(await initialize('after-error')).toEqual({ 1: true });
    });
    it('includes the current page in the first request despite a legacy global opt-out', async () => {
        state.messages = [];
        state.memory.delete(key('chat-a'));
        state.memory.set(webpagePreferenceKey(papers[0].url), false);
        expect((await getEnabledTabsContent()).pages.map((page) => page.url)).toEqual([papers[0].url]);
        expect(browserAdapter.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ tabId: papers[0].id }));
    });
    it('distinguishes articles, query parameters, hash routes and local PDFs, while sharing ordinary anchors', () => {
        expect(webpagePreferenceKey('https://example.org/article#intro')).toBe(
            webpagePreferenceKey('https://example.org/article#end')
        );
        expect(webpagePreferenceKey('https://example.org/?id=1')).not.toBe(
            webpagePreferenceKey('https://example.org/?id=2')
        );
        expect(webpagePreferenceKey('https://example.org/#/one')).not.toBe(
            webpagePreferenceKey('https://example.org/#/two')
        );
        expect(webpagePreferenceKey('file:///one.pdf')).not.toBe(webpagePreferenceKey('file:///two.pdf'));
        expect(webpagePreferenceKey('chrome://extensions/')).toBeNull();
        expect(isNewWebpageConversation({ messages: [] })).toBe(true);
        expect(isNewWebpageConversation({ messages: [{ seedLocaleBound: true }] })).toBe(true);
        expect(isNewWebpageConversation({ messages: [{ role: 'user', content: 'Hi' }] })).toBe(false);
    });
});
