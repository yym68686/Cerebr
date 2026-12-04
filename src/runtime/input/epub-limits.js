export const EPUB_MAX_BYTES = 50 * 1024 * 1024;
export const EPUB_TIMEOUT_MS = 30_000;
export const EPUB_MIME = 'application/epub+zip';
export const isEpub = (file) => /\.epub$/i.test(file.name || '') || file.type === EPUB_MIME;
