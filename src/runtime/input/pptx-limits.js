export const PPTX_MAX_BYTES = 50 * 1024 * 1024;
export const PPTX_TIMEOUT_MS = 30_000;
export const PPTX_MIME = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
export const isPptx = (file) => /\.pptx$/i.test(file.name || '') || file.type === PPTX_MIME;
