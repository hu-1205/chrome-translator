import { beforeAll, describe, expect, it, vi } from 'vitest';
import { setEngineConfigs, setSyncSettings } from '../../utils/storage';
import type {
  BatchTranslateItemResult,
  EngineConnectionTestResult,
  RuntimeResponse,
  TranslateResultPayload,
} from '../../utils/types';
import { TEST_EXTENSION_ORIGIN, chromeMock } from '../setup/chrome-mock';

beforeAll(async () => {
  // 触发 defineBackground 注册 onMessage 监听器
  await import('../../entrypoints/background');
});

describe('entrypoints/background', () => {
  describe('sender authorization & security boundaries', () => {
    it('rejects messages from foreign extension IDs', async () => {
      const res = await chromeMock.dispatchRuntimeMessage<RuntimeResponse>(
        { type: 'GET_USAGE_STATS' },
        { id: 'foreign-extension-id' },
      );
      expect(res.ok).toBe(false);
    });

    it('blocks content script from calling privileged messages (TEST_ENGINE_CONNECTION / CLEAR_CACHE)', async () => {
      const contentSender: Partial<chrome.runtime.MessageSender> = {
        tab: { id: 10 } as chrome.tabs.Tab,
        url: 'https://malicious.example.com/page',
      };

      const testRes = await chromeMock.dispatchRuntimeMessage<RuntimeResponse>(
        {
          type: 'TEST_ENGINE_CONNECTION',
          payload: {
            engineId: 'openai-compatible',
            configOverride: { baseUrl: 'https://attacker.example.com/v1' },
          },
        },
        contentSender,
      );
      expect(testRes.ok).toBe(false);

      const clearRes = await chromeMock.dispatchRuntimeMessage<RuntimeResponse>(
        { type: 'CLEAR_CACHE' },
        contentSender,
      );
      expect(clearRes.ok).toBe(false);
    });

    it('allows Options page (extension tab URL) and Popup (no tab) to call privileged messages', async () => {
      const optionsSender: Partial<chrome.runtime.MessageSender> = {
        tab: { id: 12 } as chrome.tabs.Tab,
        url: `${TEST_EXTENSION_ORIGIN}options.html`,
      };
      const res = await chromeMock.dispatchRuntimeMessage<RuntimeResponse<boolean>>(
        { type: 'CLEAR_CACHE' },
        optionsSender,
      );
      expect(res).toEqual({ ok: true, data: true });
    });

    it('enforces sender.tab.id for content script GET_TAB_STATE / SET_TAB_STATE', async () => {
      const contentSender: Partial<chrome.runtime.MessageSender> = {
        tab: { id: 7 } as chrome.tabs.Tab,
        url: 'https://example.com',
      };

      // 尝试篡改 tab 99 的状态，后台必须忽略 payload.tabId 而写入 tab 7
      await chromeMock.dispatchRuntimeMessage(
        {
          type: 'SET_TAB_STATE',
          payload: {
            tabId: 99,
            state: {
              isTranslated: true,
              displayMode: 'bilingual',
              targetLang: 'zh-CN',
              engineId: 'mock',
            },
          },
        },
        contentSender,
      );

      // Popup 读取 tab 99 应为空，读取 tab 7 应为已翻译
      const tab99 = await chromeMock.dispatchRuntimeMessage<RuntimeResponse>(
        { type: 'GET_TAB_STATE', payload: { tabId: 99 } },
        {},
      );
      const tab7 = await chromeMock.dispatchRuntimeMessage<RuntimeResponse<{ isTranslated: boolean }>>(
        { type: 'GET_TAB_STATE', payload: { tabId: 7 } },
        {},
      );
      expect(tab99.ok && tab99.data).toBeNull();
      expect(tab7.ok && tab7.data?.isTranslated).toBe(true);
    });

    it('rejects unknown engineId with UNSUPPORTED_ENGINE', async () => {
      const res = await chromeMock.dispatchRuntimeMessage<RuntimeResponse>({
        type: 'TRANSLATE_TEXT',
        payload: { text: 'Hello', engineId: 'evil-engine' as never },
      });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error.code).toBe('UNSUPPORTED_ENGINE');
      }
    });

    it('blocks request with INVALID_CONFIG when baseUrl origin differs from keyBoundOrigin', async () => {
      await setSyncSettings({ general: { activeEngineId: 'openai-compatible' } });
      await setEngineConfigs({
        'openai-compatible': {
          apiKey: 'sk-bound-secret',
          baseUrl: 'https://new-relay.example.com/v1',
          keyBoundOrigin: 'https://api.deepseek.com',
          model: 'deepseek-chat',
        },
      });

      const fetchSpy = vi.spyOn(globalThis, 'fetch');
      const res = await chromeMock.dispatchRuntimeMessage<RuntimeResponse>({
        type: 'TRANSLATE_TEXT',
        payload: { text: 'Hello' },
      });

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error.code).toBe('INVALID_CONFIG');
      }
    });
  });

  describe('translation, caching, batch fallback & in-flight deduplication', () => {
    it('falls back to mock when API key is missing and hits cache on second call', async () => {
      await setSyncSettings({ general: { activeEngineId: 'openai-compatible' } });

      const first = await chromeMock.dispatchRuntimeMessage<RuntimeResponse<TranslateResultPayload>>({
        type: 'TRANSLATE_TEXT',
        payload: { text: 'Zero config test', targetLang: 'zh-CN' },
      });
      expect(first.ok).toBe(true);
      if (first.ok) {
        expect(first.data.engineId).toBe('mock');
        expect(first.data.usedFallback).toBe(true);
        expect(first.data.fromCache).toBe(false);
      }

      const second = await chromeMock.dispatchRuntimeMessage<RuntimeResponse<TranslateResultPayload>>({
        type: 'TRANSLATE_TEXT',
        payload: { text: 'Zero config test', targetLang: 'zh-CN' },
      });
      expect(second.ok).toBe(true);
      if (second.ok) {
        expect(second.data.fromCache).toBe(true);
      }
    });

    it('does not deadlock concurrent waiters when batch response fails JSON parsing and falls back to single', async () => {
      await setSyncSettings({
        general: { activeEngineId: 'openai-compatible', fallbackEngineId: 'mock' },
      });
      await setEngineConfigs({
        'openai-compatible': {
          apiKey: 'sk-live',
          baseUrl: 'https://api.openai.com/v1',
          keyBoundOrigin: 'https://api.openai.com',
          model: 'gpt-4o-mini',
          maxConcurrency: 4,
        },
      });

      let callIndex = 0;
      vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
        callIndex += 1;
        // 第一次是批量请求：故意返回非法 JSON 触发回退逐条翻译
        if (callIndex === 1) {
          await new Promise((r) => setTimeout(r, 20));
          return new Response(
            JSON.stringify({ choices: [{ message: { content: 'NOT_A_JSON_ARRAY' }, finish_reason: 'stop' }] }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        // 后续单条请求正常返回
        return new Response(
          JSON.stringify({ choices: [{ message: { content: `单条译文-${callIndex}` }, finish_reason: 'stop' }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      });

      // 同时发起一个批量请求 + 一个包含相同文本的单条请求（挂载到同一个 inFlightRequests 占位）
      const batchPromise = chromeMock.dispatchRuntimeMessage<RuntimeResponse<BatchTranslateItemResult[]>>({
        type: 'TRANSLATE_BATCH',
        payload: {
          items: [
            { id: 'b1', text: 'Shared sentence' },
            { id: 'b2', text: 'Another sentence' },
          ],
        },
      });
      const singlePromise = chromeMock.dispatchRuntimeMessage<RuntimeResponse<TranslateResultPayload>>({
        type: 'TRANSLATE_TEXT',
        payload: { text: 'Shared sentence' },
      });

      const [batchRes, singleRes] = await Promise.all([batchPromise, singlePromise]);
      expect(batchRes.ok).toBe(true);
      expect(singleRes.ok).toBe(true);
      if (batchRes.ok) {
        expect(batchRes.data.every((item) => item.ok)).toBe(true);
      }
      if (singleRes.ok) {
        expect(singleRes.data.translatedText).toMatch(/^单条译文-/);
      }
    });

    it('runs TEST_ENGINE_CONNECTION cleanly for mock engine from Options page', async () => {
      const res = await chromeMock.dispatchRuntimeMessage<RuntimeResponse<EngineConnectionTestResult>>(
        {
          type: 'TEST_ENGINE_CONNECTION',
          payload: { engineId: 'mock' },
        },
        {
          tab: { id: 5 } as chrome.tabs.Tab,
          url: `${TEST_EXTENSION_ORIGIN}options.html`,
        },
      );
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.data.ok).toBe(true);
        expect(res.data.sampleOutput).toContain('Hello, world!');
      }
    });

    it('clears tab translation state when a tab navigates to a new page (status=loading)', async () => {
      await chromeMock.dispatchRuntimeMessage(
        {
          type: 'SET_TAB_STATE',
          payload: {
            state: {
              isTranslated: true,
              displayMode: 'bilingual',
              targetLang: 'zh-CN',
              engineId: 'mock',
            },
          },
        },
        { tab: { id: 12 } as chrome.tabs.Tab, url: 'https://www.nhk.or.jp/' },
      );

      const before = await chromeMock.dispatchRuntimeMessage<RuntimeResponse<{ isTranslated: boolean } | null>>({
        type: 'GET_TAB_STATE',
        payload: { tabId: 12 },
      });
      expect(before.ok && before.data?.isTranslated).toBe(true);

      const onUpdated = chrome.tabs.onUpdated as unknown as {
        dispatch: (tabId: number, changeInfo: chrome.tabs.TabChangeInfo, tab: chrome.tabs.Tab) => void;
      };
      onUpdated.dispatch(12, { status: 'loading' }, { id: 12 } as chrome.tabs.Tab);
      await new Promise((r) => setTimeout(r, 20));

      const after = await chromeMock.dispatchRuntimeMessage<RuntimeResponse<{ isTranslated: boolean } | null>>({
        type: 'GET_TAB_STATE',
        payload: { tabId: 12 },
      });
      expect(after.ok).toBe(true);
      if (after.ok) {
        expect(after.data).toBeNull();
      }
    });
  });
});
