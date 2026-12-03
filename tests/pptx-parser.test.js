// @vitest-environment node
import { expect, it } from 'vitest';
import { strToU8, zipSync } from 'fflate';
import { extractPptxText } from '../src/runtime/input/pptx-parser.js';
import { PPTX_MAX_BYTES, PPTX_MIME } from '../src/runtime/input/pptx-limits.js';

const ns = 'http://schemas.openxmlformats.org';
const pkg = ns + '/package/2006';
const run = (text) => `<a:r><a:t>${text}</a:t></a:r>`;
const paragraph = (text) => `<a:p>${run(text)}</a:p>`;
const shape = (paragraphs) => `<p:sp><p:txBody>${paragraphs}</p:txBody></p:sp>`;
const fromZip = (entries) =>
    zipSync(
        Object.fromEntries(
            Object.entries(entries).map(([key, value]) => [
                key,
                typeof value === 'string' ? strToU8(value) : value,
            ])
        )
    ).buffer;

function deck({
    order = ['last', 'blank', 'first'],
    targets = { first: 'slides/slide1.xml', blank: 'slides/slide2.xml', last: '/ppt/slides/slide12.xml' },
    bodies = {
        'ppt/slides/slide1.xml': shape(paragraph('最后一页')),
        'ppt/slides/slide2.xml': '<p:pic/>',
        'ppt/slides/slide12.xml':
            shape(
                `<a:p>${run('计划')}${run(' &amp; 进度')}</a:p><a:p>${run('第一行')}<a:br/>${run('第二行')}</a:p>`
            ) +
            '<p:graphicFrame><a:graphic><a:graphicData><a:tbl><a:tr>' +
            `<a:tc><a:txBody>${paragraph('项目')}</a:txBody></a:tc><a:tc><a:txBody>${paragraph('已完成')}</a:txBody></a:tc>` +
            '</a:tr></a:tbl></a:graphicData></a:graphic></p:graphicFrame>',
    },
    strict = false,
    main = 'ppt/presentation.xml',
    amend = (entries) => entries,
} = {}) {
    const ooxml = strict ? 'http://purl.oclc.org/ooxml' : ns;
    const rel = ooxml + (strict ? '/officeDocument/relationships' : '/officeDocument/2006/relationships');
    const format = strict ? '/main' : '/2006/main';
    const split = main.lastIndexOf('/') + 1;
    const rels = main.slice(0, split) + '_rels/' + main.slice(split) + '.rels';
    const presentation = `xmlns:p="${ooxml}/presentationml${format}"`;
    return fromZip(
        amend({
            '[Content_Types].xml': `<Types xmlns="${pkg}/content-types"><Override PartName="/${main}" ContentType="${PPTX_MIME}.main+xml"/></Types>`,
            '_rels/.rels': `<Relationships xmlns="${pkg}/relationships"><Relationship Id="main" Type="${rel}/officeDocument" Target="${main}"/></Relationships>`,
            [main]: `<p:presentation ${presentation} xmlns:r="${rel}"><p:sldIdLst>${order.map((id, i) => `<p:sldId id="${256 + i}" r:id="${id}"/>`).join('')}</p:sldIdLst></p:presentation>`,
            [rels]: `<Relationships xmlns="${pkg}/relationships">${Object.entries(targets)
                .map(([id, target]) => `<Relationship Id="${id}" Type="${rel}/slide" Target="${target}"/>`)
                .join('')}</Relationships>`,
            ...Object.fromEntries(
                Object.entries(bodies).map(([path, body]) => [
                    path,
                    `<p:sld ${presentation} xmlns:a="${ooxml}/drawingml${format}"><p:cSld><p:spTree>${body}</p:spTree></p:cSld></p:sld>`,
                ])
            ),
            'ppt/notesSlides/notesSlide1.xml': '<not-parsed>Private notes</not-parsed>',
        })
    );
}

it('extracts Unicode paragraphs, split runs and tables in presentation order, preserving numbering across empty slides', () => {
    expect(extractPptxText(deck())).toBe(
        '## Slide 1\n\n计划 & 进度\n第一行\n第二行\n项目 | 已完成\n\n## Slide 3\n\n最后一页'
    );
});

it('supports Strict namespaces and nonstandard internal part paths and namespace prefixes', () => {
    const input = deck({
        strict: true,
        main: 'custom/deck.xml',
        order: ['one'],
        targets: { one: '../pages/intro.xml' },
        bodies: { 'pages/intro.xml': shape(paragraph('Strict')) },
        amend(entries) {
            entries['custom/deck.xml'] = entries['custom/deck.xml']
                .replaceAll(/\bp:/g, 'pr:')
                .replace('xmlns:p=', 'xmlns:pr=')
                .replaceAll(/\br:/g, 'link:')
                .replace('xmlns:r=', 'xmlns:link=');
            return entries;
        },
    });
    expect(extractPptxText(input)).toBe('## Slide 1\n\nStrict');
});

it.each([
    { order: ['missing'] },
    { targets: { last: '../../outside.xml' } },
    { targets: { last: 'https://example.invalid/slide.xml' } },
    {
        amend: (entries) => ({
            ...entries,
            'ppt/_rels/presentation.xml.rels': entries['ppt/_rels/presentation.xml.rels'].replace(
                'Target="/ppt/slides/slide12.xml"',
                'TargetMode="External" Target="/ppt/slides/slide12.xml"'
            ),
        }),
    },
    { amend: (entries) => ({ ...entries, 'ppt/slides/slide12.xml': '<broken>' }) },
    {
        amend: (entries) => ({
            ...entries,
            'ppt/slides/slide12.xml':
                '<!DOCTYPE sld SYSTEM "https://example.invalid/doctype">' + entries['ppt/slides/slide12.xml'],
        }),
    },
])('rejects missing, external or malformed slide parts (%#)', (options) => {
    expect(() => extractPptxText(deck(options))).toThrow('pptx_invalid');
});

it('rejects non-PPTX files and presentations without extractable slide text', () => {
    expect(() => extractPptxText(fromZip({ 'word/document.xml': '<doc/>' }))).toThrow('pptx_invalid');
    expect(() => extractPptxText(new ArrayBuffer(64))).toThrow('pptx_invalid');
    expect(() => extractPptxText(deck({ order: [] }))).toThrow('pptx_empty');
    expect(() => extractPptxText(deck({ order: ['blank'] }))).toThrow('pptx_empty');
});

it('bounds file size, slide count, XML nesting, and expanded slide parts', () => {
    expect(() => extractPptxText(new ArrayBuffer(PPTX_MAX_BYTES + 1))).toThrow('pptx_too_large');
    expect(() => extractPptxText(deck({ order: Array(501).fill('last') }))).toThrow('pptx_too_complex');
    const withBody = (body) => deck({ order: ['first'], bodies: { 'ppt/slides/slide1.xml': body } });
    expect(() => extractPptxText(withBody('<p:grpSp>'.repeat(130) + '</p:grpSp>'.repeat(130)))).toThrow(
        'pptx_too_complex'
    );
    expect(() => extractPptxText(withBody(shape(paragraph('a'.repeat(32 * 1024 * 1024)))))).toThrow(
        'pptx_too_complex'
    );
});
