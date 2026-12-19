import { appAssetUrl } from '../../platform/assets.js';
import {
  SITE_KEY_PLUS,
  canonicalizePositionKey,
  getSiteKeyFromHostname,
  getSiteKeyFromLocation,
  pruneSiteOverridesInPlace,
} from '../../platform/site-key.js';
import { createPluginBridgeMessage, isPluginBridgeMessage } from '../../plugin/bridge/plugin-bridge.js';
import { createPagePluginRuntime } from '../../plugin/page/page-plugin-runtime.js';
import { getBuiltinPagePluginEntries } from '../../plugin/page/page-plugin-registry.js';
import { handleUserScriptPagePluginHostRpc } from '../../plugin/page/user-script-page-plugin-host.js';
import { createBilibiliSubtitleExtractor } from '../../runtime/webpage/bilibili-subtitles.js';

const bilibiliSubtitles = createBilibiliSubtitleExtractor({ getUrl: () => window.location.href });

const SITE_OVERRIDES_KEY = 'panelSiteOverridesV1';
const SIDEBAR_POSITIONS_KEY = 'cerebr_sidebar_positions_v1';
const SIDEBAR_STYLESHEET_PATH = 'styles/components/sidebar.css';
// 迁移：旧版本用单一 key 保存位置，会导致“新网页也沿用旧网页位置”。
// 新版本按“站点级 positionKey（eTLD+1）”保存，确保未拖动过的网页默认靠右。
const SIDEBAR_POSITION_LEGACY_KEY = 'cerebr_sidebar_position_v1';

const SIDEBAR_MARGIN_PX = 8;
const SIDEBAR_DEFAULT_OFFSET_PX = 20;
const SIDEBAR_WIDTH_MIN_PX = 300;
const SIDEBAR_WIDTH_MAX_PX = 800;
const SIDEBAR_HEIGHT_MIN_PX = 240;
let sidebarStylesheetTextPromise = null;

function getSidebarStylesheetText() {
  if (!sidebarStylesheetTextPromise) {
    const stylesheetUrl = appAssetUrl(SIDEBAR_STYLESHEET_PATH);
    sidebarStylesheetTextPromise = fetch(stylesheetUrl, { cache: 'no-store' })
      .then(async (response) => {
        if (!response.ok) {
          throw new Error(`HTTP ${response.status}`);
        }
        return response.text();
      })
      .catch((error) => {
        sidebarStylesheetTextPromise = null;
        throw new Error(`加载侧边栏样式失败: ${error?.message || String(error)}`);
      });
  }

  return sidebarStylesheetTextPromise;
}

function clampSidebarWidth(widthPx, fallbackPx = 430, maxWidthPx = window.innerWidth - SIDEBAR_MARGIN_PX * 2) {
  return clampDimension(widthPx, {
    fallbackPx,
    minPx: SIDEBAR_WIDTH_MIN_PX,
    maxPx: Math.min(SIDEBAR_WIDTH_MAX_PX, maxWidthPx)
  });
}

function clampSidebarHeight(
  heightPx,
  fallbackPx = window.innerHeight - SIDEBAR_DEFAULT_OFFSET_PX * 2,
  maxHeightPx = window.innerHeight - SIDEBAR_MARGIN_PX * 2
) {
  return clampDimension(heightPx, {
    fallbackPx,
    minPx: SIDEBAR_HEIGHT_MIN_PX,
    maxPx: maxHeightPx
  });
}

function clampDimension(valuePx, { fallbackPx, minPx, maxPx }) {
  const resolvedMax = Math.max(120, Number.isFinite(maxPx) ? maxPx : minPx);
  const resolvedMin = Math.min(minPx, resolvedMax);
  const resolvedFallback = Number.isFinite(fallbackPx) ? fallbackPx : resolvedMax;
  if (!Number.isFinite(valuePx)) {
    return Math.min(Math.max(resolvedFallback, resolvedMin), resolvedMax);
  }
  return Math.min(Math.max(valuePx, resolvedMin), resolvedMax);
}


class CerebrSidebar {
  constructor() {
    this.selectionToken = crypto.randomUUID();
    this.isVisible = false;
    this.sidebarWidth = 430;
    this.sidebarHeight = null;
    this.defaultSidebarWidth = 430;
    this.sidebarLeft = null;
    this.sidebarTop = null;
    this.initialized = false;
    this.siteKey = getSiteKeyFromLocation(window.location);
    // 位置保存键：按“站点(eTLD+1)”统一，避免 www/mobile 子域导致位置在同一网站间跳变
    this.positionKey = canonicalizePositionKey(getSiteKeyFromHostname(window.location.hostname, 1) || this.siteKey);
    this.pageKey = window.location.origin + window.location.pathname;
    this.lastUrl = window.location.href;
    this.sidebar = null;
    this.content = null;
    this.iframe = null;
    this.pluginLayer = null;
    this.iframeReady = false;
    this.pendingIframeCommands = [];
    this.inputFocusRetryToken = 0;
    this.inputFocusRetryTimeoutIds = [];
    this.inputFocusLoadListener = null;
    this.hideTimeout = null;
    this.dragging = false;
    this.dragOrigin = null;
    this.saveStateDebounced = this.debounce(() => void this.saveState(), 250);
    this.saveDimensionsDebounced = this.debounce((options) => void this.saveDimensions(options), 250);
    this.savePositionDebounced = this.debounce(() => void this.savePosition(), 250);
    this.handleSidebarTransitionEnd = (event) => {
      if (!this.sidebar || event.target !== this.sidebar || event.propertyName !== 'transform') {
        return;
      }
      if (!this.isVisible) {
        if (this.hideTimeout) {
          clearTimeout(this.hideTimeout);
          this.hideTimeout = null;
        }
        this.sidebar.style.display = 'none';
      }
    };
    this.readyPromise = this.initializeSidebar();
    this.setupDragAndDrop(); // 添加拖放事件监听器
  }

  async loadWidth() {
    try {
      const { [SITE_OVERRIDES_KEY]: overridesRaw } = await chrome.storage.sync.get(SITE_OVERRIDES_KEY);
      const overrides = overridesRaw && typeof overridesRaw === 'object' ? overridesRaw : {};

      const siteOverride = this.siteKey ? overrides?.[this.siteKey] : null;
      const overrideWidth = Number(siteOverride?.sidebarWidth);
      if (Number.isFinite(overrideWidth)) {
        this.sidebarWidth = clampSidebarWidth(overrideWidth, this.defaultSidebarWidth);
        return;
      }

      // 迁移：eTLD+1 -> eTLD+2（访问新站点粒度时，继承旧粒度的值）
      if (this.siteKey) {
        const legacySiteKey = getSiteKeyFromHostname(window.location.hostname, 1);
        if (legacySiteKey && legacySiteKey !== this.siteKey) {
          const legacyWidth = Number(overrides?.[legacySiteKey]?.sidebarWidth);
          if (Number.isFinite(legacyWidth)) {
            const migrated = clampSidebarWidth(legacyWidth, this.defaultSidebarWidth);
            this.sidebarWidth = migrated;
            overrides[this.siteKey] = {
              ...(overrides?.[this.siteKey] && typeof overrides[this.siteKey] === 'object' ? overrides[this.siteKey] : {}),
              sidebarWidth: migrated,
              updatedAt: Date.now()
            };
            pruneSiteOverridesInPlace(overrides);
            await chrome.storage.sync.set({ [SITE_OVERRIDES_KEY]: overrides });
            return;
          }
        }
      }

      // 迁移：旧版本按“页面”保存宽度，若当前页面存在旧宽度，则升级为“站点”覆盖
      if (this.siteKey) {
        const legacy = await chrome.storage.local.get('sidebarStates');
        const legacyWidth = Number(legacy?.sidebarStates?.[this.pageKey]?.width);
        if (Number.isFinite(legacyWidth)) {
          const migrated = clampSidebarWidth(legacyWidth, this.defaultSidebarWidth);
          this.sidebarWidth = migrated;
          overrides[this.siteKey] = {
            ...(overrides?.[this.siteKey] && typeof overrides[this.siteKey] === 'object' ? overrides[this.siteKey] : {}),
            sidebarWidth: migrated,
            updatedAt: Date.now()
          };
          pruneSiteOverridesInPlace(overrides);
          await chrome.storage.sync.set({ [SITE_OVERRIDES_KEY]: overrides });
          return;
        }
      }

      // 默认宽度始终为“双击复位”的宽度，不应被其他站点的调整影响
      this.sidebarWidth = this.defaultSidebarWidth;
    } catch (error) {
      console.error('加载侧边栏宽度失败:', error);
      this.sidebarWidth = this.defaultSidebarWidth;
    }
  }

  async loadHeight() {
    try {
      const { [SITE_OVERRIDES_KEY]: overridesRaw } = await chrome.storage.sync.get(SITE_OVERRIDES_KEY);
      const overrides = overridesRaw && typeof overridesRaw === 'object' ? overridesRaw : {};

      const siteOverride = this.siteKey ? overrides?.[this.siteKey] : null;
      const overrideHeight = Number(siteOverride?.sidebarHeight);
      if (Number.isFinite(overrideHeight)) {
        this.sidebarHeight = clampSidebarHeight(overrideHeight, this.getDefaultSidebarHeight());
        return;
      }

      if (this.siteKey) {
        const legacySiteKey = getSiteKeyFromHostname(window.location.hostname, 1);
        if (legacySiteKey && legacySiteKey !== this.siteKey) {
          const legacyHeight = Number(overrides?.[legacySiteKey]?.sidebarHeight);
          if (Number.isFinite(legacyHeight)) {
            const migrated = clampSidebarHeight(legacyHeight, this.getDefaultSidebarHeight());
            this.sidebarHeight = migrated;
            overrides[this.siteKey] = {
              ...(overrides?.[this.siteKey] && typeof overrides[this.siteKey] === 'object' ? overrides[this.siteKey] : {}),
              sidebarHeight: migrated,
              updatedAt: Date.now()
            };
            pruneSiteOverridesInPlace(overrides);
            await chrome.storage.sync.set({ [SITE_OVERRIDES_KEY]: overrides });
            return;
          }
        }
      }

      this.sidebarHeight = null;
    } catch (error) {
      console.error('加载侧边栏高度失败:', error);
      this.sidebarHeight = null;
    }
  }

  debounce(fn, waitMs) {
    let timeoutId = null;
    return (...args) => {
      if (timeoutId) clearTimeout(timeoutId);
      timeoutId = setTimeout(() => fn(...args), waitMs);
    };
  }

  async saveState() {
    try {
      const states = await chrome.storage.local.get('sidebarStates') || { sidebarStates: {} };
      if (!states.sidebarStates) {
        states.sidebarStates = {};
      }
      states.sidebarStates[this.pageKey] = {
        isVisible: this.isVisible,
        updatedAt: Date.now()
      };

      // 防止无限增长：保留最近使用的 100 条
      const entries = Object.entries(states.sidebarStates);
      const MAX_ENTRIES = 100;
      if (entries.length > MAX_ENTRIES) {
        entries
          .sort((a, b) => (b[1]?.updatedAt || 0) - (a[1]?.updatedAt || 0))
          .slice(MAX_ENTRIES)
          .forEach(([key]) => {
            delete states.sidebarStates[key];
          });
      }

      await chrome.storage.local.set(states);
    } catch (error) {
      console.error('保存侧边栏状态失败:', error);
    }
  }

  getDefaultSidebarHeight() {
    return clampSidebarHeight(window.innerHeight - SIDEBAR_DEFAULT_OFFSET_PX * 2, window.innerHeight - SIDEBAR_DEFAULT_OFFSET_PX * 2);
  }

  getMaxSidebarWidthForCurrentAnchor() {
    if (Number.isFinite(this.sidebarLeft)) {
      return window.innerWidth - SIDEBAR_MARGIN_PX * 2;
    }
    return window.innerWidth - SIDEBAR_DEFAULT_OFFSET_PX - SIDEBAR_MARGIN_PX;
  }

  getMaxSidebarHeightForCurrentAnchor() {
    if (Number.isFinite(this.sidebarTop)) {
      return window.innerHeight - SIDEBAR_MARGIN_PX * 2;
    }
    return window.innerHeight - SIDEBAR_DEFAULT_OFFSET_PX - SIDEBAR_MARGIN_PX;
  }

  getAppliedSidebarWidth(maxWidthPx = this.getMaxSidebarWidthForCurrentAnchor()) {
    return clampSidebarWidth(this.sidebarWidth, this.defaultSidebarWidth, maxWidthPx);
  }

  getAppliedSidebarHeight(maxHeightPx = this.getMaxSidebarHeightForCurrentAnchor()) {
    return clampSidebarHeight(this.sidebarHeight, this.getDefaultSidebarHeight(), maxHeightPx);
  }

  async saveDimensions({ persistWidth = true, persistHeight = true } = {}) {
    try {
      const { [SITE_OVERRIDES_KEY]: overridesRaw } = await chrome.storage.sync.get(SITE_OVERRIDES_KEY);
      const overrides = overridesRaw && typeof overridesRaw === 'object' ? overridesRaw : {};

      if (!this.siteKey) return;
      const existing = overrides?.[this.siteKey] && typeof overrides[this.siteKey] === 'object'
        ? overrides[this.siteKey]
        : {};
      const nextOverride = {
        ...existing,
        updatedAt: Date.now()
      };

      if (persistWidth) {
        const width = this.getAppliedSidebarWidth();
        this.sidebarWidth = width;
        nextOverride.sidebarWidth = width;
      }

      if (persistHeight) {
        const height = Number.isFinite(this.sidebarHeight) ? this.getAppliedSidebarHeight() : null;
        this.sidebarHeight = height;
        if (height === null) {
          delete nextOverride.sidebarHeight;
        } else {
          nextOverride.sidebarHeight = height;
        }
      }

      if (!persistHeight && !('sidebarHeight' in existing)) {
        delete nextOverride.sidebarHeight;
      }

      overrides[this.siteKey] = nextOverride;
      pruneSiteOverridesInPlace(overrides);
      await chrome.storage.sync.set({ [SITE_OVERRIDES_KEY]: overrides });
    } catch (error) {
      console.error('保存侧边栏尺寸失败:', error);
    }
  }

  async loadState() {
    try {
      await this.loadWidth();
      await this.loadHeight();
      await this.loadPosition();
      const states = await chrome.storage.local.get('sidebarStates');
      const state = states?.sidebarStates?.[this.pageKey];
      this.isVisible = !!state?.isVisible && (await chrome.runtime.sendMessage({ type: 'GET_PANEL_MODE' })) !== 'sidebar';

      if (this.isVisible) {
        this.sidebar.style.display = 'block';
        this.sidebar.classList.add('visible');
        this.requestInputFocus({ ensurePageLoadRetry: true });
      } else {
        this.sidebar.classList.remove('visible');
        this.sidebar.style.display = 'none';
      }

      this.applySidebarDimensions();
    } catch (error) {
      console.error('加载侧边栏状态失败:', error);
    }
  }

  applySidebarDimensions() {
    if (!this.sidebar) return;
    this.sidebar.style.width = `${this.getAppliedSidebarWidth()}px`;
    this.sidebar.style.height = `${this.getAppliedSidebarHeight()}px`;
    this.applySidebarPosition();
  }

  async loadPosition() {
    try {
      const positionKey = this.positionKey || this.pageKey;
      if (!positionKey) return;

      const result = await chrome.storage.local.get([SIDEBAR_POSITIONS_KEY, SIDEBAR_POSITION_LEGACY_KEY]);
      const map = result?.[SIDEBAR_POSITIONS_KEY] && typeof result[SIDEBAR_POSITIONS_KEY] === 'object'
        ? result[SIDEBAR_POSITIONS_KEY]
        : {};

      const readFromMap = (key) => {
        if (!key) return null;
        const value = map?.[key];
        const left = Number(value?.left);
        const top = Number(value?.top);
        if (!Number.isFinite(left) || !Number.isFinite(top)) return null;
        const updatedAt = Number(value?.updatedAt) || 0;
        return { left, top, key, updatedAt };
      };

      // 一旦站点级 positionKey 有值，就不要再让“旧的 pageKey”等覆盖它，否则同站点不同页面会偶尔跳位。
      const direct = readFromMap(positionKey);
      if (direct) {
        this.sidebarLeft = direct.left;
        this.sidebarTop = direct.top;
        return;
      }

      // Twitter/X 兼容：历史上可能分别保存过 twitter.com 与 x.com
      const twitterLegacyKey = positionKey === 'x.com' ? 'twitter.com' : null;

      const candidates = [this.siteKey, this.pageKey, twitterLegacyKey]
        .filter(Boolean)
        .map((key) => readFromMap(key))
        .filter(Boolean);

      if (candidates.length) {
        candidates.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
        const resolved = candidates[0];
        this.sidebarLeft = resolved.left;
        this.sidebarTop = resolved.top;

        // 若命中的是旧键，迁移到新的 positionKey，避免同站点不同子域位置不一致
        map[positionKey] = { left: resolved.left, top: resolved.top, updatedAt: Date.now() };
        // 清理触发迁移的旧键，避免未来再次被“误读”为更优先的来源
        if (resolved.key && resolved.key !== positionKey) {
          delete map[resolved.key];
        }
        await chrome.storage.local.set({ [SIDEBAR_POSITIONS_KEY]: map });
        return;
      }

      // 仅对当前站点做一次性迁移：把 legacy 的全局位置写入本 siteKey/pageKey，然后移除 legacy。
      const legacy = result?.[SIDEBAR_POSITION_LEGACY_KEY];
      const legacyLeft = Number(legacy?.left);
      const legacyTop = Number(legacy?.top);
      if (Number.isFinite(legacyLeft) && Number.isFinite(legacyTop)) {
        map[positionKey] = {
          left: legacyLeft,
          top: legacyTop,
          updatedAt: Date.now()
        };
        await chrome.storage.local.set({ [SIDEBAR_POSITIONS_KEY]: map });
        await chrome.storage.local.remove(SIDEBAR_POSITION_LEGACY_KEY);
        this.sidebarLeft = legacyLeft;
        this.sidebarTop = legacyTop;
      }
    } catch {
      // ignore
    }
  }

  async savePosition() {
    try {
      if (!Number.isFinite(this.sidebarLeft) || !Number.isFinite(this.sidebarTop)) return;
      const positionKey = this.positionKey || this.pageKey;
      if (!positionKey) return;

      const result = await chrome.storage.local.get(SIDEBAR_POSITIONS_KEY);
      const map = result?.[SIDEBAR_POSITIONS_KEY] && typeof result[SIDEBAR_POSITIONS_KEY] === 'object'
        ? result[SIDEBAR_POSITIONS_KEY]
        : {};

      map[positionKey] = {
        left: this.sidebarLeft,
        top: this.sidebarTop,
        updatedAt: Date.now()
      };

      // 防止无限增长：保留最近使用的 100 条
      try {
        const entries = Object.entries(map);
        const MAX_ENTRIES = 100;
        if (entries.length > MAX_ENTRIES) {
          entries
            .sort((a, b) => (Number(b[1]?.updatedAt) || 0) - (Number(a[1]?.updatedAt) || 0))
            .slice(MAX_ENTRIES)
            .forEach(([key]) => {
              delete map[key];
            });
        }
      } catch {
        // ignore
      }

      await chrome.storage.local.set({ [SIDEBAR_POSITIONS_KEY]: map });
    } catch {
      // ignore
    }
  }

  getSidebarSizeForClamp() {
    const fallbackWidth = this.getAppliedSidebarWidth();
    const fallbackHeight = this.getAppliedSidebarHeight();
    if (!this.sidebar) return { width: fallbackWidth, height: fallbackHeight };

    const rect = this.sidebar.getBoundingClientRect?.();
    const width = rect?.width ? rect.width : fallbackWidth;
    const height = rect?.height ? rect.height : fallbackHeight;
    return { width, height };
  }

  clampSidebarPosition(left, top) {
    const { width, height } = this.getSidebarSizeForClamp();
    const margin = SIDEBAR_MARGIN_PX;
    const minLeft = margin;
    const minTop = margin;
    const maxLeft = Math.max(margin, window.innerWidth - width - margin);
    const maxTop = Math.max(margin, window.innerHeight - height - margin);
    return {
      left: Math.min(Math.max(left, minLeft), maxLeft),
      top: Math.min(Math.max(top, minTop), maxTop)
    };
  }

  applySidebarPosition() {
    if (!this.sidebar) return;

    // 未拖动过：保持默认右侧，不写入 left，避免在不同站点/不同窗口宽度下产生意外位置
    if (!Number.isFinite(this.sidebarLeft) || !Number.isFinite(this.sidebarTop)) {
      this.sidebar.style.left = 'auto';
      this.sidebar.style.top = '20px';
      this.sidebar.style.right = '20px';
      this.sidebar.style.bottom = 'auto';
      return;
    }

    // sidebarLeft/sidebarTop 表示“用户期望的位置”；apply 时仅做视口内裁剪，避免窗口 resize 时把裁剪后的值写回。
    const desiredLeft = this.sidebarLeft;
    const desiredTop = this.sidebarTop;
    const { left, top } = this.clampSidebarPosition(desiredLeft, desiredTop);

    this.sidebar.style.left = `${left}px`;
    this.sidebar.style.top = `${top}px`;
    this.sidebar.style.right = 'auto';
    this.sidebar.style.bottom = 'auto';
  }

  startDragging(screenX, screenY) {
    if (!this.sidebar || this.dragging || !Number.isFinite(screenX) || !Number.isFinite(screenY)) return;
    this.dragging = true;

    // 以“当前可见位置”为起点（避免 desired 与 clamp 后位置不一致导致拖动抖动/跳动）
    try {
      const rect = this.sidebar.getBoundingClientRect();
      if (Number.isFinite(rect.left) && Number.isFinite(rect.top)) {
        this.sidebarLeft = rect.left;
        this.sidebarTop = rect.top;
      }
    } catch {
      // ignore
    }

    this.dragOrigin = { screenX, screenY, left: this.sidebarLeft, top: this.sidebarTop };
    // The iframe owns pointer capture. Disabling it here can break capture and
    // deliver the rest of the drag to text underneath the moving sidebar.
  }

  dragTo(screenX, screenY) {
    if (!this.sidebar || !this.dragging || !Number.isFinite(screenX) || !Number.isFinite(screenY)) return;
    const origin = this.dragOrigin;
    // Always anchor to pointerdown, never integrate deltas from clamped positions.
    // Do not clamp while the pointer is held: a nearly full-height sidebar
    // would otherwise stop moving vertically while the cursor keeps travelling.
    const nextLeft = origin.left + screenX - origin.screenX;
    const nextTop = origin.top + screenY - origin.screenY;
    this.sidebarLeft = nextLeft;
    this.sidebarTop = nextTop;
    this.sidebar.style.left = `${nextLeft}px`;
    this.sidebar.style.top = `${nextTop}px`;
    this.sidebar.style.right = 'auto';
    this.sidebar.style.bottom = 'auto';
  }

  stopDragging() {
    if (!this.dragging) return;
    this.dragging = false;
    this.dragOrigin = null;
    // Restore the viewport bounds only after release, keeping the panel usable.
    const { left, top } = this.clampSidebarPosition(this.sidebarLeft, this.sidebarTop);
    this.sidebarLeft = left;
    this.sidebarTop = top;
    this.applySidebarPosition();
    this.postMessageToIframe({ type: 'CEREBR_SIDEBAR_DRAG_CANCEL' });

    this.savePositionDebounced();
  }

  resetIframeReadyState({ clearPendingCommands = false } = {}) {
    this.iframeReady = false;
    if (clearPendingCommands) {
      this.pendingIframeCommands = [];
    }
  }

  clearPendingIframeCommands() {
    this.pendingIframeCommands = [];
  }

  postMessageToIframe(message) {
    if (!message || typeof message !== 'object') return false;
    const targetWindow = this.iframe?.contentWindow;
    if (!targetWindow) return false;
    try {
      targetWindow.postMessage(message, '*');
      return true;
    } catch (error) {
      console.error('发送 iframe 消息失败:', error);
      return false;
    }
  }

  createIframe() {
    if (this.iframe) return this.iframe;
    if (!this.content) return null;

    const iframe = document.createElement('iframe');
    iframe.className = 'cerebr-sidebar__iframe';
    iframe.allow = 'clipboard-write';
    this.iframe = iframe;
    this.resetIframeReadyState();
    iframe.addEventListener('load', () => {
      if (iframe !== this.iframe) return;
      this.stopDragging();
      this.resetIframeReadyState();
    });

    this.content.appendChild(iframe);
    this.setupIframeDragMessaging(iframe);
    return iframe;
  }

  createResizeHandle(direction) {
    const handle = document.createElement('div');
    handle.className = `cerebr-sidebar__resize-handle cerebr-sidebar__resize-handle--${direction}`;
    handle.dataset.direction = direction;
    return handle;
  }

  ensureIframeLoaded() {
    const iframe = this.createIframe();
    if (!iframe) return false;

    const iframeUrl = `${appAssetUrl('index.html')}#selectionToken=${this.selectionToken}`;
    if (iframe.getAttribute('src') !== iframeUrl) {
      this.resetIframeReadyState();
      iframe.src = iframeUrl;
    }

    return true;
  }

  sendReadyAwareMessage(message) {
    if (!message || typeof message !== 'object') return false;
    if (this.iframeReady) {
      return this.postMessageToIframe(message);
    }
    this.pendingIframeCommands.push({ ...message });
    if (this.isVisible) {
      this.ensureIframeLoaded();
    }
    return true;
  }

  sendPluginBridgeCommand(command, payload = {}) {
    if (typeof command !== 'string' || !command) return false;
    return this.sendReadyAwareMessage(createPluginBridgeMessage('shell', command, payload));
  }

  clearInputFocusRetries() {
    this.inputFocusRetryToken += 1;

    if (this.inputFocusLoadListener) {
      window.removeEventListener('load', this.inputFocusLoadListener);
      this.inputFocusLoadListener = null;
    }

    if (this.inputFocusRetryTimeoutIds.length > 0) {
      for (const timeoutId of this.inputFocusRetryTimeoutIds) {
        clearTimeout(timeoutId);
      }
      this.inputFocusRetryTimeoutIds = [];
    }

    return this.inputFocusRetryToken;
  }

  scheduleInputFocusRetries(delaysMs, requestToken, focusInput) {
    for (const delayMs of delaysMs) {
      const timeoutId = window.setTimeout(() => {
        this.inputFocusRetryTimeoutIds = this.inputFocusRetryTimeoutIds.filter((id) => id !== timeoutId);
        if (requestToken !== this.inputFocusRetryToken || !this.isVisible) return;
        focusInput();
      }, delayMs);

      this.inputFocusRetryTimeoutIds.push(timeoutId);
    }
  }

  requestInputFocus({ ensurePageLoadRetry = false } = {}) {
    if (!this.isVisible) return false;

    const focusInput = () => {
      if (!this.isVisible) return;
      this.sendReadyAwareMessage({ type: 'FOCUS_INPUT' });
    };

    const requestToken = this.clearInputFocusRetries();
    focusInput();

    if (!ensurePageLoadRetry) {
      return true;
    }

    if (document.readyState === 'complete') {
      this.scheduleInputFocusRetries([300, 1200], requestToken, focusInput);
    } else {
      this.inputFocusLoadListener = () => {
        this.inputFocusLoadListener = null;
        if (requestToken !== this.inputFocusRetryToken || !this.isVisible) return;
        focusInput();
        this.scheduleInputFocusRetries([300, 1200], requestToken, focusInput);
      };
      window.addEventListener('load', this.inputFocusLoadListener, { once: true });
    }

    return true;
  }

  flushPendingIframeCommands() {
    if (!this.iframeReady || !this.iframe?.contentWindow || this.pendingIframeCommands.length === 0) {
      return;
    }

    const pending = this.pendingIframeCommands.splice(0);
    for (const message of pending) {
      if (!this.postMessageToIframe(message)) {
        this.pendingIframeCommands.unshift(message);
        break;
      }
    }
  }

  setupIframeDragMessaging(iframe) {
    if (!iframe) return;
    if (this.__cerebrIframeDragMessagingAttached) return;
    this.__cerebrIframeDragMessagingAttached = true;

    const onMessage = (event) => {
      if (!this.sidebar || !this.iframe) return;
      if (event.source !== this.iframe.contentWindow) return;
      const data = event.data;
      if (!data || typeof data !== 'object') return;

      if (data.type === 'CEREBR_IFRAME_READY') {
        this.iframeReady = true;
        this.flushPendingIframeCommands();
        return;
      }

      if (data.type === 'CEREBR_SIDEBAR_DRAG_START') {
        if (!this.isVisible) return;
        this.startDragging(data.screenX, data.screenY);
        return;
      }

      if (data.type === 'CEREBR_SIDEBAR_DRAG_MOVE') {
        if (!this.isVisible) return;
        if (!this.dragging) return;
        this.dragTo(data.screenX, data.screenY);
        return;
      }

      if (data.type === 'CEREBR_SIDEBAR_DRAG_END') {
        this.stopDragging();
      }
    };

    window.addEventListener('message', onMessage);
    window.addEventListener('blur', () => this.stopDragging());
    window.addEventListener('resize', () => {
      this.stopDragging();
      this.applySidebarDimensions();
    });
  }

  async initializeSidebar() {
    try {
      // console.log('开始初始化侧边栏');
      const container = document.createElement('cerebr-root');
      this.container = container;

      // 防止外部JavaScript访问和修改我们的元素
      Object.defineProperty(container, 'remove', {
        configurable: false,
        writable: false,
        value: () => {
          console.log('阻止移除侧边栏');
          return false;
        }
      });

      // 使用closed模式的shadowRoot以增加隔离性
      const shadow = container.attachShadow({ mode: 'closed' });

      const style = document.createElement('style');
      style.textContent = await getSidebarStylesheetText();

      this.sidebar = document.createElement('div');
      this.sidebar.className = 'cerebr-sidebar';
      this.sidebar.style.display = 'none';
      this.sidebar.addEventListener('transitionend', this.handleSidebarTransitionEnd);

      // 防止外部JavaScript访问和修改侧边栏
      Object.defineProperty(this.sidebar, 'remove', {
        configurable: false,
        writable: false,
        value: () => {
          console.log('阻止移除侧边栏');
          return false;
        }
      });

      const header = document.createElement('div');
      header.className = 'cerebr-sidebar__header';

      const resizeHandles = [
        this.createResizeHandle('top'),
        this.createResizeHandle('left'),
        this.createResizeHandle('top-left'),
        this.createResizeHandle('top-right'),
        this.createResizeHandle('bottom-left'),
        this.createResizeHandle('bottom-right')
      ];

      const pluginLayer = document.createElement('div');
      pluginLayer.className = 'cerebr-plugin-layer';
      this.pluginLayer = pluginLayer;

      const content = document.createElement('div');
      content.className = 'cerebr-sidebar__content';
      this.content = content;
      this.sidebar.appendChild(header);
      for (const resizeHandle of resizeHandles) {
        this.sidebar.appendChild(resizeHandle);
      }
      this.sidebar.appendChild(content);

      shadow.appendChild(style);
      shadow.appendChild(pluginLayer);
      shadow.appendChild(this.sidebar);

      // 先加载状态
      await this.loadState();

      // 添加到文档并保护它
      const root = document.documentElement;
      root.appendChild(container);

      // 使用MutationObserver确保我们的元素不会被移除
      const observer = new MutationObserver((mutations) => {
        for (const mutation of mutations) {
          if (mutation.type === 'childList') {
            const removedNodes = Array.from(mutation.removedNodes);
            if (removedNodes.includes(container)) {
              console.log('检测到侧边栏被移除，正在恢复...');
              root.appendChild(container);
            }
          }
        }
      });

      observer.observe(root, {
        childList: true
      });

      // console.log('侧边栏已添加到文档');

      if (this.isVisible) {
        this.ensureIframeLoaded();
      }

      this.setupEventListeners(resizeHandles);

      // 使用 requestAnimationFrame 确保状态已经应用
      await new Promise((resolve) => {
        requestAnimationFrame(() => {
          this.sidebar.classList.add('initialized');
          this.initialized = true;
          // console.log('侧边栏初始化完成');
          resolve();
        });
      });
    } catch (error) {
      console.error('初始化侧边栏失败:', error);
    }
  }

  setupEventListeners(resizeHandles) {
    let resizeState = null;
    let activeHandle = null;
    let activePointerId = null;
    let iframePointerEventsBeforeResize = null;

    const handlePointerMove = (e) => {
      if (!resizeState) return;

      const { direction, startRect, startX, startY } = resizeState;
      const diffX = e.clientX - startX;
      const diffY = e.clientY - startY;
      const resizingFromLeft = direction.includes('left');
      const resizingFromRight = direction.includes('right');
      const resizingFromTop = direction.includes('top');
      const resizingFromBottom = direction.includes('bottom');

      const nextWidthRaw = resizingFromLeft
        ? startRect.width - diffX
        : resizingFromRight
          ? startRect.width + diffX
          : startRect.width;
      const nextHeightRaw = resizingFromTop
        ? startRect.height - diffY
        : resizingFromBottom
          ? startRect.height + diffY
          : startRect.height;

      const maxWidth = resizingFromLeft
        ? startRect.right - SIDEBAR_MARGIN_PX
        : resizingFromRight
          ? window.innerWidth - startRect.left - SIDEBAR_MARGIN_PX
          : this.getMaxSidebarWidthForCurrentAnchor();
      const maxHeight = resizingFromTop
        ? startRect.bottom - SIDEBAR_MARGIN_PX
        : resizingFromBottom
          ? window.innerHeight - startRect.top - SIDEBAR_MARGIN_PX
          : this.getMaxSidebarHeightForCurrentAnchor();

      const nextWidth = clampSidebarWidth(nextWidthRaw, startRect.width, maxWidth);
      const nextHeight = clampSidebarHeight(nextHeightRaw, startRect.height, maxHeight);
      const nextLeft = resizingFromLeft ? startRect.right - nextWidth : startRect.left;
      const nextTop = resizingFromTop ? startRect.bottom - nextHeight : startRect.top;

      resizeState.didChange =
        Math.abs(nextWidth - startRect.width) > 0.5 ||
        Math.abs(nextHeight - startRect.height) > 0.5 ||
        Math.abs(nextLeft - startRect.left) > 0.5 ||
        Math.abs(nextTop - startRect.top) > 0.5;

      if (resizingFromLeft || resizingFromRight) {
        this.sidebarWidth = nextWidth;
      }
      if (resizingFromTop || resizingFromBottom) {
        this.sidebarHeight = nextHeight;
      }
      this.sidebarLeft = nextLeft;
      this.sidebarTop = nextTop;
      this.applySidebarDimensions();
    };

    const stopResizing = () => {
      if (!resizeState) return;
      const direction = resizeState.direction || '';
      const didChange = !!resizeState.didChange;
      resizeState = null;
      window.removeEventListener('pointermove', handlePointerMove, true);
      if (activePointerId !== null) {
        try {
          activeHandle?.releasePointerCapture(activePointerId);
        } catch {
          // ignore
        }
        activePointerId = null;
      }
      activeHandle = null;
      const iframe = this.sidebar?.querySelector('.cerebr-sidebar__iframe');
      if (iframe) {
        iframe.style.pointerEvents = iframePointerEventsBeforeResize ?? '';
      }
      iframePointerEventsBeforeResize = null;
      document.documentElement.style.cursor = '';
      document.documentElement.style.userSelect = '';
      if (didChange) {
        this.saveDimensionsDebounced({
          persistWidth: direction.includes('left') || direction.includes('right'),
          persistHeight: direction.includes('top') || direction.includes('bottom')
        });
        this.savePositionDebounced();
      }
    };

    const bindResizeHandle = (resizeHandle) => {
      resizeHandle.addEventListener('pointerdown', (e) => {
        if (e.button !== 0 || !this.sidebar) return;
        e.preventDefault();

        const rect = this.sidebar.getBoundingClientRect();
        resizeState = {
          direction: resizeHandle.dataset.direction || '',
          didChange: false,
          startX: e.clientX,
          startY: e.clientY,
          startRect: {
            left: rect.left,
            top: rect.top,
            right: rect.right,
            bottom: rect.bottom,
            width: rect.width,
            height: rect.height
          }
        };
        activeHandle = resizeHandle;
        activePointerId = e.pointerId;
        try {
          resizeHandle.setPointerCapture(activePointerId);
        } catch {
          // ignore
        }

        // 防止指针进入 iframe 后事件丢失（iframe 是独立文档，会“吃掉” move/up）
        const iframe = this.sidebar?.querySelector('.cerebr-sidebar__iframe');
        if (iframe) {
          iframePointerEventsBeforeResize = iframe.style.pointerEvents;
          iframe.style.pointerEvents = 'none';
        }
        document.documentElement.style.cursor = window.getComputedStyle(resizeHandle).cursor || '';
        document.documentElement.style.userSelect = 'none';
        window.addEventListener('pointermove', handlePointerMove, true);
        window.addEventListener('pointerup', stopResizing, { once: true, capture: true });
        window.addEventListener('pointercancel', stopResizing, { once: true, capture: true });
      }, { passive: false });

      resizeHandle.addEventListener('dblclick', () => {
        const direction = resizeHandle.dataset.direction || '';
        const rect = this.sidebar.getBoundingClientRect();
        const fromLeft = direction.includes('left');
        const fromTop = direction.includes('top');
        if (direction.includes('left') || direction.includes('right')) {
          this.sidebarWidth = clampSidebarWidth(this.defaultSidebarWidth, this.defaultSidebarWidth,
            fromLeft ? rect.right - SIDEBAR_MARGIN_PX : window.innerWidth - rect.left - SIDEBAR_MARGIN_PX);
        }
        if (direction.includes('top') || direction.includes('bottom')) {
          const defaultHeight = this.getDefaultSidebarHeight();
          const height = clampSidebarHeight(defaultHeight, defaultHeight,
            fromTop ? rect.bottom - SIDEBAR_MARGIN_PX : window.innerHeight - rect.top - SIDEBAR_MARGIN_PX);
          this.sidebarHeight = height === defaultHeight ? null : height;
        }
        // Match a drag from this handle: keep the opposite edge stationary.
        // After widening from the left, a saved left coordinate must move too;
        // changing only width would pull the right edge away from the page edge.
        this.sidebarLeft = fromLeft ? rect.right - this.getAppliedSidebarWidth() : rect.left;
        this.sidebarTop = fromTop ? rect.bottom - this.getAppliedSidebarHeight() : rect.top;
        this.applySidebarDimensions();
        this.saveDimensionsDebounced({
          persistWidth: direction.includes('left') || direction.includes('right'),
          persistHeight: direction.includes('top') || direction.includes('bottom')
        });
        this.savePositionDebounced();
      });
    };

    for (const resizeHandle of resizeHandles) {
      bindResizeHandle(resizeHandle);
    }

    window.addEventListener('blur', stopResizing);
  }

  toggle() {
    if (!this.initialized) return;

    try {
      // 在改变可见性之前保存旧状态
      const wasVisible = this.isVisible;
      this.isVisible = !this.isVisible;

      // 更新DOM状态
      if (this.isVisible) {
        if (this.hideTimeout) {
          clearTimeout(this.hideTimeout);
          this.hideTimeout = null;
        }
        this.ensureIframeLoaded();
        this.sidebar.style.display = 'block';
        this.sidebar.classList.add('visible');
      } else {
        this.stopDragging();
        this.clearInputFocusRetries();
        this.clearPendingIframeCommands();
        this.sidebar.classList.remove('visible');

        if (this.hideTimeout) {
          clearTimeout(this.hideTimeout);
          this.hideTimeout = null;
        }

        this.sidebar.style.display = 'none';
      }

      // 保存状态
      this.saveStateDebounced();

      // 如果从不可见变为可见，通知iframe并聚焦输入框
      if (!wasVisible && this.isVisible) {
        this.requestInputFocus({ ensurePageLoadRetry: true });
      }
    } catch (error) {
      console.error('切换侧边栏失败:', error);
    }
  }

  open() {
    if (!this.initialized) return false;
    if (!this.isVisible) {
      this.toggle();
    } else {
      this.ensureIframeLoaded();
    }
    return true;
  }

  setupDragAndDrop() {
    // console.log('初始化拖放功能');

    // 存储最后一次拖动的图片信息（仅在确实拖入侧边栏后再取数据）
    let lastDraggedImage = null;


    const getImageDataFromElement = async (imgEl) => {
      const src = imgEl?.currentSrc || imgEl?.src;
      if (!src) return null;

      try {
        const response = await fetch(src);
        const blob = await response.blob();
        const base64Data = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onloadend = () => resolve(reader.result);
          reader.onerror = () => reject(new Error('读取图片失败'));
          reader.readAsDataURL(blob);
        });
        return {
          type: 'image',
          data: base64Data,
          name: imgEl?.alt || imgEl?.title || '拖放图片'
        };
      } catch (error) {
        // fetch 失败时尝试 canvas（跨域图片可能会失败）
        try {
          const canvas = document.createElement('canvas');
          canvas.width = imgEl.naturalWidth || imgEl.width;
          canvas.height = imgEl.naturalHeight || imgEl.height;
          const ctx = canvas.getContext('2d');
          ctx.drawImage(imgEl, 0, 0);
          const base64Data = canvas.toDataURL('image/png');
          return {
            type: 'image',
            data: base64Data,
            name: imgEl?.alt || imgEl?.title || '拖放图片'
          };
        } catch (canvasError) {
          console.error('拖放图片读取失败:', error, canvasError);
          return null;
        }
      }
    };

    // 监听页面上的所有图片（仅记录引用；真正取数延后到拖入侧边栏后）
    document.addEventListener('dragstart', (e) => {
      const img = e.target?.closest?.('img');
      if (!img) return;
      lastDraggedImage = img;
      try {
        e.dataTransfer?.setData?.('text/uri-list', img.currentSrc || img.src || '');
        e.dataTransfer?.setData?.('application/x-cerebr-page-image', '1');
        e.dataTransfer.effectAllowed = 'copy';
      } catch {
        // ignore
      }
    }, { capture: true });

    // The iframe acknowledges an actual drop before we fetch the image. This
    // also avoids duplicate insertion when the browser provides a File itself.
    window.addEventListener('message', (event) => {
      const iframe = this.sidebar?.querySelector('.cerebr-sidebar__iframe');
      if (!iframe || event.source !== iframe.contentWindow || event.data?.type !== 'CEREBR_DROP_PAGE_IMAGE' ||
          typeof event.data.requestId !== 'string' || !lastDraggedImage || !this.isVisible) return;
      const image = lastDraggedImage;
      lastDraggedImage = null;
      void getImageDataFromElement(image).then(imageData => {
        iframe.contentWindow.postMessage({type:'CEREBR_DROP_PAGE_IMAGE_RESULT', requestId:event.data.requestId, imageData}, '*');
      }).catch(() => {
        iframe.contentWindow.postMessage({type:'CEREBR_DROP_PAGE_IMAGE_RESULT', requestId:event.data.requestId}, '*');
      });
    });
    document.addEventListener('dragend', () => {
      const image = lastDraggedImage;
      setTimeout(() => { if (lastDraggedImage === image) lastDraggedImage = null; }, 1000);
    });
  }
}

let sidebar = null;
let pagePluginRuntime = null;
let inFlightPageContent = null;
let hasBooted = false;

async function routePluginBridgeMessage(bridgeMessage, bridgeSource = null) {
  if (!isPluginBridgeMessage(bridgeMessage)) {
    return {
      success: false,
      error: 'Invalid bridge message',
    };
  }

  if (bridgeMessage.target === 'shell') {
    return {
      success: sidebar?.sendReadyAwareMessage?.(bridgeMessage) ?? false,
      target: 'shell',
    };
  }

  if (bridgeMessage.target === 'page') {
    if (!pagePluginRuntime?.handleBridgeMessage) {
      return {
        success: false,
        target: 'page',
        error: 'Page plugin runtime unavailable',
      };
    }

    const results = await pagePluginRuntime.handleBridgeMessage(bridgeMessage, bridgeSource);
    return {
      success: true,
      target: 'page',
      results,
    };
  }

  if (bridgeMessage.target === 'background') {
    try {
      const response = await chrome.runtime.sendMessage({
        type: 'PLUGIN_BRIDGE_RELAY',
        bridge: bridgeMessage
      });
      return response || {
        success: true,
        target: 'background',
      };
    } catch (error) {
      return {
        success: false,
        target: 'background',
        error: error?.message || String(error),
      };
    }
  }

  return {
    success: false,
    target: String(bridgeMessage.target || ''),
    error: 'Unsupported bridge target',
  };
}

function handleWindowPluginBridgeMessage(event) {
  const iframeWindow = sidebar?.iframe?.contentWindow || null;
  if (!iframeWindow || event?.source !== iframeWindow) {
    return;
  }
  if (!isPluginBridgeMessage(event?.data)) {
    return;
  }

  void routePluginBridgeMessage(event.data, {
    host: String(event?.data?.meta?.sourceHost || 'shell'),
    pluginId: String(event?.data?.meta?.sourcePluginId || ''),
    origin: String(event?.origin || ''),
  });
}

function handleRuntimeMessage(message, sender, sendResponse) {
    // console.log('content.js 收到消息:', message.type);

    // 处理 PING 消息
    if (message.type === 'PING') {
      sendResponse({
        type: 'PONG',
        timestamp: message.timestamp,
        responseTime: Date.now()
      });
      return true;
    }

    // 处理侧边栏切换命令
    if (message.type === 'HIDE_FLOATING_PANEL') {
        if (sidebar?.isVisible) sidebar.toggle();
        sendResponse({ success: true });
        return true;
    }
    if (message.type === 'TOGGLE_SIDEBAR_onClicked' || message.type === 'TOGGLE_SIDEBAR_toggle_sidebar') {
        try {
            if (sidebar) {
                sidebar.toggle();
                sendResponse({ success: true, status: sidebar.isVisible });
            } else {
                console.error('侧边栏实例不存在');
                sendResponse({ success: false, error: 'Sidebar instance not found' });
            }
        } catch (error) {
            console.error('处理切换命令失败:', error);
            sendResponse({ success: false, error: error.message });
        }
        return true;
    }

	    // 处理获取页面内容请求
	    if (message.type === 'GET_PAGE_CONTENT_INTERNAL') {
	        // console.log('收到获取页面内容请求');
	        const url = window.location.href;
	        if (inFlightPageContent?.url === url) {
	            inFlightPageContent.promise.then(sendResponse).catch(() => sendResponse(null));
	            return true;
	        }

	        const request = { url, promise: extractPageContent(message.skipWaitContent) };
	        inFlightPageContent = request;

	        request.promise.then(content => {
	            sendResponse(content);
	        }).catch(error => {
	            console.error('提取页面内容失败:', error);
	            sendResponse(null);
	        }).finally(() => {
	            if (inFlightPageContent === request) inFlightPageContent = null;
	        });

	        return true;
	    }

	    // 处理 NEW_CHAT 消息
    if (message.type === 'NEW_CHAT') {
	        if (!sidebar?.isVisible) {
	            sendResponse({ success: false, ignored: true, reason: 'SIDEBAR_HIDDEN' });
	            return true;
	        }

	        // 当当前页面就是 Cerebr 网页版时：快捷键由“焦点所在 UI”决定，避免与侧边栏冲突
	        const isCerebrWebAppDocument = () => {
	            return !!(
	                document.getElementById('chat-container') &&
	                document.getElementById('message-input') &&
	                document.getElementById('new-chat')
	            );
	        };
	        if (isCerebrWebAppDocument()) {
	            const sidebarHost = sidebar?.container;
	            const isSidebarFocused = !!sidebarHost && document.activeElement === sidebarHost;
	            if (!isSidebarFocused) {
	                sendResponse({ success: false, ignored: true, reason: 'FOCUS_NOT_IN_SIDEBAR' });
	                return true;
	            }
	        }

	        if (sidebar?.sendReadyAwareMessage({ type: 'NEW_CHAT' })) {
	            sendResponse({ success: true, deferred: !sidebar.iframeReady });
	        } else {
	            sendResponse({ success: false, error: 'Sidebar iframe not found' });
	        }
	        return true;
	    }

    if (message.type === 'GET_PLUGIN_RUNTIME_DIAGNOSTICS') {
      if (!pagePluginRuntime?.getDiagnostics) {
        sendResponse({
          success: false,
          available: false,
          diagnostics: [],
          error: 'Page plugin runtime unavailable',
        });
        return true;
      }

      sendResponse({
        success: true,
        available: true,
        diagnostics: pagePluginRuntime.getDiagnostics(),
        page: {
          url: window.location.href,
          title: document.title || '',
        },
      });
      return true;
    }

    if (message.type === 'PAGE_USER_SCRIPT_PLUGIN_HOST_RPC') {
      (async () => {
        const result = await handleUserScriptPagePluginHostRpc(message);
        if (result) {
          sendResponse(result);
          return;
        }

        sendResponse({
          success: false,
          error: 'Unhandled page user script host RPC',
        });
      })().catch((error) => {
        sendResponse({
          success: false,
          error: error?.message || String(error),
        });
      });
      return true;
    }

    if (message.type === 'PLUGIN_BRIDGE_RELAY') {
      (async () => {
        const result = await routePluginBridgeMessage(message?.bridge, {
          host: String(message?.bridge?.meta?.sourceHost || 'background'),
          pluginId: String(message?.bridge?.meta?.sourcePluginId || ''),
          sender: sender ? {
            url: sender.url || '',
            origin: sender.origin || '',
            documentId: sender.documentId || '',
            frameId: Number.isFinite(Number(sender.frameId)) ? Number(sender.frameId) : null,
            tabId: sender.tab?.id ?? null,
          } : null,
        });
        sendResponse(result);
      })().catch((error) => {
        sendResponse({
          success: false,
          error: error?.message || String(error),
        });
      });
      return true;
    }

    return true;
}

function sendInitMessage(retryCount = 0) {
  const maxRetries = 10;
  const retryDelay = 1000;

  // console.log(`尝试发送初始化消息，第 ${retryCount + 1} 次尝试`);

  chrome.runtime.sendMessage({
    type: 'CONTENT_LOADED',
    url: window.location.href
  }).then(response => {
    // console.log('Background 响应:', response);
  }).catch(error => {
    console.log('发送消息失败:', error);
    if (retryCount < maxRetries) {
      console.log(`${retryDelay}ms 后重试...`);
      setTimeout(() => sendInitMessage(retryCount + 1), retryDelay);
    } else {
      console.error('达最大重试次数，初始化消息发送失败');
    }
  });
}

function attachLifecycleListeners() {
  window.addEventListener('pagehide', bilibiliSubtitles.cancel);
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      setTimeout(sendInitMessage, 500);
    }, { once: true });
  } else {
    setTimeout(sendInitMessage, 500);
  }

  window.addEventListener('error', (event) => {
    if (event.message && event.message.includes('ResizeObserver loop')) {
      // console.debug('忽略 ResizeObserver 警告:', event.message);
      return; // 不记录为错误
    }
    console.error('全局错误:', event.error);
    // 添加更多错误信息记录
    console.error('错误详情:', {
      message: event.message,
      filename: event.filename,
      lineno: event.lineno,
      colno: event.colno,
      type: event.type,
      timeStamp: event.timeStamp,
      eventPhase: event.eventPhase
    });
  });

  window.addEventListener('unhandledrejection', (event) => {
    console.error('未处理的 Promise 拒绝:', event.reason);
  });
}

export function bootContentScript() {
  if (hasBooted) {
    return handleRuntimeMessage;
  }
  hasBooted = true;

  try {
    sidebar = new CerebrSidebar();
    void sidebar?.readyPromise?.then(() => {
      if (!sidebar?.pluginLayer) return;
      pagePluginRuntime = createPagePluginRuntime({
        sidebar,
        overlayLayer: sidebar.pluginLayer,
        pluginEntries: getBuiltinPagePluginEntries().filter((entry) => entry.plugin.id !== 'builtin.selection-action'),
      });
      void import('./page-selection-actions.jsx').then(({ mountPageSelectionActions }) => mountPageSelectionActions({
        onAction: (payload) => {
          sidebar.open();
          return sidebar.sendReadyAwareMessage({ type: 'CEREBR_SELECTION_ACTION', token: sidebar.selectionToken, ...payload });
        },
      })).catch((error) => console.error('Selection Actions failed:', error));
      return pagePluginRuntime.start();
    }).catch((error) => {
      console.error('初始化页面插件运行时失败:', error);
    });
    // console.log('侧边栏实例已创建');
  } catch (error) {
    console.error('创建侧边栏实例失败:', error);
  }

  attachLifecycleListeners();
  window.addEventListener('message', handleWindowPluginBridgeMessage);
  return handleRuntimeMessage;
}


// 修改 extractPageContent 函数
const PAGE_TEXT_CACHE_TTL_MS = 15_000;
let lastExtractedPage = null; // { url, title, content, createdAt, mutationVersion }
let pageTextCacheMutationVersion = 0;
let pageTextCacheMutationObserver = null;

function getPageTextCacheMutationVersion() {
  if (!pageTextCacheMutationObserver && document.body && typeof MutationObserver === 'function') {
    pageTextCacheMutationObserver = new MutationObserver(() => {
      pageTextCacheMutationVersion++;
    });
    pageTextCacheMutationObserver.observe(document.body, {
      childList: true,
      characterData: true,
      subtree: true
    });
  }

  return pageTextCacheMutationVersion;
}

function isYouTubeHost(hostname) {
  if (!hostname) return false;
  const host = String(hostname).toLowerCase();
  return host === 'youtube.com' || host.endsWith('.youtube.com') || host === 'youtu.be';
}

function getYouTubeVideoIdFromUrl(urlString) {
  try {
    const url = new URL(urlString);
    if (!isYouTubeHost(url.hostname)) return null;

    // https://www.youtube.com/watch?v=VIDEO_ID
    if (url.pathname === '/watch') {
      return url.searchParams.get('v');
    }

    // https://youtu.be/VIDEO_ID
    if (url.hostname === 'youtu.be') {
      const id = url.pathname.replace(/^\/+/, '').split('/')[0];
      return id || null;
    }

    // https://www.youtube.com/shorts/VIDEO_ID
    const shortsMatch = url.pathname.match(/^\/shorts\/([^/?#]+)/);
    if (shortsMatch) return shortsMatch[1];

    // https://www.youtube.com/embed/VIDEO_ID
    const embedMatch = url.pathname.match(/^\/embed\/([^/?#]+)/);
    if (embedMatch) return embedMatch[1];

    return null;
  } catch {
    return null;
  }
}

function parseTimedTextJson3ToPlainText(json3) {
  try {
    const data = typeof json3 === 'string' ? JSON.parse(json3) : json3;
    const events = data?.events;
    if (!Array.isArray(events) || events.length === 0) return '';

    const out = [];
    let last = '';
    for (const ev of events) {
      const segs = ev?.segs;
      if (!Array.isArray(segs) || segs.length === 0) continue;
      const line = segs.map(s => s?.utf8 || '').join('').trim();
      if (!line) continue;
      if (line === last) continue;
      out.push(line);
      last = line;
    }
    return out.join('\n');
  } catch {
    return '';
  }
}

function makeYouTubeTranscriptStorageKey(videoId, lang) {
  const safeVideoId = String(videoId || '').replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 80);
  const safeLang = String(lang || 'und').replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 80);
  return `cerebr_youtube_transcript_v1_${safeVideoId}_${safeLang}`;
}

async function extractYouTubeTranscriptText() {
  const videoId = getYouTubeVideoIdFromUrl(window.location.href);
  if (!videoId) return null;

  try {
    const resp = await chrome.runtime.sendMessage({ type: 'GET_YOUTUBE_TIMEDTEXT_URL', videoId });
    const capturedUrl = resp?.url;
    if (!capturedUrl) return null;

    // Prefer locally cached transcript (written by sidebar) to avoid repeated network fetch.
    const key = makeYouTubeTranscriptStorageKey(videoId, resp?.lang || null);
    try {
      const cached = await chrome.storage.local.get(key);
      const payload = cached?.[key];
      const cachedText = typeof payload === 'string' ? payload : payload?.text;
      if (cachedText) {
        return {
          videoId,
          lang: resp?.lang || null,
          caps: resp?.caps || null,
          transcript: cachedText
        };
      }
    } catch {
      // ignore
    }

    const response = await chrome.runtime.sendMessage({ type: 'FETCH_YOUTUBE_TIMEDTEXT', url: capturedUrl });
    if (!response?.success || !response.text) return null;
    const parsed = parseTimedTextJson3ToPlainText(response.text);
    if (!parsed) return null;
    return {
      videoId,
      lang: resp?.lang || null,
      caps: resp?.caps || null,
      transcript: parsed
    };
  } catch {
    return null;
  }
}

async function extractPageContent(skipWaitContent = false) {
  // console.log('extractPageContent 开始提取页面内容');

  // 检查是否是PDF或者iframe中的PDF
  let pdfUrl = null;
  if (document.contentType === 'application/pdf' ||
      (window.location.href.toLowerCase().includes('.pdf') ||
       document.querySelector('iframe[src*="pdf.js"]') ||
       document.querySelector('iframe[src*=".pdf"]'))) {
    // console.log('检测到PDF文件，尝试提取PDF内容');
    pdfUrl = window.location.href;

    // 如果是iframe中的PDF，尝试提取实际的PDF URL
    const pdfIframe = document.querySelector('iframe[src*="pdf.js"]') || document.querySelector('iframe[src*=".pdf"]');
    if (pdfIframe) {
      const iframeSrc = pdfIframe.src;
      // 尝试从iframe src中提取实际的PDF URL
      const urlMatch = iframeSrc.match(/[?&]file=([^&]+)/);
      if (urlMatch) {
        pdfUrl = decodeURIComponent(urlMatch[1]);
        console.log('从iframe中提取到PDF URL:', pdfUrl);
      }
    }

  }

  // 等待内容加载和网络请求完成 - 如果 skipWaitContent 为 true，则跳过等待
  // 当 skipWaitContent 为 true 时，表示是按需提取
  if (skipWaitContent) {
    // console.log('按需提取内容 (skipWaitContent=true)');
    // 如果是 PDF
    if (pdfUrl) {
      // console.log('按需提取 PDF 内容');
      const pdfText = await extractTextFromPDF(pdfUrl);
      if (pdfText) {
        return {
          title: document.title,
          url: window.location.href,
          content: pdfText
        };
      }
      return null;
    }

    // 非 PDF：正文短 TTL 缓存；视频字幕由各平台独立获取/缓存。
    const now = Date.now();
    const currentUrl = window.location.href;
    const mutationVersion = getPageTextCacheMutationVersion();

    let mainContent = '';
    let usedCache = false;

    if (lastExtractedPage &&
        lastExtractedPage.url === currentUrl &&
        lastExtractedPage.mutationVersion === mutationVersion &&
        now - lastExtractedPage.createdAt < PAGE_TEXT_CACHE_TTL_MS) {
      mainContent = lastExtractedPage.content || '';
      usedCache = true;
    } else {
      const iframes = document.querySelectorAll('iframe');
      let frameContent = '';
      for (const iframe of iframes) {
        try {
          if (iframe.contentDocument || iframe.contentWindow) {
            const iframeDocument = iframe.contentDocument || iframe.contentWindow.document;
            const content = iframeDocument.body.innerText;
            frameContent += content;
          }
        } catch (e) {
          // console.log('无法访问该iframe内容:', e.message);
        }
      }

      const tempContainer = document.body.cloneNode(true);

      // 将表单元素的实时 value 同步到克隆的节点中，以便 innerText 可以获取到
      const originalFormElements = document.body.querySelectorAll('textarea, input');
      const clonedFormElements = tempContainer.querySelectorAll('textarea, input');
      originalFormElements.forEach((el, index) => {
        if (clonedFormElements[index] && el.value) {
          clonedFormElements[index].textContent = el.value;
        }
      });

      const selectorsToRemove = [
          'script', 'style', 'nav', 'header', 'footer',
          'iframe', 'noscript', 'img', 'svg', 'video',
          '[role="complementary"]', '[role="navigation"]',
          '.sidebar', '.nav', '.footer', '.header'
      ];
      tempContainer.querySelectorAll(selectorsToRemove.join(',')).forEach(element => element.remove());

      mainContent = (tempContainer.innerText || tempContainer.textContent || '') + frameContent;
      mainContent = mainContent.replace(/\s+/g, ' ').replace(/\n\s*\n/g, '\n').trim();
    }

    if (pagePluginRuntime?.applyExtractors) {
      try {
        mainContent = pagePluginRuntime.applyExtractors({
          title: document.title,
          url: currentUrl,
          content: mainContent
        });
      } catch (error) {
        console.error('页面提取插件执行失败:', error);
      }
    }

    // YouTube：字幕单独返回（由侧边栏决定如何拼接/缓存）
    let youtubeTranscript = null;
    if (isYouTubeHost(window.location.hostname)) {
      youtubeTranscript = await extractYouTubeTranscriptText();
    }
    const bilibiliSubtitle = await bilibiliSubtitles.extract();

    // Do not mix the previous page's body with the next video's subtitle or
    // title when an SPA navigates while the network request is in progress.
    if (window.location.href !== currentUrl) return null;

    if (mainContent.length < 40 && !youtubeTranscript?.transcript && !bilibiliSubtitle?.text) {
      console.log('提取的内容太少，返回 null');
      return null;
    }

    const gptTokenCount = await estimateGPTTokens(mainContent);
    if (window.location.href !== currentUrl) return null;
    console.log('页面内容提取完成，内容长度:', mainContent.length, 'GPT tokens:', gptTokenCount);

    if (!usedCache) {
      lastExtractedPage = {
        title: document.title,
        url: currentUrl,
        content: mainContent,
        createdAt: now,
        mutationVersion
      };
    }

    return {
      title: document.title,
      url: currentUrl,
      content: mainContent,
      youtubeTranscript,
      bilibiliSubtitle
    };
  }

  // 当 skipWaitContent 为 false (默认)，表示是自动调用。
  // 在这种模式下，我们不进行任何耗时操作，特别是对于PDF。
  // console.log('自动调用 extractPageContent，不执行提取 (skipWaitContent=false)');
  return null;
}

const PDFJS_WORKER_PATH = appAssetUrl('lib/pdf.worker.js');

let pdfJsReadyPromise = null;

function hasPdfJs() {
  return typeof globalThis.pdfjsLib === 'object' &&
    typeof globalThis.pdfjsLib.getDocument === 'function' &&
    globalThis.pdfjsLib.GlobalWorkerOptions;
}

async function ensurePdfJsReady() {
  if (hasPdfJs()) {
    try {
      globalThis.pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER_PATH;
    } catch {
      // ignore
    }
    return true;
  }

  if (pdfJsReadyPromise) return pdfJsReadyPromise;

  pdfJsReadyPromise = (async () => {
    const response = await chrome.runtime.sendMessage({ type: 'ENSURE_PDFJS' });
    if (!response?.success) {
      throw new Error(response?.error || 'ENSURE_PDFJS failed');
    }

    if (!hasPdfJs()) {
      throw new Error('PDF.js loaded but pdfjsLib is unavailable');
    }

    globalThis.pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER_PATH;
    return true;
  })();

  try {
    return await pdfJsReadyPromise;
  } catch (error) {
    pdfJsReadyPromise = null; // allow retry
    throw error;
  }
}

let inFlightPdfUrl = null;
let inFlightPdfExtraction = null;

const PDF_TEXT_CACHE_MAX_ENTRIES = 3;
const PDF_TEXT_CACHE_MAX_CHARS = 1_000_000;
const pdfTextCache = new Map();

function getCachedPdfText(url) {
  const cached = pdfTextCache.get(url);
  if (!cached) return null;
  pdfTextCache.delete(url);
  pdfTextCache.set(url, cached);
  return cached.text || null;
}

function setCachedPdfText(url, text) {
  if (!url || !text) return;
  if (typeof text === 'string' && text.length > PDF_TEXT_CACHE_MAX_CHARS) return;
  pdfTextCache.delete(url);
  pdfTextCache.set(url, { text, createdAt: Date.now() });
  while (pdfTextCache.size > PDF_TEXT_CACHE_MAX_ENTRIES) {
    const oldestKey = pdfTextCache.keys().next().value;
    if (!oldestKey) break;
    pdfTextCache.delete(oldestKey);
  }
}

async function extractTextFromPDF(sourceUrl) {
  // Page, zoom and destination fragments affect the viewer, not the PDF bytes.
  const source = new URL(sourceUrl, window.location.href);
  source.hash = '';
  const url = source.href;

  await ensurePdfJsReady();
  const pdfjsLib = globalThis.pdfjsLib;

  const cachedText = getCachedPdfText(url);
  if (cachedText) return cachedText;

  if (inFlightPdfExtraction && inFlightPdfUrl === url) {
    return inFlightPdfExtraction;
  }

  inFlightPdfUrl = url;

  const extractionPromise = (async () => {
  let requestId = null;
  const sendRuntimeMessage = (message) => new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(message, (response) => {
      if (chrome.runtime.lastError) return reject(chrome.runtime.lastError);
      resolve(response);
    });
  });
  let loadingTask = null;
  let pdf = null;
  let worker = null;
  // Other selected tabs may never have opened the lazily created sidebar.
  // Progress display is optional; it must not prevent extracting their PDFs.
  const sendPlaceholderUpdate = (message, timeout = 0) => {
    try {
      sidebar?.postMessageToIframe({
        type: 'UPDATE_PLACEHOLDER',
        placeholder: message,
        timeout: timeout
      });
    } catch {
      // A closed or reloading sidebar must not interrupt PDF extraction.
    }
  };
  try {

    sendPlaceholderUpdate('正在下载PDF文件...');

    console.log('开始下载PDF:', url);
    // 首先获取PDF文件的初始信息
    const initResponse = await sendRuntimeMessage({
      action: 'downloadPDF',
      url: url
    });

    if (!initResponse?.success) {
      console.error('PDF初始化失败，响应:', initResponse);
      sendPlaceholderUpdate('PDF下载失败', 2000);
      throw new Error('PDF初始化失败');
    }

    requestId = initResponse.requestId;
    const { totalChunks, totalSize, chunkSize } = initResponse;
    // console.log(`PDF文件大小: ${totalSize} bytes, 总块数: ${totalChunks}`);

    if (!requestId) {
      sendPlaceholderUpdate('PDF下载失败', 2000);
      throw new Error('PDF初始化失败：缺少 requestId');
    }

    // 分块接收数据（直接写入预分配缓冲区，避免中间数组与重复拷贝）
    const effectiveChunkSize = Number.isFinite(chunkSize) && chunkSize > 0 ? chunkSize : (4 * 1024 * 1024);
    const completeData = new Uint8Array(totalSize);
    let receivedBytes = 0;
    for (let i = 0; i < totalChunks; i++) {
      sendPlaceholderUpdate(`正在下载PDF文件 (${Math.round((i + 1) / totalChunks * 100)}%)...`);

      const chunkResponse = await sendRuntimeMessage({
        action: 'getPDFChunk',
        requestId,
        chunkIndex: i
      });

      if (!chunkResponse?.success) {
        sendPlaceholderUpdate('PDF下载失败', 2000);
        throw new Error(`获取PDF块 ${i} 失败`);
      }

      const chunkData = chunkResponse.data;
      const chunkBytes = chunkData instanceof ArrayBuffer
        ? new Uint8Array(chunkData)
        : Array.isArray(chunkData)
          ? Uint8Array.from(chunkData)
          : new Uint8Array();
      const start = i * effectiveChunkSize;
      const expectedLen = Math.min(effectiveChunkSize, totalSize - start);
      if (chunkBytes.byteLength !== expectedLen) {
        throw new Error(`PDF块长度异常: chunk=${i}, got=${chunkBytes.byteLength}, expected=${expectedLen}, start=${start}, totalSize=${totalSize}`);
      }
      completeData.set(chunkBytes, start);
      receivedBytes += chunkBytes.byteLength;
    }

    if (receivedBytes !== totalSize) {
      throw new Error(`PDF下载不完整: received=${receivedBytes}, totalSize=${totalSize}`);
    }

    // 基本文件头校验，便于定位“下载到的并非PDF”类问题（例如HTML/重定向页）
    const header = String.fromCharCode(...completeData.slice(0, 5));
    if (header !== '%PDF-') {
      const preview = new TextDecoder('utf-8', { fatal: false }).decode(completeData.slice(0, 300));
      throw new Error(`下载内容不是PDF(缺少%PDF-头)，前300字节预览: ${preview}`);
    }

    sendPlaceholderUpdate('正在解析PDF文件...');

    // console.log('开始解析PDF文件');
    try {
      // 为每次解析创建独立 worker，避免复用导致的卡死/状态污染
      if (pdfjsLib.PDFWorker) {
        worker = new pdfjsLib.PDFWorker({ name: `cerebr-pdf-${Date.now()}` });
      }
    } catch (e) {
      worker = null;
    }

    loadingTask = pdfjsLib.getDocument(worker ? { data: completeData, worker } : { data: completeData });
    pdf = await loadingTask.promise;
    // console.log('PDF加载成功，总页数:', pdf.numPages);

    let fullText = '';
    // 遍历所有页面
    for (let i = 1; i <= pdf.numPages; i++) {
      sendPlaceholderUpdate(`正在提取文本 (${i}/${pdf.numPages})...`);
      // console.log(`开始处理第 ${i}/${pdf.numPages} 页`);
      const page = await pdf.getPage(i);
      const textContent = await page.getTextContent();
      const pageText = textContent.items.map(item => item.str).join(' ');
      // console.log(`第 ${i} 页提取的文本长度:`, pageText.length);
      fullText += pageText + '\n';
      try {
        page.cleanup();
      } catch (e) {
        // ignore
      }
    }

    // 计算GPT分词数量
    const gptTokenCount = await estimateGPTTokens(fullText);
    console.log('PDF文本提取完成，总文本长度:', fullText.length, '预计GPT tokens:', gptTokenCount);
    sendPlaceholderUpdate(`PDF处理完成 (约 ${gptTokenCount} tokens)`, 2000);
    setCachedPdfText(url, fullText);
    return fullText;
  } catch (error) {
    console.error('PDF处理过程中出错:', error);
    console.error('错误堆栈:', error.stack);
    sendPlaceholderUpdate('PDF处理失败', 2000);
    return null;
  } finally {
    if (requestId) {
      sendRuntimeMessage({ action: 'releasePDF', requestId }).catch(() => {});
    }
    try {
      if (pdf && typeof pdf.destroy === 'function') {
        await pdf.destroy();
      }
    } catch (e) {
      // ignore
    }
    try {
      if (loadingTask && typeof loadingTask.destroy === 'function') {
        await loadingTask.destroy();
      }
    } catch (e) {
      // ignore
    }
    try {
      if (worker && typeof worker.destroy === 'function') {
        await worker.destroy();
      }
    } catch (e) {
      // ignore
    }
  }
  })();

  inFlightPdfExtraction = extractionPromise;

  try {
    return await extractionPromise;
  } finally {
    if (inFlightPdfExtraction === extractionPromise) {
      inFlightPdfExtraction = null;
      inFlightPdfUrl = null;
    }
  }
}


// 添加GPT分词估算函数
async function estimateGPTTokens(text) {
  try {
    // 简单估算：平均每4个字符约为1个token
    // 这是一个粗略估计，实际token数可能会有所不同
    const estimatedTokens = Math.ceil(text.length / 4.25625);
    return estimatedTokens;
  } catch (error) {
    console.error('计算GPT tokens时出错:', error);
    return 0;
  }
}
