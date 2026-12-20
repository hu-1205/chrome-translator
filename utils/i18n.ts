/**
 * 轻量强类型国际化词典（方案 A：支持在设置页手动切换简体中文 / English 并三端实时联动）
 */

import type { EngineId, LanguageCode, PageStylePreset, UiLanguage, UiTheme } from './types';

const ZH_CN = {
  // 品牌与通用
  appName: '小胡翻译',
  appSettingsTitle: '小胡翻译 · 设置',
  copy: '复制',
  copied: '已复制',
  copyFailed: '复制失败',
  show: '显示',
  hide: '隐藏',
  add: '添加',
  delete: '删除',
  retry: '重试',
  retranslate: '重新翻译',
  closeEsc: '关闭 (Esc)',
  details: '详情 ›',
  translate: '翻译',
  translating: '正在翻译...',
  translatingLong: '正在翻译中...',

  // Popup
  statusReady: '划词与整页就绪',
  statusPaused: '已全局暂停',
  statusTranslated: '当前页已翻译',
  toggleGlobalTitle: '全局开关',
  cycleThemeTitle: '当前皮肤：{name}（点击切换）',
  openOptionsTitle: '打开完整设置页',
  btnTranslatePage: '整页双语翻译',
  btnRestorePage: '↺ 还原当前网页',
  modeBilingual: '双语',
  modeReplace: '仅译文',
  tipPageAction:
    '一键翻译当前网页正文或无损还原，自动跳过代码块与输入框；右侧可随时切换「双语对照」或「仅看译文」。',
  labelStrategy: '翻译级别',
  tipStrategy:
    '全量：立即翻译整页；智能渐进：预加载当前屏上下250px；滚到哪翻哪：仅翻当前窗口且停留220ms触发，最省Token。',
  strategyFullShort: '全量',
  strategyPreloadShort: '智能渐进',
  strategyViewportShort: '滚到哪翻哪',
  labelEngine: '引擎',
  tipEngine:
    '划词、整页与快捷查词共用当前引擎。API Key 仅存本机；未配置 Key 时自动走内置 Mock 调试。',
  btnConfigKey: '配置 Key',
  swapLangTitle: '互换源语言与目标语言',
  ariaDisplayModeGroup: '显示模式',
  ariaStrategyGroup: '整页翻译加载策略',
  ariaSourceLang: '源语言',
  ariaTargetLang: '目标语言',
  labelCurrentSite: '当前站点',
  tipCurrentSite: '按域名配置自动整页翻译或完全禁用小胡翻译，两项互斥，实时生效无需刷新。',
  unsupportedPage: '不支持此页面',
  autoTranslateSite: '打开该站点时自动整页翻译',
  disableOnSite: '在此站点禁用小胡翻译',
  labelQuickLookup: '快捷查词',
  tipQuickLookup: '随时输入单词或句子快速翻译，支持 Ctrl+Enter 发送，结果自动复用本地缓存。',
  quickPlaceholder: '输入文本，按 Ctrl+Enter 立即翻译...',
  pageNotInjectedHint: '当前页面尚未注入脚本，请刷新该网页后重试。',
  quickTranslateFailed: '翻译失败，请重试',
  metaCache: '缓存',
  metaFallback: '已降级',
  usageBarSummary: '今日 {tokens} Token · 缓存省 {hits} 次',
  usageBarSummaryWithCache: '今日 {tokens} Token · 命中折扣 {cached} · 缓存省 {hits} 次',
  usageBarTitle: '点击前往设置页查看详细 Token 用量统计',

  // Options 导航与顶栏
  navGeneral: '常规与语言',
  navAppearance: '外观与皮肤',
  navEngines: '翻译引擎 (BYOK)',
  navSelection: '划词交互',
  navPage: '整页样式与排除',
  navSites: '站点黑白名单',
  navGlossary: '术语表',
  navVocabulary: '生词本',
  navData: '缓存与导入导出',
  ariaSettingsNav: '设置导航',
  autoSaveDefault: '所有更改实时自动保存',
  autoSaved: '已自动保存',
  engineSavedLocal: '引擎配置已保存（仅存本地）',
  themeSwitched: '已切换至「{name}」皮肤',
  presetApplied: '已应用预设：{name}',
  cacheCleared: '缓存已清空',
  usageReset: '用量统计已重置',
  configImported: '配置已导入',

  // Options 1. 常规与语言
  optEnabledLabel: '启用翻译插件',
  optEnabledDesc: '关闭后将暂停划词浮窗与整页翻译功能',
  optUiLangLabel: '界面语言',
  optUiLangDesc: '切换弹窗、设置页与划词卡片的界面语言，即时生效',
  optSourceLangLabel: '默认源语言',
  optSourceLangDesc: '推荐保持「自动检测」以兼容多语种网页',
  optTargetLangLabel: '默认目标语言',
  optTargetLangDesc: '划词与整页翻译默认输出语言',
  optSkipNativeLabel: '自动翻译时跳过母语网页',
  optSkipNativeDesc: '当网页主体已是目标语言时，不触发自动整页翻译',
  optActiveEngineLabel: '当前主翻译引擎',
  optActiveEngineDesc: '若所选引擎未配置 API Key，将自动回退至 Mock 引擎',
  optFallbackEngineLabel: '备用降级引擎',
  optFallbackEngineDesc: '主引擎调用失败或限流时自动尝试降级（不会降级至 Mock）',

  // Options 1.5 外观与皮肤
  appearanceTitle: '主题皮肤',
  appearanceDesc: '切换后实时同步至 Popup 弹窗、设置页与网页划词翻译卡片，无需刷新页面',

  // Options 2. 翻译引擎
  securityNote:
    '安全边界：API Key 仅保存在本机 chrome.storage.local，绝不上传至同步存储或暴露给网页脚本；所有请求均由后台 Service Worker 统一代理。',
  presetTitle: '一键省钱预设：',
  presetDeepSeek: 'DeepSeek-V3（缓存 1 折）',
  presetOpenAIMini: 'OpenAI Mini',
  presetOllama: '本地 Ollama（0 元）',
  fieldAppIdLabel: 'APP ID（仅本地保存）',
  fieldAppIdPlaceholder: '请输入百度翻译开放平台的 APP ID',
  fieldAppIdDesc: '在百度翻译开放平台（fanyi-api.baidu.com）开发者控制台获取，与密钥配合用于 MD5 签名校验',
  fieldApiKeyLabel: 'API Key（仅本地保存）',
  fieldApiKeyBaiduLabel: '密钥 / Secret Key（仅本地保存）',
  fieldApiKeyPlaceholder: 'sk-...',
  fieldApiKeyBaiduPlaceholder: '请输入百度翻译开放平台的密钥',
  fieldApiKeyDesc: '仅保存在当前浏览器本地存储，配置导出时自动脱敏剔除',
  fieldBaseUrlLabel: '接口地址 (Base URL)',
  fieldBaseUrlDescOpenAI:
    '支持 OpenAI、DeepSeek (https://api.deepseek.com/v1)、OpenRouter 或本地 Ollama (http://localhost:11434/v1)',
  fieldBaseUrlDescBaidu:
    '默认 https://fanyi-api.baidu.com/api/trans/vip/translate（如测试遇跨域提示，点击下方「授权该接口域名权限」即可）',
  fieldModelLabel: '模型名称 (Model)',
  fieldModelDesc: '推荐使用轻量高性价比模型（如 deepseek-chat、gpt-4o-mini、Qwen/Qwen2.5-7B-Instruct）',
  fieldConcurrencyLabel: '最大并发请求数 (maxConcurrency)',
  fieldConcurrencyDesc: '整页翻译时同时发出的最大请求批次，百度免费版建议保持 1，大模型建议 2~4',
  fieldPromptLabel: '自定义系统提示词 (System Prompt)',
  fieldPromptDesc: '保持提示词固定可最大化触发 DeepSeek / OpenAI 的服务端 Prompt 缓存折扣',
  fieldDisableThinkingLabel: '关闭模型思考模式（推荐，省 Token 且提速）',
  fieldDisableThinkingDesc: '自动适配 Qwen3 / 百炼 / Ollama / Gemini 等关思考参数；遇不支持该参数的中转接口会自动回退重试',
  btnTestEngine: '连通性测试',
  btnGrantOrigin: '授权该接口域名权限',
  testingConn: '正在测试连通性...',
  testSuccess: '连接成功（{ms}ms）· 样例译文：{sample}',
  testFailed: '连接失败：{msg}',
  testError: '测试异常：{msg}',
  originGranted: '已授权域名访问：{pattern}',
  originDenied: '域名权限申请被取消或格式不支持',

  // Options 3. 划词交互
  selEnabledLabel: '启用划词翻译',
  selEnabledDesc: '选中网页文本后在 Shadow DOM 隔离浮窗中展示译文',
  selTriggerLabel: '触发方式',
  selTriggerDesc: '推荐使用「先出小图标」防误触模式',
  selTriggerIcon: '先出小图标，点击后展开（防误触）',
  selTriggerDirect: '划词后直接弹出翻译卡片',
  selTriggerModifier: '按住修饰键划词时弹出',
  selModifierLabel: '触发修饰键',
  selModifierDesc: '仅在「按住修饰键划词」模式下生效',
  selDisableEditableLabel: '在输入框与可编辑区域内禁用划词',
  selDisableEditableDesc: '自动屏蔽 input、textarea 与 contenteditable 区域',
  selShowTtsLabel: '显示语音朗读按钮 (TTS)',
  selShowTtsDesc: '使用浏览器原生 speechSynthesis 朗读原文与译文',
  selAutoCopyLabel: '划词翻译完成后自动复制译文',
  selAutoCopyDesc: '翻译成功后自动将结果写入剪贴板',
  selHoverEnabledLabel: '启用悬停单段翻译（极省 Token）',
  selHoverEnabledDesc: '鼠标悬停在任意英文段落上，单按一下修饰键即可仅翻译该段落，再按一次还原',
  selHoverKeyLabel: '悬停翻译触发键',
  selHoverKeyDesc: '鼠标指向段落时轻按并松开该键触发（默认 Alt，不与 Alt+T 冲突）',
  shortcutsTitle: '全局键盘快捷键',
  shortcutsDesc: '默认支持 Alt+T（整页翻译/还原）与 Alt+Shift+T（切换双语/仅译文），可在浏览器快捷键页自定义',
  btnOpenShortcuts: '自定义快捷键',

  // Options 生词本
  vocabTitle: '我的生词本与划词收藏',
  vocabDesc: '在网页划词卡片中点击「☆ 收藏」即可自动收录，支持搜索、朗读与导出 CSV（兼容 Excel / Anki）',
  vocabSearchPlaceholder: '搜索原文或译文...',
  vocabExportCsv: '导出 CSV',
  vocabClearAll: '清空生词本',
  vocabEmpty: '还没有收藏生词，划词翻译时点击卡片底部的「☆ 收藏」即可添加。',
  vocabCleared: '生词本已清空',
  confirmClearVocab: '确定清空生词本吗？共 {count} 条，清空后无法恢复。',
  vocabExported: '已导出生词本 CSV（{count} 条）',
  vocabSourceLink: '来源网页',
  btnFavorite: '☆ 收藏',
  btnFavorited: '★ 已收藏',

  // Options 4. 整页样式与排除
  pageDisplayModeLabel: '默认展示模式',
  pageDisplayModeDesc: '支持在弹窗中随时无损切换',
  pageDisplayBilingual: '双语对照（保留原文 + 译文）',
  pageDisplayReplace: '仅看译文（隐藏原文）',
  pageStrategyLabel: '整页翻译加载级别',
  pageStrategyDesc: '控制整页翻译的范围与节奏：全量 / 智能预加载 / 严格滚到哪翻到哪',
  pageStrategyFull: '整页全量翻译（立即翻译全页）',
  pageStrategyPreload: '智能渐进预加载（视口 ±250px，推荐）',
  pageStrategyViewport: '严格视口按需（滚到哪翻到哪，最省额度）',
  pagePresetLabel: '译文视觉样式预设',
  pagePresetDesc: '即时应用到已翻译的网页',
  pageFontScaleLabel: '译文字号比例',
  pageFontScaleDesc: '相对原段落字号的缩放比例',
  pageSkipTagsLabel: '跳过翻译的 HTML 标签（逗号分隔）',
  pageSkipTagsDesc: '整页翻译时自动忽略这些标签及其内部文本，保护代码块、图标与表单控件不被破坏',
  pageExcludeLabel: '自定义排除 CSS 选择器（每行一条）',
  pageExcludeDesc: '针对特定网站屏蔽不需要翻译的区域（例如侧边广告、评论区或专有组件）',

  // Options 5. 站点黑白名单
  sitesAutoLabel: '自动整页翻译域名白名单（每行一个域名）',
  sitesAutoDesc: '打开匹配站点（含子域名）时自动执行整页翻译，例如 developer.mozilla.org',
  sitesDisabledLabel: '禁用插件域名黑名单（每行一个域名）',
  sitesDisabledDesc: '在此列表中的站点完全关闭划词与整页翻译，优先级高于自动翻译',

  // Options 6. 术语表
  glossaryTitle: '自定义专有术语对照',
  glossaryDesc: '原文命中以下术语时，会自动注入大模型提示词以保证专业词汇译法统一（支持区分大小写）',
  glossarySourcePlaceholder: '源术语（如 Service Worker）',
  glossaryTargetPlaceholder: '目标译法（如 服务工作线程）',
  glossaryCaseSensitive: '区分大小写',
  glossaryEmpty: '暂无术语条目，在上方添加后将自动作用于翻译提示词与 Mock 引擎。',

  // Options 7. 缓存与导入导出
  usageTitle: '大模型 Token 用量统计',
  usageDesc: '统计来自接口返回的真实 usage（含服务端 Prompt 缓存命中与本地缓存拦截）',
  btnResetUsage: '重置统计',
  statTodayTotalLabel: '今日总 Token',
  statTodayPromptCacheLabel: '今日服务端缓存命中',
  statTotalTokensLabel: '历史累计总 Token',
  statLocalHitsLabel: '本地缓存省下请求',
  statIoDetail: '输入 {in} / 输出 {out}',
  statTodayReqs: '今日 API 请求 {count} 次',
  statTotalReqs: '累计 API 请求 {count} 次',
  statHitsUnit: '{count} 次',
  cacheEnabledLabel: '启用本地翻译缓存',
  cacheEnabledDesc: '相同原文与引擎自动命中本地缓存，减少 API 消耗与延迟',
  cacheTtlLabel: '缓存有效期（天）',
  cacheTtlDesc: '超过 TTL 天数的缓存条目自动失效',
  cacheMaxLabel: '最大缓存条目数 (LRU)',
  cacheMaxDesc: '超出上限时优先淘汰最久未使用的条目',
  cacheStatsLoading: '正在读取缓存统计...',
  cacheStatsText: '当前已缓存 {count} 条译文（约 {kb} KB）',
  cacheStatsError: '无法读取缓存统计',
  btnClearCache: '清空翻译缓存',
  importExportTitle: '配置导入与脱敏导出',
  importExportDesc: '导出 JSON 默认自动剔除所有引擎的 API Key 与 APP ID，可安全用于跨设备备份或分享。',
  btnExportConfig: '导出脱敏配置 (JSON)',
  btnImportConfig: '导入配置 (JSON)',
  exportSuccess: '已导出脱敏配置 JSON（所有 API Key 与 APP ID 已自动剔除）。',
  importSuccess: '配置导入成功并已生效（原有本地 API Key 保持安全未覆盖）。',
  importFailed: '导入失败：{msg}',
  importInvalidJson: '文件不是有效的 JSON，请确认选择的是本插件导出的配置文件',

  // Content Script（划词卡片 & 进度胶囊）
  triggerBtnTitle: '小胡翻译 · 点击翻译选中文本',
  triggerBtnAria: '小胡翻译：翻译选中文本',
  cardNoResponse: '后台服务未返回响应，请重试',
  cardContextInvalid: '扩展刚刚重新加载，请刷新当前页面后再试',
  cardCommError: '消息通信失败：{msg}',
  btnCopyTrans: '复制译文',
  btnSpeakSource: '朗读原文',
  btnSpeakTarget: '朗读译文',
  pillModeFull: '全量翻译',
  pillModePreload: '智能渐进',
  pillModeViewport: '视口按需',
  pillRunning: '小胡翻译 · {mode}中 ({done}/{total})',
  pillDone: '小胡翻译 · 已译 {done} 段',
  pageTranslateFailedPrefix: '[翻译失败]',
  pageTranslateFailedFallback: '翻译失败',
  menuTranslateSelection: '翻译选中文本',
  menuTogglePage: '整页双语翻译 / 还原',

  // 视频字幕（播放器控制栏开关）
  subtitleModeBilingual: '双语字幕',
  subtitleModeTranslated: '仅译文字幕',
  subtitleModeOff: '字幕已关闭',
  subtitleSwitchTitle: '小胡翻译 · 视频字幕：{mode}（点击切换）',
} as const;

export type I18nKey = keyof typeof ZH_CN;

const EN: Record<I18nKey, string> = {
  // Brand & Common
  appName: 'XiaoHu Translate',
  appSettingsTitle: 'XiaoHu Translate · Settings',
  copy: 'Copy',
  copied: 'Copied',
  copyFailed: 'Failed',
  show: 'Show',
  hide: 'Hide',
  add: 'Add',
  delete: 'Delete',
  retry: 'Retry',
  retranslate: 'Retranslate',
  closeEsc: 'Close (Esc)',
  details: 'Details ›',
  translate: 'Translate',
  translating: 'Translating...',
  translatingLong: 'Translating...',

  // Popup
  statusReady: 'Ready to translate',
  statusPaused: 'Paused globally',
  statusTranslated: 'Page translated',
  toggleGlobalTitle: 'Global toggle',
  cycleThemeTitle: 'Theme: {name} (Click to switch)',
  openOptionsTitle: 'Open Settings',
  btnTranslatePage: 'Translate Page',
  btnRestorePage: '↺ Restore Page',
  modeBilingual: 'Dual',
  modeReplace: 'Target',
  tipPageAction:
    'Translate or cleanly restore this page while skipping code blocks and inputs. Toggle Dual or Target-only anytime.',
  labelStrategy: 'Mode',
  tipStrategy:
    'Full: translate whole page; Smart: preload ±250px around viewport; Viewport: translate only visible text after 220ms dwell (lowest token cost).',
  strategyFullShort: 'Full',
  strategyPreloadShort: 'Smart',
  strategyViewportShort: 'Viewport',
  labelEngine: 'Engine',
  tipEngine:
    'Shared by selection, full-page, and quick lookup. API keys stay local; falls back to Mock when no key is set.',
  btnConfigKey: 'API Key',
  swapLangTitle: 'Swap source and target languages',
  ariaDisplayModeGroup: 'Display mode',
  ariaStrategyGroup: 'Page translation loading strategy',
  ariaSourceLang: 'Source language',
  ariaTargetLang: 'Target language',
  labelCurrentSite: 'Current Site',
  tipCurrentSite: 'Auto-translate or disable XiaoHu Translate on this domain. Changes apply immediately.',
  unsupportedPage: 'Unsupported page',
  autoTranslateSite: 'Auto-translate this site on load',
  disableOnSite: 'Disable extension on this site',
  labelQuickLookup: 'Quick Lookup',
  tipQuickLookup: 'Translate any word or snippet instantly (Ctrl+Enter). Reuses local cache automatically.',
  quickPlaceholder: 'Enter text (Ctrl+Enter to translate)...',
  pageNotInjectedHint: 'Content script not ready on this tab. Please refresh the page.',
  quickTranslateFailed: 'Translation failed. Please retry.',
  metaCache: 'Cached',
  metaFallback: 'Fallback',
  usageBarSummary: 'Today {tokens} tok · {hits} cached',
  usageBarSummaryWithCache: 'Today {tokens} tok · {cached} hit · {hits} saved',
  usageBarTitle: 'Click to view detailed Token usage stats in Settings',

  // Options Nav & Topbar
  navGeneral: 'General & Language',
  navAppearance: 'Appearance & Themes',
  navEngines: 'Engines (BYOK)',
  navSelection: 'Text Selection',
  navPage: 'Page Style & Exclusions',
  navSites: 'Site Rules',
  navGlossary: 'Glossary',
  navVocabulary: 'Vocabulary',
  navData: 'Usage, Cache & Data',
  ariaSettingsNav: 'Settings navigation',
  autoSaveDefault: 'Changes save automatically',
  autoSaved: 'Saved',
  engineSavedLocal: 'Engine config saved locally',
  themeSwitched: 'Switched to "{name}" theme',
  presetApplied: 'Preset applied: {name}',
  cacheCleared: 'Cache cleared',
  usageReset: 'Usage stats reset',
  configImported: 'Config imported',

  // Options 1. General
  optEnabledLabel: 'Enable Extension',
  optEnabledDesc: 'Turn off to pause both selection popups and full-page translation',
  optUiLangLabel: 'Interface Language',
  optUiLangDesc: 'Switch UI language for Popup, Settings, and Selection Card instantly',
  optSourceLangLabel: 'Default Source Language',
  optSourceLangDesc: 'Auto Detect is recommended for multilingual browsing',
  optTargetLangLabel: 'Default Target Language',
  optTargetLangDesc: 'Default output language for selection and page translation',
  optSkipNativeLabel: 'Skip Native-Language Pages',
  optSkipNativeDesc: 'Skip auto-translation when the page is already in your target language',
  optActiveEngineLabel: 'Active Engine',
  optActiveEngineDesc: 'Automatically falls back to Mock if no API key is configured',
  optFallbackEngineLabel: 'Fallback Engine',
  optFallbackEngineDesc: 'Used when the primary engine fails or hits rate limits (never falls back to Mock)',

  // Options 1.5 Appearance
  appearanceTitle: 'UI Themes',
  appearanceDesc: 'Syncs instantly across Popup, Settings, and Selection Card without reloading pages',

  // Options 2. Engines
  securityNote:
    'Security Boundary: API keys are stored strictly in local chrome.storage.local and never exposed to web pages. All requests are proxied by the background Service Worker.',
  presetTitle: 'Cost-Saving Presets:',
  presetDeepSeek: 'DeepSeek-V3 (90% Cache)',
  presetOpenAIMini: 'OpenAI Mini',
  presetOllama: 'Local Ollama (Free)',
  fieldAppIdLabel: 'APP ID (Local Only)',
  fieldAppIdPlaceholder: 'Enter Baidu Translate APP ID',
  fieldAppIdDesc: 'Obtained from Baidu Translate Open Platform console for MD5 request signing',
  fieldApiKeyLabel: 'API Key (Local Only)',
  fieldApiKeyBaiduLabel: 'Secret Key (Local Only)',
  fieldApiKeyPlaceholder: 'sk-...',
  fieldApiKeyBaiduPlaceholder: 'Enter Baidu Translate Secret Key',
  fieldApiKeyDesc: 'Stored only on this device and automatically stripped when exporting config',
  fieldBaseUrlLabel: 'Base URL',
  fieldBaseUrlDescOpenAI:
    'Supports OpenAI, DeepSeek (https://api.deepseek.com/v1), OpenRouter, or local Ollama (http://localhost:11434/v1)',
  fieldBaseUrlDescBaidu:
    'Default: https://fanyi-api.baidu.com/api/trans/vip/translate (click "Grant Origin Permission" below if CORS is blocked)',
  fieldModelLabel: 'Model Name',
  fieldModelDesc: 'Lightweight cost-effective models recommended (e.g., deepseek-chat, gpt-4o-mini, Qwen/Qwen2.5-7B-Instruct)',
  fieldConcurrencyLabel: 'Max Concurrency',
  fieldConcurrencyDesc: 'Concurrent batch requests for page translation. Keep 1 for Baidu free tier, 2-4 for LLMs',
  fieldPromptLabel: 'Custom System Prompt',
  fieldPromptDesc: 'Keeping this prompt fixed maximizes server-side Prefix Prompt Cache discounts',
  fieldDisableThinkingLabel: 'Disable Model Thinking / Reasoning (Recommended)',
  fieldDisableThinkingDesc: 'Sends provider-specific no-thinking params (Qwen3 / DashScope / Ollama / Gemini) to cut latency & token cost; auto-retries if rejected by relays',
  btnTestEngine: 'Test Connection',
  btnGrantOrigin: 'Grant Origin Permission',
  testingConn: 'Testing connection...',
  testSuccess: 'Connected ({ms}ms) · Sample: {sample}',
  testFailed: 'Failed: {msg}',
  testError: 'Error: {msg}',
  originGranted: 'Permission granted: {pattern}',
  originDenied: 'Permission request was cancelled or URL is invalid',

  // Options 3. Selection
  selEnabledLabel: 'Enable Text Selection Translation',
  selEnabledDesc: 'Show an isolated Shadow DOM popup when selecting text on web pages',
  selTriggerLabel: 'Trigger Mode',
  selTriggerDesc: 'Icon-first mode is recommended to prevent accidental popups',
  selTriggerIcon: 'Show icon first, click to expand (Recommended)',
  selTriggerDirect: 'Open translation card immediately on select',
  selTriggerModifier: 'Hold modifier key while selecting',
  selModifierLabel: 'Modifier Key',
  selModifierDesc: 'Only applies when Trigger Mode is set to Modifier Key',
  selDisableEditableLabel: 'Disable Inside Inputs & Editors',
  selDisableEditableDesc: 'Automatically ignores input, textarea, and contenteditable elements',
  selShowTtsLabel: 'Show Text-to-Speech (TTS) Buttons',
  selShowTtsDesc: 'Uses native browser speechSynthesis to read source and target text',
  selAutoCopyLabel: 'Auto-Copy Translation Result',
  selAutoCopyDesc: 'Automatically copies the translated text to clipboard on success',
  selHoverEnabledLabel: 'Enable Hover Paragraph Translation (Lowest Token Cost)',
  selHoverEnabledDesc: 'Hover over any paragraph and tap the modifier key to translate just that block; tap again to remove',
  selHoverKeyLabel: 'Hover Trigger Key',
  selHoverKeyDesc: 'Tap and release this key while hovering a paragraph (default: Alt, safe with Alt+T)',
  shortcutsTitle: 'Global Keyboard Shortcuts',
  shortcutsDesc: 'Default: Alt+T (Translate / Restore page) and Alt+Shift+T (Toggle Bilingual / Target-only)',
  btnOpenShortcuts: 'Customize Shortcuts',

  // Options Vocabulary
  vocabTitle: 'Saved Vocabulary & Bookmarks',
  vocabDesc: 'Click "☆ Save" on any selection card to collect words & sentences. Export to CSV for Excel / Anki.',
  vocabSearchPlaceholder: 'Search source or translation...',
  vocabExportCsv: 'Export CSV',
  vocabClearAll: 'Clear All',
  vocabEmpty: 'No saved words yet. Click "☆ Save" on a selection translation card to collect them.',
  vocabCleared: 'Vocabulary cleared',
  confirmClearVocab: 'Clear all {count} saved vocabulary entries? This cannot be undone.',
  vocabExported: 'Exported {count} entries to CSV',
  vocabSourceLink: 'Source page',
  btnFavorite: '☆ Save',
  btnFavorited: '★ Saved',

  // Options 4. Page Style
  pageDisplayModeLabel: 'Default Display Mode',
  pageDisplayModeDesc: 'Can be toggled anytime in the Popup without re-translating',
  pageDisplayBilingual: 'Bilingual (Original + Translation)',
  pageDisplayReplace: 'Target Only (Hide Original)',
  pageStrategyLabel: 'Page Loading Strategy',
  pageStrategyDesc: 'Control translation scope & token budget: Full / Smart Preload / Strict Viewport',
  pageStrategyFull: 'Full Page (Translate all blocks immediately)',
  pageStrategyPreload: 'Smart Progressive (Viewport ±250px, Recommended)',
  pageStrategyViewport: 'Strict Viewport (Translate on scroll dwell, Most economical)',
  pagePresetLabel: 'Visual Style Preset',
  pagePresetDesc: 'Applies live to already translated pages',
  pageFontScaleLabel: 'Font Size Scale',
  pageFontScaleDesc: 'Relative font size compared to original paragraph text',
  pageSkipTagsLabel: 'Excluded HTML Tags (comma-separated)',
  pageSkipTagsDesc: 'Protects code blocks, icons, and interactive controls from being translated',
  pageExcludeLabel: 'Custom Exclude CSS Selectors (one per line)',
  pageExcludeDesc: 'Skip specific page regions such as ads, sidebars, or custom widgets',

  // Options 5. Site Rules
  sitesAutoLabel: 'Auto-Translate Domains (one per line)',
  sitesAutoDesc: 'Automatically translate matching sites (including subdomains), e.g. developer.mozilla.org',
  sitesDisabledLabel: 'Disabled Domains (one per line)',
  sitesDisabledDesc: 'Completely disable the extension on these domains (overrides auto-translate)',

  // Options 6. Glossary
  glossaryTitle: 'Custom Terminology Glossary',
  glossaryDesc: 'Matched terms are injected into LLM prompts to enforce consistent translations',
  glossarySourcePlaceholder: 'Source term (e.g., Service Worker)',
  glossaryTargetPlaceholder: 'Target translation',
  glossaryCaseSensitive: 'Case sensitive',
  glossaryEmpty: 'No glossary entries yet. Entries added above apply to LLM prompts and Mock engine.',

  // Options 7. Usage, Cache & Data
  usageTitle: 'LLM Token Usage Statistics',
  usageDesc: 'Tracks real API usage responses including server Prompt Cache hits and local cache savings',
  btnResetUsage: 'Reset Stats',
  statTodayTotalLabel: 'Today Total Tokens',
  statTodayPromptCacheLabel: 'Today Prompt Cache Hits',
  statTotalTokensLabel: 'All-Time Total Tokens',
  statLocalHitsLabel: 'Local Cache Savings',
  statIoDetail: 'In {in} / Out {out}',
  statTodayReqs: 'Today API calls: {count}',
  statTotalReqs: 'Total API calls: {count}',
  statHitsUnit: '{count} hits',
  cacheEnabledLabel: 'Enable Local Translation Cache',
  cacheEnabledDesc: 'Reuse cached translations for identical text to cut API cost and latency',
  cacheTtlLabel: 'Cache TTL (Days)',
  cacheTtlDesc: 'Entries older than TTL days expire automatically',
  cacheMaxLabel: 'Max Cache Entries (LRU)',
  cacheMaxDesc: 'Least-recently-used entries are evicted when exceeding this limit',
  cacheStatsLoading: 'Loading cache stats...',
  cacheStatsText: '{count} cached entries (~{kb} KB)',
  cacheStatsError: 'Failed to load cache stats',
  btnClearCache: 'Clear Cache',
  importExportTitle: 'Import & Sanitized Export',
  importExportDesc: 'Exported JSON strips all API keys and APP IDs automatically for safe backup or sharing.',
  btnExportConfig: 'Export Sanitized JSON',
  btnImportConfig: 'Import JSON',
  exportSuccess: 'Exported sanitized JSON (all API keys & APP IDs stripped).',
  importSuccess: 'Configuration imported (existing local API keys preserved safely).',
  importFailed: 'Import failed: {msg}',
  importInvalidJson: 'The file is not valid JSON. Make sure you selected a config file exported by this extension.',

  // Content Script
  triggerBtnTitle: 'XiaoHu Translate · Click to translate selection',
  triggerBtnAria: 'XiaoHu Translate: translate selected text',
  cardNoResponse: 'No response from background service. Please retry.',
  cardContextInvalid: 'Extension was reloaded. Please refresh this page and try again.',
  cardCommError: 'Message error: {msg}',
  btnCopyTrans: 'Copy',
  btnSpeakSource: 'Read Src',
  btnSpeakTarget: 'Read Out',
  pillModeFull: 'Full',
  pillModePreload: 'Smart',
  pillModeViewport: 'Viewport',
  pillRunning: 'XiaoHu · {mode} ({done}/{total})',
  pillDone: 'XiaoHu · Translated {done} blocks',
  pageTranslateFailedPrefix: '[Translation Failed]',
  pageTranslateFailedFallback: 'Translation failed',
  menuTranslateSelection: 'Translate selected text',
  menuTogglePage: 'Translate / Restore page',

  // Video subtitles (player control bar switch)
  subtitleModeBilingual: 'Bilingual subtitles',
  subtitleModeTranslated: 'Translation only',
  subtitleModeOff: 'Subtitles off',
  subtitleSwitchTitle: 'XiaoHu Translate · Video subtitles: {mode} (click to switch)',
};

const DICT: Record<UiLanguage, Record<I18nKey, string>> = {
  'zh-CN': ZH_CN,
  en: EN,
};

export function t(
  key: I18nKey,
  lang: UiLanguage = 'zh-CN',
  vars?: Record<string, string | number>,
): string {
  const table = DICT[lang] ?? ZH_CN;
  let text = table[key] ?? ZH_CN[key];
  if (vars) {
    for (const [k, v] of Object.entries(vars)) {
      text = text.replaceAll(`{${k}}`, String(v));
    }
  }
  return text;
}

const LANG_LABELS_EN: Record<string, string> = {
  auto: 'Auto Detect',
  'zh-CN': 'Chinese (Simplified)',
  'zh-TW': 'Chinese (Traditional)',
  en: 'English',
  ja: 'Japanese',
  ko: 'Korean',
  fr: 'French',
  de: 'German',
  es: 'Spanish',
  ru: 'Russian',
};

const ENGINE_LABELS_EN: Record<EngineId, { label: string; description: string }> = {
  mock: {
    label: 'Built-in Mock (Zero Config)',
    description: 'Returns [Mock -> Target] locally for zero-config end-to-end testing.',
  },
  'openai-compatible': {
    label: 'OpenAI-Compatible (BYOK)',
    description: 'Works with OpenAI, DeepSeek, OpenRouter, local Ollama, etc.',
  },
  baidu: {
    label: 'Baidu Translate API',
    description: 'Requires Baidu Translate APP ID & Secret Key (recommended concurrency: 1).',
  },
  'chrome-builtin': {
    label: 'Chrome Built-in (Unavailable)',
    description: 'Chrome Built-in Translator API requires page context; reserved for future use.',
  },
  deepl: {
    label: 'DeepL (Reserved)',
    description: 'Reserved DeepL adapter slot for future extension.',
  },
};

const PRESET_LABELS_EN: Record<PageStylePreset, { label: string; description: string }> = {
  subtle: { label: 'Subtle', description: 'Soft muted tone that keeps focus on original text' },
  highlight: { label: 'Highlight', description: 'Soft blue tint with rounded padding' },
  underline: { label: 'Dashed Underline', description: 'Inherits text color with subtle dashed underline' },
  quote: { label: 'Left Quote Bar', description: 'Left accent border ideal for long-form reading' },
};

const THEME_LABELS_EN: Record<UiTheme, { label: string; description: string }> = {
  default: { label: 'Pine Minimal', description: 'Crisp pine-blue gradient & clean white cards' },
  cyber: { label: 'Cyber Tech', description: 'Deep obsidian navy with glowing cyan HUD borders' },
  healing: { label: 'Soft Healing', description: 'Warm cream-sage gradient & Morandi palette' },
  strawberry: { label: 'Strawberry Pink', description: 'Blush sakura backdrop & glossy berry buttons' },
  cream: { label: 'Cream Cartoon', description: 'Butter-cream canvas, sky-blue 3D & honey accents' },
};

export function getLocalizedLanguageLabel(code: LanguageCode, fallbackZh: string, lang: UiLanguage): string {
  if (lang === 'en') return LANG_LABELS_EN[code] ?? fallbackZh;
  return fallbackZh;
}

export function getLocalizedEngineMeta(
  id: EngineId,
  fallbackZh: { label: string; description: string },
  lang: UiLanguage,
): { label: string; description: string } {
  if (lang === 'en') return ENGINE_LABELS_EN[id] ?? fallbackZh;
  return fallbackZh;
}

export function getLocalizedPresetMeta(
  id: PageStylePreset,
  fallbackZh: { label: string; description: string },
  lang: UiLanguage,
): { label: string; description: string } {
  if (lang === 'en') return PRESET_LABELS_EN[id] ?? fallbackZh;
  return fallbackZh;
}

export function getLocalizedThemeMeta(
  id: UiTheme,
  fallbackZh: { label: string; description: string },
  lang: UiLanguage,
): { label: string; description: string } {
  if (lang === 'en') return THEME_LABELS_EN[id] ?? fallbackZh;
  return fallbackZh;
}

/**
 * 批量扫描并更新 DOM 上的 data-i18n* 属性
 */
export function applyI18nToDocument(lang: UiLanguage, titleKey?: I18nKey): void {
  document.documentElement.lang = lang;
  if (titleKey) {
    document.title = t(titleKey, lang);
  }

  document.querySelectorAll<HTMLElement>('[data-i18n]').forEach((el) => {
    const key = el.dataset.i18n as I18nKey | undefined;
    if (key) el.textContent = t(key, lang);
  });

  document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('[data-i18n-placeholder]').forEach((el) => {
    const key = el.dataset.i18nPlaceholder as I18nKey | undefined;
    if (key) el.placeholder = t(key, lang);
  });

  document.querySelectorAll<HTMLElement>('[data-i18n-title]').forEach((el) => {
    const key = el.dataset.i18nTitle as I18nKey | undefined;
    if (key) el.title = t(key, lang);
  });

  document.querySelectorAll<HTMLElement>('[data-i18n-aria]').forEach((el) => {
    const key = el.dataset.i18nAria as I18nKey | undefined;
    if (key) el.setAttribute('aria-label', t(key, lang));
  });

  document.querySelectorAll<HTMLElement>('[data-i18n-tip]').forEach((el) => {
    const key = el.dataset.i18nTip as I18nKey | undefined;
    if (key) el.setAttribute('data-tip', t(key, lang));
  });
}
