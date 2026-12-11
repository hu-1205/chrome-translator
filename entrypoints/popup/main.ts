/**
 * Popup 快捷弹窗逻辑（360px 宽，一屏展示）
 * 严格遵循安全边界：不接触 API Key，查词请求经由 background.ts 代理。
 */

import {
  ENGINE_OPTIONS,
  SOURCE_LANGUAGE_OPTIONS,
  TARGET_LANGUAGE_OPTIONS,
  THEME_OPTIONS,
} from '../../utils/constants';
import { getSyncSettings, setSyncSettings } from '../../utils/storage';
import type {
  ContentCommandMessage,
  EngineId,
  PageDisplayMode,
  PageLoadingStrategy,
  RuntimeMessage,
  RuntimeResponse,
  SyncStorageSchema,
  TabTranslationState,
  TranslateResultPayload,
  UsageStats,
} from '../../utils/types';
import { isDomainInList } from '../content/domain';

function requireEl<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing element #${id}`);
  return el as T;
}

const toggleEnabled = requireEl<HTMLInputElement>('toggle-enabled');
const statusSubtitle = requireEl<HTMLParagraphElement>('status-subtitle');
const btnOpenOptions = requireEl<HTMLButtonElement>('btn-open-options');
const btnCycleTheme = requireEl<HTMLButtonElement>('btn-cycle-theme');
const btnConfigEngine = requireEl<HTMLButtonElement>('btn-config-engine');
const btnPageTranslate = requireEl<HTMLButtonElement>('btn-page-translate');
const pageHint = requireEl<HTMLParagraphElement>('page-hint');
const selectEngine = requireEl<HTMLSelectElement>('select-engine');
const selectSourceLang = requireEl<HTMLSelectElement>('select-source-lang');
const selectTargetLang = requireEl<HTMLSelectElement>('select-target-lang');
const btnSwapLang = requireEl<HTMLButtonElement>('btn-swap-lang');
const currentDomainEl = requireEl<HTMLSpanElement>('current-domain');
const checkAutoDomain = requireEl<HTMLInputElement>('check-auto-domain');
const checkDisableDomain = requireEl<HTMLInputElement>('check-disable-domain');
const quickInput = requireEl<HTMLTextAreaElement>('quick-input');
const btnQuickTranslate = requireEl<HTMLButtonElement>('btn-quick-translate');
const quickResultWrap = requireEl<HTMLDivElement>('quick-result-wrap');
const quickResultText = requireEl<HTMLDivElement>('quick-result-text');
const quickResultMeta = requireEl<HTMLSpanElement>('quick-result-meta');
const btnCopyQuick = requireEl<HTMLButtonElement>('btn-copy-quick');
const usageBar = requireEl<HTMLElement>('usage-bar');
const usageBarText = requireEl<HTMLSpanElement>('usage-bar-text');
const modeButtons = Array.from(
  document.querySelectorAll<HTMLButtonElement>('.seg-btn[data-mode]'),
);
const strategyButtons = Array.from(
  document.querySelectorAll<HTMLButtonElement>('.seg-btn[data-strategy]'),
);

let currentSettings: SyncStorageSchema;
let activeTabId: number | null = null;
let activeHostname = '';
let activeTabState: TabTranslationState | null = null;
let lastQuickResult = '';

function populateSelectOptions(): void {
  selectEngine.replaceChildren();
  for (const engine of ENGINE_OPTIONS) {
    const opt = document.createElement('option');
    opt.value = engine.id;
    opt.textContent = engine.label;
    selectEngine.appendChild(opt);
  }

  selectSourceLang.replaceChildren();
  for (const lang of SOURCE_LANGUAGE_OPTIONS) {
    const opt = document.createElement('option');
    opt.value = lang.code;
    opt.textContent = lang.label;
    selectSourceLang.appendChild(opt);
  }

  selectTargetLang.replaceChildren();
  for (const lang of TARGET_LANGUAGE_OPTIONS) {
    const opt = document.createElement('option');
    opt.value = lang.code;
    opt.textContent = lang.label;
    selectTargetLang.appendChild(opt);
  }
}

function showPageHint(text: string | null): void {
  if (!text) {
    pageHint.hidden = true;
    pageHint.textContent = '';
  } else {
    pageHint.hidden = false;
    pageHint.textContent = text;
  }
}

function renderUI(): void {
  if (!currentSettings) return;

  const activeTheme = currentSettings.general.theme ?? 'default';
  document.body.setAttribute('data-theme', activeTheme);
  const themeMeta = THEME_OPTIONS.find((t) => t.id === activeTheme);
  btnCycleTheme.title = `当前皮肤：${themeMeta?.label ?? '松青极简'}（点击切换）`;

  toggleEnabled.checked = currentSettings.general.enabled;
  selectEngine.value = currentSettings.general.activeEngineId;
  selectSourceLang.value = currentSettings.general.sourceLang;
  selectTargetLang.value = currentSettings.general.targetLang;

  const isTranslated = Boolean(activeTabState?.isTranslated);
  const displayMode = activeTabState?.displayMode ?? currentSettings.pageTranslate.displayMode;

  statusSubtitle.textContent = !currentSettings.general.enabled
    ? '已全局暂停'
    : isTranslated
      ? '当前页已翻译'
      : '划词与整页就绪';

  btnPageTranslate.textContent = isTranslated ? '↺ 还原当前网页' : '整页双语翻译';
  btnPageTranslate.classList.toggle('is-restore', isTranslated);
  btnPageTranslate.disabled = !activeHostname || !currentSettings.general.enabled;

  for (const btn of modeButtons) {
    btn.classList.toggle('active', btn.dataset.mode === displayMode);
  }

  const loadingStrategy = currentSettings.pageTranslate.loadingStrategy ?? 'preload';
  for (const btn of strategyButtons) {
    btn.classList.toggle('active', btn.dataset.strategy === loadingStrategy);
  }

  if (activeHostname) {
    currentDomainEl.textContent = activeHostname;
    checkAutoDomain.disabled = false;
    checkDisableDomain.disabled = false;
    checkAutoDomain.checked = isDomainInList(
      activeHostname,
      currentSettings.siteRules.autoTranslateDomains,
    );
    checkDisableDomain.checked = isDomainInList(
      activeHostname,
      currentSettings.siteRules.disabledDomains,
    );
  } else {
    currentDomainEl.textContent = '不支持此页面';
    checkAutoDomain.disabled = true;
    checkDisableDomain.disabled = true;
    checkAutoDomain.checked = false;
    checkDisableDomain.checked = false;
  }
}

function formatCompactTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

async function refreshUsageBar(): Promise<void> {
  try {
    const msg: RuntimeMessage = { type: 'GET_USAGE_STATS' };
    const res = (await chrome.runtime.sendMessage(
      msg,
    )) as RuntimeResponse<UsageStats> | undefined;
    if (!res?.ok) return;
    const { today } = res.data;
    const parts: string[] = [`今日 ${formatCompactTokens(today.totalTokens)} Token`];
    if (today.cachedPromptTokens > 0) {
      parts.push(`命中折扣 ${formatCompactTokens(today.cachedPromptTokens)}`);
    }
    parts.push(`缓存省 ${today.localCacheHits} 次`);
    usageBarText.textContent = parts.join(' · ');
  } catch {
    // 忽略瞬时读取失败
  }
}

async function loadActiveTabInfo(): Promise<void> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  activeTabId = tab?.id ?? null;
  activeHostname = '';

  if (tab?.url) {
    try {
      const url = new URL(tab.url);
      if (url.protocol === 'http:' || url.protocol === 'https:') {
        activeHostname = url.hostname.toLowerCase();
      }
    } catch {
      activeHostname = '';
    }
  }

  if (activeTabId !== null) {
    const msg: RuntimeMessage = {
      type: 'GET_TAB_STATE',
      payload: { tabId: activeTabId },
    };
    const res = (await chrome.runtime.sendMessage(
      msg,
    )) as RuntimeResponse<TabTranslationState | null> | undefined;
    activeTabState = res?.ok ? res.data : null;
  }
}

async function handleTogglePageTranslate(): Promise<void> {
  if (activeTabId === null || !activeHostname) return;
  showPageHint(null);
  btnPageTranslate.disabled = true;

  const command: ContentCommandMessage = activeTabState?.isTranslated
    ? { type: 'RESTORE_PAGE_TRANSLATE' }
    : {
        type: 'TOGGLE_PAGE_TRANSLATE',
        payload: { displayMode: currentSettings.pageTranslate.displayMode },
      };

  try {
    const res = (await chrome.tabs.sendMessage(activeTabId, command)) as
      | { ok?: boolean; isTranslated?: boolean }
      | undefined;

    if (res?.isTranslated) {
      activeTabState = {
        isTranslated: true,
        displayMode: currentSettings.pageTranslate.displayMode,
        targetLang: currentSettings.general.targetLang,
        engineId: currentSettings.general.activeEngineId,
      };
    } else {
      activeTabState = null;
    }
  } catch {
    showPageHint('当前页面尚未注入脚本，请刷新该网页后重试。');
  } finally {
    btnPageTranslate.disabled = false;
    renderUI();
  }
}

async function handleDisplayModeChange(mode: PageDisplayMode): Promise<void> {
  currentSettings = await setSyncSettings({
    pageTranslate: { displayMode: mode },
  });

  if (activeTabId !== null && activeTabState?.isTranslated) {
    activeTabState = { ...activeTabState, displayMode: mode };
    const cmd: ContentCommandMessage = {
      type: 'SET_PAGE_DISPLAY_MODE',
      payload: { displayMode: mode },
    };
    await chrome.tabs.sendMessage(activeTabId, cmd).catch(() => {});
  }
  renderUI();
}

async function handleDomainRuleToggle(
  kind: 'auto' | 'disable',
  checked: boolean,
): Promise<void> {
  if (!activeHostname) return;

  const autoList = currentSettings.siteRules.autoTranslateDomains.filter(
    (d) => d.toLowerCase() !== activeHostname,
  );
  const disableList = currentSettings.siteRules.disabledDomains.filter(
    (d) => d.toLowerCase() !== activeHostname,
  );

  if (kind === 'auto' && checked) {
    autoList.push(activeHostname);
  } else if (kind === 'disable' && checked) {
    disableList.push(activeHostname);
  }

  currentSettings = await setSyncSettings({
    siteRules: {
      autoTranslateDomains: autoList,
      disabledDomains: disableList,
    },
  });
  renderUI();
}

async function handleQuickTranslate(): Promise<void> {
  const text = quickInput.value.trim();
  if (!text) return;

  btnQuickTranslate.disabled = true;
  quickResultWrap.hidden = false;
  quickResultWrap.classList.remove('is-error');
  quickResultText.textContent = '正在翻译...';
  quickResultMeta.textContent = '';

  const msg: RuntimeMessage = {
    type: 'TRANSLATE_TEXT',
    payload: {
      text,
      sourceLang: currentSettings.general.sourceLang,
      targetLang: currentSettings.general.targetLang,
      engineId: currentSettings.general.activeEngineId,
    },
  };

  try {
    const res = (await chrome.runtime.sendMessage(
      msg,
    )) as RuntimeResponse<TranslateResultPayload> | undefined;

    if (!res || !res.ok) {
      quickResultWrap.classList.add('is-error');
      quickResultText.textContent = res && !res.ok ? res.error.message : '翻译失败，请重试';
      lastQuickResult = '';
    } else {
      lastQuickResult = res.data.translatedText;
      quickResultText.textContent = res.data.translatedText;
      const tags: string[] = [res.data.engineId];
      if (res.data.fromCache) tags.push('缓存');
      if (res.data.usedFallback) tags.push('已降级');
      quickResultMeta.textContent = tags.join(' · ');
    }
  } catch (err) {
    quickResultWrap.classList.add('is-error');
    quickResultText.textContent = err instanceof Error ? err.message : String(err);
    lastQuickResult = '';
  } finally {
    btnQuickTranslate.disabled = false;
  }
}

function bindEvents(): void {
  btnOpenOptions.addEventListener('click', () => {
    void chrome.runtime.openOptionsPage();
  });

  btnCycleTheme.addEventListener('click', async () => {
    const cur = currentSettings.general.theme ?? 'default';
    const idx = THEME_OPTIONS.findIndex((t) => t.id === cur);
    const nextTheme = THEME_OPTIONS[(idx + 1) % THEME_OPTIONS.length]?.id ?? 'default';
    currentSettings = await setSyncSettings({
      general: { theme: nextTheme },
    });
    renderUI();
  });

  btnConfigEngine.addEventListener('click', () => {
    const url = chrome.runtime.getURL('options.html#engines');
    void chrome.tabs.create({ url });
  });

  toggleEnabled.addEventListener('change', async () => {
    currentSettings = await setSyncSettings({
      general: { enabled: toggleEnabled.checked },
    });
    renderUI();
  });

  selectEngine.addEventListener('change', async () => {
    currentSettings = await setSyncSettings({
      general: { activeEngineId: selectEngine.value as EngineId },
    });
    renderUI();
  });

  selectSourceLang.addEventListener('change', async () => {
    currentSettings = await setSyncSettings({
      general: { sourceLang: selectSourceLang.value },
    });
  });

  selectTargetLang.addEventListener('change', async () => {
    currentSettings = await setSyncSettings({
      general: { targetLang: selectTargetLang.value },
    });
  });

  btnSwapLang.addEventListener('click', async () => {
    const prevSource = currentSettings.general.sourceLang;
    const prevTarget = currentSettings.general.targetLang;
    const nextSource = prevTarget;
    const nextTarget = prevSource === 'auto' ? (prevTarget === 'zh-CN' ? 'en' : 'zh-CN') : prevSource;

    currentSettings = await setSyncSettings({
      general: {
        sourceLang: nextSource,
        targetLang: nextTarget,
      },
    });
    renderUI();
  });

  btnPageTranslate.addEventListener('click', () => {
    void handleTogglePageTranslate();
  });

  for (const btn of modeButtons) {
    btn.addEventListener('click', () => {
      const mode = btn.dataset.mode as PageDisplayMode | undefined;
      if (mode) {
        void handleDisplayModeChange(mode);
      }
    });
  }

  for (const btn of strategyButtons) {
    btn.addEventListener('click', async () => {
      const strategy = btn.dataset.strategy as PageLoadingStrategy | undefined;
      if (!strategy) return;
      currentSettings = await setSyncSettings({
        pageTranslate: { loadingStrategy: strategy },
      });
      renderUI();
    });
  }

  checkAutoDomain.addEventListener('change', () => {
    void handleDomainRuleToggle('auto', checkAutoDomain.checked);
  });

  checkDisableDomain.addEventListener('change', () => {
    void handleDomainRuleToggle('disable', checkDisableDomain.checked);
  });

  btnQuickTranslate.addEventListener('click', () => {
    void handleQuickTranslate();
  });

  quickInput.addEventListener('keydown', (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
      event.preventDefault();
      void handleQuickTranslate();
    }
  });

  btnCopyQuick.addEventListener('click', async () => {
    if (!lastQuickResult) return;
    try {
      await navigator.clipboard.writeText(lastQuickResult);
      btnCopyQuick.textContent = '已复制';
    } catch {
      btnCopyQuick.textContent = '复制失败';
    }
    setTimeout(() => {
      btnCopyQuick.textContent = '复制';
    }, 1200);
  });

  usageBar.addEventListener('click', () => {
    const url = chrome.runtime.getURL('options.html#data');
    void chrome.tabs.create({ url });
  });

  chrome.storage.onChanged.addListener((_changes, areaName) => {
    if (areaName === 'sync') {
      void getSyncSettings().then((next) => {
        currentSettings = next;
        renderUI();
      });
    } else if (areaName === 'session') {
      void loadActiveTabInfo().then(() => renderUI());
    } else if (areaName === 'local') {
      void refreshUsageBar();
    }
  });
}

async function init(): Promise<void> {
  populateSelectOptions();
  [currentSettings] = await Promise.all([
    getSyncSettings(),
    loadActiveTabInfo(),
    refreshUsageBar(),
  ]);
  bindEvents();
  renderUI();
}

void init();
