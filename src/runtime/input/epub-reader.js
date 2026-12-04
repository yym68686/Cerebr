import { readTextDocument } from './document-reader.js';
import { EPUB_MAX_BYTES, EPUB_TIMEOUT_MS } from './epub-limits.js';

export function readEpub(file, { signal } = {}) {
    return readTextDocument(file, {
        signal,
        format: 'epub',
        maxBytes: EPUB_MAX_BYTES,
        timeout: EPUB_TIMEOUT_MS,
        createWorker: () => new Worker(new URL('./epub-worker.js', import.meta.url), { type: 'module' }),
    });
}
