// @vitest-environment node
import { createServer } from 'node:http';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { callAPI } from '../src/runtime/chat/api-client.js';
import { createChatPipeline } from '../src/runtime/chat/chat-pipeline.js';
vi.mock('../src/utils/ui.js', async importOriginal => ({
    ...await importOriginal(),
    showToast: vi.fn(),
}));
let server, url, received;
beforeAll(async () => {
    server = createServer(async (req, res) => {
        const chunks = [];
        for await (const bytes of req) chunks.push(bytes);
        received = { path: req.url, auth: req.headers.authorization, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) };
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const payload = Buffer.from(
            'data: {"choices":[{"delta":{"reasoning_content":"思考"}}]}\r\n\ndata:{"choices":[{"delta":{"content":"你好 🌏"}}]}\n\ndata: {"choices":[{"delta":{"content":"完成"}}]}'
        );
        // Split UTF-8 characters and SSE lines across physical network chunks.
        for (let i = 0; i < payload.length; i += 2) {
            res.write(payload.subarray(i, i + 2));
            await new Promise((r) => setTimeout(r, 1));
        }
        res.end();
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${server.address().port}/v1`;
});
afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
});

it('continues search tool calls and retries the answer with the original call IDs and sources', async () => {
    const modelName = 'gemini-4-carbon';
    const gateway = 'https://api.0-0.pro';
    const chat = { id: 'search', title: '', messages: [] };
    const chatManager = {
        chats: new Map([[chat.id, chat]]),
        getCurrentChat: () => chat,
        addMessageToChat: async (_id, message) => chat.messages.push(message),
        updateLastMessage: async (_id, message) => Object.assign(chat.messages.at(-1), message),
        markChatDirty: vi.fn(),
        saveChats: async () => {},
        flushNow: async () => {},
    };
    const pipeline = createChatPipeline({
        chatManager,
        editor: {
            getDraftSnapshot: () => ({ text: 'Find a recent primary source', empty: false, imageTags: [] }),
            clear: vi.fn(),
            focus: vi.fn(),
        },
        getSelectedApiConfig: () => ({ baseUrl: gateway, apiKey: 'test-only', modelName }),
        getWebpageInfo: async () => null,
        getUserLanguage: () => 'en',
    });
    const stream = (...choices) => new Response(
        choices.map(choice => 'data: ' + JSON.stringify({ choices: [choice] }) + '\n\n').join('') + 'data: [DONE]\n\n',
        { headers: { 'Content-Type': 'text/event-stream' } }
    );
    const fetchMock = vi.spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(stream(
            { delta: { tool_calls: [{ index: 0, id: 'opaque-signed-id', type: 'function',
                function: { name: 'search_web', arguments: '{"query": ' } }] } },
            { delta: { tool_calls: [{ index: 0, function: { arguments: '"NASA release"}' } }] } },
            { delta: {}, finish_reason: 'tool_calls' }
        ))
        .mockResolvedValueOnce(Response.json({ candidates: [{
            content: { parts: [{ thought: true, text: 'Hidden' }, { text: 'Official notice' }] },
            grounding_metadata: { grounding_chunks: [
                { web: { uri: 'https://www.nasa.gov/news/', title: 'NASA' } },
                { web: { uri: 'javascript:alert(1)' } },
            ] },
        }] }))
        .mockResolvedValueOnce(stream({ delta: {}, finish_reason: 'stop' }))
        .mockResolvedValueOnce(stream({ delta: { content: 'Grounded answer' }, finish_reason: 'stop' }));
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
        expect(await pipeline.sendMessage()).toBe(false);
        expect(chat.messages.at(-1)).toMatchObject({
            role: 'assistant', searchContinuationPending: true,
            searchRounds: [{ searches: [{ query: 'NASA release', status: 'completed' }] }],
        });
        expect(await pipeline.regenerateMessage(0)).toBe(true);
        expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
            gateway + '/v1/chat/completions',
            gateway + '/v1beta/models/gemini-4-carbon:generateContent?requireGrounding=true',
            gateway + '/v1/chat/completions',
            gateway + '/v1/chat/completions',
        ]);
        const [initial, search, continuation, retry] = fetchMock.mock.calls.map(([, init]) => JSON.parse(init.body));
        expect(initial.tools[0].function.name).toBe('search_web');
        expect(search.tools).toEqual([{ googleSearch: {} }]);
        expect(search.contents[0].parts[0].text).toContain('NASA release');
        expect(search.contents[0].parts[0].text).not.toContain('Find a recent primary source');
        expect(retry).toEqual(continuation);
        expect(retry.messages.at(-2)).toMatchObject({
            role: 'assistant', tool_calls: [{
                id: 'opaque-signed-id', function: { name: 'search_web', arguments: '{"query": "NASA release"}' },
            }],
        });
        expect(retry.messages.at(-1)).toMatchObject({ role: 'tool', tool_call_id: 'opaque-signed-id' });
        expect(JSON.parse(retry.messages.at(-1).content)).toEqual({
            query: 'NASA release', summary: 'Official notice', sources: [{ title: 'NASA', url: 'https://www.nasa.gov/news/' }],
        });
        expect(chat.messages.at(-1)).toMatchObject({ content: 'Grounded answer', searchContinuationPending: false });
    } finally {
        fetchMock.mockRestore();
        errors.mockRestore();
    }
});

describe('real HTTP streaming transport', () => {
    it('sends configured credentials/model and preserves fragmented Unicode and final frames', async () => {
        const manager = { updateLastMessage: vi.fn() },
            update = vi.fn();
        const { processStream } = await callAPI(
            {
                apiConfig: {
                    baseUrl: url,
                    apiKey: 'local-test-only',
                    modelName: 'test-model',
                    advancedSettings: { systemPrompt: 'Reply in {{userLanguage}}' },
                },
                messages: [{ role: 'user', content: 'ping', reasoning_content: 'do not send' }],
                userLanguage: 'zh-CN',
                promptFragments: [{ pluginId: 'test', placement: 'system.append', content: 'extra' }],
            },
            manager,
            'chat-a',
            update
        );
        const result = await processStream();
        expect(received.path).toBe('/v1/chat/completions');
        expect(received.auth).toBe('Bearer local-test-only');
        expect(received.body.model).toBe('test-model');
        expect(received.body.stream).toBe(true);
        expect(received.body.messages[0].content).toBe('Reply in zh-CN\n\nextra');
        expect(received.body.messages.at(-1)).toEqual({ role: 'user', content: 'ping' });
        expect(result).toEqual({ content: '你好 🌏完成', reasoning_content: '思考' });
        expect(update).toHaveBeenLastCalledWith('chat-a', result);
    });

    it('sends document text beyond previous client limits unchanged to the configured API', async () => {
        const text = '完整文档内容 '.repeat(30_000);
        const { processStream } = await callAPI(
            {
                apiConfig: { baseUrl: url, apiKey: 'local-test-only', modelName: 'test-model' },
                messages: [{ role: 'user', content: text, textFiles: [{ id: 'pdf', name: 'paper.pdf',
                    originalPdf: 'data:application/pdf;base64,JVBERg==', textLength: text.length }] }],
                userLanguage: 'zh-CN',
            },
            { updateLastMessage: vi.fn() },
            'chat-large-document',
            vi.fn()
        );
        await processStream();
        const sent = received.body.messages.at(-1).content;
        expect(sent.length).toBe(text.length);
        expect(sent === text).toBe(true);
        expect(received.body.messages.at(-1)).toEqual({ role: 'user', content: text });
    });

    it('sends webpage bodies with the latest question even when history already has a system message', async () => {
        const pages = [
            { title: '帖子', url: 'https://example.org/post', content: '网页正文\n\n> 引用内容「甲」', isCurrent: true },
            { title: '白皮书', url: 'https://example.org/paper.pdf', content: 'Second source, with "quotes".', isCurrent: false },
        ];
        const messages = [
            { role: 'system', content: 'System instructions stay unchanged.' },
            { role: 'user', content: 'Earlier question' },
            { role: 'assistant', content: 'Earlier answer' },
            { role: 'user', content: '结合你的知识，评价一下这个观点' },
        ];
        const beforeRequest = vi.fn();
        const { processStream } = await callAPI({
            apiConfig: { baseUrl: url, apiKey: 'local-test-only', modelName: 'test-model' },
            messages, webpageInfo: { pages: [...pages, { title: 'Empty', content: '   ' }] },
        }, undefined, undefined, undefined, { lifecycle: { beforeRequest } });
        await processStream();
        const sent = received.body.messages;
        expect(sent.slice(0, -1)).toEqual(messages.slice(0, -1));
        const [attachment, question] = sent.at(-1).content.split('\n\nwebpage_attachment_question:\n');
        expect(JSON.parse(attachment.slice(attachment.indexOf('\n') + 1))).toEqual(pages);
        expect(question).toBe('结合你的知识，评价一下这个观点');
        expect(messages.at(-1).content).toBe(question);
        expect(beforeRequest.mock.calls[0][0].requestBody.messages).toEqual(sent);
    });

    it.each([false, true])('retains real image attachments and treats page Markdown as text (with question: %s)', async (withQuestion) => {
        const imageUrl = 'data:image/png;base64,QUJD';
        const pageContent = '网页里的标记：![not a user image](data:image/png;base64,REVG)';
        const user = { role: 'user', content: (withQuestion ? 'Compare: ' : '') + `![image](${imageUrl})` };
        const { processStream } = await callAPI({
            apiConfig: { baseUrl: url, apiKey: 'local-test-only', modelName: 'test-model' },
            messages: [user], webpageInfo: { pages: [{ title: 'Post', url: 'https://example.org/post', content: pageContent }] },
        });
        await processStream();
        expect(received.body.messages).toHaveLength(1);
        const [text, image] = received.body.messages[0].content;
        expect(received.body.messages[0].content).toHaveLength(2);
        expect(text).toMatchObject({ type: 'text', text: expect.stringContaining(pageContent) });
        if (withQuestion) expect(text.text).toMatch(/Compare: $/);
        expect(image).toEqual({ type: 'image_url', image_url: { url: imageUrl } });
    });
});

 it.each(['data: [DONE]\n\n', 'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n'])(
    'settles on %s even when the HTTP connection stays open', async (end) => {
        const cancel = vi.fn(() => new Promise(() => {}));
        const body = new ReadableStream({ start(controller) {
            controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"finished"}}]}\n\n' + end));
        }, cancel });
        const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(body));
        try {
            const {processStream} = await callAPI({apiConfig:{baseUrl:url,apiKey:'test',modelName:'test'},messages:[]},
                {updateLastMessage:vi.fn()},'a',vi.fn());
            let result;
            void processStream().then(value => result = value);
            await vi.waitFor(() => expect(result?.content).toBe('finished'), {timeout:500});
            expect(cancel).toHaveBeenCalled();
        } finally { fetchMock.mockRestore(); }
    });
