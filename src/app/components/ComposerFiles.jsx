import { useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from './Icon.jsx';
import { t } from '../../utils/i18n.js';
import { setDraftFiles } from '../../runtime/input/draft-files.js';
import { isDocx } from '../../runtime/input/docx-limits.js';
import { isPdf } from '../../runtime/input/pdf-limits.js';
import { isPptx } from '../../runtime/input/pptx-limits.js';
import { isEpub } from '../../runtime/input/epub-limits.js';
import { extraAttachmentFormat } from '../../runtime/input/extra-attachment-formats.js';
import { openPdf } from '../state/pdf-preview.js';

const isMarkdownDocument = (file) =>
    isDocx(file) || isPptx(file) || isEpub(file) || ['html', 'htm'].includes(extraAttachmentFormat(file));
const isDocument = (file) => isMarkdownDocument(file) || isPdf(file) || !!extraAttachmentFormat(file);
const downloadSuffix = (file) => {
    if (isMarkdownDocument(file)) return '.md';
    const format = extraAttachmentFormat(file);
    return isPdf(file) || (format && format !== 'md' && format !== 'markdown') ? '.txt' : '';
};

function download(file) {
    const url = URL.createObjectURL(new Blob([file.text], { type: 'text/plain;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = file.name + downloadSuffix(file);
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
}

function DocumentPreview({ file, onClose }) {
    const ref = useRef(null);
    useLayoutEffect(() => {
        const dialog = ref.current;
        const focused = document.activeElement;
        if (dialog.showModal) dialog.showModal();
        else dialog.setAttribute('open', '');
        return () => {
            dialog.close?.();
            if (focused?.isConnected) focused.focus({ preventScroll: true });
        };
    }, []);
    return createPortal(
        <dialog
            ref={ref}
            className="document-text-preview"
            aria-label={file.name}
            onCancel={onClose}
            onClose={onClose}
            onKeyDown={(event) => {
                if (event.key !== 'Escape') return;
                event.preventDefault();
                event.stopPropagation();
                onClose();
            }}
        >
            <header>
                <strong>{file.name}</strong>
                <button type="button" onClick={onClose} aria-label={t('docx_close_preview')}>
                    <Icon name="close" />
                </button>
            </header>
            <pre tabIndex={0}>{file.text}</pre>
            <button type="button" onClick={() => download(file)}>
                {t({ '.txt': 'pdf_download_text', '.md': 'docx_download_text' }[downloadSuffix(file)] || 'attachment_download')}
            </button>
        </dialog>,
        document.body
    );
}

export function TextFiles({ files = [], onRemove }) {
    const [preview, setPreview] = useState(null);
    if (!files.length) return null;
    return (
        <div className="text-file-attachments" aria-label={t('composer_text_files')}>
            {files.map((file, index) => (
                <div className="text-file-chip" key={file.id || index}>
                    <button
                        type="button"
                        className="text-file-label"
                        title={file.name}
                        aria-label={t(isDocument(file) ? 'docx_preview' : 'composer_download_file', [
                            file.name,
                        ])}
                        onClick={() => {
                            if (isPdf(file)) openPdf(file);
                            else if (isDocument(file)) setPreview(file);
                            else download(file);
                        }}
                    >
                        <Icon name="attachment" />
                        <span>{file.name}</span>
                        <small>
                            {file.size < 1024
                                ? `${file.size} B`
                                : file.size < 1024 * 1024
                                  ? `${Math.ceil(file.size / 1024)} KB`
                                  : `${(file.size / (1024 * 1024)).toFixed(1)} MB`}
                        </small>
                    </button>
                    {onRemove && (
                        <button
                            type="button"
                            className="text-file-remove"
                            aria-label={t('composer_remove_file', [file.name])}
                            onClick={() => onRemove(index)}
                        >
                            <Icon name="close" />
                        </button>
                    )}
                </div>
            ))}
            {preview && files.includes(preview) && (
                <DocumentPreview file={preview} onClose={() => setPreview(null)} />
            )}
        </div>
    );
}

export function ComposerFiles({ files = [], pending = [], inputRef }) {
    return (
        <>
            {pending.length > 0 && (
                <div className="text-file-attachments" role="status" aria-label={t('drop_reading')}>
                    {pending.map(file => (
                        <div className="text-file-chip is-loading" key={file.id} aria-busy="true">
                            <span className="text-file-label">
                                <span className="attachment-loading-spinner" aria-hidden="true" />
                                <span>{file.name}</span>
                            </span>
                            <button type="button" className="text-file-remove"
                                aria-label={t('composer_remove_file', [file.name])}
                                onClick={() => {
                                    file.cancel();
                                    inputRef.current.focus({ preventScroll: true });
                                }}>
                                <Icon name="close" />
                            </button>
                        </div>
                    ))}
                </div>
            )}
            <TextFiles
                files={files}
                onRemove={(index) => {
                    setDraftFiles(
                        inputRef.current,
                        files.filter((_, i) => i !== index)
                    );
                    inputRef.current.focus({ preventScroll: true });
                }}
            />
        </>
    );
}
