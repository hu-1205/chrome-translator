/**
 * OpenAI-Compatible 通用翻译适配器（支持 OpenAI、DeepSeek、OpenRouter、本地 Ollama 等）
 */

import type {
  EngineConfig,
  TokenUsageDelta,
  TranslateBatchRequestParams,
  TranslateRequestParams,
  TranslatorAdapter,
} from '../types';
import { DEFAULT_SYSTEM_PROMPT } from '../storage';
import {
  TranslatorError,
  assertAllowedEngineBaseUrl,
  buildGlossaryPromptHint,
  fetchWithTimeout,
  getLanguageLabel,
  parseRetryAfterMs,
  readResponseBody,
} from './base';

interface OpenAIChatChoice {
  message?: {
    content?: string | null;
  };
  finish_reason?: string | null;
}

interface OpenAIUsageResponse {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  /** DeepSeek 缓存命中字段 */
  prompt_cache_hit_tokens?: number;
  /** OpenAI / 兼容接口缓存命中字段 */
  prompt_tokens_details?: {
    cached_tokens?: number;
  };
}

interface OpenAIChatResponse {
  choices?: OpenAIChatChoice[];
  usage?: OpenAIUsageResponse;
  error?: {
    message?: string;
    type?: string;
    code?: string;
  };
}

function buildChatCompletionsUrl(baseUrl: string): string {
  const cleaned = baseUrl.trim().replace(/\/+$/, '');
  if (!cleaned) {
    return 'https://api.openai.com/v1/chat/completions';
  }
  if (cleaned.endsWith('/chat/completions')) {
    return cleaned;
  }
  return `${cleaned}/chat/completions`;
}

function stripMarkdownCodeFence(raw: string): string {
  const trimmed = raw.trim();
  const match = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return match?.[1]?.trim() ?? trimmed;
}

/**
 * 兜底清理部分思考模型可能在内联文本中输出的 <think>...</think> 块
 */
function stripInlineThinkTags(raw: string): string {
  return raw.replace(/<think>[\s\S]*?<\/think>\s*/gi, '').trim();
}

/**
 * 根据接口地址与模型名匹配各厂商的关闭思考参数
 */
function buildDisableThinkingParams(
  baseUrl: string,
  model: string,
): Record<string, unknown> {
  const url = baseUrl.toLowerCase();
  const mdl = model.toLowerCase();

  // DeepSeek 思考模式默认开启，且只认自家的 thinking 开关，不认 enable_thinking
  if (url.includes('deepseek') || mdl.startsWith('deepseek')) {
    return { thinking: { type: 'disabled' } };
  }
  if (url.includes('localhost:11434') || url.includes('127.0.0.1:11434') || url.includes('ollama')) {
    return { think: false };
  }
  if (url.includes('api.openai.com')) {
    // OpenAI 仅推理系列需要（且支持）reasoning_effort，其余模型没有思考输出，不传参数
    return /^(o1|o3|o4|gpt-5)/.test(mdl) ? { reasoning_effort: 'none' } : {};
  }
  if (url.includes('generativelanguage.googleapis.com') || url.includes('openrouter.ai')) {
    return { reasoning_effort: 'none' };
  }
  // 其余接口（Qwen3 / GLM 系及通用中转）统一用 enable_thinking: false，
  // 不识别该参数的接口返回 400 时会自动剥离重试
  return { enable_thinking: false };
}

/**
 * 判断接口报错文本是否指向「不认识本次附加的思考控制参数」：
 * 要么直接点名了已附加的参数，要么命中通用的未知 / 不支持参数特征
 */
function isUnsupportedParamError(errorText: string, attachedParamKeys: string[]): boolean {
  const text = errorText.toLowerCase();
  if (attachedParamKeys.some((key) => text.includes(key))) return true;
  return /unknown (?:parameter|property|field|argument)|unrecognized|unexpected (?:keyword|property|parameter|field|argument)|extra_forbidden|not supported|unsupported|not allowed|invalid_request|不允许|不支持|不合法|未知参数/.test(
    text,
  );
}

/** 读取响应体纯文本（响应体只能消费一次；带超时保护，读取失败时返回空串） */
async function readResponseText(response: Response, timeoutMs: number): Promise<string> {
  return readResponseBody(response, 'text', timeoutMs).catch(() => '');
}

/**
 * 从错误响应体中提取说明文案：优先取 JSON 中的 error.message，
 * 非 JSON（如网关返回的 HTML）时回退为截断后的纯文本
 */
function extractApiErrorMessage(rawText: string): string {
  if (!rawText) return '';
  try {
    const parsed = JSON.parse(rawText) as OpenAIChatResponse;
    return parsed.error?.message ?? '';
  } catch {
    return rawText.trim().slice(0, 300);
  }
}

async function requestOpenAIChat(params: {
  engineConfig: EngineConfig;
  systemContent: string;
  userContent: string;
  maxTokens?: number;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<{ content: string; usage: TokenUsageDelta }> {
  const {
    engineConfig,
    systemContent,
    userContent,
    maxTokens,
    signal,
    timeoutMs = 25_000,
  } = params;
  const apiKey = engineConfig.apiKey.trim();
  if (!apiKey) {
    throw new TranslatorError({
      code: 'AUTH_ERROR',
      message: '未配置 OpenAI 兼容接口的 API Key',
      retryable: false,
      engineId: 'openai-compatible',
    });
  }

  // 发起请求前校验接口地址（后台已先行校验，此处为适配器内的最后一道防线）
  assertAllowedEngineBaseUrl(engineConfig.baseUrl, 'openai-compatible');

  const endpoint = buildChatCompletionsUrl(engineConfig.baseUrl);
  const model = engineConfig.model.trim() || 'gpt-4o-mini';
  // 仅当当前接口 / 模型确实匹配到思考控制参数时，才视为本次请求附加了该参数
  const thinkingParams =
    engineConfig.disableThinking !== false ? buildDisableThinkingParams(endpoint, model) : {};
  const thinkingParamKeys = Object.keys(thinkingParams);

  const sendFetch = async (includeThinkingParams: boolean): Promise<Response> => {
    const bodyPayload: Record<string, unknown> = {
      model,
      temperature: 0.2,
      messages: [
        { role: 'system', content: systemContent },
        { role: 'user', content: userContent },
      ],
    };
    if (maxTokens !== undefined && maxTokens > 0) {
      bodyPayload.max_tokens = maxTokens;
    }
    if (includeThinkingParams) {
      Object.assign(bodyPayload, thinkingParams);
    }

    return fetchWithTimeout(
      endpoint,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(bodyPayload),
        signal,
      },
      timeoutMs,
    );
  };

  let response = await sendFetch(true);

  // 响应体只能读取一次：已读过的错误文本暂存于此，供下方组装错误信息时复用
  let readErrorText: string | null = null;

  // 已附加思考控制参数、但目标接口不识别该扩展字段（HTTP 400 / 422）时，剥离该参数透明重试一次
  if (
    !response.ok &&
    (response.status === 400 || response.status === 422) &&
    thinkingParamKeys.length > 0
  ) {
    readErrorText = await readResponseText(response, timeoutMs);
    if (isUnsupportedParamError(readErrorText, thinkingParamKeys)) {
      readErrorText = null;
      response = await sendFetch(false);
    }
  }

  if (!response.ok) {
    const detail = extractApiErrorMessage(
      readErrorText ?? (await readResponseText(response, timeoutMs)),
    );

    if (response.status === 401 || response.status === 403) {
      throw new TranslatorError({
        code: 'AUTH_ERROR',
        status: response.status,
        message: `API Key 鉴权失败（HTTP ${response.status}）${detail ? `：${detail}` : ''}`,
        retryable: false,
        engineId: 'openai-compatible',
      });
    }

    if (response.status === 429) {
      const retryAfterMs = parseRetryAfterMs(response.headers.get('Retry-After')) ?? 15_000;
      throw new TranslatorError({
        code: 'RATE_LIMITED',
        status: 429,
        message: `接口触发限流（HTTP 429），请在 ${Math.ceil(retryAfterMs / 1000)} 秒后重试${detail ? `：${detail}` : ''}`,
        retryable: true,
        retryAfterMs,
        engineId: 'openai-compatible',
      });
    }

    const isServerError = response.status >= 500;
    throw new TranslatorError({
      code: isServerError ? 'NETWORK_ERROR' : 'INVALID_RESPONSE',
      status: response.status,
      message: `翻译接口返回异常（HTTP ${response.status}）${detail ? `：${detail}` : ''}`,
      retryable: isServerError,
      engineId: 'openai-compatible',
    });
  }

  let data: OpenAIChatResponse;
  try {
    data = (await readResponseBody(response, 'json', timeoutMs)) as OpenAIChatResponse;
  } catch (err) {
    // 读取超时按 TIMEOUT（可重试）向上传递，其余情况视为无法解析的响应
    if (err instanceof TranslatorError) throw err;
    throw new TranslatorError({
      code: 'INVALID_RESPONSE',
      message: '翻译接口返回了无法解析的 JSON 数据',
      retryable: false,
      engineId: 'openai-compatible',
    });
  }

  const rawContent = data.choices?.[0]?.message?.content?.trim() ?? '';
  const content = stripInlineThinkTags(rawContent);
  if (!content) {
    throw new TranslatorError({
      code: 'INVALID_RESPONSE',
      message: '翻译接口未返回有效译文内容',
      retryable: false,
      engineId: 'openai-compatible',
    });
  }

  // 输出达到 max_tokens 被截断：译文不完整，不能当作成功结果，否则半截译文还会写入缓存
  if (data.choices?.[0]?.finish_reason === 'length') {
    throw new TranslatorError({
      code: 'INVALID_RESPONSE',
      message: '译文超出单次输出长度上限被截断，请缩短文本后重试',
      retryable: false,
      engineId: 'openai-compatible',
    });
  }

  // 解析接口返回的真实 usage；若个别非标接口未返回，按字符数轻量估算兜底
  const rawUsage = data.usage;
  const estPrompt = Math.ceil((systemContent.length + userContent.length) / 3);
  const estCompletion = Math.ceil(content.length / 2);
  const promptTokens =
    typeof rawUsage?.prompt_tokens === 'number' && rawUsage.prompt_tokens >= 0
      ? rawUsage.prompt_tokens
      : estPrompt;
  const completionTokens =
    typeof rawUsage?.completion_tokens === 'number' && rawUsage.completion_tokens >= 0
      ? rawUsage.completion_tokens
      : estCompletion;
  const totalTokens =
    typeof rawUsage?.total_tokens === 'number' && rawUsage.total_tokens >= 0
      ? rawUsage.total_tokens
      : promptTokens + completionTokens;
  const cachedPromptTokens =
    typeof rawUsage?.prompt_cache_hit_tokens === 'number'
      ? rawUsage.prompt_cache_hit_tokens
      : typeof rawUsage?.prompt_tokens_details?.cached_tokens === 'number'
        ? rawUsage.prompt_tokens_details.cached_tokens
        : 0;

  return {
    content,
    usage: {
      promptTokens,
      completionTokens,
      totalTokens,
      cachedPromptTokens,
    },
  };
}

export const openaiCompatibleAdapter: TranslatorAdapter = {
  id: 'openai-compatible',
  name: 'OpenAI 兼容接口（BYOK）',
  requiresApiKey: true,

  async translate(params: TranslateRequestParams) {
    const { text, sourceLang, targetLang, engineConfig, glossary, signal } = params;
    const trimmed = text.trim();
    if (!trimmed) {
      throw new TranslatorError({
        code: 'EMPTY_TEXT',
        message: '待翻译文本不能为空',
        retryable: false,
        engineId: 'openai-compatible',
      });
    }

    // 保持 system 提示词绝对固定，最大化命中服务商 Prefix Prompt Cache（如 DeepSeek/OpenAI 折扣）
    const basePrompt = engineConfig.systemPrompt.trim() || DEFAULT_SYSTEM_PROMPT;
    const glossaryHint = buildGlossaryPromptHint(trimmed, glossary);
    const sourceHint =
      sourceLang === 'auto' ? '' : `（源语言：${getLanguageLabel(sourceLang)}）`;
    const targetLabel = getLanguageLabel(targetLang);
    // 上限 4096：中文长段译成其他语言时 2048 不够，会把译文截断
    const maxTokens = Math.min(4096, Math.max(256, Math.ceil(trimmed.length * 2.2)));

    const { content, usage } = await requestOpenAIChat({
      engineConfig,
      systemContent: basePrompt,
      userContent: `译为${targetLabel}${sourceHint}，仅输出译文${glossaryHint}\n\n${trimmed}`,
      maxTokens,
      signal,
    });

    return {
      translatedText: content,
      usage,
    };
  },

  /**
   * 批量合并翻译：
   * - system 提示词固定不变，吃满 Prefix Prompt Cache 折扣
   * - 使用紧凑 JSON 字符串数组 ["..."] 省去对象键名 Token 开销
   * - 动态限制 max_tokens，防止异常复读烧额度
   */
  async translateBatch(params: TranslateBatchRequestParams) {
    const { items, sourceLang, targetLang, engineConfig, glossary, signal } = params;
    if (items.length === 0) return { translations: {} };

    const combinedText = items.map((it) => it.text).join('\n');
    const basePrompt = engineConfig.systemPrompt.trim() || DEFAULT_SYSTEM_PROMPT;
    const glossaryHint = buildGlossaryPromptHint(combinedText, glossary);
    const sourceHint =
      sourceLang === 'auto' ? '' : `（源语言：${getLanguageLabel(sourceLang)}）`;
    const targetLabel = getLanguageLabel(targetLang);

    const inputArray = items.map((it) => it.text);
    const serializedInput = JSON.stringify(inputArray);
    const maxTokens = Math.min(4096, Math.max(512, Math.ceil(combinedText.length * 2.2)));

    const fixedSystemContent = `${basePrompt}\n批量模式：输入为 JSON 字符串数组，请严格输出等长 JSON 字符串数组，顺序一一对应，不要输出任何额外解释。`;
    const userContent = `将以下 JSON 数组每项译为${targetLabel}${sourceHint}，仅返回等长 JSON 数组${glossaryHint}\n\n${serializedInput}`;

    const { content: raw, usage } = await requestOpenAIChat({
      engineConfig,
      systemContent: fixedSystemContent,
      userContent,
      maxTokens,
      signal,
      timeoutMs: 35_000,
    });

    let parsed: unknown;
    try {
      parsed = JSON.parse(stripMarkdownCodeFence(raw));
    } catch {
      throw new TranslatorError({
        code: 'INVALID_RESPONSE',
        message: '批量翻译返回结果非标准 JSON，将自动回退逐条翻译',
        retryable: false,
        engineId: 'openai-compatible',
      });
    }

    if (!Array.isArray(parsed) || parsed.length !== items.length) {
      throw new TranslatorError({
        code: 'INVALID_RESPONSE',
        message: '批量翻译返回数组长度不匹配，将自动回退逐条翻译',
        retryable: false,
        engineId: 'openai-compatible',
      });
    }

    const result: Record<string, string> = {};
    items.forEach((item, idx) => {
      const val = parsed[idx];
      if (typeof val === 'string' && val.trim().length > 0) {
        result[item.id] = val.trim();
      }
    });

    if (Object.keys(result).length === 0) {
      throw new TranslatorError({
        code: 'INVALID_RESPONSE',
        message: '批量翻译未解析出有效译文',
        retryable: false,
        engineId: 'openai-compatible',
      });
    }

    return {
      translations: result,
      usage,
    };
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
