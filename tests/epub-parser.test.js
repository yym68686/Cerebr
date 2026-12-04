// @vitest-environment node
import { expect, it } from 'vitest';
import { strToU8, zipSync } from 'fflate';
import { extractEpubText } from '../src/runtime/input/epub-parser.js';
import { EPUB_MAX_BYTES, EPUB_MIME } from '../src/runtime/input/epub-limits.js';

const container = 'META-INF/container.xml';
const opf = 'OPS/package/Book One.opf';
const introduction = 'OPS/text/介绍.xhtml';
const ending = 'OPS/text/ending.xhtml';
const item = (id, href, type = 'application/xhtml+xml', attrs = '') =>
    `<item id="${id}" href="${href}" media-type="${type}" ${attrs}/>`;
const chapter = (
    body
) => `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
    <head><title>Metadata, not body text</title><style>unused CSS</style></head><body>${body}</body></html>`;

function book({
    order = ['intro', 'end'],
    items = item('end', '../text/ending.xhtml') + item('intro', '../text/%E4%BB%8B%E7%BB%8D.xhtml#part'),
    entries = {},
    version = '3.0',
} = {}) {
    const archive = {
        [container]: `<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0"><rootfiles>
          <rootfile media-type="application/oebps-package+xml" full-path="OPS/package/Book%20One.opf"/>
        </rootfiles></container>`,
        [opf]: `<package xmlns="http://www.idpf.org/2007/opf" version="${version}">
          <manifest>${items}</manifest><spine>${order.map((id) => `<itemref idref="${id}"/>`).join('')}</spine>
        </package>`,
        [ending]: chapter('<h2>End</h2><p>Final chapter.</p>'),
        [introduction]: chapter(`<h1>第一章</h1><p>内容&nbsp;&amp; café <em>inline</em><br/>第二行。</p>
          <ul><li>One</li><li>Two</li></ul><script>ignored JS</script><p hidden="hidden">hidden</p>
          <nav epub:type="toc"><p>Not a chapter</p></nav><img src="https://example.invalid/image.png"/>
          <p>正文末尾</p>`),
        ...entries,
    };
    return zipSync({
        mimetype: [strToU8(EPUB_MIME), { level: 0 }],
        ...Object.fromEntries(
            Object.entries(archive)
                .filter(([, value]) => value != null)
                .map(([name, value]) => [name, typeof value === 'string' ? strToU8(value) : value])
        ),
    }).buffer;
}

const encryption = (path) => ({
    'META-INF/encryption.xml': `<encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
    <EncryptedData xmlns="http://www.w3.org/2001/04/xmlenc#"><CipherData><CipherReference URI="${path}"/></CipherData></EncryptedData>
</encryption>`,
});

it.each(['2.0', '3.0'])('reads EPUB %s spine order rather than ZIP or manifest order', (version) => {
    expect(extractEpubText(book({ version }))).toBe(
        '# 第一章\n\n内容\u00a0& café inline\n第二行。\n\n- One\n- Two\n\n正文末尾\n\n## End\n\nFinal chapter.'
    );
});

it('uses local text fallbacks, skips media and external resources, and does not repeat the same chapter', () => {
    expect(
        extractEpubText(
            book({
                items:
                    item('svg', 'cover.svg', 'image/svg+xml', 'fallback="end"') +
                    item('remote', 'https://example.invalid/chapter.xhtml') +
                    item('end', '../text/ending.xhtml') +
                    item('alias', '../text/ending.xhtml#last') +
                    item('image', 'missing.jpg', 'image/jpeg'),
                order: ['image', 'remote', 'svg', 'alias'],
            })
        )
    ).toBe('## End\n\nFinal chapter.');
});

it('accepts font obfuscation without attempting to read or decode fonts', () => {
    expect(extractEpubText(book({ entries: encryption('OPS/fonts/book.otf') }))).toContain('Final chapter.');
});

it.each(['OPS/text/ending.xhtml', 'OPS/package/Book%20One.opf'])(
    'reports encrypted spine or package content (%s)',
    (path) => {
        expect(() => extractEpubText(book({ entries: encryption(path) }))).toThrow('epub_encrypted');
    }
);

it.each([
    { entries: { [container]: null } },
    {
        entries: {
            [container]: '<!DOCTYPE container SYSTEM "https://example.invalid/container.dtd"><container/>',
        },
    },
    { entries: { [opf]: '<package><manifest/><spine/></package>' } },
    { entries: { [ending]: null } },
    { order: ['missing'] },
    { items: item('end', '../../../outside.xhtml'), order: ['end'] },
    { items: item('end', '..%2Foutside.xhtml'), order: ['end'] },
    { items: item('end', 'unused', 'image/svg+xml', 'fallback="end"'), order: ['end'] },
])('rejects malformed package structure (%j)', (options) => {
    expect(() => extractEpubText(book(options))).toThrow('epub_invalid');
});

it('rejects invalid, image-only, and oversized books', () => {
    expect(() => extractEpubText(new ArrayBuffer(64))).toThrow('epub_invalid');
    expect(() =>
        extractEpubText(
            book({
                entries: {
                    [ending]: chapter('<ul><li><img src="picture.png"/></li></ul>'),
                    [introduction]: chapter('<h1> </h1>'),
                },
            })
        )
    ).toThrow('epub_empty');
    expect(() => extractEpubText(new ArrayBuffer(EPUB_MAX_BYTES + 1))).toThrow('epub_too_large');
    expect(() =>
        extractEpubText(book({ entries: { [ending]: chapter('x'.repeat(32 * 1024 * 1024)) } }))
    ).toThrow('epub_too_complex');
    expect(() =>
        extractEpubText(book({ entries: { [ending]: chapter('<div>'.repeat(129) + 'Nested') } }))
    ).toThrow('epub_too_complex');
});
