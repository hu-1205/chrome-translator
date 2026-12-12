import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_ENGINE_CONFIGS } from '../../utils/storage';
import { isKnownEngineId } from '../../utils/translators';
import { baiduTranslatorAdapter, md5Utf8 } from '../../utils/translators/baidu';
import {
  TranslatorError,
  assertAllowedEngineBaseUrl,
  isAllowedEngineBaseUrl,
  parseRetryAfterMs,
} from '../../utils/translators/base';
import { mockTranslatorAdapter } from '../../utils/translators/mock';
import { openaiCompatibleAdapter } from '../../utils/translators/openai-compatible';

function jsonResponse(body: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

describe('utils/translators', () => {
  describe('base security & registry helpers', () => {
    it('validates allowed engine baseUrls strictly', () => {
      expect(isAllowedEngineBaseUrl('')).toBe(true);
      expect(isAllowedEngineBaseUrl('https://api.openai.com/v1')).toBe(true);
      expect(isAllowedEngineBaseUrl('http://localhost:11434/v1')).toBe(true);
      expect(isAllowedEngineBaseUrl('http://127.0.0.1:11434/v1')).toBe(true);
      expect(isAllowedEngineBaseUrl('http://evil.example.com/v1')).toBe(false);
      expect(isAllowedEngineBaseUrl('file:///etc/passwd')).toBe(false);
      expect(isAllowedEngineBaseUrl('javascript:alert(1)')).toBe(false);
      expect(() => assertAllowedEngineBaseUrl('http://192.168.1.5/v1')).toThrow(TranslatorError);
    });

    it('checks known engine IDs safely against prototype keys', () => {
      expect(isKnownEngineId('mock')).toBe(true);
      expect(isKnownEngineId('openai-compatible')).toBe(true);
      expect(isKnownEngineId('baidu')).toBe(true);
      expect(isKnownEngineId('constructor')).toBe(false);
      expect(isKnownEngineId('__proto__')).toBe(false);
      expect(isKnownEngineId('unknown-engine')).toBe(false);
    });

    it('parses Retry-After numeric seconds header', () => {
      expect(parseRetryAfterMs('5')).toBe(5000);
      expect(parseRetryAfterMs('999')).toBe(120_000);
      expect(parseRetryAfterMs(null)).toBeUndefined();
    });
  });

  describe('mockTranslatorAdapter', () => {
    it('translates text and applies glossary entries', async () => {
      const res = await mockTranslatorAdapter.translate({
        text: 'Use Service Worker and cache',
        sourceLang: 'en',
        targetLang: 'zh-CN',
        engineConfig: DEFAULT_ENGINE_CONFIGS.mock,
        glossary: [
          { id: '1', source: 'Service Worker', target: '服务工作线程', caseSensitive: true },
        ],
      });
      expect(res.translatedText).toBe('[Mock -> zh-CN] Use 服务工作线程 and cache');
    });

    it('throws EMPTY_TEXT on blank input', async () => {
      await expect(
        mockTranslatorAdapter.translate({
          text: '   ',
          sourceLang: 'auto',
          targetLang: 'zh-CN',
          engineConfig: DEFAULT_ENGINE_CONFIGS.mock,
        }),
      ).rejects.toMatchObject({ code: 'EMPTY_TEXT' });
    });
  });

  describe('openaiCompatibleAdapter', () => {
    it('injects DeepSeek thinking disable param and strips <think> tags', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        jsonResponse({
          choices: [
            {
              message: { content: '<think>reasoning...</think>\n你好，世界！' },
              finish_reason: 'stop',
            },
          ],
          usage: {
            prompt_tokens: 40,
            completion_tokens: 10,
            total_tokens: 50,
            prompt_cache_hit_tokens: 30,
          },
        }),
      );

      const res = await openaiCompatibleAdapter.translate({
        text: 'Hello, world!',
        sourceLang: 'en',
        targetLang: 'zh-CN',
        engineConfig: {
          ...DEFAULT_ENGINE_CONFIGS['openai-compatible'],
          apiKey: 'sk-test',
          baseUrl: 'https://api.deepseek.com/v1',
          model: 'deepseek-chat',
          disableThinking: true,
        },
      });

      expect(res.translatedText).toBe('你好，世界！');
      expect(res.usage).toEqual({
        promptTokens: 40,
        completionTokens: 10,
        totalTokens: 50,
        cachedPromptTokens: 30,
      });

      const sentBody = JSON.parse(String(fetchSpy.mock.calls[0]?.[1]?.body));
      expect(sentBody.thinking).toEqual({ type: 'disabled' });
    });

    it('retries without thinking param on HTTP 422 extra_forbidden', async () => {
      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(
          jsonResponse({ error: { message: 'extra_forbidden: enable_thinking' } }, 422),
        )
        .mockResolvedValueOnce(
          jsonResponse({
            choices: [{ message: { content: '翻译成功' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          }),
        );

      const res = await openaiCompatibleAdapter.translate({
        text: 'Success',
        sourceLang: 'en',
        targetLang: 'zh-CN',
        engineConfig: {
          ...DEFAULT_ENGINE_CONFIGS['openai-compatible'],
          apiKey: 'sk-relay',
          baseUrl: 'https://relay.example.com/v1',
          model: 'qwen3-8b',
          disableThinking: true,
        },
      });

      expect(res.translatedText).toBe('翻译成功');
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      const firstBody = JSON.parse(String(fetchSpy.mock.calls[0]?.[1]?.body));
      const secondBody = JSON.parse(String(fetchSpy.mock.calls[1]?.[1]?.body));
      expect(firstBody.enable_thinking).toBe(false);
      expect(secondBody.enable_thinking).toBeUndefined();
    });

    it('does NOT double-fire on OpenAI gpt-4o-mini HTTP 400 when no thinking params were sent', async () => {
      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(
          jsonResponse({ error: { message: 'invalid_request_error: bad input' } }, 400),
        );

      await expect(
        openaiCompatibleAdapter.translate({
          text: 'Hello',
          sourceLang: 'en',
          targetLang: 'zh-CN',
          engineConfig: {
            ...DEFAULT_ENGINE_CONFIGS['openai-compatible'],
            apiKey: 'sk-openai',
            baseUrl: 'https://api.openai.com/v1',
            model: 'gpt-4o-mini',
            disableThinking: true,
          },
        }),
      ).rejects.toMatchObject({ code: 'INVALID_RESPONSE', status: 400 });

      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it('preserves non-JSON HTTP 502 error body details', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response('<html>Bad Gateway 502</html>', { status: 502 }),
      );

      await expect(
        openaiCompatibleAdapter.translate({
          text: 'Hello',
          sourceLang: 'en',
          targetLang: 'zh-CN',
          engineConfig: {
            ...DEFAULT_ENGINE_CONFIGS['openai-compatible'],
            apiKey: 'sk-test',
            baseUrl: 'https://api.openai.com/v1',
            model: 'gpt-4o-mini',
          },
        }),
      ).rejects.toThrow(/Bad Gateway 502/);
    });

    it('rejects truncated output when finish_reason is length', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        jsonResponse({
          choices: [{ message: { content: '半截译文' }, finish_reason: 'length' }],
        }),
      );

      await expect(
        openaiCompatibleAdapter.translate({
          text: 'Long paragraph',
          sourceLang: 'en',
          targetLang: 'zh-CN',
          engineConfig: {
            ...DEFAULT_ENGINE_CONFIGS['openai-compatible'],
            apiKey: 'sk-test',
          },
        }),
      ).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
    });

    it('parses translateBatch JSON array even when wrapped in markdown fences', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        jsonResponse({
          choices: [
            {
              message: { content: '```json\n["你好", "世界"]\n```' },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
        }),
      );

      const res = await openaiCompatibleAdapter.translateBatch!({
        items: [
          { id: 'a', text: 'Hello' },
          { id: 'b', text: 'World' },
        ],
        sourceLang: 'en',
        targetLang: 'zh-CN',
        engineConfig: {
          ...DEFAULT_ENGINE_CONFIGS['openai-compatible'],
          apiKey: 'sk-test',
        },
      });

      expect(res.translations).toEqual({ a: '你好', b: '世界' });
    });
  });

  describe('baiduTranslatorAdapter', () => {
    it('computes standard RFC 1321 MD5 hashes accurately', () => {
      expect(md5Utf8('')).toBe('d41d8cd98f00b204e9800998ecf8427e');
      expect(md5Utf8('abc')).toBe('900150983cd24fb0d6963f7d28e17f72');
      expect(md5Utf8('message digest')).toBe('f96b697d7cb7938d525a2f31aaf161d0');
    });

    it('maps Baidu 54003 error code to retryable RATE_LIMITED', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        jsonResponse({ error_code: '54003', error_msg: 'Invalid Access Limit' }),
      );

      await expect(
        baiduTranslatorAdapter.translate({
          text: 'Hello',
          sourceLang: 'en',
          targetLang: 'zh-CN',
          engineConfig: {
            ...DEFAULT_ENGINE_CONFIGS.baidu,
            appId: '20240001',
            apiKey: 'secret-key',
          },
        }),
      ).rejects.toMatchObject({ code: 'RATE_LIMITED', retryable: true });
    });

    it('translates multiple items in translateBatch and maps HTTP 429 to RATE_LIMITED', async () => {
      vi.spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(
          jsonResponse({
            from: 'en',
            to: 'zh',
            trans_result: [
              { src: 'Hello', dst: '你好' },
              { src: 'World', dst: '世界' },
            ],
          }),
        )
        .mockResolvedValueOnce(new Response('Too Many Requests', { status: 429 }));

      const cfg = {
        ...DEFAULT_ENGINE_CONFIGS.baidu,
        appId: '20240001',
        apiKey: 'secret-key',
      };

      const okRes = await baiduTranslatorAdapter.translateBatch!({
        items: [
          { id: '1', text: 'Hello' },
          { id: '2', text: 'World' },
        ],
        sourceLang: 'en',
        targetLang: 'zh-CN',
        engineConfig: cfg,
      });
      expect(okRes.translations).toEqual({ '1': '你好', '2': '世界' });

      await expect(
        baiduTranslatorAdapter.translateBatch!({
          items: [
            { id: '1', text: 'Hello' },
            { id: '2', text: 'World' },
          ],
          sourceLang: 'en',
          targetLang: 'zh-CN',
          engineConfig: cfg,
        }),
      ).rejects.toMatchObject({ code: 'RATE_LIMITED', status: 429 });
    });
  });
});
