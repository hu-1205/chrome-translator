/**
 * Options 完整设置页逻辑（左侧导航 + 右侧实时自动保存）
 *
 * 安全规范：
 * - API Key 仅读写 chrome.storage.local，导出配置默认脱敏剔除 apiKey
 * - 连通性测试通过 chrome.runtime.sendMessage 委托 background.ts 执行
 */

import {
  ENGINE_OPTIONS,
  SOURCE_LANGUAGE_OPTIONS,
  STYLE_PRESET_OPTIONS,
  TARGET_LANGUAGE_OPTIONS,
  THEME_OPTIONS,
} from '../../utils/constants';
import {
  type I18nKey,
  applyI18nToDocument,
  getLocalizedEngineMeta,
  getLocalizedLanguageLabel,
  getLocalizedPresetMeta,
  getLocalizedThemeMeta,
  t,
} from '../../utils/i18n';
import {
  DEFAULT_SYNC_STORAGE,
  getCacheSettings,
  getEngineConfigs,
  getGlossary,
  getSyncSettings,
  setCacheSettings,
  setEngineConfigs,
  setGlossary,
  setSyncSettings,
} from '../../utils/storage';
import type {
  CacheSettings,
  CacheStats,
  EngineConfig,
  EngineConfigMap,
  EngineConnectionTestResult,
  EngineId,
  GlossaryEntry,
  ModifierKey,
  PageDisplayMode,
  PageLoadingStrategy,
  PageStylePreset,
  RuntimeMessage,
  RuntimeResponse,
  SelectionTriggerMode,
  SyncStorageSchema,
  UiLanguage,
  UiTheme,
  UsageStats,
  VocabularyEntry,
} from '../../utils/types';
import { normalizeDomain } from '../content/domain';

function req<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing element #${id}`);
  return el as T;
}

const SECTION_TITLE_KEYS: Record<string, I18nKey> = {
  general: 'navGeneral',
  appearance: 'navAppearance',
  engines: 'navEngines',
  selection: 'navSelection',
  page: 'navPage',
  sites: 'navSites',
  glossary: 'navGlossary',
  vocabulary: 'navVocabulary',
  data: 'navData',
};

let activeSection = 'general';

const sectionTitleEl = req<HTMLHeadingElement>('section-title');
const saveIndicator = req<HTMLSpanElement>('save-indicator');

// 常规与语言
const themeGalleryEl = req<HTMLDivElement>('theme-gallery');
const optEnabled = req<HTMLInputElement>('opt-enabled');
const optUiLang = req<HTMLSelectElement>('opt-ui-lang');
const optSourceLang = req<HTMLSelectElement>('opt-source-lang');
const optTargetLang = req<HTMLSelectElement>('opt-target-lang');
const optSkipNative = req<HTMLInputElement>('opt-skip-native');
const optActiveEngine = req<HTMLSelectElement>('opt-active-engine');
const optFallbackEngine = req<HTMLSelectElement>('opt-fallback-engine');

// 翻译引擎
const engineTabsEl = req<HTMLDivElement>('engine-tabs');
const engineDescEl = req<HTMLParagraphElement>('engine-desc');
const fieldAppId = req<HTMLLabelElement>('field-app-id');
const fieldApiKey = req<HTMLLabelElement>('field-api-key');
const labelApiKey = req<HTMLSpanElement>('label-api-key');
const descBaseUrl = req<HTMLSpanElement>('desc-base-url');
const fieldBaseUrl = req<HTMLLabelElement>('field-base-url');
const fieldModel = req<HTMLLabelElement>('field-model');
const fieldSystemPrompt = req<HTMLLabelElement>('field-system-prompt');
const openaiPresetBar = req<HTMLDivElement>('openai-preset-bar');
const engAppId = req<HTMLInputElement>('eng-app-id');
const engApiKey = req<HTMLInputElement>('eng-api-key');
const btnToggleKey = req<HTMLButtonElement>('btn-toggle-key');
const engBaseUrl = req<HTMLInputElement>('eng-base-url');
const engModel = req<HTMLInputElement>('eng-model');
const engConcurrency = req<HTMLInputElement>('eng-concurrency');
const engSystemPrompt = req<HTMLTextAreaElement>('eng-system-prompt');
const btnTestEngine = req<HTMLButtonElement>('btn-test-engine');
const btnGrantOrigin = req<HTMLButtonElement>('btn-grant-origin');
const testResultEl = req<HTMLSpanElement>('test-result');

// 划词交互
const selEnabled = req<HTMLInputElement>('sel-enabled');
const selTriggerMode = req<HTMLSelectElement>('sel-trigger-mode');
const selModifierKey = req<HTMLSelectElement>('sel-modifier-key');
const rowModifierKey = req<HTMLDivElement>('row-modifier-key');
const selDisableEditable = req<HTMLInputElement>('sel-disable-editable');
const selShowTts = req<HTMLInputElement>('sel-show-tts');
const selAutoCopy = req<HTMLInputElement>('sel-auto-copy');
const selHoverEnabled = req<HTMLInputElement>('sel-hover-enabled');
const selHoverKey = req<HTMLSelectElement>('sel-hover-key');
const rowHoverKey = req<HTMLDivElement>('row-hover-key');
const btnOpenShortcuts = req<HTMLButtonElement>('btn-open-shortcuts');

// 整页样式与排除
const pageDisplayMode = req<HTMLSelectElement>('page-display-mode');
const pageLoadingStrategy = req<HTMLSelectElement>('page-loading-strategy');
const pageStylePreset = req<HTMLSelectElement>('page-style-preset');
const stylePreviewTrans = req<HTMLDivElement>('style-preview-trans');
const pageFontScale = req<HTMLInputElement>('page-font-scale');
const pageFontScaleVal = req<HTMLSpanElement>('page-font-scale-val');
const pageSkipTags = req<HTMLInputElement>('page-skip-tags');
const pageExcludeSelectors = req<HTMLTextAreaElement>('page-exclude-selectors');

// 站点黑白名单
const sitesAutoDomains = req<HTMLTextAreaElement>('sites-auto-domains');
const sitesDisabledDomains = req<HTMLTextAreaElement>('sites-disabled-domains');

// 术语表
const glossarySource = req<HTMLInputElement>('glossary-source');
const glossaryTarget = req<HTMLInputElement>('glossary-target');
const glossaryCase = req<HTMLInputElement>('glossary-case');
const btnAddGlossary = req<HTMLButtonElement>('btn-add-glossary');
const glossaryListEl = req<HTMLDivElement>('glossary-list');

// 生词本
const vocabSearch = req<HTMLInputElement>('vocab-search');
const btnExportVocab = req<HTMLButtonElement>('btn-export-vocab');
const btnClearVocab = req<HTMLButtonElement>('btn-clear-vocab');
const vocabListEl = req<HTMLDivElement>('vocab-list');

// 缓存与导入导出
const statTodayTotal = req<HTMLDivElement>('stat-today-total');
const statTodayIo = req<HTMLDivElement>('stat-today-io');
const statTodayPromptCache = req<HTMLDivElement>('stat-today-prompt-cache');
const statTodayReqs = req<HTMLDivElement>('stat-today-reqs');
const statTotalTokens = req<HTMLDivElement>('stat-total-tokens');
const statTotalIo = req<HTMLDivElement>('stat-total-io');
const statLocalHits = req<HTMLDivElement>('stat-local-hits');
const statTotalReqs = req<HTMLDivElement>('stat-total-reqs');
const btnResetUsage = req<HTMLButtonElement>('btn-reset-usage');
const cacheEnabled = req<HTMLInputElement>('cache-enabled');
const cacheTtl = req<HTMLInputElement>('cache-ttl');
const cacheMaxEntries = req<HTMLInputElement>('cache-max-entries');
const cacheStatsText = req<HTMLSpanElement>('cache-stats-text');
const btnClearCache = req<HTMLButtonElement>('btn-clear-cache');
const btnExportConfig = req<HTMLButtonElement>('btn-export-config');
const btnImportConfig = req<HTMLButtonElement>('btn-import-config');
const inputImportFile = req<HTMLInputElement>('input-import-file');
const dataFeedback = req<HTMLParagraphElement>('data-feedback');

let syncSettings: SyncStorageSchema;
let engineConfigs: EngineConfigMap;
let cacheSettings: CacheSettings;
let glossary: GlossaryEntry[] = [];
let vocabulary: VocabularyEntry[] = [];
let editingEngineId: EngineId = 'openai-compatible';
let saveBadgeTimer: number | null = null;

function getUiLang(): UiLanguage {
  return syncSettings?.general.uiLanguage ?? 'zh-CN';
}

function flashSaved(label?: string): void {
  const lang = getUiLang();
  saveIndicator.textContent = label ?? t('autoSaved', lang);
  if (saveBadgeTimer !== null) {
    window.clearTimeout(saveBadgeTimer);
  }
  saveBadgeTimer = window.setTimeout(() => {
    saveIndicator.textContent = t('autoSaveDefault', getUiLang());
  }, 1800);
}

function debounce<T extends (...args: never[]) => void>(fn: T, delayMs = 300): T {
  let timer: number | null = null;
  return ((...args: Parameters<T>) => {
    if (timer !== null) window.clearTimeout(timer);
    timer = window.setTimeout(() => fn(...args), delayMs);
  }) as T;
}

function populateStaticOptions(): void {
  const lang = getUiLang();

  optSourceLang.replaceChildren();
  for (const item of SOURCE_LANGUAGE_OPTIONS) {
    const opt = document.createElement('option');
    opt.value = item.code;
    opt.textContent = getLocalizedLanguageLabel(item.code, item.label, lang);
    optSourceLang.appendChild(opt);
  }

  optTargetLang.replaceChildren();
  for (const item of TARGET_LANGUAGE_OPTIONS) {
    const opt = document.createElement('option');
    opt.value = item.code;
    opt.textContent = getLocalizedLanguageLabel(item.code, item.label, lang);
    optTargetLang.appendChild(opt);
  }

  optActiveEngine.replaceChildren();
  optFallbackEngine.replaceChildren();
  for (const eng of ENGINE_OPTIONS) {
    const localized = getLocalizedEngineMeta(eng.id, eng, lang);
    const o1 = document.createElement('option');
    o1.value = eng.id;
    o1.textContent = localized.label;
    optActiveEngine.appendChild(o1);

    const o2 = document.createElement('option');
    o2.value = eng.id;
    o2.textContent = localized.label;
    optFallbackEngine.appendChild(o2);
  }

  pageStylePreset.replaceChildren();
  for (const preset of STYLE_PRESET_OPTIONS) {
    const localized = getLocalizedPresetMeta(preset.id, preset, lang);
    const opt = document.createElement('option');
    opt.value = preset.id;
    opt.textContent = `${localized.label} — ${localized.description}`;
    pageStylePreset.appendChild(opt);
  }

  engineTabsEl.replaceChildren();
  for (const eng of ENGINE_OPTIONS) {
    const localized = getLocalizedEngineMeta(eng.id, eng, lang);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'engine-tab';
    btn.dataset.engineId = eng.id;
    btn.textContent = localized.label;
    btn.addEventListener('click', () => {
      editingEngineId = eng.id;
      renderEngineEditor();
    });
    engineTabsEl.appendChild(btn);
  }

  themeGalleryEl.replaceChildren();
  for (const theme of THEME_OPTIONS) {
    const localized = getLocalizedThemeMeta(theme.id, theme, lang);
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'theme-card';
    card.dataset.themeId = theme.id;

    const headerRow = document.createElement('div');
    headerRow.className = 'theme-card-header';

    const swatches = document.createElement('div');
    swatches.className = 'theme-swatches';
    for (const color of theme.swatches) {
      const dot = document.createElement('span');
      dot.className = 'theme-swatch';
      dot.style.background = color;
      swatches.appendChild(dot);
    }

    const tierBadge = document.createElement('span');
    if (theme.tier === 'vip') {
      tierBadge.className = 'theme-tier-badge theme-tier-badge--vip';
      tierBadge.textContent = t('tierVip', lang);
    } else if (theme.tier === 'limited-free') {
      tierBadge.className = 'theme-tier-badge theme-tier-badge--limited';
      tierBadge.textContent = t('tierLimited', lang);
    } else {
      tierBadge.className = 'theme-tier-badge theme-tier-badge--free';
      tierBadge.textContent = t('tierFree', lang);
    }

    headerRow.appendChild(swatches);
    headerRow.appendChild(tierBadge);

    const nameEl = document.createElement('div');
    nameEl.className = 'theme-card-name';
    nameEl.textContent = localized.label;

    const descEl = document.createElement('div');
    descEl.className = 'theme-card-desc';
    descEl.textContent = localized.description;

    card.appendChild(headerRow);
    card.appendChild(nameEl);
    card.appendChild(descEl);

    card.addEventListener('click', async () => {
      const nextTheme = theme.id as UiTheme;
      syncSettings = await setSyncSettings({
        general: { theme: nextTheme },
      });
      applyThemeUI(nextTheme);
      const curLang = getUiLang();
      const curName = getLocalizedThemeMeta(theme.id, theme, curLang).label;
      flashSaved(t('themeSwitched', curLang, { name: curName }));
    });

    themeGalleryEl.appendChild(card);
  }
}

function applyThemeUI(theme: UiTheme): void {
  document.body.setAttribute('data-theme', theme);
  themeGalleryEl.querySelectorAll<HTMLButtonElement>('.theme-card').forEach((card) => {
    card.classList.toggle('active', card.dataset.themeId === theme);
  });
}

function renderAllForms(): void {
  const lang = getUiLang();
  applyI18nToDocument(lang, 'appSettingsTitle');
  populateStaticOptions();
  const titleKey = SECTION_TITLE_KEYS[activeSection] ?? 'navGeneral';
  sectionTitleEl.textContent = t(titleKey, lang);

  // 1. 常规与皮肤
  applyThemeUI(syncSettings.general.theme ?? 'default');
  optEnabled.checked = syncSettings.general.enabled;
  optUiLang.value = syncSettings.general.uiLanguage;
  optSourceLang.value = syncSettings.general.sourceLang;
  optTargetLang.value = syncSettings.general.targetLang;
  optSkipNative.checked = syncSettings.general.skipNativePage;
  optActiveEngine.value = syncSettings.general.activeEngineId;
  optFallbackEngine.value = syncSettings.general.fallbackEngineId;

  // 2. 引擎
  renderEngineEditor();

  // 3. 划词
  selEnabled.checked = syncSettings.selection.enabled;
  selTriggerMode.value = syncSettings.selection.triggerMode;
  selModifierKey.value = syncSettings.selection.modifierKey;
  rowModifierKey.style.display =
    syncSettings.selection.triggerMode === 'modifier' ? 'flex' : 'none';
  selDisableEditable.checked = syncSettings.selection.disableInEditable;
  selShowTts.checked = syncSettings.selection.showTTS;
  selAutoCopy.checked = syncSettings.selection.autoCopyResult;
  selHoverEnabled.checked = syncSettings.selection.hoverTranslateEnabled ?? true;
  selHoverKey.value = syncSettings.selection.hoverModifierKey ?? 'Alt';
  rowHoverKey.style.display = selHoverEnabled.checked ? 'flex' : 'none';

  // 4. 整页样式与排除
  pageDisplayMode.value = syncSettings.pageTranslate.displayMode;
  pageLoadingStrategy.value = syncSettings.pageTranslate.loadingStrategy ?? 'preload';
  pageStylePreset.value = syncSettings.pageTranslate.stylePreset;
  pageFontScale.value = String(syncSettings.pageTranslate.fontSizeScale);
  updateStylePreview();
  pageSkipTags.value = syncSettings.pageTranslate.skipTags.join(', ');
  pageExcludeSelectors.value = syncSettings.pageTranslate.customExcludeSelectors.join('\n');

  // 5. 站点规则
  sitesAutoDomains.value = syncSettings.siteRules.autoTranslateDomains.join('\n');
  sitesDisabledDomains.value = syncSettings.siteRules.disabledDomains.join('\n');

  // 6. 术语表与生词本
  renderGlossaryList();
  renderVocabularyList();

  // 7. 缓存
  cacheEnabled.checked = cacheSettings.enabled;
  cacheTtl.value = String(cacheSettings.ttlDays);
  cacheMaxEntries.value = String(cacheSettings.maxEntries);
}

function updateStylePreview(): void {
  const preset = pageStylePreset.value as PageStylePreset;
  const scale = Number(pageFontScale.value) || 0.95;
  pageFontScaleVal.textContent = `${scale.toFixed(2)}x`;
  stylePreviewTrans.className = `preview-trans preset-${preset}`;
  stylePreviewTrans.style.fontSize = `${scale}em`;
}

function renderEngineEditor(): void {
  const lang = getUiLang();
  const meta = ENGINE_OPTIONS.find((e) => e.id === editingEngineId) ?? ENGINE_OPTIONS[0]!;
  const localizedMeta = getLocalizedEngineMeta(meta.id, meta, lang);
  const cfg = engineConfigs[editingEngineId];

  engineTabsEl.querySelectorAll<HTMLButtonElement>('.engine-tab').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.engineId === editingEngineId);
  });

  engineDescEl.textContent = localizedMeta.description;
  engApiKey.type = 'password';
  btnToggleKey.textContent = t('show', lang);
  engAppId.value = cfg.appId ?? '';
  engApiKey.value = cfg.apiKey;
  engBaseUrl.value = cfg.baseUrl;
  engModel.value = cfg.model;
  engConcurrency.value = String(cfg.maxConcurrency);
  engSystemPrompt.value = cfg.systemPrompt;

  const isMockOrBuiltin = editingEngineId === 'mock' || editingEngineId === 'chrome-builtin';
  const isBaidu = editingEngineId === 'baidu';

  fieldAppId.style.display = isBaidu ? 'flex' : 'none';
  fieldApiKey.style.display = isMockOrBuiltin ? 'none' : 'flex';
  fieldBaseUrl.style.display = isMockOrBuiltin ? 'none' : 'flex';
  fieldModel.style.display = editingEngineId === 'openai-compatible' ? 'flex' : 'none';
  fieldSystemPrompt.style.display = editingEngineId === 'openai-compatible' ? 'flex' : 'none';
  openaiPresetBar.style.display = editingEngineId === 'openai-compatible' ? 'flex' : 'none';

  if (isBaidu) {
    labelApiKey.textContent = t('fieldApiKeyBaiduLabel', lang);
    engApiKey.placeholder = t('fieldApiKeyBaiduPlaceholder', lang);
    descBaseUrl.textContent = t('fieldBaseUrlDescBaidu', lang);
  } else {
    labelApiKey.textContent = t('fieldApiKeyLabel', lang);
    engApiKey.placeholder = t('fieldApiKeyPlaceholder', lang);
    descBaseUrl.textContent = t('fieldBaseUrlDescOpenAI', lang);
  }

  testResultEl.textContent = '';
  testResultEl.className = 'test-result';
  void refreshOriginPermissionButton();
}

function getOriginPatternFromUrl(rawUrl: string): string | null {
  try {
    const u = new URL(rawUrl.trim());
    if (u.protocol === 'https:' || u.protocol === 'http:') {
      return `${u.origin}/*`;
    }
    return null;
  } catch {
    return null;
  }
}

async function refreshOriginPermissionButton(): Promise<void> {
  if (editingEngineId === 'mock' || editingEngineId === 'chrome-builtin') {
    btnGrantOrigin.hidden = true;
    return;
  }
  const pattern = getOriginPatternFromUrl(engBaseUrl.value);
  if (!pattern) {
    btnGrantOrigin.hidden = true;
    return;
  }
  try {
    const granted = await chrome.permissions.contains({ origins: [pattern] });
    btnGrantOrigin.hidden = granted;
  } catch {
    btnGrantOrigin.hidden = true;
  }
}

function renderGlossaryList(): void {
  const lang = getUiLang();
  glossaryListEl.replaceChildren();
  if (glossary.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'glossary-empty';
    empty.textContent = t('glossaryEmpty', lang);
    glossaryListEl.appendChild(empty);
    return;
  }

  for (const item of glossary) {
    const row = document.createElement('div');
    row.className = 'glossary-item';

    const srcInput = document.createElement('input');
    srcInput.type = 'text';
    srcInput.className = 'input-control';
    srcInput.value = item.source;
    srcInput.addEventListener(
      'input',
      debounce(() => {
        item.source = srcInput.value.trim();
        void saveGlossary();
      }),
    );

    const tgtInput = document.createElement('input');
    tgtInput.type = 'text';
    tgtInput.className = 'input-control';
    tgtInput.value = item.target;
    tgtInput.addEventListener(
      'input',
      debounce(() => {
        item.target = tgtInput.value.trim();
        void saveGlossary();
      }),
    );

    const caseLabel = document.createElement('label');
    caseLabel.className = 'inline-check';
    const caseInput = document.createElement('input');
    caseInput.type = 'checkbox';
    caseInput.checked = item.caseSensitive;
    caseInput.addEventListener('change', () => {
      item.caseSensitive = caseInput.checked;
      void saveGlossary();
    });
    const caseSpan = document.createElement('span');
    caseSpan.textContent = t('glossaryCaseSensitive', lang);
    caseLabel.appendChild(caseInput);
    caseLabel.appendChild(caseSpan);

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'btn-danger';
    delBtn.textContent = t('delete', lang);
    delBtn.addEventListener('click', () => {
      glossary = glossary.filter((g) => g.id !== item.id);
      void saveGlossary();
      renderGlossaryList();
    });

    row.appendChild(srcInput);
    row.appendChild(tgtInput);
    row.appendChild(caseLabel);
    row.appendChild(delBtn);
    glossaryListEl.appendChild(row);
  }
}

async function saveGlossary(): Promise<void> {
  await setGlossary(glossary);
  flashSaved();
}

async function refreshVocabulary(): Promise<void> {
  const msg: RuntimeMessage = { type: 'GET_VOCABULARY' };
  const res = (await chrome.runtime.sendMessage(
    msg,
  )) as RuntimeResponse<VocabularyEntry[]> | undefined;
  if (res?.ok) {
    vocabulary = res.data;
    renderVocabularyList();
  }
}

function renderVocabularyList(): void {
  const lang = getUiLang();
  const keyword = vocabSearch.value.trim().toLowerCase();
  const filtered = keyword
    ? vocabulary.filter(
        (item) =>
          item.source.toLowerCase().includes(keyword) ||
          item.target.toLowerCase().includes(keyword),
      )
    : vocabulary;

  vocabListEl.replaceChildren();
  if (filtered.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'glossary-empty';
    empty.textContent = t('vocabEmpty', lang);
    vocabListEl.appendChild(empty);
    return;
  }

  for (const item of filtered) {
    const card = document.createElement('div');
    card.className = 'vocab-card';

    const content = document.createElement('div');
    content.className = 'vocab-content';

    const src = document.createElement('div');
    src.className = 'vocab-source';
    src.textContent = item.source;

    const tgt = document.createElement('div');
    tgt.className = 'vocab-target';
    tgt.textContent = item.target;

    const meta = document.createElement('div');
    meta.className = 'vocab-meta';
    const dateStr = new Date(item.createdAt).toLocaleString(lang === 'en' ? 'en-US' : 'zh-CN');
    const langSpan = document.createElement('span');
    langSpan.textContent = `${item.sourceLang} → ${item.targetLang} · ${dateStr}`;
    meta.appendChild(langSpan);

    if (item.url && /^https?:\/\//i.test(item.url)) {
      const link = document.createElement('a');
      link.href = item.url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = item.title?.slice(0, 32) || t('vocabSourceLink', lang);
      meta.appendChild(link);
    }

    content.appendChild(src);
    content.appendChild(tgt);
    content.appendChild(meta);

    const actions = document.createElement('div');
    actions.className = 'vocab-actions';

    if ('speechSynthesis' in window) {
      const speakBtn = document.createElement('button');
      speakBtn.type = 'button';
      speakBtn.className = 'btn-secondary';
      speakBtn.textContent = t('btnSpeakSource', lang);
      speakBtn.addEventListener('click', () => {
        try {
          window.speechSynthesis.cancel();
          const utter = new SpeechSynthesisUtterance(item.source);
          if (item.sourceLang && item.sourceLang !== 'auto') {
            utter.lang = item.sourceLang;
          }
          window.speechSynthesis.speak(utter);
        } catch {
          // 忽略语音合成异常
        }
      });
      actions.appendChild(speakBtn);
    }

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'btn-danger';
    delBtn.textContent = t('delete', lang);
    delBtn.addEventListener('click', async () => {
      const msg: RuntimeMessage = {
        type: 'REMOVE_VOCABULARY',
        payload: { id: item.id },
      };
      const res = (await chrome.runtime.sendMessage(
        msg,
      )) as RuntimeResponse<VocabularyEntry[]> | undefined;
      if (res?.ok) {
        vocabulary = res.data;
        renderVocabularyList();
        flashSaved();
      }
    });
    actions.appendChild(delBtn);

    card.appendChild(content);
    card.appendChild(actions);
    vocabListEl.appendChild(card);
  }
}

function formatNumber(n: number): string {
  return n.toLocaleString(getUiLang() === 'en' ? 'en-US' : 'zh-CN');
}

async function refreshUsageStats(): Promise<void> {
  const lang = getUiLang();
  const msg: RuntimeMessage = { type: 'GET_USAGE_STATS' };
  const res = (await chrome.runtime.sendMessage(
    msg,
  )) as RuntimeResponse<UsageStats> | undefined;
  if (!res?.ok) return;
  const { today, total } = res.data;
  statTodayTotal.textContent = formatNumber(today.totalTokens);
  statTodayIo.textContent = t('statIoDetail', lang, {
    in: formatNumber(today.promptTokens),
    out: formatNumber(today.completionTokens),
  });
  statTodayPromptCache.textContent = formatNumber(today.cachedPromptTokens);
  statTodayReqs.textContent = t('statTodayReqs', lang, { count: formatNumber(today.requests) });
  statTotalTokens.textContent = formatNumber(total.totalTokens);
  statTotalIo.textContent = t('statIoDetail', lang, {
    in: formatNumber(total.promptTokens),
    out: formatNumber(total.completionTokens),
  });
  statLocalHits.textContent = t('statHitsUnit', lang, { count: formatNumber(total.localCacheHits) });
  statTotalReqs.textContent = t('statTotalReqs', lang, { count: formatNumber(total.requests) });
}

async function refreshCacheStats(): Promise<void> {
  const lang = getUiLang();
  const msg: RuntimeMessage = { type: 'GET_CACHE_STATS' };
  const res = (await chrome.runtime.sendMessage(
    msg,
  )) as RuntimeResponse<CacheStats> | undefined;
  if (res?.ok) {
    const kb = (res.data.approxBytes / 1024).toFixed(1);
    cacheStatsText.textContent = t('cacheStatsText', lang, {
      count: res.data.entryCount,
      kb,
    });
  } else {
    cacheStatsText.textContent = t('cacheStatsError', lang);
  }
}

function parseLinesUnique(raw: string, normalizer?: (v: string) => string): string[] {
  const set = new Set<string>();
  for (const line of raw.split(/\r?\n/)) {
    const val = normalizer ? normalizer(line) : line.trim();
    if (val) set.add(val);
  }
  return Array.from(set);
}

function switchSection(target: string): void {
  const navButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('.nav-item'));
  const panels = Array.from(document.querySelectorAll<HTMLElement>('.panel'));
  const validTarget = SECTION_TITLE_KEYS[target] ? target : 'general';
  activeSection = validTarget;
  navButtons.forEach((b) => b.classList.toggle('active', b.dataset.section === validTarget));
  panels.forEach((p) => p.classList.toggle('active', p.dataset.panel === validTarget));
  const titleKey = SECTION_TITLE_KEYS[validTarget] ?? 'navGeneral';
  sectionTitleEl.textContent = t(titleKey, getUiLang());
  if (validTarget === 'data') {
    void refreshCacheStats();
    void refreshUsageStats();
  } else if (validTarget === 'vocabulary') {
    void refreshVocabulary();
  }
}

function bindNavigation(): void {
  const navButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('.nav-item'));

  for (const btn of navButtons) {
    btn.addEventListener('click', () => {
      const target = btn.dataset.section;
      if (!target) return;
      switchSection(target);
      window.history.replaceState(null, '', `#${target}`);
    });
  }

  // 支持通过 URL hash（例如 options.html#engines）直达对应设置面板
  const initialHash = window.location.hash.replace(/^#/, '');
  if (initialHash && SECTION_TITLE_KEYS[initialHash]) {
    switchSection(initialHash);
  }
}

function bindFormEvents(): void {
  // 1. 常规
  const saveGeneral = async () => {
    const prevUiLang = syncSettings.general.uiLanguage;
    const nextUiLang = optUiLang.value as UiLanguage;
    syncSettings = await setSyncSettings({
      general: {
        enabled: optEnabled.checked,
        uiLanguage: nextUiLang,
        sourceLang: optSourceLang.value,
        targetLang: optTargetLang.value,
        skipNativePage: optSkipNative.checked,
        activeEngineId: optActiveEngine.value as EngineId,
        fallbackEngineId: optFallbackEngine.value as EngineId,
      },
    });
    if (prevUiLang !== nextUiLang) {
      renderAllForms();
      void refreshCacheStats();
      void refreshUsageStats();
    }
    flashSaved();
  };
  [
    optEnabled,
    optUiLang,
    optSourceLang,
    optTargetLang,
    optSkipNative,
    optActiveEngine,
    optFallbackEngine,
  ].forEach((el) => el.addEventListener('change', () => void saveGeneral()));

  // 2. 翻译引擎
  const saveCurrentEngine = debounce(async () => {
    const patch: Partial<EngineConfig> = {
      appId: engAppId.value.trim(),
      apiKey: engApiKey.value.trim(),
      baseUrl: engBaseUrl.value.trim(),
      model: engModel.value.trim(),
      maxConcurrency: Math.max(1, Math.min(12, Number(engConcurrency.value) || 1)),
      systemPrompt: engSystemPrompt.value,
    };
    engineConfigs = await setEngineConfigs({ [editingEngineId]: patch });
    flashSaved(t('engineSavedLocal', getUiLang()));
    void refreshOriginPermissionButton();
  }, 250);

  [engAppId, engApiKey, engBaseUrl, engModel, engConcurrency, engSystemPrompt].forEach((el) =>
    el.addEventListener('input', saveCurrentEngine),
  );

  openaiPresetBar.querySelectorAll<HTMLButtonElement>('.preset-chip').forEach((chip) => {
    chip.addEventListener('click', async () => {
      const baseUrl = chip.dataset.baseUrl ?? '';
      const model = chip.dataset.model ?? '';
      if (!baseUrl || !model) return;
      engBaseUrl.value = baseUrl;
      engModel.value = model;
      engineConfigs = await setEngineConfigs({
        'openai-compatible': { baseUrl, model },
      });
      flashSaved(t('presetApplied', getUiLang(), { name: chip.textContent?.trim() ?? model }));
      void refreshOriginPermissionButton();
    });
  });

  btnToggleKey.addEventListener('click', () => {
    const isHidden = engApiKey.type === 'password';
    engApiKey.type = isHidden ? 'text' : 'password';
    btnToggleKey.textContent = t(isHidden ? 'hide' : 'show', getUiLang());
  });

  btnGrantOrigin.addEventListener('click', async () => {
    const pattern = getOriginPatternFromUrl(engBaseUrl.value);
    if (!pattern) return;
    try {
      const granted = await chrome.permissions.request({ origins: [pattern] });
      if (granted) {
        btnGrantOrigin.hidden = true;
        testResultEl.className = 'test-result ok';
        testResultEl.textContent = t('originGranted', getUiLang(), { pattern });
      }
    } catch {
      testResultEl.className = 'test-result err';
      testResultEl.textContent = t('originDenied', getUiLang());
    }
  });

  btnTestEngine.addEventListener('click', async () => {
    const lang = getUiLang();
    btnTestEngine.disabled = true;
    testResultEl.className = 'test-result';
    testResultEl.textContent = t('testingConn', lang);

    const override: Partial<EngineConfig> = {
      appId: engAppId.value.trim(),
      apiKey: engApiKey.value.trim(),
      baseUrl: engBaseUrl.value.trim(),
      model: engModel.value.trim(),
      maxConcurrency: Math.max(1, Math.min(12, Number(engConcurrency.value) || 1)),
      systemPrompt: engSystemPrompt.value,
    };

    const msg: RuntimeMessage = {
      type: 'TEST_ENGINE_CONNECTION',
      payload: {
        engineId: editingEngineId,
        configOverride: override,
      },
    };

    try {
      const res = (await chrome.runtime.sendMessage(
        msg,
      )) as RuntimeResponse<EngineConnectionTestResult> | undefined;

      if (res?.ok && res.data.ok) {
        testResultEl.className = 'test-result ok';
        testResultEl.textContent = t('testSuccess', lang, {
          ms: res.data.latencyMs,
          sample: res.data.sampleOutput ?? '',
        });
      } else {
        const errMsg = res?.ok
          ? res.data.error?.message
          : res && !res.ok
            ? res.error.message
            : 'Error';
        testResultEl.className = 'test-result err';
        testResultEl.textContent = t('testFailed', lang, { msg: errMsg ?? 'Unknown' });
      }
    } catch (err) {
      testResultEl.className = 'test-result err';
      testResultEl.textContent = t('testError', lang, {
        msg: err instanceof Error ? err.message : String(err),
      });
    } finally {
      btnTestEngine.disabled = false;
    }
  });

  // 3. 划词交互与悬停单段翻译
  const saveSelection = async () => {
    rowModifierKey.style.display = selTriggerMode.value === 'modifier' ? 'flex' : 'none';
    rowHoverKey.style.display = selHoverEnabled.checked ? 'flex' : 'none';
    syncSettings = await setSyncSettings({
      selection: {
        enabled: selEnabled.checked,
        triggerMode: selTriggerMode.value as SelectionTriggerMode,
        modifierKey: selModifierKey.value as ModifierKey,
        disableInEditable: selDisableEditable.checked,
        showTTS: selShowTts.checked,
        autoCopyResult: selAutoCopy.checked,
        hoverTranslateEnabled: selHoverEnabled.checked,
        hoverModifierKey: selHoverKey.value as ModifierKey,
      },
    });
    flashSaved();
  };
  [
    selEnabled,
    selTriggerMode,
    selModifierKey,
    selDisableEditable,
    selShowTts,
    selAutoCopy,
    selHoverEnabled,
    selHoverKey,
  ].forEach((el) => el.addEventListener('change', () => void saveSelection()));

  btnOpenShortcuts.addEventListener('click', () => {
    void chrome.tabs.create({ url: 'chrome://extensions/shortcuts' });
  });

  // 4. 整页样式与排除
  const savePageSettings = debounce(async () => {
    const skipTags = pageSkipTags.value
      .split(',')
      .map((t) => t.trim().toLowerCase())
      .filter(Boolean);
    const excludeSelectors = parseLinesUnique(pageExcludeSelectors.value);

    syncSettings = await setSyncSettings({
      pageTranslate: {
        displayMode: pageDisplayMode.value as PageDisplayMode,
        loadingStrategy: pageLoadingStrategy.value as PageLoadingStrategy,
        stylePreset: pageStylePreset.value as PageStylePreset,
        fontSizeScale: Number(pageFontScale.value) || 0.95,
        skipTags,
        customExcludeSelectors: excludeSelectors,
      },
    });
    flashSaved();
  }, 200);

  pageDisplayMode.addEventListener('change', savePageSettings);
  pageLoadingStrategy.addEventListener('change', savePageSettings);
  pageStylePreset.addEventListener('change', () => {
    updateStylePreview();
    savePageSettings();
  });
  pageFontScale.addEventListener('input', () => {
    updateStylePreview();
    savePageSettings();
  });
  pageSkipTags.addEventListener('input', savePageSettings);
  pageExcludeSelectors.addEventListener('input', savePageSettings);

  // 5. 站点黑白名单
  const saveSiteRules = debounce(async () => {
    syncSettings = await setSyncSettings({
      siteRules: {
        autoTranslateDomains: parseLinesUnique(sitesAutoDomains.value, normalizeDomain),
        disabledDomains: parseLinesUnique(sitesDisabledDomains.value, normalizeDomain),
      },
    });
    flashSaved();
  }, 300);

  sitesAutoDomains.addEventListener('input', saveSiteRules);
  sitesDisabledDomains.addEventListener('input', saveSiteRules);

  // 6. 术语表
  btnAddGlossary.addEventListener('click', () => {
    const source = glossarySource.value.trim();
    const target = glossaryTarget.value.trim();
    if (!source || !target) return;

    glossary.unshift({
      id: `gl_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      source,
      target,
      caseSensitive: glossaryCase.checked,
    });
    glossarySource.value = '';
    glossaryTarget.value = '';
    glossaryCase.checked = false;
    void saveGlossary();
    renderGlossaryList();
  });

  // 6.5 生词本搜索、导出 CSV 与清空
  vocabSearch.addEventListener('input', () => renderVocabularyList());

  btnExportVocab.addEventListener('click', () => {
    if (vocabulary.length === 0) return;
    const escapeCsv = (val: string) => `"${val.replace(/"/g, '""')}"`;
    const header = ['Source', 'Translation', 'SourceLang', 'TargetLang', 'URL', 'CreatedAt'];
    const rows = vocabulary.map((v) =>
      [
        escapeCsv(v.source),
        escapeCsv(v.target),
        escapeCsv(v.sourceLang),
        escapeCsv(v.targetLang),
        escapeCsv(v.url ?? ''),
        escapeCsv(new Date(v.createdAt).toISOString()),
      ].join(','),
    );
    // 加 UTF-8 BOM 防止 Excel 打开中文乱码
    const csv = `\uFEFF${header.join(',')}\n${rows.join('\n')}`;
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `xiaohu-vocabulary-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    flashSaved(t('vocabExported', getUiLang(), { count: vocabulary.length }));
  });

  btnClearVocab.addEventListener('click', async () => {
    const msg: RuntimeMessage = { type: 'CLEAR_VOCABULARY' };
    await chrome.runtime.sendMessage(msg);
    vocabulary = [];
    renderVocabularyList();
    flashSaved(t('vocabCleared', getUiLang()));
  });

  // 7. 缓存与导入导出
  const saveCacheCfg = debounce(async () => {
    cacheSettings = await setCacheSettings({
      enabled: cacheEnabled.checked,
      ttlDays: Math.max(1, Math.min(365, Number(cacheTtl.value) || 7)),
      maxEntries: Math.max(50, Math.min(10000, Number(cacheMaxEntries.value) || 1000)),
    });
    flashSaved();
  }, 250);

  cacheEnabled.addEventListener('change', saveCacheCfg);
  cacheTtl.addEventListener('input', saveCacheCfg);
  cacheMaxEntries.addEventListener('input', saveCacheCfg);

  btnResetUsage.addEventListener('click', async () => {
    const msg: RuntimeMessage = { type: 'RESET_USAGE_STATS' };
    await chrome.runtime.sendMessage(msg);
    await refreshUsageStats();
    flashSaved(t('usageReset', getUiLang()));
  });

  btnClearCache.addEventListener('click', async () => {
    const msg: RuntimeMessage = { type: 'CLEAR_CACHE' };
    await chrome.runtime.sendMessage(msg);
    await refreshCacheStats();
    flashSaved(t('cacheCleared', getUiLang()));
  });

  btnExportConfig.addEventListener('click', () => {
    // 默认严格脱敏：剔除所有引擎的 apiKey 与 appId
    const sanitizedEngines: Record<string, Omit<EngineConfig, 'apiKey' | 'appId'>> = {};
    for (const [id, cfg] of Object.entries(engineConfigs)) {
      const { apiKey: _strippedKey, appId: _strippedAppId, ...rest } = cfg;
      sanitizedEngines[id] = rest;
    }

    const payload = {
      exportedAt: new Date().toISOString(),
      schemaVersion: syncSettings.schemaVersion,
      sync: syncSettings,
      local: {
        engineConfigs: sanitizedEngines,
        cacheSettings,
        glossary,
      },
    };

    const blob = new Blob([JSON.stringify(payload, null, 2)], {
      type: 'application/json',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `chrome-translator-config-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);

    dataFeedback.hidden = false;
    dataFeedback.className = 'feedback-text';
    dataFeedback.textContent = t('exportSuccess', getUiLang());
  });

  btnImportConfig.addEventListener('click', () => {
    inputImportFile.value = '';
    inputImportFile.click();
  });

  inputImportFile.addEventListener('change', async () => {
    const file = inputImportFile.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as {
        sync?: Partial<SyncStorageSchema>;
        local?: {
          engineConfigs?: Partial<Record<EngineId, Partial<EngineConfig>>>;
          cacheSettings?: Partial<CacheSettings>;
          glossary?: GlossaryEntry[];
        };
      };

      if (parsed.sync && typeof parsed.sync === 'object') {
        const validThemes = new Set<UiTheme>(['default', 'cyber', 'healing', 'strawberry', 'cream']);
        const validEngines = new Set<EngineId>([
          'mock',
          'openai-compatible',
          'baidu',
          'chrome-builtin',
          'deepl',
        ]);
        const validTriggers = new Set<SelectionTriggerMode>(['icon', 'direct', 'modifier']);
        const validModifiers = new Set<ModifierKey>(['Alt', 'Control', 'Shift', 'Meta']);
        const validDisplayModes = new Set<PageDisplayMode>(['bilingual', 'replace']);
        const validStrategies = new Set<PageLoadingStrategy>(['full', 'preload', 'viewport']);
        const validPresets = new Set<PageStylePreset>(['subtle', 'highlight', 'underline', 'quote']);

        const incomingGeneral = parsed.sync.general;
        const incomingSelection = parsed.sync.selection;
        const incomingPage = parsed.sync.pageTranslate;

        syncSettings = await setSyncSettings({
          ...DEFAULT_SYNC_STORAGE,
          ...parsed.sync,
          general: {
            ...DEFAULT_SYNC_STORAGE.general,
            ...incomingGeneral,
            theme:
              incomingGeneral?.theme && validThemes.has(incomingGeneral.theme)
                ? incomingGeneral.theme
                : DEFAULT_SYNC_STORAGE.general.theme,
            activeEngineId:
              incomingGeneral?.activeEngineId && validEngines.has(incomingGeneral.activeEngineId)
                ? incomingGeneral.activeEngineId
                : DEFAULT_SYNC_STORAGE.general.activeEngineId,
            fallbackEngineId:
              incomingGeneral?.fallbackEngineId &&
              validEngines.has(incomingGeneral.fallbackEngineId)
                ? incomingGeneral.fallbackEngineId
                : DEFAULT_SYNC_STORAGE.general.fallbackEngineId,
          },
          selection: {
            ...DEFAULT_SYNC_STORAGE.selection,
            ...incomingSelection,
            triggerMode:
              incomingSelection?.triggerMode && validTriggers.has(incomingSelection.triggerMode)
                ? incomingSelection.triggerMode
                : DEFAULT_SYNC_STORAGE.selection.triggerMode,
            modifierKey:
              incomingSelection?.modifierKey && validModifiers.has(incomingSelection.modifierKey)
                ? incomingSelection.modifierKey
                : DEFAULT_SYNC_STORAGE.selection.modifierKey,
          },
          pageTranslate: {
            ...DEFAULT_SYNC_STORAGE.pageTranslate,
            ...incomingPage,
            displayMode:
              incomingPage?.displayMode && validDisplayModes.has(incomingPage.displayMode)
                ? incomingPage.displayMode
                : DEFAULT_SYNC_STORAGE.pageTranslate.displayMode,
            loadingStrategy:
              incomingPage?.loadingStrategy && validStrategies.has(incomingPage.loadingStrategy)
                ? incomingPage.loadingStrategy
                : DEFAULT_SYNC_STORAGE.pageTranslate.loadingStrategy,
            stylePreset:
              incomingPage?.stylePreset && validPresets.has(incomingPage.stylePreset)
                ? incomingPage.stylePreset
                : DEFAULT_SYNC_STORAGE.pageTranslate.stylePreset,
          },
        });
      }
      if (parsed.local?.engineConfigs) {
        // 导入时保留本地已有 apiKey 与 appId，避免被脱敏空值覆盖
        const safePatch: Partial<Record<EngineId, Partial<EngineConfig>>> = {};
        for (const [id, cfg] of Object.entries(parsed.local.engineConfigs)) {
          if (!cfg || typeof cfg !== 'object') continue;
          const engineId = id as EngineId;
          const { apiKey: _ignoredKey, appId: _ignoredAppId, ...rest } = cfg;
          safePatch[engineId] = rest;
        }
        engineConfigs = await setEngineConfigs(safePatch);
      }
      if (parsed.local?.cacheSettings) {
        cacheSettings = await setCacheSettings(parsed.local.cacheSettings);
      }
      if (Array.isArray(parsed.local?.glossary)) {
        glossary = parsed.local.glossary;
        await setGlossary(glossary);
      }

      renderAllForms();
      dataFeedback.hidden = false;
      dataFeedback.className = 'feedback-text';
      dataFeedback.textContent = t('importSuccess', getUiLang());
      flashSaved(t('configImported', getUiLang()));
    } catch (err) {
      dataFeedback.hidden = false;
      dataFeedback.className = 'feedback-text err';
      dataFeedback.textContent = t('importFailed', getUiLang(), {
        msg: err instanceof Error ? err.message : String(err),
      });
    }
  });

  // 监听来自 Popup 或后台的配置/用量变更，保持双端同步
  chrome.storage.onChanged.addListener((_changes, areaName) => {
    if (areaName === 'sync') {
      void getSyncSettings().then((next) => {
        syncSettings = next;
        renderAllForms();
        void refreshCacheStats();
        void refreshUsageStats();
      });
    } else if (areaName === 'local') {
      void refreshUsageStats();
      void refreshVocabulary();
    }
  });
}

async function init(): Promise<void> {
  [syncSettings, engineConfigs, cacheSettings, glossary] = await Promise.all([
    getSyncSettings(),
    getEngineConfigs(),
    getCacheSettings(),
    getGlossary(),
  ]);
  bindNavigation();
  bindFormEvents();
  renderAllForms();
  void refreshCacheStats();
  void refreshUsageStats();
  void refreshVocabulary();
}

void init();
