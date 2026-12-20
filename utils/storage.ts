/**
 * 三层存储（sync / local / session）封装、默认值深合并、版本迁移与 LRU/TTL 翻译缓存
 *
 * 安全边界：
 * - API Key 仅存储在 chrome.storage.local 的 engineConfigs 中，严禁写入 sync。
 * - Content Script 仅可读取 sync 配置，严禁调用本模块中读取 engineConfigs 的函数。
 */

import type {
  CacheSettings,
  CacheStats,
  EngineConfig,
  EngineConfigMap,
  EngineId,
  GlossaryEntry,
  LanguageCode,
  LocalStorageSchema,
  SessionStorageSchema,
  SubtitleDisplayMode,
  SyncStorageSchema,
  TabTranslationState,
  TranslationCacheEntry,
  TranslationCacheMap,
  UsageBucket,
  UsageStats,
  VideoSubtitleSettings,
  VocabularyEntry,
} from './types';

/**
 * 当前 sync 配置的版本：
 * - v2：默认跳过列表移除 nav；
 * - v3：新增视频外挂字幕偏好 videoSubtitle（缺失时由默认值补齐，旧配置无感）
 */
export const CURRENT_SCHEMA_VERSION = 3;

export const DEFAULT_SYSTEM_PROMPT =
  '你是一名专业翻译助手。请将用户提供的原文准确、自然、流畅地翻译为目标语言。仅输出译文内容，不要添加任何解释、引号或额外说明；保留专有名词、代码标识符与原始换行结构。';

export const DEFAULT_SKIP_TAGS = [
  'code',
  'pre',
  'kbd',
  'var',
  'samp',
  'svg',
  'script',
  'style',
  'noscript',
  'iframe',
  'textarea',
  'input',
  'select',
  'button',
  'math',
];

export const DEFAULT_SYNC_STORAGE: SyncStorageSchema = {
  schemaVersion: CURRENT_SCHEMA_VERSION,
  general: {
    enabled: true,
    uiLanguage: 'zh-CN',
    theme: 'default',
    brandIconPreset: 'hu',
    sourceLang: 'auto',
    targetLang: 'zh-CN',
    skipNativePage: true,
    activeEngineId: 'mock',
    fallbackEngineId: 'mock',
  },
  selection: {
    enabled: true,
    triggerMode: 'icon',
    modifierKey: 'Alt',
    disableInEditable: true,
    showTTS: true,
    autoCopyResult: false,
    hoverTranslateEnabled: true,
    hoverModifierKey: 'Alt',
  },
  pageTranslate: {
    displayMode: 'bilingual',
    loadingStrategy: 'preload',
    stylePreset: 'subtle',
    fontSizeScale: 0.95,
    skipTags: [...DEFAULT_SKIP_TAGS],
    customExcludeSelectors: [],
  },
  siteRules: {
    autoTranslateDomains: [],
    disabledDomains: [],
  },
  videoSubtitle: {
    displayMode: 'bilingual',
  },
};

const DEFAULT_VIDEO_SUBTITLE: VideoSubtitleSettings = DEFAULT_SYNC_STORAGE.videoSubtitle;

const SUBTITLE_DISPLAY_MODES: ReadonlySet<string> = new Set<SubtitleDisplayMode>([
  'bilingual',
  'translated',
  'off',
]);

/** 校验视频字幕展示模式：缺失或不合法的值（被篡改的 sync 数据、导入的旧配置）一律回退为双语 */
export function normalizeSubtitleDisplayMode(value: unknown): SubtitleDisplayMode {
  return typeof value === 'string' && SUBTITLE_DISPLAY_MODES.has(value)
    ? (value as SubtitleDisplayMode)
    : DEFAULT_VIDEO_SUBTITLE.displayMode;
}

export const DEFAULT_ENGINE_CONFIGS: EngineConfigMap = {
  mock: {
    apiKey: '',
    baseUrl: '',
    model: 'mock-v1',
    maxConcurrency: 6,
    systemPrompt: '',
  },
  'openai-compatible': {
    apiKey: '',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
    maxConcurrency: 3,
    systemPrompt: DEFAULT_SYSTEM_PROMPT,
    disableThinking: true,
  },
  baidu: {
    appId: '',
    apiKey: '',
    baseUrl: 'https://fanyi-api.baidu.com/api/trans/vip/translate',
    model: 'baidu-general',
    maxConcurrency: 1,
    systemPrompt: '',
  },
  'chrome-builtin': {
    apiKey: '',
    baseUrl: '',
    model: 'chrome-translator',
    maxConcurrency: 4,
    systemPrompt: '',
  },
  deepl: {
    apiKey: '',
    baseUrl: 'https://api-free.deepl.com/v2/translate',
    model: 'deepl-default',
    maxConcurrency: 3,
    systemPrompt: '',
  },
};

export const DEFAULT_CACHE_SETTINGS: CacheSettings = {
  enabled: true,
  ttlDays: 30,
  maxEntries: 5000,
};

export function getLocalDateString(date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function createEmptyUsageBucket(): UsageBucket {
  return {
    requests: 0,
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    cachedPromptTokens: 0,
    localCacheHits: 0,
  };
}

export function createDefaultUsageStats(): UsageStats {
  return {
    todayDate: getLocalDateString(),
    today: createEmptyUsageBucket(),
    total: createEmptyUsageBucket(),
  };
}

export const DEFAULT_LOCAL_STORAGE: LocalStorageSchema = {
  engineConfigs: DEFAULT_ENGINE_CONFIGS,
  cacheSettings: DEFAULT_CACHE_SETTINGS,
  glossary: [],
  vocabulary: [],
  translationCache: {},
  usageStats: createDefaultUsageStats(),
  customBrandIcon: '',
};

export const DEFAULT_SESSION_STORAGE: SessionStorageSchema = {
  tabStates: {},
  rateLimitUntil: {},
};

/**
 * 合并与克隆时一律忽略的键：导入的 JSON 可借这些键篡改合并结果的原型
 */
const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * 递归深合并（以默认值作为结构基准，数组采用覆盖策略以保留用户删除行为）
 */
export function deepMerge<T>(defaults: T, override: unknown): T {
  if (override === null || override === undefined) {
    return cloneValue(defaults);
  }
  if (Array.isArray(defaults)) {
    return (Array.isArray(override) ? cloneValue(override) : cloneValue(defaults)) as T;
  }
  if (isPlainObject(defaults) && isPlainObject(override)) {
    const result: Record<string, unknown> = {};
    const defaultObj = defaults as Record<string, unknown>;
    const overrideObj = override as Record<string, unknown>;
    const keys = new Set(
      [...Object.keys(defaultObj), ...Object.keys(overrideObj)].filter(
        (key) => !UNSAFE_OBJECT_KEYS.has(key),
      ),
    );
    for (const key of keys) {
      if (Object.prototype.hasOwnProperty.call(defaultObj, key)) {
        result[key] = deepMerge(defaultObj[key], overrideObj[key]);
      } else {
        result[key] = cloneValue(overrideObj[key]);
      }
    }
    return result as T;
  }
  return cloneValue(override) as T;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function cloneValue<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => cloneValue(item)) as T;
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (UNSAFE_OBJECT_KEYS.has(k)) continue;
      out[k] = cloneValue(v);
    }
    return out as T;
  }
  return value;
}

/**
 * 迁移旧版本 sync 配置到当前 schemaVersion
 */
function migrateSyncSettings(raw: Partial<SyncStorageSchema>): SyncStorageSchema {
  const prevVersion = typeof raw.schemaVersion === 'number' ? raw.schemaVersion : 0;
  const merged = deepMerge(DEFAULT_SYNC_STORAGE, raw);
  if (prevVersion < 2) {
    // v2 迁移：移除默认跳过列表中的 nav，使侧边抽屉与导航菜单可直接翻译（用户仍可在设置页手动加回）
    merged.pageTranslate.skipTags = merged.pageTranslate.skipTags.filter(
      (tag) => tag.trim().toLowerCase() !== 'nav',
    );
  }
  // v3 迁移：videoSubtitle 缺失时 deepMerge 已补上默认值；这里再校正类型不对或取值非法的情况，
  // 并丢弃多余字段，调用方拿到的永远是合法的 { displayMode }
  const videoSubtitle = merged.videoSubtitle as VideoSubtitleSettings | undefined;
  merged.videoSubtitle = {
    displayMode: normalizeSubtitleDisplayMode(videoSubtitle?.displayMode),
  };
  if (merged.schemaVersion < CURRENT_SCHEMA_VERSION) {
    merged.schemaVersion = CURRENT_SCHEMA_VERSION;
  }
  return merged;
}

// ==================== Sync Storage 读写 ====================

export async function getSyncSettings(): Promise<SyncStorageSchema> {
  const raw = (await chrome.storage.sync.get(null)) as Partial<SyncStorageSchema>;
  return migrateSyncSettings(raw);
}

/** 串行化 sync 写队列：setSyncSettings 是全量读-改-写，并发写会互相覆盖 */
let syncWriteChain: Promise<unknown> = Promise.resolve();
function runSyncSerialized<T>(task: () => Promise<T>): Promise<T> {
  const next = syncWriteChain.then(task, task);
  syncWriteChain = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

export async function setSyncSettings(
  patch: DeepPartial<SyncStorageSchema>,
): Promise<SyncStorageSchema> {
  return runSyncSerialized(async () => {
    const current = await getSyncSettings();
    const next = deepMerge(current, patch);
    next.schemaVersion = CURRENT_SCHEMA_VERSION;
    await chrome.storage.sync.set(next);
    return next;
  });
}

// ==================== Local Storage 读写（含敏感配置） ====================

export async function getEngineConfigs(): Promise<EngineConfigMap> {
  const raw = await chrome.storage.local.get('engineConfigs');
  return deepMerge(DEFAULT_ENGINE_CONFIGS, raw.engineConfigs);
}

export async function getEngineConfig(engineId: EngineId): Promise<EngineConfig> {
  const configs = await getEngineConfigs();
  return configs[engineId];
}

/**
 * 串行化本地配置写队列：setEngineConfigs 与 setCacheSettings 都是整表读-改-写，
 * 并发写（如设置页防抖保存与导入配置同时发生）会互相覆盖
 */
let localConfigWriteChain: Promise<unknown> = Promise.resolve();
function runLocalConfigSerialized<T>(task: () => Promise<T>): Promise<T> {
  const next = localConfigWriteChain.then(task, task);
  localConfigWriteChain = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

export async function setEngineConfigs(
  patch: Partial<Record<EngineId, Partial<EngineConfig>>>,
): Promise<EngineConfigMap> {
  return runLocalConfigSerialized(async () => {
    const current = await getEngineConfigs();
    const next = deepMerge(current, patch);
    await chrome.storage.local.set({ engineConfigs: next });
    return next;
  });
}

export async function getCacheSettings(): Promise<CacheSettings> {
  const raw = await chrome.storage.local.get('cacheSettings');
  return deepMerge(DEFAULT_CACHE_SETTINGS, raw.cacheSettings);
}

export async function setCacheSettings(
  patch: Partial<CacheSettings>,
): Promise<CacheSettings> {
  return runLocalConfigSerialized(async () => {
    const current = await getCacheSettings();
    const next = deepMerge(current, patch);
    await chrome.storage.local.set({ cacheSettings: next });
    return next;
  });
}

export async function getGlossary(): Promise<GlossaryEntry[]> {
  const raw = await chrome.storage.local.get('glossary');
  return Array.isArray(raw.glossary) ? (raw.glossary as GlossaryEntry[]) : [];
}

export async function setGlossary(entries: GlossaryEntry[]): Promise<void> {
  await chrome.storage.local.set({ glossary: entries });
}

// ==================== 自定义品牌/划词图标（仅存 local，不触碰 API Key） ====================

export async function getCustomBrandIcon(): Promise<string> {
  const raw = await chrome.storage.local.get('customBrandIcon');
  return typeof raw.customBrandIcon === 'string' ? raw.customBrandIcon : '';
}

export async function setCustomBrandIcon(dataUrl: string): Promise<void> {
  await chrome.storage.local.set({ customBrandIcon: dataUrl });
}

// ==================== 生词本 / 划词收藏 ====================

let vocabWriteChain: Promise<unknown> = Promise.resolve();
function runVocabSerialized<T>(task: () => Promise<T>): Promise<T> {
  const next = vocabWriteChain.then(task, task);
  vocabWriteChain = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

export async function getVocabulary(): Promise<VocabularyEntry[]> {
  const raw = await chrome.storage.local.get('vocabulary');
  return Array.isArray(raw.vocabulary) ? (raw.vocabulary as VocabularyEntry[]) : [];
}

/** 判断某原文是否已在生词本中（与 addVocabularyEntry 使用相同的忽略大小写去重规则） */
export async function hasVocabularyEntry(source: string): Promise<boolean> {
  const normSource = source.trim().toLowerCase();
  if (!normSource) return false;
  const list = await getVocabulary();
  return list.some((item) => item.source.trim().toLowerCase() === normSource);
}

export async function addVocabularyEntry(
  input: Omit<VocabularyEntry, 'id' | 'createdAt'>,
): Promise<VocabularyEntry> {
  return runVocabSerialized(async () => {
    const list = await getVocabulary();
    const normSource = input.source.trim();
    const existingIdx = list.findIndex(
      (item) => item.source.trim().toLowerCase() === normSource.toLowerCase(),
    );
    const entry: VocabularyEntry = {
      id: existingIdx >= 0 ? list[existingIdx]!.id : `voc_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      source: normSource,
      target: input.target.trim(),
      sourceLang: input.sourceLang,
      targetLang: input.targetLang,
      url: input.url,
      title: input.title,
      createdAt: Date.now(),
    };
    const nextList = [
      entry,
      ...list.filter((_, idx) => idx !== existingIdx),
    ].slice(0, 2000);
    await chrome.storage.local.set({ vocabulary: nextList });
    return entry;
  });
}

export async function removeVocabularyEntry(params: {
  id?: string;
  source?: string;
}): Promise<VocabularyEntry[]> {
  return runVocabSerialized(async () => {
    const list = await getVocabulary();
    const nextList = list.filter((item) => {
      if (params.id && item.id === params.id) return false;
      if (
        params.source &&
        item.source.trim().toLowerCase() === params.source.trim().toLowerCase()
      ) {
        return false;
      }
      return true;
    });
    await chrome.storage.local.set({ vocabulary: nextList });
    return nextList;
  });
}

export async function clearVocabulary(): Promise<void> {
  await runVocabSerialized(async () => {
    await chrome.storage.local.set({ vocabulary: [] });
  });
}

// ==================== 翻译缓存（TTL + LRU） ====================

/**
 * FNV-1a 64-bit 近似双哈希，避免短文本碰撞且无需异步 SubtleCrypto 开销
 */
export function hashText(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch + i;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(36)}_${(h2 >>> 0).toString(36)}_${text.length.toString(36)}`;
}

export function buildCacheKey(
  engineId: EngineId,
  targetLang: LanguageCode,
  text: string,
  contextFingerprint = '',
): string {
  const payload = contextFingerprint ? `${contextFingerprint}\u0000${text}` : text;
  return `${engineId}:${targetLang}:${hashText(payload)}`;
}

/** 串行化本地缓存写队列，避免并发批次互相覆盖导致缓存丢失 */
let cacheWriteChain: Promise<unknown> = Promise.resolve();
function runCacheSerialized<T>(task: () => Promise<T>): Promise<T> {
  const next = cacheWriteChain.then(task, task);
  cacheWriteChain = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

const LRU_TOUCH_INTERVAL_MS = 5 * 60 * 1000;

/**
 * 翻译缓存的序列化字节上限：chrome.storage.local 总配额仅 10 MB，
 * 需为引擎配置、生词本等其余数据留出空间，避免缓存写满配额拖垮所有本地写入
 */
const MAX_TRANSLATION_CACHE_BYTES = 4 * 1024 * 1024;

const utf8Encoder = new TextEncoder();

function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).length;
}

async function getRawTranslationCache(): Promise<TranslationCacheMap> {
  const raw = await chrome.storage.local.get('translationCache');
  if (isPlainObject(raw.translationCache)) {
    return raw.translationCache as TranslationCacheMap;
  }
  return {};
}

export async function getCachedTranslation(
  engineId: EngineId,
  targetLang: LanguageCode,
  text: string,
  contextFingerprint = '',
): Promise<string | null> {
  const settings = await getCacheSettings();
  if (!settings.enabled) return null;

  const cache = await getRawTranslationCache();
  const key = buildCacheKey(engineId, targetLang, text, contextFingerprint);
  const entry = cache[key];
  if (!entry) return null;

  const now = Date.now();
  const ttlMs = Math.max(1, settings.ttlDays) * 24 * 60 * 60 * 1000;
  if (now - entry.createdAt > ttlMs) {
    void runCacheSerialized(async () => {
      const latest = await getRawTranslationCache();
      delete latest[key];
      await chrome.storage.local.set({ translationCache: latest });
    });
    return null;
  }

  // 仅当距上次访问超过 5 分钟才异步刷新 LRU 时间戳，大幅降低整表写 I/O
  if (now - entry.lastAccessedAt > LRU_TOUCH_INTERVAL_MS) {
    void runCacheSerialized(async () => {
      const latest = await getRawTranslationCache();
      const target = latest[key];
      if (target) {
        target.lastAccessedAt = now;
        await chrome.storage.local.set({ translationCache: latest });
      }
    });
  }
  return entry.text;
}

/**
 * 批量查缓存：只读一次设置与整张缓存表，供整页翻译的批量入口使用，
 * 避免逐条查询时每条都整表读取。返回 Map 的键为原文，值为译文。
 */
export async function getCachedTranslationsBatch(
  engineId: EngineId,
  targetLang: LanguageCode,
  texts: string[],
  contextFingerprint = '',
): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  if (texts.length === 0) return result;

  const settings = await getCacheSettings();
  if (!settings.enabled) return result;

  const cache = await getRawTranslationCache();

  const now = Date.now();
  const ttlMs = Math.max(1, settings.ttlDays) * 24 * 60 * 60 * 1000;
  const keysToTouch: string[] = [];

  for (const text of texts) {
    const key = buildCacheKey(engineId, targetLang, text, contextFingerprint);
    const entry = cache[key];
    // 过期条目按未命中处理，由后续写入统一清理
    if (!entry || now - entry.createdAt > ttlMs) continue;

    result.set(text, entry.text);
    if (now - entry.lastAccessedAt > LRU_TOUCH_INTERVAL_MS) {
      keysToTouch.push(key);
    }
  }

  // 距上次访问超过 5 分钟的命中条目合并为一次写入，刷新 LRU 时间戳
  if (keysToTouch.length > 0) {
    void runCacheSerialized(async () => {
      const latest = await getRawTranslationCache();
      for (const key of keysToTouch) {
        const target = latest[key];
        if (target) {
          target.lastAccessedAt = now;
        }
      }
      await chrome.storage.local.set({ translationCache: latest });
    });
  }

  return result;
}

export async function setCachedTranslation(
  engineId: EngineId,
  targetLang: LanguageCode,
  text: string,
  translatedText: string,
  contextFingerprint = '',
): Promise<void> {
  await setCachedTranslationsBatch([
    { engineId, targetLang, text, translatedText, contextFingerprint },
  ]);
}

/**
 * 批量串行写入翻译缓存：合并单次存储写入，避免并发互相覆盖
 */
export async function setCachedTranslationsBatch(
  entries: Array<{
    engineId: EngineId;
    targetLang: LanguageCode;
    text: string;
    translatedText: string;
    contextFingerprint?: string;
  }>,
): Promise<void> {
  if (entries.length === 0) return;
  const settings = await getCacheSettings();
  if (!settings.enabled) return;

  await runCacheSerialized(async () => {
    const cache = await getRawTranslationCache();
    const now = Date.now();
    const ttlMs = Math.max(1, settings.ttlDays) * 24 * 60 * 60 * 1000;
    const maxEntries = Math.max(10, settings.maxEntries);

    for (const [k, entry] of Object.entries(cache)) {
      if (!entry || now - entry.createdAt > ttlMs) {
        delete cache[k];
      }
    }

    for (const item of entries) {
      const key = buildCacheKey(
        item.engineId,
        item.targetLang,
        item.text,
        item.contextFingerprint ?? '',
      );
      const newEntry: TranslationCacheEntry = {
        text: item.translatedText,
        createdAt: now,
        lastAccessedAt: now,
      };
      cache[key] = newEntry;
    }

    // 统计整表序列化字节数：每条按「键 + 值 + 引号 / 冒号 / 逗号」的独立 JSON 片段估算，
    // 总和近似整表序列化后的 UTF-8 字节数
    const keys = Object.keys(cache);
    const entryBytes = new Map<string, number>();
    let totalBytes = 0;
    for (const key of keys) {
      const entry = cache[key];
      const bytes = entry
        ? utf8ByteLength(key) + utf8ByteLength(JSON.stringify(entry)) + 4
        : 0;
      entryBytes.set(key, bytes);
      totalBytes += bytes;
    }

    // 条数与字节双上限淘汰：超出任一上限时，从最久未访问的条目开始移除
    // （本次新写入的条目访问时间最新，最后才会被淘汰）
    const overflowCount = keys.length - maxEntries;
    if (overflowCount > 0 || totalBytes > MAX_TRANSLATION_CACHE_BYTES) {
      const lruOrdered = keys.slice().sort((a, b) => {
        const aTime = cache[a]?.lastAccessedAt ?? 0;
        const bTime = cache[b]?.lastAccessedAt ?? 0;
        return aTime - bTime;
      });
      let removed = 0;
      for (const key of lruOrdered) {
        if (removed >= overflowCount && totalBytes <= MAX_TRANSLATION_CACHE_BYTES) break;
        delete cache[key];
        removed += 1;
        totalBytes -= entryBytes.get(key) ?? 0;
      }
    }

    await chrome.storage.local.set({ translationCache: cache });
  });
}

export async function clearTranslationCache(): Promise<void> {
  await runCacheSerialized(async () => {
    await chrome.storage.local.set({ translationCache: {} });
  });
}

export async function getTranslationCacheStats(): Promise<CacheStats> {
  const cache = await getRawTranslationCache();
  const entryCount = Object.keys(cache).length;
  const approxBytes = new TextEncoder().encode(JSON.stringify(cache)).length;
  return { entryCount, approxBytes };
}

// ==================== Token 与调用用量统计 ====================

let usageWriteChain: Promise<unknown> = Promise.resolve();
function runUsageSerialized<T>(task: () => Promise<T>): Promise<T> {
  const next = usageWriteChain.then(task, task);
  usageWriteChain = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

export async function getUsageStats(): Promise<UsageStats> {
  const raw = await chrome.storage.local.get('usageStats');
  const merged = deepMerge(createDefaultUsageStats(), raw.usageStats);
  const todayStr = getLocalDateString();
  if (merged.todayDate !== todayStr) {
    merged.todayDate = todayStr;
    merged.today = createEmptyUsageBucket();
  }
  return merged;
}

export async function recordUsageStats(delta: Partial<UsageBucket>): Promise<void> {
  await runUsageSerialized(async () => {
    const stats = await getUsageStats();
    const apply = (bucket: UsageBucket) => {
      bucket.requests += delta.requests ?? 0;
      bucket.promptTokens += delta.promptTokens ?? 0;
      bucket.completionTokens += delta.completionTokens ?? 0;
      bucket.totalTokens += delta.totalTokens ?? 0;
      bucket.cachedPromptTokens += delta.cachedPromptTokens ?? 0;
      bucket.localCacheHits += delta.localCacheHits ?? 0;
    };
    apply(stats.today);
    apply(stats.total);
    await chrome.storage.local.set({ usageStats: stats });
  });
}

export async function resetUsageStats(): Promise<UsageStats> {
  return runUsageSerialized(async () => {
    const fresh = createDefaultUsageStats();
    await chrome.storage.local.set({ usageStats: fresh });
    return fresh;
  });
}

// ==================== Session Storage 读写（无状态后台） ====================

let sessionWriteChain: Promise<unknown> = Promise.resolve();
function runSessionSerialized<T>(task: () => Promise<T>): Promise<T> {
  const next = sessionWriteChain.then(task, task);
  sessionWriteChain = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

export async function getSessionStorage(): Promise<SessionStorageSchema> {
  const raw = (await chrome.storage.session.get(null)) as Partial<SessionStorageSchema>;
  return deepMerge(DEFAULT_SESSION_STORAGE, raw);
}

export async function getTabState(tabId: number): Promise<TabTranslationState | null> {
  const session = await getSessionStorage();
  return session.tabStates[String(tabId)] ?? null;
}

export async function setTabState(
  tabId: number,
  state: TabTranslationState | null,
): Promise<void> {
  await runSessionSerialized(async () => {
    const session = await getSessionStorage();
    const nextStates = { ...session.tabStates };
    if (state === null) {
      delete nextStates[String(tabId)];
    } else {
      nextStates[String(tabId)] = state;
    }
    await chrome.storage.session.set({ tabStates: nextStates });
  });
}

export async function getRateLimitUntil(engineId: EngineId): Promise<number> {
  const session = await getSessionStorage();
  return session.rateLimitUntil[engineId] ?? 0;
}

export async function setRateLimitUntil(
  engineId: EngineId,
  untilTimestampMs: number,
): Promise<void> {
  await runSessionSerialized(async () => {
    const session = await getSessionStorage();
    const nextLimits = { ...session.rateLimitUntil };
    if (untilTimestampMs <= Date.now()) {
      delete nextLimits[engineId];
    } else {
      nextLimits[engineId] = untilTimestampMs;
    }
    await chrome.storage.session.set({ rateLimitUntil: nextLimits });
  });
}

// ==================== 初始化与工具类型 ====================

export async function ensureDefaultStorageInitialized(): Promise<void> {
  const syncSettings = await getSyncSettings();
  await chrome.storage.sync.set(syncSettings);

  const engineConfigs = await getEngineConfigs();
  const cacheSettings = await getCacheSettings();
  const glossary = await getGlossary();
  await chrome.storage.local.set({
    engineConfigs,
    cacheSettings,
    glossary,
  });
}

export type DeepPartial<T> = {
  [K in keyof T]?: T[K] extends Array<infer U>
    ? Array<U>
    : T[K] extends object
      ? DeepPartial<T[K]>
      : T[K];
};
