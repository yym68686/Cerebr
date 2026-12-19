import { publishProgress, publishLiveChat, subscribeRemoteProgress } from '../runtime/sync/ui-sync.js';
import { createMessageActions } from './message-actions.js';
import { chatManager } from '../domain/chat/chat-store.js';
import { createChatPipeline } from '../runtime/chat/chat-pipeline.js';
import { addFilesToDraft } from '../runtime/input/file-drop.js';
import { hasPendingFileImports, cancelFileImports } from '../runtime/input/file-import-state.js';
import { createEditorController } from '../runtime/input/editor-controller.js';
import {
    attachNativeEditor,
    addImageFilesToDraft,
    buildMessageContent,
    setMessageInputContent,
    setPlaceholder,
    setPlaceholderRestoreResolver,
} from '../runtime/input/native-editor.js';
import { storageAdapter, browserAdapter, isExtensionEnvironment } from '../utils/storage-adapter.js';
import { loadApiConfigs, getSelectedApiConfig, saveApiConfigs, selectConfig, apiStore } from './state/api-configs.js';
import { configModelSelection } from '../domain/chat/model-selection.js';
import { uiStore, openPage, notify } from './state/ui-store.js';
import { getEnabledTabsContent } from '../runtime/webpage/webpage-context.js';
import { desktopBrowserStore } from '../platform/desktop-browser.js';
import { createReadingProgressManager } from '../utils/reading-progress.js';
import { syncChatBottomExtraPadding } from '../utils/scroll.js';
import { createShellPluginRuntime } from '../plugin/shell/shell-plugin-runtime.js';
import { loadPreferences } from './state/preferences.js';
import { attachSidebarDrag } from '../platform/sidebar-drag.js';
import { t } from '../utils/i18n.js';
import { attachDesktopUpdates } from '../platform/desktop-updates.js';
import { attachChatSelectAll } from './chat-selection.js';
import { getDraftImageTags } from '../runtime/input/draft-attachments.js';
import { openImagePreview } from './state/image-preview.js';

export function createSession({ messageInput, chatContainer, getPdfSource }) {
    const detachSidebarDrag = attachSidebarDrag(chatContainer);
    const detachSelectAll = attachChatSelectAll(
        chatContainer,
        () => !uiStore.getSnapshot().page && !uiStore.getSnapshot().navigationOpen
    );
    const events = new AbortController();
    const listen = (target, type, handler, options = {}) =>
        target.addEventListener(type, handler, { ...options, signal: events.signal });
    const uiConfig = {
        getPdfSource,
        textarea: { maxHeight: 200 },
        imageTag: {
            onImageClick: (image, node) => {
                const tags = getDraftImageTags(messageInput);
                const index = tags.indexOf(node);
                openImagePreview(index < 0 ? [image] : tags.map((tag) => tag.dataset.image), Math.max(0, index));
            },
            onDeleteClick: (node) => {
                node.remove();
                messageInput.dispatchEvent(new Event('input', { bubbles: true }));
            },
        },
    };
    const editor = createEditorController({ messageInput, uiConfig });
    const isDraftReady = () => !hasPendingFileImports(messageInput);
    const inputContainer = document.getElementById('input-container');
    const runtime = createShellPluginRuntime({
        messageInput,
        inputContainer,
        inputActionsContainer: document.getElementById('plugin-input-actions'),
        slashCommandsContainer: document.getElementById('plugin-slash-commands'),
        menuItemsContainer: document.getElementById('plugin-menu-items'),
        slotContainers: Object.fromEntries(
            [...document.querySelectorAll('[data-plugin-slot^="shell."]')].map((el) => [
                el.dataset.pluginSlot,
                el,
            ])
        ),
        pageElements: {
            root: document.getElementById('plugin-shell-page'),
            backButton: document.getElementById('plugin-shell-page-back'),
            titleElement: document.getElementById('plugin-shell-page-title'),
            subtitleElement: document.getElementById('plugin-shell-page-subtitle'),
            bodyElement: document.getElementById('plugin-shell-page-body'),
        },
    });
    // A shared-link preview can be visible before it becomes the writable chat.
    // Never save that preview's scroll position against the previous chat.
    const getReadingChatId = () =>
        chatContainer.dataset.chatId === chatManager.currentChatId ? chatManager.currentChatId : null;
    const reading = createReadingProgressManager({
        chatContainer,
        getActiveChatId: getReadingChatId,
        storage: storageAdapter,
    });
    let activeDraftId = chatManager.currentChatId;
    let draftTimer;
    let disposed = false;
    let restoreVersion = 0;
    let pendingReadingId = chatManager.currentChatId;
    const draftKey = (id) => `cerebr_draft_v1_${id}`;
    const draftSnapshots = new Map();
    const draftWrites = new Map();
    const pendingDrafts = new Map();
    const snapshotDraft = (draft) => draft.empty ? null : {
        content: buildMessageContent(draft.text, draft.imageTags),
        quotes: draft.quotes || [],
        textFiles: draft.textFiles || [],
    };
    const mergeDrafts = (first, second) => {
        if (!first) return second;
        if (!second) return first;
        const parts = content => Array.isArray(content) ? content : [{ type: 'text', text: content || '' }];
        return {
            content: [...parts(first.content), { type: 'text', text: '\n\n' }, ...parts(second.content)],
            quotes: [...first.quotes, ...second.quotes],
            textFiles: [...first.textFiles, ...second.textFiles],
        };
    };
    const reportStorageError = (error) => {
        console.error('[Cerebr] Failed to persist session data', error);
        notify(t('error_session_persistence'), { type: 'error', durationMs: 6000 });
    };
    const writeDraft = (id, content) => {
        // Keep an in-memory copy before navigating and serialize writes per chat
        // so a slow draft save cannot resurrect a draft after it was submitted.
        draftSnapshots.set(id, content);
        const previous = draftWrites.get(id) || Promise.resolve();
        const write = previous
            .catch(() => {})
            .then(() =>
                content === null
                    ? storageAdapter.remove(draftKey(id))
                    : storageAdapter.set({ [draftKey(id)]: content })
            );
        draftWrites.set(id, write);
        const clear = (saved) => {
            if (draftWrites.get(id) !== write) return;
            draftWrites.delete(id);
            if (saved) draftSnapshots.delete(id);
        };
        void write.then(
            () => clear(true),
            () => clear(false)
        );
        return write;
    };
    const persistDraft = (id, snapshot) => {
        const pending = pendingDrafts.get(id);
        if (pending) pending.next = snapshot;
        // Until preflight accepts the message, keep a recoverable copy on disk,
        // including any follow-up draft typed while pages or hooks are loading.
        return writeDraft(id, mergeDrafts(pending?.snapshot, snapshot));
    };
    const saveDraft = async () => {
        clearTimeout(draftTimer);
        if (!activeDraftId || uiStore.getSnapshot().editing) return;
        const draft = editor.getDraftSnapshot();
        await persistDraft(
            activeDraftId,
            snapshotDraft(draft)
        );
    };
    const restoreDraft = async () => {
        const version = ++restoreVersion;
        const id = activeDraftId;
        const data = pendingDrafts.has(id)
            ? { [draftKey(id)]: pendingDrafts.get(id).next }
            : draftSnapshots.has(id)
            ? { [draftKey(id)]: draftSnapshots.get(id) }
            : await storageAdapter.get(draftKey(id));
        if (disposed || id !== activeDraftId || version !== restoreVersion || editor.hasDraft()) return;
        const draft = data[draftKey(id)];
        if (draft) {
            const snapshot = typeof draft === 'string' || Array.isArray(draft) ? { content: draft } : draft;
            setMessageInputContent(messageInput, snapshot.content, uiConfig, snapshot.quotes, snapshot.textFiles);
        }
    };
    const liveRequests = new Map();
    const syncActivePhase = () => {
        const active = uiStore.getSnapshot().localRequests?.[chatManager.currentChatId];
        uiStore.set({ phase: active?.phase || 'idle', requestChatId: active ? chatManager.currentChatId : null,
            requestStartedAt: active?.startedAt || null });
    };
    const sendLive = (chatId, phase, full = false) => {
        const chat = chatManager.chats.get(chatId), request = liveRequests.get(chatId);
        if (!chat?.messages.length || !request) return;
        const index = chat.messages.length - 1;
        publishLiveChat({
            chatId, requestId: request.id, sequence: ++request.sequence,
            phase, startedAt: request.startedAt,
            ...(full ? { chat } : { index, message: chat.messages[index] }),
        });
    };
    const followSubmission = (id) => {
        if (chatManager.currentChatId !== id) return;
        chatContainer.__cerebrUserPausedAutoScroll = false;
        requestAnimationFrame(() => {
            if (chatManager.currentChatId === id && !chatContainer.__cerebrUserPausedAutoScroll)
                chatContainer.scrollTop = chatContainer.scrollHeight;
        });
    };
    const pipeline = createChatPipeline({
        isDraftReady,
        chatManager,
        editor,
        getSelectedApiConfig,
        getWebpageInfo: (id) => getEnabledTabsContent(id, {
            cachedOnly: !isExtensionEnvironment && !desktopBrowserStore.getSnapshot().session,
        }),
        getUserLanguage: () => navigator.language,
        pluginRuntime: runtime,
        onSubmissionPending: (id, { draft, userMessage }) => {
            const snapshot = snapshotDraft(draft);
            const recovery = { snapshot, next: null };
            pendingDrafts.set(id, recovery);
            const pending = { message: userMessage, index: chatManager.chats.get(id).messages.length };
            if (activeDraftId === id) {
                ++restoreVersion;
                clearTimeout(draftTimer);
                editor.clear();
                editor.focus();
            }
            void persistDraft(id, null).catch(reportStorageError);
            followSubmission(id);
            uiStore.set(state => ({ ...state, localRequests: {
                ...state.localRequests,
                [id]: { ...state.localRequests[id], pendingSubmission: pending },
            } }));
            const clearPending = () => uiStore.set(state => {
                const request = state.localRequests[id];
                if (request?.pendingSubmission !== pending) return state;
                const { pendingSubmission, ...rest } = request;
                return { ...state, localRequests: { ...state.localRequests, [id]: rest } };
            });
            return {
                commit: () => {
                    clearPending();
                    pendingDrafts.delete(id);
                    const next = activeDraftId === id ? snapshotDraft(editor.getDraftSnapshot()) : recovery.next;
                    void persistDraft(id, next).catch(reportStorageError);
                },
                rollback: () => {
                    clearPending();
                    void (async () => {
                        // Let a queued submission take its captured draft first.
                        // Restoring the cancelled question must not erase it.
                        await new Promise(resolve => setTimeout(resolve, 0));
                        if (disposed || !chatManager.chats.has(id)) return;
                        const next = activeDraftId === id ? snapshotDraft(editor.getDraftSnapshot()) : recovery.next;
                        const restored = mergeDrafts(snapshot, next);
                        if (pendingDrafts.get(id) === recovery) pendingDrafts.delete(id);
                        if (activeDraftId === id) {
                            ++restoreVersion;
                            setMessageInputContent(messageInput, restored.content, uiConfig, restored.quotes, restored.textFiles,
                                { preservePendingImports: true });
                        }
                        await persistDraft(id, restored);
                    })().catch(reportStorageError);
                },
            };
        },
        onPhase: (phase, requestChatId, { preserveReadingPosition = false } = {}) => {
            if (preserveReadingPosition && requestChatId === chatManager.currentChatId)
                chatContainer.__cerebrUserPausedAutoScroll = true;
            if (phase === 'thinking') liveRequests.set(requestChatId, {
                id: crypto.randomUUID(), sequence: 0, startedAt: Date.now(),
            });
            const request = liveRequests.get(requestChatId);
            if (requestChatId) {
                publishProgress({ phase, chatId: requestChatId, startedAt: request?.startedAt });
                sendLive(requestChatId, phase, phase !== 'replying');
            }
            uiStore.set(state => {
                if (phase !== 'idle' && state.localRequests?.[requestChatId]?.phase === phase) return state;
                const localRequests = { ...state.localRequests }, remoteProgress = { ...state.remoteProgress };
                if (phase === 'idle') { delete localRequests[requestChatId]; delete remoteProgress[requestChatId]; }
                else localRequests[requestChatId] = { ...localRequests[requestChatId], phase, startedAt: request?.startedAt };
                return { ...state, localRequests, remoteProgress };
            });
            if (phase === 'idle') liveRequests.delete(requestChatId);
            syncActivePhase();
        },
        onSubmitted: (id, { preserveDraft = false, preserveReadingPosition = false } = {}) => {
            sendLive(id, 'thinking', true);
            if (!preserveReadingPosition) followSubmission(id);
            if (preserveDraft) return;
            if (activeDraftId === id) clearTimeout(draftTimer);
            void writeDraft(id, null).catch(reportStorageError);
        },
        onSettled: () => void reading.saveNow().catch(reportStorageError),
    });
    const detachProgress = subscribeRemoteProgress((progress) => {
        uiStore.set((state) => {
            const remoteProgress = progress.reset ? {} : { ...state.remoteProgress };
            const remoteStartedAt = progress.reset ? {} : { ...state.remoteStartedAt };
            if (progress.chatId && progress.startedAt) remoteStartedAt[progress.chatId] = progress.startedAt;
            if (progress.chatId) {
                if (progress.phase === 'idle') delete remoteProgress[progress.chatId];
                else remoteProgress[progress.chatId] = progress.phase;
            }
            return { ...state, remoteProgress, remoteStartedAt };
        });
    });
    runtime.attachChatRuntime(pipeline);
    const { startEdit, cancelEdit, confirmEdit, deleteMessage, regenerateMessage } = createMessageActions({
        isDraftReady,
        chatManager,
        editor,
        pipeline,
        setInputContent: (content) => setMessageInputContent(messageInput, content, uiConfig),
    });
    const userQuestions = [];
    const syncQuestions = () => {
        syncActivePhase();
        userQuestions.splice(
            0,
            userQuestions.length,
            ...(chatManager.getCurrentChat()?.messages || [])
                .filter((m) => m.role === 'user' && !m.seedLocaleBound)
                .map((m) =>
                    typeof m.content === 'string'
                        ? m.content
                        : m.content
                              ?.filter((p) => p.type === 'text')
                              .map((p) => p.text)
                              .join('\n') || ''
                )
        );
    };
    syncQuestions();
    const unlistenChat = chatManager.subscribe(syncQuestions);
    const detachEditor = attachNativeEditor({
        messageInput,
        sendMessage: pipeline.sendMessage,
        onDropState: dropPhase => uiStore.set({ dropPhase }),
        dropEnabled: () => !uiStore.getSnapshot().page,
        confirmMessageEdit: confirmEdit,
        isEditingMessage: () => !!uiStore.getSnapshot().editing,
        cancelMessageEdit: cancelEdit,
        userQuestions,
        uiConfig,
        settingsMenu: document.getElementById('settings-menu'),
        onDismissMenus: () => {
            if (!uiStore.getSnapshot().webpageMenu) uiStore.set({ menu: false });
        },
        hideContextMenu: () => uiStore.set({ context: null }),
    });
    listen(messageInput, 'input', () => {
        clearTimeout(draftTimer);
        draftTimer = setTimeout(() => void saveDraft().catch(reportStorageError), 400);
    });
    const switchChat = async (id, { restoreReadingProgress = true } = {}) => {
        cancelEdit();
        void saveDraft().catch(reportStorageError);
        void reading.saveNow().catch(reportStorageError);
        pendingReadingId = restoreReadingProgress ? id : null;
        await chatManager.switchChat(id);
        syncActivePhase();
        // A completed reply may still be writing. Navigation must not join that
        // write queue; the store retains and retries any failed chat writes.
        void chatManager.flushNow().catch((error) => {
            console.error('[Cerebr] Failed to persist chat during navigation', error);
            notify(t('error_chat_persistence'), { type: 'error' });
        });
        activeDraftId = id;
        editor.clear();
        openPage(null);
        chatContainer.__cerebrUserPausedAutoScroll = true;
        void restoreDraft().catch(reportStorageError);
        document.dispatchEvent(new CustomEvent('cerebr:chatSwitched', { detail: { chatId: id } }));
        requestAnimationFrame(() => {
            if (
                restoreReadingProgress &&
                chatContainer.querySelectorAll('.message').length >=
                    chatManager.getCurrentChat().messages.length &&
                pendingReadingId === id
            ) {
                pendingReadingId = null;
                void reading.restore(id);
            }
        });
    };
    let newChatTask;
    const newChat = () => {
        if (newChatTask) return newChatTask;
        newChatTask = (async () => {
            let chat = chatManager.createNewChat(t('chat_new_title'));
            if (liveRequests.has(chat.id))
                chat = chatManager.createChat({ title: t('chat_new_title'), persist: false });
            if (chatManager.currentChatId !== chat.id) await switchChat(chat.id);
            else openPage(null);
            editor.focus();
        })().finally(() => { newChatTask = null; });
        return newChatTask;
    };
    const removeChat = async (id) => {
        await pipeline.abortActiveReply(id);
        if (chatManager.currentChatId === id) {
            cancelEdit();
        }
        await chatManager.deleteChat(id);
        if (activeDraftId === id) {
            activeDraftId = chatManager.currentChatId;
            editor.clear();
            await restoreDraft();
        }
        await writeDraft(id, null);
        await reading.clear(id);
    };
    const flush = () => {
        void saveDraft().catch(reportStorageError);
        void reading.saveNow().catch(reportStorageError);
        void chatManager.flushNow().catch((error) => {
            console.error('[Cerebr] Failed to flush chat persistence', error);
            notify(t('error_chat_persistence'), { type: 'error', durationMs: 6000 });
        });
        void saveApiConfigs().catch(reportStorageError);
    };
    listen(
        document,
        'keydown',
        (event) => {
            if (isExtensionEnvironment || event.isComposing) return;
            const isMac = /mac|iphone|ipad|ipod/i.test(
                navigator.userAgentData?.platform || navigator.platform || ''
            );
            if (
                (event.code === 'KeyX' || event.key?.toLowerCase() === 'x') &&
                (isMac
                    ? event.ctrlKey && !event.metaKey && !event.altKey
                    : event.altKey && !event.ctrlKey && !event.metaKey)
            ) {
                event.preventDefault();
                event.stopPropagation();
                void newChat();
            }
        },
        { capture: true }
    );
    listen(window, 'pagehide', flush);
    if (isExtensionEnvironment && window.parent === window)
        listen(window, 'cerebr:newChat', () => void newChat());
    if (isExtensionEnvironment && window.parent === window && globalThis.chrome?.runtime?.onMessage) {
        const params = new URLSearchParams(location.search);
        const receive = (message, sender) => {
            if (sender.id !== chrome.runtime.id || sender.tab) return;
            if (message.type === 'PDF_WINDOW_NEW_CHAT' && message.route && params.get('pdfWindow') === message.route)
                void newChat();
            if (message.type === 'PANEL_NEW_CHAT' && params.has('panel'))
                void chrome.windows.getCurrent().then((win) => {
                    if (!disposed && win.id === message.windowId) void newChat();
                });
        };
        chrome.runtime.onMessage.addListener(receive);
        events.signal.addEventListener('abort', () => chrome.runtime.onMessage.removeListener(receive));
    }
    listen(document, 'visibilitychange', () => {
        if (document.hidden) flush();
    });
    listen(window, 'message', (event) => {
        if (event.source !== window.parent || !isExtensionEnvironment) return;
        const data = event.data || {};
        if (data.type === 'NEW_CHAT') void newChat();
        if (data.type === 'FOCUS_INPUT') editor.focus();
        if (data.type === 'CEREBR_SELECTION_ACTION') {
            const token = new URLSearchParams(location.hash.slice(1)).get('selectionToken');
            if (!token || data.token !== token || typeof data.text !== 'string' || !data.text.trim()) return;
            openPage(null);
            if (data.action === 'add') {
                editor.addQuote(data.text);
                editor.focus();
            } else if (data.action === 'send' && typeof data.prompt === 'string' && data.prompt.trim())
                void pipeline.sendSelection(data.text, data.prompt);
        }
        if (data.type === 'UPDATE_PLACEHOLDER')
            setPlaceholder({ messageInput, placeholder: data.placeholder, timeout: data.timeout });
        if (data.type === 'DROP_IMAGE' && data.imageData?.data) {
            const draft = editor.getDraftSnapshot();
            const content = buildMessageContent(draft.text, draft.imageTags);
            const parts = Array.isArray(content) ? content : content ? [{ type: 'text', text: content }] : [];
            parts.push({
                type: 'image_url',
                image_url: {
                    url: data.imageData.data.startsWith('data:')
                        ? data.imageData.data
                        : `data:image/png;base64,${data.imageData.data}`,
                },
            });
            setMessageInputContent(messageInput, parts, uiConfig, draft.quotes, draft.textFiles);
            editor.focus();
        }
    });
    const unsubscribeTabs = browserAdapter.onTabActivated(async (info) => {
        if (document.hidden || liveRequests.size) return;
        const tab = await browserAdapter.getCurrentTab();
        if (info?.tabId && info.tabId !== tab?.id) return;
        await saveDraft();
        await chatManager.flushNow();
        await Promise.all([loadApiConfigs(), loadPreferences(), chatManager.initialize()]);
        if (activeDraftId !== chatManager.currentChatId) {
            activeDraftId = chatManager.currentChatId;
            editor.clear();
            await restoreDraft();
            pendingReadingId = activeDraftId;
            document.dispatchEvent(
                new CustomEvent('cerebr:chatSwitched', { detail: { chatId: activeDraftId } })
            );
        }
    });
    const observer = new ResizeObserver(() => syncChatBottomExtraPadding());
    observer.observe(inputContainer);
    listen(document, 'cerebr:chatContentLoaded', (event) => {
        if (pendingReadingId && event.detail.chatId === pendingReadingId) {
            const id = pendingReadingId;
            pendingReadingId = null;
            void reading.restore(id);
        }
    });
    reading.start();
    const detachUpdates = attachDesktopUpdates({
        uiStore,
        persist: async () => {
            await saveDraft();
            await Promise.all([...draftWrites.values()]);
            await reading.saveNow();
            await chatManager.flushNow();
            await saveApiConfigs();
        },
    });
    void restoreDraft();
    requestAnimationFrame(() => {
        const id = getReadingChatId();
        if (id) void reading.restore(id);
    });
    void runtime
        .start()
        .then(() => {
            if (disposed) return runtime.stop();
            if (isExtensionEnvironment && window.parent !== window)
                window.parent.postMessage({ type: 'CEREBR_IFRAME_READY' }, '*');
        })
        .catch((error) => notify(error.message, { type: 'error' }));
    return {
        editor,
        runtime,
        pipeline,
        switchChat,
        newChat,
        selectModel: async (index, modelName) => {
            const state = apiStore.getSnapshot();
            const selection = configModelSelection(state.configs[index], state, modelName);
            const saved = chatManager.setChatModel(chatManager.currentChatId, selection);
            await selectConfig(index, modelName);
            await saved;
        },
        removeChat,
        startEdit,
        cancelEdit,
        confirmEdit,
        deleteMessage,
        regenerateMessage,
        saveDraft,
        addFiles: async (files, pdfSource) => {
            editor.focus();
            try { await addFilesToDraft(messageInput, files, uiConfig, pdfSource); }
            catch (error) { notify(error.message || t('drop_read_failed'), { type: 'error' }); }
        },
        addImages: (files) => addImageFilesToDraft(messageInput, files, uiConfig),
        dispose() {
            disposed = true;
            cancelFileImports(messageInput);
            detachUpdates();
            detachSelectAll();
            for (const [chatId, request] of liveRequests)
                publishProgress({ phase: 'idle', chatId, startedAt: request.startedAt });
            flush();
            void pipeline.abortAll();
            events.abort();
            unsubscribeTabs();
            detachEditor();
            detachSidebarDrag?.();
            detachProgress();
            unlistenChat();
            observer.disconnect();
            reading.stop();
            clearTimeout(draftTimer);
            void runtime.stop();
            setPlaceholderRestoreResolver(null);
        },
    };
}
