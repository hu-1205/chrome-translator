/**
 * 字幕批量翻译传输层（ISOLATED World）
 *
 * 字幕文本只经 background 的长连接端口代理：Content Script 不接触 API Key，也不直接请求翻译服务。
 * 用长连接而不是一次性消息，是为了每批能带一个 requestId 单独取消；断开端口即中止其上的全部在途请求。
 *
 * 这里不决定「翻译哪些、先翻译哪些」，只负责把一批文本交给后台并交回逐条结果。
 */

import {
  PORT_SUBTITLE_BATCH,
  type BatchTranslateItemResult,
  type EngineId,
  type LanguageCode,
  type SerializedTranslatorError,
  type SubtitleBatchPortRequest,
  type SubtitleBatchPortResponse,
  type TranslatorErrorCode,
} from '../../../utils/types';

export interface SubtitleBatchTransportRequest {
  /** 调用方生成，同一传输层实例内唯一 */
  requestId: string;
  items: Array<{ id: string; text: string }>;
  sourceLang: LanguageCode;
  targetLang: LanguageCode;
  engineId: EngineId;
}

/** 请求未能正常完成的原因 */
export type SubtitleTransportFailure =
  /** 调用方自己取消的 */
  | 'cancelled'
  /** 端口断开：后台被回收、扩展重载，或后台根本没有监听 */
  | 'disconnected'
  /** 后台明确拒绝（并发过多、引擎不支持等） */
  | 'rejected'
  /** 无法建立连接，或传输层已释放 */
  | 'unavailable';

export class SubtitleTransportError extends Error {
  readonly failure: SubtitleTransportFailure;
  readonly requestId?: string;

  constructor(failure: SubtitleTransportFailure, message: string, requestId?: string) {
    super(message);
    this.name = 'SubtitleTransportError';
    this.failure = failure;
    this.requestId = requestId;
  }
}

export interface SubtitleBatchTransport {
  /** 发送一批，返回逐条结果；被取消或连接断开时以 SubtitleTransportError 拒绝 */
  translate(request: SubtitleBatchTransportRequest): Promise<BatchTranslateItemResult[]>;
  /** 取消指定请求；不带 requestId 表示取消全部在途请求 */
  cancel(requestId?: string): void;
  /** 释放连接，之后不能再发送 */
  dispose(): void;
}

interface PendingRequest {
  resolve: (results: BatchTranslateItemResult[]) => void;
  reject: (error: SubtitleTransportError) => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isBoundedRequestId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 64;
}

/** 校验后台回传的结果；结构不对按不存在处理 */
export function parseSubtitlePortResponse(raw: unknown): SubtitleBatchPortResponse | null {
  if (!isRecord(raw)) return null;
  const { type, requestId } = raw;
  if (!isBoundedRequestId(requestId)) return null;
  if (type === 'ABORTED') return { type, requestId };
  if (type === 'REJECTED') {
    const error = raw.error;
    if (!isRecord(error) || typeof error.code !== 'string' || typeof error.message !== 'string') {
      return null;
    }
    const rejected: SerializedTranslatorError = {
      code: error.code as TranslatorErrorCode,
      message: error.message,
      retryable: error.retryable === true,
    };
    return { type, requestId, error: rejected };
  }
  if (type !== 'RESULT' || !Array.isArray(raw.results)) return null;
  const results: BatchTranslateItemResult[] = [];
  for (const entry of raw.results) {
    if (!isRecord(entry) || typeof entry.id !== 'string') return null;
    if (entry.ok === true) {
      const data = entry.data;
      if (!isRecord(data) || typeof data.translatedText !== 'string') return null;
      results.push({
        id: entry.id,
        ok: true,
        data: {
          translatedText: data.translatedText,
          engineId: data.engineId as EngineId,
          fromCache: data.fromCache === true,
          usedFallback: data.usedFallback === true,
        },
      });
      continue;
    }
    results.push({ id: entry.id, ok: false });
  }
  return { type, requestId, results };
}

export interface PortSubtitleBatchTransportOptions {
  /** 建立端口；仅单测需要替换 */
  connect?: () => chrome.runtime.Port;
}

/**
 * 基于 chrome.runtime.connect 的传输层：首次发送时才建立端口，
 * 断开后下次发送自动重连，不向后台发送任何批量时不会打开连接
 */
export function createPortSubtitleBatchTransport(
  options: PortSubtitleBatchTransportOptions = {},
): SubtitleBatchTransport {
  const connectPort =
    options.connect ?? (() => chrome.runtime.connect({ name: PORT_SUBTITLE_BATCH }));
  const pending = new Map<string, PendingRequest>();
  let port: chrome.runtime.Port | null = null;
  let disposed = false;

  const rejectAll = (error: SubtitleTransportError): void => {
    const entries = Array.from(pending.values());
    pending.clear();
    for (const request of entries) request.reject(error);
  };

  const ensurePort = (): chrome.runtime.Port => {
    if (port) return port;
    if (disposed) {
      throw new SubtitleTransportError('unavailable', '字幕翻译通道已释放');
    }
    let connected: chrome.runtime.Port;
    try {
      connected = connectPort();
    } catch {
      // 扩展被重新加载后旧页面的上下文已失效
      throw new SubtitleTransportError('unavailable', '无法连接翻译后台，请刷新页面后重试');
    }
    port = connected;
    connected.onMessage.addListener((rawMessage: unknown) => {
      if (port !== connected) return;
      const response = parseSubtitlePortResponse(rawMessage);
      if (!response) return;
      const request = pending.get(response.requestId);
      // 已取消或不认识的请求：迟到结果直接丢弃
      if (!request) return;
      pending.delete(response.requestId);
      if (response.type === 'RESULT') {
        request.resolve(response.results);
      } else if (response.type === 'ABORTED') {
        request.reject(
          new SubtitleTransportError('cancelled', '字幕翻译已取消', response.requestId),
        );
      } else {
        request.reject(
          new SubtitleTransportError('rejected', response.error.message, response.requestId),
        );
      }
    });
    connected.onDisconnect.addListener(() => {
      if (port !== connected) return;
      port = null;
      rejectAll(new SubtitleTransportError('disconnected', '与翻译后台的连接已断开'));
    });
    return connected;
  };

  /** 取消全部在途请求并断开端口；之后的发送会重新建立连接 */
  const cancelAll = (): void => {
    const current = port;
    port = null;
    // 断开端口：后台在 onDisconnect 里中止其上的全部在途请求，不依赖 CANCEL 消息一定送达
    if (current) {
      try {
        current.postMessage({ type: 'CANCEL' } satisfies SubtitleBatchPortRequest);
      } catch {
        // 已断开：后台同样会走 onDisconnect 清理
      }
      try {
        current.disconnect();
      } catch {
        // 忽略重复断开
      }
    }
    rejectAll(new SubtitleTransportError('cancelled', '字幕翻译已取消'));
  };

  return {
    translate(request) {
      if (disposed) {
        return Promise.reject(new SubtitleTransportError('unavailable', '字幕翻译通道已释放'));
      }
      if (pending.has(request.requestId)) {
        return Promise.reject(
          new SubtitleTransportError(
            'rejected',
            `重复的字幕翻译请求：${request.requestId}`,
            request.requestId,
          ),
        );
      }
      let target: chrome.runtime.Port;
      try {
        target = ensurePort();
      } catch (err) {
        return Promise.reject(err);
      }
      return new Promise<BatchTranslateItemResult[]>((resolve, reject) => {
        pending.set(request.requestId, { resolve, reject });
        const message: SubtitleBatchPortRequest = {
          type: 'TRANSLATE',
          requestId: request.requestId,
          items: request.items,
          sourceLang: request.sourceLang,
          targetLang: request.targetLang,
          engineId: request.engineId,
        };
        try {
          target.postMessage(message);
        } catch {
          pending.delete(request.requestId);
          reject(new SubtitleTransportError('disconnected', '与翻译后台的连接已断开'));
        }
      });
    },

    cancel(requestId) {
      if (requestId === undefined) {
        cancelAll();
        return;
      }

      const request = pending.get(requestId);
      if (!request) return;
      // 先移出在途表：之后到达的结果直接丢弃
      pending.delete(requestId);
      if (port) {
        try {
          port.postMessage({ type: 'CANCEL', requestId } satisfies SubtitleBatchPortRequest);
        } catch {
          // 已断开：结果不会再来
        }
      }
      request.reject(new SubtitleTransportError('cancelled', '字幕翻译已取消', requestId));
    },

    dispose() {
      disposed = true;
      cancelAll();
    },
  };
}
