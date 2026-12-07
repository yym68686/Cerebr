import { normalizeChatCompletionsUrl } from '../../utils/api-url.js';
import { t } from '../../utils/i18n.js';
import { createChatError } from './chat-errors.js';

export const WEB_SEARCH = {
    type: 'function',
    function: {
        name: 'search_web',
        description: 'Search the public web for current information or primary sources. Use a focused search query.',
        parameters: {
            type: 'object',
            properties: { query: { type: 'string', description: 'The web search query.' } },
            required: ['query'],
        },
    },
};

const gatewayHosts = new Set(['api.0-0.pro', 'i00.pro', 'uni-api-ember.fugue.pro']);
export const MAX_SEARCH_ROUNDS = 3;
export const MAX_SEARCH_CALLS = 4;

export function webSearchUrl(config) {
    if (!/^gemini-[a-z0-9][a-z0-9.-]*$/i.test(config?.modelName || '')) return null;
    let url;
    try {
        url = new URL(normalizeChatCompletionsUrl(config.baseUrl));
    } catch {
        return null;
    }
    if (url.protocol !== 'https:' || !gatewayHosts.has(url.hostname)
        || url.port || url.username || url.password
        || url.pathname !== '/v1/chat/completions') return null;
    return new URL(`/v1beta/models/${config.modelName}:generateContent?requireGrounding=true`, url);
}

export function searchCalls(toolCalls) {
    if (!Array.isArray(toolCalls) || !toolCalls.length || toolCalls.length > MAX_SEARCH_CALLS) {
        throw createChatError('INVALID_SEARCH_CALL', t('chat_search_invalid'));
    }
    const ids = new Set();
    return toolCalls.map(call => {
        let query;
        try {
            query = JSON.parse(call.function.arguments).query;
        } catch {
            // Incomplete or invalid model arguments require a new model response.
        }
        if (call.type !== 'function' || call.function?.name !== WEB_SEARCH.function.name
            || !call.id || ids.has(call.id) || typeof query !== 'string'
            || !query.trim() || query.length > 1000) {
            throw createChatError('INVALID_SEARCH_CALL', t('chat_search_invalid'));
        }
        ids.add(call.id);
        return { call, query: query.trim(), status: 'searching' };
    });
}

export function safeSearchSource(source) {
    try {
        const url = new URL(source?.url);
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
        return { title: String(source.title || url.hostname).slice(0, 240), url: url.href };
    } catch {
        return null;
    }
}

export async function searchWeb(url, apiKey, query, signal) {
    const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
            contents: [{ role: 'user', parts: [{
                text: `Use Google Search for the following search query. Return a concise factual summary grounded in the sources. Query: ${JSON.stringify(query)}`,
            }] }],
            tools: [{ googleSearch: {} }],
        }),
        signal,
    });
    if (!response.ok) {
        throw createChatError('WEB_SEARCH_FAILED', t('chat_search_failed'), { status: response.status });
    }
    const data = await response.json();
    for (const candidate of Array.isArray(data?.candidates) ? data.candidates : []) {
        const parts = candidate?.content?.parts;
        const summary = (Array.isArray(parts) ? parts : [])
            .filter(part => part?.thought !== true && typeof part?.text === 'string')
            .map(part => part.text).join('').trim().slice(0, 8000);
        const sources = new Map();
        if (!summary) continue;
        for (const metadata of [candidate.groundingMetadata, candidate.grounding_metadata]) {
            for (const chunks of [metadata?.groundingChunks, metadata?.grounding_chunks]) {
                for (const chunk of Array.isArray(chunks) ? chunks : []) {
                    const source = safeSearchSource({ title: chunk?.web?.title, url: chunk?.web?.uri });
                    if (source) sources.set(source.url, source);
                    if (sources.size === 12) return { summary, sources: [...sources.values()] };
                }
            }
        }
        if (sources.size) return { summary, sources: [...sources.values()] };
    }
    throw createChatError('WEB_SEARCH_NO_SOURCES', t('chat_search_failed'));
}

export function completedSearchRounds(rounds) {
    const completed = [];
    for (const round of Array.isArray(rounds) ? rounds : []) {
        if (!Array.isArray(round?.searches) || !round.searches.length || !round.searches.every(search =>
            search?.call?.id && ['completed', 'failed'].includes(search.status))) break;
        completed.push(round);
    }
    return completed;
}

export function searchHistory(rounds) {
    return completedSearchRounds(rounds).flatMap(round => [
        { role: 'assistant', content: round.content || null, tool_calls: round.searches.map(search => search.call) },
        ...round.searches.map(search => ({
            role: 'tool',
            tool_call_id: search.call.id,
            content: JSON.stringify(search.status === 'completed'
                ? { query: search.query, ...search.result }
                : { query: search.query, error: 'Web search unavailable' }),
        })),
    ]);
}
