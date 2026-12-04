// @vitest-environment node
import { strToU8, zipSync } from 'fflate';
import { expect, it } from 'vitest';
import {
    extraAttachmentAccept,
    extraAttachmentFormat,
} from '../src/runtime/input/extra-attachment-formats.js';
import { extractTextAttachment } from '../src/runtime/input/text-attachment-parser.js';
import { extractXlsxText } from '../src/runtime/input/xlsx-parser.js';

const parse = (format, text) => extractTextAttachment(strToU8(text).buffer, format);

it.each(['xlsx', 'csv', 'tsv', 'md', 'markdown', 'html', 'htm', 'srt', 'vtt', 'ass'])(
    'recognizes %s by extension even with a generic MIME type',
    (format) => {
        expect(extraAttachmentAccept.split(',')).toContain('.' + format);
        expect(
            extraAttachmentFormat({ name: 'file.' + format.toUpperCase(), type: 'application/octet-stream' })
        ).toBe(format);
    }
);
it('matches explicit MIME types but prioritizes a supported file extension', () => {
    expect(extraAttachmentFormat({ name: 'sheet', type: 'text/csv' })).toBe('csv');
    expect(extraAttachmentFormat({ name: 'index.htm', type: 'text/html' })).toBe('htm');
    expect(extraAttachmentFormat({ name: 'sheet.xls', type: 'application/vnd.ms-excel' })).toBeUndefined();
});

it('keeps CSV records in order, including quoted commas, multiline fields and empty cells', () => {
    expect(
        parse('csv', '\uFEFFDate,Name,Note,\r\n2026-12-04,"Wu, Mei","Line 1\r\nLine ""2""",\r\n\r\nlast,,,')
    ).toBe(
        'Rows below are numbered from 1 and fields are listed in original column order. Row 1 may be a header.\n' +
            'Row 1: ["Date","Name","Note",""]\nRow 2: ["2026-12-04","Wu, Mei","Line 1\\nLine \\"2\\"",""]\n' +
            'Row 3: [""]\nRow 4: ["last","","",""]'
    );
});
it('recognizes Excel separators, tabular text and Unicode BOMs', () => {
    expect(parse('csv', 'sep=;\nAmount;Currency\n1,5;EUR')).toContain('Row 2: ["1,5","EUR"]');
    expect(parse('csv', 'Amount;Currency\n1,5;EUR')).toContain('Row 2: ["1,5","EUR"]');
    expect(parse('tsv', '编号\t标题\n0003\t"含\t制表符"\n')).toContain('Row 2: ["0003","含\\t制表符"]');
    const utf16 = Uint8Array.from([255, 254, 65, 0, 9, 0, 66, 0]);
    expect(extractTextAttachment(utf16.buffer, 'tsv')).toContain('Row 1: ["A","B"]');
    const gbk = Uint8Array.from([0xd6, 0xd0, 0xce, 0xc4, 0x2c, 0x31]);
    expect(extractTextAttachment(gbk.buffer, 'csv')).toContain('["中文","1"]');
});
it('rejects malformed or oversized delimited output rather than silently clipping rows', () => {
    expect(() => parse('csv', 'A,B\n"never closed,1')).toThrow('attachment_invalid');
    expect(() => parse('tsv', 'x\t'.repeat(16_384))).toThrow('attachment_too_complex');
    expect(() => parse('csv', ',,\n,,')).toThrow('attachment_empty');
});

it.each(['md', 'markdown'])('preserves Markdown source (. %s)', (format) => {
    const input =
        '# Heading\n\n' + '\x60\x60\x60js\n  1 + 2\n\x60\x60\x60\n\n| A | B |\n| - | - |\n| 1 | 2 |\n';
    expect(parse(format, input)).toBe(input);
});
it.each(['html', 'htm'])(
    'extracts readable HTML safely, including code indentation and tables (. %s)',
    (format) => {
        const input =
            '<html><head><title>One &amp; Two</title><meta charset="utf-8"></head><body>' +
            '<h2>报告</h2><p>This is <em>useful</em>.</p><pre><code>let a = 1;\n  return a;</code></pre>' +
            '<table><caption>Numbers</caption><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>two|three</td></tr></table>' +
            '<iframe src="https://example.invalid">frame</iframe><script>scriptBody()</script><p hidden>hidden</p><template>hidden</template>' +
            '<img src="https://example.invalid/x" onload="hidden()"></body></html>';
        expect(parse(format, input)).toBe(
            '# One & Two\n\n## 报告\n\nThis is useful.\n\n' +
                '\x60\x60\x60\nlet a = 1;\n  return a;\n\x60\x60\x60\n\n' +
                'Numbers\n\n| A | B |\n| --- | --- |\n| 1 | two\\|three |'
        );
        expect(() => parse(format, '<div>'.repeat(130))).toThrow('attachment_too_complex');
    }
);
it('preserves SRT timing and lines while removing markup', () => {
    expect(
        parse(
            'srt',
            '1\r\n00:01:01,030 --> 00:01:03,424\r\n<b>你好</b>\r\nSecond line\r\n\r\n2\r\n00:01:04,000 --> 00:01:05,000\r\nNext'
        )
    ).toBe('[00:01:01.030 → 00:01:03.424] 你好\nSecond line\n\n[00:01:04.000 → 00:01:05.000] Next');
});
it('ignores WebVTT metadata and preserves cue identifiers only as structure, cue text and voice labels', () => {
    const input =
        'WEBVTT Description\nKind: captions\n\nSTYLE\n::cue { color: lime }\n\n' +
        'REGION\nid:caption\n\nNOTE ignore this\nno speech\n\nintro\n00:01.020 --> 00:04.999 align:start\n' +
        '<v Mei><c.yellow>Hello &amp; welcome</c></v>\n<00:03.000>Next\n';
    expect(parse('vtt', input)).toBe('[00:00:01.020 → 00:00:04.999] Mei: Hello & welcome\nNext');
});
it('preserves ASS names, commas and line breaks, and skips styles, drawings and comments', () => {
    const input =
        '[Script Info]\nTitle: A title\n[Events]\nFormat: Layer, Start, End, Style, Name, Text\n' +
        'Comment: 0,0:00:00.00,0:00:03.00,Default,,ignore\n' +
        'Dialogue: 0,0:00:01.01,0:00:03.20,Default,Alice,{\\i1}Hi, there\\N你好\\h世界\n' +
        'Dialogue: 0,0:00:02.00,0:00:04.00,Default,,{\\p1}m 0 0 l 1 1{\\p0}\n';
    expect(parse('ass', input)).toBe('[00:00:01.010 → 00:00:03.200] Alice: Hi, there\n你好 世界');
});

const main = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const relation = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const relationship = (id, type, target, attrs = '') =>
    '<Relationship Id="' +
    id +
    '" Type="' +
    relation +
    '/' +
    type +
    '" Target="' +
    target +
    '" ' +
    attrs +
    '/>';
const rels = (body) =>
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    body +
    '</Relationships>';
const part = (name, body, attrs = '') =>
    '<' + name + ' xmlns="' + main + '" ' + attrs + '>' + body + '</' + name + '>';
const worksheet = (rows) => part('worksheet', '<sheetData>' + rows + '</sheetData>');
function fixture(overrides = {}, date1904 = false) {
    const files = {
        '_rels/.rels': rels(relationship('main', 'officeDocument', 'books/book.xml')),
        'books/book.xml': part(
            'workbook',
            '<workbookPr date1904="' +
                Number(date1904) +
                '"/>' +
                '<sheets><sheet name="十二月" r:id="dec"/><sheet name="Earlier" state="hidden" r:id="jan"/></sheets>',
            'xmlns:r="' + relation + '"'
        ),
        'books/_rels/book.xml.rels': rels(
            relationship('jan', 'worksheet', '/tables/earlier.xml') +
                relationship('dec', 'worksheet', '../tables/dec%20month.xml') +
                relationship('strings', 'sharedStrings', 'strings.xml') +
                relationship('styles', 'styles', 'styles.xml') +
                relationship(
                    'outside',
                    'externalLink',
                    'https://example.invalid/sensitive.xlsx',
                    'TargetMode="External"'
                )
        ),
        'books/strings.xml': part(
            'sst',
            '<si><r><t>中</t></r><r><t>文</t></r><rPh><t>ignored</t></rPh></si>'
        ),
        'books/styles.xml': part(
            'styleSheet',
            '<numFmts><numFmt numFmtId="164" formatCode="yyyy/mm/dd hh:mm:ss"/></numFmts>' +
                '<cellXfs><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="164"/><xf numFmtId="10"/></cellXfs>'
        ),
        'tables/earlier.xml': worksheet('<row><c t="b"><v>1</v></c><c t="e"><v>#DIV/0!</v></c></row>'),
        'tables/dec month.xml': worksheet(
            '<row r="2"><c r="A2" t="s"><v>0</v></c>' +
                '<c r="C2" t="inlineStr"><is><t>A_x000A_B</t></is></c><c r="D2" s="1"><v>61</v></c>' +
                '<c r="E2" s="2"><v>61.5</v></c><c r="F2" s="3"><v>0.15</v></c></row>' +
                '<row r="7"><c r="B7"><f>SUM(B2:B6)</f><v>450.25</v></c><c r="E7"><f>10^8</f></c><c r="G7"><v>9007199254740993</v></c></row>'
        ),
        ...overrides,
    };
    return zipSync(
        Object.fromEntries(
            Object.entries(files)
                .filter(([, value]) => value !== null)
                .map(([name, value]) => [name, strToU8(value)])
        )
    ).buffer;
}
it('extracts XLSX in workbook order, preserving sparse cells, dates, exact numeric tokens and cached formula values', () => {
    const text = extractXlsxText(fixture());
    expect(text).toContain(
        'Worksheet "十二月"\nRow 2: {"A2":"中文","C2":"A\\nB","D2":"1900-03-01","E2":"1900-03-01T12:00:00.000","F2":"0.15 (percentage; stored decimal fraction)"}'
    );
    expect(text).toContain(
        'Row 7: {"B7":{"cached":450.25,"formula":"=SUM(B2:B6)"},"E7":{"cached":null,"formula":"=10^8"},"G7":9007199254740993}'
    );
    expect(text).toContain('Worksheet "Earlier" (hidden)\nRow 1: {"A1":true,"B1":"#DIV/0!"}');
    expect(text.indexOf('十二月')).toBeLessThan(text.indexOf('Earlier'));
    expect(extractXlsxText(fixture({}, true))).toContain('"D2":"1904-03-02"');
});
it('rejects missing, truncated, malformed and externally linked worksheet parts', () => {
    expect(() => extractXlsxText(new ArrayBuffer(40))).toThrow('attachment_invalid');
    expect(() => extractXlsxText(fixture({ 'tables/dec month.xml': null }))).toThrow('attachment_invalid');
    expect(() =>
        extractXlsxText(
            fixture({ 'tables/earlier.xml': '<!DOCTYPE x SYSTEM "https://example.invalid"><x/>' })
        )
    ).toThrow('attachment_invalid');
    expect(() =>
        extractXlsxText(
            fixture({
                'books/_rels/book.xml.rels': rels(
                    relationship(
                        'dec',
                        'worksheet',
                        'https://example.invalid/sheet.xml',
                        'TargetMode="External"'
                    )
                ),
            })
        )
    ).toThrow('attachment_invalid');
});
it('rejects a workbook with no readable cells', () => {
    expect(() =>
        extractXlsxText(
            fixture({ 'tables/dec month.xml': worksheet(''), 'tables/earlier.xml': worksheet('') })
        )
    ).toThrow('attachment_empty');
});
