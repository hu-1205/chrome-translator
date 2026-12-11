/**
 * Chrome 内置翻译引擎预留适配位（Chrome Built-in Translator API）
 */

import type { EngineConfig, TranslateRequestParams, TranslatorAdapter } from '../types';
import { TranslatorError } from './base';

interface ChromeTranslatorInstance {
  translate(input: string): Promise<string>;
  destroy?: () => void;
}

interface ChromeTranslatorApi {
  availability?(options: {
    sourceLanguage: string;
    targetLanguage: string;
  }): Promise<string>;
  create(options: {
    sourceLanguage: string;
    targetLanguage: string;
  }): Promise<ChromeTranslatorInstance>;
}

function getGlobalTranslatorApi(): ChromeTranslatorApi | null {
  const g = globalThis as unknown as { Translator?: ChromeTranslatorApi };
  if (g.Translator && typeof g.Translator.create === 'function') {
    return g.Translator;
  }
  return null;
}

export const chromeBuiltinAdapter: TranslatorAdapter = {
  id: 'chrome-builtin',
  name: 'Chrome 内置翻译（实验性预留）',
  requiresApiKey: false,

  async translate(params: TranslateRequestParams) {
    const api = getGlobalTranslatorApi();
    if (!api) {
      throw new TranslatorError({
        code: 'UNSUPPORTED_ENGINE',
        message:
          '当前浏览器环境未启用 Chrome Built-in Translator API，请切换至其他翻译引擎',
        retryable: false,
        engineId: 'chrome-builtin',
      });
    }

    const sourceLanguage = params.sourceLang === 'auto' ? 'en' : params.sourceLang;
    const translator = await api.create({
      sourceLanguage,
      targetLanguage: params.targetLang,
    });
    try {
      const translatedText = await translator.translate(params.text);
      return {
        translatedText,
        detectedSourceLang: sourceLanguage,
      };
    } finally {
      translator.destroy?.();
    }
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
