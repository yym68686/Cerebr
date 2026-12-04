import { Parser } from 'htmlparser2';
import { SaxesParser } from 'saxes';
import { readOfficeParts } from './office-archive.js';
import { EPUB_MAX_BYTES, EPUB_MIME } from './epub-limits.js';

const container = 'META-INF/container.xml';
const encryption = 'META-INF/encryption.xml';
const containerNs = 'urn:oasis:names:tc:opendocument:xmlns:container';
const packageNs = 'http://www.idpf.org/2007/opf';
const encryptionNs = 'http://www.w3.org/2001/04/xmlenc#';
const maxExpanded = 32 * 1024 * 1024;
const maxMetadata = 2 * 1024 * 1024;
const maxDepth = 128;
const maxNodes = 512_000;
const limits = { format: 'epub', maxBytes: EPUB_MAX_BYTES, maxExpanded, maxEntries: 8192 };

const fail = (reason = 'invalid') => {
    throw new Error(`epub_${reason}`);
};
const is = (tag, uri, local) => tag?.uri === uri && tag.local === local;
const attr = (tag, name) => tag.attributes[name]?.value;

function decode(bytes) {
    if (!bytes?.length) fail();
    const [first, second] = bytes.subarray(0, 2);
    const encoding =
        (first === 0xff && second === 0xfe) || (first === 0x3c && second === 0)
            ? 'utf-16le'
            : (first === 0xfe && second === 0xff) || (first === 0 && second === 0x3c)
              ? 'utf-16be'
              : 'utf-8';
    return new TextDecoder(encoding, { fatal: true }).decode(bytes);
}

function visitXml(bytes, onTag) {
    const parser = new SaxesParser({ xmlns: true });
    const stack = [];
    parser.on('doctype', () => fail());
    parser.on('opentag', (tag) => {
        if (stack.length >= maxDepth) fail('too_complex');
        onTag(tag, stack);
        stack.push(tag);
    });
    parser.on('closetag', () => stack.pop());
    parser.write(decode(bytes)).close();
}

// Resolve only within the ZIP. External resources are never retrieved, and
// decoded separators cannot turn a single URL segment into another path.
function resolvePath(source, href) {
    if (!href) fail();
    if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(href)) return null;
    const relative = href.split(/[?#]/, 1)[0];
    if (!relative || relative.startsWith('/')) fail();
    const segments = source ? source.split('/').slice(0, -1) : [];
    for (const encoded of relative.split('/')) {
        const part = decodeURIComponent(encoded);
        if (!part || /[/\\:\u0000-\u001f\u007f]/.test(part)) fail();
        if (part === '.') continue;
        if (part === '..') {
            if (!segments.length) fail();
            segments.pop();
        } else segments.push(part);
    }
    const path = segments.join('/');
    if (!path || path === 'mimetype' || path.startsWith('META-INF/')) fail();
    return path;
}

function packagePath(bytes) {
    let path;
    visitXml(bytes, (tag, stack) => {
        if (!stack.length && !is(tag, containerNs, 'container')) fail();
        if (
            path === undefined &&
            stack.length === 2 &&
            is(stack[1], containerNs, 'rootfiles') &&
            is(tag, containerNs, 'rootfile') &&
            attr(tag, 'media-type') === 'application/oebps-package+xml'
        ) {
            path = resolvePath('', attr(tag, 'full-path'));
        }
    });
    if (!path) fail();
    return path;
}

function chapterPaths(bytes, source) {
    const manifest = new Map();
    const spine = [];
    visitXml(bytes, (tag, stack) => {
        if (!stack.length && !is(tag, packageNs, 'package')) fail();
        if (stack.length !== 2) return;
        if (is(stack[1], packageNs, 'manifest') && is(tag, packageNs, 'item')) {
            const id = attr(tag, 'id');
            if (!id || manifest.has(id)) fail();
            manifest.set(id, {
                href: attr(tag, 'href'),
                type: attr(tag, 'media-type'),
                fallback: attr(tag, 'fallback'),
            });
        } else if (is(stack[1], packageNs, 'spine') && is(tag, packageNs, 'itemref')) {
            if (spine.length >= 4096) fail('too_complex');
            spine.push(attr(tag, 'idref'));
        }
    });
    if (!manifest.size) fail();

    // Keep supplementary spine entries as well: EPUB may store footnotes in them.
    const paths = new Set();
    for (let id of spine) {
        const chain = new Set();
        do {
            if (chain.has(id)) fail();
            if (chain.size >= 32) fail('too_complex');
            chain.add(id);
            const item = manifest.get(id);
            if (!item) fail();
            if (item.type === 'application/xhtml+xml' || item.type === 'text/html') {
                const path = resolvePath(source, item.href);
                if (path) {
                    paths.add(path);
                    break;
                }
            }
            id = item.fallback;
        } while (id);
    }
    return paths;
}

const skipped = new Set(['script', 'style', 'template', 'iframe', 'object', 'noscript', 'svg']);
const blocks = new Set([
    'address',
    'article',
    'aside',
    'blockquote',
    'dd',
    'div',
    'dl',
    'dt',
    'figcaption',
    'figure',
    'footer',
    'header',
    'main',
    'ol',
    'p',
    'pre',
    'section',
    'table',
    'ul',
]);

function chapterText(bytes) {
    let depth = 0,
        body = 0,
        ignoring = 0,
        nodes = 0;
    let hasText = false;
    const chunks = [];
    const local = (name) => name.slice(name.lastIndexOf(':') + 1);
    // HTML parsing also decodes named entities used by EPUB 2 XHTML. It emits
    // text only; nothing from the book is inserted into a live document.
    new Parser(
        {
            onopentag(name, attrs) {
                if (++depth > maxDepth || ++nodes > maxNodes) fail('too_complex');
                name = local(name);
                if (!body) {
                    if (name === 'body') body = depth;
                    return;
                }
                if (ignoring) return;
                if (
                    skipped.has(name) ||
                    Object.hasOwn(attrs, 'hidden') ||
                    (name === 'nav' &&
                        /(?:^|\s)(toc|landmarks|page-list)(?:$|\s)/.test(attrs['epub:type'] || ''))
                ) {
                    ignoring = depth;
                } else if (/^h[1-6]$/.test(name)) chunks.push(`\n\n${'#'.repeat(Number(name[1]))} `);
                else if (blocks.has(name)) chunks.push('\n\n');
                else if (name === 'br' || name === 'tr') chunks.push('\n');
                else if (name === 'li') chunks.push('\n- ');
            },
            ontext(text) {
                if (++nodes > maxNodes) fail('too_complex');
                if (!body || ignoring) return;
                hasText ||= /\S/.test(text);
                chunks.push(text.replace(/[\t\n\f\r ]+/g, ' '));
            },
            onclosetag(name) {
                if (ignoring === depth) ignoring = 0;
                else if (body === depth) body = 0;
                else if (body && !ignoring) {
                    name = local(name);
                    if (blocks.has(name) || /^h[1-6]$/.test(name)) chunks.push('\n\n');
                    else if (name === 'td' || name === 'th') chunks.push('\t');
                }
                depth--;
            },
        },
        { recognizeSelfClosing: true, recognizeCDATA: true }
    ).end(decode(bytes));
    if (!hasText) return '';
    return chunks
        .join('')
        .replace(/[\t\n ]+/g, (space) => {
            const newline = space.indexOf('\n');
            if (newline < 0) return space.includes('\t') ? '\t' : ' ';
            return space.lastIndexOf('\n') === newline ? '\n' : '\n\n';
        })
        .trim();
}

export function extractEpubText(buffer) {
    try {
        const metadata = readOfficeParts(
            buffer,
            (name) => name === 'mimetype' || name === container || name === encryption,
            { ...limits, maxExpanded: maxMetadata }
        );
        if (decode(metadata.mimetype) !== EPUB_MIME) fail();
        const source = packagePath(metadata[container]);
        const encrypted = new Set();
        if (metadata[encryption])
            visitXml(metadata[encryption], (tag) => {
                if (is(tag, encryptionNs, 'CipherReference'))
                    encrypted.add(resolvePath('', attr(tag, 'URI')));
            });
        if (encrypted.has(source)) fail('encrypted');

        const book = readOfficeParts(buffer, (name) => name === source, {
            ...limits,
            maxExpanded: maxMetadata,
        });
        const paths = chapterPaths(book[source], source);
        // Some publishers list only obfuscated fonts in encryption.xml. Those
        // don't affect text extraction, so reject only protected text resources.
        for (const path of paths) if (encrypted.has(path)) fail('encrypted');
        const chapters = readOfficeParts(buffer, (name) => paths.has(name), limits);
        const sections = [];
        let length = 0;
        for (const path of paths) {
            if (!Object.hasOwn(chapters, path)) fail();
            if (!chapters[path].length) continue;
            const text = chapterText(chapters[path]);
            if (!text) continue;
            length += text.length + (sections.length ? 2 : 0);
            if (length > maxExpanded) fail('too_complex');
            sections.push(text);
        }
        if (!sections.length) fail('empty');
        return sections.join('\n\n');
    } catch (error) {
        if (/^epub_(invalid|too_large|too_complex|empty|encrypted)$/.test(error.message)) throw error;
        fail();
    }
}
