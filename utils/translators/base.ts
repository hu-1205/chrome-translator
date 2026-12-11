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

/**
 * 带超时控制的 fetch 封装
 */
export async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs = 20_000,
): Promise<Response> {
  const controller = new AbortController();
  const externalSignal = init.signal;

  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      ...init,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }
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
