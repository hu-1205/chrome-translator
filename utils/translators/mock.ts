/**
 * 内置 Mock 翻译适配器：零配置即可跑通划词与整页翻译全链路
 */

import type { EngineConfig, TranslateRequestParams, TranslatorAdapter } from '../types';
import { TranslatorError } from './base';

export const mockTranslatorAdapter: TranslatorAdapter = {
  id: 'mock',
  name: '内置 Mock 引擎（零配置调试）',
  requiresApiKey: false,

  async translate(params: TranslateRequestParams) {
    const trimmed = params.text.trim();
    if (!trimmed) {
      throw new TranslatorError({
        code: 'EMPTY_TEXT',
        message: '待翻译文本不能为空',
        retryable: false,
        engineId: 'mock',
      });
    }

    // 轻微延迟以模拟真实异步链路与加载态
    await new Promise((resolve) => setTimeout(resolve, 120));

    let result = trimmed;
    if (params.glossary && params.glossary.length > 0) {
      for (const item of params.glossary) {
        if (!item.source.trim()) continue;
        const escaped = item.source.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const regex = new RegExp(escaped, item.caseSensitive ? 'g' : 'gi');
        result = result.replace(regex, item.target);
      }
    }

    return {
      translatedText: `[Mock -> ${params.targetLang}] ${result}`,
      detectedSourceLang: params.sourceLang === 'auto' ? 'en' : params.sourceLang,
    };
  },

  async testConnection(_config: EngineConfig) {
    const res = await this.translate({
      text: 'Hello, world!',
      sourceLang: 'en',
      targetLang: 'zh-CN',
      engineConfig: _config,
    });
    return { sampleOutput: res.translatedText };
  },
};
