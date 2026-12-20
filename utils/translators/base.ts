/**
 * 翻译引擎基础工具：标准化异常、超时请求封装与术语表提示构造
 */

import type {
  EngineId,
  GlossaryEntry,
  LanguageCode,
  SerializedTranslatorError,
  TranslatorErrorCode,
} from '../types';
import { DEFAULT_ENGINE_CONFIGS } from '../storage';

export class TranslatorError extends Error {
  readonly code: TranslatorErrorCode;
  readonly status?: number;
  readonly retryable: boolean;
  readonly retryAfterMs?: number;
  readonly engineId?: EngineId;

  constructor(options: SerializedTranslatorError) {
    super(options.message);
    this.name = 'TranslatorError';
    this.code = options.code;
    this.status = options.status;
    this.retryable = options.retryable;
    this.retryAfterMs = options.retryAfterMs;
    this.engineId = options.engineId;
  }

  toSerialized(): SerializedTranslatorError {
    return {
      code: this.code,
      message: this.message,
      status: this.status,
      retryable: this.retryable,
      retryAfterMs: this.retryAfterMs,
      engineId: this.engineId,
    };
  }
}

/**
 * 调用方主动取消（切集、停止、改设置）。与超时区分开：
 * 取消不是失败，各层据此不再重试、不降级备用引擎，也不写入限流冷却
 */
export class TranslatorAbortError extends TranslatorError {
  constructor(engineId?: EngineId) {
    super({ code: 'ABORTED', message: '翻译请求已取消', retryable: false, engineId });
    this.name = 'TranslatorAbortError';
  }
}

export function isTranslatorAbortError(err: unknown): boolean {
  return err instanceof TranslatorError && err.code === 'ABORTED';
}

/** 已取消则立即抛出：各层在发起新请求、等待、重试之前调用，保证取消后不再产生新的请求 */
export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new TranslatorAbortError();
}

/**
 * 等待一个不受本次调用方控制的结果（如共享的飞行中请求）：
 * signal 触发时立即按取消结束，不必等底层请求自己返回
 */
export function awaitWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(new TranslatorAbortError());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      signal.removeEventListener('abort', onAbort);
      reject(new TranslatorAbortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

export function normalizeTranslatorError(
  err: unknown,
  engineId?: EngineId,
): SerializedTranslatorError {
  if (err instanceof TranslatorError) {
    return {
      ...err.toSerialized(),
      engineId: err.engineId ?? engineId,
    };
  }
  if (err instanceof DOMException && err.name === 'AbortError') {
    return {
      code: 'TIMEOUT',
      message: '翻译请求超时，请检查网络连接或稍后重试',
      retryable: true,
      engineId,
    };
  }
  if (err instanceof TypeError) {
    return {
      code: 'NETWORK_ERROR',
      message: `网络请求失败：${err.message || '无法连接到翻译服务，请检查接口地址或网络权限'}`,
      retryable: true,
      engineId,
    };
  }
  const message = err instanceof Error ? err.message : String(err);
  return {
    code: 'UNKNOWN_ERROR',
    message: message || '翻译发生未知错误',
    retryable: false,
    engineId,
  };
}

/**
 * 解析 HTTP Retry-After 响应头（支持秒数或 HTTP-date）
 */
export function parseRetryAfterMs(headerValue: string | null): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.min(seconds * 1000, 120_000);
  }
  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) {
    const diff = dateMs - Date.now();
    if (diff > 0) {
      return Math.min(diff, 120_000);
    }
  }
  return undefined;
}

// ==================== 引擎地址安全校验 ====================

/** INVALID_CONFIG 固定文案的起始标识：后台据此在英文界面下匹配对应的英文提示 */
export const INVALID_CONFIG_KEY_ORIGIN_PREFIX = '接口地址已变更';
export const INVALID_CONFIG_TEST_ORIGIN_PREFIX = '测试地址与已保存配置不同源';

/**
 * 解析引擎 baseUrl 的源（scheme + host + port）；空地址或非法地址返回 null
 */
export function getEngineUrlOrigin(baseUrl: string | undefined): string | null {
  const trimmed = (baseUrl ?? '').trim();
  if (!trimmed) return null;
  try {
    return new URL(trimmed).origin;
  } catch {
    return null;
  }
}

/**
 * 解析引擎实际请求地址的源：地址为空时回退到该引擎的默认地址
 */
export function resolveEngineUrlOrigin(
  engineId: EngineId,
  baseUrl: string | undefined,
): string | null {
  return (
    getEngineUrlOrigin(baseUrl) ?? getEngineUrlOrigin(DEFAULT_ENGINE_CONFIGS[engineId].baseUrl)
  );
}

/**
 * 引擎 baseUrl 白名单：仅允许 https，或本机 http://localhost / http://127.0.0.1（本地模型）。
 * 空地址放行（各适配器的默认地址均为 https）；其余明文 http、私有网段与非 http(s) 协议一律拒绝，
 * 防止凭据被发往不安全的地址。
 */
export function isAllowedEngineBaseUrl(baseUrl: string | undefined): boolean {
  const trimmed = (baseUrl ?? '').trim();
  if (!trimmed) return true;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol === 'https:') return true;
  return (
    parsed.protocol === 'http:' &&
    (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')
  );
}

/**
 * 发起外部请求前校验引擎地址（后台在分发请求时已先行校验，适配器内为最后一道防线）
 */
export function assertAllowedEngineBaseUrl(
  baseUrl: string | undefined,
  engineId?: EngineId,
): void {
  if (isAllowedEngineBaseUrl(baseUrl)) return;
  throw new TranslatorError({
    code: 'INVALID_CONFIG',
    message:
      '接口地址不安全，已阻止请求：接口地址仅支持 https:// 或本机 http://localhost、http://127.0.0.1，请在设置中修改',
    retryable: false,
    engineId,
  });
}

/**
 * 响应体读取阶段的超时保护：fetch 的超时只覆盖到响应头返回，之后流式读取响应体仍可能卡死，
 * 而适配器的读取都发生在引擎并发槽内。按 Response 暂存中止控制器与清理函数，供 readResponseBody 使用
 */
interface ResponseBodyGuard {
  abort: () => void;
  dispose: () => void;
  /** 底层连接是否已被超时计时器中止（外部 signal 触发的中止不算） */
  isTimedOut: () => boolean;
}

const responseBodyGuards = new WeakMap<Response, ResponseBodyGuard>();

function createResponseReadTimeoutError(): TranslatorError {
  return new TranslatorError({
    code: 'TIMEOUT',
    message: '读取翻译接口响应超时，请检查网络后重试',
    retryable: true,
  });
}

/**
 * 带超时控制的 fetch 封装。
 * 响应头返回后超时并未结束：剩余的超时保护交由 readResponseBody 接管，读取结束（或超时）后才清理
 *
 * 外部 signal 触发时以 TranslatorAbortError 作为中止原因：fetch 与响应体读取都会以它拒绝，
 * 上层据此把「调用方取消」和「超时」（不带原因的 AbortError）区分开
 */
export async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs = 20_000,
): Promise<Response> {
  const controller = new AbortController();
  const externalSignal = init.signal;

  const onExternalAbort = () => controller.abort(new TranslatorAbortError());
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(new TranslatorAbortError());
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const dispose = () => {
    clearTimeout(timer);
    externalSignal?.removeEventListener('abort', onExternalAbort);
  };

  try {
    const response = await fetch(url, {
      ...init,
      signal: controller.signal,
    });
    responseBodyGuards.set(response, { abort: () => controller.abort(), dispose, isTimedOut: () => timedOut });
    return response;
  } catch (err) {
    dispose();
    throw err;
  }
}

export function readResponseBody(
  response: Response,
  mode: 'json',
  timeoutMs?: number,
): Promise<unknown>;
export function readResponseBody(
  response: Response,
  mode: 'text',
  timeoutMs?: number,
): Promise<string>;
/**
 * 读取响应体（带超时保护）：读取超时则中止底层连接并按 TIMEOUT 处理，
 * 避免卡死的响应流一直占着引擎并发槽
 */
export async function readResponseBody(
  response: Response,
  mode: 'json' | 'text',
  timeoutMs = 20_000,
): Promise<unknown> {
  const guard = responseBodyGuards.get(response);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      mode === 'json' ? response.json() : response.text(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          guard?.abort();
          reject(createResponseReadTimeoutError());
        }, timeoutMs);
      }),
    ]);
  } catch (err) {
    // 请求阶段的计时器覆盖整个请求，会在读取响应体期间先一步中止连接：
    // 此时读取抛出的是原始 AbortError，同样按超时（可重试）处理
    if (err instanceof TranslatorError || !guard?.isTimedOut()) throw err;
    throw createResponseReadTimeoutError();
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    guard?.dispose();
  }
}

/**
 * 释放不再读取的响应：丢弃响应体以归还底层连接，并清理请求阶段的超时计时器。
 * 用于判定失败后不读取响应体的分支
 */
export function discardResponse(response: Response): void {
  responseBodyGuards.get(response)?.dispose();
  void response.body?.cancel().catch(() => {});
}

const LANGUAGE_LABELS: Record<string, string> = {
  auto: '自动检测',
  'zh-CN': '简体中文',
  'zh-TW': '繁体中文',
  en: '英语',
  ja: '日语',
  ko: '韩语',
  fr: '法语',
  de: '德语',
  es: '西班牙语',
  ru: '俄语',
};

export function getLanguageLabel(code: LanguageCode): string {
  return LANGUAGE_LABELS[code] ?? code;
}

/**
 * 筛选原文中命中的术语表条目，生成提示词片段
 */
export function buildGlossaryPromptHint(
  text: string,
  glossary?: GlossaryEntry[],
): string {
  if (!glossary || glossary.length === 0) return '';
  const matched = glossary.filter((item) => {
    const src = item.source.trim();
    if (!src) return false;
    if (item.caseSensitive) {
      return text.includes(src);
    }
    return text.toLowerCase().includes(src.toLowerCase());
  });

  if (matched.length === 0) return '';
  const lines = matched.map((m) => `- "${m.source}" => "${m.target}"`);
  return `\n\n请严格遵循以下术语对照表：\n${lines.join('\n')}`;
}
