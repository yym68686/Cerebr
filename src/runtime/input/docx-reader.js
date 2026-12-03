import { DOCX_MAX_BYTES, DOCX_TIMEOUT_MS } from './docx-limits.js';
import { readTextDocument } from './document-reader.js';

export function readDocx(file, { signal } = {}) {
    return readTextDocument(file, {
        signal,
        format: 'docx',
        maxBytes: DOCX_MAX_BYTES,
        timeout: DOCX_TIMEOUT_MS,
        createWorker: () => new Worker(new URL('./docx-worker.js', import.meta.url), { type: 'module' }),
    });
}
