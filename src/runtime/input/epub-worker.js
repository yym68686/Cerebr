import { extractEpubText } from './epub-parser.js';

self.onmessage = async ({ data: file }) => {
    try {
        self.postMessage({ text: extractEpubText(await file.arrayBuffer()) });
    } catch (error) {
        self.postMessage({ error: /^epub_/.test(error.message) ? error.message : 'epub_invalid' });
    }
};
