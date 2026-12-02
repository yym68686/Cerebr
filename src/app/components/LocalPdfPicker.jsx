import { useEffect, useState } from 'react';
import { isPdf, PDF_MAX_BYTES } from '../../runtime/input/pdf-limits.js';
import { t } from '../../utils/i18n.js';

export function LocalPdfPicker({ url, onLoad }) {
    // Gecko does not allow an extension document to fetch a file: resource.
    const directUrl = location.protocol === 'moz-extension:' ? '' : url;
    const [loading, setLoading] = useState(!!directUrl);
    const [error, setError] = useState('');
    useEffect(() => {
        if (!directUrl) return;
        const controller = new AbortController();
        const { signal } = controller;
        void (async () => {
            const response = await fetch(directUrl, { signal });
            if (!response.ok) throw new Error('Local PDF is unavailable');
            if (Number(response.headers.get('Content-Length')) > PDF_MAX_BYTES) {
                void response.body?.cancel().catch(() => {});
                setError('pdf_too_large');
                return;
            }
            const blob = await response.blob();
            if (signal.aborted) return;
            if (blob.size > PDF_MAX_BYTES) setError('pdf_too_large');
            else onLoad(blob);
        })().catch(() => {
            // Chrome without file access needs an explicit file selection.
        }).finally(() => {
            if (!signal.aborted) setLoading(false);
        });
        return () => controller.abort();
    }, [directUrl, onLoad]);
    if (loading) {
        return (
            <div className="pdf-preview-loading" role="status" aria-label={t('drop_reading')}>
                <span className="pdf-preview-spinner" aria-hidden="true" />
            </div>
        );
    }
    return (
        <div className="pdf-preview-file-picker">
            <label>
                <span>{t('pdf_preview_choose_local')}</span>
                <input
                    type="file"
                    accept=".pdf,application/pdf"
                    onChange={(event) => {
                        const file = event.target.files[0];
                        event.target.value = '';
                        if (!file) return;
                        if (!isPdf(file)) setError('pdf_invalid');
                        else if (file.size > PDF_MAX_BYTES) setError('pdf_too_large');
                        else onLoad(file);
                    }}
                />
            </label>
            {error && <p role="alert">{t(error)}</p>}
        </div>
    );
}
