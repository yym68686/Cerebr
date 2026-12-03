import { SaxesParser } from 'saxes';
import { readOfficeParts } from './office-archive.js';
import { PPTX_MAX_BYTES, PPTX_MIME } from './pptx-limits.js';

const transitional = 'http://schemas.openxmlformats.org';
const strict = 'http://purl.oclc.org/ooxml';
const presentationNs = new Set([transitional + '/presentationml/2006/main', strict + '/presentationml/main']);
const drawingNs = new Set([transitional + '/drawingml/2006/main', strict + '/drawingml/main']);
const relationshipNs = new Set([
    transitional + '/officeDocument/2006/relationships',
    strict + '/officeDocument/relationships',
]);
const packageNs = transitional + '/package/2006/';
const limits = { format: 'pptx', maxBytes: PPTX_MAX_BYTES, maxExpanded: 32 * 1024 * 1024, maxEntries: 8192 };
const fail = (reason = 'invalid') => {
    throw new Error('pptx_' + reason);
};
const is = (tag, ns, name) => tag?.local === name && ns.has(tag.uri);
const attribute = (tag, name) => tag.attributes[name]?.value;

function parseXml(bytes, onOpen, { onClose, onText } = {}) {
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
        stack.push(tag);
        onOpen(tag, stack);
    });
    parser.on('closetag', (tag) => {
        onClose?.(tag, stack);
        stack.pop();
    });
    parser.on('text', (text) => onText?.(text, stack));
    parser.on('cdata', (text) => onText?.(text, stack));
    parser.write(new TextDecoder(encoding, { fatal: true }).decode(bytes)).close();
}

// Resolve package-internal part URIs only; never fetch a relationship target.
function resolvePart(source, target) {
    if (!target || target.startsWith('//') || /[\\:?#\u0000-\u0020]|%(?:2e|2f|5c)/i.test(target)) fail();
    const parts = target.startsWith('/') ? [] : source.split('/').slice(0, -1);
    for (const segment of target.replace(/^\//, '').split('/')) {
        if (!segment || (segment === '..' && !parts.length)) fail();
        if (segment === '..') parts.pop();
        else if (segment !== '.') parts.push(segment);
    }
    if (!parts.length) fail();
    return parts.join('/');
}

function relationships(bytes, type) {
    const map = new Map();
    const types = new Set([...relationshipNs].map((ns) => ns + '/' + type));
    parseXml(bytes, (tag, stack) => {
        if (stack.length === 1 && (tag.local !== 'Relationships' || tag.uri !== packageNs + 'relationships'))
            fail();
        if (
            stack.length !== 2 ||
            tag.local !== 'Relationship' ||
            tag.uri !== packageNs + 'relationships' ||
            !types.has(attribute(tag, 'Type'))
        )
            return;
        const id = attribute(tag, 'Id');
        if (!id || map.has(id)) fail();
        const mode = attribute(tag, 'TargetMode');
        map.set(id, !mode || mode === 'Internal' ? attribute(tag, 'Target') : undefined);
    });
    return map;
}

function slideText(bytes) {
    const lines = [];
    let paragraph, cell, row;
    parseXml(
        bytes,
        (tag, stack) => {
            if (stack.length === 1 && !is(tag, presentationNs, 'sld')) fail();
            if (!is(stack[1], presentationNs, 'cSld') || !is(stack[2], presentationNs, 'spTree')) return;
            if (is(tag, drawingNs, 'tr')) row = [];
            else if (is(tag, drawingNs, 'tc') && row) cell = [];
            else if (is(tag, drawingNs, 'p')) paragraph = [];
            else if (is(tag, drawingNs, 'br') && paragraph) paragraph.push('\n');
        },
        {
            onText(text, stack) {
                const run = stack.at(-2);
                if (
                    paragraph &&
                    is(stack.at(-1), drawingNs, 't') &&
                    (is(run, drawingNs, 'r') || is(run, drawingNs, 'fld'))
                )
                    paragraph.push(text);
            },
            onClose(tag) {
                if (is(tag, drawingNs, 'p') && paragraph) {
                    const text = paragraph.join('').trim();
                    if (text) (cell ?? lines).push(text);
                    paragraph = undefined;
                } else if (is(tag, drawingNs, 'tc') && cell) {
                    row.push(cell.join(' / '));
                    cell = undefined;
                } else if (is(tag, drawingNs, 'tr') && row) {
                    if (row.some(Boolean)) lines.push(row.join(' | '));
                    row = undefined;
                }
            },
        }
    );
    return lines.join('\n');
}

export function extractPptxText(buffer) {
    try {
        const read = (names) => {
            const wanted = new Set(names);
            return readOfficeParts(buffer, (name) => wanted.has(name), limits);
        };
        const root = read(['[Content_Types].xml', '_rels/.rels']);
        const office = relationships(root['_rels/.rels'], 'officeDocument');
        if (office.size !== 1) fail();
        const main = resolvePart('', office.values().next().value);
        let isPresentation = false;
        parseXml(root['[Content_Types].xml'], (tag, stack) => {
            if (stack.length === 1 && (tag.local !== 'Types' || tag.uri !== packageNs + 'content-types'))
                fail();
            if (
                stack.length === 2 &&
                tag.local === 'Override' &&
                tag.uri === packageNs + 'content-types' &&
                attribute(tag, 'PartName') === '/' + main
            )
                isPresentation = attribute(tag, 'ContentType') === PPTX_MIME + '.main+xml';
        });
        if (!isPresentation) fail();
        const split = main.lastIndexOf('/') + 1;
        const rels = main.slice(0, split) + '_rels/' + main.slice(split) + '.rels';
        const parts = read([main, rels]);
        const ids = [];
        parseXml(parts[main], (tag, stack) => {
            if (stack.length === 1 && !is(tag, presentationNs, 'presentation')) fail();
            if (
                stack.length !== 3 ||
                !is(stack[1], presentationNs, 'sldIdLst') ||
                !is(tag, presentationNs, 'sldId')
            )
                return;
            if (ids.length >= 500) fail('too_complex');
            const id = Object.values(tag.attributes).find(
                (attr) => attr.local === 'id' && relationshipNs.has(attr.uri)
            );
            if (!id?.value) fail();
            ids.push(id.value);
        });
        if (!ids.length) fail('empty');
        const targets = relationships(parts[rels], 'slide');
        const paths = ids.map((id) => resolvePart(main, targets.get(id)));
        if (new Set(paths).size !== paths.length) fail();
        const slides = read(paths);
        const sections = paths.flatMap((path, index) => {
            const text = slideText(slides[path]);
            return text ? ['## Slide ' + (index + 1) + '\n\n' + text] : [];
        });
        if (!sections.length) fail('empty');
        return sections.join('\n\n');
    } catch (error) {
        if (/^pptx_(invalid|too_large|too_complex|empty)$/.test(error.message)) throw error;
        fail();
    }
}
