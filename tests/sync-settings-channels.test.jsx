import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const environment = vi.hoisted(() => ({ desktop: true, extension: false }));
vi.mock('../src/utils/i18n.js', () => ({ t: (key) => key }));
vi.mock('../src/utils/storage-adapter.js', () => ({
    get isExtensionEnvironment() {
        return environment.extension;
    },
}));
vi.mock('../src/runtime/sync/cloud-sync.js', async () => {
    const { createStore } = await import('../src/app/state/store.js');
    return { cloudSyncStore: createStore({}), cloudSyncAction: vi.fn() };
});
vi.mock('../src/runtime/sync/ui-sync.js', async () => {
    const { createStore } = await import('../src/app/state/store.js');
    return {
        desktopSyncStore: createStore({}),
        get isDesktop() {
            return environment.desktop;
        },
        pairDesktop: vi.fn(),
        refreshDesktopPairing: vi.fn(),
        verifyDesktopSync: vi.fn(),
        disconnectDesktopSync: vi.fn(),
    };
});
import { SyncSettings } from '../src/app/components/SyncSettings.jsx';
import {
    desktopSyncStore,
    pairDesktop,
    refreshDesktopPairing,
    verifyDesktopSync,
    disconnectDesktopSync,
} from '../src/runtime/sync/ui-sync.js';
import { cloudSyncStore, cloudSyncAction } from '../src/runtime/sync/cloud-sync.js';
let host, root;
const click = (selector) => act(async () => host.querySelector(selector).click());
const fill = (selector, value) =>
    act(async () => {
        const input = host.querySelector(selector);
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
    });
beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    environment.desktop = true;
    environment.extension = false;
    vi.clearAllMocks();
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    desktopSyncStore.set({
        connected: true,
        peers: 1,
        pairingCode: 'ABCDEF0123',
        localSummary: { chats: 4, messages: 11 },
        verification: null,
        error: null,
    });
    cloudSyncStore.set({
        user: { username: 'demo' },
        connected: true,
        localSummary: { chats: 4, messages: 11 },
        error: null,
    });
});
afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.restoreAllMocks();
});
it('shares one live total and keeps desktop pairing and integrity actions available when connected', async () => {
    await act(async () => root.render(<SyncSettings />));
    expect(host.querySelectorAll('.sync-stat')).toHaveLength(2);
    expect(host.querySelectorAll('.sync-channel')).toHaveLength(2);
    expect(host.querySelector('#local-sync-detail')).toBeNull();
    await click('[aria-controls="local-sync-detail"]');
    expect(refreshDesktopPairing).toHaveBeenCalledOnce();
    expect(host.querySelector('.sync-pairing-code').textContent).toBe('ABCDE F0123');
    await click('#local-sync-detail .sync-actions button');
    expect(verifyDesktopSync).toHaveBeenCalledOnce();
    await click('[aria-controls="local-sync-detail"]');
    expect(host.querySelector('#local-sync-detail')).toBeNull();
});
it('pairs an extension with the entered code and exposes disconnect after connection', async () => {
    environment.desktop = false;
    environment.extension = true;
    desktopSyncStore.set({ connected: false });
    await act(async () => root.render(<SyncSettings />));
    await click('[aria-controls="local-sync-detail"]');
    expect(host.querySelector('button[type="submit"]').disabled).toBe(true);
    await fill('#desktop-pairing-code', 'abcde f0123');
    expect(host.querySelector('button[type="submit"]').disabled).toBe(false);
    await act(async () =>
        host
            .querySelector('#local-sync-detail form')
            .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    );
    expect(pairDesktop).toHaveBeenCalledWith('ABCDEF0123');
    await act(async () => desktopSyncStore.set({ connected: true }));
    expect(host.querySelector('#desktop-pairing-code')).toBeNull();
    await click('.sync-disconnect');
    expect(disconnectDesktopSync).toHaveBeenCalledOnce();
});
it('retains registration behind the cloud login disclosure on the web', async () => {
    environment.desktop = false;
    cloudSyncStore.set({ user: null, connected: false });
    await act(async () => root.render(<SyncSettings />));
    expect(host.querySelector('#desktop-sync-settings')).toBeNull();
    await click('[aria-controls="cloud-sync-auth"]');
    await click('[role="tab"]:nth-child(2)');
    await fill('[autocomplete="username"]', 'new_user@example.test');
    await fill('[type="password"]', 'test-password-123');
    cloudSyncAction.mockResolvedValueOnce({ ok: true });
    await act(async () =>
        host
            .querySelector('#cloud-sync-auth')
            .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    );
    expect(cloudSyncAction).toHaveBeenCalledWith('register', {
        username: 'new_user@example.test',
        password: 'test-password-123',
    });
    expect(host.querySelector('[type="password"]').value).toBe('');
});

it('rejects non-email registration in the form while preserving legacy username login', async () => {
    environment.desktop = false;
    cloudSyncStore.set({ user: null, connected: false });
    await act(async () => root.render(<SyncSettings />));
    await click('[aria-controls="cloud-sync-auth"]');
    await click('[role="tab"]:nth-child(2)');
    const input = host.querySelector('[autocomplete="username"]');
    expect(input.type).toBe('email');
    expect(input.closest('label').textContent).toBe('cloud_sync_email');
    await fill('[autocomplete="username"]', 'existing_user');
    await fill('[type="password"]', 'test-password-123');
    expect(host.querySelector('#cloud-sync-auth').checkValidity()).toBe(false);
    await act(async () => host.querySelector('button[type="submit"]').click());
    expect(cloudSyncAction).not.toHaveBeenCalled();
    await click('[role="tab"]:first-child');
    expect(input.type).toBe('text');
    expect(host.querySelector('#cloud-sync-auth').checkValidity()).toBe(true);
    await act(async () => host.querySelector('button[type="submit"]').click());
    expect(cloudSyncAction).toHaveBeenCalledWith('login', {
        username: 'existing_user',
        password: 'test-password-123',
    });
});

it.each(['register', 'login'])('submits an email account name and password for %s', async (action) => {
    environment.desktop = false;
    cloudSyncStore.set({ user: null, connected: false });
    await act(async () => root.render(<SyncSettings />));
    await click('[aria-controls="cloud-sync-auth"]');
    if (action === 'register') await click('[role="tab"]:nth-child(2)');
    const email = 'longer-than-the-old-username-limit@example.test';
    const username = host.querySelector('[autocomplete="username"]');
    expect(username.maxLength).toBeGreaterThanOrEqual(email.length);
    expect(username.getAttribute('autocapitalize')).toBe('none');
    expect(username.getAttribute('spellcheck')).toBe('false');
    await fill('[autocomplete="username"]', email);
    await fill('[type="password"]', email);
    expect(host.querySelector('#cloud-sync-auth').checkValidity()).toBe(true);
    await act(async () => host.querySelector('button[type="submit"]').click());
    expect(cloudSyncAction).toHaveBeenCalledWith(action, { username: email, password: email });
});

it('keeps extension autofill values without input events and submits the filled credentials', async () => {
    environment.desktop = false;
    environment.extension = true;
    cloudSyncStore.set({ user: null, connected: false });
    await act(async () => root.render(<SyncSettings />));
    await click('[aria-controls="cloud-sync-auth"]');
    const form = host.querySelector('#cloud-sync-auth');
    const username = form.querySelector('[autocomplete="username"]');
    const password = form.querySelector('[autocomplete="current-password"]');
    expect(form.elements.namedItem('username')).toBe(username);
    expect(form.elements.namedItem('password')).toBe(password);
    await fill('[autocomplete="username"]', 'old_user');
    const credentials = { username: 'saved@example.test', password: 'test-password-123' };
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setValue.call(username, credentials.username);
    setValue.call(password, credentials.password);

    await act(async () => cloudSyncStore.set({ error: 'Connection interrupted' }));
    expect(username.value).toBe(credentials.username);
    expect(password.value).toBe(credentials.password);

    cloudSyncAction.mockRejectedValueOnce(new Error('Sign-in failed'));
    await act(async () => form.requestSubmit());
    expect(cloudSyncAction).toHaveBeenLastCalledWith('login', credentials);
    expect(password.value).toBe(credentials.password);

    cloudSyncAction.mockResolvedValueOnce({ ok: true });
    await act(async () => form.requestSubmit());
    expect(cloudSyncAction).toHaveBeenCalledTimes(2);
    expect(cloudSyncAction).toHaveBeenLastCalledWith('login', credentials);
    expect(username.value).toBe(credentials.username);
    expect(password.value).toBe('');
});

it('shows an ordinary disconnected state and a direct download instead of an unavailable-desktop alert', async () => {
    environment.desktop = false;
    environment.extension = true;
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Win32');
    desktopSyncStore.set({ connected: false, error: '无法连接桌面应用，请确认 Cerebr 已启动。' });
    await act(async () => root.render(<SyncSettings />));
    const local = host.querySelector('#desktop-sync-settings');
    expect(local.querySelector('[role="status"]').textContent).toBe('desktop_sync_disconnected');
    expect(local.querySelector('[role="alert"]')).toBeNull();
    expect(local.querySelector('a[download]').href).toBe(
        'https://github.com/yym68686/Cerebr/releases/latest/download/Cerebr-Windows-x64.exe'
    );
    await act(async () => {
        const select = local.querySelector('select');
        select.value = 'darwin-arm64';
        select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(local.querySelector('a[download]').href).toContain('Cerebr-macOS-arm64.dmg');
    await click('[aria-controls="local-sync-detail"]');
    expect(host.querySelector('#desktop-pairing-code')).not.toBeNull();
    await act(async () => desktopSyncStore.set({ error: '配对码无效或已过期' }));
    expect(local.querySelector('[role="alert"]').textContent).toBe('配对码无效或已过期');
    await act(async () => desktopSyncStore.set({ connected: true, error: null }));
    expect(local.querySelector('.sync-desktop-download')).toBeNull();
});

it('keeps the password and shows an error when cloud login does not complete', async () => {
    environment.desktop = false;
    cloudSyncStore.set({ user: null, connected: false });
    await act(async () => root.render(<SyncSettings />));
    await click('[aria-controls="cloud-sync-auth"]');
    await fill('[autocomplete="username"]', 'demo_user');
    await fill('[type="password"]', 'test-password-123');
    cloudSyncAction.mockRejectedValueOnce(new Error('云端同步请求未收到响应。'));

    await act(async () =>
        host
            .querySelector('#cloud-sync-auth')
            .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    );

    expect(host.querySelector('[type="password"]').value).toBe('test-password-123');
    expect(host.querySelector('[role="alert"]').textContent).toBe('云端同步请求未收到响应。');
});
