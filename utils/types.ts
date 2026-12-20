/**
 * 全局核心类型定义、存储数据结构与统一消息协议
 */

/** 支持的翻译引擎 ID */
export type EngineId =
  | 'mock'
  | 'openai-compatible'
  | 'baidu'
  | 'chrome-builtin'
  | 'deepl';

/** 划词触发模式 */
export type SelectionTriggerMode = 'icon' | 'direct' | 'modifier';

/** 划词修饰键 */
export type ModifierKey = 'Alt' | 'Control' | 'Shift' | 'Meta';

/** 整页翻译展示模式 */
export type PageDisplayMode = 'bilingual' | 'replace';

/** 整页翻译视觉预设 */
export type PageStylePreset = 'subtle' | 'highlight' | 'underline' | 'quote';

/** 整页翻译加载策略：全量 / 智能预加载 / 严格视口按需 */
export type PageLoadingStrategy = 'full' | 'preload' | 'viewport';

/** 视频外挂字幕展示模式：双语（译文在上、原文在下）/ 仅译文 / 关闭 */
export type SubtitleDisplayMode = 'bilingual' | 'translated' | 'off';

/** 界面语言 */
export type UiLanguage = 'zh-CN' | 'en';

/** 界面皮肤主题 */
export type UiTheme = 'default' | 'cyber' | 'healing' | 'strawberry' | 'cream';

/** 品牌与划词悬浮图标预设 */
export type BrandIconPreset = 'hu' | 'fan' | 'yi' | 'custom';

/** 常用语言代码（支持 auto 及自定义 ISO 639-1 / BCP-47 字符串） */
export type LanguageCode =
  | 'auto'
  | 'zh-CN'
  | 'zh-TW'
  | 'en'
  | 'ja'
  | 'ko'
  | 'fr'
  | 'de'
  | 'es'
  | 'ru'
  | (string & {});

// ==================== chrome.storage.sync ====================

export interface GeneralSettings {
  enabled: boolean;
  uiLanguage: UiLanguage;
  theme: UiTheme;
  brandIconPreset: BrandIconPreset;
  sourceLang: LanguageCode;
  targetLang: LanguageCode;
  skipNativePage: boolean;
  activeEngineId: EngineId;
  fallbackEngineId: EngineId;
}

export interface SelectionSettings {
  enabled: boolean;
  triggerMode: SelectionTriggerMode;
  modifierKey: ModifierKey;
  disableInEditable: boolean;
  showTTS: boolean;
  autoCopyResult: boolean;
  /** 悬停单段翻译（鼠标指到段落后轻按修饰键只翻该段，极省 Token） */
  hoverTranslateEnabled: boolean;
  hoverModifierKey: ModifierKey;
}

export interface PageTranslateSettings {
  displayMode: PageDisplayMode;
  loadingStrategy: PageLoadingStrategy;
  stylePreset: PageStylePreset;
  fontSizeScale: number;
  skipTags: string[];
  customExcludeSelectors: string[];
}

export interface SiteRulesSettings {
  autoTranslateDomains: string[];
  disabledDomains: string[];
}

export interface VideoSubtitleSettings {
  displayMode: SubtitleDisplayMode;
}

export interface SyncStorageSchema {
  schemaVersion: number;
  general: GeneralSettings;
  selection: SelectionSettings;
  pageTranslate: PageTranslateSettings;
  siteRules: SiteRulesSettings;
  /** 视频外挂字幕偏好（v3 新增；存量配置缺失时回退默认值） */
  videoSubtitle: VideoSubtitleSettings;
}

// ==================== chrome.storage.local ====================

export interface EngineConfig {
  appId?: string;
  apiKey: string;
  baseUrl: string;
  model: string;
  maxConcurrency: number;
  systemPrompt: string;
  /** 关闭大模型思考/推理模式（省 Token 且大幅提速，仅 OpenAI 兼容引擎生效） */
  disableThinking?: boolean;
  /**
   * apiKey 绑定的接口源（scheme + host + port）：Key 只会发往该源，
   * 仅修改 baseUrl 而未重新输入 Key 时后台会拒绝请求，防止旧 Key 外泄。空串表示未绑定。
   */
  keyBoundOrigin?: string;
}

export type EngineConfigMap = Record<EngineId, EngineConfig>;

export interface CacheSettings {
  enabled: boolean;
  ttlDays: number;
  maxEntries: number;
}

export interface GlossaryEntry {
  id: string;
  source: string;
  target: string;
  caseSensitive: boolean;
}

export interface TranslationCacheEntry {
  text: string;
  createdAt: number;
  lastAccessedAt: number;
}

export type TranslationCacheMap = Record<string, TranslationCacheEntry>;

export interface TokenUsageDelta {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  /** 服务端 Prompt Cache 命中 Token（如 DeepSeek prompt_cache_hit_tokens / OpenAI cached_tokens） */
  cachedPromptTokens: number;
}

export interface UsageBucket {
  requests: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cachedPromptTokens: number;
  localCacheHits: number;
}

export interface UsageStats {
  todayDate: string;
  today: UsageBucket;
  total: UsageBucket;
}

export interface VocabularyEntry {
  id: string;
  source: string;
  target: string;
  sourceLang: LanguageCode;
  targetLang: LanguageCode;
  url?: string;
  title?: string;
  createdAt: number;
}

export interface LocalStorageSchema {
  engineConfigs: EngineConfigMap;
  cacheSettings: CacheSettings;
  glossary: GlossaryEntry[];
  vocabulary: VocabularyEntry[];
  translationCache: TranslationCacheMap;
  usageStats: UsageStats;
  /** 用户上传的自定义品牌/划词图标（128x128 Data URL，仅存 local 避免超出 sync 8KB 限制） */
  customBrandIcon: string;
}

// ==================== chrome.storage.session ====================

export interface TabTranslationState {
  isTranslated: boolean;
  displayMode: PageDisplayMode;
  targetLang: LanguageCode;
  engineId: EngineId;
}

export interface SessionStorageSchema {
  /** Key 为字符串化的 tabId */
  tabStates: Record<string, TabTranslationState>;
  /** Key 为引擎 ID，值为限流结束的毫秒时间戳 */
  rateLimitUntil: Partial<Record<EngineId, number>>;
}

// ==================== 翻译引擎适配器接口 ====================

export type TranslatorErrorCode =
  | 'AUTH_ERROR'
  | 'RATE_LIMITED'
  | 'TIMEOUT'
  | 'NETWORK_ERROR'
  | 'INVALID_RESPONSE'
  | 'INVALID_CONFIG'
  | 'UNSUPPORTED_ENGINE'
  | 'EMPTY_TEXT'
  | 'UNKNOWN_ERROR'
  /** 调用方主动取消：不是失败，不重试、不降级备用引擎 */
  | 'ABORTED';

export interface SerializedTranslatorError {
  code: TranslatorErrorCode;
  message: string;
  status?: number;
  retryable: boolean;
  retryAfterMs?: number;
  engineId?: EngineId;
}

export interface TranslateRequestParams {
  text: string;
  sourceLang: LanguageCode;
  targetLang: LanguageCode;
  engineConfig: EngineConfig;
  glossary?: GlossaryEntry[];
  signal?: AbortSignal;
}

export interface TranslateResultPayload {
  translatedText: string;
  engineId: EngineId;
  detectedSourceLang?: LanguageCode;
  fromCache: boolean;
  usedFallback: boolean;
  fallbackReason?: string;
}

export interface EngineConnectionTestResult {
  ok: boolean;
  engineId: EngineId;
  latencyMs: number;
  sampleOutput?: string;
  error?: SerializedTranslatorError;
}

export interface TranslateBatchRequestParams {
  items: Array<{ id: string; text: string }>;
  sourceLang: LanguageCode;
  targetLang: LanguageCode;
  engineConfig: EngineConfig;
  glossary?: GlossaryEntry[];
  signal?: AbortSignal;
}

export interface TranslatorAdapter {
  readonly id: EngineId;
  readonly name: string;
  readonly requiresApiKey: boolean;
  translate(params: TranslateRequestParams): Promise<{
    translatedText: string;
    detectedSourceLang?: LanguageCode;
    usage?: TokenUsageDelta;
  }>;
  /** 可选：单次请求合并翻译多段文本（如 LLM 批量翻译），大幅降低 Token 与延迟 */
  translateBatch?(params: TranslateBatchRequestParams): Promise<{
    translations: Record<string, string>;
    usage?: TokenUsageDelta;
  }>;
  testConnection(config: EngineConfig): Promise<{
    sampleOutput: string;
  }>;
}

// ==================== 统一消息协议（判别联合） ====================

export type RuntimeMessage =
  | {
      type: 'TRANSLATE_TEXT';
      payload: {
        text: string;
        sourceLang?: LanguageCode;
        targetLang?: LanguageCode;
        engineId?: EngineId;
        bypassCache?: boolean;
      };
    }
  | {
      type: 'TRANSLATE_BATCH';
      payload: {
        items: Array<{ id: string; text: string }>;
        sourceLang?: LanguageCode;
        targetLang?: LanguageCode;
        engineId?: EngineId;
        bypassCache?: boolean;
      };
    }
  | {
      type: 'TEST_ENGINE_CONNECTION';
      payload: {
        engineId: EngineId;
        configOverride?: Partial<EngineConfig>;
      };
    }
  | {
      type: 'GET_TAB_STATE';
      payload: {
        tabId?: number;
      };
    }
  | {
      type: 'SET_TAB_STATE';
      payload: {
        tabId?: number;
        state: TabTranslationState | null;
      };
    }
  | {
      type: 'CLEAR_CACHE';
    }
  | {
      type: 'GET_CACHE_STATS';
    }
  | {
      type: 'GET_USAGE_STATS';
    }
  | {
      type: 'RESET_USAGE_STATS';
    }
  | {
      type: 'GET_VOCABULARY';
    }
  | {
      type: 'CHECK_VOCABULARY';
      payload: {
        source: string;
      };
    }
  | {
      type: 'ADD_VOCABULARY';
      payload: Omit<VocabularyEntry, 'id' | 'createdAt'>;
    }
  | {
      type: 'REMOVE_VOCABULARY';
      payload: { id?: string; source?: string };
    }
  | {
      type: 'CLEAR_VOCABULARY';
    };

/** 后台主动向 Content Script 下发的指令消息 */
export type ContentCommandMessage =
  | {
      type: 'CONTEXT_MENU_TRANSLATE_SELECTION';
      payload: {
        text: string;
      };
    }
  | {
      type: 'TOGGLE_PAGE_TRANSLATE';
      payload?: {
        displayMode?: PageDisplayMode;
      };
    }
  | {
      type: 'RESTORE_PAGE_TRANSLATE';
    }
  | {
      type: 'SET_PAGE_DISPLAY_MODE';
      payload: {
        displayMode: PageDisplayMode;
      };
    };

export interface BatchTranslateItemResult {
  id: string;
  ok: boolean;
  data?: TranslateResultPayload;
  error?: SerializedTranslatorError;
}

// ==================== 视频字幕批量翻译长连接（Content Script → Background） ====================

/**
 * 端口名。与一次性的 TRANSLATE_BATCH 消息分开：
 * 长连接上每批字幕一个 requestId，可以单独取消；断开端口即中止该端口上的全部在途请求
 */
export const PORT_SUBTITLE_BATCH = 'xht-subtitle-batch';

/** Content → Background：提交一批字幕 */
export interface SubtitleBatchTranslateRequest {
  type: 'TRANSLATE';
  /** 同一端口内唯一，用于对应结果与取消 */
  requestId: string;
  items: Array<{ id: string; text: string }>;
  sourceLang?: LanguageCode;
  targetLang?: LanguageCode;
  engineId?: EngineId;
}

/** Content → Background：取消指定请求；不带 requestId 表示取消该端口上的全部在途请求 */
export interface SubtitleBatchCancelRequest {
  type: 'CANCEL';
  requestId?: string;
}

export type SubtitleBatchPortRequest = SubtitleBatchTranslateRequest | SubtitleBatchCancelRequest;

/** Background → Content */
export type SubtitleBatchPortResponse =
  | {
      /** 整批结束：逐条结果（个别条目失败时该条 ok 为 false） */
      type: 'RESULT';
      requestId: string;
      results: BatchTranslateItemResult[];
    }
  | {
      /** 请求在完成前被取消（CANCEL 或端口断开） */
      type: 'ABORTED';
      requestId: string;
    }
  | {
      /** 请求未能执行（消息不合法、并发过多等） */
      type: 'REJECTED';
      requestId: string;
      error: SerializedTranslatorError;
    };

export interface CacheStats {
  entryCount: number;
  approxBytes: number;
}

export type RuntimeResponse<T = unknown> =
  | {
      ok: true;
      data: T;
    }
  | {
      ok: false;
      error: SerializedTranslatorError;
    };
