import { useRef, useState, useSyncExternalStore } from 'react';
import { Cloud, RefreshDouble, LogOut, CheckCircle, NavArrowDown } from 'iconoir-react';
import { cloudSyncStore, cloudSyncAction } from '../../runtime/sync/cloud-sync.js';
import { t } from '../../utils/i18n.js';

export function CloudSyncSettings() {
    const state = useSyncExternalStore(cloudSyncStore.subscribe, cloudSyncStore.getSnapshot);
    const [mode, setMode] = useState('login'),
        [expanded, setExpanded] = useState(false),
        [error, setError] = useState(''),
        [busy, setBusy] = useState(false);
    const draft = useRef({ username: '', reauthUsername: null, password: '' });
    const passwordInput = useRef(null);
    const run = async (action, payload) => {
        setBusy(true);
        setError('');
        try {
            await cloudSyncAction(action, payload);
            draft.current.password = '';
            if (passwordInput.current) passwordInput.current.value = '';
            if (action === 'login' || action === 'logout') draft.current.reauthUsername = null;
        } catch (e) {
            setError(e.message);
        } finally {
            setBusy(false);
        }
    };
    const needsLogin = state.needsLogin === true;
    const authMode = needsLogin ? 'login' : mode;
    const accountKey = needsLogin ? 'reauthUsername' : 'username';
    const account = draft.current[accountKey] ?? state.user?.username ?? '';
    const feedback = error || (needsLogin ? t('cloud_sync_login_expired') : state.error);
    const status = state.syncing
        ? 'cloud_sync_syncing'
        : state.connected
          ? 'desktop_sync_connected'
          : state.connecting
            ? 'cloud_sync_connecting'
            : 'desktop_sync_disconnected';
    return (
        <div className="sync-channel" id="cloud-sync-settings">
            <div className="sync-channel-row">
                <Cloud className="sync-channel-icon" aria-hidden="true" />
                <div className="sync-channel-heading">
                    <h3>{t('cloud_sync_channel')}</h3>
                    <span className={`sync-status${state.connected ? ' is-connected' : ''}`} role="status">
                        <i />
                        {t(status)}
                    </span>
                </div>
                <div className="sync-channel-toolbar">
                    {state.user ? (
                        <div className="sync-row-actions sync-actions">
                            {!needsLogin && (
                                <button
                                    className="sync-button"
                                    type="button"
                                    disabled={busy || state.connecting}
                                    onClick={() => run(state.connected ? 'verify' : 'connect')}
                                >
                                    <RefreshDouble className={busy || state.syncing ? 'is-spinning' : ''} />
                                    {t(
                                        busy
                                            ? 'cloud_sync_syncing'
                                            : state.connected
                                              ? 'cloud_sync_now'
                                              : 'cloud_sync_reconnect'
                                    )}
                                </button>
                            )}
                            <button
                                type="button"
                                className="sync-icon-button"
                                disabled={busy}
                                title={t('cloud_sync_logout')}
                                aria-label={t('cloud_sync_logout')}
                                onClick={() => run('logout')}
                            >
                                <LogOut />
                            </button>
                        </div>
                    ) : (
                        <button
                            className="sync-button"
                            type="button"
                            aria-expanded={expanded}
                            aria-controls="cloud-sync-auth"
                            onClick={() => setExpanded(!expanded)}
                        >
                            {t('cloud_sync_login')}
                            <NavArrowDown className={expanded ? 'is-expanded' : ''} />
                        </button>
                    )}
                </div>
            </div>
            {state.user ? (
                <div className="sync-channel-secondary">
                    <span className="sync-account">{state.user.username}</span>
                    <div className="sync-channel-meta">
                        <span>
                            {t('sync_last_update')}{' '}
                            <time>
                                {state.lastSyncAt ? new Date(state.lastSyncAt).toLocaleTimeString() : '—'}
                            </time>
                        </span>
                        {state.verification && (
                            <span className="cloud-verification">
                                {state.verification.matches ? <CheckCircle /> : <RefreshDouble />}
                                {t(
                                    state.verification.matches
                                        ? 'sync_integrity_match'
                                        : 'sync_integrity_pending'
                                )}
                            </span>
                        )}
                    </div>
                </div>
            ) : (
                <p className="sync-channel-description">{t('cloud_sync_description')}</p>
            )}
            {(needsLogin || (!state.user && expanded)) && (
                <form
                    className="cloud-auth-form sync-channel-detail"
                    id="cloud-sync-auth"
                    onSubmit={(e) => {
                        e.preventDefault();
                        // Some autofill providers write directly to the fields without firing input events.
                        const fields = new FormData(e.currentTarget);
                        const username = fields.get('username');
                        const password = fields.get('password');
                        draft.current[accountKey] = username;
                        draft.current.password = password;
                        void run(authMode, { username, password });
                    }}
                >
                    {!needsLogin && (
                        <div className="cloud-auth-tabs" role="tablist" aria-label={t('cloud_sync_account')}>
                            {['login', 'register'].map((value) => (
                                <button
                                    key={value}
                                    type="button"
                                    role="tab"
                                    aria-selected={mode === value}
                                    onClick={() => {
                                        setMode(value);
                                        setError('');
                                    }}
                                >
                                    {t(`cloud_sync_${value}`)}
                                </button>
                            ))}
                        </div>
                    )}
                    <div className="cloud-auth-fields">
                        <label>
                            {t(authMode === 'register' ? 'cloud_sync_email' : 'cloud_sync_username')}
                            <input
                                key={accountKey}
                                id="cloud-sync-username"
                                name="username"
                                className="settings-input"
                                type={authMode === 'register' ? 'email' : 'text'}
                                inputMode="email"
                                autoComplete="username"
                                autoCapitalize="none"
                                autoCorrect="off"
                                spellCheck={false}
                                minLength={3}
                                maxLength={254}
                                required
                                defaultValue={account}
                                onChange={(e) => {
                                    draft.current[accountKey] = e.target.value;
                                }}
                            />
                        </label>
                        <label>
                            {t('cloud_sync_password')}
                            <input
                                ref={passwordInput}
                                id="cloud-sync-password"
                                name="password"
                                className="settings-input"
                                type="password"
                                autoComplete={authMode === 'register' ? 'new-password' : 'current-password'}
                                minLength={10}
                                maxLength={128}
                                required
                                defaultValue={draft.current.password}
                                onChange={(e) => {
                                    draft.current.password = e.target.value;
                                }}
                            />
                        </label>
                    </div>
                    <button type="submit" className="sync-button is-primary" disabled={busy}>
                        {t(busy ? 'cloud_sync_submitting' : `cloud_sync_${authMode}`)}
                    </button>
                    <p className="cloud-auth-note">{t('cloud_sync_merge_note')}</p>
                </form>
            )}
            {feedback && (
                <div className="sync-error" role="alert">
                    {feedback}
                </div>
            )}
        </div>
    );
}
