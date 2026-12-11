/**
 * OpenAI-Compatible 通用翻译适配器（支持 OpenAI、DeepSeek、OpenRouter、本地 Ollama 等）
 */

import type { EngineConfig, TranslateRequestParams, TranslatorAdapter } from '../types';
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

interface OpenAIChatResponse {
  choices?: OpenAIChatChoice[];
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
    const basePrompt = engineConfig.systemPrompt.trim() || DEFAULT_SYSTEM_PROMPT;
    const glossaryHint = buildGlossaryPromptHint(trimmed, glossary);

    const sourceHint =
      sourceLang === 'auto'
        ? '自动识别源语言'
        : `源语言为 ${getLanguageLabel(sourceLang)} (${sourceLang})`;
    const targetLabel = `${getLanguageLabel(targetLang)} (${targetLang})`;

    const systemContent = `${basePrompt}${glossaryHint}`;
    const userContent = `请将以下内容翻译为 ${targetLabel}（${sourceHint}），仅返回译文：\n\n${trimmed}`;

    const response = await fetchWithTimeout(
      endpoint,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model,
          temperature: 0.2,
          messages: [
            { role: 'system', content: systemContent },
            { role: 'user', content: userContent },
          ],
        }),
        signal,
      },
      25_000,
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

    return {
      translatedText: content,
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
