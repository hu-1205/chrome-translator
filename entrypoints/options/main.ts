/**
 * Options 完整设置页逻辑（左侧导航 + 右侧实时自动保存）
 *
 * 安全规范：
 * - API Key 仅读写 chrome.storage.local，导出配置默认脱敏剔除 apiKey
 * - 连通性测试通过 chrome.runtime.sendMessage 委托 background.ts 执行
 */

import {
  BRAND_ICON_OPTIONS,
  isValidCustomIconDataUrl,
  normalizeBrandIconPreset,
  processUploadedIconFile,
  renderBrandIconElement,
} from '../../utils/brand-icon';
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
  type DeepPartial,
  DEFAULT_SYNC_STORAGE,
  getCacheSettings,
  getCustomBrandIcon,
  getEngineConfigs,
  getGlossary,
  getSyncSettings,
  normalizeSubtitleDisplayMode,
  setCacheSettings,
  setCustomBrandIcon,
  setEngineConfigs,
  setGlossary,
  setSyncSettings,
} from '../../utils/storage';
import type {
  BrandIconPreset,
  CacheSettings,
  CacheStats,
  EngineConfig,
  EngineConfigMap,
  EngineConnectionTestResult,
  EngineId,
  GlossaryEntry,
  LanguageCode,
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
import { resolveEngineUrlOrigin } from '../../utils/translators/base';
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
const brandLogoEl = document.querySelector<HTMLElement>('.brand-logo');
const themeGalleryEl = req<HTMLDivElement>('theme-gallery');
const brandIconGalleryEl = req<HTMLDivElement>('brand-icon-gallery');
const inputCustomBrandIcon = req<HTMLInputElement>('input-custom-brand-icon');
const btnUploadBrandIcon = req<HTMLButtonElement>('btn-upload-brand-icon');
const btnClearBrandIcon = req<HTMLButtonElement>('btn-clear-brand-icon');
const brandIconFeedback = req<HTMLSpanElement>('brand-icon-feedback');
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
const fieldDisableThinking = req<HTMLDivElement>('field-disable-thinking');
const openaiPresetBar = req<HTMLDivElement>('openai-preset-bar');
const engAppId = req<HTMLInputElement>('eng-app-id');
const engApiKey = req<HTMLInputElement>('eng-api-key');
const btnToggleKey = req<HTMLButtonElement>('btn-toggle-key');
const engBaseUrl = req<HTMLInputElement>('eng-base-url');
const engModel = req<HTMLInputElement>('eng-model');
const engConcurrency = req<HTMLInputElement>('eng-concurrency');
const engSystemPrompt = req<HTMLTextAreaElement>('eng-system-prompt');
const engDisableThinking = req<HTMLInputElement>('eng-disable-thinking');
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
let customBrandIcon = '';
let engineConfigs: EngineConfigMap;
let cacheSettings: CacheSettings;
let glossary: GlossaryEntry[] = [];
let vocabulary: VocabularyEntry[] = [];
let editingEngineId: EngineId = 'openai-compatible';
let saveBadgeTimer: number | null = null;
let engineSaveTimer: number | null = null;
let engineSaveTargetId: EngineId = editingEngineId;
/**
 * 本次编辑会话内用户是否亲手改过 Key 输入框：
 * 仅此时保存才会更新 Key 的绑定域名（keyBoundOrigin），只改接口地址不会让旧 Key 跟着发往新域名。
 * 切换引擎标签、离开设置页或导入配置后失效
 */
let apiKeyTouched = false;

function collectEngineFormPatch(): Partial<EngineConfig> {
  const apiKey = engApiKey.value.trim();
  const baseUrl = engBaseUrl.value.trim();
  const patch: Partial<EngineConfig> = {
    appId: engAppId.value.trim(),
    apiKey,
    baseUrl,
    model: engModel.value.trim(),
    maxConcurrency: Math.max(1, Math.min(12, Number(engConcurrency.value) || 1)),
    systemPrompt: engSystemPrompt.value,
    disableThinking: engDisableThinking.checked,
  };

  // Key 为空时不绑定任何域名，避免空 Key 先绑定到某个地址
  if (apiKeyTouched) {
    patch.keyBoundOrigin = apiKey ? (resolveEngineUrlOrigin(editingEngineId, baseUrl) ?? '') : '';
  }
  return patch;
}

async function persistEngineForm(engineId: EngineId, patch: Partial<EngineConfig>): Promise<void> {
  engineConfigs = await setEngineConfigs({ [engineId]: patch });
  flashSaved(t('engineSavedLocal', getUiLang()));
  void refreshOriginPermissionButton();
}

/**
 * 立即落盘挂起中的引擎表单修改：切换引擎标签前调用，
 * 避免防抖回调执行时表单已被重填成新引擎的值，导致上一个引擎的末次输入丢失
 */
function flushPendingEngineSave(): void {
  if (engineSaveTimer === null) return;
  window.clearTimeout(engineSaveTimer);
  engineSaveTimer = null;
  void persistEngineForm(engineSaveTargetId, collectEngineFormPatch());
}

function scheduleEngineSave(): void {
  engineSaveTargetId = editingEngineId;
  if (engineSaveTimer !== null) {
    window.clearTimeout(engineSaveTimer);
  }
  engineSaveTimer = window.setTimeout(flushPendingEngineSave, 250);
}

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

/** 本页最近一次写入 sync 后的状态快照，用于识别 storage.onChanged 中自己的写入回声 */
let selfWrittenSyncSnapshot: string | null = null;

/** 统一的 sync 写入口：记录写入后的快照，供 onChanged 判断变更是否来自本页 */
async function writeSyncSettings(
  patch: DeepPartial<SyncStorageSchema>,
): Promise<SyncStorageSchema> {
  const next = await setSyncSettings(patch);
  selfWrittenSyncSnapshot = JSON.stringify(next);
  return next;
}

/** 判断某项存储变更是否只是本页写入的回声（新值与本页内存状态一致） */
function isEchoOfLocalState(newValue: unknown, localState: unknown): boolean {
  return newValue !== undefined && JSON.stringify(newValue) === JSON.stringify(localState);
}

/** 用户正在输入的控件不回写，避免外部同步触发整页刷新时打断输入、重置光标 */
function setValueIfNotFocused(
  el: HTMLInputElement | HTMLTextAreaElement,
  value: string,
): void {
  if (document.activeElement === el) return;
  el.value = value;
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
      flushPendingEngineSave();
      editingEngineId = eng.id;
      apiKeyTouched = false;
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

    headerRow.appendChild(swatches);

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
      syncSettings = await writeSyncSettings({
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

function renderBrandIconGallery(): void {
  const activePreset = normalizeBrandIconPreset(syncSettings?.general.brandIconPreset);
  const hasCustom = isValidCustomIconDataUrl(customBrandIcon);

  if (brandLogoEl) {
    renderBrandIconElement(brandLogoEl, activePreset, customBrandIcon);
  }
  btnClearBrandIcon.hidden = !hasCustom;

  brandIconGalleryEl.replaceChildren();
  for (const option of BRAND_ICON_OPTIONS) {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'brand-icon-card';
    card.dataset.iconPreset = option.id;
    card.classList.toggle('active', activePreset === option.id);

    const preview = document.createElement('span');
    preview.className = 'brand-icon-preview';
    if (option.id === 'custom') {
      if (hasCustom) {
        renderBrandIconElement(preview, 'custom', customBrandIcon);
      } else {
        preview.classList.add('brand-icon-preview--empty');
        preview.textContent = '+';
      }
    } else {
      preview.textContent = option.char ?? '胡';
    }

    const labelEl = document.createElement('div');
    labelEl.className = 'brand-icon-label';
    labelEl.textContent = option.label;

    const descEl = document.createElement('div');
    descEl.className = 'brand-icon-desc';
    descEl.textContent =
      option.id === 'custom' && !hasCustom ? '点击选择图片上传' : option.description;

    card.appendChild(preview);
    card.appendChild(labelEl);
    card.appendChild(descEl);

    card.addEventListener('click', async () => {
      if (option.id === 'custom' && !isValidCustomIconDataUrl(customBrandIcon)) {
        inputCustomBrandIcon.click();
        return;
      }
      syncSettings = await writeSyncSettings({
        general: { brandIconPreset: option.id as BrandIconPreset },
      });
      renderBrandIconGallery();
      flashSaved(`已切换图标：${option.label}`);
    });

    brandIconGalleryEl.appendChild(card);
  }
}

function renderAllForms(): void {
  const lang = getUiLang();
  applyI18nToDocument(lang, 'appSettingsTitle');
  const brandVerEl = document.querySelector<HTMLElement>('.brand-ver');
  const manifestVer = chrome.runtime.getManifest?.().version;
  if (brandVerEl && manifestVer) {
    brandVerEl.textContent = `v${manifestVer}`;
  }
  populateStaticOptions();
  const titleKey = SECTION_TITLE_KEYS[activeSection] ?? 'navGeneral';
  sectionTitleEl.textContent = t(titleKey, lang);

  // 1. 常规与皮肤
  applyThemeUI(syncSettings.general.theme ?? 'default');
  renderBrandIconGallery();
  optEnabled.checked = syncSettings.general.enabled;
  optUiLang.value = syncSettings.general.uiLanguage;
  optSourceLang.value = syncSettings.general.sourceLang;
  optTargetLang.value = syncSettings.general.targetLang;
  optSkipNative.checked = syncSettings.general.skipNativePage;
  optActiveEngine.value = syncSettings.general.activeEngineId;
  optFallbackEngine.value = syncSettings.general.fallbackEngineId;

  // 2. 引擎（整页刷新不重置 Key 的明文显示状态）
  renderEngineEditor({ keepKeyRevealState: true });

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

  // 4. 整页样式与排除（用户正在输入的控件不回写）
  pageDisplayMode.value = syncSettings.pageTranslate.displayMode;
  pageLoadingStrategy.value = syncSettings.pageTranslate.loadingStrategy ?? 'preload';
  pageStylePreset.value = syncSettings.pageTranslate.stylePreset;
  setValueIfNotFocused(pageFontScale, String(syncSettings.pageTranslate.fontSizeScale));
  updateStylePreview();
  setValueIfNotFocused(pageSkipTags, syncSettings.pageTranslate.skipTags.join(', '));
  setValueIfNotFocused(
    pageExcludeSelectors,
    syncSettings.pageTranslate.customExcludeSelectors.join('\n'),
  );

  // 5. 站点规则
  setValueIfNotFocused(sitesAutoDomains, syncSettings.siteRules.autoTranslateDomains.join('\n'));
  setValueIfNotFocused(sitesDisabledDomains, syncSettings.siteRules.disabledDomains.join('\n'));

  // 6. 术语表与生词本（正在某一行输入时不重建术语表列表，避免焦点丢失与未保存输入被清掉）
  if (!glossaryListEl.contains(document.activeElement)) {
    renderGlossaryList();
  }
  renderVocabularyList();

  // 7. 缓存
  cacheEnabled.checked = cacheSettings.enabled;
  setValueIfNotFocused(cacheTtl, String(cacheSettings.ttlDays));
  setValueIfNotFocused(cacheMaxEntries, String(cacheSettings.maxEntries));
}

function updateStylePreview(): void {
  const preset = pageStylePreset.value as PageStylePreset;
  const scale = Number(pageFontScale.value) || 0.95;
  pageFontScaleVal.textContent = `${scale.toFixed(2)}x`;
  stylePreviewTrans.className = `preview-trans preset-${preset}`;
  stylePreviewTrans.style.fontSize = `${scale}em`;
}

function renderEngineEditor(options?: { keepKeyRevealState?: boolean }): void {
  const lang = getUiLang();
  const meta = ENGINE_OPTIONS.find((e) => e.id === editingEngineId) ?? ENGINE_OPTIONS[0]!;
  const localizedMeta = getLocalizedEngineMeta(meta.id, meta, lang);
  const cfg = engineConfigs[editingEngineId];

  engineTabsEl.querySelectorAll<HTMLButtonElement>('.engine-tab').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.engineId === editingEngineId);
  });

  engineDescEl.textContent = localizedMeta.description;
  // 整页刷新（如其他页面改动了配置）不重置 Key 的明文显示状态
  const keepKeyVisible = options?.keepKeyRevealState === true && engApiKey.type === 'text';
  engApiKey.type = keepKeyVisible ? 'text' : 'password';
  btnToggleKey.textContent = t(keepKeyVisible ? 'hide' : 'show', lang);
  // 用户正在输入的控件不回写
  setValueIfNotFocused(engAppId, cfg.appId ?? '');
  setValueIfNotFocused(engApiKey, cfg.apiKey);
  setValueIfNotFocused(engBaseUrl, cfg.baseUrl);
  setValueIfNotFocused(engModel, cfg.model);
  setValueIfNotFocused(engConcurrency, String(cfg.maxConcurrency));
  setValueIfNotFocused(engSystemPrompt, cfg.systemPrompt);
  engDisableThinking.checked = cfg.disableThinking !== false;

  const isMockOrBuiltin = editingEngineId === 'mock' || editingEngineId === 'chrome-builtin';
  const isBaidu = editingEngineId === 'baidu';

  fieldAppId.style.display = isBaidu ? 'flex' : 'none';
  fieldApiKey.style.display = isMockOrBuiltin ? 'none' : 'flex';
  fieldBaseUrl.style.display = isMockOrBuiltin ? 'none' : 'flex';
  fieldModel.style.display = editingEngineId === 'openai-compatible' ? 'flex' : 'none';
  fieldSystemPrompt.style.display = editingEngineId === 'openai-compatible' ? 'flex' : 'none';
  fieldDisableThinking.style.display = editingEngineId === 'openai-compatible' ? 'flex' : 'none';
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

// ==================== 配置导入校验 ====================
// 导入文件来自外部，任何字段都不可信：只采信类型与取值合法的值，其余回退为默认值或保留本地现值

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function pickBool(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function pickString(value: unknown, fallback: string): string;
function pickString(value: unknown, fallback: string | undefined): string | undefined;
function pickString(value: unknown, fallback: string | undefined): string | undefined {
  return typeof value === 'string' && value.trim() ? value : fallback;
}

function pickEnum<T extends string>(value: unknown, allowed: ReadonlySet<T>, fallback: T): T {
  return typeof value === 'string' && allowed.has(value as T) ? (value as T) : fallback;
}

function pickNumber(value: unknown, fallback: number, min: number, max: number): number;
function pickNumber(
  value: unknown,
  fallback: number | undefined,
  min: number,
  max: number,
): number | undefined;
function pickNumber(
  value: unknown,
  fallback: number | undefined,
  min: number,
  max: number,
): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.min(max, Math.max(min, value))
    : fallback;
}

/** 字符串数组：过滤掉非字符串与空白项；不是数组时返回 undefined，由调用方决定回退值 */
function pickStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter(Boolean);
}

const KNOWN_ENGINE_IDS = new Set<EngineId>(ENGINE_OPTIONS.map((item) => item.id));

/** 校验并规范化导入的 sync 配置：缺失或非法的字段回退为默认值，站点规则缺失时保留本地现值 */
function sanitizeImportedSync(raw: unknown, currentSiteRules: SyncStorageSchema['siteRules']): SyncStorageSchema {
  const defaults = DEFAULT_SYNC_STORAGE;
  const general = asRecord(asRecord(raw).general);
  const selection = asRecord(asRecord(raw).selection);
  const page = asRecord(asRecord(raw).pageTranslate);
  const videoSubtitle = asRecord(asRecord(raw).videoSubtitle);
  const siteRules = asRecord(asRecord(raw).siteRules);

  const validThemes = new Set<UiTheme>(['default', 'cyber', 'healing', 'strawberry', 'cream']);
  const validUiLanguages = new Set<UiLanguage>(['zh-CN', 'en']);
  const validTriggers = new Set<SelectionTriggerMode>(['icon', 'direct', 'modifier']);
  const validModifiers = new Set<ModifierKey>(['Alt', 'Control', 'Shift', 'Meta']);
  const validDisplayModes = new Set<PageDisplayMode>(['bilingual', 'replace']);
  const validStrategies = new Set<PageLoadingStrategy>(['full', 'preload', 'viewport']);
  const validPresets = new Set<PageStylePreset>(['subtle', 'highlight', 'underline', 'quote']);
  const validLanguageCodes = new Set<LanguageCode>(
    SOURCE_LANGUAGE_OPTIONS.map((item) => item.code as LanguageCode),
  );

  const toDomainList = (value: unknown, fallback: string[]): string[] =>
    (pickStringArray(value) ?? fallback).map(normalizeDomain).filter(Boolean);

  return {
    ...defaults,
    general: {
      enabled: pickBool(general.enabled, defaults.general.enabled),
      uiLanguage: pickEnum(general.uiLanguage, validUiLanguages, defaults.general.uiLanguage),
      theme: pickEnum(general.theme, validThemes, defaults.general.theme),
      brandIconPreset: normalizeBrandIconPreset(
        general.brandIconPreset ?? defaults.general.brandIconPreset,
      ),
      sourceLang: pickEnum(general.sourceLang, validLanguageCodes, defaults.general.sourceLang),
      targetLang: pickEnum(general.targetLang, validLanguageCodes, defaults.general.targetLang),
      skipNativePage: pickBool(general.skipNativePage, defaults.general.skipNativePage),
      activeEngineId: pickEnum(
        general.activeEngineId,
        KNOWN_ENGINE_IDS,
        defaults.general.activeEngineId,
      ),
      fallbackEngineId: pickEnum(
        general.fallbackEngineId,
        KNOWN_ENGINE_IDS,
        defaults.general.fallbackEngineId,
      ),
    },
    selection: {
      enabled: pickBool(selection.enabled, defaults.selection.enabled),
      triggerMode: pickEnum(selection.triggerMode, validTriggers, defaults.selection.triggerMode),
      modifierKey: pickEnum(selection.modifierKey, validModifiers, defaults.selection.modifierKey),
      disableInEditable: pickBool(
        selection.disableInEditable,
        defaults.selection.disableInEditable,
      ),
      showTTS: pickBool(selection.showTTS, defaults.selection.showTTS),
      autoCopyResult: pickBool(selection.autoCopyResult, defaults.selection.autoCopyResult),
      hoverTranslateEnabled: pickBool(
        selection.hoverTranslateEnabled,
        defaults.selection.hoverTranslateEnabled,
      ),
      hoverModifierKey: pickEnum(
        selection.hoverModifierKey,
        validModifiers,
        defaults.selection.hoverModifierKey,
      ),
    },
    pageTranslate: {
      displayMode: pickEnum(page.displayMode, validDisplayModes, defaults.pageTranslate.displayMode),
      loadingStrategy: pickEnum(
        page.loadingStrategy,
        validStrategies,
        defaults.pageTranslate.loadingStrategy,
      ),
      stylePreset: pickEnum(page.stylePreset, validPresets, defaults.pageTranslate.stylePreset),
      fontSizeScale: pickNumber(
        page.fontSizeScale,
        defaults.pageTranslate.fontSizeScale,
        0.75,
        1.3,
      ),
      skipTags: (pickStringArray(page.skipTags) ?? defaults.pageTranslate.skipTags).map((tag) =>
        tag.toLowerCase(),
      ),
      customExcludeSelectors:
        pickStringArray(page.customExcludeSelectors) ??
        defaults.pageTranslate.customExcludeSelectors,
    },
    videoSubtitle: {
      displayMode: normalizeSubtitleDisplayMode(videoSubtitle.displayMode),
    },
    siteRules: {
      autoTranslateDomains: toDomainList(
        siteRules.autoTranslateDomains,
        currentSiteRules.autoTranslateDomains,
      ),
      disabledDomains: toDomainList(
        siteRules.disabledDomains,
        currentSiteRules.disabledDomains,
      ),
    },
  };
}

/**
 * 校验导入的引擎配置：仅接受白名单内的引擎与类型合法的字段，非法字段保留本地现值。
 * apiKey / appId / keyBoundOrigin 一律不采信导入值（脱敏导出的空值会覆盖本地 Key，绑定域名可被用来把本地 Key 导向任意站点）
 */
function sanitizeImportedEngineConfigs(
  raw: unknown,
  currentConfigs: EngineConfigMap,
): Partial<Record<EngineId, Partial<EngineConfig>>> {
  const patch: Partial<Record<EngineId, Partial<EngineConfig>>> = {};
  for (const [id, incoming] of Object.entries(asRecord(raw))) {
    if (!KNOWN_ENGINE_IDS.has(id as EngineId)) continue;
    const engineId = id as EngineId;
    // 本地现值若因历史原因不是合法对象，按空对象处理，非法的导入值随之回退为默认值
    const current = asRecord(currentConfigs[engineId]) as Partial<EngineConfig>;
    const config = asRecord(incoming);
    patch[engineId] = {
      baseUrl: pickString(config.baseUrl, current.baseUrl),
      model: pickString(config.model, current.model),
      // 系统提示词允许为空字符串，只要类型是字符串就采信
      systemPrompt:
        typeof config.systemPrompt === 'string' ? config.systemPrompt : current.systemPrompt,
      maxConcurrency: pickNumber(config.maxConcurrency, current.maxConcurrency, 1, 12),
      ...(typeof config.disableThinking === 'boolean'
        ? { disableThinking: config.disableThinking }
        : {}),
    };
  }
  return patch;
}

/** 校验导入的缓存设置：非法值保留本地现值 */
function sanitizeImportedCacheSettings(
  raw: unknown,
  current: CacheSettings,
): Partial<CacheSettings> {
  const config = asRecord(raw);
  return {
    enabled: pickBool(config.enabled, current.enabled),
    ttlDays: pickNumber(config.ttlDays, current.ttlDays, 1, 365),
    maxEntries: pickNumber(config.maxEntries, current.maxEntries, 50, 10000),
  };
}

/** 校验导入的术语表：逐项检查结构，缺少原文或译文的条目直接丢弃，非法 id 重新生成 */
function sanitizeImportedGlossary(raw: unknown): GlossaryEntry[] {
  if (!Array.isArray(raw)) return [];
  const entries: GlossaryEntry[] = [];
  for (const item of raw) {
    const entry = asRecord(item);
    const source = typeof entry.source === 'string' ? entry.source.trim() : '';
    const target = typeof entry.target === 'string' ? entry.target.trim() : '';
    if (!source || !target) continue;
    entries.push({
      id:
        typeof entry.id === 'string' && entry.id.trim()
          ? entry.id
          : `gl_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      source,
      target,
      caseSensitive: entry.caseSensitive === true,
    });
  }
  return entries;
}

function bindFormEvents(): void {
  // 1. 常规
  const saveGeneral = async () => {
    const prevUiLang = syncSettings.general.uiLanguage;
    const nextUiLang = optUiLang.value as UiLanguage;
    syncSettings = await writeSyncSettings({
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

  // 2. 翻译引擎：输入防抖保存；切换引擎标签前会先落盘，避免末次输入丢失
  [engAppId, engBaseUrl, engModel, engConcurrency, engSystemPrompt].forEach((el) =>
    el.addEventListener('input', scheduleEngineSave),
  );
  // 亲手改过 Key 才允许更新 Key 的绑定域名
  engApiKey.addEventListener('input', () => {
    apiKeyTouched = true;
    scheduleEngineSave();
  });
  engDisableThinking.addEventListener('change', scheduleEngineSave);

  // 离开设置页即结束本次 Key 编辑会话：之后再改接口地址，已填 Key 不会自动跟随到新域名
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) apiKeyTouched = false;
  });

  openaiPresetBar.querySelectorAll<HTMLButtonElement>('.preset-chip').forEach((chip) => {
    chip.addEventListener('click', async () => {
      const baseUrl = chip.dataset.baseUrl ?? '';
      const model = chip.dataset.model ?? '';
      if (!baseUrl || !model) return;
      engBaseUrl.value = baseUrl;
      engModel.value = model;
      const patch: Partial<EngineConfig> = { baseUrl, model };
      // 同一次 Key 编辑会话内（先填 Key、后点预设）：Key 视为填给该预设接口的，绑定域名同步更新；
      // Key 为空则清空绑定
      if (apiKeyTouched) {
        patch.keyBoundOrigin = engApiKey.value.trim()
          ? (resolveEngineUrlOrigin('openai-compatible', baseUrl) ?? '')
          : '';
      }
      engineConfigs = await setEngineConfigs({ 'openai-compatible': patch });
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

    const override = collectEngineFormPatch();
    const storedConfig = engineConfigs[editingEngineId];

    // 测试地址与已保存配置不同源、且 Key 未被改动过（输入框里只是已存 Key 的回显）时，
    // 不把旧 Key 放进测试负载：后台会要求显式提供待测接口的 Key，避免旧 Key 被发往新域名
    if (
      !apiKeyTouched &&
      storedConfig &&
      override.apiKey === storedConfig.apiKey.trim() &&
      resolveEngineUrlOrigin(editingEngineId, override.baseUrl) !==
        resolveEngineUrlOrigin(editingEngineId, storedConfig.baseUrl)
    ) {
      delete override.apiKey;
    }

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
    syncSettings = await writeSyncSettings({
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

    syncSettings = await writeSyncSettings({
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
    syncSettings = await writeSyncSettings({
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
    // 防公式注入：以 = + - @ 或制表 / 回车开头的单元格前置单引号，避免被表格软件当作公式执行
    const escapeCsv = (val: string) => {
      const safe = /^[=+\-@\t\r]/.test(val) ? `'${val}` : val;
      return `"${safe.replace(/"/g, '""')}"`;
    };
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
    // 清空后不可撤销，先二次确认
    if (vocabulary.length === 0) return;
    const confirmed = window.confirm(
      t('confirmClearVocab', getUiLang(), { count: vocabulary.length }),
    );
    if (!confirmed) return;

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
    // 默认严格脱敏：剔除所有引擎的 apiKey、appId 与 Key 绑定域名
    const sanitizedEngines: Record<
      string,
      Omit<EngineConfig, 'apiKey' | 'appId' | 'keyBoundOrigin'>
    > = {};
    for (const [id, cfg] of Object.entries(engineConfigs)) {
      const {
        apiKey: _strippedKey,
        appId: _strippedAppId,
        keyBoundOrigin: _strippedBoundOrigin,
        ...rest
      } = cfg;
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
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(text) as unknown;
      } catch {
        // 引擎自带的 SyntaxError 文案不面向用户，换成可读的提示
        throw new Error(t('importInvalidJson', getUiLang()));
      }
      const parsedRoot = asRecord(parsedJson);
      const importedSync = parsedRoot.sync;
      const importedLocal = asRecord(parsedRoot.local);
      let importedAnySection = false;

      if (importedSync !== null && typeof importedSync === 'object') {
        // 只采信校验通过的值；站点规则在文件中缺失或非法时保留本地现值
        syncSettings = await writeSyncSettings(
          sanitizeImportedSync(importedSync, syncSettings.siteRules),
        );
        importedAnySection = true;
      }
      if (
        importedLocal.engineConfigs !== null &&
        typeof importedLocal.engineConfigs === 'object'
      ) {
        engineConfigs = await setEngineConfigs(
          sanitizeImportedEngineConfigs(importedLocal.engineConfigs, engineConfigs),
        );
        importedAnySection = true;
      }
      if (
        importedLocal.cacheSettings !== null &&
        typeof importedLocal.cacheSettings === 'object'
      ) {
        cacheSettings = await setCacheSettings(
          sanitizeImportedCacheSettings(importedLocal.cacheSettings, cacheSettings),
        );
        importedAnySection = true;
      }
      if (Array.isArray(importedLocal.glossary)) {
        glossary = sanitizeImportedGlossary(importedLocal.glossary);
        await setGlossary(glossary);
        importedAnySection = true;
      }
      if (!importedAnySection) {
        throw new Error('未找到可导入的配置');
      }

      // 导入的接口地址不继承本次编辑会话的 Key 授权
      apiKeyTouched = false;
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

  // 品牌与划词图标上传 / 清除
  btnUploadBrandIcon.addEventListener('click', () => {
    inputCustomBrandIcon.value = '';
    inputCustomBrandIcon.click();
  });

  inputCustomBrandIcon.addEventListener('change', async () => {
    const file = inputCustomBrandIcon.files?.[0];
    inputCustomBrandIcon.value = '';
    if (!file) return;
    brandIconFeedback.hidden = true;
    try {
      const dataUrl = await processUploadedIconFile(file, 128);
      customBrandIcon = dataUrl;
      await setCustomBrandIcon(dataUrl);
      syncSettings = await writeSyncSettings({
        general: { brandIconPreset: 'custom' },
      });
      renderBrandIconGallery();
      brandIconFeedback.hidden = false;
      brandIconFeedback.className = 'feedback-text';
      brandIconFeedback.textContent = '自定义图标已上传并生效';
      flashSaved('已切换自定义图标');
    } catch (err) {
      brandIconFeedback.hidden = false;
      brandIconFeedback.className = 'feedback-text err';
      brandIconFeedback.textContent = err instanceof Error ? err.message : '上传图标失败';
    }
  });

  btnClearBrandIcon.addEventListener('click', async () => {
    customBrandIcon = '';
    await setCustomBrandIcon('');
    if (syncSettings.general.brandIconPreset === 'custom') {
      syncSettings = await writeSyncSettings({
        general: { brandIconPreset: 'hu' },
      });
    }
    renderBrandIconGallery();
    brandIconFeedback.hidden = false;
    brandIconFeedback.className = 'feedback-text';
    brandIconFeedback.textContent = '已清除自定义图标并恢复默认「胡」';
    flashSaved('已恢复默认图标');
  });

  // 监听来自 Popup 或后台的配置/用量变更，保持双端同步
  chrome.storage.onChanged.addListener(
    (changes: Record<string, chrome.storage.StorageChange>, areaName: string) => {
      if (areaName === 'sync') {
        void getSyncSettings().then((next) => {
          syncSettings = next;
          // 本页自己写入后的回声：表单已是最新状态，不重绘（否则会打断输入、重置 Key 明文显示）
          if (
            selfWrittenSyncSnapshot !== null &&
            JSON.stringify(next) === selfWrittenSyncSnapshot
          ) {
            return;
          }
          renderAllForms();
          void refreshCacheStats();
          void refreshUsageStats();
        });
      } else if (areaName === 'local') {
        // 按实际变化的键局部刷新；新值与本页内存一致说明是本页自己的写入，无需刷新
        if (changes.usageStats) {
          void refreshUsageStats();
        }
        if (changes.vocabulary && !isEchoOfLocalState(changes.vocabulary.newValue, vocabulary)) {
          void refreshVocabulary();
        }
        if (changes.customBrandIcon) {
          const nextIcon =
            typeof changes.customBrandIcon.newValue === 'string'
              ? changes.customBrandIcon.newValue
              : '';
          if (nextIcon !== customBrandIcon) {
            customBrandIcon = nextIcon;
            renderBrandIconGallery();
          }
        }
        if (
          changes.engineConfigs &&
          !isEchoOfLocalState(changes.engineConfigs.newValue, engineConfigs)
        ) {
          void getEngineConfigs().then((next) => {
            // 事件可能先于本页写入的返回值到达，读取后再比对一次
            if (isEchoOfLocalState(next, engineConfigs)) return;
            engineConfigs = next;
            renderEngineEditor({ keepKeyRevealState: true });
          });
        }
      }
    },
  );
}

async function init(): Promise<void> {
  [syncSettings, engineConfigs, cacheSettings, glossary, customBrandIcon] = await Promise.all([
    getSyncSettings(),
    getEngineConfigs(),
    getCacheSettings(),
    getGlossary(),
    getCustomBrandIcon(),
  ]);
  bindNavigation();
  bindFormEvents();
  renderAllForms();
  void refreshCacheStats();
  void refreshUsageStats();
  void refreshVocabulary();
}

void init();
