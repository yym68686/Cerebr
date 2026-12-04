import { t } from '../../utils/i18n.js';
import { readTextDocument } from './document-reader.js';
import { extraAttachmentSize } from './extra-attachment-formats.js';

export function readExtraAttachment(file, format, signal) {
    const maxBytes = extraAttachmentSize(format);
    if (file.size > maxBytes) {
        return Promise.reject(new Error(t('attachment_too_large', [String(maxBytes / (1024 * 1024))])));
    }
    return readTextDocument(file, {
        signal,
        format: 'attachment',
        maxBytes,
        timeout: 30_000,
        createWorker: () =>
            new Worker(new URL('./extra-attachment-worker.js', import.meta.url), { type: 'module' }),
    });
}
