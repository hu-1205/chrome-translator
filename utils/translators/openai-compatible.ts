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
  buildGlossaryPromptHint,
  fetchWithTimeout,
  getLanguageLabel,
  parseRetryAfterMs,
} from './base';

interface OpenAIChatChoice {
  message?: {
    content?: string | null;
  };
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

  const endpoint = buildChatCompletionsUrl(engineConfig.baseUrl);
  const model = engineConfig.model.trim() || 'gpt-4o-mini';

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

  const response = await fetchWithTimeout(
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

  if (!response.ok) {
    let detail = '';
    try {
      const errJson = (await response.json()) as OpenAIChatResponse;
      detail = errJson.error?.message ?? '';
    } catch {
      detail = await response.text().catch(() => '');
    }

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
    data = (await response.json()) as OpenAIChatResponse;
  } catch {
    throw new TranslatorError({
      code: 'INVALID_RESPONSE',
      message: '翻译接口返回了无法解析的 JSON 数据',
      retryable: false,
      engineId: 'openai-compatible',
    });
  }

  const content = data.choices?.[0]?.message?.content?.trim();
  if (!content) {
    throw new TranslatorError({
      code: 'INVALID_RESPONSE',
      message: '翻译接口未返回有效译文内容',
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
    const maxTokens = Math.min(2048, Math.max(256, Math.ceil(trimmed.length * 2.2)));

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
