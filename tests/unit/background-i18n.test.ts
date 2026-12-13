import { beforeAll, describe, expect, it, vi } from 'vitest';
import { setEngineConfigs, setSyncSettings } from '../../utils/storage';
import type {
  BatchTranslateItemResult,
  RuntimeResponse,
  TranslateResultPayload,
} from '../../utils/types';
import { chromeMock } from '../setup/chrome-mock';

type BackgroundStorageListener = (
  changes: Record<string, chrome.storage.StorageChange>,
  areaName: 'sync' | 'local' | 'session',
) => void;

let backgroundStorageListener: BackgroundStorageListener | undefined;

beforeAll(async () => {
  // 触发 defineBackground 注册各类监听器
  await import('../../entrypoints/background');
  // 每个用例前 reset() 会清空监听器集合，这里先留下后台注册的 storage.onChanged 监听器引用
  backgroundStorageListener = [...chromeMock.storageChangeListeners][0];
});

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
const unauthorizedResponse = () => jsonResponse({ error: { message: 'invalid api key' } }, 401);
const baiduResponse = (query: string) =>
  jsonResponse({
    from: 'en',
    to: 'zh',
    trans_result: query.split('\n').map((src) => ({ src, dst: `百度译:${src}` })),
  });
const contentSender = { tab: { id: 7 } as chrome.tabs.Tab, url: 'https://page.example.com/article' };

/**
 * 运行时生成的占位值：只用于通过“已配置凭证”的判断，不对应任何真实接口，
 * 所有请求都由 fetch 桩就地应答，不会发往外部
 */
const makePlaceholder = (prefix: string) =>
  `${prefix}-${Math.random().toString(36).slice(2, 10)}`;
const OPENAI_CONFIG = {
  apiKey: makePlaceholder('test-only'),
  baseUrl: 'https://api.openai.com/v1',
  model: 'gpt-4o-mini',
  maxConcurrency: 2,
};
const BAIDU_CONFIG = {
  appId: makePlaceholder('test-app'),
  apiKey: makePlaceholder('test-only'),
  baseUrl: 'https://fanyi-api.baidu.com/api/trans/vip/translate',
  model: 'baidu-general',
  maxConcurrency: 1,
};

async function translateBatch(items: Array<{ id: string; text: string }>) {
  return chromeMock.dispatchRuntimeMessage<RuntimeResponse<BatchTranslateItemResult[]>>({
    type: 'TRANSLATE_BATCH',
    payload: { items },
  }, contentSender);
}

describe('用户可见文案随界面语言（后台）', () => {
  it('整页批量里逐条失败的错误文案按界面语言输出', async () => {
    await setSyncSettings({ general: { activeEngineId: 'openai-compatible', uiLanguage: 'en' } });
    await setEngineConfigs({ 'openai-compatible': OPENAI_CONFIG });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => unauthorizedResponse());

    const en = await translateBatch([
      { id: 'a', text: 'Alpha block' },
      { id: 'b', text: 'Beta block' },
    ]);
    expect(en.ok).toBe(true);
    if (en.ok) {
      expect(en.data.map((item) => item.ok)).toEqual([false, false]);
      expect(en.data[0]?.error?.code).toBe('AUTH_ERROR');
      // 英文界面下不应再出现适配器的中文原文
      expect(en.data[0]?.error?.message).toBe(
        'Authentication failed (HTTP 401). Please check your API key / APP ID.',
      );
    }
  });

  it('中文界面保留适配器给出的具体原因', async () => {
    await setSyncSettings({ general: { activeEngineId: 'openai-compatible', uiLanguage: 'zh-CN' } });
    await setEngineConfigs({ 'openai-compatible': OPENAI_CONFIG });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => unauthorizedResponse());

    const zh = await translateBatch([
      { id: 'a', text: 'Alpha block' },
      { id: 'b', text: 'Beta block' },
    ]);
    expect(zh.ok).toBe(true);
    if (zh.ok) {
      expect(zh.data[0]?.error?.message).toMatch(/鉴权失败（HTTP 401）：invalid api key/);
    }
  });

  it('未配置 Key 自动改用 Mock 的提示：单条与批量路径使用同一套文案', async () => {
    await setSyncSettings({ general: { activeEngineId: 'openai-compatible', uiLanguage: 'en' } });
    await setEngineConfigs({ 'openai-compatible': { ...OPENAI_CONFIG, apiKey: '' } });

    const single = await chromeMock.dispatchRuntimeMessage<RuntimeResponse<TranslateResultPayload>>(
      { type: 'TRANSLATE_TEXT', payload: { text: 'No key configured' } },
      contentSender,
    );
    expect(single.ok && single.data.engineId).toBe('mock');
    expect(single.ok && single.data.fallbackReason).toBe(
      'OpenAI-Compatible (BYOK) API Key is not set; switched to built-in Mock engine.',
    );

    // 批量路径：第一次请求写入 Mock 缓存，第二次命中缓存时返回批量入口生成的提示
    const items = [
      { id: 'a', text: 'Batch without key one' },
      { id: 'b', text: 'Batch without key two' },
    ];
    await translateBatch(items);
    const cached = await translateBatch(items);
    expect(cached.ok && cached.data.every((item) => item.ok && item.data?.fromCache)).toBe(true);
    expect(cached.ok && cached.data[0]?.data?.fallbackReason).toBe(
      'OpenAI-Compatible (BYOK) API Key is not set; switched to built-in Mock engine.',
    );
  });

  it('百度未配置凭证时的中文提示保持不变', async () => {
    await setSyncSettings({ general: { activeEngineId: 'baidu', uiLanguage: 'zh-CN' } });
    await setEngineConfigs({ baidu: { ...BAIDU_CONFIG, appId: '', apiKey: '' } });

    const items = [
      { id: 'a', text: 'Baidu without credentials' },
      { id: 'b', text: 'Another block' },
    ];
    await translateBatch(items);
    const cached = await translateBatch(items);
    expect(cached.ok && cached.data[0]?.data?.fallbackReason).toBe(
      '百度翻译（开放平台 API） 未配置 APP ID 或密钥，已自动切换至内置 Mock 引擎',
    );
  });

  it('引擎降级提示：失败原因与引擎名一并本地化（单条与批量）', async () => {
    await setSyncSettings({
      general: { activeEngineId: 'openai-compatible', fallbackEngineId: 'baidu', uiLanguage: 'en' },
    });
    await setEngineConfigs({ 'openai-compatible': OPENAI_CONFIG, baidu: BAIDU_CONFIG });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (String(url).includes('fanyi-api.baidu.com')) {
        return baiduResponse(new URLSearchParams(String(init?.body)).get('q') ?? '');
      }
      return unauthorizedResponse();
    });

    const single = await chromeMock.dispatchRuntimeMessage<RuntimeResponse<TranslateResultPayload>>(
      { type: 'TRANSLATE_TEXT', payload: { text: 'Fallback probe' } },
      contentSender,
    );
    expect(single.ok && single.data.engineId).toBe('baidu');
    expect(single.ok && single.data.fallbackReason).toBe(
      'Primary engine failed (Authentication failed (HTTP 401). Please check your API key / APP ID.); switched to Baidu Translate API',
    );

    const batch = await translateBatch([
      { id: 'a', text: 'Fallback alpha' },
      { id: 'b', text: 'Fallback beta' },
    ]);
    expect(batch.ok && batch.data.every((item) => item.ok)).toBe(true);
    expect(batch.ok && batch.data[0]?.data?.fallbackReason).toBe(
      single.ok ? single.data.fallbackReason : '',
    );
  });

  it('中文界面的引擎降级提示保留具体原因', async () => {
    await setSyncSettings({
      general: { activeEngineId: 'openai-compatible', fallbackEngineId: 'baidu', uiLanguage: 'zh-CN' },
    });
    await setEngineConfigs({ 'openai-compatible': OPENAI_CONFIG, baidu: BAIDU_CONFIG });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (String(url).includes('fanyi-api.baidu.com')) {
        return baiduResponse(new URLSearchParams(String(init?.body)).get('q') ?? '');
      }
      return unauthorizedResponse();
    });

    const single = await chromeMock.dispatchRuntimeMessage<RuntimeResponse<TranslateResultPayload>>(
      { type: 'TRANSLATE_TEXT', payload: { text: 'Fallback probe' } },
      contentSender,
    );
    expect(single.ok && single.data.fallbackReason).toMatch(
      /^主引擎失败（API Key 鉴权失败（HTTP 401）：invalid api key），已降级至 百度翻译（开放平台 API）$/,
    );
  });

  it('界面语言变化时右键菜单随之刷新；语言未变化时不重复注册', async () => {
    expect(backgroundStorageListener).toBeTypeOf('function');
    vi.mocked(chrome.contextMenus.removeAll).mockClear();
    vi.mocked(chrome.contextMenus.create).mockClear();

    backgroundStorageListener?.(
      {
        general: { oldValue: { uiLanguage: 'zh-CN' }, newValue: { uiLanguage: 'en' } },
      },
      'sync',
    );
    await vi.waitFor(() => expect(chrome.contextMenus.create).toHaveBeenCalledTimes(2));
    const titles = vi
      .mocked(chrome.contextMenus.create)
      .mock.calls.map(([properties]) => (properties as chrome.contextMenus.CreateProperties).title);
    expect(titles).toEqual(['Translate selected text', 'Translate / Restore page']);

    vi.mocked(chrome.contextMenus.create).mockClear();
    backgroundStorageListener?.(
      {
        general: { oldValue: { uiLanguage: 'en', enabled: true }, newValue: { uiLanguage: 'en', enabled: false } },
      },
      'sync',
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(chrome.contextMenus.create).not.toHaveBeenCalled();
  });
});
