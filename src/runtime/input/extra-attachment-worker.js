import { extraAttachmentFormat, extraAttachmentSize } from './extra-attachment-formats.js';
import { extractTextAttachment } from './text-attachment-parser.js';
import { extractXlsxText } from './xlsx-parser.js';

self.onmessage = async ({ data: file }) => {
    try {
        const format = extraAttachmentFormat(file);
        if (!format || file.size > extraAttachmentSize(format)) throw new Error('attachment_invalid');
        const bytes = await file.arrayBuffer();
        const text = format === 'xlsx' ? extractXlsxText(bytes) : extractTextAttachment(bytes, format);
        self.postMessage({ text });
    } catch (error) {
        self.postMessage({
            error: /^attachment_(invalid|too_complex|empty)$/.test(error.message)
                ? error.message
                : 'attachment_invalid',
        });
    }
};
