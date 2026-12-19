import { expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { createPackagedManifest } from '../scripts/extension-manifest.mjs';

const chromeManifest = JSON.parse(readFileSync('manifest.json', 'utf8'));
const firefoxManifest = JSON.parse(readFileSync('manifest.firefox.json', 'utf8'));

it('removes Firefox-only declarations from the Chrome package', () => {
    const manifest = createPackagedManifest(chromeManifest, { browser: 'chrome' });
    expect(manifest.background).toEqual({ service_worker: 'background.js', type: 'module' });
    expect(manifest.browser_specific_settings).toBeUndefined();
    expect(manifest.sidebar_action).toBeUndefined();
    expect(manifest.permissions).toContain('sidePanel');
    expect(manifest.side_panel.default_path).toBe('index.html?panel=1');
});

it('removes the unsupported service worker declaration from the Firefox package', () => {
    const manifest = createPackagedManifest(firefoxManifest, { browser: 'firefox' });
    expect(manifest.background).toEqual({ scripts: ['background.js'], type: 'module' });
    expect(manifest.permissions).not.toContain('sidePanel');
    expect(manifest.side_panel).toBeUndefined();
    expect(manifest.sidebar_action).toEqual({ default_panel: 'index.html', open_at_install: false });
});

it('uses the same React entry for native sidebars in Zen checkouts and dist installs', () => {
    for (const source of [chromeManifest, firefoxManifest]) {
        expect(source.sidebar_action).toEqual({ default_panel: 'dist/index.html', open_at_install: false });
        expect(createPackagedManifest(source).sidebar_action.default_panel).toBe('index.html');
    }
});
