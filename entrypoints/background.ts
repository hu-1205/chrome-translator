/**
 * Background Service Worker（无状态后台）
 *
 * 职责：
 * 1. 注册右键菜单并向当前标签页派发翻译指令
 * 2. 统一代理所有翻译请求（API Key 仅在后台读取，严禁暴露给 Content Script）
 * 3. 管理本地缓存命中、按引擎并发队列、限流冷却（持久化至 storage.session）与降级重试
 * 4. 读写标签页翻译状态（持久化至 storage.session）
 */

import {
  addVocabularyEntry,
  buildCacheKey,
  clearTranslationCache,
  clearVocabulary,
  ensureDefaultStorageInitialized,
  getCachedTranslation,
  getEngineConfig,
  getGlossary,
  getRateLimitUntil,
  getSyncSettings,
  getTabState,
  getTranslationCacheStats,
  getUsageStats,
  getVocabulary,
  recordUsageStats,
  removeVocabularyEntry,
  resetUsageStats,
  setCachedTranslation,
  setCachedTranslationsBatch,
  setRateLimitUntil,
  setSyncSettings,
  setTabState,
} from '../utils/storage';
import { getTranslatorAdapter } from '../utils/translators';
import { TranslatorError, normalizeTranslatorError } from '../utils/translators/base';
import type {
  BatchTranslateItemResult,
  ContentCommandMessage,
  EngineConfig,
  EngineConnectionTestResult,
  EngineId,
  GlossaryEntry,
  LanguageCode,
  RuntimeMessage,
  RuntimeResponse,
  SerializedTranslatorError,
  TranslateResultPayload,
  UiLanguage,
} from '../utils/types';

/**
 * 当界面语言为英文时，将后台标准化错误码映射为清晰的英文提示
 */
function localizeSerializedError(
  error: SerializedTranslatorError,
  uiLang: UiLanguage,
): SerializedTranslatorError {
  if (uiLang !== 'en') return error;
  const statusSuffix = error.status ? ` (HTTP ${error.status})` : '';
  switch (error.code) {
    case 'AUTH_ERROR':
      return {
        ...error,
        message: `Authentication failed${statusSuffix}. Please check your API key / APP ID.`,
      };
    case 'RATE_LIMITED': {
      const sec = Math.max(1, Math.ceil((error.retryAfterMs ?? 15_000) / 1000));
      return {
        ...error,
        message: `Rate limit reached${statusSuffix}. Please retry in ${sec}s.`,
      };
    }
    case 'TIMEOUT':
      return {
        ...error,
        message: 'Translation request timed out. Please check your network and retry.',
      };
    case 'NETWORK_ERROR':
      return {
        ...error,
        message: `Network error${statusSuffix}. Check Base URL or grant host permission in Settings.`,
      };
    case 'INVALID_RESPONSE':
      return {
        ...error,
        message: `Invalid response from translation service${statusSuffix}.`,
      };
    case 'UNSUPPORTED_ENGINE':
      return {
        ...error,
        message: 'Selected engine is currently unavailable in this environment.',
      };
    case 'EMPTY_TEXT':
      return {
        ...error,
        message: 'Text to translate cannot be empty.',
      };
    default:
      return {
        ...error,
        message: 'Unexpected translation error. Please try again.',
      };
  }
}

const MENU_TRANSLATE_SELECTION = 'translator-menu-selection';
const MENU_TOGGLE_PAGE = 'translator-menu-toggle-page';

/**
 * 进程内并发信号量：仅控制当前活跃 Service Worker 周期内的瞬时并发数，
 * 不保存任何跨休眠持久状态（限流与标签页状态全部存储在 chrome.storage.session）。
 */
interface ConcurrencyBucket {
  active: number;
  queue: Array<() => void>;
}

const engineBuckets = new Map<EngineId, ConcurrencyBucket>();

/**
 * 进程内飞行中请求复用表（仅限当前活跃 SW 周期，防止同页/并发重复文本二次计费）
 */
const inFlightRequests = new Map<string, Promise<TranslateResultPayload>>();

function acquireSlot(engineId: EngineId, maxConcurrency: number): Promise<void> {
  const limit = Math.max(1, Math.min(20, Math.floor(maxConcurrency || 3)));
  let bucket = engineBuckets.get(engineId);
  if (!bucket) {
    bucket = { active: 0, queue: [] };
    engineBuckets.set(engineId, bucket);
  }
  if (bucket.active < limit) {
    bucket.active += 1;
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    bucket!.queue.push(() => {
      bucket!.active += 1;
      resolve();
    });
  });
}

function releaseSlot(engineId: EngineId): void {
  const bucket = engineBuckets.get(engineId);
  if (!bucket) return;
  bucket.active = Math.max(0, bucket.active - 1);
  const next = bucket.queue.shift();
  if (next) {
    next();
  }
}

async function runWithConcurrency<T>(
  engineId: EngineId,
  maxConcurrency: number,
  task: () => Promise<T>,
): Promise<T> {
  await acquireSlot(engineId, maxConcurrency);
  try {
    return await task();
  } finally {
    releaseSlot(engineId);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 执行单引擎翻译（包含限流冷却检查、有限次指数退避重试与 429 冷却落盘）
 */
async function executeEngineTranslate(params: {
  engineId: EngineId;
  text: string;
  sourceLang: LanguageCode;
  targetLang: LanguageCode;
  engineConfig: EngineConfig;
  glossary: GlossaryEntry[];
}): Promise<{ translatedText: string; detectedSourceLang?: LanguageCode }> {
  const { engineId, text, sourceLang, targetLang, engineConfig, glossary } = params;
  const adapter = getTranslatorAdapter(engineId);

  // 检查 storage.session 中记录的限流冷却窗口
  const rateLimitUntil = await getRateLimitUntil(engineId);
  const now = Date.now();
  if (rateLimitUntil > now) {
    const waitSec = Math.ceil((rateLimitUntil - now) / 1000);
    throw new TranslatorError({
      code: 'RATE_LIMITED',
      message: `引擎 ${adapter.name} 正在限流冷却中，请在 ${waitSec} 秒后重试`,
      retryable: true,
      retryAfterMs: rateLimitUntil - now,
      engineId,
    });
  }

  const maxAttempts = 2;
  let lastError: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const result = await runWithConcurrency(engineId, engineConfig.maxConcurrency, () =>
        adapter.translate({
          text,
          sourceLang,
          targetLang,
          engineConfig,
          glossary,
        }),
      );
      if (engineId !== 'mock') {
        void recordUsageStats({
          requests: 1,
          promptTokens: result.usage?.promptTokens ?? 0,
          completionTokens: result.usage?.completionTokens ?? 0,
          totalTokens: result.usage?.totalTokens ?? 0,
          cachedPromptTokens: result.usage?.cachedPromptTokens ?? 0,
        });
      }
      return result;
    } catch (err) {
      lastError = err;
      const normalized = normalizeTranslatorError(err, engineId);

      // 命中 429 限流时，将冷却截止时间戳持久化到 chrome.storage.session
      if (normalized.code === 'RATE_LIMITED') {
        const cooldownMs = normalized.retryAfterMs ?? 15_000;
        await setRateLimitUntil(engineId, Date.now() + cooldownMs);
        throw new TranslatorError(normalized);
      }

      if (!normalized.retryable || attempt >= maxAttempts) {
        throw new TranslatorError(normalized);
      }

      // 指数退避重试
      await sleep(400 * attempt);
    }
  }

  throw new TranslatorError(normalizeTranslatorError(lastError, engineId));
}

function hasRequiredCredentials(engineId: EngineId, config: EngineConfig): boolean {
  const adapter = getTranslatorAdapter(engineId);
  if (!adapter.requiresApiKey) return true;
  if (engineId === 'baidu') {
    return Boolean((config.appId ?? '').trim() && config.apiKey.trim());
  }
  return Boolean(config.apiKey.trim());
}

/**
 * 构建缓存上下文指纹：包含模型名、系统提示词与术语表，
 * 确保修改模型/提示词/术语表后不会错误命中旧缓存。
 */
function buildContextFingerprint(
  engineId: EngineId,
  config: EngineConfig,
  glossary: GlossaryEntry[],
): string {
  const glossaryPart = glossary
    .map((g) => `${g.source}=${g.target}:${g.caseSensitive ? 1 : 0}`)
    .join('|');
  if (engineId === 'openai-compatible') {
    return `m:${config.model.trim()}|p:${config.systemPrompt.trim()}|g:${glossaryPart}`;
  }
  return `m:${config.model.trim()}|g:${glossaryPart}`;
}

/**
 * 统一翻译入口：解析默认配置 -> 无 Key 自动降级 Mock -> 查缓存 -> 调引擎 -> 失败降级 -> 写缓存
 */
async function handleTranslateText(payload: {
  text: string;
  sourceLang?: LanguageCode;
  targetLang?: LanguageCode;
  engineId?: EngineId;
  bypassCache?: boolean;
}): Promise<TranslateResultPayload> {
  const text = payload.text.trim();
  if (!text) {
    throw new TranslatorError({
      code: 'EMPTY_TEXT',
      message: '待翻译文本为空',
      retryable: false,
    });
  }

  const [syncSettings, glossary] = await Promise.all([getSyncSettings(), getGlossary()]);
  const uiLang = syncSettings.general.uiLanguage ?? 'zh-CN';
  const sourceLang = payload.sourceLang ?? syncSettings.general.sourceLang;
  const targetLang = payload.targetLang ?? syncSettings.general.targetLang;
  const requestedEngineId = payload.engineId ?? syncSettings.general.activeEngineId;

  let effectiveEngineId: EngineId = requestedEngineId;
  let usedFallback = false;
  let fallbackReason: string | undefined;

  const requestedAdapter = getTranslatorAdapter(requestedEngineId);
  const requestedConfig = await getEngineConfig(requestedEngineId);

  // 无 Key 自动降级到 Mock，保障零配置全链路可调试
  if (!hasRequiredCredentials(requestedEngineId, requestedConfig)) {
    effectiveEngineId = 'mock';
    usedFallback = requestedEngineId !== 'mock';
    if (uiLang === 'en') {
      fallbackReason =
        requestedEngineId === 'baidu'
          ? 'Baidu Translate APP ID or Secret Key is not set; switched to built-in Mock engine.'
          : `${requestedAdapter.id} API Key is not set; switched to built-in Mock engine.`;
    } else {
      fallbackReason =
        requestedEngineId === 'baidu'
          ? `${requestedAdapter.name} 未配置 APP ID 或密钥，已自动切换至内置 Mock 引擎`
          : `${requestedAdapter.name} 未配置 API Key，已自动切换至内置 Mock 引擎`;
    }
  }

  const effectiveConfig =
    effectiveEngineId === requestedEngineId
      ? requestedConfig
      : await getEngineConfig(effectiveEngineId);

  const contextFingerprint = buildContextFingerprint(effectiveEngineId, effectiveConfig, glossary);
  const cacheKey = buildCacheKey(effectiveEngineId, targetLang, text, contextFingerprint);

  // 1. 优先查本地翻译缓存
  if (!payload.bypassCache) {
    const cached = await getCachedTranslation(
      effectiveEngineId,
      targetLang,
      text,
      contextFingerprint,
    );
    if (cached !== null) {
      void recordUsageStats({ localCacheHits: 1 });
      return {
        translatedText: cached,
        engineId: effectiveEngineId,
        fromCache: true,
        usedFallback,
        fallbackReason,
      };
    }

    // 1.5 飞行中请求复用：相同文本正在请求时直接共享结果，0 额外消耗
    const existingFlight = inFlightRequests.get(cacheKey);
    if (existingFlight) {
      return existingFlight;
    }
  }

  // 2. 调用主引擎（失败时仅允许降级到其他真实可用引擎，严禁降级到 Mock 污染网页与缓存）
  const runRequest = async (): Promise<TranslateResultPayload> => {
    try {
      const output = await executeEngineTranslate({
        engineId: effectiveEngineId,
        text,
        sourceLang,
        targetLang,
        engineConfig: effectiveConfig,
        glossary,
      });

      await setCachedTranslation(
        effectiveEngineId,
        targetLang,
        text,
        output.translatedText,
        contextFingerprint,
      );

      return {
        translatedText: output.translatedText,
        detectedSourceLang: output.detectedSourceLang,
        engineId: effectiveEngineId,
        fromCache: false,
        usedFallback,
        fallbackReason,
      };
    } catch (primaryErr) {
      const primaryNormalized = normalizeTranslatorError(primaryErr, effectiveEngineId);
      const fallbackEngineId = syncSettings.general.fallbackEngineId;

      if (
        fallbackEngineId &&
        fallbackEngineId !== effectiveEngineId &&
        fallbackEngineId !== 'mock'
      ) {
        const fallbackAdapter = getTranslatorAdapter(fallbackEngineId);
        const fallbackConfig = await getEngineConfig(fallbackEngineId);
        const canUseFallback = hasRequiredCredentials(fallbackEngineId, fallbackConfig);

        if (canUseFallback) {
          try {
            const fallbackOutput = await executeEngineTranslate({
              engineId: fallbackEngineId,
              text,
              sourceLang,
              targetLang,
              engineConfig: fallbackConfig,
              glossary,
            });
            // 降级结果不写入主引擎缓存，避免污染主引擎历史记录
            return {
              translatedText: fallbackOutput.translatedText,
              detectedSourceLang: fallbackOutput.detectedSourceLang,
              engineId: fallbackEngineId,
              fromCache: false,
              usedFallback: true,
              fallbackReason: `主引擎失败（${primaryNormalized.message}），已降级至 ${fallbackAdapter.name}`,
            };
          } catch {
            // 降级也失败时仍抛出主引擎错误，便于定位根因
          }
        }
      }

      throw new TranslatorError(primaryNormalized);
    }
  };

  const promise = runRequest();
  if (!payload.bypassCache) {
    inFlightRequests.set(cacheKey, promise);
  }
  try {
    return await promise;
  } finally {
    if (inFlightRequests.get(cacheKey) === promise) {
      inFlightRequests.delete(cacheKey);
    }
  }
}

/**
 * 批量翻译入口（供整页双语翻译调用）：
 * - 先统一查缓存
 * - 若当前引擎支持 translateBatch（如 OpenAI 兼容接口）且未命中项 >= 2，合并为单次请求大幅省 Token 提速
 * - 批量结果合并单次写缓存，防止并发覆写；若合并解析失败自动回退逐条翻译
 */
async function handleTranslateBatch(payload: {
  items: Array<{ id: string; text: string }>;
  sourceLang?: LanguageCode;
  targetLang?: LanguageCode;
  engineId?: EngineId;
  bypassCache?: boolean;
}): Promise<BatchTranslateItemResult[]> {
  if (payload.items.length === 0) return [];

  const [syncSettings, glossary] = await Promise.all([getSyncSettings(), getGlossary()]);
  const sourceLang = payload.sourceLang ?? syncSettings.general.sourceLang;
  const targetLang = payload.targetLang ?? syncSettings.general.targetLang;
  const requestedEngineId = payload.engineId ?? syncSettings.general.activeEngineId;

  let effectiveEngineId: EngineId = requestedEngineId;
  let usedFallback = false;
  let fallbackReason: string | undefined;

  const requestedAdapter = getTranslatorAdapter(requestedEngineId);
  const requestedConfig = await getEngineConfig(requestedEngineId);

  if (!hasRequiredCredentials(requestedEngineId, requestedConfig)) {
    effectiveEngineId = 'mock';
    usedFallback = requestedEngineId !== 'mock';
    fallbackReason =
      requestedEngineId === 'baidu'
        ? `${requestedAdapter.name} 未配置 APP ID 或密钥，已自动切换至内置 Mock 引擎`
        : `${requestedAdapter.name} 未配置 API Key，已自动切换至内置 Mock 引擎`;
  }

  const effectiveConfig =
    effectiveEngineId === requestedEngineId
      ? requestedConfig
      : await getEngineConfig(effectiveEngineId);
  const effectiveAdapter = getTranslatorAdapter(effectiveEngineId);
  const contextFingerprint = buildContextFingerprint(effectiveEngineId, effectiveConfig, glossary);

  const resultById = new Map<string, BatchTranslateItemResult>();
  const uncachedItems: Array<{ id: string; text: string }> = [];
  let batchCacheHits = 0;

  // 1. 批量检查缓存
  await Promise.all(
    payload.items.map(async (item) => {
      const trimmed = item.text.trim();
      if (!trimmed) {
        resultById.set(item.id, {
          id: item.id,
          ok: false,
          error: { code: 'EMPTY_TEXT', message: '待翻译文本为空', retryable: false },
        });
        return;
      }
      if (!payload.bypassCache) {
        const cached = await getCachedTranslation(
          effectiveEngineId,
          targetLang,
          trimmed,
          contextFingerprint,
        );
        if (cached !== null) {
          batchCacheHits += 1;
          resultById.set(item.id, {
            id: item.id,
            ok: true,
            data: {
              translatedText: cached,
              engineId: effectiveEngineId,
              fromCache: true,
              usedFallback,
              fallbackReason,
            },
          });
          return;
        }
      }
      uncachedItems.push({ id: item.id, text: trimmed });
    }),
  );

  if (batchCacheHits > 0) {
    void recordUsageStats({ localCacheHits: batchCacheHits });
  }

  // 1.5 同批次文本去重 + 飞行中请求复用（避免同页重复短语重复计费）
  interface UniqueGroup {
    cacheKey: string;
    primaryId: string;
    text: string;
    itemIds: string[];
  }
  const uniqueGroupByKey = new Map<string, UniqueGroup>();
  const sharedFlightPromises: Promise<void>[] = [];

  for (const item of uncachedItems) {
    const key = buildCacheKey(effectiveEngineId, targetLang, item.text, contextFingerprint);
    const existingGroup = uniqueGroupByKey.get(key);
    if (existingGroup) {
      existingGroup.itemIds.push(item.id);
      continue;
    }

    const existingFlight = !payload.bypassCache ? inFlightRequests.get(key) : undefined;
    if (existingFlight) {
      const group: UniqueGroup = {
        cacheKey: key,
        primaryId: item.id,
        text: item.text,
        itemIds: [item.id],
      };
      uniqueGroupByKey.set(key, group);
      sharedFlightPromises.push(
        existingFlight
          .then((data) => {
            for (const id of group.itemIds) {
              resultById.set(id, { id, ok: true, data });
            }
          })
          .catch((err) => {
            const normalized = normalizeTranslatorError(err, effectiveEngineId);
            for (const id of group.itemIds) {
              resultById.set(id, { id, ok: false, error: normalized });
            }
          }),
      );
      continue;
    }

    uniqueGroupByKey.set(key, {
      cacheKey: key,
      primaryId: item.id,
      text: item.text,
      itemIds: [item.id],
    });
  }

  // 筛选出需要新发请求的唯一文本组
  const newUniqueGroups = Array.from(uniqueGroupByKey.values()).filter(
    (g) => !inFlightRequests.has(g.cacheKey),
  );

  // 2. 支持原生合并批量的引擎（如 OpenAI 兼容接口、百度翻译）一次合并请求
  const remainingForSingle: UniqueGroup[] = [];
  if (effectiveAdapter.translateBatch && newUniqueGroups.length >= 2) {
    const rateLimitUntil = await getRateLimitUntil(effectiveEngineId);
    if (rateLimitUntil > Date.now()) {
      remainingForSingle.push(...newUniqueGroups);
    } else {
      // 注册飞行中占位 Promise，让并发到达的其他批次直接共享本次批量结果
      const deferredResolvers = new Map<
        string,
        {
          resolve: (v: TranslateResultPayload) => void;
          reject: (e: unknown) => void;
          promise: Promise<TranslateResultPayload>;
        }
      >();

      if (!payload.bypassCache) {
        for (const group of newUniqueGroups) {
          let resolveFn!: (v: TranslateResultPayload) => void;
          let rejectFn!: (e: unknown) => void;
          const p = new Promise<TranslateResultPayload>((res, rej) => {
            resolveFn = res;
            rejectFn = rej;
          });
          // 防止无外部监听者时的 unhandledRejection
          p.catch(() => {});
          deferredResolvers.set(group.cacheKey, {
            resolve: resolveFn,
            reject: rejectFn,
            promise: p,
          });
          inFlightRequests.set(group.cacheKey, p);
        }
      }

      try {
        const batchRes = await runWithConcurrency(
          effectiveEngineId,
          effectiveConfig.maxConcurrency,
          () =>
            effectiveAdapter.translateBatch!({
              items: newUniqueGroups.map((g) => ({ id: g.primaryId, text: g.text })),
              sourceLang,
              targetLang,
              engineConfig: effectiveConfig,
              glossary,
            }),
        );
        const batchMap = batchRes.translations;

        if (effectiveEngineId !== 'mock') {
          void recordUsageStats({
            requests: 1,
            promptTokens: batchRes.usage?.promptTokens ?? 0,
            completionTokens: batchRes.usage?.completionTokens ?? 0,
            totalTokens: batchRes.usage?.totalTokens ?? 0,
            cachedPromptTokens: batchRes.usage?.cachedPromptTokens ?? 0,
          });
        }

        const toCache: Array<{
          engineId: EngineId;
          targetLang: LanguageCode;
          text: string;
          translatedText: string;
          contextFingerprint: string;
        }> = [];

        for (const group of newUniqueGroups) {
          const translated = batchMap[group.primaryId];
          const deferred = deferredResolvers.get(group.cacheKey);
          if (translated) {
            const payloadData: TranslateResultPayload = {
              translatedText: translated,
              engineId: effectiveEngineId,
              fromCache: false,
              usedFallback,
              fallbackReason,
            };
            for (const id of group.itemIds) {
              resultById.set(id, { id, ok: true, data: payloadData });
            }
            deferred?.resolve(payloadData);
            toCache.push({
              engineId: effectiveEngineId,
              targetLang,
              text: group.text,
              translatedText: translated,
              contextFingerprint,
            });
          } else {
            // 某条在合并响应中缺失，释放飞行中占位并回退单条补翻
            if (deferred && inFlightRequests.get(group.cacheKey) === deferred.promise) {
              inFlightRequests.delete(group.cacheKey);
            }
            remainingForSingle.push(group);
          }
        }

        if (toCache.length > 0) {
          await setCachedTranslationsBatch(toCache);
        }
      } catch (err) {
        const normalized = normalizeTranslatorError(err, effectiveEngineId);
        if (normalized.code === 'RATE_LIMITED') {
          await setRateLimitUntil(
            effectiveEngineId,
            Date.now() + (normalized.retryAfterMs ?? 15_000),
          );
          for (const group of newUniqueGroups) {
            for (const id of group.itemIds) {
              resultById.set(id, { id, ok: false, error: normalized });
            }
            deferredResolvers.get(group.cacheKey)?.reject(err);
          }
        } else if (normalized.code === 'AUTH_ERROR') {
          for (const group of newUniqueGroups) {
            for (const id of group.itemIds) {
              resultById.set(id, { id, ok: false, error: normalized });
            }
            deferredResolvers.get(group.cacheKey)?.reject(err);
          }
        } else {
          // 格式解析失败或偶发超时，释放飞行中占位并优雅回退逐条翻译
          for (const group of newUniqueGroups) {
            const deferred = deferredResolvers.get(group.cacheKey);
            if (deferred && inFlightRequests.get(group.cacheKey) === deferred.promise) {
              inFlightRequests.delete(group.cacheKey);
            }
            remainingForSingle.push(group);
          }
        }
      } finally {
        for (const [key, deferred] of deferredResolvers.entries()) {
          if (inFlightRequests.get(key) === deferred.promise) {
            inFlightRequests.delete(key);
          }
        }
      }
    }
  } else {
    remainingForSingle.push(...newUniqueGroups);
  }

  // 3. 逐条处理剩余未命中唯一文本组，并扇出给所有同文本 itemIds
  if (remainingForSingle.length > 0) {
    await Promise.all(
      remainingForSingle.map(async (group) => {
        try {
          const data = await handleTranslateText({
            text: group.text,
            sourceLang,
            targetLang,
            engineId: requestedEngineId,
            bypassCache: payload.bypassCache,
          });
          for (const id of group.itemIds) {
            resultById.set(id, { id, ok: true, data });
          }
        } catch (err) {
          const normalized = normalizeTranslatorError(err, effectiveEngineId);
          for (const id of group.itemIds) {
            resultById.set(id, { id, ok: false, error: normalized });
          }
        }
      }),
    );
  }

  if (sharedFlightPromises.length > 0) {
    await Promise.all(sharedFlightPromises);
  }

  return payload.items.map(
    (item) =>
      resultById.get(item.id) ?? {
        id: item.id,
        ok: false,
        error: { code: 'UNKNOWN_ERROR', message: '未获取到翻译结果', retryable: true },
      },
  );
}

/**
 * 引擎连通性测试（供 Options 设置页调用）
 */
async function handleTestEngineConnection(payload: {
  engineId: EngineId;
  configOverride?: Partial<EngineConfig>;
}): Promise<EngineConnectionTestResult> {
  const startedAt = Date.now();
  const storedConfig = await getEngineConfig(payload.engineId);
  const mergedConfig: EngineConfig = {
    ...storedConfig,
    ...payload.configOverride,
  };
  const adapter = getTranslatorAdapter(payload.engineId);

  try {
    const res = await adapter.testConnection(mergedConfig);
    return {
      ok: true,
      engineId: payload.engineId,
      latencyMs: Date.now() - startedAt,
      sampleOutput: res.sampleOutput,
    };
  } catch (err) {
    const syncSettings = await getSyncSettings().catch(() => null);
    const uiLang: UiLanguage = syncSettings?.general.uiLanguage ?? 'zh-CN';
    return {
      ok: false,
      engineId: payload.engineId,
      latencyMs: Date.now() - startedAt,
      error: localizeSerializedError(normalizeTranslatorError(err, payload.engineId), uiLang),
    };
  }
}

async function registerContextMenus(): Promise<void> {
  await chrome.contextMenus.removeAll();
  chrome.contextMenus.create({
    id: MENU_TRANSLATE_SELECTION,
    title: '翻译选中文本',
    contexts: ['selection'],
  });
  chrome.contextMenus.create({
    id: MENU_TOGGLE_PAGE,
    title: '整页双语翻译 / 还原',
    contexts: ['page'],
  });
}

async function sendCommandToTab(tabId: number, command: ContentCommandMessage): Promise<void> {
  try {
    await chrome.tabs.sendMessage(tabId, command);
  } catch {
    // 忽略特殊系统页面（如 chrome://、Chrome 应用商店）无法注入 Content Script 的情况
  }
}

async function dispatchRuntimeMessage(
  message: RuntimeMessage,
  sender: chrome.runtime.MessageSender,
): Promise<RuntimeResponse<unknown>> {
  try {
    switch (message.type) {
      case 'TRANSLATE_TEXT': {
        const data = await handleTranslateText(message.payload);
        return { ok: true, data };
      }
      case 'TRANSLATE_BATCH': {
        const data = await handleTranslateBatch(message.payload);
        return { ok: true, data };
      }
      case 'TEST_ENGINE_CONNECTION': {
        const data = await handleTestEngineConnection(message.payload);
        return { ok: true, data };
      }
      case 'GET_TAB_STATE': {
        const tabId = message.payload.tabId ?? sender.tab?.id;
        if (tabId === undefined) {
          return { ok: true, data: null };
        }
        const state = await getTabState(tabId);
        return { ok: true, data: state };
      }
      case 'SET_TAB_STATE': {
        const tabId = message.payload.tabId ?? sender.tab?.id;
        if (tabId !== undefined) {
          await setTabState(tabId, message.payload.state);
        }
        return { ok: true, data: message.payload.state };
      }
      case 'CLEAR_CACHE': {
        await clearTranslationCache();
        return { ok: true, data: true };
      }
      case 'GET_CACHE_STATS': {
        const stats = await getTranslationCacheStats();
        return { ok: true, data: stats };
      }
      case 'GET_USAGE_STATS': {
        const stats = await getUsageStats();
        return { ok: true, data: stats };
      }
      case 'RESET_USAGE_STATS': {
        const stats = await resetUsageStats();
        return { ok: true, data: stats };
      }
      case 'GET_VOCABULARY': {
        const list = await getVocabulary();
        return { ok: true, data: list };
      }
      case 'ADD_VOCABULARY': {
        const entry = await addVocabularyEntry(message.payload);
        return { ok: true, data: entry };
      }
      case 'REMOVE_VOCABULARY': {
        const list = await removeVocabularyEntry(message.payload);
        return { ok: true, data: list };
      }
      case 'CLEAR_VOCABULARY': {
        await clearVocabulary();
        return { ok: true, data: true };
      }
      default: {
        const exhaustiveCheck: never = message;
        return {
          ok: false,
          error: {
            code: 'UNKNOWN_ERROR',
            message: `未知的消息类型：${String(exhaustiveCheck)}`,
            retryable: false,
          },
        };
      }
    }
  } catch (err) {
    const syncSettings = await getSyncSettings().catch(() => null);
    const uiLang: UiLanguage = syncSettings?.general.uiLanguage ?? 'zh-CN';
    return {
      ok: false,
      error: localizeSerializedError(normalizeTranslatorError(err), uiLang),
    };
  }
}

export default defineBackground(() => {
  chrome.runtime.onInstalled.addListener(() => {
    void ensureDefaultStorageInitialized();
    void registerContextMenus();
  });

  chrome.contextMenus.onClicked.addListener((info, tab) => {
    const tabId = tab?.id;
    if (tabId === undefined) return;

    if (info.menuItemId === MENU_TRANSLATE_SELECTION && info.selectionText) {
      void sendCommandToTab(tabId, {
        type: 'CONTEXT_MENU_TRANSLATE_SELECTION',
        payload: { text: info.selectionText },
      });
    } else if (info.menuItemId === MENU_TOGGLE_PAGE) {
      void sendCommandToTab(tabId, {
        type: 'TOGGLE_PAGE_TRANSLATE',
      });
    }
  });

  chrome.commands.onCommand.addListener((command) => {
    void (async () => {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      const tabId = tab?.id;
      if (tabId === undefined) return;

      if (command === 'toggle-page-translate') {
        await sendCommandToTab(tabId, { type: 'TOGGLE_PAGE_TRANSLATE' });
      } else if (command === 'toggle-display-mode') {
        const current = await getSyncSettings();
        const nextMode =
          current.pageTranslate.displayMode === 'bilingual' ? 'replace' : 'bilingual';
        await setSyncSettings({ pageTranslate: { displayMode: nextMode } });
        await sendCommandToTab(tabId, {
          type: 'SET_PAGE_DISPLAY_MODE',
          payload: { displayMode: nextMode },
        });
      }
    })();
  });

  chrome.tabs.onRemoved.addListener((tabId) => {
    void setTabState(tabId, null);
  });

  chrome.runtime.onMessage.addListener(
    (
      message: RuntimeMessage,
      sender: chrome.runtime.MessageSender,
      sendResponse: (response: RuntimeResponse<unknown>) => void,
    ) => {
      if (!message || typeof message !== 'object' || !('type' in message)) {
        return false;
      }

      void dispatchRuntimeMessage(message, sender).then(sendResponse);
      // 返回 true 以保持异步消息通道开启
      return true;
    },
  );
});
