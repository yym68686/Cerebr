import React, { useEffect, useRef, useState } from 'react';
import { ChatBubble, NavArrowLeft, NavArrowRight, Search, Xmark } from 'iconoir-react';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Modal } from './Modal.jsx';
import './chat-history.css';

const roles = { user: '用户', assistant: '助手', system: '系统', tool: '工具', unknown: '其他消息' };
const date = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short', hour12: false });
const when = (value) => date.format(new Date(value));
const titleOf = (chat) => chat.title.trim() || '未命名对话';

// Never load remote resources or turn untrusted message markup into active links.
const components = {
    a: ({ children, href }) => <span title={href}>{children}</span>,
    img: ({ alt }) => <span className="muted">[图片{alt && ` · ${alt}`}]</span>,
};
// Unusually large or deeply nested Markdown should still be readable as plain text.
class Reply extends React.Component {
    state = { failed: false };
    static getDerivedStateFromError() {
        return { failed: true };
    }
    render() {
        const { content } = this.props;
        if (this.state.failed || content.length > 50000)
            return <div className="history-plain">{content}</div>;
        return (
            <Markdown remarkPlugins={[remarkGfm]} components={components}>
                {content}
            </Markdown>
        );
    }
}
const Message = React.memo(function Message({ message }) {
    const { content, images, reasoning, files, quotes, role, searches } = message;
    return (
        <article className={`history-message history-${role}`}>
            <div className="history-role">{roles[role]}</div>
            <div className="history-bubble">
                {files.map((file, i) => (
                    <details key={i}>
                        <summary>附件 · {file.name}</summary>
                        <div className="history-plain">{file.text}</div>
                    </details>
                ))}
                {quotes.map((quote, i) => (
                    <blockquote key={i} className="history-plain">
                        {quote}
                    </blockquote>
                ))}
                {images.map((src, i) =>
                    src ? (
                        <img key={i} src={src} alt={`图片 ${i + 1}`} loading="lazy" />
                    ) : (
                        <small key={i}>外部或不支持的图片未加载</small>
                    )
                )}
                {reasoning && (
                    <details>
                        <summary>思考过程</summary>
                        <div className="history-plain">{reasoning}</div>
                    </details>
                )}
                {searches.map((query, i) => (
                    <small key={i}>搜索 · {query}</small>
                ))}
                {content &&
                    (role === 'assistant' ? (
                        <Reply content={content} />
                    ) : (
                        <div className="history-plain">{content}</div>
                    ))}
                {!content &&
                    !reasoning &&
                    !files.length &&
                    !quotes.length &&
                    !images.length &&
                    !searches.length && <small>暂无可显示的内容</small>}
            </div>
        </article>
    );
});

function useHistoryRequest(request, path, params) {
    const [result, setResult] = useState({});
    const [attempt, setAttempt] = useState(0);
    const body = JSON.stringify(params);
    useEffect(() => {
        const controller = new AbortController();
        setResult({});
        request(path, { method: 'POST', body, signal: controller.signal })
            .then((data) => {
                if (!controller.signal.aborted) setResult({ data });
            })
            .catch((error) => {
                if (!controller.signal.aborted) setResult({ error: error.message });
            });
        return () => controller.abort();
    }, [path, body, attempt, request]);
    return { ...result, retry: () => setAttempt((n) => n + 1) };
}

function Pending({ error, retry }) {
    return (
        <div className="history-state">
            {error ? (
                <>
                    <span className="error" role="alert">
                        {error}
                    </span>
                    <button onClick={retry}>重试</button>
                </>
            ) : (
                <span role="status">正在加载…</span>
            )}
        </div>
    );
}

function Conversation({ request, path, chat, back }) {
    const result = useHistoryRequest(request, path + '/view', { chatId: chat.id });
    const [limit, setLimit] = useState(60);
    const { data } = result;
    const heading = useRef(null);
    useEffect(() => {
        heading.current.focus({ preventScroll: true });
    }, []);
    return (
        <div className="history-reader">
            <div className="history-heading">
                <button className="history-back" aria-label="返回对话列表" onClick={back}>
                    <NavArrowLeft />
                </button>
                <div>
                    <h3 ref={heading} tabIndex={0} title={titleOf(data ?? chat)}>
                        {titleOf(data ?? chat)}
                    </h3>
                    <small>
                        {data?.messages.length ?? chat.messages} 条消息 · 同步于{' '}
                        {when((data ?? chat).updatedAt)}
                    </small>
                </div>
            </div>
            {!data ? (
                <Pending {...result} />
            ) : !data.messages.length ? (
                <div className="history-state">这段对话中还没有消息</div>
            ) : (
                <div className="history-scroll" tabIndex={0} role="region" aria-label="聊天正文">
                    {data.messages.slice(0, limit).map((message, i) => (
                        <Message key={i} message={message} />
                    ))}
                    {data.messages.length > limit && (
                        <button className="history-more" onClick={() => setLimit((n) => n + 60)}>
                            继续显示消息（剩余 {data.messages.length - limit} 条）
                        </button>
                    )}
                </div>
            )}
        </div>
    );
}

function Conversations({ request, path, query, changePage, selected, select }) {
    const result = useHistoryRequest(request, path, query);
    const { data } = result;
    if (!data) return <Pending {...result} />;
    const pages = Math.ceil(data.total / data.pageSize);
    return (
        <>
            <div className="history-count">
                {query.search ? '搜索结果' : '全部对话'} · {data.total}
            </div>
            {data.chats.length ? (
                <div className="history-items">
                    {data.chats.map((chat) => (
                        <button
                            key={chat.id}
                            aria-current={chat.id === selected?.id}
                            onClick={() => select(chat)}
                        >
                            <span title={titleOf(chat)}>{titleOf(chat)}</span>
                            <small>
                                {chat.messages} 条消息 · {when(chat.updatedAt)}
                            </small>
                        </button>
                    ))}
                </div>
            ) : (
                <div className="history-state">
                    {query.page ? '本页已无对话' : query.search ? '未找到匹配的对话' : '暂无已同步的对话'}
                </div>
            )}
            {(pages > 1 || query.page > 0) && (
                <div className="history-pages">
                    <button
                        disabled={!query.page}
                        aria-label="上一页对话"
                        onClick={() => changePage(query.page - 1)}
                    >
                        <NavArrowLeft />
                    </button>
                    <span>
                        {query.page + 1} / {Math.max(pages, query.page + 1)}
                    </span>
                    <button
                        disabled={query.page + 1 >= pages}
                        aria-label="下一页对话"
                        onClick={() => changePage(query.page + 1)}
                    >
                        <NavArrowRight />
                    </button>
                </div>
            )}
        </>
    );
}

export function ChatHistory({ user, request, onClose }) {
    const [search, setSearch] = useState('');
    const [query, setQuery] = useState({ search: '', page: 0 });
    const [selected, select] = useState(null);
    const side = useRef(null);
    const path = `/admin/users/${user.id}/chats`;
    const apply = (search, page = 0) => {
        setQuery({ search: search.trim(), page });
        select(null);
    };
    const back = () => {
        const current = side.current.querySelector('[aria-current="true"]');
        select(null);
        requestAnimationFrame(() => current?.focus());
    };
    return (
        <Modal
            className={`history-modal${selected ? ' reading' : ''}`}
            onClose={onClose}
            closeOnBackdrop
            aria-labelledby="history-title"
        >
            <div className="history-bar">
                <ChatBubble />
                <h2 id="history-title">聊天记录</h2>
                <span title={user.username}>{user.username}</span>
                <small>只读 · 查看操作将被记录</small>
                <button onClick={onClose} aria-label="关闭聊天记录">
                    <Xmark />
                </button>
            </div>
            <div className="history-layout">
                <div className="history-side" ref={side}>
                    <form
                        onSubmit={(event) => {
                            event.preventDefault();
                            apply(search);
                        }}
                    >
                        <input
                            aria-label="搜索对话标题"
                            placeholder="搜索对话标题"
                            maxLength={200}
                            value={search}
                            onChange={(event) => setSearch(event.target.value)}
                        />
                        {(search || query.search) && (
                            <button
                                type="button"
                                aria-label="清空搜索"
                                onClick={() => {
                                    setSearch('');
                                    apply('');
                                }}
                            >
                                <Xmark />
                            </button>
                        )}
                        <button aria-label="搜索对话">
                            <Search />
                        </button>
                    </form>
                    <Conversations
                        key={JSON.stringify(query)}
                        {...{ request, path, query, selected, select }}
                        changePage={(page) => apply(query.search, page)}
                    />
                </div>
                {selected ? (
                    <Conversation key={selected.id} chat={selected} {...{ request, path, back }} />
                ) : (
                    <div className="history-state history-hint">
                        <ChatBubble />
                        选择一段对话查看消息
                    </div>
                )}
            </div>
        </Modal>
    );
}
