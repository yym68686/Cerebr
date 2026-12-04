import { SaxesParser } from 'saxes';
import { readOfficeParts } from './office-archive.js';
import { EXTRA_OUTPUT_LIMIT, extraAttachmentSize } from './extra-attachment-formats.js';

const mainNs = new Set([
    'http://schemas.openxmlformats.org/spreadsheetml/2006/main',
    'http://purl.oclc.org/ooxml/spreadsheetml/main',
]);
const relNs = new Set([
    'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
    'http://purl.oclc.org/ooxml/officeDocument/relationships',
]);
const relPackageNs = 'http://schemas.openxmlformats.org/package/2006/relationships';
const limits = {
    format: 'attachment',
    maxBytes: extraAttachmentSize('xlsx'),
    maxExpanded: 48 * 1024 * 1024,
    maxEntries: 8192,
};
const fail = (code = 'invalid') => {
    throw new Error('attachment_' + code);
};
const attr = (tag, name) => tag.attributes[name]?.value;
const mainTag = (tag, name) => tag?.local === name && mainNs.has(tag.uri);

function xml(bytes, open, { close, text } = {}) {
    if (!bytes?.length) fail();
    const encoding =
        (bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0x3c && bytes[1] === 0)
            ? 'utf-16le'
            : (bytes[0] === 0xfe && bytes[1] === 0xff) || (bytes[0] === 0 && bytes[1] === 0x3c)
              ? 'utf-16be'
              : 'utf-8';
    const parser = new SaxesParser({ xmlns: true });
    const stack = [];
    parser.on('doctype', () => fail());
    parser.on('opentag', (tag) => {
        if (stack.length >= 128) fail('too_complex');
        open(tag, stack);
        stack.push(tag);
    });
    parser.on('closetag', (tag) => {
        stack.pop();
        close?.(tag, stack);
    });
    parser.on('text', (value) => text?.(value, stack));
    parser.on('cdata', (value) => text?.(value, stack));
    parser.write(new TextDecoder(encoding, { fatal: true }).decode(bytes)).close();
}

function partPath(source, target) {
    if (!target || target.startsWith('//') || /[\\:?#\u0000-\u001f]/.test(target)) fail();
    const path = target.startsWith('/') ? [] : source.split('/').slice(0, -1);
    for (const segment of target.replace(/^\//, '').split('/')) {
        const value = decodeURIComponent(segment);
        if (!value || /[/\\:\u0000-\u001f]/.test(value)) fail();
        if (value === '..') {
            if (!path.length) fail();
            path.pop();
        } else if (value !== '.') path.push(value);
    }
    if (!path.length) fail();
    return path.join('/');
}

function relations(bytes) {
    const byId = new Map();
    xml(bytes, (tag, stack) => {
        if (!stack.length && (tag.uri !== relPackageNs || tag.local !== 'Relationships')) fail();
        if (stack.length !== 1 || tag.uri !== relPackageNs || tag.local !== 'Relationship') return;
        const id = attr(tag, 'Id');
        const type = attr(tag, 'Type') ?? '';
        const at = type.lastIndexOf('/');
        if (!id || byId.has(id)) fail();
        byId.set(id, {
            type: relNs.has(type.slice(0, at)) ? type.slice(at + 1) : '',
            target: attr(tag, 'Target'),
            internal: [undefined, 'Internal'].includes(attr(tag, 'TargetMode')),
        });
    });
    return byId;
}

function workbook(bytes) {
    const sheets = [];
    let date1904 = false;
    xml(bytes, (tag, stack) => {
        if (!stack.length && !mainTag(tag, 'workbook')) fail();
        if (stack.length === 1 && mainTag(tag, 'workbookPr'))
            date1904 = ['true', '1'].includes(attr(tag, 'date1904'));
        if (stack.length !== 2 || !mainTag(stack[1], 'sheets') || !mainTag(tag, 'sheet')) return;
        if (sheets.length >= 512) fail('too_complex');
        const id = Object.values(tag.attributes).find((a) => a.local === 'id' && relNs.has(a.uri))?.value;
        const name = attr(tag, 'name');
        if (!id || !name) fail();
        sheets.push({ id, name, hidden: ['hidden', 'veryHidden'].includes(attr(tag, 'state')) });
    });
    return { sheets, date1904 };
}

// SpreadsheetML uses _xHHHH_ escapes. One pass also preserves escaped underscores.
const unescapeString = (value) =>
    value.replace(/_x([\da-f]{4})_/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
const stringText = (stack, parent) =>
    mainTag(stack.at(-1), 't') &&
    (mainTag(stack.at(-2), parent) || (mainTag(stack.at(-2), 'r') && mainTag(stack.at(-3), parent)));
function sharedStrings(bytes) {
    if (!bytes) return [];
    const strings = [];
    let chunks;
    xml(
        bytes,
        (tag, stack) => {
            if (!stack.length && !mainTag(tag, 'sst')) fail();
            if (stack.length === 1 && mainTag(tag, 'si')) chunks = [];
        },
        {
            text(value, stack) {
                if (chunks && stringText(stack, 'si')) chunks.push(value);
            },
            close(tag, stack) {
                if (stack.length !== 1 || !mainTag(tag, 'si')) return;
                if (strings.length >= 500_000) fail('too_complex');
                strings.push(unescapeString(chunks.join('')));
                chunks = undefined;
            },
        }
    );
    return strings;
}

function numberFormats(bytes) {
    const ids = [],
        custom = new Map();
    if (bytes)
        xml(bytes, (tag, stack) => {
            if (!stack.length && !mainTag(tag, 'styleSheet')) fail();
            if (stack.length !== 2) return;
            if (mainTag(stack[1], 'numFmts') && mainTag(tag, 'numFmt'))
                custom.set(Number(attr(tag, 'numFmtId')), attr(tag, 'formatCode') || '');
            if (mainTag(stack[1], 'cellXfs') && mainTag(tag, 'xf'))
                ids.push(Number(attr(tag, 'numFmtId') ?? 0));
        });
    const classify = (id) => {
        const pattern = custom
            .get(id)
            ?.replace(/"[^"]*"|\\.|_.|\*./g, '')
            .split(';', 1)[0];
        if (pattern != null) {
            if (/\[(?:h+|m+|s+)\]/i.test(pattern)) return 'duration';
            const tokens = pattern.replace(/\[[^\]]*\]/g, '');
            if (/[yd]/i.test(tokens)) return /[hs]/i.test(tokens) ? 'datetime' : 'date';
            if (/[hs]/i.test(tokens)) return 'time';
            if (/m/i.test(tokens)) return 'date';
            if (tokens.includes('%')) return 'percent';
        }
        if (id === 22) return 'datetime';
        if (
            (id >= 14 && id <= 17) ||
            (id >= 27 && id <= 31) ||
            (id >= 34 && id <= 36) ||
            (id >= 50 && id <= 58)
        )
            return 'date';
        if ((id >= 18 && id <= 21) || id === 32 || id === 33 || id === 45 || id === 47) return 'time';
        if (id === 46) return 'duration';
        if (id === 9 || id === 10) return 'percent';
    };
    const classified = new Map([...new Set(ids)].map((id) => [id, classify(id)]));
    return ids.map((id) => classified.get(id));
}

const numeric = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[Ee][+-]?\d+)?$/;
function formatNumber(raw, kind, date1904) {
    if (!numeric.test(raw)) fail();
    const n = Number(raw);
    // Keeping the original numeric token avoids losing significant digits.
    if (!kind || !Number.isFinite(n)) return raw;
    if (kind === 'percent') return raw + ' (percentage; stored decimal fraction)';
    if (n < 0 || n > 3_000_000) return raw;
    const dayMs = 86_400_000;
    const day = Math.floor(n);
    const fraction = Math.min(dayMs - 1, Math.round((n - day) * dayMs));
    const time = new Date(fraction).toISOString().slice(11, 23);
    if (kind === 'time') return time;
    if (kind === 'duration') return day * 24 + Math.floor(fraction / 3_600_000) + time.slice(2);
    const base = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 31);
    const date =
        !date1904 && day === 60
            ? '1900-02-29'
            : new Date(base + (day - (!date1904 && day > 60 ? 1 : 0)) * dayMs).toISOString().split('T')[0];
    return kind === 'date' ? date : date + 'T' + time;
}

function columnName(index) {
    let name = '';
    for (; index; index = Math.floor((index - 1) / 26))
        name = String.fromCharCode(65 + ((index - 1) % 26)) + name;
    return name;
}
function coordinate(value, row) {
    const match = /^([A-Z]{1,3})([1-9]\d{0,6})$/.exec(value);
    if (!match || Number(match[2]) !== row) fail();
    return [...match[1]].reduce((col, char) => col * 26 + char.charCodeAt(0) - 64, 0);
}

function readSheet(bytes, strings, formats, date1904, emit) {
    let row = 0,
        column = 0,
        cell,
        entries = [];
    xml(
        bytes,
        (tag, stack) => {
            if (!stack.length && !mainTag(tag, 'worksheet')) fail();
            if (stack.length === 2 && mainTag(stack[1], 'sheetData') && mainTag(tag, 'row')) {
                const next = Number(attr(tag, 'r') ?? row + 1);
                if (!Number.isInteger(next) || next <= row || next > 1_048_576) fail();
                row = next;
                column = 0;
                entries = [];
            }
            if (
                stack.length === 3 &&
                mainTag(stack[1], 'sheetData') &&
                mainTag(stack[2], 'row') &&
                mainTag(tag, 'c')
            ) {
                const ref = attr(tag, 'r') ?? columnName(column + 1) + row;
                const next = coordinate(ref, row);
                if (next <= column || next > 16_384) fail();
                column = next;
                cell = {
                    ref,
                    type: attr(tag, 't') || 'n',
                    style: Number(attr(tag, 's') ?? 0),
                    value: [],
                    inline: [],
                    formula: [],
                    hasFormula: false,
                };
            }
            if (cell && stack.length === 4 && mainTag(tag, 'f')) cell.hasFormula = true;
        },
        {
            text(value, stack) {
                if (!cell) return;
                if (stack.length === 5 && mainTag(stack.at(-1), 'v')) cell.value.push(value);
                else if (stack.length === 5 && mainTag(stack.at(-1), 'f')) cell.formula.push(value);
                else if (stringText(stack, 'is')) cell.inline.push(value);
            },
            close(tag, stack) {
                if (cell && stack.length === 3 && mainTag(tag, 'c')) {
                    const raw = cell.value.join('');
                    let value = raw;
                    if (cell.type === 's' && raw !== '') {
                        if (!/^\d+$/.test(raw) || !Object.hasOwn(strings, raw)) fail();
                        value = strings[Number(raw)];
                    } else if (cell.type === 'inlineStr') value = unescapeString(cell.inline.join(''));
                    else if (cell.type === 'str') value = unescapeString(raw);
                    else if (cell.type === 'b' && raw !== '') {
                        if (!['0', '1'].includes(raw)) fail();
                        value = raw === '1';
                    } else if (cell.type === 'n' && raw !== '')
                        value = formatNumber(raw, formats[cell.style], date1904);
                    if (value !== '' || cell.hasFormula) {
                        let serialized =
                            cell.type === 'n' &&
                            value === raw &&
                            /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[Ee][+-]?\d+)?$/.test(raw)
                                ? raw
                                : JSON.stringify(value);
                        if (cell.hasFormula) {
                            const formula = cell.formula.join('');
                            serialized =
                                '{"cached":' +
                                (raw === '' && cell.type !== 'inlineStr' ? 'null' : serialized) +
                                (formula ? ',"formula":' + JSON.stringify('=' + formula) : '') +
                                '}';
                        }
                        const entry = JSON.stringify(cell.ref) + ':' + serialized;
                        emit(entry.length + 1);
                        entries.push(entry);
                    }
                    cell = undefined;
                }
                if (
                    stack.length === 2 &&
                    mainTag(stack[1], 'sheetData') &&
                    mainTag(tag, 'row') &&
                    entries.length
                ) {
                    const prefix = 'Row ' + row + ': {';
                    emit(prefix.length + 2, prefix + entries.join(',') + '}');
                }
            },
        }
    );
}

export function extractXlsxText(buffer) {
    try {
        const read = (names) => readOfficeParts(buffer, (name) => names.has(name), limits);
        const rootPath = '_rels/.rels';
        const office = [...relations(read(new Set([rootPath]))[rootPath]).values()].filter(
            (rel) => rel.type === 'officeDocument'
        );
        if (office.length !== 1 || !office[0].internal) fail();
        const source = partPath('', office[0].target);
        const split = source.lastIndexOf('/') + 1;
        const relPath = source.slice(0, split) + '_rels/' + source.slice(split) + '.rels';
        const parts = read(new Set([source, relPath]));
        const { sheets, date1904 } = workbook(parts[source]);
        const rels = relations(parts[relPath]);
        const auxiliary = (type) => {
            const matches = [...rels.values()].filter((rel) => rel.type === type);
            if (!matches.length) return;
            if (matches.length !== 1 || !matches[0].internal) fail();
            return partPath(source, matches[0].target);
        };
        const shared = auxiliary('sharedStrings'),
            styles = auxiliary('styles');
        const selected = new Set([shared, styles].filter(Boolean));
        const readable = sheets.flatMap((sheet) => {
            const rel = rels.get(sheet.id);
            if (!rel?.internal) fail();
            if (rel.type !== 'worksheet') return [];
            const path = partPath(source, rel.target);
            if (selected.has(path)) fail();
            selected.add(path);
            return [{ ...sheet, path }];
        });
        const data = read(selected);
        if (Object.keys(data).length !== selected.size) fail();
        const strings = sharedStrings(data[shared]),
            formats = numberFormats(data[styles]);
        const output = [
            'Cells use their original worksheet names and A1 addresses. Blank cells are omitted. Formula values, when available, are cached by the source workbook, not recalculated.',
        ];
        let length = output[0].length,
            rows = 0;
        const emit = (size, line) => {
            length += size;
            if (length > EXTRA_OUTPUT_LIMIT) fail('too_complex');
            if (line) output.push(line);
        };
        for (const { name, path, hidden } of readable) {
            const header = '\nWorksheet ' + JSON.stringify(name) + (hidden ? ' (hidden)' : '');
            emit(header.length + 1, header);
            readSheet(data[path], strings, formats, date1904, (size, line) => {
                if (line) rows++;
                emit(size, line);
            });
        }
        if (!rows) fail('empty');
        return output.join('\n');
    } catch (error) {
        if (/^attachment_(invalid|too_complex|empty)$/.test(error.message)) throw error;
        fail();
    }
}
