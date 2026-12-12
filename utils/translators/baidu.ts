/**
 * 百度通用翻译开放平台适配器
 * 接口文档：https://fanyi-api.baidu.com/api/trans/vip/translate
 */

import type {
  EngineConfig,
  LanguageCode,
  TranslateBatchRequestParams,
  TranslateRequestParams,
  TranslatorAdapter,
} from '../types';
import {
  TranslatorError,
  assertAllowedEngineBaseUrl,
  discardResponse,
  fetchWithTimeout,
  parseRetryAfterMs,
  readResponseBody,
} from './base';

const BAIDU_DEFAULT_ENDPOINT = 'https://fanyi-api.baidu.com/api/trans/vip/translate';

const BAIDU_LANG_MAP: Record<string, string> = {
  auto: 'auto',
  'zh-CN': 'zh',
  'zh-TW': 'cht',
  en: 'en',
  ja: 'jp',
  ko: 'kor',
  fr: 'fra',
  de: 'de',
  es: 'spa',
  ru: 'ru',
};

const BAIDU_TO_STANDARD_LANG: Record<string, LanguageCode> = {
  zh: 'zh-CN',
  cht: 'zh-TW',
  en: 'en',
  jp: 'ja',
  kor: 'ko',
  fra: 'fr',
  de: 'de',
  spa: 'es',
  ru: 'ru',
};

interface BaiduTranslateResponse {
  from?: string;
  to?: string;
  trans_result?: Array<{ src: string; dst: string }>;
  error_code?: string;
  error_msg?: string;
}

/**
 * 标准 RFC 1321 MD5（UTF-8 编码，零外部依赖，兼容 Service Worker）
 */
export function md5Utf8(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const bitLen = bytes.length * 8;

  // 填充：0x80 + 若干 0x00，使长度 ≡ 56 (mod 64)，再附 8 字节小端位长度
  const paddedLen = (((bytes.length + 8) >> 6) + 1) << 6;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;

  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, bitLen >>> 0, true);
  view.setUint32(paddedLen - 4, Math.floor(bitLen / 0x100000000) >>> 0, true);

  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;

  const s = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
    5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
    4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
  ];

  const k = new Uint32Array(64);
  for (let i = 0; i < 64; i += 1) {
    k[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) >>> 0;
  }

  const words = new Uint32Array(16);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let j = 0; j < 16; j += 1) {
      words[j] = view.getUint32(offset + j * 4, true);
    }

    let a = a0;
    let b = b0;
    let c = c0;
    let d = d0;

    for (let i = 0; i < 64; i += 1) {
      let f = 0;
      let g = 0;
      if (i < 16) {
        f = (b & c) | (~b & d);
        g = i;
      } else if (i < 32) {
        f = (d & b) | (~d & c);
        g = (5 * i + 1) % 16;
      } else if (i < 48) {
        f = b ^ c ^ d;
        g = (3 * i + 5) % 16;
      } else {
        f = c ^ (b | ~d);
        g = (7 * i) % 16;
      }

      const temp = d;
      d = c;
      c = b;
      const sum = (a + f + (k[i] ?? 0) + (words[g] ?? 0)) >>> 0;
      const shift = s[i] ?? 0;
      const rotated = ((sum << shift) | (sum >>> (32 - shift))) >>> 0;
      b = (b + rotated) >>> 0;
      a = temp;
    }

    a0 = (a0 + a) >>> 0;
    b0 = (b0 + b) >>> 0;
    c0 = (c0 + c) >>> 0;
    d0 = (d0 + d) >>> 0;
  }

  const out = new Uint8Array(16);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, a0, true);
  outView.setUint32(4, b0, true);
  outView.setUint32(8, c0, true);
  outView.setUint32(12, d0, true);

  let hex = '';
  for (let i = 0; i < 16; i += 1) {
    hex += (out[i] ?? 0).toString(16).padStart(2, '0');
  }
  return hex;
}

/** 解析百度翻译请求地址，并在发起请求前校验地址白名单 */
function resolveBaiduEndpoint(engineConfig: EngineConfig): string {
  const endpoint = engineConfig.baseUrl.trim() || BAIDU_DEFAULT_ENDPOINT;
  assertAllowedEngineBaseUrl(endpoint, 'baidu');
  return endpoint;
}

/** 统一处理百度翻译的非 2xx 响应：HTTP 429 视为限流，交由后台冷却后重试 */
function createBaiduHttpError(response: Response): TranslatorError {
  if (response.status === 429) {
    const retryAfterMs = parseRetryAfterMs(response.headers.get('Retry-After')) ?? 15_000;
    return new TranslatorError({
      code: 'RATE_LIMITED',
      status: 429,
      message: `百度翻译接口触发限流（HTTP 429），请在 ${Math.ceil(retryAfterMs / 1000)} 秒后重试`,
      retryable: true,
      retryAfterMs,
      engineId: 'baidu',
    });
  }
  return new TranslatorError({
    code: response.status >= 500 ? 'NETWORK_ERROR' : 'INVALID_RESPONSE',
    status: response.status,
    message: `百度翻译接口 HTTP 异常（${response.status}）`,
    retryable: response.status >= 500,
    engineId: 'baidu',
  });
}

/** 读取并校验百度翻译的 JSON 响应体（带超时保护） */
async function readBaiduJson(
  response: Response,
  timeoutMs: number,
): Promise<BaiduTranslateResponse> {
  let data: unknown;
  try {
    data = await readResponseBody(response, 'json', timeoutMs);
  } catch (err) {
    // 读取超时按 TIMEOUT（可重试）向上传递，其余情况视为无法解析的响应
    if (err instanceof TranslatorError) throw err;
    throw new TranslatorError({
      code: 'INVALID_RESPONSE',
      message: '百度翻译返回了无法解析的 JSON 数据',
      retryable: false,
      engineId: 'baidu',
    });
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new TranslatorError({
      code: 'INVALID_RESPONSE',
      message: '百度翻译返回了无法解析的 JSON 数据',
      retryable: false,
      engineId: 'baidu',
    });
  }
  return data as BaiduTranslateResponse;
}

function mapBaiduError(errorCode: string, errorMsg?: string): TranslatorError {
  const detail = errorMsg ? `（${errorMsg}）` : '';
  switch (errorCode) {
    case '52001':
      return new TranslatorError({
        code: 'TIMEOUT',
        message: `百度翻译请求超时${detail}`,
        retryable: true,
        engineId: 'baidu',
      });
    case '52002':
      return new TranslatorError({
        code: 'NETWORK_ERROR',
        message: `百度翻译系统异常${detail}`,
        retryable: true,
        engineId: 'baidu',
      });
    case '52003':
      return new TranslatorError({
        code: 'AUTH_ERROR',
        message: `百度翻译 APP ID 未授权或填写错误${detail}`,
        retryable: false,
        engineId: 'baidu',
      });
    case '54001':
      return new TranslatorError({
        code: 'AUTH_ERROR',
        message: `百度翻译签名错误，请核对 APP ID 与密钥${detail}`,
        retryable: false,
        engineId: 'baidu',
      });
    case '54003':
      return new TranslatorError({
        code: 'RATE_LIMITED',
        message: `百度翻译访问频率受限（QPS 超限），请稍后重试${detail}`,
        retryable: true,
        retryAfterMs: 1500,
        engineId: 'baidu',
      });
    case '54004':
      return new TranslatorError({
        code: 'AUTH_ERROR',
        message: `百度翻译账户余额不足${detail}`,
        retryable: false,
        engineId: 'baidu',
      });
    case '54005':
      return new TranslatorError({
        code: 'RATE_LIMITED',
        message: `百度翻译长文本请求过于频繁，请 3 秒后重试${detail}`,
        retryable: true,
        retryAfterMs: 3000,
        engineId: 'baidu',
      });
    case '58000':
      return new TranslatorError({
        code: 'AUTH_ERROR',
        message: `百度翻译客户端 IP 不在白名单内${detail}`,
        retryable: false,
        engineId: 'baidu',
      });
    case '58001':
      return new TranslatorError({
        code: 'INVALID_RESPONSE',
        message: `百度翻译不支持该目标语言方向${detail}`,
        retryable: false,
        engineId: 'baidu',
      });
    case '58002':
      return new TranslatorError({
        code: 'UNSUPPORTED_ENGINE',
        message: `百度翻译服务当前未开启，请在百度开放平台开启通用翻译服务${detail}`,
        retryable: false,
        engineId: 'baidu',
      });
    default:
      return new TranslatorError({
        code: 'INVALID_RESPONSE',
        message: `百度翻译返回错误（错误码 ${errorCode}）${detail}`,
        retryable: false,
        engineId: 'baidu',
      });
  }
}

export const baiduTranslatorAdapter: TranslatorAdapter = {
  id: 'baidu',
  name: '百度翻译（开放平台 API）',
  requiresApiKey: true,

  async translate(params: TranslateRequestParams) {
    const trimmed = params.text.trim();
    if (!trimmed) {
      throw new TranslatorError({
        code: 'EMPTY_TEXT',
        message: '待翻译文本不能为空',
        retryable: false,
        engineId: 'baidu',
      });
    }

    const appId = (params.engineConfig.appId ?? '').trim();
    const secretKey = params.engineConfig.apiKey.trim();
    if (!appId || !secretKey) {
      throw new TranslatorError({
        code: 'AUTH_ERROR',
        message: '未配置百度翻译的 APP ID 或密钥',
        retryable: false,
        engineId: 'baidu',
      });
    }

    const endpoint = resolveBaiduEndpoint(params.engineConfig);
    const from = BAIDU_LANG_MAP[params.sourceLang] ?? params.sourceLang;
    const to = BAIDU_LANG_MAP[params.targetLang] ?? params.targetLang;
    const salt = `${Date.now()}${Math.floor(Math.random() * 10000)}`;
    const sign = md5Utf8(`${appId}${trimmed}${salt}${secretKey}`);

    const body = new URLSearchParams({
      q: trimmed,
      from,
      to,
      appid: appId,
      salt,
      sign,
    });

    const response = await fetchWithTimeout(
      endpoint,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
        },
        body: body.toString(),
        signal: params.signal,
      },
      15_000,
    );

    if (!response.ok) {
      discardResponse(response);
      throw createBaiduHttpError(response);
    }

    const data = await readBaiduJson(response, 15_000);

    if (data.error_code && data.error_code !== '52000') {
      throw mapBaiduError(data.error_code, data.error_msg);
    }

    if (!Array.isArray(data.trans_result) || data.trans_result.length === 0) {
      throw new TranslatorError({
        code: 'INVALID_RESPONSE',
        message: '百度翻译未返回有效译文结果',
        retryable: false,
        engineId: 'baidu',
      });
    }

    const translatedText = data.trans_result.map((item) => item.dst).join('\n').trim();
    return {
      translatedText,
      detectedSourceLang: data.from ? (BAIDU_TO_STANDARD_LANG[data.from] ?? data.from) : undefined,
    };
  },

  /**
   * 百度翻译原生多段合并：利用 \n 一次请求翻译多段文本，极大减少 QPS 触发并加速免费整页翻译
   */
  async translateBatch(params: TranslateBatchRequestParams) {
    const { items, sourceLang, targetLang, engineConfig, signal } = params;
    if (items.length === 0) return { translations: {} };

    const appId = (engineConfig.appId ?? '').trim();
    const secretKey = engineConfig.apiKey.trim();
    if (!appId || !secretKey) {
      throw new TranslatorError({
        code: 'AUTH_ERROR',
        message: '未配置百度翻译的 APP ID 或密钥',
        retryable: false,
        engineId: 'baidu',
      });
    }

    const endpoint = resolveBaiduEndpoint(engineConfig);
    const from = BAIDU_LANG_MAP[sourceLang] ?? sourceLang;
    const to = BAIDU_LANG_MAP[targetLang] ?? targetLang;

    // 百度按行返回 trans_result：把每段按换行拆成多行，翻译后再按段拼回换行，
    // 既无损保留块内换行，也不依赖可能被翻译改写的占位符
    const linesByItem = items.map((it) =>
      it.text
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean),
    );
    const joined = linesByItem.flat().join('\n');

    // 百度单次请求建议 <= 5000 字节；超长或无有效文本时交由上层回退单条
    if (!joined || new TextEncoder().encode(joined).length > 5000) {
      throw new TranslatorError({
        code: 'INVALID_RESPONSE',
        message: '批量文本为空或超出百度单次字节上限，自动回退逐条翻译',
        retryable: false,
        engineId: 'baidu',
      });
    }

    const salt = `${Date.now()}${Math.floor(Math.random() * 10000)}`;
    const sign = md5Utf8(`${appId}${joined}${salt}${secretKey}`);
    const body = new URLSearchParams({
      q: joined,
      from,
      to,
      appid: appId,
      salt,
      sign,
    });

    const response = await fetchWithTimeout(
      endpoint,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
        },
        body: body.toString(),
        signal,
      },
      20_000,
    );

    if (!response.ok) {
      discardResponse(response);
      throw createBaiduHttpError(response);
    }

    const data = await readBaiduJson(response, 20_000);
    if (data.error_code && data.error_code !== '52000') {
      throw mapBaiduError(data.error_code, data.error_msg);
    }

    const transLines = data.trans_result;
    const totalLines = linesByItem.reduce((sum, lines) => sum + lines.length, 0);
    if (!Array.isArray(transLines) || transLines.length !== totalLines) {
      throw new TranslatorError({
        code: 'INVALID_RESPONSE',
        message: '百度批量返回行数不匹配，自动回退逐条翻译',
        retryable: false,
        engineId: 'baidu',
      });
    }

    // 按每段的行数把翻译结果依次拼回，段内各行之间恢复为换行
    const result: Record<string, string> = {};
    let cursor = 0;
    for (let index = 0; index < linesByItem.length; index += 1) {
      const lines = linesByItem[index] ?? [];
      const parts: string[] = [];
      for (let i = 0; i < lines.length; i += 1) {
        const dst = transLines[cursor]?.dst?.trim();
        cursor += 1;
        if (dst) parts.push(dst);
      }
      const item = items[index];
      if (item && parts.length > 0) {
        result[item.id] = parts.join('\n');
      }
    }
    return { translations: result };
  },

  async testConnection(config: EngineConfig) {
    const res = await this.translate({
      text: 'Hello, world!',
      sourceLang: 'en',
      targetLang: 'zh-CN',
      engineConfig: config,
    });
    return { sampleOutput: res.translatedText };
  },
};
