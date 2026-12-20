/**
 * 视频字幕第 ② 步：批量翻译调度器、长连接传输层与控制器接入
 *
 * 调度器用内存替身传输层测试（由用例决定每批何时返回），不依赖 background；
 * 传输层用互连的端口替身测试消息协议；后台端口本身见 subtitle-port.test.ts
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { youtubeSubtitleAdapter } from '../../entrypoints/content/subtitle/adapters/youtube';
import { SubtitleController, isSameSubtitleLanguage } from '../../entrypoints/content/subtitle/controller';
import {
  SubtitleTransportError,
  createPortSubtitleBatchTransport,
  type SubtitleBatchTransport,
  type SubtitleBatchTransportRequest,
} from '../../entrypoints/content/subtitle/transport';
import {
  SubtitleTranslator,
  applyCachedTranslations,
  chunkSubtitleCues,
  findSubtitleBatchIndex,
  formatSubtitleTime,
  orderSubtitleBatches,
  type SubtitleLogger,
  type SubtitleTranslationInput,
  type SubtitleTranslatorConfig,
} from '../../entrypoints/content/subtitle/translator';
import {
  MemorySubtitleCacheStore,
  SUBTITLE_BRIDGE_CHANNEL,
  SUBTITLE_BRIDGE_VERSION,
  type ISubtitleAdapter,
  type SubtitleBridgeNotice,
  type SubtitleCacheKey,
  type SubtitleCue,
  type SubtitleCapturePayload,
} from '../../entrypoints/content/subtitle/types';
import {
  PORT_SUBTITLE_BATCH,
  type BatchTranslateItemResult,
  type GeneralSettings,
  type SubtitleBatchPortResponse,
} from '../../utils/types';
import { DEFAULT_SYNC_STORAGE } from '../../utils/storage';
import { chromeMock, MockPort } from '../setup/chrome-mock';

// ==================== 工具 ====================

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
/** 让已排队的微任务全部跑完 */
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

const VIDEO_A = 'VIDEOID00011';
const VIDEO_B = 'VIDEOID00022';
const ORIGIN = 'https://www.youtube.com';
/** 每条字幕占 2 秒：第 index 条的时间点为 index * 2 + 0.5 */
const timeOfCue = (index: number): number => index * 2 + 0.5;

const makeCues = (count: number, textOf: (index: number) => string = (i) => `line ${i}`): SubtitleCue[] =>
  Array.from({ length: count }, (_, index) => ({
    start: index * 2,
    end: index * 2 + 1.5,
    text: textOf(index),
  }));

const inputOf = (cues: SubtitleCue[], overrides: Partial<SubtitleTranslationInput> = {}): SubtitleTranslationInput => ({
  videoId: VIDEO_A,
  trackId: 'a.en',
  cues,
  sourceLang: 'auto',
  targetLang: 'zh-CN',
  engineId: 'mock',
  ...overrides,
});

const cacheKeyOf = (input: SubtitleTranslationInput): SubtitleCacheKey => ({
  videoId: input.videoId,
  trackId: input.trackId,
  sourceLang: input.sourceLang,
  targetLang: input.targetLang,
  engineId: input.engineId,
});

function createLogger() {
  const lines: string[] = [];
  const logger: SubtitleLogger = {
    debug: (message) => lines.push(`debug:${message}`),
    info: (message) => lines.push(`info:${message}`),
    warn: (message) => lines.push(`warn:${message}`),
  };
  return {
    logger,
    info: () => lines.filter((line) => line.startsWith('info:')),
    warn: () => lines.filter((line) => line.startsWith('warn:')),
  };
}

// ==================== 传输层替身 ====================

interface FakePendingRequest extends SubtitleBatchTransportRequest {
  settled: boolean;
  resolve: (results: BatchTranslateItemResult[]) => void;
  reject: (error: SubtitleTransportError) => void;
}

type FakeTransportFactory = ReturnType<typeof createFakeTransport>;

function createFakeTransport(options: { honorsCancel?: boolean; alwaysFailWith?: 'disconnected' | 'rejected' } = {}) {
  const requests: FakePendingRequest[] = [];
  const cancelled: Array<string | undefined> = [];
  let disposed = false;

  const settleAsCancelled = (request: FakePendingRequest): void => {
    if (request.settled) return;
    request.settled = true;
    request.reject(new SubtitleTransportError('cancelled', '字幕翻译已取消', request.requestId));
  };

  function cancel(requestId?: string): void {
    cancelled.push(requestId);
    // 默认尊重取消：用例可以关掉它，模拟 CANCEL 消息没送达、结果照样迟到的情况
    if (options.honorsCancel === false) return;
    const targets =
      requestId === undefined ? requests : requests.filter((request) => request.requestId === requestId);
    for (const target of targets) settleAsCancelled(target);
  }

  const transport: SubtitleBatchTransport = {
    translate(request) {
      return new Promise((resolve, reject) => {
        const pending: FakePendingRequest = { ...request, settled: false, resolve, reject };
        requests.push(pending);
        if (options.alwaysFailWith === 'disconnected') {
          queueMicrotask(() => {
            pending.settled = true;
            reject(new SubtitleTransportError('disconnected', '与翻译后台的连接已断开'));
          });
        } else if (options.alwaysFailWith === 'rejected') {
          queueMicrotask(() => {
            pending.settled = true;
            reject(new SubtitleTransportError('rejected', '字幕翻译的在途请求过多，请稍后重试', request.requestId));
          });
        }
      });
    },
    cancel,
    dispose() {
      disposed = true;
      cancel();
    },
  };

  const batchIndexOf = (request: SubtitleBatchTransportRequest): number =>
    Number(request.requestId.split('-')[1]);

  /** 把一批的在途请求全部置为成功 */
  const completeBatch = (
    batchIndex: number,
    translate: (text: string) => string = (text) => `译:${text}`,
  ): void => {
    for (const request of requests) {
      if (request.settled || batchIndexOf(request) !== batchIndex) continue;
      request.settled = true;
      request.resolve(
        request.items.map((item) => ({
          id: item.id,
          ok: true,
          data: { translatedText: translate(item.text), engineId: 'mock', fromCache: false, usedFallback: false },
        })),
      );
    }
  };

  return {
    transport,
    requests,
    cancelled,
    batchIndexOf,
    completeBatch,
    /** 全部请求按派发先后对应的批次下标 */
    dispatched: (): number[] => requests.map(batchIndexOf),
    /** 还没结束的请求对应的批次下标 */
    inFlight: (): number[] => requests.filter((request) => !request.settled).map(batchIndexOf),
    requestIdOf: (batchIndex: number): string | undefined =>
      requests.find((request) => batchIndexOf(request) === batchIndex)?.requestId,
    isDisposed: (): boolean => disposed,
  };
}

// ==================== 调度器测试环境 ====================

function mountVideo(initialTime = 0): { element: HTMLVideoElement; setTime: (time: number) => void } {
  let time = initialTime;
  const element = document.createElement('video');
  Object.defineProperty(element, 'currentTime', {
    configurable: true,
    get: () => time,
    set: (value: number) => {
      time = value;
    },
  });
  document.body.appendChild(element);
  return { element, setTime: (next: number) => void (time = next) };
}

const adapterWithVideo = (getVideoElement: () => HTMLVideoElement | null): ISubtitleAdapter =>
  ({ getVideoElement }) as unknown as ISubtitleAdapter;

let translator: SubtitleTranslator | null = null;
let controller: SubtitleController | null = null;

beforeEach(() => {
  document.body.replaceChildren();
});

afterEach(() => {
  controller?.dispose();
  controller = null;
  translator?.dispose();
  translator = null;
  vi.restoreAllMocks();
});

/** 创建调度器：默认已挂载一个 <video>，播放位置在 0；video 传 null 表示播放器还没挂载 */
function createTranslator(
  fake: FakeTransportFactory,
  options: {
    cache?: MemorySubtitleCacheStore;
    video?: { element: HTMLVideoElement; setTime: (time: number) => void } | null;
    config?: Partial<SubtitleTranslatorConfig>;
    logger?: SubtitleLogger;
    onProgress?: (progress: { finished: boolean; translated: number; total: number }) => void;
  } = {},
): { translator: SubtitleTranslator; logs: ReturnType<typeof createLogger> } {
  const logs = createLogger();
  const video = options.video === undefined ? mountVideo(0) : options.video;
  translator = new SubtitleTranslator({
    adapter: adapterWithVideo(() => (video ? video.element : null)),
    cache: options.cache ?? new MemorySubtitleCacheStore(),
    transport: fake.transport,
    config: options.config,
    logger: options.logger ?? logs.logger,
    onProgress: options.onProgress,
    videoBindRetryMs: 5,
    reconnectDelayMs: 1,
  });
  return { translator, logs };
}

// ==================== 分组 ====================

describe('subtitle/translator · 分组（15~20 条 / 字符上限）', () => {
  it('默认每批最多 18 条：末批不超过 3 条时并入上一批，且合并后不超过 20 条', () => {
    const sizes = (count: number): number[] => chunkSubtitleCues(makeCues(count)).map((group) => group.length);

    expect(sizes(100)).toEqual([18, 18, 18, 18, 18, 10]);
    // 20 条 = 18 + 2：末批 2 条并入上一批
    expect(sizes(20)).toEqual([20]);
    expect(sizes(19)).toEqual([19]);
    // 21 条 = 18 + 3：合并会超过 20 条，保持 [18, 3]
    expect(sizes(21)).toEqual([18, 3]);
    expect(sizes(38)).toEqual([18, 20]);
    expect(sizes(37)).toEqual([18, 19]);
    expect(sizes(1)).toEqual([1]);
    expect(chunkSubtitleCues([])).toEqual([]);
  });

  it('单批总字符不超过上限（默认 2000）：再加一条就超出时另起一批，单条超长字幕独占一批', () => {
    const long = makeCues(30, () => 'x'.repeat(150));
    const groups = chunkSubtitleCues(long);
    // 13 条 = 1950 字符，第 14 条会超出 2000
    expect(groups.map((group) => group.length)).toEqual([13, 13, 4]);
    for (const group of groups) {
      expect(group.reduce((sum, cue) => sum + cue.text.length, 0)).toBeLessThanOrEqual(2000);
    }

    const oversized = [
      { start: 0, end: 1, text: 'y'.repeat(3000) },
      ...makeCues(3),
    ];
    const split = chunkSubtitleCues(oversized);
    expect(split.map((group) => group.length)).toEqual([1, 3]);
    expect(split[0]![0]!.text).toHaveLength(3000);

    // 字符上限可配：受字符上限限制的末批即使不超过 3 条也不合并
    const capped = chunkSubtitleCues(makeCues(5, () => 'z'.repeat(300)), { maxBatchChars: 1000 });
    expect(capped.map((group) => group.length)).toEqual([3, 2]);
  });

  it('条数上限可配但不超过 20；分组首尾相接覆盖全部字幕并保持原顺序', () => {
    const cues = makeCues(45);
    const groups = chunkSubtitleCues(cues, { batchSize: 25 });
    expect(groups.map((group) => group.length)).toEqual([20, 20, 5]);
    expect(groups.flat()).toEqual(cues);

    const many = chunkSubtitleCues(makeCues(200), { batchSize: 15 });
    expect(many.map((group) => group.length)).toEqual([15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 5]);
    expect(many.flat().map((cue) => cue.text)).toEqual(makeCues(200).map((cue) => cue.text));
  });

  it('定位播放时间所在分组：空隙取后面的分组，越过末尾取最后一组，非法时间按 0', () => {
    const groups = chunkSubtitleCues(makeCues(60)).map((cues) => ({ cues })); // [18, 18, 18, 6]
    expect(findSubtitleBatchIndex(groups, timeOfCue(0))).toBe(0);
    expect(findSubtitleBatchIndex(groups, timeOfCue(18))).toBe(1);
    // 第 35 条结束于 71.5s，第 36 条 72s 开始：落在空隙里取第 3 组（下标 2）
    expect(findSubtitleBatchIndex(groups, 71.7)).toBe(2);
    expect(findSubtitleBatchIndex(groups, 9999)).toBe(3);
    expect(findSubtitleBatchIndex(groups, -5)).toBe(0);
    expect(findSubtitleBatchIndex(groups, Number.NaN)).toBe(0);
    expect(findSubtitleBatchIndex([], 3)).toBe(-1);
  });

  it('以播放位置为锚点排序：锚点及其后 2 组优先，其余先排窗口之后的再排锚点之前的', () => {
    const batches = Array.from({ length: 8 }, (_, index) => ({ index }));
    expect(orderSubtitleBatches(batches, 3, 2)).toEqual({
      priority: [{ index: 3 }, { index: 4 }, { index: 5 }],
      background: [{ index: 6 }, { index: 7 }, { index: 0 }, { index: 1 }, { index: 2 }],
    });
    // 靠近末尾：窗口不满 3 组时有多少取多少
    expect(orderSubtitleBatches(batches, 7, 2)).toEqual({
      priority: [{ index: 7 }],
      background: [{ index: 0 }, { index: 1 }, { index: 2 }, { index: 3 }, { index: 4 }, { index: 5 }, { index: 6 }],
    });
    expect(orderSubtitleBatches([], 0, 2)).toEqual({ priority: [], background: [] });
    expect(formatSubtitleTime(3725)).toBe('1:02:05');
    expect(formatSubtitleTime(65)).toBe('01:05');
  });
});

// ==================== 优先队列 ====================

describe('subtitle/translator · 优先队列', () => {
  it('启动时先派发播放位置所在分组及其后 2 组，其余分组以并发 2 在后台补齐；按批发送，绝不逐条请求', async () => {
    const fake = createFakeTransport();
    const video = mountVideo(timeOfCue(100)); // 第 100 条在第 5 组
    const { translator, logs } = createTranslator(fake, { video });

    await translator.start(inputOf(makeCues(200)));

    // 优先窗口 5、6、7 + 后台补齐 8、9
    expect(fake.dispatched()).toEqual([5, 6, 7, 8, 9]);
    for (const request of fake.requests) {
      expect(request.items.length).toBeGreaterThanOrEqual(15);
      expect(request.items.length).toBeLessThanOrEqual(20);
      // 条目 ID 在一批内唯一
      expect(new Set(request.items.map((item) => item.id)).size).toBe(request.items.length);
      expect(request.sourceLang).toBe('auto');
      expect(request.targetLang).toBe('zh-CN');
      expect(request.engineId).toBe('mock');
    }
    // 条目 ID 用整份字幕里的下标，与原文一一对应
    expect(fake.requests[0]!.items[0]).toEqual({ id: '90', text: 'line 90' });
    expect(logs.info()).toContainEqual(
      expect.stringContaining('开始翻译字幕：共 200 条 → 11 批（每批最多 18 条 / 2000 字符），目标语言 zh-CN，引擎 mock'),
    );
  });

  it('优先窗口完成后，后台仍以并发 2 按时间顺序补齐：先窗口之后的各组，再窗口之前的', async () => {
    const fake = createFakeTransport();
    const video = mountVideo(timeOfCue(100));
    const { translator } = createTranslator(fake, { video });
    await translator.start(inputOf(makeCues(200)));

    const outsideWindow = (): number[] => fake.inFlight().filter((index) => index < 5 || index > 7);
    expect(outsideWindow()).toEqual([8, 9]);

    fake.completeBatch(8);
    await flush();
    expect(fake.dispatched().slice(-1)).toEqual([10]);
    expect(outsideWindow()).toEqual([9, 10]);

    fake.completeBatch(9);
    await flush();
    // 窗口之后的各组已全部派出，轮到窗口之前的第 0 组
    expect(fake.dispatched().slice(-1)).toEqual([0]);
    expect(outsideWindow()).toEqual([10, 0]);

    fake.completeBatch(10);
    await flush();
    expect(fake.dispatched().slice(-1)).toEqual([1]);
    expect(outsideWindow()).toEqual([0, 1]);
  });

  it('优先窗口内的分组不占后台并发名额：窗口分组完成时后台补齐不会趁乱多发', async () => {
    const fake = createFakeTransport();
    const video = mountVideo(timeOfCue(100));
    const { translator } = createTranslator(fake, { video });
    await translator.start(inputOf(makeCues(200)));

    // 窗口里的第 5 组完成：后台在途仍是 8、9，不会补发新批次
    fake.completeBatch(5);
    await flush();
    expect(fake.dispatched()).toEqual([5, 6, 7, 8, 9]);
    expect(fake.inFlight()).toEqual([6, 7, 8, 9]);

    // 第 6 组完成，译文已经回填并计入进度
    fake.completeBatch(6);
    await flush();
    expect(translator.getProgress()?.translated).toBe(36);
  });

  it('seeked 抢占：拖动进度条后新位置所在分组及其后各组立即派发，排在后台补齐之前', async () => {
    const fake = createFakeTransport();
    const video = mountVideo(0);
    const { translator, logs } = createTranslator(fake, { video });
    await translator.start(inputOf(makeCues(300))); // 17 组：16 × 18 + 12
    expect(fake.dispatched()).toEqual([0, 1, 2, 3, 4]);

    video.setTime(timeOfCue(18 * 15 + 5));
    video.element.dispatchEvent(new Event('seeked'));

    // 事件派发后同步可见：新窗口 15、16 已经在途，不需要等后台批次结束
    expect(fake.dispatched()).toEqual([0, 1, 2, 3, 4, 15, 16]);
    expect(logs.info()).toContainEqual(expect.stringContaining('进度变化 09:10：第 16~17 批提升为优先翻译'));
    expect(fake.inFlight()).toEqual([0, 1, 2, 3, 4, 15, 16]);

    // 抢占默认不取消任何在途批次
    expect(fake.cancelled).toEqual([]);
  });

  it('开启抢占：只取消最近派发的低优在途批次（数量等于新窗口待派发数），早已在跑的让它们跑完', async () => {
    const fake = createFakeTransport();
    const video = mountVideo(0);
    const { translator, logs } = createTranslator(fake, { video, config: { preemptOnSeek: true } });
    await translator.start(inputOf(makeCues(300)));
    expect(fake.dispatched()).toEqual([0, 1, 2, 3, 4]);
    const requestIds = new Map(fake.requests.map((request) => [fake.batchIndexOf(request), request.requestId]));

    video.setTime(timeOfCue(18 * 15 + 5));
    video.element.dispatchEvent(new Event('seeked'));

    // 新窗口 15、16 两批待派发：取消最近派发的 4、3 两组（它们最可能还排在引擎队列里）
    expect(fake.cancelled).toEqual([requestIds.get(4), requestIds.get(3)]);
    expect(logs.info()).toContainEqual(expect.stringContaining('已取消 2 个低优先级在途批次'));
    await flush();
    // 0、1、2 仍在途；窗口 15、16 已派发
    expect(fake.inFlight()).toEqual([0, 1, 2, 15, 16]);

    // 后台在途已有 3 组（0、1、2），被取消的 3、4 等有空位后再重新派发
    fake.completeBatch(0);
    await flush();
    expect(fake.inFlight()).toEqual([1, 2, 15, 16]);
    fake.completeBatch(1);
    await flush();
    // 第 3 组是在窗口批次之后重新派发的，所以排在请求列表末尾
    expect(fake.inFlight()).toEqual([2, 15, 16, 3]);
  });

  it('视频元素稍后才挂载：先按时间 0 起排，挂载后按当前播放位置重排', async () => {
    const fake = createFakeTransport();
    const video = mountVideo(timeOfCue(18 * 12 + 3));
    // 模拟播放器未挂载：之后把同一个 <video> 接入查询结果
    let available: HTMLVideoElement | null = null;
    const logs = createLogger();
    translator = new SubtitleTranslator({
      adapter: adapterWithVideo(() => available),
      cache: new MemorySubtitleCacheStore(),
      transport: fake.transport,
      logger: logs.logger,
      videoBindRetryMs: 5,
    });

    await translator.start(inputOf(makeCues(300)));
    expect(fake.dispatched()).toEqual([0, 1, 2, 3, 4]);

    available = video.element;
    await waitFor(() => (fake.dispatched().includes(12) ? true : null));
    expect(fake.dispatched().slice(5)).toEqual([12, 13, 14]);
  });

  it('正常播放跨入下一组时跟随播放位置重排（timeupdate）；位置没变时什么也不做', async () => {
    const fake = createFakeTransport();
    const video = mountVideo(0);
    const { translator } = createTranslator(fake, { video });
    await translator.start(inputOf(makeCues(300)));
    fake.completeBatch(0);
    await flush();

    // 还在第一组里触发 timeupdate：不产生任何新请求
    video.setTime(1);
    video.element.dispatchEvent(new Event('timeupdate'));
    expect(fake.dispatched()).toEqual([0, 1, 2, 3, 4]);

    // 播放到第 6 组：这一组还没翻译，立即连同后两组一起派发
    video.setTime(timeOfCue(18 * 6 + 1));
    video.element.dispatchEvent(new Event('timeupdate'));
    expect(fake.dispatched().slice(5)).toEqual([6, 7, 8]);
    expect(fake.inFlight()).toEqual([1, 2, 3, 4, 6, 7, 8]);
  });

  it('在途请求总数不超过上限：连续跳转时多余的分批等有空位再派发', async () => {
    const fake = createFakeTransport();
    const video = mountVideo(0);
    const { translator } = createTranslator(fake, { video, config: { maxInFlight: 6 } });
    await translator.start(inputOf(makeCues(600))); // 33 组
    expect(fake.inFlight()).toEqual([0, 1, 2, 3, 4]);

    video.setTime(timeOfCue(18 * 20));
    video.element.dispatchEvent(new Event('seeked'));
    // 在途上限 6：窗口 20、21、22 只能先派发 1 组
    expect(fake.inFlight()).toEqual([0, 1, 2, 3, 4, 20]);

    fake.completeBatch(20);
    await flush();
    expect(fake.inFlight()).toEqual([0, 1, 2, 3, 4, 21]);
    fake.completeBatch(21);
    await flush();
    expect(fake.inFlight()).toEqual([0, 1, 2, 3, 4, 22]);
  });
});

// ==================== 内存缓存 ====================

describe('subtitle/translator · 内存缓存', () => {
  it('每批完成后增量回写；再次 start 时命中缓存，只请求还没有译文的条目', async () => {
    const fake = createFakeTransport();
    const video = mountVideo(timeOfCue(100));
    const cache = new MemorySubtitleCacheStore();
    const input = inputOf(makeCues(200));
    const { translator } = createTranslator(fake, { video, cache });
    await translator.start(input);
    fake.completeBatch(5);
    await flush();

    const key = cacheKeyOf(input);
    const cached = cache.get(key)!;
    expect(cached).toHaveLength(200);
    expect(cached[90]!.translatedText).toBe('译:line 90');
    expect(cached[0]!.translatedText).toBeUndefined();
    // 原字幕对象上已回填
    expect(input.cues[107]!.translatedText).toBe('译:line 107');

    // 重新截获同一轨道（新的字幕对象）：已翻译的第 5 组不再请求，优先窗口从第 6 组开始
    const fresh = inputOf(makeCues(200));
    const second = createFakeTransport();
    const { translator: again, logs } = createTranslator(second, { video, cache });
    await again.start(fresh);
    expect(second.dispatched()).toEqual([6, 7, 8, 9]);
    expect(second.dispatched()).not.toContain(5);
    expect(logs.info()).toContainEqual(expect.stringContaining('命中内存缓存：18 / 200 条已有译文，待翻译 10 批'));
    expect(fresh.cues[95]!.translatedText).toBe('译:line 95');
  });

  it('全部翻译完成后再次 start 不发任何请求', async () => {
    const cache = new MemorySubtitleCacheStore();
    const video = mountVideo(0);
    const first = createFakeTransport();
    const { translator } = createTranslator(first, { video, cache });
    const finished: boolean[] = [];
    await translator.start(inputOf(makeCues(54))); // 3 组，全部落在优先窗口里
    for (const index of [0, 1, 2]) {
      first.completeBatch(index);
      await flush();
    }
    expect(first.dispatched()).toEqual([0, 1, 2]);
    expect(translator.getProgress()).toMatchObject({ translated: 54, total: 54, finished: true });

    const second = createFakeTransport();
    const { translator: again, logs } = createTranslator(second, {
      video,
      cache,
      onProgress: (update) => finished.push(update.finished),
    });
    await again.start(inputOf(makeCues(54)));
    expect(second.requests).toHaveLength(0);
    expect(logs.info()).toContainEqual(expect.stringContaining('命中内存缓存：54 / 54 条已有译文，待翻译 0 批'));
    expect(finished).toEqual([true]);
  });

  it('换目标语言、引擎或视频后缓存不命中，重新请求', async () => {
    const cache = new MemorySubtitleCacheStore();
    const video = mountVideo(0);
    const first = createFakeTransport();
    const { translator } = createTranslator(first, { video, cache });
    await translator.start(inputOf(makeCues(54)));
    for (const index of [0, 1, 2]) {
      first.completeBatch(index);
      await flush();
    }

    const cases: Array<Partial<SubtitleTranslationInput>> = [
      { targetLang: 'ja' },
      { engineId: 'baidu' },
      { videoId: VIDEO_B },
      { sourceLang: 'en' },
    ];
    for (const overrides of cases) {
      const next = createFakeTransport();
      const { translator: nextTranslator, logs } = createTranslator(next, { video, cache });
      await nextTranslator.start(inputOf(makeCues(54), overrides));
      expect(next.requests).toHaveLength(3);
      expect(logs.info().some((line) => line.includes('命中内存缓存'))).toBe(false);
    }
    // 这些会话还没有任何一批完成，缓存里不会出现对应键的条目
    expect(cache.get(cacheKeyOf(inputOf([], { targetLang: 'ja' })))).toBeNull();
    expect(cache.get(cacheKeyOf(inputOf([], { engineId: 'baidu' })))).toBeNull();
  });

  it('缓存里的译文按原文回填：原文对不上的条目不复用，已有译文的条目不覆盖', () => {
    const cues = makeCues(4);
    const hits = applyCachedTranslations(cues, [
      { start: 0, end: 1, text: 'line 0', translatedText: '第零句' },
      { start: 1, end: 2, text: 'line 3', translatedText: '' },
      { start: 2, end: 3, text: 'already changed', translatedText: '过期译文' },
    ]);
    expect(hits).toBe(1);
    expect(cues[0]!.translatedText).toBe('第零句');
    expect(cues[1]!.translatedText).toBeUndefined();
    expect(cues[3]!.translatedText).toBeUndefined();
    expect(applyCachedTranslations(cues, null)).toBe(0);
  });

  it('换目标语言后不沿用上一轮回填的译文：整份按新语言重翻；改回原语言时从内存缓存恢复', async () => {
    // 回归：新旧会话共用同一批字幕对象，旧的中文译文若不清掉，换语言后这些条目会被当成「已翻译」
    const fake = createFakeTransport();
    const video = mountVideo(0);
    const cache = new MemorySubtitleCacheStore();
    const { translator, logs } = createTranslator(fake, { video, cache });
    const input = inputOf(makeCues(60)); // 4 组
    await translator.start(input);
    for (const index of [0, 1]) {
      fake.completeBatch(index);
      await flush();
    }
    expect(input.cues[0]!.translatedText).toBe('译:line 0');
    expect(translator.getProgress()?.translated).toBe(36);

    await translator.start({ ...input, targetLang: 'ja' });
    expect(input.cues.some((cue) => cue.translatedText !== undefined)).toBe(false);
    expect(logs.info()).toContainEqual(expect.stringContaining('共 60 条 → 4 批'));
    expect(fake.requests.at(-1)!.targetLang).toBe('ja');
    for (const index of [0, 1, 2, 3]) {
      fake.completeBatch(index, (text) => `訳:${text}`);
      await flush();
    }
    expect(input.cues.every((cue) => cue.translatedText === `訳:${cue.text}`)).toBe(true);

    // 改回中文：日语译文清掉，之前翻好的两组从内存缓存恢复，剩下的重新请求
    await translator.start(input);
    expect(input.cues[0]!.translatedText).toBe('译:line 0');
    expect(input.cues[35]!.translatedText).toBe('译:line 35');
    expect(input.cues[36]!.translatedText).toBeUndefined();
    expect(input.cues.some((cue) => cue.translatedText?.startsWith('訳:'))).toBe(false);
    expect(logs.info()).toContainEqual(expect.stringContaining('命中内存缓存：36 / 60 条已有译文，待翻译 2 批'));
  });
});

// ==================== 取消与会话隔离 ====================

describe('subtitle/translator · 取消与会话隔离', () => {
  it('cancel：取消全部在途请求；即使结果仍然迟到也会被丢弃，不再回填字幕与缓存', async () => {
    // 传输层不尊重取消：模拟 CANCEL 没送达，后台照样把结果送回来
    const fake = createFakeTransport({ honorsCancel: false });
    const video = mountVideo(0);
    const cache = new MemorySubtitleCacheStore();
    const input = inputOf(makeCues(80)); // 5 组
    const progress: number[] = [];
    const { translator, logs } = createTranslator(fake, { video, cache, onProgress: (update) => progress.push(update.translated) });
    await translator.start(input);
    expect(fake.inFlight()).toEqual([0, 1, 2, 3, 4]);

    translator.cancel();
    expect(fake.cancelled).toEqual([undefined]);
    expect(logs.info()).toContainEqual(expect.stringContaining('已停止字幕翻译：中止 5 个在途批次'));
    expect(translator.getProgress()).toBeNull();

    const progressCount = progress.length;
    fake.requests.forEach((request) => request.resolve([]));
    await flush();
    expect(input.cues.some((cue) => cue.translatedText !== undefined)).toBe(false);
    expect(cache.get(cacheKeyOf(input))).toBeNull();
    expect(progress).toHaveLength(progressCount);

    // 取消后进度跳转不再触发派发
    video.setTime(timeOfCue(18 * 3));
    video.element.dispatchEvent(new Event('seeked'));
    await flush();
    expect(fake.dispatched()).toEqual([0, 1, 2, 3, 4]);
  });

  it('切换视频：旧会话的在途请求被取消，迟到的结果不会写进新视频的字幕', async () => {
    const fake = createFakeTransport({ honorsCancel: false });
    const video = mountVideo(0);
    const cache = new MemorySubtitleCacheStore();
    const { translator } = createTranslator(fake, { video, cache });
    const videoA = inputOf(makeCues(60)); // 4 组
    await translator.start(videoA);
    const staleRequest = fake.requests[0]!;

    const videoB = inputOf(makeCues(60), { videoId: VIDEO_B });
    await translator.start(videoB);
    expect(fake.cancelled).toEqual([undefined]);
    expect(fake.dispatched()).toEqual([0, 1, 2, 3, 0, 1, 2, 3]);
    // 新会话的请求号带新的 sessionId
    expect(fake.requests[4]!.requestId.startsWith('2-')).toBe(true);

    staleRequest.resolve(staleRequest.items.map((item) => ({ id: item.id, ok: true, data: { translatedText: '旧结果', engineId: 'mock', fromCache: false, usedFallback: false } })));
    await flush();
    expect(videoA.cues.some((cue) => cue.translatedText === '旧结果')).toBe(false);
    expect(videoB.cues.some((cue) => cue.translatedText !== undefined)).toBe(false);
    expect(cache.get(cacheKeyOf(videoA))).toBeNull();

    fake.completeBatch(0);
    await flush();
    expect(videoB.cues[0]!.translatedText).toBe('译:line 0');
    expect(videoA.cues[0]!.translatedText).toBeUndefined();
  });

  it('start 参数没变时重复调用不打断在途请求；字幕、语言或引擎变化后取消旧请求并按新参数重新开始', async () => {
    const fake = createFakeTransport();
    const video = mountVideo(0);
    const { translator } = createTranslator(fake, { video });
    const input = inputOf(makeCues(80)); // 5 组
    await translator.start(input);
    expect(fake.dispatched()).toEqual([0, 1, 2, 3, 4]);

    // 同一份字幕、同样的参数：不取消、不重发
    await translator.start(input);
    await translator.start({ ...input });
    expect(fake.requests).toHaveLength(5);
    expect(fake.cancelled).toEqual([]);

    // 重新截获的字幕是一份新的数组：视为新会话
    await translator.start(inputOf(makeCues(80)));
    expect(fake.cancelled).toEqual([undefined]);
    expect(fake.dispatched()).toEqual([0, 1, 2, 3, 4, 0, 1, 2, 3, 4]);

    // 目标语言或引擎变化：取消旧请求，按新参数重新开始
    await translator.start(inputOf(makeCues(80), { targetLang: 'ja', engineId: 'baidu' }));
    expect(fake.cancelled).toEqual([undefined, undefined]);
    const latest = fake.requests.at(-1)!;
    expect(latest.targetLang).toBe('ja');
    expect(latest.engineId).toBe('baidu');
  });

  it('dispose：取消全部在途请求并释放传输层', async () => {
    const fake = createFakeTransport();
    const video = mountVideo(0);
    const { translator } = createTranslator(fake, { video });
    await translator.start(inputOf(makeCues(54)));
    translator.dispose();
    expect(fake.cancelled).toContain(undefined);
    expect(fake.inFlight()).toEqual([]);
    expect(fake.isDisposed()).toBe(true);
  });

  it('连接意外断开：在途批次隔一会儿自动重连并重排，重连成功后正常完成', async () => {
    const fake = createFakeTransport();
    const video = mountVideo(0);
    const { translator, logs } = createTranslator(fake, { video });
    const input = inputOf(makeCues(60)); // 4 组

    // 第一波派发的 4 个请求全部按「连接断开」失败（一次断开会同时打断所有在途批次），之后重新派发的走正常替身
    let failuresLeft = 4;
    const originalTranslate = fake.transport.translate;
    fake.transport.translate = (request) => {
      if (failuresLeft === 0) return originalTranslate(request);
      failuresLeft -= 1;
      return Promise.reject(new SubtitleTransportError('disconnected', '与翻译后台的连接已断开'));
    };
    await translator.start(input);
    await waitFor(() => (fake.dispatched().includes(3) ? true : null));
    expect(logs.warn()).toContainEqual(expect.stringContaining('与翻译后台的连接中断，第 1 批稍后重试（第 1 次）'));
    expect(fake.dispatched()).toEqual([0, 1, 2, 3]);

    for (const index of [0, 1, 2, 3]) {
      fake.completeBatch(index);
      await flush();
    }
    expect(input.cues.every((cue) => cue.translatedText === `译:${cue.text}`)).toBe(true);
    expect(logs.info()).toContainEqual(expect.stringContaining('字幕翻译结束：60 条译文，成功 4 批，耗时'));
  });

  it('后台一直连不上：每批最多重排配置的次数后判失败，不会无限重连', async () => {
    // 回归：早期实现按时间窗口计重连次数，连接即断时会陷入微任务死循环
    const fake = createFakeTransport({ alwaysFailWith: 'disconnected' });
    const video = mountVideo(0);
    const { translator, logs } = createTranslator(fake, { video, config: { maxTransportRetries: 2 } });
    const input = inputOf(makeCues(60)); // 4 组

    await translator.start(input);
    await waitFor(() => (translator.getProgress()?.finished ? true : null));
    // 每组 1 次首发 + 2 次重排 = 3 次
    expect(fake.requests).toHaveLength(12);
    expect(translator.getProgress()).toMatchObject({ translated: 0, total: 60, batchesDone: 0, finished: true });
    expect(logs.warn()).toContainEqual(expect.stringContaining('第 1 批字幕翻译失败：与翻译后台的连接已断开'));
    await sleep(20);
    expect(fake.requests).toHaveLength(12);
  });

  it('后台明确拒绝（并发过多）：该批直接判失败并告警，其余批次继续', async () => {
    const fake = createFakeTransport({ alwaysFailWith: 'rejected' });
    const video = mountVideo(0);
    const { translator, logs } = createTranslator(fake, { video });
    await translator.start(inputOf(makeCues(60)));
    await waitFor(() => (translator.getProgress()?.finished ? true : null));
    expect(fake.requests).toHaveLength(4);
    expect(logs.warn().filter((line) => line.includes('字幕翻译失败'))).toHaveLength(4);
    expect(logs.warn()).toContainEqual(expect.stringContaining('在途请求过多'));
  });

  it('一批里个别条目失败：其余条目照常回填，该批记为失败并告警', async () => {
    const fake = createFakeTransport();
    const video = mountVideo(0);
    const { translator, logs } = createTranslator(fake, { video });
    const input = inputOf(makeCues(20));
    await translator.start(input);
    for (const request of fake.requests) {
      request.settled = true;
      request.resolve(
        request.items.map((item) =>
          item.text === 'line 3'
            ? { id: item.id, ok: false, error: { code: 'TIMEOUT', message: '超时', retryable: true } }
            : { id: item.id, ok: true, data: { translatedText: `译:${item.text}`, engineId: 'mock', fromCache: false, usedFallback: false } },
        ),
      );
    }
    await flush();
    expect(input.cues.filter((cue) => cue.translatedText !== undefined)).toHaveLength(19);
    expect(input.cues[3]!.translatedText).toBeUndefined();
    expect(logs.warn()).toContainEqual(expect.stringContaining('有 1 条未翻译成功'));
    expect(translator.getProgress()).toMatchObject({ translated: 19, total: 20, finished: true });
  });
});

// ==================== 传输层（Content → Background 长连接） ====================

describe('subtitle/transport · 长连接传输层', () => {
  const requestOf = (requestId: string, texts: string[]): SubtitleBatchTransportRequest => ({
    requestId,
    items: texts.map((text, index) => ({ id: `${requestId}-${index}`, text })),
    sourceLang: 'auto',
    targetLang: 'zh-CN',
    engineId: 'mock',
  });
  const resultOf = (request: SubtitleBatchTransportRequest): SubtitleBatchPortResponse => ({
    type: 'RESULT',
    requestId: request.requestId,
    results: request.items.map((item) => ({
      id: item.id,
      ok: true,
      data: { translatedText: `译:${item.text}`, engineId: 'mock', fromCache: false, usedFallback: false },
    })),
  });

  /** 传输层 + 一对互连端口；connect 按调用顺序返回 ports[0]、ports[1]… */
  function setup(...ports: Array<ReturnType<typeof chromeMock.createPortPair>>) {
    let call = 0;
    const connect = vi.fn(() => ports[Math.min(call++, ports.length - 1)]!.contentEnd as unknown as chrome.runtime.Port);
    const transport = createPortSubtitleBatchTransport({ connect });
    return { transport, connect, ports };
  }

  it('首次发送才建立端口；请求带 requestId、条目、语言与引擎，RESULT 到达后完成', async () => {
    const pair = chromeMock.createPortPair(PORT_SUBTITLE_BATCH);
    const { transport, connect } = setup(pair);
    expect(connect).not.toHaveBeenCalled();

    const request = requestOf('r1', ['hello', 'world']);
    const promise = transport.translate(request);
    expect(connect).toHaveBeenCalledTimes(1);
    // 请求由内容脚本这一端发出（posted 记录的是本端发出的消息）
    expect(pair.contentEnd.posted).toEqual([
      { type: 'TRANSLATE', requestId: 'r1', items: request.items, sourceLang: 'auto', targetLang: 'zh-CN', engineId: 'mock' },
    ]);
    expect(pair.backgroundEnd.posted).toEqual([]);

    pair.backgroundEnd.postMessage(resultOf(request));
    await expect(promise).resolves.toHaveLength(2);
    // 同一端口复用：再次发送不重新连接
    void transport.translate(requestOf('r2', ['again'])).catch(() => {});
    expect(connect).toHaveBeenCalledTimes(1);
  });

  it('按 requestId 取消：发送 CANCEL，该请求以 cancelled 结束，之后迟到的 RESULT 直接丢弃', async () => {
    const pair = chromeMock.createPortPair(PORT_SUBTITLE_BATCH);
    const { transport } = setup(pair);
    const request = requestOf('r1', ['hello']);
    const promise = transport.translate(request);

    transport.cancel('r1');
    await expect(promise).rejects.toMatchObject({ failure: 'cancelled', requestId: 'r1' });
    expect(pair.contentEnd.posted).toEqual([
      expect.objectContaining({ type: 'TRANSLATE' }),
      { type: 'CANCEL', requestId: 'r1' },
    ]);

    // 迟到的结果不会影响别的请求，端口保持连接
    pair.backgroundEnd.postMessage(resultOf(request));
    await flush();
    const other = transport.translate(requestOf('r2', ['other']));
    pair.backgroundEnd.postMessage(resultOf(requestOf('r2', ['other'])));
    await expect(other).resolves.toHaveLength(1);
    expect(pair.contentEnd.connected).toBe(true);
  });

  it('取消全部：发送 CANCEL 并断开端口，在途请求以 cancelled 结束；下次发送重新建立端口', async () => {
    const first = chromeMock.createPortPair(PORT_SUBTITLE_BATCH);
    const second = chromeMock.createPortPair(PORT_SUBTITLE_BATCH);
    const { transport, connect } = setup(first, second);
    const pendingA = transport.translate(requestOf('a', ['one']));
    const pendingB = transport.translate(requestOf('b', ['two']));

    transport.cancel();
    await expect(pendingA).rejects.toMatchObject({ failure: 'cancelled' });
    await expect(pendingB).rejects.toMatchObject({ failure: 'cancelled' });
    expect(first.contentEnd.posted.at(-1)).toEqual({ type: 'CANCEL' });
    expect(first.contentEnd.connected).toBe(false);

    const next = transport.translate(requestOf('c', ['three']));
    expect(connect).toHaveBeenCalledTimes(2);
    second.backgroundEnd.postMessage(resultOf(requestOf('c', ['three'])));
    await expect(next).resolves.toHaveLength(1);
  });

  it('端口断开（后台被回收或扩展重载）：在途请求以 disconnected 结束，不抛未处理异常', async () => {
    const pair = chromeMock.createPortPair(PORT_SUBTITLE_BATCH);
    const { transport } = setup(pair);
    const pending = transport.translate(requestOf('r1', ['hello']));
    pair.backgroundEnd.disconnect();
    await expect(pending).rejects.toMatchObject({ failure: 'disconnected' });
  });

  it('后台回传 ABORTED / REJECTED；结构不合法的响应忽略', async () => {
    const pair = chromeMock.createPortPair(PORT_SUBTITLE_BATCH);
    const { transport } = setup(pair);

    const aborted = transport.translate(requestOf('a', ['one']));
    pair.backgroundEnd.postMessage({ type: 'ABORTED', requestId: 'a' });
    await expect(aborted).rejects.toMatchObject({ failure: 'cancelled' });

    const rejected = transport.translate(requestOf('b', ['two']));
    pair.backgroundEnd.postMessage({ type: 'REJECTED', requestId: 'b', error: { code: 'RATE_LIMITED', message: '太多请求', retryable: true } });
    await expect(rejected).rejects.toMatchObject({ failure: 'rejected', message: '太多请求' });

    const pending = transport.translate(requestOf('c', ['three']));
    for (const invalid of ['not-an-object', { type: 'RESULT', requestId: 'c', results: 'oops' }, { type: 'RESULT', requestId: 'unknown', results: [] }]) {
      pair.backgroundEnd.postMessage(invalid);
    }
    await flush();
    pair.backgroundEnd.postMessage({ type: 'RESULT', requestId: 'c', results: [{ id: 'c-0', ok: false }] });
    const results = await pending;
    expect(results).toEqual([{ id: 'c-0', ok: false }]);
  });

  it('无法建立连接（扩展被重新加载后旧页面上下文失效）：按 unavailable 失败；dispose 后不再发送', async () => {
    const connect = vi.fn(() => {
      throw new Error('Extension context invalidated.');
    });
    const transport = createPortSubtitleBatchTransport({ connect });
    await expect(transport.translate(requestOf('r1', ['hello']))).rejects.toMatchObject({ failure: 'unavailable' });

    transport.dispose();
    await expect(transport.translate(requestOf('r2', ['hello']))).rejects.toMatchObject({ failure: 'unavailable' });
    expect(connect).toHaveBeenCalledTimes(1);
  });

  it('端口在后台没有监听时立即断开：请求以 disconnected 结束', async () => {
    // chrome.runtime.connect 的替身在没有任何 onConnect 监听器时模拟真实浏览器行为
    const port = chrome.runtime.connect({ name: PORT_SUBTITLE_BATCH }) as unknown as MockPort;
    const transport = createPortSubtitleBatchTransport({ connect: () => port as unknown as chrome.runtime.Port });
    const pending = transport.translate(requestOf('r1', ['hello']));
    await expect(pending).rejects.toMatchObject({ failure: 'disconnected' });
  });
});

// ==================== 控制器接入 ====================

describe('subtitle/controller · 翻译调度接入', () => {
  const WATCH_A = `${ORIGIN}/watch?v=${VIDEO_A}`;
  const WATCH_B = `${ORIGIN}/watch?v=${VIDEO_B}`;
  const TRACK_A = 'a.en';

  /** 生成一段自动生成字幕：每 2 秒一句以句号结尾的话，归一化后一句一条 */
  function asrBody(sentences: number): string {
    return JSON.stringify({
      wireMagic: 'pb3',
      events: Array.from({ length: sentences }, (_, index) => ({
        tStartMs: index * 2000,
        dDurationMs: 1500,
        segs: [{ utf8: `Sentence number ${index} ends here.` }],
      })),
    });
  }

  const setPageUrl = (url: string): void => {
    (window as unknown as { happyDOM: { setURL(nextUrl: string): void } }).happyDOM.setURL(url);
  };

  const dispatchNotice = (notice: SubtitleBridgeNotice): void => {
    window.dispatchEvent(
      new MessageEvent('message', { data: notice, origin: window.location.origin, source: window as WindowProxy }),
    );
  };

  const captureNotice = (overrides: Partial<SubtitleCapturePayload> = {}): SubtitleBridgeNotice => ({
    channel: SUBTITLE_BRIDGE_CHANNEL,
    version: SUBTITLE_BRIDGE_VERSION,
    type: 'CAPTURE',
    payload: {
      videoId: VIDEO_A,
      trackId: TRACK_A,
      languageCode: 'en',
      isAutoGenerated: true,
      translatedToLanguage: '',
      url: `https://www.youtube.com/api/timedtext?v=${VIDEO_A}&lang=en&kind=asr&sig=SIG`,
      source: 'intercept-fetch',
      format: 'json3',
      body: asrBody(40),
      ...overrides,
    },
  });

  const settingsWith = (overrides: Partial<GeneralSettings> = {}): typeof DEFAULT_SYNC_STORAGE => ({
    ...DEFAULT_SYNC_STORAGE,
    general: { ...DEFAULT_SYNC_STORAGE.general, ...overrides },
  });

  let fake: FakeTransportFactory;
  let logs: ReturnType<typeof createLogger>;
  let settings: ReturnType<typeof settingsWith>;

  const createController = (): SubtitleController => {
    controller = new SubtitleController({
      adapter: youtubeSubtitleAdapter,
      getSettings: () => settings,
      handshakeTimeoutMs: 40,
      transport: fake.transport,
      cache: new MemorySubtitleCacheStore(),
      logger: logs.logger,
      translatorConfig: { batchSize: 10 },
    });
    return controller;
  };

  beforeEach(() => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'debug').mockImplementation(() => {});
    setPageUrl(WATCH_A);
    mountVideo(0);
    fake = createFakeTransport();
    logs = createLogger();
    settings = settingsWith();
  });

  it('采用字幕后自动启动翻译，译文回填到字幕；全部完成后报告进度', async () => {
    const instance = createController();
    instance.start();
    dispatchNotice(captureNotice());
    await flush();

    // 40 条、每批 10 条：优先窗口 0~2 + 后台 3
    expect(fake.dispatched()).toEqual([0, 1, 2, 3]);
    expect(instance.getTranslationProgress()).toMatchObject({ translated: 0, total: 40, finished: false });

    for (const index of [0, 1, 2, 3]) {
      fake.completeBatch(index);
      await flush();
    }
    const cues = instance.getCurrentCues();
    expect(cues).toHaveLength(40);
    expect(cues.every((cue) => cue.translatedText === `译:${cue.text}`)).toBe(true);
    expect(instance.getTranslationProgress()).toMatchObject({ translated: 40, total: 40, finished: true });
    expect(logs.info()).toContainEqual(expect.stringContaining('首批译文完成：10 条'));
  });

  it('切集时中止上一个视频的在途翻译，迟到结果被丢弃；新视频的字幕到达后重新开始', async () => {
    const instance = createController();
    instance.start();
    dispatchNotice(captureNotice());
    await flush();
    const staleCues = instance.getCurrentCues();
    expect(fake.inFlight()).toEqual([0, 1, 2, 3]);

    setPageUrl(WATCH_B);
    window.dispatchEvent(new Event('yt-navigate-finish'));
    await waitFor(() => (instance.getCurrentVideoId() === VIDEO_B ? true : null));
    expect(fake.cancelled).toEqual([undefined]);
    expect(logs.info()).toContainEqual(expect.stringContaining('已停止字幕翻译：中止 4 个在途批次'));
    expect(instance.getTranslationProgress()).toBeNull();

    // 上一个视频的结果这时才到：不回填
    for (const request of fake.requests) {
      request.settled = true;
      request.resolve(request.items.map((item) => ({ id: item.id, ok: true, data: { translatedText: '旧结果', engineId: 'mock', fromCache: false, usedFallback: false } })));
    }
    await flush();
    expect(staleCues.some((cue) => cue.translatedText !== undefined)).toBe(false);

    dispatchNotice(captureNotice({ videoId: VIDEO_B, trackId: 'a.en', url: `https://www.youtube.com/api/timedtext?v=${VIDEO_B}` }));
    await waitFor(() => (fake.dispatched().length > 4 ? true : null));
    expect(fake.dispatched().slice(4)).toEqual([0, 1, 2, 3]);
  });

  it('stop 时取消在途翻译并清空；再次 start 后命中内存缓存，不重复请求已完成的批次', async () => {
    const cache = new MemorySubtitleCacheStore();
    controller = new SubtitleController({
      adapter: youtubeSubtitleAdapter,
      getSettings: () => settings,
      handshakeTimeoutMs: 40,
      transport: fake.transport,
      cache,
      logger: logs.logger,
      translatorConfig: { batchSize: 20 },
    });
    const instance = controller;
    instance.start();
    dispatchNotice(captureNotice());
    await flush();
    fake.completeBatch(0);
    await flush();
    expect(instance.getCurrentCues().filter((cue) => cue.translatedText).length).toBe(20);

    instance.stop();
    expect(fake.cancelled).toEqual([undefined]);
    expect(instance.getCurrentCues()).toHaveLength(0);
    expect(instance.getTranslationProgress()).toBeNull();

    instance.start();
    dispatchNotice(captureNotice());
    await flush();
    // 20 条已有译文：只剩第 2 组需要翻译
    expect(fake.dispatched().slice(-1)).toEqual([1]);
    expect(logs.info()).toContainEqual(expect.stringContaining('命中内存缓存：20 / 40 条已有译文，待翻译 1 批'));
  });

  it('设置变化：目标语言或引擎变了才取消在途并按新参数重新安排，参数没变不打断；旧译文不沿用', async () => {
    const instance = createController();
    instance.start();
    dispatchNotice(captureNotice());
    await flush();
    const before = fake.requests.length;

    instance.syncSettings();
    instance.syncSettings();
    expect(fake.requests).toHaveLength(before);
    expect(fake.cancelled).toEqual([]);

    // 先翻完第一批，得到一批中文译文
    fake.completeBatch(0);
    await flush();
    expect(instance.getCurrentCues().filter((cue) => cue.translatedText?.startsWith('译:'))).toHaveLength(10);

    settings = settingsWith({ targetLang: 'ja' });
    instance.syncSettings();
    await flush();
    expect(fake.cancelled).toEqual([undefined]);
    expect(fake.requests.at(-1)!.targetLang).toBe('ja');
    // 旧的中文译文被清掉：全部 40 条按日语重新翻译
    expect(instance.getCurrentCues().some((cue) => cue.translatedText !== undefined)).toBe(false);
    expect(logs.info()).toContainEqual(expect.stringContaining('共 40 条 → 4 批'));
    expect(fake.inFlight()).toEqual([0, 1, 2, 3]);

    settings = settingsWith({ targetLang: 'ja', activeEngineId: 'baidu' });
    instance.syncSettings();
    await flush();
    expect(fake.cancelled).toEqual([undefined, undefined]);
    expect(fake.requests.at(-1)!.engineId).toBe('baidu');
    expect(fake.requests.at(-1)!.targetLang).toBe('ja');
  });

  it('拦截器重发同一份字幕时不重新采用，在途翻译不中断；内容真的变了才重新解析并重新开始', async () => {
    const instance = createController();
    instance.start();
    dispatchNotice(captureNotice());
    await flush();
    const requestCount = fake.requests.length;
    const adoptedCues = instance.getCurrentCues();

    // 握手、补拉、切集后的定时刷新都会把最近一次字幕原样重放
    dispatchNotice(captureNotice());
    await flush();
    expect(instance.getCurrentCues()).toBe(adoptedCues);
    expect(fake.requests).toHaveLength(requestCount);
    expect(fake.cancelled).toEqual([]);
    expect(console.debug).toHaveBeenCalledWith(expect.stringContaining('字幕内容未变化，继续当前翻译'));

    dispatchNotice(captureNotice({ body: asrBody(20) }));
    await waitFor(() => (instance.getCurrentCues().length === 20 ? true : null));
    expect(fake.cancelled).toEqual([undefined]);
    expect(fake.dispatched().slice(-2)).toEqual([0, 1]);
  });

  it('字幕语种与目标语言相同（如中文视频译成中文）时不启动翻译', async () => {
    const instance = createController();
    instance.start();
    dispatchNotice(captureNotice({ languageCode: 'zh-Hans' }));
    await flush();
    expect(fake.requests).toHaveLength(0);
    expect(instance.getCurrentCues()).toHaveLength(40);
    expect(instance.getTranslationProgress()).toBeNull();
    expect(console.info).toHaveBeenCalledWith(expect.stringContaining('字幕语种（zh-Hans）与目标语言相同，无需翻译'));
  });

  it('观看过程中把目标语言切换为与字幕相同的语种时，syncSettings 应中止在途翻译且不再发请求', async () => {
    const instance = createController();
    instance.start();
    dispatchNotice(captureNotice({ languageCode: 'en' }));
    await flush();
    expect(fake.inFlight()).toEqual([0, 1, 2, 3]);
    const before = fake.requests.length;

    settings = settingsWith({ targetLang: 'en' });
    instance.syncSettings();
    await flush();
    expect(fake.cancelled).toEqual([undefined]);
    expect(fake.requests).toHaveLength(before);
    expect(instance.getTranslationProgress()).toBeNull();
  });

  it('全部命中内存缓存时，结束日志应统计真实的已译条数（而非 0 条）', async () => {
    const cache = new MemorySubtitleCacheStore();
    controller = new SubtitleController({
      adapter: youtubeSubtitleAdapter,
      getSettings: () => settings,
      handshakeTimeoutMs: 40,
      transport: fake.transport,
      cache,
      logger: logs.logger,
      translatorConfig: { batchSize: 20 },
    });
    const instance = controller;
    instance.start();
    dispatchNotice(captureNotice());
    await flush();
    fake.completeBatch(0);
    fake.completeBatch(1);
    await flush();

    instance.stop();
    logs.info().length = 0;

    instance.start();
    dispatchNotice(captureNotice());
    await flush();
    expect(logs.info()).toContainEqual(expect.stringContaining('字幕翻译结束：40 条译文'));
  });

  it('isSameSubtitleLanguage：只比较主语言标签，目标语言为 auto 时不做判断', () => {
    expect(isSameSubtitleLanguage('zh', 'zh-CN')).toBe(true);
    expect(isSameSubtitleLanguage('zh-Hans', 'zh-CN')).toBe(true);
    expect(isSameSubtitleLanguage('en-US', 'en')).toBe(true);
    expect(isSameSubtitleLanguage('en', 'zh-CN')).toBe(false);
    expect(isSameSubtitleLanguage('en', 'auto')).toBe(false);
    expect(isSameSubtitleLanguage('', 'en')).toBe(false);
  });
});
