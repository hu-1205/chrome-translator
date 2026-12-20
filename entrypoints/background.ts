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
  DEFAULT_ENGINE_CONFIGS,
  addVocabularyEntry,
  buildCacheKey,
  clearTranslationCache,
  clearVocabulary,
  ensureDefaultStorageInitialized,
  getCachedTranslation,
  getCachedTranslationsBatch,
  getEngineConfig,
  getGlossary,
  getRateLimitUntil,
  getSyncSettings,
  getTabState,
  getTranslationCacheStats,
  getUsageStats,
  getVocabulary,
  hasVocabularyEntry,
  recordUsageStats,
  removeVocabularyEntry,
  resetUsageStats,
  setCachedTranslation,
  setCachedTranslationsBatch,
  setRateLimitUntil,
  setSyncSettings,
  setTabState,
} from '../utils/storage';
import { getLocalizedEngineMeta, t } from '../utils/i18n';
import { getTranslatorAdapter, isKnownEngineId } from '../utils/translators';
import {
  INVALID_CONFIG_KEY_ORIGIN_PREFIX,
  INVALID_CONFIG_TEST_ORIGIN_PREFIX,
  TranslatorAbortError,
  TranslatorError,
  assertAllowedEngineBaseUrl,
  awaitWithAbort,
  isTranslatorAbortError,
  normalizeTranslatorError,
  resolveEngineUrlOrigin,
  throwIfAborted,
} from '../utils/translators/base';
import { PORT_SUBTITLE_BATCH } from '../utils/types';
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
  SubtitleBatchPortRequest,
  SubtitleBatchPortResponse,
  TranslateResultPayload,
  UiLanguage,
} from '../utils/types';

/** 可中止翻译的调用选项：字幕批量翻译长连接会同时传入 signal 与 skipSharedCache，一次性消息都不传 */
interface TranslateOptions {
  /** 触发后在途请求按取消结束（ABORTED），不再产生新的请求 */
  signal?: AbortSignal;
  /**
   * 不读写共享的持久化翻译缓存。视频字幕条数多、体积大，写进去会把日常划词缓存挤掉；
   * 同批去重与飞行中请求复用不受影响
   */
  skipSharedCache?: boolean;
}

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
    case 'INVALID_CONFIG': {
      // 配置类错误在抛出时是固定的中文文案，按起始标识映射对应的英文提示
      const enMessage = error.message.startsWith(INVALID_CONFIG_KEY_ORIGIN_PREFIX)
        ? 'Base URL origin changed. The request was blocked to protect your API Key. Re-enter the API Key in Settings.'
        : error.message.startsWith(INVALID_CONFIG_TEST_ORIGIN_PREFIX)
          ? 'The Base URL to test uses a different origin than the saved config. Re-enter the API Key for this endpoint before testing.'
          : 'Unsafe Base URL. Request blocked: only https:// or local http://localhost / http://127.0.0.1 is allowed.';
      return { ...error, message: enMessage };
    }
    case 'EMPTY_TEXT':
      return {
        ...error,
        message: 'Text to translate cannot be empty.',
      };
    case 'ABORTED':
      return {
        ...error,
        message: 'Translation was cancelled.',
      };
    default:
      return {
        ...error,
        message: 'Unexpected translation error. Please try again.',
      };
  }
}

/** 引擎显示名称（随界面语言；中文取适配器自带的名称） */
function getLocalizedEngineName(engineId: EngineId, uiLang: UiLanguage): string {
  const fallback = { label: getTranslatorAdapter(engineId).name, description: '' };
  return getLocalizedEngineMeta(engineId, fallback, uiLang).label;
}

/**
 * 当前引擎未配置凭证、自动改用内置 Mock 时的说明文案（随界面语言）
 */
function buildMockFallbackReason(engineId: EngineId, uiLang: UiLanguage): string {
  if (engineId === 'baidu') {
    return uiLang === 'en'
      ? 'Baidu Translate APP ID or Secret Key is not set; switched to built-in Mock engine.'
      : `${getLocalizedEngineName(engineId, uiLang)} 未配置 APP ID 或密钥，已自动切换至内置 Mock 引擎`;
  }
  return uiLang === 'en'
    ? `${getLocalizedEngineName(engineId, uiLang)} API Key is not set; switched to built-in Mock engine.`
    : `${getLocalizedEngineName(engineId, uiLang)} 未配置 API Key，已自动切换至内置 Mock 引擎`;
}

/**
 * 主引擎失败后降级到备用引擎的说明文案（随界面语言；失败原因与引擎名一并本地化，
 * 单条翻译与整页批量共用，保证划词卡片与页面提示一致）
 */
function buildEngineFallbackReason(
  cause: SerializedTranslatorError | null,
  fallbackEngineId: EngineId,
  uiLang: UiLanguage,
): string {
  const reason = cause ? localizeSerializedError(cause, uiLang).message : '';
  const name = getLocalizedEngineName(fallbackEngineId, uiLang);
  return uiLang === 'en'
    ? `Primary engine failed${reason ? ` (${reason})` : ''}; switched to ${name}`
    : `主引擎失败${reason ? `（${reason}）` : ''}，已降级至 ${name}`;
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

/**
 * 批量翻译为每个唯一文本注册的飞行中占位：其他调用方会共享其结果，
 * 无论成功、失败还是回退单条，都必须保证占位最终被 resolve 或 reject
 */
interface InFlightPlaceholder {
  resolve: (value: TranslateResultPayload) => void;
  reject: (reason: unknown) => void;
  promise: Promise<TranslateResultPayload>;
}

/**
 * 领取引擎并发槽。排队期间被取消的请求直接移出队列：
 * 既不等之后空出来的槽，也不会在槽空出时白白占住一个名额
 */
function acquireSlot(engineId: EngineId, maxConcurrency: number, signal?: AbortSignal): Promise<void> {
  const limit = Math.max(1, Math.min(20, Math.floor(maxConcurrency || 3)));
  let bucket = engineBuckets.get(engineId);
  if (!bucket) {
    bucket = { active: 0, queue: [] };
    engineBuckets.set(engineId, bucket);
  }
  throwIfAborted(signal);
  if (bucket.active < limit) {
    bucket.active += 1;
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    const entry = (): void => {
      signal?.removeEventListener('abort', onAbort);
      bucket!.active += 1;
      resolve();
    };
    const onAbort = (): void => {
      const index = bucket!.queue.indexOf(entry);
      if (index >= 0) bucket!.queue.splice(index, 1);
      reject(new TranslatorAbortError());
    };
    bucket!.queue.push(entry);
    signal?.addEventListener('abort', onAbort, { once: true });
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
  signal?: AbortSignal,
): Promise<T> {
  await acquireSlot(engineId, maxConcurrency, signal);
  try {
    return await task();
  } finally {
    releaseSlot(engineId);
  }
}

/** 可中止的等待：signal 触发时提前结束，由调用方在下一轮开头判断并抛出取消 */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return new Promise((resolve) => setTimeout(resolve, ms));
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** 单个请求因限流最多重试的次数，每次重试前都会等冷却结束 */
const MAX_RATE_LIMIT_RETRIES = 3;
/** 限流冷却的累计等待上限，超过后判定为持续限流并向调用方报错 */
const MAX_COOLDOWN_WAIT_MS = 2 * 60 * 1000;
/** 冷却等待的分段时长：醒来后重新读取冷却状态，避免长时间空等 */
const COOLDOWN_POLL_MS = 15_000;

/** 冷却等待超过上限，用于和引擎返回的限流错误区分，不再重试 */
class CooldownTimeoutError extends TranslatorError {}

/**
 * 等待引擎限流冷却结束。冷却期内不再直接失败，而是等冷却结束后继续请求；
 * 等待期间冷却可能被其他并发请求延长，所以分段醒来重新读取。
 */
async function waitForRateLimitCooldown(
  engineId: EngineId,
  deadline: number,
  signal?: AbortSignal,
): Promise<void> {
  for (;;) {
    throwIfAborted(signal);
    const remaining = (await getRateLimitUntil(engineId)) - Date.now();
    if (remaining <= 0) return;

    if (Date.now() + remaining > deadline) {
      throw new CooldownTimeoutError({
        code: 'RATE_LIMITED',
        message: `引擎 ${getTranslatorAdapter(engineId).name} 持续限流，请稍后重试`,
        retryable: true,
        retryAfterMs: remaining,
        engineId,
      });
    }

    // 最后一段加少量随机抖动，避免冷却结束时排队的请求同时重发再次触发限流
    const isLastSlice = remaining <= COOLDOWN_POLL_MS;
    await sleep(
      Math.min(remaining, COOLDOWN_POLL_MS) + (isLastSlice ? Math.floor(Math.random() * 250) : 0),
      signal,
    );
  }
}

/**
 * 在引擎并发槽内执行请求：拿到槽后先等限流冷却结束，命中限流时写入冷却并等待后重试，
 * 只有重试次数或累计等待超限时才向上抛错。
 */
async function runWithCooldownRetry<T>(
  engineId: EngineId,
  maxConcurrency: number,
  task: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const deadline = Date.now() + MAX_COOLDOWN_WAIT_MS;

  for (let rateLimitRetries = 0; ; rateLimitRetries += 1) {
    throwIfAborted(signal);
    try {
      return await runWithConcurrency(
        engineId,
        maxConcurrency,
        async () => {
          await waitForRateLimitCooldown(engineId, deadline, signal);
          throwIfAborted(signal);
          return task();
        },
        signal,
      );
    } catch (err) {
      if (err instanceof CooldownTimeoutError) throw err;
      // 调用方主动取消：不当作限流处理，不写冷却、不重试
      if (isTranslatorAbortError(err) || signal?.aborted) throw new TranslatorAbortError();

      const normalized = normalizeTranslatorError(err, engineId);
      if (normalized.code !== 'RATE_LIMITED' || rateLimitRetries >= MAX_RATE_LIMIT_RETRIES) {
        throw err;
      }
      // 命中 429 限流时，将冷却截止时间戳持久化到 chrome.storage.session
      await setRateLimitUntil(engineId, Date.now() + (normalized.retryAfterMs ?? 15_000));
    }
  }
}

/**
 * 写入翻译缓存。缓存写失败（如 storage 配额超限）不应影响已成功的翻译结果，统一吞掉
 */
async function writeCacheSafely(task: () => Promise<void>): Promise<void> {
  try {
    await task();
  } catch {
    // 忽略缓存写入失败
  }
}

/**
 * 执行单引擎翻译（包含限流冷却等待与重试、有限次指数退避重试）
 */
async function executeEngineTranslate(params: {
  engineId: EngineId;
  text: string;
  sourceLang: LanguageCode;
  targetLang: LanguageCode;
  engineConfig: EngineConfig;
  glossary: GlossaryEntry[];
  signal?: AbortSignal;
}): Promise<{ translatedText: string; detectedSourceLang?: LanguageCode }> {
  const { engineId, text, sourceLang, targetLang, engineConfig, glossary, signal } = params;
  assertEngineRequestAllowed(engineId, engineConfig);
  const adapter = getTranslatorAdapter(engineId);

  const maxAttempts = 2;
  let lastError: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      throwIfAborted(signal);
      const result = await runWithCooldownRetry(
        engineId,
        engineConfig.maxConcurrency,
        () =>
          adapter.translate({
            text,
            sourceLang,
            targetLang,
            engineConfig,
            glossary,
            signal,
          }),
        signal,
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
      // 调用方主动取消：不重试
      if (isTranslatorAbortError(err) || signal?.aborted) throw new TranslatorAbortError();

      const normalized = normalizeTranslatorError(err, engineId);

      // 限流已由 runWithCooldownRetry 等待并重试过，走到这里说明仍在限流，直接向上传递
      if (normalized.code === 'RATE_LIMITED') {
        throw new TranslatorError(normalized);
      }

      if (!normalized.retryable || attempt >= maxAttempts) {
        throw new TranslatorError(normalized);
      }

      // 指数退避重试
      await sleep(400 * attempt, signal);
      throwIfAborted(signal);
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

/** 校验引擎 ID 在注册表白名单内：消息负载与 sync 配置中的值都可能被篡改 */
function assertKnownEngineId(engineId: unknown): asserts engineId is EngineId {
  if (!isKnownEngineId(engineId)) {
    throw new TranslatorError({
      code: 'UNSUPPORTED_ENGINE',
      message: `不支持的翻译引擎：${String(engineId)}`,
      retryable: false,
    });
  }
}

/**
 * 凭据绑定域名校验：apiKey 只会发往它被绑定的接口源（keyBoundOrigin）。
 * 仅修改 baseUrl（手输、预设芯片、导入配置）而未重新输入 Key 时拒绝请求，防止旧 Key 外泄；
 * 没有绑定信息时视为绑定到当前请求地址，存量配置无感
 */
function assertApiKeyOriginBinding(engineId: EngineId, config: EngineConfig): void {
  if (!config.apiKey.trim()) return;
  const requestOrigin = resolveEngineUrlOrigin(engineId, config.baseUrl);
  const boundOrigin = config.keyBoundOrigin?.trim() || requestOrigin;
  if (requestOrigin && boundOrigin && boundOrigin !== requestOrigin) {
    throw new TranslatorError({
      code: 'INVALID_CONFIG',
      message: `${INVALID_CONFIG_KEY_ORIGIN_PREFIX}（${boundOrigin} → ${requestOrigin}），为防止 API Key 泄露已阻止请求，请在设置页重新填写该接口的 API Key`,
      retryable: false,
      engineId,
    });
  }
}

/**
 * 发起任何引擎请求前的统一校验：引擎在白名单内、接口地址在安全白名单内、凭据与接口源匹配
 */
function assertEngineRequestAllowed(engineId: unknown, config: EngineConfig): void {
  assertKnownEngineId(engineId);
  assertAllowedEngineBaseUrl(config.baseUrl, engineId);
  assertApiKeyOriginBinding(engineId, config);
}

/**
 * 标准化接口地址用于缓存键：统一协议与主机大小写、去掉尾随斜杠，空地址回退为该引擎的默认地址
 */
function normalizeBaseUrlForCache(engineId: EngineId, baseUrl: string): string {
  const raw = baseUrl.trim() || DEFAULT_ENGINE_CONFIGS[engineId].baseUrl;
  try {
    const parsed = new URL(raw);
    return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
  } catch {
    return raw.toLowerCase();
  }
}

/**
 * 构建缓存上下文指纹：包含模型名、接口地址、源语言、系统提示词、思考模式开关与术语表，
 * 确保修改任一项后不会错误命中旧缓存
 */
function buildContextFingerprint(
  engineId: EngineId,
  config: EngineConfig,
  glossary: GlossaryEntry[],
  sourceLang: LanguageCode,
): string {
  const glossaryPart = glossary
    .map((g) => `${g.source}=${g.target}:${g.caseSensitive ? 1 : 0}`)
    .join('|');
  const base = `m:${config.model.trim()}|u:${normalizeBaseUrlForCache(engineId, config.baseUrl)}|s:${sourceLang.trim()}|g:${glossaryPart}`;
  if (engineId === 'openai-compatible') {
    return `${base}|p:${config.systemPrompt.trim()}|t:${config.disableThinking !== false ? 1 : 0}`;
  }
  return base;
}

/**
 * 统一翻译入口：解析默认配置 -> 无 Key 自动降级 Mock -> 查缓存 -> 调引擎 -> 失败降级 -> 写缓存
 */
async function handleTranslateText(
  payload: {
    text: string;
    sourceLang?: LanguageCode;
    targetLang?: LanguageCode;
    engineId?: EngineId;
    bypassCache?: boolean;
  },
  options?: TranslateOptions,
): Promise<TranslateResultPayload> {
  const { signal, skipSharedCache } = options ?? {};
  throwIfAborted(signal);

  const text = payload.text.trim();
  if (!text) {
    throw new TranslatorError({
      code: 'EMPTY_TEXT',
      message: '待翻译文本为空',
      retryable: false,
    });
  }

  const [syncSettings, glossary] = await Promise.all([getSyncSettings(), getGlossary()]);
  throwIfAborted(signal);
  const uiLang = syncSettings.general.uiLanguage ?? 'zh-CN';
  const sourceLang = payload.sourceLang ?? syncSettings.general.sourceLang;
  const targetLang = payload.targetLang ?? syncSettings.general.targetLang;
  const requestedEngineId = payload.engineId ?? syncSettings.general.activeEngineId;
  assertKnownEngineId(requestedEngineId);

  let effectiveEngineId: EngineId = requestedEngineId;
  let usedFallback = false;
  let fallbackReason: string | undefined;

  const requestedConfig = await getEngineConfig(requestedEngineId);

  // 无 Key 自动降级到 Mock，保障零配置全链路可调试
  if (!hasRequiredCredentials(requestedEngineId, requestedConfig)) {
    effectiveEngineId = 'mock';
    usedFallback = requestedEngineId !== 'mock';
    fallbackReason = buildMockFallbackReason(requestedEngineId, uiLang);
  }

  const effectiveConfig =
    effectiveEngineId === requestedEngineId
      ? requestedConfig
      : await getEngineConfig(effectiveEngineId);

  const contextFingerprint = buildContextFingerprint(effectiveEngineId, effectiveConfig, glossary, sourceLang);
  const cacheKey = buildCacheKey(effectiveEngineId, targetLang, text, contextFingerprint);

  // 1. 优先查本地翻译缓存（视频字幕不读写共享缓存，避免长视频把日常划词缓存挤掉）
  if (!payload.bypassCache && !skipSharedCache) {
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
  }

  // 1.5 飞行中请求复用：相同文本正在请求时直接共享结果，0 额外消耗
  //（与是否读写共享缓存无关；共享的是别人发起的请求时，本方被取消则立即结束等待）
  if (!payload.bypassCache) {
    const existingFlight = inFlightRequests.get(cacheKey);
    if (existingFlight) {
      return awaitWithAbort(existingFlight, signal);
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
        signal,
      });

      if (!skipSharedCache) {
        await writeCacheSafely(() =>
          setCachedTranslation(
            effectiveEngineId,
            targetLang,
            text,
            output.translatedText,
            contextFingerprint,
          ),
        );
      }

      return {
        translatedText: output.translatedText,
        detectedSourceLang: output.detectedSourceLang,
        engineId: effectiveEngineId,
        fromCache: false,
        usedFallback,
        fallbackReason,
      };
    } catch (primaryErr) {
      // 调用方主动取消：不降级备用引擎
      if (isTranslatorAbortError(primaryErr) || signal?.aborted) throw new TranslatorAbortError();

      const primaryNormalized = normalizeTranslatorError(primaryErr, effectiveEngineId);
      const fallbackEngineId = syncSettings.general.fallbackEngineId;

      if (
        fallbackEngineId &&
        isKnownEngineId(fallbackEngineId) &&
        fallbackEngineId !== effectiveEngineId &&
        fallbackEngineId !== 'mock'
      ) {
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
              signal,
            });
            // 降级结果不写入主引擎缓存，避免污染主引擎历史记录
            return {
              translatedText: fallbackOutput.translatedText,
              detectedSourceLang: fallbackOutput.detectedSourceLang,
              engineId: fallbackEngineId,
              fromCache: false,
              usedFallback: true,
              fallbackReason: buildEngineFallbackReason(primaryNormalized, fallbackEngineId, uiLang),
            };
          } catch {
            // 降级也失败时仍抛出主引擎错误，便于定位根因
          }
        }
      }

      throwIfAborted(signal);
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
 * - 主引擎限流 / 鉴权失败时，整批降级到已配置凭证的备用引擎重试一次（绝不降级到 Mock）
 */
async function handleTranslateBatch(
  payload: {
    items: Array<{ id: string; text: string }>;
    sourceLang?: LanguageCode;
    targetLang?: LanguageCode;
    engineId?: EngineId;
    bypassCache?: boolean;
  },
  /** 备用引擎发起的内层调用需跳过再次降级，避免无限递归；signal 与 skipSharedCache 由字幕长连接传入 */
  options?: TranslateOptions & { skipFallback?: boolean },
): Promise<BatchTranslateItemResult[]> {
  const { signal, skipSharedCache } = options ?? {};
  if (payload.items.length === 0) return [];
  throwIfAborted(signal);

  const [syncSettings, glossary] = await Promise.all([getSyncSettings(), getGlossary()]);
  throwIfAborted(signal);
  const uiLang = syncSettings.general.uiLanguage ?? 'zh-CN';
  const sourceLang = payload.sourceLang ?? syncSettings.general.sourceLang;
  const targetLang = payload.targetLang ?? syncSettings.general.targetLang;
  const requestedEngineId = payload.engineId ?? syncSettings.general.activeEngineId;
  assertKnownEngineId(requestedEngineId);

  let effectiveEngineId: EngineId = requestedEngineId;
  let usedFallback = false;
  let fallbackReason: string | undefined;

  const requestedConfig = await getEngineConfig(requestedEngineId);

  // 无 Key 自动降级到 Mock（与单条路径同一套文案）
  if (!hasRequiredCredentials(requestedEngineId, requestedConfig)) {
    effectiveEngineId = 'mock';
    usedFallback = requestedEngineId !== 'mock';
    fallbackReason = buildMockFallbackReason(requestedEngineId, uiLang);
  }

  const effectiveConfig =
    effectiveEngineId === requestedEngineId
      ? requestedConfig
      : await getEngineConfig(effectiveEngineId);
  const effectiveAdapter = getTranslatorAdapter(effectiveEngineId);
  const contextFingerprint = buildContextFingerprint(effectiveEngineId, effectiveConfig, glossary, sourceLang);

  const resultById = new Map<string, BatchTranslateItemResult>();
  const uncachedItems: Array<{ id: string; text: string }> = [];
  let batchCacheHits = 0;

  // 1. 批量检查缓存：一次读出整张缓存表后在内存中查找，避免逐条查询时反复整表读取
  //（视频字幕不读写共享缓存，避免长视频把日常划词缓存挤掉）
  const trimmedTexts = payload.items.map((item) => item.text.trim());
  const cachedByText =
    payload.bypassCache || skipSharedCache
      ? new Map<string, string>()
      : await getCachedTranslationsBatch(
        effectiveEngineId,
        targetLang,
        trimmedTexts.filter(Boolean),
        contextFingerprint,
      );

  payload.items.forEach((item, index) => {
    const trimmed = trimmedTexts[index] ?? '';
    if (!trimmed) {
      resultById.set(item.id, {
        id: item.id,
        ok: false,
        error: { code: 'EMPTY_TEXT', message: '待翻译文本为空', retryable: false },
      });
      return;
    }

    const cached = cachedByText.get(trimmed);
    if (cached !== undefined) {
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
    uncachedItems.push({ id: item.id, text: trimmed });
  });

  if (batchCacheHits > 0) {
    void recordUsageStats({ localCacheHits: batchCacheHits });
  }

  // 逐条失败的文案随界面语言，与划词卡片收到的单条错误提示保持一致
  const localizeItem = (item: BatchTranslateItemResult): BatchTranslateItemResult =>
    item.ok || !item.error ? item : { ...item, error: localizeSerializedError(item.error, uiLang) };

  const buildResults = (): BatchTranslateItemResult[] =>
    payload.items.map((item) =>
      localizeItem(
        resultById.get(item.id) ?? {
          id: item.id,
          ok: false,
          error: { code: 'UNKNOWN_ERROR', message: '未获取到翻译结果', retryable: true },
        },
      ),
    );

  // 发起新请求前做与单条路径相同的统一校验（引擎白名单、地址安全、Key 与接口源匹配）：
  // 批量不经过 executeEngineTranslate，缺少这一步会让旧 Key 随合并请求发往新域名。
  // 缓存命中项照常返回，未命中项逐项标记失败，让页面上每个块都能看到被拦截的原因
  if (uncachedItems.length > 0) {
    try {
      assertEngineRequestAllowed(effectiveEngineId, effectiveConfig);
    } catch (err) {
      const normalized = normalizeTranslatorError(err, effectiveEngineId);
      for (const item of uncachedItems) {
        resultById.set(item.id, { id: item.id, ok: false, error: normalized });
      }
      return buildResults();
    }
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
        awaitWithAbort(existingFlight, signal)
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

  // 筛选出需要新发请求的唯一文本组：强制重译（bypassCache）时不复用飞行中的请求，
  // 否则这些文本组既不共享旧请求、也不发新请求，最终会被漏掉
  const newUniqueGroups = Array.from(uniqueGroupByKey.values()).filter(
    (g) => payload.bypassCache || !inFlightRequests.has(g.cacheKey),
  );

  // 2. 支持原生合并批量的引擎（如 OpenAI 兼容接口、百度翻译）一次合并请求
  const remainingForSingle: UniqueGroup[] = [];
  // 回退单条补翻的文本组：其飞行中占位已让渡给单条请求的结果，须在单条请求结束后结清
  const fallbackDeferreds = new Map<string, InFlightPlaceholder>();
  // 主引擎限流 / 鉴权失败的文本组及其原因：稍后整批交给备用引擎重试
  let engineFallbackGroups: UniqueGroup[] = [];
  let engineFallbackCause: SerializedTranslatorError | null = null;
  // 冷却期由 runWithCooldownRetry 在并发槽内自动等待，无需提前退避成逐条请求
  if (effectiveAdapter.translateBatch && newUniqueGroups.length >= 2) {
    // 注册飞行中占位 Promise，让并发到达的其他批次直接共享本次批量结果
    const deferredResolvers = new Map<string, InFlightPlaceholder>();

    /** 把文本组转入单条回退：先摘掉飞行中占位，否则回退的单条请求会命中自己的占位而死锁 */
    const deferToSingleFallback = (group: UniqueGroup): void => {
      const deferred = deferredResolvers.get(group.cacheKey);
      if (deferred && inFlightRequests.get(group.cacheKey) === deferred.promise) {
        inFlightRequests.delete(group.cacheKey);
        fallbackDeferreds.set(group.cacheKey, deferred);
      }
      remainingForSingle.push(group);
    };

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
      const batchRes = await runWithCooldownRetry(
        effectiveEngineId,
        effectiveConfig.maxConcurrency,
        () =>
          effectiveAdapter.translateBatch!({
            items: newUniqueGroups.map((g) => ({ id: g.primaryId, text: g.text })),
            sourceLang,
            targetLang,
            engineConfig: effectiveConfig,
            glossary,
            signal,
          }),
        signal,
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
          // 某条在合并响应中缺失，回退单条补翻（占位交由单条请求的结果结清）
          deferToSingleFallback(group);
        }
      }

      if (toCache.length > 0 && !skipSharedCache) {
        await writeCacheSafely(() => setCachedTranslationsBatch(toCache));
      }
    } catch (err) {
      if (isTranslatorAbortError(err) || signal?.aborted) {
        // 调用方主动取消（切集、停止、改设置）：不是普通失败——不回退逐条、不降级备用引擎、不写冷却。
        // 结清本批注册的全部飞行中占位（finally 里再统一摘除），共享这些占位的调用方不会死锁
        const abortError = new TranslatorAbortError(effectiveEngineId);
        const normalized = abortError.toSerialized();
        for (const group of newUniqueGroups) {
          for (const id of group.itemIds) {
            resultById.set(id, { id, ok: false, error: normalized });
          }
          deferredResolvers.get(group.cacheKey)?.reject(abortError);
        }
        throw abortError;
      }

      const normalized = normalizeTranslatorError(err, effectiveEngineId);
      if (normalized.code === 'RATE_LIMITED' || normalized.code === 'AUTH_ERROR') {
        // 冷却时间已由 runWithCooldownRetry 写入，这里只标记本批失败，稍后整批尝试备用引擎
        for (const group of newUniqueGroups) {
          for (const id of group.itemIds) {
            resultById.set(id, { id, ok: false, error: normalized });
          }
          deferredResolvers.get(group.cacheKey)?.reject(err);
        }
        engineFallbackGroups = newUniqueGroups.slice();
        engineFallbackCause = normalized;
      } else {
        // 格式解析失败或偶发超时，优雅回退逐条翻译（占位交由各条请求的结果结清）
        for (const group of newUniqueGroups) {
          deferToSingleFallback(group);
        }
      }
    } finally {
      for (const [key, deferred] of deferredResolvers.entries()) {
        if (inFlightRequests.get(key) === deferred.promise) {
          inFlightRequests.delete(key);
        }
      }
    }
  } else {
    remainingForSingle.push(...newUniqueGroups);
  }

  // 2.5 主引擎限流 / 鉴权失败：把失败的文本组整批交给已配置凭证的备用引擎重试一次（绝不降级到 Mock）。
  // 内层调用按备用引擎自己的缓存键处理，降级结果不会写进主引擎缓存；仍失败则保留主引擎的错误便于定位
  if (engineFallbackGroups.length > 0 && !options?.skipFallback) {
    const fallbackEngineId = syncSettings.general.fallbackEngineId;
    if (
      isKnownEngineId(fallbackEngineId) &&
      fallbackEngineId !== 'mock' &&
      fallbackEngineId !== effectiveEngineId
    ) {
      const fallbackConfig = await getEngineConfig(fallbackEngineId);
      if (hasRequiredCredentials(fallbackEngineId, fallbackConfig)) {
        const fallbackResults: BatchTranslateItemResult[] = await handleTranslateBatch(
          {
            items: engineFallbackGroups.map((group) => ({ id: group.primaryId, text: group.text })),
            sourceLang,
            targetLang,
            engineId: fallbackEngineId,
            bypassCache: payload.bypassCache,
          },
          { skipFallback: true, signal, skipSharedCache },
        ).catch((): BatchTranslateItemResult[] => []);

        const reason = buildEngineFallbackReason(engineFallbackCause, fallbackEngineId, uiLang);
        const groupByPrimaryId = new Map(
          engineFallbackGroups.map((group) => [group.primaryId, group] as const),
        );
        for (const item of fallbackResults) {
          const group = groupByPrimaryId.get(item.id);
          // 备用引擎自身不可用时内层会落到 Mock：这种结果不采信，保留主引擎的错误
          if (!group || !item.ok || !item.data || item.data.engineId === 'mock') continue;
          const data: TranslateResultPayload = {
            ...item.data,
            usedFallback: true,
            fallbackReason: reason,
          };
          for (const id of group.itemIds) {
            resultById.set(id, { id, ok: true, data });
          }
        }
      }
    }
  }

  // 3. 逐条处理剩余未命中唯一文本组，并扇出给所有同文本 itemIds
  if (remainingForSingle.length > 0) {
    await Promise.all(
      remainingForSingle.map(async (group) => {
        // 回退前已共享该组占位的调用方仍在等待：用单条请求的结果结清占位，避免 Promise 悬空
        const deferred = fallbackDeferreds.get(group.cacheKey);
        try {
          const data = await handleTranslateText(
            {
              text: group.text,
              sourceLang,
              targetLang,
              engineId: requestedEngineId,
              bypassCache: payload.bypassCache,
            },
            { signal, skipSharedCache },
          );
          for (const id of group.itemIds) {
            resultById.set(id, { id, ok: true, data });
          }
          deferred?.resolve(data);
        } catch (err) {
          const normalized = normalizeTranslatorError(err, effectiveEngineId);
          for (const id of group.itemIds) {
            resultById.set(id, { id, ok: false, error: normalized });
          }
          deferred?.reject(new TranslatorError(normalized));
        } finally {
          fallbackDeferreds.delete(group.cacheKey);
        }
      }),
    );
  }

  if (sharedFlightPromises.length > 0) {
    await Promise.all(sharedFlightPromises);
  }

  return buildResults();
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
  const override = payload.configOverride ?? {};
  const mergedConfig: EngineConfig = {
    ...storedConfig,
    ...override,
  };
  const adapter = getTranslatorAdapter(payload.engineId);

  try {
    assertKnownEngineId(payload.engineId);

    // 覆盖的测试地址与已保存配置不同源时，必须同时显式提供待测接口的 apiKey：
    // 否则上面的合并会把本地旧 Key 直接带往新域名
    const overrideBaseUrl = typeof override.baseUrl === 'string' ? override.baseUrl.trim() : '';
    if (
      overrideBaseUrl &&
      resolveEngineUrlOrigin(payload.engineId, overrideBaseUrl) !==
        resolveEngineUrlOrigin(payload.engineId, storedConfig.baseUrl)
    ) {
      const hasExplicitApiKey =
        typeof override.apiKey === 'string' && override.apiKey.trim().length > 0;
      if (!hasExplicitApiKey) {
        throw new TranslatorError({
          code: 'INVALID_CONFIG',
          message: `${INVALID_CONFIG_TEST_ORIGIN_PREFIX}，为防止 API Key 泄露，请先填写待测接口的 API Key 再测试`,
          retryable: false,
          engineId: payload.engineId,
        });
      }
    }

    assertEngineRequestAllowed(payload.engineId, mergedConfig);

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

async function registerContextMenus(uiLang?: UiLanguage): Promise<void> {
  const lang: UiLanguage =
    uiLang ?? (await getSyncSettings().catch(() => null))?.general.uiLanguage ?? 'zh-CN';
  await chrome.contextMenus.removeAll();
  chrome.contextMenus.create({
    id: MENU_TRANSLATE_SELECTION,
    title: t('menuTranslateSelection', lang),
    contexts: ['selection'],
  });
  chrome.contextMenus.create({
    id: MENU_TOGGLE_PAGE,
    title: t('menuTogglePage', lang),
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

/**
 * 扩展自身页面（Popup、Options）来源判定。
 * Options 页在标签页中打开时 sender.tab 非空，因此不能只看 tab：
 * 需再以 sender.url 是否为扩展自身地址，与内容脚本（sender.url 为网页地址）区分
 */
function isExtensionPageSender(sender: chrome.runtime.MessageSender): boolean {
  if (sender.id !== chrome.runtime.id) return false;
  if (!sender.tab) return true;
  return typeof sender.url === 'string' && sender.url.startsWith(chrome.runtime.getURL(''));
}

/** 仅允许扩展自身页面调用的特权消息：会消耗用户额度、读取或清空本地数据、可指定请求地址 */
const PRIVILEGED_MESSAGE_TYPES: ReadonlySet<RuntimeMessage['type']> = new Set([
  'TEST_ENGINE_CONNECTION',
  'CLEAR_CACHE',
  'RESET_USAGE_STATS',
  'GET_VOCABULARY',
  'CLEAR_VOCABULARY',
]);

/**
 * 解析标签页状态消息的目标标签页：
 * 内容脚本强制使用自己所在的标签页并忽略负载中的 tabId，防止跨标签页篡改；
 * 扩展页面（如 Popup，自身没有 sender.tab）可显式指定
 */
function resolveTabIdForSender(
  payloadTabId: number | undefined,
  sender: chrome.runtime.MessageSender,
): number | undefined {
  if (isExtensionPageSender(sender)) {
    return payloadTabId ?? sender.tab?.id;
  }
  return sender.tab?.id;
}

async function dispatchRuntimeMessage(
  message: RuntimeMessage,
  sender: chrome.runtime.MessageSender,
): Promise<RuntimeResponse<unknown>> {
  try {
    // 非本扩展来源的消息一律拒绝
    if (sender.id !== chrome.runtime.id) {
      return {
        ok: false,
        error: { code: 'UNKNOWN_ERROR', message: '已拒绝非本扩展来源的消息', retryable: false },
      };
    }
    // 特权消息仅允许扩展自身页面调用，内容脚本不可达
    if (PRIVILEGED_MESSAGE_TYPES.has(message.type) && !isExtensionPageSender(sender)) {
      return {
        ok: false,
        error: { code: 'UNKNOWN_ERROR', message: '该操作仅允许扩展页面调用', retryable: false },
      };
    }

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
        const tabId = resolveTabIdForSender(message.payload.tabId, sender);
        if (tabId === undefined) {
          return { ok: true, data: null };
        }
        const state = await getTabState(tabId);
        return { ok: true, data: state };
      }
      case 'SET_TAB_STATE': {
        const tabId = resolveTabIdForSender(message.payload.tabId, sender);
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
      case 'CHECK_VOCABULARY': {
        const exists = await hasVocabularyEntry(message.payload.source);
        return { ok: true, data: exists };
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

// ==================== 视频字幕批量翻译长连接 ====================

/** 同一长连接上的在途批量请求上限：超出直接拒绝，防止失控的页面持续消耗额度 */
const MAX_CONCURRENT_SUBTITLE_REQUESTS_PER_PORT = 8;
/** 单个批量请求的规模上限：字幕调度器每批最多 20 条，这里留出余量 */
const MAX_SUBTITLE_PORT_ITEMS = 40;
const MAX_SUBTITLE_PORT_ITEM_TEXT_LENGTH = 4000;
const MAX_SUBTITLE_PORT_REQUEST_ID_LENGTH = 64;
const MAX_SUBTITLE_PORT_LANG_LENGTH = 32;

function isBoundedString(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength;
}

/**
 * 校验长连接消息。消息一律按不可信数据处理：任何字段不合法都整体丢弃，
 * 例如 requestId 类型不对的 CANCEL 不会被当成「取消全部」
 */
function parseSubtitlePortRequest(raw: unknown): SubtitleBatchPortRequest | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const { type, requestId } = raw as Record<string, unknown>;

  if (type === 'CANCEL') {
    if (requestId === undefined) return { type: 'CANCEL' };
    return isBoundedString(requestId, MAX_SUBTITLE_PORT_REQUEST_ID_LENGTH)
      ? { type: 'CANCEL', requestId }
      : null;
  }
  if (type !== 'TRANSLATE') return null;
  if (!isBoundedString(requestId, MAX_SUBTITLE_PORT_REQUEST_ID_LENGTH)) return null;

  const { items, sourceLang, targetLang, engineId } = raw as Record<string, unknown>;
  if (!Array.isArray(items) || items.length === 0 || items.length > MAX_SUBTITLE_PORT_ITEMS) {
    return null;
  }
  const parsedItems: Array<{ id: string; text: string }> = [];
  for (const item of items) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const { id, text } = item as Record<string, unknown>;
    if (!isBoundedString(id, MAX_SUBTITLE_PORT_REQUEST_ID_LENGTH)) return null;
    if (!isBoundedString(text, MAX_SUBTITLE_PORT_ITEM_TEXT_LENGTH)) return null;
    parsedItems.push({ id, text });
  }

  return {
    type: 'TRANSLATE',
    requestId,
    items: parsedItems,
    sourceLang: isBoundedString(sourceLang, MAX_SUBTITLE_PORT_LANG_LENGTH) ? sourceLang : undefined,
    targetLang: isBoundedString(targetLang, MAX_SUBTITLE_PORT_LANG_LENGTH) ? targetLang : undefined,
    // 引擎是否在白名单内由 handleTranslateBatch 校验，非法值以 UNSUPPORTED_ENGINE 回给调用方
    engineId: isBoundedString(engineId, MAX_SUBTITLE_PORT_LANG_LENGTH) ? (engineId as EngineId) : undefined,
  };
}

/**
 * 字幕批量翻译长连接（xht-subtitle-batch）：
 * - 每个请求一个 AbortController，signal 一路透传到引擎请求；
 * - 收到 CANCEL（可指定 requestId）或端口断开时中止对应请求；
 * - 复用与 TRANSLATE_BATCH 完全相同的翻译链路（凭证检查、降级 Mock、地址白名单、冷却、备用引擎、用量统计），
 *   只是不读写共享的持久化翻译缓存
 */
function handleSubtitlePortConnect(port: chrome.runtime.Port): void {
  if (port.name !== PORT_SUBTITLE_BATCH) return;

  // 只接受本扩展自己发起的连接
  if (port.sender?.id !== chrome.runtime.id) {
    port.disconnect();
    return;
  }

  const activeRequests = new Map<string, AbortController>();
  let disconnected = false;

  const post = (message: SubtitleBatchPortResponse): void => {
    if (disconnected) return;
    try {
      port.postMessage(message);
    } catch {
      // 端口恰好在发送前断开：对端已不关心结果
      disconnected = true;
    }
  };

  const abortRequest = (requestId: string): void => {
    const controller = activeRequests.get(requestId);
    if (!controller) return;
    activeRequests.delete(requestId);
    controller.abort();
  };

  const abortAll = (): void => {
    for (const controller of activeRequests.values()) {
      controller.abort();
    }
    activeRequests.clear();
  };

  port.onMessage.addListener((rawMessage: unknown) => {
    const message = parseSubtitlePortRequest(rawMessage);
    if (!message) return;

    if (message.type === 'CANCEL') {
      if (message.requestId === undefined) abortAll();
      else abortRequest(message.requestId);
      return;
    }

    if (disconnected) return;
    // 同一 requestId 重复提交或已取消过的请求：忽略，避免两份结果错配
    if (activeRequests.has(message.requestId)) return;
    if (activeRequests.size >= MAX_CONCURRENT_SUBTITLE_REQUESTS_PER_PORT) {
      post({
        type: 'REJECTED',
        requestId: message.requestId,
        error: {
          code: 'RATE_LIMITED',
          message: '字幕翻译的在途请求过多，请稍后重试',
          retryable: true,
        },
      });
      return;
    }

    const controller = new AbortController();
    activeRequests.set(message.requestId, controller);
    const { requestId, items } = message;

    void handleTranslateBatch(
      { items, sourceLang: message.sourceLang, targetLang: message.targetLang, engineId: message.engineId },
      { signal: controller.signal, skipSharedCache: true },
    ).then(
      (results) => {
        // 逐条回退途中被取消时整批仍会正常返回：对端已取消的，一律按中止处理
        if (controller.signal.aborted) {
          post({ type: 'ABORTED', requestId });
        } else {
          post({ type: 'RESULT', requestId, results });
        }
      },
      (err: unknown) => {
        if (controller.signal.aborted || isTranslatorAbortError(err)) {
          post({ type: 'ABORTED', requestId });
          return;
        }
        post({
          type: 'REJECTED',
          requestId,
          error: normalizeTranslatorError(err, message.engineId),
        });
      },
    ).finally(() => {
      if (activeRequests.get(requestId) === controller) {
        activeRequests.delete(requestId);
      }
    });
  });

  // 页面关闭、切集或调用方主动断开：中止该端口上的全部在途请求
  port.onDisconnect.addListener(() => {
    disconnected = true;
    abortAll();
  });
}

export default defineBackground(() => {
  chrome.runtime.onConnect.addListener(handleSubtitlePortConnect);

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

  // 同标签页跳转到新页面时清理上一页的翻译状态，防止弹窗误显示“还原当前网页”
  chrome.tabs.onUpdated?.addListener((tabId, changeInfo) => {
    if (changeInfo.status === 'loading') {
      void setTabState(tabId, null);
    }
  });

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'sync' || !changes.general) return;
    const prevLang = (changes.general.oldValue as { uiLanguage?: UiLanguage } | undefined)?.uiLanguage;
    const nextLang = (changes.general.newValue as { uiLanguage?: UiLanguage } | undefined)?.uiLanguage;
    if (nextLang && nextLang !== prevLang) {
      void registerContextMenus(nextLang);
    }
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
