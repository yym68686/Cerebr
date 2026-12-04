import { DomHandler, Parser } from 'htmlparser2';
import { EXTRA_OUTPUT_LIMIT } from './extra-attachment-formats.js';

const invalid = () => {
    throw new Error('attachment_invalid');
};
const tooComplex = () => {
    throw new Error('attachment_too_complex');
};
const empty = () => {
    throw new Error('attachment_empty');
};

function decode(buffer, html) {
    const bytes = new Uint8Array(buffer);
    const [first, second, third] = bytes.subarray(0, 3);
    const read = (encoding) => new TextDecoder(encoding, { fatal: true }).decode(bytes);
    if (first === 0xff && second === 0xfe) return read('utf-16le');
    if (first === 0xfe && second === 0xff) return read('utf-16be');
    if (first === 0xef && second === 0xbb && third === 0xbf) return read('utf-8');
    if (html) {
        const prefix = new TextDecoder().decode(bytes.subarray(0, 1024));
        const charset = prefix.match(/<meta\b[^>]*\bcharset\s*=\s*["']?\s*([\w-]+)/i)?.[1];
        if (charset) return read(charset);
    }
    for (const encoding of ['utf-8', 'gb18030', 'windows-1252']) {
        try {
            return read(encoding);
        } catch {
            /* Try the next legacy encoding. */
        }
    }
    invalid();
}

function delimitedRows(text, delimiter, emit, stopAfter = Infinity) {
    let row = [],
        start = 0,
        count = 0;
    for (let pos = 0; pos < text.length;) {
        const quoted = text[pos] === '"';
        if (quoted) {
            const end = pos + 1;
            pos = end;
            while ((pos = text.indexOf('"', pos)) >= 0 && text[pos + 1] === '"') pos += 2;
            if (pos < 0) invalid();
            row.push(text.slice(end, pos++).replaceAll('""', '"'));
            if (pos < text.length && ![delimiter, '\n'].includes(text[pos])) invalid();
        } else {
            while (pos < text.length && text[pos] !== delimiter && text[pos] !== '\n') pos++;
            row.push(text.slice(start, pos));
        }
        if (text[pos] === delimiter) {
            if (row.length >= 16_384) tooComplex();
            start = ++pos;
            if (pos < text.length) continue;
            row.push('');
        } else pos++;
        emit(row);
        if (++count >= stopAfter) return;
        row = [];
        start = pos;
    }
}

function delimiterScore(text, delimiter) {
    const widths = [];
    try {
        delimitedRows(text, delimiter, (row) => widths.push(row.length), 12);
    } catch {
        return 0;
    }
    return widths[0] > 1 && widths.every((width) => width === widths[0] || width === 1)
        ? widths.filter((width) => width === widths[0]).length
        : 0;
}

export function extractDelimitedText(text, format) {
    let delimiter = format === 'tsv' ? '\t' : ',';
    const directive = format === 'csv' && text.match(/^sep=([,;\t])\n/i);
    if (directive) {
        delimiter = directive[1];
        text = text.slice(directive[0].length);
    } else if (format === 'csv' && delimiterScore(text, ';') > delimiterScore(text, ',')) {
        delimiter = ';';
    }
    const rows = [
        'Rows below are numbered from 1 and fields are listed in original column order. Row 1 may be a header.',
    ];
    let length = rows[0].length;
    let populated = false;
    delimitedRows(text, delimiter, (values) => {
        populated ||= values.some((value) => value.trim());
        const line = 'Row ' + rows.length + ': ' + JSON.stringify(values);
        length += line.length + 1;
        if (length > EXTRA_OUTPUT_LIMIT || rows.length > 1_048_576) tooComplex();
        rows.push(line);
    });
    if (!populated) empty();
    return rows.join('\n');
}

const hiddenTags = new Set(['script', 'style', 'template', 'iframe', 'object', 'svg', 'noscript']);
const blocks = new Set([
    'article',
    'aside',
    'blockquote',
    'dd',
    'div',
    'dt',
    'figcaption',
    'header',
    'footer',
    'main',
    'p',
    'section',
]);
const hidden = (node) => hiddenTags.has(node.name) || Object.hasOwn(node.attribs ?? {}, 'hidden');
function plain(node) {
    if (node.type === 'text') return node.data;
    if (hidden(node) || node.name === 'img') return '';
    if (node.name === 'br') return '\n';
    return (node.children ?? []).map(plain).join('');
}
const tidy = (value) => value.replace(/\s+/g, ' ').trim();
const tick = String.fromCharCode(96);
function codeFence(value, minimum) {
    let length = minimum;
    for (const run of value.matchAll(/\x60+/g)) length = Math.max(length, run[0].length + 1);
    return tick.repeat(length);
}
function tableText(node) {
    const rows = [];
    function collect(group) {
        for (const row of group.children ?? []) {
            if (hidden(row)) continue;
            if (['thead', 'tbody', 'tfoot'].includes(row.name)) collect(row);
            if (row.name !== 'tr') continue;
            const cells = row.children.filter((cell) => ['th', 'td'].includes(cell.name) && !hidden(cell));
            if (cells.length)
                rows.push(
                    cells.map((cell) => {
                        const span = ['rowspan', 'colspan']
                            .filter(
                                (name) =>
                                    /^\d+$/.test(cell.attribs?.[name]) && Number(cell.attribs[name]) !== 1
                            )
                            .map((name) => name + '=' + cell.attribs[name]);
                        return (
                            tidy(plain(cell)).replaceAll('|', '\\|') +
                            (span.length ? ' (' + span.join(', ') + ')' : '')
                        );
                    })
                );
        }
    }
    collect(node);
    const caption = node.children.find((child) => child.name === 'caption' && !hidden(child));
    const title = caption ? tidy(plain(caption)) + '\n\n' : '';
    if (!rows.length) return title;
    const width = rows.reduce((max, row) => Math.max(max, row.length), 0);
    // Pad only the heading/rule. Expanding every ragged row could multiply the output.
    const line = (row) => '| ' + row.join(' | ') + ' |';
    const first = [...rows[0], ...Array(width - rows[0].length).fill('')];
    return title + [line(first), line(Array(width).fill('---')), ...rows.slice(1).map(line)].join('\n');
}

function parseHtml(text) {
    const handler = new DomHandler();
    const parser = new Parser(handler, { recognizeSelfClosing: true });
    const open = handler.onopentag.bind(handler);
    let count = 0;
    handler.onopentag = (...args) => {
        if (++count > 250_000 || handler.tagStack.length > 128) tooComplex();
        open(...args);
    };
    parser.end(text);
    return handler.root;
}

export function extractHtmlText(text) {
    const root = parseHtml(text);
    const html = root.children.find((node) => node.name === 'html');
    const children = (html ?? root).children;
    const body = children.find((node) => node.name === 'body');
    const head = children.find((node) => node.name === 'head');
    const titleNode = (head?.children ?? children).find((node) => node.name === 'title');
    const title = titleNode && tidy(plain(titleNode));
    const segments = [];
    let prose = [];
    const flush = () => {
        const value = prose
            .join('')
            .replace(/[ \t]+\n/g, '\n')
            .replace(/\n[ \t]+/g, '\n')
            .replace(/\n{3,}/g, '\n\n')
            .trim();
        if (value) segments.push(value);
        prose = [];
    };
    const visit = (node) => {
        if (hidden(node) || ['img', 'head', 'title'].includes(node.name)) return;
        if (node.type === 'text') {
            prose.push(node.data.replace(/\s+/g, ' '));
            return;
        }
        if (node.name === 'table' || node.name === 'pre') {
            flush();
            const value = node.name === 'table' ? tableText(node) : plain(node).replace(/\n$/, '');
            if (value.trim()) {
                const fence = node.name === 'pre' ? codeFence(value, 3) : '';
                segments.push(fence ? [fence, value, fence].join('\n') : value.trim());
            }
            return;
        }
        if (node.name === 'code') {
            const value = tidy(plain(node)),
                fence = codeFence(value, 1);
            if (value) prose.push(fence + ' ' + value + ' ' + fence);
            return;
        }
        const heading = /^h([1-6])$/.exec(node.name);
        if (heading) {
            const value = tidy(plain(node));
            if (value) prose.push('\n\n' + '#'.repeat(Number(heading[1])) + ' ' + value + '\n\n');
            return;
        }
        if (blocks.has(node.name) || node.name === 'ul' || node.name === 'ol') prose.push('\n\n');
        if (node.name === 'li') prose.push('\n- ');
        if (node.name === 'br') prose.push('\n');
        for (const child of node.children ?? []) visit(child);
        if (blocks.has(node.name) || node.name === 'ul' || node.name === 'ol') prose.push('\n\n');
    };
    for (const node of body ? [body] : children) visit(node);
    flush();
    if (title && !segments[0]?.startsWith('# ' + title + '\n') && segments[0] !== '# ' + title)
        segments.unshift('# ' + title);
    return segments.join('\n\n');
}

const clock = /^(?:(\d{1,6}):)?([0-5]\d):([0-5]\d)[.,](\d{3})$/;
const assClock = /^(\d+):([0-5]\d):([0-5]\d)\.(\d{2})$/;
function timestamp(value, ass = false) {
    const match = (ass ? assClock : clock).exec(value);
    if (!match) invalid();
    return (
        (match[1] || '00').padStart(2, '0') + ':' + match[2] + ':' + match[3] + '.' + match[4].padEnd(3, '0')
    );
}
function subtitleBody(value) {
    return plain(parseHtml(value.replace(/<v[ \t]+([^>\n]+)>/gi, '$1: ').replace(/<\d[\d:.]+>/g, ''))).trim();
}

function assText(value) {
    let drawing = false,
        offset = 0;
    const chunks = [];
    for (const match of value.matchAll(/\{[^{}\n]*\}/g)) {
        if (!drawing) chunks.push(value.slice(offset, match.index));
        for (const mode of match[0].matchAll(/\\p(\d+)/gi)) drawing = Number(mode[1]) !== 0;
        offset = match.index + match[0].length;
    }
    if (!drawing) chunks.push(value.slice(offset));
    return chunks
        .join('')
        .replace(/\\[Nn]/g, '\n')
        .replace(/\\h/g, ' ')
        .trim();
}

function subtitleText(text, format) {
    const cues = [];
    let length = 0;
    const add = (start, end, content, speaker = '') => {
        const begin = timestamp(start, format === 'ass'),
            finish = timestamp(end, format === 'ass');
        if (!content) return;
        const cue = '[' + begin + ' → ' + finish + '] ' + (speaker ? speaker + ': ' : '') + content;
        length += cue.length + 2;
        if (length > EXTRA_OUTPUT_LIMIT) tooComplex();
        cues.push(cue);
    };
    if (format === 'ass') {
        let events = false;
        let fields;
        for (const line of text.split('\n')) {
            if (/^\s*\[/.test(line)) {
                events = /^\s*\[events\]\s*$/i.test(line);
                if (events) fields = undefined;
            }
            if (!events) continue;
            const layout = line.match(/^\s*Format:\s*(.*)/i);
            if (layout) fields = layout[1].split(',').map((field) => field.trim().toLowerCase());
            const dialogue = line.match(/^\s*Dialogue:\s*(.*)/i);
            if (!dialogue) continue;
            if (!fields?.includes('start') || !fields.includes('end') || fields.at(-1) !== 'text') invalid();
            const parts = [];
            let offset = 0;
            for (let i = 1; i < fields.length; i++) {
                const comma = dialogue[1].indexOf(',', offset);
                if (comma < 0) invalid();
                parts.push(dialogue[1].slice(offset, comma).trim());
                offset = comma + 1;
            }
            const body = assText(dialogue[1].slice(offset));
            add(
                parts[fields.indexOf('start')],
                parts[fields.indexOf('end')],
                body,
                parts[fields.indexOf('name')]
            );
        }
    } else {
        if (format === 'vtt') {
            if (!/^WEBVTT(?:[ \t][^\n]*)?(?:\n|$)/.test(text)) invalid();
            const separator = /\n[ \t]*\n/.exec(text);
            text = separator ? text.slice(separator.index + separator[0].length) : '';
        }
        for (const block of text.split(/\n(?:[ \t]*\n)+/)) {
            const lines = block.trim().split('\n');
            if (!lines[0] || (format === 'vtt' && /^(?:NOTE(?:[ \t]|$)|STYLE$|REGION$)/.test(lines[0])))
                continue;
            const index = lines[0].includes('-->') ? 0 : 1;
            const timing = lines[index]?.trim().match(/^(\S+)[ \t]+-->[ \t]+(\S+)(?:[ \t].*)?$/);
            if (!timing) invalid();
            add(timing[1], timing[2], subtitleBody(lines.slice(index + 1).join('\n')));
        }
    }
    return cues.join('\n\n');
}

export function extractTextAttachment(buffer, format) {
    const html = format === 'html' || format === 'htm';
    const text = decode(buffer, html).replace(/\r\n?/g, '\n');
    if (text.includes('\0')) invalid();
    const extracted =
        format === 'csv' || format === 'tsv'
            ? extractDelimitedText(text, format)
            : html
              ? extractHtmlText(text)
              : ['srt', 'vtt', 'ass'].includes(format)
                ? subtitleText(text, format)
                : text;
    if (!extracted.trim()) empty();
    if (extracted.length > EXTRA_OUTPUT_LIMIT) tooComplex();
    return extracted;
}
