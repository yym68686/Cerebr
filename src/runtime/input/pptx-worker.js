import { extractPptxText } from './pptx-parser.js';

self.onmessage = async ({ data: file }) => {
    try {
        self.postMessage({ text: extractPptxText(await file.arrayBuffer()) });
    } catch (error) {
        self.postMessage({ error: /^pptx_/.test(error.message) ? error.message : 'pptx_invalid' });
    }
};
