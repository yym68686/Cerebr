import { CHAT_PREFIX } from './protocol.js';

const pageSize = 40;
const list = (value) => (Array.isArray(value) ? value : []);
const text = (value) => (typeof value === 'string' ? value : '');
const inlineImage = /^data:image\/(?:png|jpeg|jpg|gif|webp|avif|bmp);base64,[a-z0-9+/\s]+=*$/i;

// Only project fields shown by the reader. Synced messages can also contain
// arbitrary plugin data, provider settings, original PDFs and request metadata.
function displayMessage(message) {
    const parts = list(message?.content);
    let content = Array.isArray(message?.content)
        ? parts
              .filter((part) => part?.type === 'text')
              .map((part) => text(part.text))
              .join('\n')
        : text(message?.content);
    const images = parts
        .filter((part) => part?.type === 'image_url')
        .map((part) => {
            const url = text(part.image_url?.url);
            return inlineImage.test(url) ? url : null;
        });

    // Match Cerebr's draft-files and draft-quotes encoding. Only remove a
    // prefix from the visible question when the saved metadata agrees.
    const files = [];
    for (const file of list(message?.textFiles)) {
        if (typeof file?.name !== 'string' || !Number.isSafeInteger(file.textLength) || file.textLength < 0)
            break;
        const header = `--- ${file.name} ---\n`,
            footer = '\n---\n\n';
        const end = header.length + file.textLength;
        if (!content.startsWith(header) || !content.startsWith(footer, end)) break;
        files.push({ name: file.name, text: content.slice(header.length, end) });
        content = content.slice(end + footer.length);
    }
    const quotes = list(message?.selectionQuotes)
        .map((item) => text(item).trim())
        .filter(Boolean);
    const prefix = quotes.map((quote) => quote.replace(/^/gm, '> ')).join('\n\n');
    const question = text(message?.selectionQuestion);
    if (prefix && content === [prefix, question].filter(Boolean).join('\n\n')) content = question;
    const searches = list(message?.searchRounds).flatMap((round) =>
        list(round?.searches)
            .map((search) => text(search?.query))
            .filter(Boolean)
    );
    const role = ['user', 'assistant', 'system', 'tool'].includes(message?.role) ? message.role : 'unknown';
    return { role, content, images, files, quotes, searches, reasoning: text(message?.reasoning_content) };
}

export function registerAdminChats(app, { database, admin, uuid, fail }) {
    const options = {
        preHandler: async (req) => {
            await admin(req);
            if (!uuid.test(req.params.id)) throw fail('用户 ID 无效。');
        },
    };
    async function audit(req, action) {
        const result = await database.query(
            `INSERT INTO audit_log(admin_id,user_id,username,action)
             SELECT $1,id,username,$3 FROM users WHERE id=$2`,
            [req.user.id, req.params.id, action]
        );
        if (!result.rowCount) throw fail('用户不存在。', 404);
    }

    // POST keeps private search terms and client-generated identifiers out of URL logs.
    app.post('/api/admin/users/:id/chats', options, async (req) => {
        const { page = 0, search = '' } = req.body ?? {};
        if (
            !Number.isSafeInteger(page) ||
            page < 0 ||
            page > 1000000 ||
            typeof search !== 'string' ||
            search.length > 200 ||
            search.includes('\0')
        )
            throw fail('查询条件无效。');
        const { rows } = await database.query(
            `SELECT key, left(sync_chat_title(body), 512) title, messages, updated_at, count(*) OVER()::int total
             FROM records WHERE user_id=$1 AND chats=1 AND NOT deleted AND starts_with(key,$2)
               AND ($3='' OR strpos(lower(sync_chat_title(body)),lower($3))>0)
             ORDER BY updated_at DESC, key LIMIT $4 OFFSET $5`,
            [req.params.id, CHAT_PREFIX, search.trim(), pageSize, page * pageSize]
        );
        await audit(req, 'chat_list');
        return {
            total: rows[0]?.total ?? 0,
            pageSize,
            chats: rows.map(({ key, title, messages, updated_at }) => ({
                id: key.slice(CHAT_PREFIX.length),
                title,
                messages,
                updatedAt: updated_at,
            })),
        };
    });
    app.post('/api/admin/users/:id/chats/view', options, async (req) => {
        const id = req.body?.chatId;
        if (typeof id !== 'string' || CHAT_PREFIX.length + id.length > 256 || id.includes('\0'))
            throw fail('对话 ID 无效。');
        const { rows } = await database.query(
            `SELECT body,updated_at FROM records WHERE user_id=$1 AND key=$2 AND chats=1 AND NOT deleted`,
            [req.params.id, CHAT_PREFIX + id]
        );
        const chat = rows[0]?.body.value;
        if (!chat || chat.id !== id || !Array.isArray(chat.messages)) throw fail('对话不存在或已删除。', 404);
        await audit(req, 'chat_view');
        return {
            title: text(chat.title),
            updatedAt: rows[0].updated_at,
            messages: chat.messages.map(displayMessage),
        };
    });
}
