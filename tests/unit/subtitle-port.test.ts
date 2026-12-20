/**
 * 视频字幕第 ② 步：background 的字幕批量翻译长连接（xht-subtitle-batch）
 *
 * 在同一个进程里把内容脚本这一端的端口接到 background 的 onConnect 监听器上，
 * 验证鉴权、真实中止（AbortSignal 一路传到引擎请求）、不读写共享缓存，以及原有 TRANSLATE_BATCH 行为不变
 */

import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getUsageStats, setEngineConfigs, setRateLimitUntil, setSyncSettings } from '../../utils/storage';
import { mockTranslatorAdapter } from '../../utils/translators/mock';
import { openaiCompatibleAdapter } from '../../utils/translators/openai-compatible';
import {
  PORT_SUBTITLE_BATCH,
  type BatchTranslateItemResult,
  type RuntimeResponse,
  type SubtitleBatchPortRequest,
  type SubtitleBatchPortResponse,
} from '../../utils/types';
import { MockPort, TEST_EXTENSION_ID, chromeMock } from '../setup/chrome-mock';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const flush = (): Promise<void> => sleep(0);

async function waitFor<T>(read: () => T | null | undefined, timeoutMs = 2000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value !== null && value !== undefined) return value;
    if (Date.now() > deadline) throw new Error('waitFor 等待超时');
    await sleep(5);
  }
}

/** 让 tag 在各用例间不重复：后台的飞行中请求表是模块级的 */
let tagCounter = 0;
const tag = (prefix: string): string => `${prefix}${(tagCounter += 1)}`;

beforeAll(async () => {
  // 触发 defineBackground 注册 onConnect / onMessage 监听器
  await import('../../entrypoints/background');
});

/** 以内容脚本身份建立端口，返回（内容脚本端, 后台端） */
function openPort(): { contentEnd: MockPort; backgroundEnd: MockPort } {
  const contentEnd = chrome.runtime.connect({ name: PORT_SUBTITLE_BATCH }) as unknown as MockPort;
  return { contentEnd, backgroundEnd: contentEnd.otherEnd! };
}

/** 取后台回给内容脚本的下一条消息 */
function nextMessage(backgroundEnd: MockPort, timeoutMs = 3000): Promise<SubtitleBatchPortResponse> {
  return waitFor(
    () => backgroundEnd.posted.shift() as SubtitleBatchPortResponse | undefined,
    timeoutMs,
  );
}

const translateRequest = (
  requestId: string,
  texts: string[],
  extra: Partial<Extract<SubtitleBatchPortRequest, { type: 'TRANSLATE' }>> = {},
): SubtitleBatchPortRequest => ({
  type: 'TRANSLATE',
  requestId,
  items: texts.map((text, index) => ({ id: `${requestId}-${index}`, text })),
  ...extra,
});

const chatResponse = (content: string): Response =>
  new Response(
    JSON.stringify({
      choices: [{ message: { content }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );

/** 按适配器的提示词格式还原这次请求的输入，生成一份合法的应答 */
function chatResponseFor(init: RequestInit | undefined): Response {
  const body = JSON.parse(String(init?.body ?? '{}')) as { messages?: Array<{ content: string }> };
  const userContent = body.messages?.[1]?.content ?? '';
  const input = userContent.split('\n\n').at(-1) ?? '';
  try {
    const parsed: unknown = JSON.parse(input);
    if (Array.isArray(parsed)) {
      return chatResponse(JSON.stringify(parsed.map((item) => `译:${String(item)}`)));
    }
  } catch {
    // 单条翻译的输入不是 JSON
  }
  return chatResponse(`译:${input}`);
}

/**
 * 模拟真实 fetch：请求一直挂起直到 release()，signal 触发时按浏览器语义以 signal.reason 拒绝。
 * 打开 autoRespond 后的新请求则立即正常返回
 */
function useHangingFetch() {
  const calls: Array<{ url: string; init: RequestInit | undefined; signal: AbortSignal | null | undefined }> = [];
  const releases = new Set<() => void>();
  let autoRespond = false;

  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const signal = init?.signal ?? null;
    calls.push({ url: String(input), init, signal });
    if (autoRespond) return Promise.resolve(chatResponseFor(init));
    return new Promise<Response>((resolve, reject) => {
      const fail = (): void => reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
      if (signal?.aborted) {
        fail();
        return;
      }
      signal?.addEventListener('abort', fail, { once: true });
      releases.add(() => {
        signal?.removeEventListener('abort', fail);
        resolve(chatResponseFor(init));
      });
    });
  });

  return {
    fetchSpy,
    calls,
    release(): void {
      for (const release of releases) release();
      releases.clear();
    },
    setAutoRespond(value: boolean): void {
      autoRespond = value;
    },
  };
}

/** 运行时生成的占位凭据：只为让后台认为「已配置 Key」，不会发往任何真实服务 */
let secretCounter = 0;
const placeholderSecret = (prefix: string): string => `${prefix}-placeholder-${(secretCounter += 1)}`;

beforeEach(async () => {
  await setSyncSettings({ general: { activeEngineId: 'mock', fallbackEngineId: 'mock' } });
});

describe('background · 字幕批量翻译长连接 · 鉴权与消息校验', () => {
  it('拒绝非本扩展来源的连接：立即断开且不触发任何翻译；其他名字的端口不处理', async () => {
    const translateSpy = vi.spyOn(mockTranslatorAdapter, 'translate');
    const deliver = (pair: { backgroundEnd: MockPort }): void => {
      for (const listener of chromeMock.connectListeners) {
        listener(pair.backgroundEnd as unknown as chrome.runtime.Port);
      }
    };

    const foreign = chromeMock.createPortPair(PORT_SUBTITLE_BATCH, { id: 'foreign-extension-id' });
    deliver(foreign);
    expect(foreign.backgroundEnd.connected).toBe(false);
    expect(foreign.contentEnd.connected).toBe(false);
    expect(foreign.backgroundEnd.onMessage.hasListeners()).toBe(false);

    // sender 缺失同样拒绝
    const missing = chromeMock.createPortPair(PORT_SUBTITLE_BATCH, { id: undefined });
    deliver(missing);
    expect(missing.backgroundEnd.connected).toBe(false);

    // 名字不匹配的端口：不注册任何监听器，也不去断开别人的连接
    const other = chromeMock.createPortPair('some-other-port');
    deliver(other);
    expect(other.backgroundEnd.connected).toBe(true);
    expect(other.backgroundEnd.onMessage.hasListeners()).toBe(false);

    // 本扩展内容脚本的连接才会被接上
    const pair = chromeMock.createPortPair(PORT_SUBTITLE_BATCH);
    deliver(pair);
    expect(pair.backgroundEnd.connected).toBe(true);
    expect(pair.backgroundEnd.onMessage.hasListeners()).toBe(true);
    expect(pair.backgroundEnd.sender?.id).toBe(TEST_EXTENSION_ID);
    expect(translateSpy).not.toHaveBeenCalled();
  });

  it('结构不合法的消息直接丢弃：不回消息、不取消全部、不发起翻译', async () => {
    const { contentEnd, backgroundEnd } = openPort();
    const translateSpy = vi.spyOn(mockTranslatorAdapter, 'translate');

    for (const invalid of [
      'not-an-object',
      null,
      { type: 'TRANSLATE' },
      { type: 'TRANSLATE', requestId: '', items: [{ id: 'a', text: 'x' }] },
      { type: 'TRANSLATE', requestId: 'r', items: [] },
      { type: 'TRANSLATE', requestId: 'r', items: [{ id: 'a', text: 123 }] },
      { type: 'TRANSLATE', requestId: 'r', items: [{ id: '', text: 'x' }] },
      { type: 'TRANSLATE', requestId: 'r', items: 'not-an-array' },
      { type: 'UNKNOWN', requestId: 'r' },
      // requestId 类型不对的 CANCEL 不能被当成「取消全部」
      { type: 'CANCEL', requestId: 123 },
      { type: 'CANCEL', requestId: '' },
    ]) {
      contentEnd.postMessage(invalid);
    }
    await sleep(60);

    expect(backgroundEnd.posted).toEqual([]);
    expect(translateSpy).not.toHaveBeenCalled();
  });

  it('同一 requestId 重复提交只处理一次；引擎不在白名单内以 UNSUPPORTED_ENGINE 拒绝', async () => {
    const { contentEnd, backgroundEnd } = openPort();
    const translateSpy = vi.spyOn(mockTranslatorAdapter, 'translate');
    const request = translateRequest('dup', ['First sentence', 'Second sentence']);

    contentEnd.postMessage(request);
    contentEnd.postMessage(request);
    const message = await nextMessage(backgroundEnd);
    expect(message.type).toBe('RESULT');
    // 两条字幕各请求一次，重复提交的那一份没有再发
    expect(translateSpy).toHaveBeenCalledTimes(2);
    await sleep(10);
    expect(backgroundEnd.posted).toEqual([]);

    contentEnd.postMessage(translateRequest('bad-engine', ['Hello'], { engineId: 'evil-engine' as never }));
    expect(await nextMessage(backgroundEnd)).toMatchObject({
      type: 'REJECTED',
      requestId: 'bad-engine',
      error: { code: 'UNSUPPORTED_ENGINE' },
    });
  });

  it('单个端口上的在途请求有上限：超出的以 RATE_LIMITED 拒绝', async () => {
    const { contentEnd, backgroundEnd } = openPort();
    // 让请求都停在限流冷却里，保持「在途」
    await setRateLimitUntil('mock', Date.now() + 60_000);

    for (let index = 0; index < 8; index += 1) {
      contentEnd.postMessage(translateRequest(`busy-${index}`, [`Busy sentence ${index}`]));
    }
    await sleep(20);
    contentEnd.postMessage(translateRequest('overflow', ['One request too many']));
    expect(await nextMessage(backgroundEnd)).toMatchObject({
      type: 'REJECTED',
      requestId: 'overflow',
      error: { code: 'RATE_LIMITED' },
    });
    expect(backgroundEnd.posted).toEqual([]);

    contentEnd.postMessage({ type: 'CANCEL' });
    // 各请求在异步链路里的深度不同，ABORTED 的先后顺序不固定：按集合比较
    const aborted = await Promise.all(
      Array.from({ length: 8 }, () => nextMessage(backgroundEnd)),
    );
    expect(aborted.map((message) => message.requestId).sort()).toEqual(
      Array.from({ length: 8 }, (_, index) => `busy-${index}`).sort(),
    );
    expect(aborted.every((message) => message.type === 'ABORTED')).toBe(true);
  });
});

describe('background · 字幕批量翻译长连接 · 复用现有翻译链路', () => {
  it('未配置 Key 时自动降级到内置 Mock，逐条结果经端口返回', async () => {
    await setSyncSettings({ general: { activeEngineId: 'openai-compatible' } });
    const { contentEnd, backgroundEnd } = openPort();

    contentEnd.postMessage(
      translateRequest('r1', ['Hello subtitle', 'World subtitle'], { sourceLang: 'en', targetLang: 'zh-CN' }),
    );
    expect(await nextMessage(backgroundEnd)).toEqual({
      type: 'RESULT',
      requestId: 'r1',
      results: [
        {
          id: 'r1-0',
          ok: true,
          data: {
            translatedText: '[Mock -> zh-CN] Hello subtitle',
            engineId: 'mock',
            detectedSourceLang: 'en',
            fromCache: false,
            usedFallback: true,
            fallbackReason: expect.stringContaining('未配置 API Key，已自动切换至内置 Mock 引擎'),
          },
        },
        {
          id: 'r1-1',
          ok: true,
          data: expect.objectContaining({
            translatedText: '[Mock -> zh-CN] World subtitle',
            engineId: 'mock',
            usedFallback: true,
          }),
        },
      ],
    });
  });

  it('不读写共享的 translationCache：字幕译文不落盘，已有缓存也不读；一次性 TRANSLATE_BATCH 照常读写', async () => {
    // 先用普通消息写入共享缓存，并记下缓存命中统计
    const warm = await chromeMock.dispatchRuntimeMessage<RuntimeResponse<BatchTranslateItemResult[]>>({
      type: 'TRANSLATE_BATCH',
      payload: { items: [{ id: 'w', text: 'Warm sentence for shared cache' }] },
    });
    expect(warm.ok && warm.data[0]?.ok).toBe(true);
    const snapshot = structuredClone(chromeMock.areas.local.store.translationCache);
    expect(snapshot).toBeTruthy();
    const usageBefore = (await getUsageStats()).total.localCacheHits;

    const { contentEnd, backgroundEnd } = openPort();
    contentEnd.postMessage(
      translateRequest('r1', ['Warm sentence for shared cache', 'Fresh subtitle only via port']),
    );
    const message = await nextMessage(backgroundEnd);
    expect(message.type).toBe('RESULT');
    if (message.type !== 'RESULT') return;
    expect(message.results.map((item) => item.ok)).toEqual([true, true]);
    // 已在共享缓存里的文本也不读：两条都是新请求的结果
    expect(message.results.map((item) => item.data?.fromCache)).toEqual([false, false]);

    // 没有写入、没有记缓存命中
    expect(chromeMock.areas.local.store.translationCache).toEqual(snapshot);
    expect((await getUsageStats()).total.localCacheHits).toBe(usageBefore);

    // 外部 TRANSLATE_BATCH 行为不变：同一文本再次请求照常命中共享缓存
    const again = await chromeMock.dispatchRuntimeMessage<RuntimeResponse<BatchTranslateItemResult[]>>({
      type: 'TRANSLATE_BATCH',
      payload: { items: [{ id: 'w', text: 'Warm sentence for shared cache' }] },
    });
    expect(again.ok && again.data[0]?.data?.fromCache).toBe(true);
    const never = await chromeMock.dispatchRuntimeMessage<RuntimeResponse<BatchTranslateItemResult[]>>({
      type: 'TRANSLATE_BATCH',
      payload: { items: [{ id: 'n', text: 'Fresh subtitle only via port' }] },
    });
    // 端口翻译过的文本没有进共享缓存，外部请求不会命中
    expect(never.ok && never.data[0]?.data?.fromCache).toBe(false);
  });

  it('与一次性的 TRANSLATE_BATCH 消息共享飞行中请求：相同文本只向引擎请求一次', async () => {
    const hanging = useHangingFetch();
    await setSyncSettings({ general: { activeEngineId: 'openai-compatible' } });
    await setEngineConfigs({
      'openai-compatible': {
        apiKey: placeholderSecret('sk'),
        baseUrl: 'https://api.openai.com/v1',
        keyBoundOrigin: 'https://api.openai.com',
        model: 'gpt-4o-mini',
        maxConcurrency: 4,
      },
    });
    const { contentEnd, backgroundEnd } = openPort();
    const text = tag('Shared in-flight sentence ');

    contentEnd.postMessage(translateRequest('port', [text, `${text} companion`]));
    await waitFor(() => (hanging.calls.length === 1 ? true : null));

    const external = chromeMock.dispatchRuntimeMessage<RuntimeResponse<BatchTranslateItemResult[]>>({
      type: 'TRANSLATE_BATCH',
      payload: { items: [{ id: 'e1', text }] },
    });
    await sleep(30);
    // 外部请求挂到端口请求注册的飞行中占位上，没有多发一次请求
    expect(hanging.calls).toHaveLength(1);

    hanging.setAutoRespond(true);
    hanging.release();
    const portMessage = await nextMessage(backgroundEnd);
    expect(portMessage.type).toBe('RESULT');
    const externalResult = await external;
    expect(externalResult.ok && externalResult.data[0]).toMatchObject({ id: 'e1', ok: true });
    expect(hanging.calls).toHaveLength(1);
    expect(hanging.fetchSpy).toHaveBeenCalledTimes(1);
  });
});

describe('background · 字幕批量翻译长连接 · 真实中止', () => {
  it('CANCEL 中止指定请求：引擎拿到的 AbortSignal 变为 aborted，该请求以 ABORTED 结束，其他请求不受影响', async () => {
    const { contentEnd, backgroundEnd } = openPort();
    const translateSpy = vi.spyOn(mockTranslatorAdapter, 'translate');

    contentEnd.postMessage(translateRequest('victim', ['Cancel me one', 'Cancel me two']));
    contentEnd.postMessage(translateRequest('bystander', ['Let me finish']));
    await waitFor(() => (translateSpy.mock.calls.length === 3 ? true : null));
    const signals = translateSpy.mock.calls.map(([params]) => params.signal);
    expect(signals.every((signal) => signal && !signal.aborted)).toBe(true);

    contentEnd.postMessage({ type: 'CANCEL', requestId: 'victim' });
    expect(await nextMessage(backgroundEnd)).toEqual({ type: 'ABORTED', requestId: 'victim' });

    const victimSignals = signals.slice(0, 2);
    expect(victimSignals.every((signal) => signal?.aborted)).toBe(true);
    expect(signals[2]?.aborted).toBe(false);

    // 另一个请求照常完成
    const message = await nextMessage(backgroundEnd);
    expect(message.type).toBe('RESULT');
    if (message.type === 'RESULT') {
      expect(message.requestId).toBe('bystander');
      expect(message.results[0]?.data?.translatedText).toBe('[Mock -> zh-CN] Let me finish');
    }
    expect(backgroundEnd.posted).toEqual([]);
  });

  it('不带 requestId 的 CANCEL 与端口断开都会中止全部在途请求（不依赖 CANCEL 消息送达）', async () => {
    // 内容脚本一侧断开端口
    const first = openPort();
    const translateSpy = vi.spyOn(mockTranslatorAdapter, 'translate');
    first.contentEnd.postMessage(translateRequest('a', ['Disconnect me']));
    await waitFor(() => (translateSpy.mock.calls.length === 1 ? true : null));
    first.contentEnd.disconnect();
    await flush();
    await flush();
    expect(translateSpy.mock.calls[0]![0].signal?.aborted).toBe(true);

    // 后台一侧断开（Service Worker 被回收 / 扩展重新加载）
    const second = openPort();
    second.contentEnd.postMessage(translateRequest('b1', ['Abort all one']));
    second.contentEnd.postMessage(translateRequest('b2', ['Abort all two']));
    await waitFor(() => (translateSpy.mock.calls.length === 3 ? true : null));
    second.contentEnd.postMessage({ type: 'CANCEL' });
    expect(await nextMessage(second.backgroundEnd)).toEqual({ type: 'ABORTED', requestId: 'b1' });
    expect(await nextMessage(second.backgroundEnd)).toEqual({ type: 'ABORTED', requestId: 'b2' });
    expect(translateSpy.mock.calls.slice(1).every(([params]) => params.signal?.aborted)).toBe(true);

    const third = openPort();
    third.contentEnd.postMessage(translateRequest('c', ['Background goes away']));
    await waitFor(() => (translateSpy.mock.calls.length === 4 ? true : null));
    third.backgroundEnd.disconnect();
    await flush();
    await flush();
    expect(translateSpy.mock.calls[3]![0].signal?.aborted).toBe(true);
  });

  it('中止不会被当成失败：真实引擎只发 1 次请求，不重试、不降级备用引擎；飞行中占位被结清，之后的请求不受影响', async () => {
    const hanging = useHangingFetch();
    await setSyncSettings({
      general: { activeEngineId: 'openai-compatible', fallbackEngineId: 'baidu' },
    });
    await setEngineConfigs({
      'openai-compatible': {
        apiKey: placeholderSecret('sk'),
        baseUrl: 'https://api.openai.com/v1',
        keyBoundOrigin: 'https://api.openai.com',
        model: 'gpt-4o-mini',
        maxConcurrency: 4,
      },
      // 备用引擎凭证齐全：中止若被误判为失败，就会看到发往百度的请求
      baidu: { appId: placeholderSecret('app'), apiKey: placeholderSecret('secret') },
    });
    const { contentEnd, backgroundEnd } = openPort();
    const text = tag('Abort is not a failure ');

    // 端口请求在途；相同文本的外部请求共享它的飞行中占位
    contentEnd.postMessage(translateRequest('victim', [text, `${text} second`]));
    await waitFor(() => (hanging.calls.length === 1 ? true : null));
    const external = chromeMock.dispatchRuntimeMessage<RuntimeResponse<BatchTranslateItemResult[]>>({
      type: 'TRANSLATE_BATCH',
      payload: { items: [{ id: 'e1', text }] },
    });
    await sleep(30);

    contentEnd.postMessage({ type: 'CANCEL', requestId: 'victim' });
    expect(await nextMessage(backgroundEnd)).toEqual({ type: 'ABORTED', requestId: 'victim' });

    // 底层请求确实被中止，且只有最初那一次
    expect(hanging.calls).toHaveLength(1);
    expect(hanging.calls[0]!.url).toBe('https://api.openai.com/v1/chat/completions');
    expect(hanging.calls[0]!.signal?.aborted).toBe(true);

    // 共享占位的调用方按取消结束（不会死锁），拿到的是 ABORTED 而不是超时 / 网络错误
    const externalResult = await external;
    expect(externalResult.ok && externalResult.data[0]?.error).toMatchObject({ code: 'ABORTED', retryable: false });

    // 占位已清理：同样的文本重新请求可以正常完成
    hanging.setAutoRespond(true);
    const retry = await chromeMock.dispatchRuntimeMessage<RuntimeResponse<BatchTranslateItemResult[]>>({
      type: 'TRANSLATE_BATCH',
      payload: { items: [{ id: 'r1', text }] },
    });
    expect(retry.ok && retry.data[0]).toMatchObject({ id: 'r1', ok: true, data: { translatedText: `译:${text}` } });
    expect(hanging.calls).toHaveLength(2);
    await sleep(450); // 越过重试退避的时间，确认没有补发的重试或降级请求
    expect(hanging.calls).toHaveLength(2);
    expect(hanging.calls.every((call) => call.url.startsWith('https://api.openai.com/'))).toBe(true);
  });

  it('在途的中止不会写入限流冷却', async () => {
    const hanging = useHangingFetch();
    await setSyncSettings({ general: { activeEngineId: 'openai-compatible' } });
    await setEngineConfigs({
      'openai-compatible': {
        apiKey: placeholderSecret('sk'),
        baseUrl: 'https://api.openai.com/v1',
        keyBoundOrigin: 'https://api.openai.com',
        model: 'gpt-4o-mini',
      },
    });
    const { contentEnd, backgroundEnd } = openPort();

    contentEnd.postMessage(translateRequest('victim', [tag('No cooldown from abort ')]));
    await waitFor(() => (hanging.calls.length === 1 ? true : null));
    contentEnd.postMessage({ type: 'CANCEL', requestId: 'victim' });
    expect(await nextMessage(backgroundEnd)).toEqual({ type: 'ABORTED', requestId: 'victim' });
    expect(chromeMock.areas.session.store.rateLimitUntil ?? {}).toEqual({});
  });

  it('限流冷却等待中也能立即中止：不必等冷却结束，也不会向引擎发请求', async () => {
    const { contentEnd, backgroundEnd } = openPort();
    const translateSpy = vi.spyOn(mockTranslatorAdapter, 'translate');
    await setRateLimitUntil('mock', Date.now() + 60_000);

    contentEnd.postMessage(translateRequest('cooling', ['Waiting for cooldown one', 'Waiting for cooldown two']));
    await sleep(30);
    expect(translateSpy).not.toHaveBeenCalled();

    const startedAt = Date.now();
    contentEnd.postMessage({ type: 'CANCEL', requestId: 'cooling' });
    expect(await nextMessage(backgroundEnd, 2000)).toEqual({ type: 'ABORTED', requestId: 'cooling' });
    expect(Date.now() - startedAt).toBeLessThan(1000);
    expect(translateSpy).not.toHaveBeenCalled();
  });

  it('排队等并发槽时被取消的请求直接出队：不占用之后空出来的槽，也不会再发请求', async () => {
    const hanging = useHangingFetch();
    await setSyncSettings({ general: { activeEngineId: 'openai-compatible' } });
    await setEngineConfigs({
      'openai-compatible': {
        apiKey: placeholderSecret('sk'),
        baseUrl: 'https://api.openai.com/v1',
        keyBoundOrigin: 'https://api.openai.com',
        model: 'gpt-4o-mini',
        maxConcurrency: 1,
      },
    });
    const { contentEnd, backgroundEnd } = openPort();
    const translateSpy = vi.spyOn(openaiCompatibleAdapter, 'translate');

    // 占用唯一的并发槽
    contentEnd.postMessage(translateRequest('holder', [tag('Holding the only slot ')]));
    await waitFor(() => (hanging.calls.length === 1 ? true : null));
    // 第二个请求在并发槽外排队
    contentEnd.postMessage(translateRequest('queued', [tag('Queued behind holder ')]));
    await sleep(30);
    expect(hanging.calls).toHaveLength(1);
    expect(translateSpy).toHaveBeenCalledTimes(1);

    contentEnd.postMessage({ type: 'CANCEL', requestId: 'queued' });
    expect(await nextMessage(backgroundEnd)).toEqual({ type: 'ABORTED', requestId: 'queued' });

    // 槽空出来后直接交给新请求：被取消的请求没有抢占，也没有发请求
    hanging.setAutoRespond(true);
    hanging.release();
    expect((await nextMessage(backgroundEnd)).type).toBe('RESULT');
    contentEnd.postMessage(translateRequest('next', [tag('Arrives after the queue ')]));
    expect((await nextMessage(backgroundEnd)).type).toBe('RESULT');
    expect(translateSpy).toHaveBeenCalledTimes(2);
    expect(hanging.calls).toHaveLength(2);
  });
});
