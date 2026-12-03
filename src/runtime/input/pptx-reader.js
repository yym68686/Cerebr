import { readTextDocument } from './document-reader.js';
import { PPTX_MAX_BYTES, PPTX_TIMEOUT_MS } from './pptx-limits.js';

export function readPptx(file, { signal } = {}) {
    return readTextDocument(file, {
        signal,
        format: 'pptx',
        maxBytes: PPTX_MAX_BYTES,
        timeout: PPTX_TIMEOUT_MS,
        createWorker: () => new Worker(new URL('./pptx-worker.js', import.meta.url), { type: 'module' }),
    });
}
