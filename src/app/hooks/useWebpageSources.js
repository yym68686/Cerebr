import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { desktopBrowserStore } from '../../platform/desktop-browser.js';
import { createPdfSourceLoader, isPdfSource } from '../../runtime/webpage/pdf-sources.js';
import { browserAdapter, isExtensionEnvironment } from '../../utils/storage-adapter.js';
import { getEnabledTabsContent, getWebpageSourceTabs } from '../../runtime/webpage/webpage-context.js';
import {
    getCachedWebpagesForChat,
    getWebpageSwitchesForChat,
    removeCachedWebpageSource,
    subscribeWebpageSwitches,
    updateWebpageSwitchesForChat,
    webpageCacheIdentity,
} from '../../utils/webpage-switches.js';
import { notify } from '../state/ui-store.js';
import { t } from '../../utils/i18n.js';

const empty = { tabs: [], current: null, groups: {}, switches: {}, loading: false, error: null };

export function useWebpageSources(chatId, menuOpen, autoAddCurrentPage = false) {
    const browser = useSyncExternalStore(desktopBrowserStore.subscribe, desktopBrowserStore.getSnapshot);
    const available = isExtensionEnvironment || !!browser.session;
    const [data, setData] = useState(empty);
    const cache = useRef(new Map());
    const sourceHeight = useRef(0);
    useLayoutEffect(() => {
        if (data.chatId === chatId) sourceHeight.current = document.querySelector('.composer-sources')?.getBoundingClientRect().height || 0;
    }, [data, chatId]);
    const owner = useRef(null);
    const refresh = useCallback(() => {
        owner.current?.refreshSnapshot();
        return owner.current?.refresh();
    }, []);
    useEffect(() => {
        if (!chatId) {
            setData(empty);
            return;
        }
        const context = { chatId, active: true, load: 0, mutation: 0, pending: 0, snapshotTimer: null };
        owner.current = context;
        context.pdfs = createPdfSourceLoader(() => {
            if (context.active && !context.pending) void context.refresh();
        });
        context.refreshSnapshot = () => {
            if (!available || !context.active) return;
            clearTimeout(context.snapshotTimer);
            context.snapshotTimer = setTimeout(() => {
                if (context.active && !document.hidden) {
                    void getEnabledTabsContent(chatId, { cachedOnly: true }).catch(() => {});
                }
            }, 300);
        };
        // Keep geometry until the new chat's cached or fetched sources are ready.
        context.refresh = async () => {
            const load = ++context.load,
                mutation = context.mutation;
            const current = () => context.active && load === context.load && mutation === context.mutation;
            try {
                if (!available) {
                    const cachedPages = await getCachedWebpagesForChat(chatId);
                    if (!current()) return;
                    const tabs = cachedPages.map((page) => ({
                        id: `cached:${webpageCacheIdentity(page)}`,
                        sourceId: page.sourceId,
                        title: page.title,
                        url: page.url,
                        lastAccessed: page.updatedAt || 0,
                        cached: true,
                        tabId: page.tabId,
                    }));
                    const switches = Object.fromEntries(tabs.map((item) => [item.id, true]));
                    const next = {
                        chatId,
                        tabs,
                        current: null,
                        groups: {},
                        switches,
                        loading: false,
                        error: null,
                    };
                    cache.current.set(chatId, next);
                    setData(next);
                    return;
                }
                const [allTabs, tab, cachedPages] = await Promise.all([
                    browserAdapter.getAllTabs(),
                    browserAdapter.getCurrentTab(),
                    getCachedWebpagesForChat(chatId),
                ]);
                if (!current()) return;
                const currentTab = allTabs.find((item) => item.id === tab?.id) || tab;
                const switches = await getWebpageSwitchesForChat(chatId, {
                    currentTab,
                    tabs: allTabs,
                    initialize: autoAddCurrentPage,
                    deferAutomatic: isPdfSource(currentTab),
                });
                const visibleUrls = new Set(allTabs.map((item) => webpageCacheIdentity(item)).filter(Boolean));
                const cachedTabs = cachedPages
                    .filter((page) => !visibleUrls.has(webpageCacheIdentity(page)))
                    .map((page) => ({
                        id: `cached:${webpageCacheIdentity(page)}`,
                        sourceId: page.sourceId,
                        title: page.title,
                        url: page.url,
                        lastAccessed: page.updatedAt || 0,
                        cached: true,
                        tabId: page.tabId,
                    }));
                const tabs = getWebpageSourceTabs([...allTabs, ...cachedTabs]);
                const sourceSwitches = { ...switches };
                const cachedUrls = new Set(cachedPages.map((page) => webpageCacheIdentity(page)).filter(Boolean));
                for (const item of tabs) {
                    if (cachedUrls.has(webpageCacheIdentity(item))) sourceSwitches[item.id] = true;
                }
                const pdfTexts = await context.pdfs.prepare({
                    tabs, switches: sourceSwitches, saved: cachedUrls, current, currentTabId: tab?.id,
                });
                if (!current()) return;
                const groupIds = [...new Set(tabs.map((tab) => tab.groupId).filter((id) => id >= 0))];
                const groups = await browserAdapter.getTabGroupsByIds(groupIds).catch(() => ({}));
                if (current()) {
                    const next = {
                        chatId,
                        tabs,
                        current: tabs.find((item) => item.id === tab?.id) || null,
                        groups,
                        switches: sourceSwitches,
                        pdfTexts,
                        loading: false,
                        error: null,
                    };
                    cache.current.set(chatId, next);
                    setData(next);
                }
            } catch (error) {
                if (current()) {
                    const cachedPages = await getCachedWebpagesForChat(chatId).catch(() => []);
                    if (!current()) return;
                    const cachedTabs = cachedPages.map((page) => ({
                        id: `cached:${webpageCacheIdentity(page)}`,
                        sourceId: page.sourceId,
                        title: page.title,
                        url: page.url,
                        lastAccessed: page.updatedAt || 0,
                        cached: true,
                        tabId: page.tabId,
                    }));
                    const next = cachedPages.length
                        ? {
                              chatId,
                              tabs: cachedTabs,
                              current: null,
                              groups: {},
                              switches: Object.fromEntries(cachedTabs.map((tab) => [tab.id, true])),
                              loading: false,
                              error: null,
                          }
                        : { ...(cache.current.get(chatId) || empty), chatId, loading: false, error };
                    cache.current.set(chatId, next);
                    setData(next);
                }
            }
        };
        const refreshVisible = () => {
            if (!document.hidden) {
                void context.refresh();
                context.refreshSnapshot();
            }
        };
        // A snapshot write also notifies these subscribers. Refresh the chips
        // here so the write cannot schedule another extraction.
        const unsubscribe = subscribeWebpageSwitches((id) => {
            if (id === chatId && !context.pending) void context.refresh();
        });
        const unsubscribeTabs = browserAdapter.onTabActivated(refreshVisible);
        const unsubscribeTabChanges = browserAdapter.onTabsChanged(refreshVisible);
        window.addEventListener('focus', refreshVisible);
        document.addEventListener('visibilitychange', refreshVisible);
        void context.refresh();
        context.refreshSnapshot();
        return () => {
            context.active = false;
            context.pdfs.clear();
            if (cache.current.get(chatId)?.pdfTexts?.size) cache.current.delete(chatId);
            clearTimeout(context.snapshotTimer);
            if (owner.current === context) owner.current = null;
            unsubscribe();
            unsubscribeTabs();
            unsubscribeTabChanges();
            window.removeEventListener('focus', refreshVisible);
            document.removeEventListener('visibilitychange', refreshVisible);
        };
    }, [chatId, autoAddCurrentPage, available, browser.session]);
    useEffect(() => {
        if (menuOpen) void refresh();
    }, [menuOpen, refresh]);
    const toggle = useCallback(
        async (tabs, value) => {
            const context = owner.current;
            if (!context?.active || context.chatId !== chatId || !tabs.length) return false;
            const cachedOnlyTabs = tabs.filter((tab) => tab.cached);
            const realTabs = tabs.filter((tab) => !tab.cached && Number.isSafeInteger(Number(tab.id)));
            const patch = Object.fromEntries([
                ...realTabs.filter((tab) => !value || !isPdfSource(tab)).map((tab) => [tab.id, value]),
                ...cachedOnlyTabs.map((tab) => [tab.id, value]),
            ]);
            if (value) context.pdfs.retry(realTabs);
            context.mutation++;
            context.pending++;
            setData((previous) => {
                if (previous.chatId !== chatId) return previous;
                const next = { ...previous, switches: { ...previous.switches, ...patch } };
                cache.current.set(chatId, next);
                return next;
            });
            try {
                if (!value && cachedOnlyTabs.length) {
                    await Promise.all(cachedOnlyTabs.map((tab) => removeCachedWebpageSource(chatId, tab)));
                }
                if (realTabs.length) {
                    await updateWebpageSwitchesForChat(
                        chatId,
                        Object.fromEntries(realTabs.map((tab) => [tab.id, value])),
                        { tabs: realTabs }
                    );
                }
                return context.active;
            } catch (error) {
                notify(t('composer_sources_save_error'), { type: 'error' });
                return false;
            } finally {
                context.pending--;
                if (context.active && !context.pending) await context.refresh();
            }
        },
        [chatId]
    );
    const cached = cache.current.get(chatId);
    const switching = !!chatId && data.chatId !== chatId;
    const visible = data.chatId === chatId ? data : cached || { ...empty, loading: !!chatId };
    const previousHasSources = data.tabs.some((tab) => data.switches[tab.id] === true);
    const reserveSources = switching && !cached && previousHasSources;
    return {
        ...visible,
        available,
        reserveSources,
        reserveHeight: sourceHeight.current,
        selected: visible.tabs.filter((tab) => visible.switches[tab.id] === true),
        toggle,
        refresh,
    };
}
