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

/**
 * 判断是否为注册表内的合法引擎 ID。
 * 消息负载与存储中的值都可能被篡改，且对象原型上的键（如 constructor）不能被当成引擎，使用前需校验
 */
export function isKnownEngineId(engineId: unknown): engineId is EngineId {
  return (
    typeof engineId === 'string' && Object.prototype.hasOwnProperty.call(ADAPTER_REGISTRY, engineId)
  );
}
