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
  clearTranslationCache,
  ensureDefaultStorageInitialized,
  getCachedTranslation,
  getEngineConfig,
  getGlossary,
  getRateLimitUntil,
  getSyncSettings,
  getTabState,
  getTranslationCacheStats,
  setCachedTranslation,
  setRateLimitUntil,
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
  TranslateResultPayload,
} from '../utils/types';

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
      return await runWithConcurrency(engineId, engineConfig.maxConcurrency, () =>
        adapter.translate({
          text,
          sourceLang,
          targetLang,
          engineConfig,
          glossary,
        }),
      );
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
    fallbackReason =
      requestedEngineId === 'baidu'
        ? `${requestedAdapter.name} 未配置 APP ID 或密钥，已自动切换至内置 Mock 引擎`
        : `${requestedAdapter.name} 未配置 API Key，已自动切换至内置 Mock 引擎`;
  }

  // 1. 优先查本地翻译缓存
  if (!payload.bypassCache) {
    const cached = await getCachedTranslation(effectiveEngineId, targetLang, text);
    if (cached !== null) {
      return {
        translatedText: cached,
        engineId: effectiveEngineId,
        fromCache: true,
        usedFallback,
        fallbackReason,
      };
    }
  }

  const effectiveConfig =
    effectiveEngineId === requestedEngineId
      ? requestedConfig
      : await getEngineConfig(effectiveEngineId);

  // 2. 调用主引擎（失败时尝试按 fallbackEngineId 降级）
  try {
    const output = await executeEngineTranslate({
      engineId: effectiveEngineId,
      text,
      sourceLang,
      targetLang,
      engineConfig: effectiveConfig,
      glossary,
    });

    await setCachedTranslation(effectiveEngineId, targetLang, text, output.translatedText);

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

    if (fallbackEngineId && fallbackEngineId !== effectiveEngineId) {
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
          await setCachedTranslation(
            fallbackEngineId,
            targetLang,
            text,
            fallbackOutput.translatedText,
          );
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
}

/**
 * 批量翻译入口（供整页双语翻译调用，每条独立容错并遵循并发限制）
 */
async function handleTranslateBatch(payload: {
  items: Array<{ id: string; text: string }>;
  sourceLang?: LanguageCode;
  targetLang?: LanguageCode;
  engineId?: EngineId;
  bypassCache?: boolean;
}): Promise<BatchTranslateItemResult[]> {
  const tasks = payload.items.map(async (item): Promise<BatchTranslateItemResult> => {
    try {
      const data = await handleTranslateText({
        text: item.text,
        sourceLang: payload.sourceLang,
        targetLang: payload.targetLang,
        engineId: payload.engineId,
        bypassCache: payload.bypassCache,
      });
      return { id: item.id, ok: true, data };
    } catch (err) {
      return {
        id: item.id,
        ok: false,
        error: normalizeTranslatorError(err, payload.engineId),
      };
    }
  });
  return Promise.all(tasks);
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
    return {
      ok: false,
      engineId: payload.engineId,
      latencyMs: Date.now() - startedAt,
      error: normalizeTranslatorError(err, payload.engineId),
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
    return {
      ok: false,
      error: normalizeTranslatorError(err),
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
