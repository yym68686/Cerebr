import { t } from '../../utils/i18n.js';

export function readTextDocument(file, { signal, format, maxBytes, timeout, createWorker }) {
    const failure = (reason) => new Error(t(format + '_' + reason));
    const aborted = () => new DOMException('Aborted', 'AbortError');
    if (file.size > maxBytes) return Promise.reject(failure('too_large'));
    return new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(aborted());
        let worker;
        try {
            worker = createWorker();
        } catch {
            return reject(failure('invalid'));
        }
        let settled = false;
        const finish = (error, text) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            signal?.removeEventListener('abort', abort);
            worker.terminate();
            if (error) reject(error);
            else resolve(text);
        };
        const abort = () => finish(aborted());
        const timer = setTimeout(() => finish(failure('timeout')), timeout);
        signal?.addEventListener('abort', abort, { once: true });
        worker.onmessage = ({ data }) => {
            if (data?.error) finish(new Error(t(data.error)));
            else if (typeof data?.text !== 'string' || !data.text.trim()) finish(failure('empty'));
            else finish(null, data.text);
        };
        worker.onerror = (event) => {
            event.preventDefault();
            finish(failure('invalid'));
        };
        worker.onmessageerror = () => finish(failure('invalid'));
        try {
            worker.postMessage(file);
        } catch {
            finish(failure('invalid'));
        }
    });
}
