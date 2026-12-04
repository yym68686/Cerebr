import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { ComposerFiles, TextFiles } from '../src/app/components/ComposerFiles.jsx';
import { useComposerDraft } from '../src/app/hooks/useComposerDraft.js';
import { createEditorController } from '../src/runtime/input/editor-controller.js';
import { addFilesToDraft } from '../src/runtime/input/file-drop.js';
import { setDraftFiles, splitTextFileMessage } from '../src/runtime/input/draft-files.js';
import { composeDraftMessage } from '../src/runtime/input/draft-message.js';
import { splitQuotedMessage } from '../src/runtime/input/draft-quotes.js';
import { setMessageInputContent } from '../src/runtime/input/native-editor.js';
import { serializeDraftSnapshot } from '../src/runtime/input/draft-snapshot.js';
import { hasPendingFileImports } from '../src/runtime/input/file-import-state.js';
import { DOCX_MIME } from '../src/runtime/input/docx-limits.js';
import { PPTX_MIME } from '../src/runtime/input/pptx-limits.js';
import { EPUB_MIME } from '../src/runtime/input/epub-limits.js';
import { uiStore } from '../src/app/state/ui-store.js';
let host, root, input, editor;
beforeEach(async () => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ measureText: () => ({width: 1}) });
    host = document.createElement('div'); document.body.append(host); root = createRoot(host);
    function Composer() {
        const ref = useRef(null), row = useRef(null);
        const draft = useComposerDraft(ref, row);
        return <div data-composer data-expanded={draft.expanded} data-empty={draft.empty}>
            <ComposerFiles files={draft.textFiles} pending={draft.pendingFiles} inputRef={ref} />
            <div data-composer-attachments />
            <div ref={row}><div className="message-input-shell"><div ref={ref} contentEditable suppressContentEditableWarning /></div></div>
        </div>;
    }
    await act(async () => root.render(<Composer />));
    input = host.querySelector('[contenteditable]'); editor = createEditorController({messageInput: input});
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 45)); });

it('keeps TXT out of editable DOM, expands even for file-only drafts, and collapses on removal', async () => {
    const text = '<script>literal</script>\n'.repeat(40000);
    await act(async () => addFilesToDraft(input, [new File([text], 'large.txt', {type:'text/plain'})]));
    await settle();
    expect(input.textContent).toBe('');
    expect(input.childNodes).toHaveLength(0);
    expect(host.querySelector('[data-composer]').dataset.expanded).toBe('true');
    expect(host.querySelector('[data-composer]').dataset.empty).toBe('false');
    expect(host.textContent).toContain('large.txt');
    expect(host.textContent.length).toBeLessThan(100);
    expect(structuredClone(serializeDraftSnapshot(editor.getDraftSnapshot())).textFiles[0].text).toBe(text);
    await act(async () => host.querySelector('.text-file-remove').click());
    await settle();
    expect(editor.hasDraft()).toBe(false);
    expect(host.querySelector('[data-composer]').dataset.expanded).toBe('false');
});

it('round-trips file contents, quote, images and question through storage, send and message chips', async () => {
    const files = [
        { id: 'f1', name: 'notes.txt', text: 'first\n---\n\nlast', size: 18 },
        { id: 'f2', name: 'empty.txt', text: '', size: 0 },
    ];
    setMessageInputContent(
        input,
        [
            { type: 'text', text: 'Question' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,AQ==' } },
        ],
        {},
        ['Quote'],
        files
    );
    const draft = editor.getDraftSnapshot();
    const stored = structuredClone({ content: draft.text, quotes: draft.quotes, textFiles: draft.textFiles });
    editor.clear();
    setMessageInputContent(input, stored.content, {}, stored.quotes, stored.textFiles);
    expect(editor.getDraftSnapshot().textFiles).toEqual(files);
    const message = composeDraftMessage(draft);
    expect(message.content[0].text).toContain(files[0].text);
    expect(JSON.stringify(message.textFiles)).not.toContain('first');
    const attached = splitTextFileMessage(structuredClone(message));
    expect(attached.files).toEqual(files);
    expect(splitQuotedMessage({ ...message, content: attached.content })).toMatchObject({
        quotes: ['Quote'],
        content: [
            { type: 'text', text: 'Question' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,AQ==' } },
        ],
    });
    await act(async () => root.render(<TextFiles files={attached.files} />));
    expect(host.textContent).toContain('notes.txt');
    expect(host.textContent).not.toContain('first');
    expect(splitTextFileMessage({ ...message, content: 'Plugin rewrote the message' })).toEqual({
        content: 'Plugin rewrote the message',
        files: [],
    });
});

it('discards delayed TXT reads after navigation rather than attaching to the next chat', async () => {
    let reader;
    vi.stubGlobal('FileReader', class { constructor() {reader=this;} readAsText() {} });
    const importing = addFilesToDraft(input, [new File(['old'], 'old.txt')]);
    editor.setDraft('New chat');
    reader.result='old'; reader.onload();
    await importing;
    expect(editor.getDraftSnapshot().textFiles).toEqual([]);
    expect(editor.getDraft()).toBe('New chat');
});

function mockWorker() {
    const workers = [];
    vi.stubGlobal('Worker', class {
        constructor() { workers.push(this); }
        postMessage() {}
        terminate = vi.fn();
    });
    return workers;
}

it.each([
    ['report.DOCX', DOCX_MIME, 'report.DOCX'],
    ['Slides.PPTX', '', 'Slides.PPTX'],
    ['Slides', PPTX_MIME, 'Slides.pptx'],
    ['Book.EPUB', '', 'Book.EPUB'],
    ['Book', EPUB_MIME, 'Book.epub'],
    ['Local.HTML', 'text/plain', 'Local.HTML'],
    ['Local', 'text/html', 'Local.html'],
])('imports %s via a worker, previews literal text without executing markup, and downloads Markdown', async (name, type, expectedName) => {
    const workers = mockWorker();
    const file = new File(['zip'], name, { type });
    const text = '# Report\n\n<script>literal</script>\n\n| A | B |\n| --- | --- |\n| 1 | 2 |';
    const importing = addFilesToDraft(input, [file]);
    expect(hasPendingFileImports(input)).toBe(true);
    await settle();
    expect(host.querySelector('[role=status]')).not.toBeNull();
    await act(async () => { workers[0].onmessage({ data: { text } }); await importing; });
    await settle();
    expect(hasPendingFileImports(input)).toBe(false);
    expect(input.textContent).toBe('');
    expect(editor.getDraftSnapshot().textFiles[0]).toMatchObject({ name: expectedName, text });
    const message = composeDraftMessage(editor.getDraftSnapshot());
    expect(splitTextFileMessage(structuredClone(message)).files[0].text).toBe(text);
    expect(message.content).toContain(text);
    await act(async () => host.querySelector('.text-file-label').click());
    const dialog = document.querySelector('dialog');
    expect(dialog.querySelector('pre').textContent).toBe(text);
    expect(dialog.querySelector('script')).toBeNull();
    // No format-limitation banners in the composer or preview.
    expect(dialog.querySelector('p')).toBeNull();
    vi.stubGlobal('URL', class extends URL { static createObjectURL = vi.fn(() => 'blob:test'); static revokeObjectURL = vi.fn(); });
    const clicked = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function () {
        expect(this.download).toBe(expectedName + '.md');
    });
    await act(async () => dialog.querySelector(':scope > button').click());
    expect(clicked).toHaveBeenCalledOnce();
    await act(async () => dialog.dispatchEvent(new KeyboardEvent('keydown', {key:'Escape',bubbles:true,cancelable:true})));
    expect(document.querySelector('dialog')).toBeNull();
});

it.each([
    ['Report', 'text/csv', 'Report.csv', '.txt'],
    ['Book.XLSX', '', 'Book.XLSX', '.txt'],
    ['Notes.md', '', 'Notes.md', ''],
    ['Transcript.vtt', '', 'Transcript.vtt', '.txt'],
])('previews and downloads the extracted attachment %s without changing the question', async (name, type, expected, suffix) => {
    const workers = mockWorker();
    editor.setDraft('Check this');
    await settle();
    const importing = addFilesToDraft(input, [new File(['data'], name, { type })]);
    await settle();
    await act(async () => {
        workers[0].onmessage({ data: { text: 'Imported content' } });
        await importing;
    });
    await settle();
    expect(editor.getDraft()).toBe('Check this');
    await act(async () => host.querySelector('.text-file-label').click());
    const dialog = document.querySelector('dialog');
    expect(dialog.getAttribute('aria-label')).toBe(expected);
    expect(dialog.querySelector('pre').textContent).toBe('Imported content');
    vi.stubGlobal('URL', class extends URL { static createObjectURL = vi.fn(() => 'blob:test'); static revokeObjectURL = vi.fn(); });
    const clicked = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function () {
        expect(this.download).toBe(expected + suffix);
    });
    await act(async () => dialog.querySelector(':scope > button').click());
    expect(clicked).toHaveBeenCalledOnce();
});

it('shows all queued files while reading, allows typing, and cancels individual imports', async () => {
    const workers = mockWorker();
    let importing;
    await act(async () => {
        importing = addFilesToDraft(input, [new File(['zip'], 'first.docx'), new File(['zip'], 'second.docx')]);
    });
    await settle();
    expect([...host.querySelectorAll('.is-loading')].map(chip => chip.textContent)).toEqual(['first.docx', 'second.docx']);
    expect(host.querySelectorAll('.attachment-loading-spinner')).toHaveLength(2);
    expect(host.querySelector('[data-composer]').dataset.expanded).toBe('true');
    editor.insertText('Question typed while reading');
    await act(async () => host.querySelector('.is-loading .text-file-remove').click());
    expect(workers[0].terminate).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(input);
    await vi.waitFor(() => expect(workers).toHaveLength(2));
    await act(async () => { workers[1].onmessage({ data: { text: 'Second document' } }); await importing; });
    await settle();
    expect(host.querySelector('.is-loading')).toBeNull();
    expect(editor.getDraft()).toBe('Question typed while reading');
    expect(editor.getDraftSnapshot().textFiles.map(file => file.name)).toEqual(['second.docx']);
    expect(hasPendingFileImports(input)).toBe(false);
});

it('shows loading images above an editable composer and replaces the placeholder after reading', async () => {
    let reader;
    vi.stubGlobal('FileReader', class {
        constructor() { reader = this; }
        readAsDataURL() {}
        abort = vi.fn();
    });
    let importing;
    await act(async () => { importing = addFilesToDraft(input, [new File(['image'], 'photo.png', { type: 'image/png' })]); });
    await settle();
    expect(host.querySelector('.is-loading').textContent).toBe('photo.png');
    expect(host.querySelector('.is-loading').compareDocumentPosition(input) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    editor.insertText('Describe this');
    await act(async () => { reader.result = 'data:image/png;base64,AQ=='; reader.onload(); await importing; });
    await settle();
    expect(host.querySelector('.is-loading')).toBeNull();
    expect(editor.getDraft()).toBe('Describe this');
    expect(editor.getDraftSnapshot().imageTags[0].dataset.image).toBe('data:image/png;base64,AQ==');
});

it('cancels stale DOCX imports on draft replacement without locking the next chat', async () => {
    const workers = mockWorker();
    const old = addFilesToDraft(input, [new File(['zip'], 'old.docx')]);
    editor.setDraft('Next chat');
    expect(workers[0].terminate).toHaveBeenCalledOnce();
    expect(hasPendingFileImports(input)).toBe(false);
    const next = addFilesToDraft(input, [new File(['zip'], 'next.docx')]);
    await old;
    expect(hasPendingFileImports(input)).toBe(true);
    await act(async () => { workers[1].onmessage({ data: { text: 'New document' } }); await next; });
    expect(editor.getDraftSnapshot().textFiles.map(file => file.name)).toEqual(['next.docx']);
    expect(editor.getDraft()).toBe('Next chat');
    expect(hasPendingFileImports(input)).toBe(false);
});

it.each([
    ['paper.PDF', 'application/pdf', 'paper.PDF'],
    ['document', 'application/pdf', 'document.pdf'],
    ['no-mime.pdf', '', 'no-mime.pdf'],
])('imports PDF %s, retains the original across draft/message round trips and opens the side preview', async (name, type, savedName) => {
    const workers = mockWorker();
    const text = 'First page\n<script>literal text</script>\n\n第二页';
    editor.setDraft('Summarize this');
    const importing = addFilesToDraft(input, [new File(['%PDF-1.7'], name, {type})]);
    expect(hasPendingFileImports(input)).toBe(true);
    await act(async () => {
        workers[0].onmessage({data:{type:'cerebr:pdf-result',text}});
        await importing;
    });
    await settle();
    expect(editor.getDraft()).toBe('Summarize this');
    const stored = structuredClone(serializeDraftSnapshot(editor.getDraftSnapshot()));
    expect(stored.textFiles[0]).toMatchObject({name:savedName,text});
    editor.clear();
    setMessageInputContent(input, stored.content, {}, stored.quotes, stored.textFiles);
    const message = composeDraftMessage(editor.getDraftSnapshot());
    const parsed = splitTextFileMessage(structuredClone(message));
    expect(parsed.files[0]).toMatchObject({name:savedName,text});
    expect(parsed.files[0].originalPdf).toBe('data:application/pdf;base64,JVBERi0xLjc=');
    expect(message.content).toContain(text);
    expect(JSON.stringify(message.textFiles)).not.toContain('First page');
    await act(async () => root.render(<TextFiles files={parsed.files} />));
    await act(async () => host.querySelector('.text-file-label').click());
    expect(document.querySelector('dialog')).toBeNull();
    expect(uiStore.getSnapshot().pdf).toMatchObject(parsed.files[0]);
    expect(message.content).not.toContain('data:application/pdf');
    expect(host.querySelector('script')).toBeNull();
});

it('cancels PDF parsing on navigation and allows the next chat to import another PDF', async () => {
    const workers = mockWorker();
    const old = addFilesToDraft(input, [new File(['%PDF'], 'old.pdf')]);
    editor.setDraft('Next chat');
    expect(workers[0].terminate).toHaveBeenCalledOnce();
    expect(hasPendingFileImports(input)).toBe(false);
    const next = addFilesToDraft(input, [new File(['%PDF'], 'next.pdf')]);
    workers[0].onmessage({data:{type:'cerebr:pdf-result',text:'Stale PDF'}});
    await old;
    expect(hasPendingFileImports(input)).toBe(true);
    await act(async () => { workers[1].onmessage({data:{type:'cerebr:pdf-result',text:'New PDF'}}); await next; });
    expect(editor.getDraftSnapshot().textFiles.map(file => file.name)).toEqual(['next.pdf']);
    expect(editor.getDraft()).toBe('Next chat');
    expect(hasPendingFileImports(input)).toBe(false);
});

it('preserves existing attachments and unlocks sending after PDF parsing fails', async () => {
    const workers = mockWorker();
    setDraftFiles(input, [{name:'existing.txt',text:'Keep me',size:7}]);
    const rejected = expect(addFilesToDraft(input, [new File(['%PDF'], 'locked.pdf')])).rejects.toThrow();
    workers[0].onmessage({data:{type:'cerebr:pdf-result',error:'pdf_password'}});
    await rejected;
    expect(editor.getDraftSnapshot().textFiles.map(file => file.name)).toEqual(['existing.txt']);
    expect(hasPendingFileImports(input)).toBe(false);
});

it('cancels the original PDF read on navigation and ignores a late FileReader result', async () => {
    const workers = mockWorker();
    let reader;
    vi.stubGlobal('FileReader', class {
        constructor() { reader = this; }
        readAsDataURL() {}
        abort = vi.fn();
    });
    const importing = addFilesToDraft(input, [new File(['%PDF'], 'old.pdf')]);
    await act(async () => workers[0].onmessage({ data: { type: 'cerebr:pdf-result', text: 'Old PDF' } }));
    expect(reader).toBeTruthy();
    editor.setDraft('Next chat');
    await importing;
    reader.result = 'data:application/pdf;base64,JVBERg=='; reader.onload();
    expect(reader.abort).toHaveBeenCalledOnce();
    expect(editor.getDraftSnapshot().textFiles).toEqual([]);
    expect(editor.getDraft()).toBe('Next chat');
    expect(hasPendingFileImports(input)).toBe(false);
});

it('does not retain external URLs or markup as original PDF data', () => {
    for (const originalPdf of ['https://private.example/document.pdf', 'javascript:alert(1)', '<script>bad</script>']) {
        setDraftFiles(input, [{ name: 'paper.pdf', text: 'Document', originalPdf }]);
        expect(editor.getDraftSnapshot().textFiles[0].originalPdf).toBeUndefined();
    }
});

it.each(['more.pdf', 'more.docx', 'more.pptx', 'more.epub', 'more.txt'])('keeps full text when adding %s beyond the previous single-file and combined character limits', async (name) => {
    const workers = mockWorker();
    const existing = [
        { name: 'existing.pdf', text: 'Existing PDF text '.repeat(12_000), size: 100 },
        { name: 'existing.docx', text: 'Existing DOCX text '.repeat(10_000), size: 100 },
    ];
    const added = 'Additional document text '.repeat(12_000);
    editor.setDraft('Summarize');
    setDraftFiles(input, existing);
    const importing = addFilesToDraft(input, [new File([added], name)]);
    await act(async () => {
        if (name.endsWith('.pdf')) workers[0].onmessage({ data: { type: 'cerebr:pdf-result', text: added } });
        if (/\.(docx|pptx|epub)$/.test(name)) workers[0].onmessage({ data: { text: added } });
        await importing;
    });
    const snapshot = editor.getDraftSnapshot();
    const expected = [...existing, { name, text: added }];
    expect(snapshot.textFiles).toMatchObject(expected);
    const stored = structuredClone(serializeDraftSnapshot(snapshot));
    expect(stored.textFiles).toMatchObject(expected);
    const message = composeDraftMessage(snapshot);
    expect(splitTextFileMessage(structuredClone(message))).toMatchObject({ files: expected, content: 'Summarize' });
    expect(hasPendingFileImports(input)).toBe(false);
});
