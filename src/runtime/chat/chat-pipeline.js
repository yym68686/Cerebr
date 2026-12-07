import { callAPI } from './api-client.js';
import { composeDraftMessage } from '../input/draft-message.js';
import { showToast } from '../../utils/ui.js';
import { t } from '../../utils/i18n.js';
import { createChatError, isAbortError, normalizeChatError } from './chat-errors.js';
import { updateTitleForQuestion } from '../../domain/chat/chat-title.js';
import { completedSearchRounds, MAX_SEARCH_ROUNDS, searchCalls, searchWeb, webSearchUrl } from './web-search.js';

function cloneMessage(message) {
    if (!message || typeof message !== 'object') return message;
    const content = Array.isArray(message.content)
        ? message.content.map((item) => ({ ...item }))
        : message.content;

    return {
        ...message,
        content,
    };
}

function cloneMessages(messages) {
    return Array.isArray(messages) ? messages.map(cloneMessage).filter(Boolean) : [];
}

function normalizeRetryLimit(value, fallback = 20) {
    const numeric = Number(value);
    return Number.isFinite(numeric) && numeric > 0 ? Math.max(1, Math.floor(numeric)) : fallback;
}

const ABORTED = Symbol('cerebr.prelude.aborted');

// 「首 token 之前」的中止闩。callAPI 之后有 AbortController 能直接 abort fetch，但在那之前
// run() 还要 await 取网页上下文、跑 beforeSend 插件。扩展里取正文要跨标签页发消息，而
// chrome.tabs.sendMessage 这一跳没有超时，个别页面（大 PDF、抓不到字幕的视频页）可以挂很久。
// 没有这个闩的话，点「停止更新」只是置一个 pendingAbort 标记，要等这段 await 自己结束才被
// 读到，界面就一直停在「正在思考 N 秒」上，看起来像按钮没反应。
function createPreludeLatch() {
    let release = () => {};
    const aborted = new Promise((resolve) => {
        release = () => resolve(ABORTED);
    });
    return { aborted, release };
}

function normalizeWaterfallPayload(payload, fallbackPayload) {
    if (!payload || typeof payload !== 'object') {
        return fallbackPayload;
    }

    return {
        ...fallbackPayload,
        ...payload,
        draft:
            payload.draft && typeof payload.draft === 'object'
                ? {
                      ...fallbackPayload.draft,
                      ...payload.draft,
                  }
                : fallbackPayload.draft,
    };
}

function resolveUserMessage(payload, fallbackPayload) {
    if (payload?.userMessage && typeof payload.userMessage === 'object') {
        return cloneMessage(payload.userMessage);
    }

    if (payload?.draft && typeof payload.draft === 'object') {
        return {
            role: 'user',
            ...composeDraftMessage({ text: payload.draft.message || '', imageTags: payload.draft.imageTags || [], textFiles: payload.draft.textFiles || [] }),
        };
    }

    return cloneMessage(fallbackPayload.userMessage || null);
}

function createConversationPipeline({
    chatId,
    chatManager,
    editor,
    getSelectedApiConfig,
    getWebpageInfo,
    getUserLanguage,
    pluginRuntime,
    onPhase = () => {},
    onSubmissionPending,
    onSubmitted = () => {},
    onSettled = () => {},
    isDraftReady = () => true,
}) {
    const abortControllerRef = { current: null, pendingAbort: false };
    let currentController = null;
    let running = null;
    let releasePrelude = null;
    let persistenceWarningShown = false;
    const persistChat = () => {
        const report = (error) => {
            console.error('[Cerebr] Failed to persist chat after reply settled', error);
            if (!persistenceWarningShown) {
                persistenceWarningShown = true;
                showToast(t('error_chat_persistence'), { type: 'error', durationMs: 6000 });
            }
        };
        try {
            // Start the flush before awaiting the idle-scheduled save. Persistence
            // must not keep `running` alive after the model request has settled.
            const saved = chatManager.saveChats({ touchCurrentChat: false });
            const flushed = chatManager.flushNow();
            void Promise.all([saved, flushed])
                .then(() => {
                    persistenceWarningShown = false;
                })
                .catch(report);
        } catch (error) {
            report(error);
        }
    };
    const abortActiveReply = () => {
        // schedule() 里 running 和 run() 的 onPhase('thinking') 在同一段同步代码里完成，run() 的
        // finally 又先回到 idle 再清 running；所以界面上能点到「停止更新」时 running 一定有值。
        if (!running) return Promise.resolve();
        abortControllerRef.pendingAbort = true;
        currentController?.abort();
        releasePrelude?.();
        return running;
    };
    const createOnMessageUpdate = (context) => async (chatId, message) => {
        onPhase('replying', chatId);
        // 不再 cloneMessage：api-client 的 dispatchUpdate 每次已经传进来一个新副本
        // （`{ ...currentMessage }`），插件拿到的就是只属于这一帧的对象。流式期间这个回调每
        // 100ms 触发一次，长回复下白拷一份整条消息不便宜。
        void pluginRuntime?.handleStreamChunk?.(
            { chatId, message, mode: context.mode, attempt: context.attempt },
            context
        );
    };
    const removeLastAssistantMessage = async (chatId) => {
        const chat = chatManager.chats.get(chatId);
        if (chat?.messages.at(-1)?.role === 'assistant') {
            chat.messages.pop();
            chatManager.markChatDirty(chatId);
            persistChat();
        }
    };
    const runResponseErrorHooks = async (error, requestContext) => {
        if (!pluginRuntime?.handleResponseError) {
            return {
                shouldRetry: false,
            };
        }

        const result = await pluginRuntime.handleResponseError(error, requestContext);
        const retryLimit = normalizeRetryLimit(result?.retry?.maxAttempts, requestContext.maxAttempts);

        return {
            shouldRetry: !!result?.retry,
            retry: result?.retry || null,
            maxAttempts: retryLimit,
            cancel: !!result?.cancel,
        };
    };

    const executeRequestAttempts = async ({
        mode,
        chatId,
        apiConfig,
        messages,
        userLanguage,
        webpageInfo,
        promptBaseContext,
        maxAttempts = 20,
        resumeSearchRounds = [],
    }) => {
        const searchUrl = webSearchUrl(apiConfig);
        let searchRounds = searchUrl ? resumeSearchRounds : [];
        const recordSearchRounds = () => {
            const chat = chatManager.chats.get(chatId);
            if (!chat) return;
            const assistant = {
                role: 'assistant',
                updating: true,
                searchModel: apiConfig.modelName,
                searchRounds,
                searchContinuationPending: true,
                content: '',
                reasoning_content: '',
            };
            if (chat.messages.at(-1)?.role === 'assistant') {
                chat.messages[chat.messages.length - 1] = assistant;
            } else {
                chat.messages.push(assistant);
            }
            chatManager.markChatDirty(chatId);
            persistChat();
            onPhase('replying', chatId);
        };
        const clearAttempt = async () => {
            if (searchRounds.length) recordSearchRounds();
            else await removeLastAssistantMessage(chatId);
        };
        if (searchRounds.length) recordSearchRounds();
        let attempt = 0;
        let effectiveMaxAttempts = normalizeRetryLimit(maxAttempts, 20);

        while (attempt < effectiveMaxAttempts) {
            attempt += 1;

            const requestContext = {
                mode,
                chatId,
                attempt,
                maxAttempts: effectiveMaxAttempts,
                apiConfig,
                messages: cloneMessages(messages),
                userLanguage,
                webpageInfo,
                ...promptBaseContext,
            };

            const pluginPromptResult = pluginRuntime?.buildPromptFragments
                ? await pluginRuntime.buildPromptFragments(requestContext)
                : { fragments: [] };

            const apiParams = {
                messages,
                apiConfig,
                userLanguage,
                webpageInfo,
                promptFragments: pluginPromptResult?.fragments || [],
            };

            const requestLifecycle = {
                beforeRequest: pluginRuntime?.transformRequest
                    ? async (requestDescriptor) =>
                          pluginRuntime.transformRequest(requestDescriptor, {
                              ...requestContext,
                              apiParams,
                          })
                    : null,
                onResponse: pluginRuntime?.handleResponse
                    ? async (responseDescriptor) =>
                          pluginRuntime.handleResponse(responseDescriptor, {
                              ...requestContext,
                              apiParams,
                          })
                    : null,
                onStreamMessage: null,
                onRequestError: pluginRuntime?.handleRequestError
                    ? async (requestError, requestDescriptor) =>
                          pluginRuntime.handleRequestError(requestError, requestDescriptor, {
                              ...requestContext,
                              apiParams,
                          })
                    : null,
            };

            const { processStream, controller } = await callAPI(
                apiParams,
                chatManager,
                chatId,
                createOnMessageUpdate(requestContext),
                {
                    detectMisfiledThinkSilently: true,
                    lifecycle: requestLifecycle,
                    searchRounds,
                    allowWebSearch: searchRounds.length < MAX_SEARCH_ROUNDS,
                }
            );
            currentController = controller;
            abortControllerRef.current = controller;

            if (abortControllerRef.pendingAbort) {
                abortControllerRef.pendingAbort = false;
                try {
                    controller.abort();
                } finally {
                    abortControllerRef.current = null;
                    currentController = null;
                }
                return;
            }

            try {
                const result = await processStream();
                if (!result || controller.signal.aborted) {
                    return result;
                }

                if (result.tool_calls?.length) {
                    if (!searchUrl || searchRounds.length >= MAX_SEARCH_ROUNDS) {
                        throw createChatError('UNSUPPORTED_TOOL_CALL', t('chat_search_invalid'));
                    }
                    let searches = searchCalls(result.tool_calls);
                    const priorRounds = searchRounds;
                    const publishSearches = () => {
                        searchRounds = [...priorRounds, { content: result.content, searches }];
                        recordSearchRounds();
                    };
                    publishSearches();
                    for (let i = 0; i < searches.length; i += 1) {
                        if (controller.signal.aborted) break;
                        const search = searches[i];
                        let updated;
                        try {
                            const result = await searchWeb(searchUrl, apiConfig.apiKey, search.query, controller.signal);
                            updated = { ...search, result, status: 'completed' };
                        } catch (error) {
                            if (controller.signal.aborted) break;
                            updated = { ...search, status: 'failed' };
                        }
                        if (controller.signal.aborted) break;
                        searches = searches.map((item, index) => index === i ? updated : item);
                        publishSearches();
                    }
                    if (controller.signal.aborted) {
                        searches = searches.map(search => search.status === 'searching'
                            ? { ...search, status: 'cancelled' } : search);
                        publishSearches();
                        return;
                    }
                    attempt = 0;
                    effectiveMaxAttempts = normalizeRetryLimit(maxAttempts, 20);
                    continue;
                }
                const resolvedContent = String(result.content || '').trim();
                const resolvedReasoning = String(result.reasoning_content || '').trim();

                if (!resolvedContent && resolvedReasoning) {
                    const error = createChatError(
                        'CEREBR_REASONING_ONLY_RESPONSE',
                        'The response only contained reasoning content',
                        {
                            result,
                            attempt,
                        }
                    );
                    const resolution = await runResponseErrorHooks(error, {
                        ...requestContext,
                        apiParams,
                    });

                    if (resolution.shouldRetry && attempt < resolution.maxAttempts) {
                        effectiveMaxAttempts = resolution.maxAttempts;
                        await clearAttempt();
                        continue;
                    }

                    throw error;
                }

                if (!resolvedContent && !resolvedReasoning) {
                    if (searchRounds.length) {
                        throw createChatError('EMPTY_SEARCH_CONTINUATION', t('chat_search_empty_answer'));
                    }
                    showToast(t('toast_empty_response'), { type: 'info', durationMs: 2200 });
                    return result;
                }

                const assistant = chatManager.chats.get(chatId)?.messages.at(-1);
                if (searchRounds.length && assistant?.role === 'assistant') {
                    assistant.searchContinuationPending = false;
                    chatManager.markChatDirty(chatId);
                }
                await pluginRuntime?.handleAfterResponse?.(result, {
                    ...requestContext,
                    apiParams,
                });
                return result;
            } catch (error) {
                const normalizedError = normalizeChatError(error, 'CHAT_REQUEST_FAILED');
                if (isAbortError(normalizedError)) {
                    throw normalizedError;
                }

                const resolution = await runResponseErrorHooks(normalizedError, {
                    ...requestContext,
                    apiParams,
                });
                if (resolution.cancel) {
                    return;
                }
                if (resolution.shouldRetry && attempt < resolution.maxAttempts) {
                    effectiveMaxAttempts = resolution.maxAttempts;
                    await clearAttempt();
                    continue;
                }

                throw normalizedError;
            }
        }
    };

    async function run(mode, messageIndex, directDraft, capturedDraft) {
        const chat = chatManager.chats.get(chatId);
        if (!chat) return false;
        const draft = capturedDraft || directDraft || editor.getDraftSnapshot();
        if (mode === 'send' && draft.empty) return false;
        const config = getSelectedApiConfig(chat);
        if (!config?.baseUrl || !config?.apiKey || !config?.modelName) {
            showToast(!config && chat.modelSelection
                ? t('error_chat_model_unavailable', [chat.modelSelection.modelName])
                : t('error_send_failed', ['Please configure the API URL and model.']), { type: 'error' });
            return false;
        }
        abortControllerRef.pendingAbort = false;
        const prelude = createPreludeLatch();
        releasePrelude = prelude.release;
        // 用 race 把「等这一步做完」变成「等这一步做完，或者用户点了停止」。abort 后原来的
        // await 仍在后台跑到底（没法真正取消跨标签页取正文），但不再挡着界面复位。
        const raceAbort = async (promise) => Promise.race([promise, prelude.aborted]);
        // A selection question originates in the passage the user is reading.
        // Let the UI pause following before the first phase/store notification.
        const preserveReadingPosition = !!directDraft;
        onPhase('thinking', chat.id, { preserveReadingPosition });
        let pendingSubmission;
        let submitted = false;
        try {
            let messages = cloneMessages(chat.messages);
            let resumeSearchRounds = [];
            if (mode === 'regenerate') {
                let index = Number(messageIndex);
                if (!Number.isInteger(index) || index < 0 || index >= messages.length) return false;
                if (messages[index].seedLocaleBound) return false;
                if (messages[index].role === 'assistant') index -= 1;
                const previous = messages[index + 1];
                if (previous?.searchContinuationPending && previous.searchModel === config.modelName) {
                    resumeSearchRounds = completedSearchRounds(previous.searchRounds);
                }
                if (messages[index]?.role !== 'user') return false;
                messages = messages.slice(0, index + 1);
            }
            const userMessage = mode === 'send' ? { role: 'user', ...composeDraftMessage(draft) } : null;
            // Show the composer submission before reading pages or running hooks.
            // The session owns this temporary view; history stays unchanged until
            // beforeSend accepts the request (including any message transforms).
            if (mode === 'send' && !directDraft)
                pendingSubmission = onSubmissionPending?.(chat.id, { draft, userMessage });
            const webpageInfo = await raceAbort(Promise.resolve(getWebpageInfo(chat.id)));
            if (webpageInfo === ABORTED) return false;
            const initial = {
                mode,
                draft: mode === 'send' ? { message: draft.text, imageTags: draft.imageTags, textFiles: draft.textFiles || [] } : null,
                userMessage,
                messages,
                apiConfig: config,
                userLanguage: getUserLanguage(),
                webpageInfo,
            };
            const before = (await raceAbort(
                Promise.resolve(
                    pluginRuntime?.runBeforeSend?.(initial, {
                        mode,
                        chatId: chat.id,
                        trigger: mode === 'send' ? 'draft.submit' : 'message.regenerate',
                    })
                )
            )) || { payload: initial };
            if (before === ABORTED) return false;
            if (
                before.cancel ||
                abortControllerRef.pendingAbort ||
                !chatManager.chats.has(chat.id)
            )
                return false;
            const payload = normalizeWaterfallPayload(before.payload, initial);
            // Bind legacy history only when a request is actually submitted.
            // Merely viewing it must not publish a guessed model to other devices.
            if (!chat.modelSelection && config.id) {
                chat.modelSelection = { configId: config.id, modelName: config.modelName };
                chatManager.markChatDirty(chat.id);
            }
            const firstQuestionTitle = mode === 'send' && !chat.messages.length
                ? draft.text || draft.textFiles?.[0]?.name || t('label_image')
                : '';
            updateTitleForQuestion(chat, payload.webpageInfo, firstQuestionTitle);
            if (mode === 'send') {
                const userMessage = resolveUserMessage(payload, initial);
                await chatManager.addMessageToChat(chat.id, userMessage);
                submitted = true;
                pendingSubmission?.commit();
                directDraft?.onSubmitted?.();
                if (!directDraft && !pendingSubmission && chatManager.getCurrentChat()?.id === chat.id) {
                    editor.clear();
                    editor.focus();
                }
                await onSubmitted(chat.id, { preserveDraft: !!directDraft || !!pendingSubmission, preserveReadingPosition });
                payload.messages = [...payload.messages, userMessage];
            } else {
                chat.messages = cloneMessages(messages);
                chatManager.markChatDirty(chat.id);
                persistChat();
            }
            await executeRequestAttempts({
                mode,
                chatId: chat.id,
                apiConfig: payload.apiConfig,
                messages: payload.messages,
                userLanguage: payload.userLanguage,
                webpageInfo: payload.webpageInfo,
                resumeSearchRounds: payload.apiConfig.modelName === config.modelName ? resumeSearchRounds : [],
                promptBaseContext: { trigger: mode === 'send' ? 'draft.submit' : 'message.regenerate' },
            });
            return true;
        } catch (error) {
            if (!isAbortError(error)) {
                console.error('[Cerebr] Request failed', error);
                showToast(
                    t(mode === 'send' ? 'error_send_failed' : 'error_regenerate_failed', [error.message]),
                    { type: 'error', durationMs: 3500 }
                );
            }
            return false;
        } finally {
            if (!submitted) pendingSubmission?.rollback();
            currentController = null;
            abortControllerRef.current = null;
            if (releasePrelude === prelude.release) releasePrelude = null;
            for (const message of chat.messages) message.updating = false;
            // Restore both the visible phase and the request lock independently
            // of storage. Only another request in this same conversation waits.
            onPhase('idle', chat.id);
            chatManager.markChatDirty(chat.id);
            persistChat();
            onSettled(chat.id);
        }
    }
    async function schedule(mode, index, directDraft) {
        if (mode === 'send' && !directDraft && !isDraftReady()) {
            showToast(t('drop_reading'), { type: 'info' });
            return false;
        }
        const capturedDraft = directDraft || editor.getDraftSnapshot();
        while (running) {
            abortActiveReply();
            await running;
        }
        const promise = run(mode, index, directDraft, capturedDraft);
        running = promise;
        try {
            return await promise;
        } finally {
            if (running === promise) running = null;
        }
    }
    return {
        abortControllerRef,
        abortActiveReply,
        sendMessage: () => schedule('send'),
        // The selection toolbar needs the submission result, not the end of
        // the streamed answer. The scheduler still owns the full request so
        // stopping and subsequent sends in this conversation keep working.
        sendSelection: (text, question) => new Promise((resolve) => {
            void schedule('send', undefined, {
                text: String(question || '').trim(),
                quotes: [String(text || '').trim()],
                imageTags: [],
                empty: !String(text || '').trim() || !String(question || '').trim(),
                onSubmitted: () => resolve(true),
            }).then(() => resolve(false), () => resolve(false));
        }),
        regenerateMessage: (target) =>
            schedule(
                'regenerate',
                typeof target === 'number' ? target : Number(target?.dataset?.messageIndex)
            ),
        getCurrentChat: () => chatManager.getCurrentChat() || null,
        getMessages: () => cloneMessages(chatManager.getCurrentChat()?.messages || []),
        showToast,
    };
}

// Each conversation owns its controller, preflight latch and request queue.
// Navigation changes the visible editor, never the lifetime of a request.
export function createChatPipeline(options) {
    const conversations = new Map();
    const currentId = () => options.chatManager.getCurrentChat()?.id;
    const conversation = (id = currentId()) => {
        if (!id) return null;
        if (!conversations.has(id)) conversations.set(id, createConversationPipeline({ ...options, chatId: id }));
        return conversations.get(id);
    };
    return {
        get abortControllerRef() { return conversation()?.abortControllerRef || { current: null }; },
        abortActiveReply: (id = currentId()) => conversations.get(id)?.abortActiveReply() || Promise.resolve(),
        abortAll: () => Promise.all([...conversations.values()].map(request => request.abortActiveReply())),
        sendMessage: () => conversation()?.sendMessage(),
        sendSelection: (text, question) => conversation()?.sendSelection(text, question) || Promise.resolve(false),
        regenerateMessage: target => conversation()?.regenerateMessage(target),
        getCurrentChat: () => options.chatManager.getCurrentChat() || null,
        getMessages: () => cloneMessages(options.chatManager.getCurrentChat()?.messages || []),
        showToast,
    };
}
