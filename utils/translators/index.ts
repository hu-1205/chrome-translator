/**
 * 翻译引擎注册表与适配器获取工厂
 */

import type { EngineId, TranslatorAdapter } from '../types';
import { baiduTranslatorAdapter } from './baidu';
import { chromeBuiltinAdapter } from './chrome-builtin';
import { deeplAdapter } from './deepl';
import { mockTranslatorAdapter } from './mock';
import { openaiCompatibleAdapter } from './openai-compatible';

const ADAPTER_REGISTRY: Record<EngineId, TranslatorAdapter> = {
  mock: mockTranslatorAdapter,
  'openai-compatible': openaiCompatibleAdapter,
  baidu: baiduTranslatorAdapter,
  'chrome-builtin': chromeBuiltinAdapter,
  deepl: deeplAdapter,
};

export function getTranslatorAdapter(engineId: EngineId): TranslatorAdapter {
  return ADAPTER_REGISTRY[engineId] ?? mockTranslatorAdapter;
}
