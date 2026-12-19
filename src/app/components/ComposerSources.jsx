import { t } from '../../utils/i18n.js';
import { Icon } from './Icon.jsx';
import { WebpageIcon } from './WebpageIcon.jsx';

export function ComposerSources({ sources, onManage, onChoosePdf }) {
    if (!sources.selected.length)
        return sources.reserveSources ? (
            <div className="composer-sources composer-sources-loading" aria-hidden="true" style={{ height: sources.reserveHeight || undefined, boxSizing: 'border-box' }}>
                <div className="composer-source-tag" />
            </div>
        ) : null;
    return (
        <div className="composer-sources" aria-label={t('composer_sources')}>
            <div className="composer-source-tags">
                {sources.selected.map((tab) => (
                    <div className="composer-source-tag" key={tab.id}>
                        <button
                            type="button"
                            className="composer-source-title"
                            onClick={tab.needsFile ? () => onChoosePdf(tab) : onManage}
                            title={tab.title || tab.url}
                            aria-label={t(tab.needsFile ? 'pdf_choose_matching' : 'composer_manage_source', [tab.title || tab.url])}
                        >
                            {tab.needsFile ? <Icon name="attachment" /> : <WebpageIcon tab={tab} />}
                            <span>{tab.title || tab.url}</span>
                            {tab.needsFile && <small>{t('pdf_choose_file')}</small>}
                        </button>
                        <button
                            type="button"
                            className="composer-source-remove"
                            onClick={() => void sources.toggle([tab], false)}
                            aria-label={t('composer_remove_source', [tab.title || tab.url])}
                        >
                            <Icon name="close" />
                        </button>
                    </div>
                ))}
            </div>
        </div>
    );
}
