const formats = {
    xlsx: ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
    csv: ['text/csv', 'application/csv'],
    tsv: ['text/tab-separated-values'],
    md: ['text/markdown', 'text/x-markdown'],
    markdown: [],
    html: ['text/html', 'application/xhtml+xml'],
    htm: [],
    srt: ['application/x-subrip', 'text/srt'],
    vtt: ['text/vtt'],
    ass: ['text/x-ass', 'application/x-ass'],
};
const extensions = Object.keys(formats);
const fromMime = new Map(
    Object.entries(formats).flatMap(([extension, types]) => types.map((type) => [type, extension]))
);

export const extraAttachmentAccept = [
    ...extensions.map((extension) => '.' + extension),
    ...fromMime.keys(),
].join(',');
export const extraAttachmentFormat = (file) => {
    const extension = file.name?.toLowerCase().match(/\.([^.]+)$/)?.[1];
    return extensions.includes(extension) ? extension : fromMime.get(file.type);
};
export const EXTRA_OUTPUT_LIMIT = 32 * 1024 * 1024;
export const extraAttachmentSize = (format) => (format === 'xlsx' ? 50 : 10) * 1024 * 1024;
