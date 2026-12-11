/**
 * DeepL 翻译引擎预留适配位（MVP 阶段提供标准接口与错误提示）
 */

import type { EngineConfig, TranslateRequestParams, TranslatorAdapter } from '../types';
import { TranslatorError } from './base';

export const deeplAdapter: TranslatorAdapter = {
  id: 'deepl',
  name: 'DeepL（预留适配位）',
  requiresApiKey: true,

  async translate(_params: TranslateRequestParams) {
    throw new TranslatorError({
      code: 'UNSUPPORTED_ENGINE',
      message: 'DeepL 适配器当前为预留扩展位，请先使用 OpenAI 兼容接口或内置 Mock 引擎',
      retryable: false,
      engineId: 'deepl',
    });
  },

  async testConnection(_config: EngineConfig) {
    throw new TranslatorError({
      code: 'UNSUPPORTED_ENGINE',
      message: 'DeepL 适配器当前为预留扩展位，暂不支持连通性测试',
      retryable: false,
      engineId: 'deepl',
    });
  },
};
