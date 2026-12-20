/**
 * 字幕批量翻译调度器（ISOLATED World）
 *
 * 职责：把归一化后的字幕按 15~20 条 / 约 2000 字符打包，围绕当前播放位置排优先级，
 * 经传输层交给后台翻译，把译文回填到字幕并增量写入内存缓存。
 *
 * 优先级：
 * - 优先窗口 = 播放位置所在分组及其后 1~2 组，始终最先派发，且不占后台补齐的并发名额；
 * - 其余分组以固定低并发（默认 2）按时间顺序在后台静默补齐；
 * - 拖动进度条（seeked）时重新定位窗口，新位置的分组立即插到最前面。
 *
 * 隔离：每次 start() 产生递增的 sessionId，取消或切换会话后到达的迟到结果一律丢弃。
 *
 * 本文件只做调度，不渲染任何界面；译文直接回填到传入的 SubtitleCue 上，供后续浮层读取。
 */

import type { BatchTranslateItemResult, EngineId, LanguageCode } from '../../../utils/types';
import {
  SubtitleTransportError,
  type SubtitleBatchTransport,
  type SubtitleBatchTransportRequest,
} from './transport';
import type { ISubtitleAdapter, ISubtitleCacheStore, SubtitleCacheKey, SubtitleCue } from './types';
import { VideoElementWatcher } from './video-binding';

export interface SubtitleTranslatorConfig {
  /** 每批条数上限（默认 18） */
  batchSize: number;
  /** 单批总字符上限（默认 2000） */
  maxBatchChars: number;
  /** 播放位置之后优先翻译的批数（默认 2） */
  lookaheadBatches: number;
  /** 后台补齐其余分组的并发数（默认 2） */
  backgroundConcurrency: number;
  /** 在途请求总数上限，防止连续拖动进度条时请求越积越多 */
  maxInFlight: number;
  /**
   * 进度跳转时是否取消已落在优先窗口之外的低优在途批次（默认关闭）。
   * 开启后新位置能更快拿到译文，但被取消的请求已经消耗的 Token 就浪费了
   */
  preemptOnSeek: boolean;
  /**
   * 与后台的连接意外断开（Service Worker 被回收、扩展重载）时，单批最多自动重新排队的次数。
   * 超过后判为失败，避免后台一直起不来时无限重连
   */
  maxTransportRetries: number;
}

export const DEFAULT_SUBTITLE_TRANSLATOR_CONFIG: Readonly<SubtitleTranslatorConfig> = {
  batchSize: 18,
  maxBatchChars: 2000,
  lookaheadBatches: 2,
  backgroundConcurrency: 2,
  maxInFlight: 8,
  preemptOnSeek: false,
  maxTransportRetries: 2,
};

/** 分组条数的硬上限：末批并入上一批时也不能超过它 */
const HARD_MAX_BATCH_SIZE = 20;
/** 末批不超过这么多条时，并入上一批以减少请求次数 */
const TAIL_MERGE_MAX_ITEMS = 3;
/** 连接断开后隔一会儿再重连：给后台 Service Worker 一点重新启动的时间 */
const RECONNECT_DELAY_MS = 300;

export interface SubtitleTranslationInput {
  videoId: string;
  trackId: string;
  cues: SubtitleCue[];
  sourceLang: LanguageCode;
  targetLang: LanguageCode;
  engineId: EngineId;
}

export interface SubtitleTranslatorProgress {
  sessionId: number;
  /** 已有译文的条数 / 需要翻译的总条数 */
  translated: number;
  total: number;
  batchesDone: number;
  batchesTotal: number;
  finished: boolean;
}

export interface SubtitleLogger {
  debug(message: string): void;
  info(message: string): void;
  warn(message: string): void;
}

export interface SubtitleTranslatorOptions {
  /** 取当前 <video> 元素：播放器可能稍后才挂载，也可能在切集后被替换 */
  adapter: ISubtitleAdapter;
  cache: ISubtitleCacheStore;
  transport: SubtitleBatchTransport;
  config?: Partial<SubtitleTranslatorConfig>;
  logger?: SubtitleLogger;
  onProgress?: (progress: SubtitleTranslatorProgress) => void;
  /** 视频元素未挂载时的重试间隔；仅单测需要缩短 */
  videoBindRetryMs?: number;
  /** 连接断开后的重连间隔；仅单测需要缩短 */
  reconnectDelayMs?: number;
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function resolveConfig(config?: Partial<SubtitleTranslatorConfig>): SubtitleTranslatorConfig {
  const defaults = DEFAULT_SUBTITLE_TRANSLATOR_CONFIG;
  const lookaheadBatches = clampInt(config?.lookaheadBatches, defaults.lookaheadBatches, 0, 10);
  const backgroundConcurrency = clampInt(
    config?.backgroundConcurrency,
    defaults.backgroundConcurrency,
    1,
    6,
  );
  return {
    batchSize: clampInt(config?.batchSize, defaults.batchSize, 1, HARD_MAX_BATCH_SIZE),
    maxBatchChars: clampInt(config?.maxBatchChars, defaults.maxBatchChars, 200, 8000),
    lookaheadBatches,
    backgroundConcurrency,
    // 优先窗口必须能整体立即派发，否则窗口会和自己抢在途名额
    maxInFlight: Math.max(
      clampInt(config?.maxInFlight, defaults.maxInFlight, 1, 32),
      lookaheadBatches + 1 + backgroundConcurrency,
    ),
    preemptOnSeek: config?.preemptOnSeek ?? defaults.preemptOnSeek,
    maxTransportRetries: clampInt(config?.maxTransportRetries, defaults.maxTransportRetries, 0, 5),
  };
}

/** 需要翻译的条目：有原文且还没有译文 */
export function needsTranslation(cue: SubtitleCue): boolean {
  if (typeof cue.text !== 'string' || cue.text.trim().length === 0) return false;
  return !(typeof cue.translatedText === 'string' && cue.translatedText.trim().length > 0);
}

function countChars(cues: readonly SubtitleCue[]): number {
  let total = 0;
  for (const cue of cues) total += cue.text.trim().length;
  return total;
}

/**
 * 把按时间排好序的字幕顺序打包：
 * - 每批最多 batchSize 条，且总字符不超过 maxBatchChars；
 * - 单条超长字幕独占一批（无法再拆）；
 * - 末批过小（≤ 3 条）且合并后不超过 20 条 / 字符上限时并入上一批，减少请求次数。
 * 分组保持原顺序，各组首尾相接覆盖全部字幕
 */
export function chunkSubtitleCues(
  cues: readonly SubtitleCue[],
  config: { batchSize?: number; maxBatchChars?: number } = {},
): SubtitleCue[][] {
  const { batchSize, maxBatchChars } = resolveConfig(config);
  const groups: SubtitleCue[][] = [];
  let current: SubtitleCue[] = [];
  let currentChars = 0;

  for (const cue of cues) {
    const length = cue.text.trim().length;
    if (
      current.length > 0 &&
      (current.length >= batchSize || currentChars + length > maxBatchChars)
    ) {
      groups.push(current);
      current = [];
      currentChars = 0;
    }
    current.push(cue);
    currentChars += length;
  }
  if (current.length > 0) groups.push(current);

  const last = groups[groups.length - 1];
  const previous = groups[groups.length - 2];
  if (
    last &&
    previous &&
    last.length <= TAIL_MERGE_MAX_ITEMS &&
    previous.length + last.length <= HARD_MAX_BATCH_SIZE &&
    countChars(previous) + countChars(last) <= maxBatchChars
  ) {
    groups.splice(groups.length - 2, 2, [...previous, ...last]);
  }
  return groups;
}

/** 把内存缓存里的译文按原文回填到字幕上，返回命中条数；原文对不上的条目不复用 */
export function applyCachedTranslations(cues: readonly SubtitleCue[], cached: readonly SubtitleCue[] | null): number {
  if (!cached || cached.length === 0) return 0;
  const translatedByText = new Map<string, string>();
  for (const entry of cached) {
    if (!entry || typeof entry.text !== 'string' || typeof entry.translatedText !== 'string') {
      continue;
    }
    const text = entry.text.trim();
    const translatedText = entry.translatedText.trim();
    if (text && translatedText) translatedByText.set(text, translatedText);
  }

  let hits = 0;
  for (const cue of cues) {
    if (!needsTranslation(cue)) continue;
    const translatedText = translatedByText.get(cue.text.trim());
    if (translatedText) {
      cue.translatedText = translatedText;
      hits += 1;
    }
  }
  return hits;
}

interface BatchLike {
  readonly cues: readonly SubtitleCue[];
}

/**
 * 定位播放时间所在的分组：落在两组之间的空隙时取后面的分组，越过末尾时取最后一组
 */
export function findSubtitleBatchIndex(batches: readonly BatchLike[], currentTime: number): number {
  if (batches.length === 0) return -1;
  const time = Number.isFinite(currentTime) && currentTime > 0 ? currentTime : 0;
  let low = 0;
  let high = batches.length - 1;
  // 分组按时间排序且互不重叠：找第一个结束时间不早于播放位置的分组
  while (low < high) {
    const middle = (low + high) >> 1;
    const cues = batches[middle]?.cues;
    const end = cues && cues.length > 0 ? cues[cues.length - 1]!.end : 0;
    if (end >= time) high = middle;
    else low = middle + 1;
  }
  return low;
}

/**
 * 以播放位置所在的分组为锚点排序：
 * priority = 锚点及其后 lookahead 组；background = 窗口之后的各组（时间正序），再是锚点之前的各组
 */
export function orderSubtitleBatches<T>(
  batches: readonly T[],
  anchorIndex: number,
  lookaheadBatches: number,
): { priority: T[]; background: T[] } {
  if (batches.length === 0) return { priority: [], background: [] };
  const anchor = anchorIndex < 0 ? 0 : Math.min(anchorIndex, batches.length - 1);
  const windowEnd = Math.min(batches.length - 1, anchor + Math.max(0, lookaheadBatches));
  return {
    priority: batches.slice(anchor, windowEnd + 1),
    background: [...batches.slice(windowEnd + 1), ...batches.slice(0, anchor)],
  };
}

export function formatSubtitleTime(seconds: number): string {
  const total = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const pad = (value: number): string => String(value).padStart(2, '0');
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(secs)}` : `${pad(minutes)}:${pad(secs)}`;
}

type SubtitleBatchState = 'pending' | 'in-flight' | 'done' | 'failed';

interface SubtitleBatch {
  readonly index: number;
  /** 本组第一条在整份字幕里的下标，用作请求里的条目 ID */
  readonly firstCueIndex: number;
  readonly cues: SubtitleCue[];
  state: SubtitleBatchState;
  /** 每次派发自增：只接受当前这一轮的结果 */
  attempt: number;
  /** 在途请求的 ID，用于按批取消 */
  requestId: string | null;
  /** 因连接意外断开而重新排队的次数 */
  transportFailures: number;
  /** 最近一次派发的序号：越小说明越早开始、多半已在引擎侧执行 */
  dispatchOrder: number;
}

interface PendingItem {
  id: string;
  cue: SubtitleCue;
}

interface TranslationSession {
  readonly id: number;
  readonly input: SubtitleTranslationInput;
  readonly cacheKey: SubtitleCacheKey;
  readonly cues: SubtitleCue[];
  readonly batches: SubtitleBatch[];
  /** 播放位置所在的分组下标 */
  anchorIndex: number;
  /** 内存缓存读取完成前不派发，避免重复请求已有译文的条目 */
  ready: boolean;
  stopped: boolean;
  readonly startedAt: number;
  translatedCount: number;
  firstBatchDone: boolean;
  finished: boolean;
  /** 派发序号发生器 */
  dispatchSeq: number;
}

function pendingItems(batch: SubtitleBatch): PendingItem[] {
  const items: PendingItem[] = [];
  for (let offset = 0; offset < batch.cues.length; offset += 1) {
    const cue = batch.cues[offset]!;
    if (needsTranslation(cue)) items.push({ id: String(batch.firstCueIndex + offset), cue });
  }
  return items;
}

function isSameInput(a: SubtitleTranslationInput, b: SubtitleTranslationInput): boolean {
  return (
    a.videoId === b.videoId &&
    a.trackId === b.trackId &&
    a.sourceLang === b.sourceLang &&
    a.targetLang === b.targetLang &&
    a.engineId === b.engineId &&
    a.cues === b.cues
  );
}

export class SubtitleTranslator {
  private readonly adapter: ISubtitleAdapter;
  private readonly cache: ISubtitleCacheStore;
  private readonly transport: SubtitleBatchTransport;
  private readonly config: SubtitleTranslatorConfig;
  private readonly logger: SubtitleLogger;
  private readonly onProgress: ((progress: SubtitleTranslatorProgress) => void) | undefined;
  private readonly watcher: VideoElementWatcher;
  private readonly reconnectDelayMs: number;

  private session: TranslationSession | null = null;
  private nextSessionId = 1;
  /** 会话刚开始时的那次绑定不触发重排：紧接着的 pump 本来就会按当前播放位置排优先级 */
  private suppressBoundNotification = false;

  constructor(options: SubtitleTranslatorOptions) {
    this.adapter = options.adapter;
    this.cache = options.cache;
    this.transport = options.transport;
    this.config = resolveConfig(options.config);
    this.logger = options.logger ?? console;
    this.onProgress = options.onProgress;
    this.reconnectDelayMs = options.reconnectDelayMs ?? RECONNECT_DELAY_MS;
    this.watcher = new VideoElementWatcher({
      getVideoElement: () => this.adapter.getVideoElement(),
      events: ['seeked', 'timeupdate'],
      onEvent: (_type, video) => this.notifySeek(video.currentTime),
      // 播放器晚挂载、或切集后 <video> 被换成新元素：按新元素的播放位置重新排优先级
      onBound: (video) => {
        if (this.suppressBoundNotification) {
          this.suppressBoundNotification = false;
          return;
        }
        this.notifySeek(video.currentTime);
      },
      retryMs: options.videoBindRetryMs,
    });
  }

  /** 当前会话的进度；没有进行中的会话时返回 null */
  getProgress(): SubtitleTranslatorProgress | null {
    const session = this.session;
    if (!session || session.stopped) return null;
    return this.buildProgress(session);
  }

  /**
   * 启动一轮翻译：取消上一轮，读取内存缓存后按播放位置排优先级。
   * 视频、轨道、语言对、引擎与字幕都没变时重复调用无副作用（不会打断在途请求）
   */
  start(input: SubtitleTranslationInput): Promise<void> {
    const current = this.session;
    if (current && !current.stopped && isSameInput(current.input, input)) {
      return Promise.resolve();
    }
    this.cancel();

    const cues = input.cues;
    // 新一轮会话开始时，字幕上已有的译文一律不沿用：它们属于上一轮的语言对 / 引擎，
    // 换了目标语言还留着的话，这些条目会被当成「已翻译」而永远不再翻译。
    // 本轮真正能复用的译文由下面按本轮缓存键从内存缓存恢复
    for (const cue of cues) delete cue.translatedText;

    let firstCueIndex = 0;
    const batches: SubtitleBatch[] = chunkSubtitleCues(cues, this.config).map((batchCues, index) => {
      const batch: SubtitleBatch = {
        index,
        firstCueIndex,
        cues: batchCues,
        state: 'pending',
        attempt: 0,
        requestId: null,
        transportFailures: 0,
        dispatchOrder: 0,
      };
      firstCueIndex += batchCues.length;
      return batch;
    });
    const session: TranslationSession = {
      id: this.nextSessionId,
      input: { ...input },
      cacheKey: {
        videoId: input.videoId,
        trackId: input.trackId,
        sourceLang: input.sourceLang,
        targetLang: input.targetLang,
        engineId: input.engineId,
      },
      cues,
      batches,
      anchorIndex: -1,
      ready: false,
      stopped: false,
      startedAt: Date.now(),
      translatedCount: 0,
      firstBatchDone: false,
      finished: false,
      dispatchSeq: 0,
    };
    this.nextSessionId += 1;
    this.session = session;
    return this.loadCacheAndRun(session);
  }

  /** 播放位置变化（seeked / 跳转）：立即把新位置所在的分组提到最前 */
  notifySeek(currentTime: number): void {
    const session = this.session;
    if (!session || session.stopped || !session.ready || session.finished) return;

    const anchor = findSubtitleBatchIndex(session.batches, currentTime);
    if (anchor === session.anchorIndex) return;
    session.anchorIndex = anchor;

    const { priority } = orderSubtitleBatches(session.batches, anchor, this.config.lookaheadBatches);
    if (priority.some((batch) => batch.state === 'pending')) {
      const first = priority[0]!;
      const last = priority[priority.length - 1]!;
      this.logger.info(
        `进度变化 ${formatSubtitleTime(currentTime)}：第 ${first.index + 1}~${last.index + 1} 批提升为优先翻译`,
      );
    }

    if (this.config.preemptOnSeek) {
      const windowIndexes = new Set(priority.map((batch) => batch.index));
      const waitingInWindow = priority.filter((batch) => batch.state === 'pending').length;
      if (waitingInWindow > 0) {
        // 只取消最近派发的几个低优批次（数量与新窗口待派发的相当）：
        // 它们多半还排在引擎的并发队列里没真正开始，取消的代价最小；早就在跑的让它们跑完
        const victims = session.batches
          .filter(
            (batch) =>
              batch.state === 'in-flight' && batch.requestId !== null && !windowIndexes.has(batch.index),
          )
          .sort((a, b) => b.dispatchOrder - a.dispatchOrder)
          .slice(0, waitingInWindow);
        if (victims.length > 0) {
          for (const batch of victims) this.transport.cancel(batch.requestId ?? undefined);
          this.logger.info(`已取消 ${victims.length} 个低优先级在途批次`);
        }
      }
    }

    this.pump(session);
  }

  /** 取消当前会话：清空队列、中止在途请求、解绑视频监听；迟到结果一律丢弃 */
  cancel(): void {
    const session = this.session;
    this.session = null;
    this.watcher.stop();
    if (!session) return;
    session.stopped = true;

    let inFlight = 0;
    for (const batch of session.batches) {
      if (batch.state !== 'in-flight') continue;
      batch.state = 'pending';
      batch.requestId = null;
      inFlight += 1;
    }
    this.transport.cancel();
    if (inFlight > 0) {
      this.logger.info(`已停止字幕翻译：中止 ${inFlight} 个在途批次`);
    }
  }

  dispose(): void {
    this.cancel();
    this.transport.dispose();
  }

  private isCurrent(session: TranslationSession): boolean {
    return this.session === session && !session.stopped;
  }

  private async loadCacheAndRun(session: TranslationSession): Promise<void> {
    let cached: SubtitleCue[] | null = null;
    try {
      cached = await this.cache.get(session.cacheKey);
    } catch {
      // 缓存不可用不影响翻译
    }
    if (!this.isCurrent(session)) return;

    const hits = applyCachedTranslations(session.cues, cached);
    session.translatedCount = hits;
    let pendingBatches = 0;
    for (const batch of session.batches) {
      if (pendingItems(batch).length === 0) batch.state = 'done';
      else pendingBatches += 1;
    }
    session.ready = true;

    const total = session.cues.filter(needsTranslation).length + hits;
    this.logger.info(
      `开始翻译字幕：共 ${total} 条 → ${session.batches.length} 批` +
        `（每批最多 ${this.config.batchSize} 条 / ${this.config.maxBatchChars} 字符），` +
        `目标语言 ${session.input.targetLang}，引擎 ${session.input.engineId}`,
    );
    if (hits > 0) {
      this.logger.info(`命中内存缓存：${hits} / ${total} 条已有译文，待翻译 ${pendingBatches} 批`);
    }

    // 已有 <video> 时立即绑定；播放器还没挂载则由监听器定时重试，绑上后按当前播放位置重排
    this.suppressBoundNotification = true;
    this.watcher.start();
    this.suppressBoundNotification = false;
    this.pump(session);
    this.checkFinished(session);
  }

  /** 派发一轮：先补满优先窗口，再用固定低并发补齐其余分组 */
  private pump(session: TranslationSession): void {
    if (!this.isCurrent(session) || !session.ready) return;
    // 每轮派发前确认 <video> 没有被替换（切集后可能是另一个元素，播放位置不同）
    this.watcher.check();

    const anchor = findSubtitleBatchIndex(session.batches, this.readCurrentTime());
    session.anchorIndex = anchor;
    const { priority, background } = orderSubtitleBatches(
      session.batches,
      anchor,
      this.config.lookaheadBatches,
    );
    const windowIndexes = new Set(priority.map((batch) => batch.index));

    const inFlight = session.batches.filter((batch) => batch.state === 'in-flight');
    let total = inFlight.length;
    let backgroundInFlight = inFlight.filter((batch) => !windowIndexes.has(batch.index)).length;

    // 优先窗口：不等后台补齐，只受在途总数上限约束
    for (const batch of priority) {
      if (batch.state !== 'pending') continue;
      if (total >= this.config.maxInFlight) break;
      if (this.dispatch(session, batch)) total += 1;
    }
    // 其余分组：固定低并发在后台补齐
    for (const batch of background) {
      if (batch.state !== 'pending') continue;
      if (backgroundInFlight >= this.config.backgroundConcurrency || total >= this.config.maxInFlight) {
        break;
      }
      if (this.dispatch(session, batch)) {
        total += 1;
        backgroundInFlight += 1;
      }
    }
  }

  /**
   * 下一轮派发。默认在微任务里执行：一波取消 / 断开会同时结束多个在途批次，
   * 等它们都回到队列后再统一派发，不会各自抢着发
   */
  private schedulePump(session: TranslationSession, delayMs = 0): void {
    if (delayMs > 0) {
      window.setTimeout(() => {
        if (this.isCurrent(session)) this.pump(session);
      }, delayMs);
      return;
    }
    queueMicrotask(() => {
      if (this.isCurrent(session)) this.pump(session);
    });
  }

  /** 返回是否进入在途状态 */
  private dispatch(session: TranslationSession, batch: SubtitleBatch): boolean {
    const targets = pendingItems(batch);
    if (targets.length === 0) {
      batch.state = 'done';
      return false;
    }

    batch.attempt += 1;
    const attempt = batch.attempt;
    const requestId = `${session.id}-${batch.index}-${attempt}`;
    const request: SubtitleBatchTransportRequest = {
      requestId,
      items: targets.map((target) => ({ id: target.id, text: target.cue.text })),
      sourceLang: session.input.sourceLang,
      targetLang: session.input.targetLang,
      engineId: session.input.engineId,
    };
    batch.state = 'in-flight';
    batch.requestId = requestId;
    session.dispatchSeq += 1;
    batch.dispatchOrder = session.dispatchSeq;

    // 传输层同步抛错也按异步失败处理，避免在 pump 的循环里重入派发
    let pending: Promise<BatchTranslateItemResult[]>;
    try {
      pending = this.transport.translate(request);
    } catch (err) {
      pending = Promise.reject(err);
    }
    pending.then(
      (results) => this.handleResults(session, batch, attempt, targets, results),
      (err: unknown) => this.handleFailure(session, batch, attempt, err),
    );
    return true;
  }

  private handleResults(
    session: TranslationSession,
    batch: SubtitleBatch,
    attempt: number,
    targets: readonly PendingItem[],
    results: readonly BatchTranslateItemResult[],
  ): void {
    // 已取消、已切换会话，或这一批已被重新派发：迟到结果丢弃
    if (!this.isCurrent(session) || batch.attempt !== attempt || batch.state !== 'in-flight') return;

    let translated = 0;
    for (const target of targets) {
      const result = results.find((entry) => entry.id === target.id);
      const text = result?.ok && result.data ? result.data.translatedText.trim() : '';
      if (text) {
        target.cue.translatedText = text;
        translated += 1;
      }
    }

    const failed = targets.length - translated;
    batch.requestId = null;
    batch.state = failed === 0 ? 'done' : 'failed';
    session.translatedCount += translated;
    if (translated > 0) this.writeCache(session);

    const elapsedMs = Date.now() - session.startedAt;
    this.logger.debug(
      `第 ${batch.index + 1} 批完成：${translated}/${targets.length} 条，累计 ${session.translatedCount} 条`,
    );
    if (!session.firstBatchDone) {
      session.firstBatchDone = true;
      this.logger.info(`首批译文完成：${translated} 条，耗时 ${elapsedMs}ms`);
    }
    if (failed > 0) {
      this.logger.warn(`第 ${batch.index + 1} 批有 ${failed} 条未翻译成功`);
    }

    this.emitProgress(session);
    this.pump(session);
    this.checkFinished(session);
  }

  private handleFailure(
    session: TranslationSession,
    batch: SubtitleBatch,
    attempt: number,
    err: unknown,
  ): void {
    if (!this.isCurrent(session) || batch.attempt !== attempt) return;
    batch.requestId = null;

    const failure = err instanceof SubtitleTransportError ? err.failure : 'disconnected';
    if (failure === 'cancelled') {
      // 本方按批取消（抢占）：回到队列，稍后重新派发
      batch.state = 'pending';
      this.schedulePump(session);
      return;
    }

    if (failure === 'disconnected') {
      batch.transportFailures += 1;
      if (batch.transportFailures <= this.config.maxTransportRetries) {
        // 后台 Service Worker 可能被回收后重启：在途批次重新排队，隔一会儿再由传输层自动重连
        batch.state = 'pending';
        this.logger.warn(
          `与翻译后台的连接中断，第 ${batch.index + 1} 批稍后重试（第 ${batch.transportFailures} 次）`,
        );
        this.schedulePump(session, this.reconnectDelayMs);
        return;
      }
    }

    const message = err instanceof Error ? err.message : String(err);
    batch.state = 'failed';
    this.logger.warn(`第 ${batch.index + 1} 批字幕翻译失败：${message}`);
    this.emitProgress(session);
    this.pump(session);
    this.checkFinished(session);
  }

  /** 增量回写：每批完成后把当前已有的译文写入内存缓存，中途关页也能复用已完成的部分 */
  private writeCache(session: TranslationSession): void {
    try {
      Promise.resolve(this.cache.set(session.cacheKey, session.cues)).catch(() => {});
    } catch {
      // 缓存写入失败不影响翻译
    }
  }

  private checkFinished(session: TranslationSession): void {
    if (session.finished) return;
    const idle = session.batches.every((batch) => batch.state === 'done' || batch.state === 'failed');
    if (!idle) return;

    session.finished = true;
    const failedBatches = session.batches.filter((batch) => batch.state === 'failed').length;
    const doneBatches = session.batches.length - failedBatches;
    this.logger.info(
      `字幕翻译结束：${session.translatedCount} 条译文，成功 ${doneBatches} 批` +
        (failedBatches > 0 ? `、失败 ${failedBatches} 批` : '') +
        `，耗时 ${Date.now() - session.startedAt}ms`,
    );
    this.emitProgress(session);
    this.watcher.stop();
  }

  private buildProgress(session: TranslationSession): SubtitleTranslatorProgress {
    return {
      sessionId: session.id,
      translated: session.cues.filter((cue) => !needsTranslation(cue) && cue.text.trim().length > 0).length,
      total: session.cues.filter((cue) => cue.text.trim().length > 0).length,
      batchesDone: session.batches.filter((batch) => batch.state === 'done').length,
      batchesTotal: session.batches.length,
      finished: session.finished,
    };
  }

  private emitProgress(session: TranslationSession): void {
    this.onProgress?.(this.buildProgress(session));
  }

  // ==================== 播放位置 ====================

  /** 当前播放位置（秒）；<video> 还没挂载时按 0 起排优先级 */
  private readCurrentTime(): number {
    const video = this.watcher.current;
    return video ? video.currentTime : 0;
  }
}
