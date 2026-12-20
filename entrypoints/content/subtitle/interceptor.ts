/**
 * 视频字幕拦截器（运行在 MAIN World，由 subtitle-interceptor.content.ts 在 document_start 安装）
 *
 * 职责：
 * 1. 代理 window.fetch 与 XMLHttpRequest：匹配字幕接口 /api/timedtext 后克隆读取响应体，
 *    原请求与原响应原样交还页面（无侵入）；同时读取 /youtubei/v1/player 记录最新播放器数据
 * 2. 首包与未开 CC 兜底：从播放器数据（拦截到的最新响应 > 播放器实例 > ytInitialPlayerResponse）
 *    提取默认字幕轨地址，带 Cookie 主动拉取一次（fmt=json3）
 * 3. 通过 window.postMessage 把字幕轨与字幕响应发给 ISOLATED World
 *
 * 安全：本模块运行在页面主世界，页面脚本可以读取、伪造这里的全部输入输出。
 * - 不接触 chrome.* 与 API Key，也不向翻译服务发请求
 * - 主动拉取只针对本模块自己从播放器数据里提取并校验过的字幕地址
 * - 所有跨 World 数据都视为不可信，由接收侧再校验
 */

import { parseSubtitleBridgeMessage, postSubtitleBridgeMessage } from './bridge';
import { detectSubtitleFormat } from './parser';
import {
  SUBTITLE_BRIDGE_CHANNEL,
  SUBTITLE_BRIDGE_VERSION,
  type SubtitleBridgeNotice,
  type SubtitleCapturePayload,
  type SubtitleCaptureSource,
  type SubtitleTrackMeta,
} from './types';
import {
  appendTimedTextFormatParam,
  describeTimedTextUrl,
  extractCaptionTracks,
  getVideoIdFromUrl,
  isPlayerApiUrl,
  isTimedTextUrl,
  selectPreferredSubtitleTrack,
} from './youtube-tracks';

/** 响应体长度上限，与桥接校验保持一致 */
const MAX_BODY_LENGTH = 16 * 1024 * 1024;
/** 同一地址在该时间窗内重复出现（直播轮询、重复请求）时只发布一次 */
const CAPTURE_DEDUPE_WINDOW_MS = 5000;
/** 页面加载 / 切集后，分几轮读取播放器数据（播放器挂载与 SPA 切集有先后） */
const TRACK_REFRESH_DELAYS_MS = [0, 800, 2500, 6000];
/**
 * 拦截器标记：避免重复代理。用全局注册表里的 Symbol，扩展重载后页面里仍有旧实例时，
 * 新实例能认出旧代理并直接放弃安装，而不是再包一层、让两个实例重复广播
 */
const INTERCEPTOR_MARK = Symbol.for('xht-subtitle-interceptor');

export interface SubtitleInterceptorOptions {
  /** 仅用于单测注入；默认使用页面原生 fetch */
  fetchImpl?: typeof fetch;
  /**
   * 兜底拉取前的宽限窗口：用户开着 CC 时播放器自己会请求字幕，
   * 等一等即可拦截到，不必重复请求。未开 CC 时窗口过后再主动拉取
   */
  proactiveFetchDelayMs?: number;
}

/** 取出请求的绝对地址；参数无法解析时返回 null，不影响请求本身 */
function resolveRequestHref(input: unknown): string | null {
  try {
    if (typeof input === 'string') return new URL(input, document.baseURI).href;
    if (input instanceof URL) return input.href;
    if (input instanceof Request) return input.url;
  } catch {
    return null;
  }
  return null;
}

function getPageVideoId(): string | null {
  try {
    return getVideoIdFromUrl(new URL(window.location.href));
  } catch {
    return null;
  }
}

/** 播放器实例上的最新播放器数据；SPA 切集后它才是准的（ytInitialPlayerResponse 会过期） */
function readPagePlayerResponse(): unknown {
  try {
    const player = document.getElementById('movie_player') as
      | (HTMLElement & { getPlayerResponse?: () => unknown })
      | null;
    const response = player?.getPlayerResponse?.();
    if (response) return response;
  } catch {
    // 播放器尚未挂载
  }
  return undefined;
}

function readInitialPlayerResponse(): unknown {
  return (window as unknown as { ytInitialPlayerResponse?: unknown }).ytInitialPlayerResponse;
}

function isInterceptorFetch(candidate: unknown): boolean {
  return (
    typeof candidate === 'function' &&
    (candidate as unknown as Record<symbol, unknown>)[INTERCEPTOR_MARK] === true
  );
}

/** 字幕响应归属的唯一键：同一个视频的同一条轨道 */
function captureKey(videoId: string, trackId: string): string {
  return `${videoId}|${trackId}`;
}

/**
 * 安装拦截器，返回卸载函数。
 * 必须在页面脚本执行前（document_start）调用，才能代理到播放器最早发出的字幕请求
 */
export function installSubtitleInterceptor(options: SubtitleInterceptorOptions = {}): () => void {
  if (isInterceptorFetch(window.fetch)) return () => {};
  // 必须在打补丁之前拿到原生实现：兜底拉取直接走它，不会再次进入自己的代理
  const nativeFetch = options.fetchImpl ?? window.fetch;
  const previousFetch = window.fetch;
  const fallbackDelayMs = options.proactiveFetchDelayMs ?? 2500;

  const state = {
    /** 拦截器认定的当前视频（以页面地址为准校验过） */
    videoId: null as string | null,
    tracks: [] as SubtitleTrackMeta[],
    /** ISOLATED World 是否已声明「扩展在此页面启用」 */
    isolatedReady: false,
    latestPlayerResponse: undefined as unknown,
    /** 已拿到的原始语种字幕，键为「视频|轨道」；供控制器晚于拦截启动时补发 */
    capturesByTrack: new Map<string, SubtitleCapturePayload>(),
    /** 页面自己发出、尚未处理完的字幕请求，键为「视频|轨道」，值为在途个数 */
    pendingNativeRequests: new Map<string, number>(),
    /** 等待兜底拉取的计时器，键为轨道 ID */
    fallbackTimers: new Map<string, number>(),
    seenCaptures: new Map<string, number>(),
    inFlightUrls: new Set<string>(),
    /** 同一字幕地址只主动拉取一次（地址随签名刷新后会变化） */
    attemptedFetchUrls: new Set<string>(),
    refreshTimers: [] as number[],
  };

  const post = (message: SubtitleBridgeNotice): void => postSubtitleBridgeMessage(message);

  const postCapture = (payload: SubtitleCapturePayload): void => {
    post({ channel: SUBTITLE_BRIDGE_CHANNEL, version: SUBTITLE_BRIDGE_VERSION, type: 'CAPTURE', payload });
  };

  const publishCaptureError = (
    track: { videoId: string; trackId: string },
    href: string,
    source: SubtitleCaptureSource,
    status: number | null,
    message: string,
  ): void => {
    post({
      channel: SUBTITLE_BRIDGE_CHANNEL,
      version: SUBTITLE_BRIDGE_VERSION,
      type: 'CAPTURE_ERROR',
      payload: { videoId: track.videoId, trackId: track.trackId, url: href, source, status, message },
    });
  };

  /** 一份字幕响应属于哪个视频的哪条轨道 */
  const resolveCaptureIdentity = (
    href: string,
    fallbackTrack: SubtitleTrackMeta | null,
  ): { videoId: string; trackId: string } | null => {
    const descriptor = describeTimedTextUrl(new URL(href));
    const videoId = descriptor.videoId ?? fallbackTrack?.videoId ?? state.videoId ?? getPageVideoId();
    if (!videoId) return null;
    return { videoId, trackId: fallbackTrack?.trackId ?? descriptor.trackId };
  };

  /** 只保留当前视频的字幕：切集后旧视频的字幕不再回放 */
  const keepCapturesOfVideo = (videoId: string): void => {
    const prefix = `${videoId}|`;
    for (const key of state.capturesByTrack.keys()) {
      if (!key.startsWith(prefix)) state.capturesByTrack.delete(key);
    }
  };

  /** 把一份字幕响应体广播给 ISOLATED World */
  const publishCapturedBody = (
    body: string,
    href: string,
    source: SubtitleCaptureSource,
    fallbackTrack: SubtitleTrackMeta | null,
  ): void => {
    // 空响应多见于签名过期或轨道不存在：原生请求静默忽略，主动拉取要如实报错
    if (!body.trim()) {
      if (fallbackTrack) {
        publishCaptureError(fallbackTrack, href, source, null, '字幕接口返回空响应（签名可能已过期）');
      }
      return;
    }
    if (body.length > MAX_BODY_LENGTH) return;

    const identity = resolveCaptureIdentity(href, fallbackTrack);
    if (!identity) return;
    const { videoId, trackId } = identity;

    const dedupeKey = `${videoId}|${href}`;
    if (Date.now() - (state.seenCaptures.get(dedupeKey) ?? 0) < CAPTURE_DEDUPE_WINDOW_MS) return;
    state.seenCaptures.set(dedupeKey, Date.now());

    const descriptor = describeTimedTextUrl(new URL(href));
    const knownTrack = state.tracks.find((track) => track.trackId === trackId);
    const payload: SubtitleCapturePayload = {
      videoId,
      trackId,
      languageCode: fallbackTrack?.languageCode || descriptor.languageCode || knownTrack?.languageCode || '',
      isAutoGenerated: fallbackTrack?.isAutoGenerated ?? descriptor.isAutoGenerated,
      translatedToLanguage: descriptor.translatedToLanguage,
      url: href,
      source,
      format: detectSubtitleFormat(body),
      body,
    };
    // 原生 CC 请求在页面加载最早期就发出，字幕可能早于轨道发现到达：
    // 此时还不认识当前视频（videoId 为空），但只要不是别的视频的迟到响应就要记住
    if (!payload.translatedToLanguage && (!state.videoId || videoId === state.videoId)) {
      keepCapturesOfVideo(videoId);
      state.capturesByTrack.set(captureKey(videoId, trackId), payload);
    }
    postCapture(payload);
  };

  // ---------- 页面自己的字幕请求（在途登记） ----------

  /** 页面发出字幕请求时登记；返回在途键，请求处理完后注销 */
  const trackNativeRequest = (href: string): string | null => {
    const identity = resolveCaptureIdentity(href, null);
    if (!identity) return null;
    const key = captureKey(identity.videoId, identity.trackId);
    state.pendingNativeRequests.set(key, (state.pendingNativeRequests.get(key) ?? 0) + 1);
    return key;
  };

  const releaseNativeRequest = (key: string | null): void => {
    if (!key) return;
    const remaining = (state.pendingNativeRequests.get(key) ?? 0) - 1;
    if (remaining > 0) state.pendingNativeRequests.set(key, remaining);
    else state.pendingNativeRequests.delete(key);
  };

  // ---------- 兜底拉取（未开 CC / 按轨道补拉） ----------

  const fetchTrack = (track: SubtitleTrackMeta): void => {
    const source = 'fallback-fetch';
    const href = appendTimedTextFormatParam(track.baseUrl, 'json3');
    if (!href) {
      publishCaptureError(track, track.baseUrl, source, null, '字幕接口地址不合法，已拒绝请求');
      return;
    }
    if (state.inFlightUrls.has(href)) return;
    if (state.attemptedFetchUrls.has(href)) return;
    state.attemptedFetchUrls.add(href);
    state.inFlightUrls.add(href);

    void (async () => {
      try {
        const response = await nativeFetch.call(window, href, { credentials: 'include' });
        if (!response.ok) {
          void response.body?.cancel().catch(() => {});
          publishCaptureError(track, href, source, response.status, `字幕接口返回 HTTP ${response.status}`);
          return;
        }
        publishCapturedBody(await response.text(), href, source, track);
      } catch (error) {
        publishCaptureError(
          track,
          href,
          source,
          null,
          error instanceof Error ? error.message : '字幕请求失败',
        );
      } finally {
        state.inFlightUrls.delete(href);
      }
    })();
  };

  const cancelFallbackFetch = (): void => {
    for (const timer of state.fallbackTimers.values()) window.clearTimeout(timer);
    state.fallbackTimers.clear();
  };

  /** 取消除指定轨道外的所有待执行兜底定时器，避免控制器指定源语言时与默认轨道重复拉取 */
  const cancelOtherFallbackFetches = (keepTrackId: string): void => {
    for (const [id, timer] of state.fallbackTimers.entries()) {
      if (id === keepTrackId) continue;
      window.clearTimeout(timer);
      state.fallbackTimers.delete(id);
    }
  };

  /**
   * 安排一次兜底拉取。不是立刻请求：先等一个宽限窗口——
   * - 窗口内原生 CC 请求送达了同一条轨道的字幕，就不重复拉取；
   * - 页面自己的同轨道请求还在途，就继续等它；
   * - 未开 CC 时播放器根本不会请求字幕，窗口过后才真正发出请求
   */
  const scheduleFallbackFetch = (track: SubtitleTrackMeta): void => {
    if (!state.isolatedReady || track.videoId !== state.videoId) return;
    const key = captureKey(track.videoId, track.trackId);
    if (state.capturesByTrack.has(key) || state.fallbackTimers.has(track.trackId)) return;

    const timer = window.setTimeout(() => {
      state.fallbackTimers.delete(track.trackId);
      if (!state.isolatedReady || track.videoId !== state.videoId) return;
      if (state.capturesByTrack.has(key)) return;
      if (state.pendingNativeRequests.has(key)) {
        scheduleFallbackFetch(track);
        return;
      }
      fetchTrack(track);
    }, fallbackDelayMs);
    state.fallbackTimers.set(track.trackId, timer);
  };

  /** 未开 CC 兜底：为默认轨道安排一次拉取 */
  const scheduleProactiveFetch = (): void => {
    if (!state.videoId || state.tracks.length === 0) return;
    const track = selectPreferredSubtitleTrack(state.tracks, 'auto');
    if (track) scheduleFallbackFetch(track);
  };

  // ---------- 字幕轨发现 ----------

  const hasSameTrackUrls = (left: readonly SubtitleTrackMeta[], right: readonly SubtitleTrackMeta[]): boolean =>
    left.length === right.length &&
    left.every(
      (track, index) =>
        track.trackId === right[index]?.trackId && track.baseUrl === right[index]?.baseUrl,
    );

  const broadcastTracks = (): void => {
    post({
      channel: SUBTITLE_BRIDGE_CHANNEL,
      version: SUBTITLE_BRIDGE_VERSION,
      type: 'TRACKS',
      payload: { videoId: state.videoId, tracks: state.tracks },
    });
  };

  /** 把当前视频已拿到的字幕重新发给控制器（它在 document_idle 才启动，可能错过了之前的广播） */
  const replayCaptures = (): void => {
    for (const capture of state.capturesByTrack.values()) {
      if (capture.videoId === state.videoId) postCapture(capture);
    }
  };

  const resetVideoState = (videoId: string): void => {
    state.videoId = videoId;
    // 切集前就已到达的新视频字幕要保留，只丢弃属于其他视频的
    keepCapturesOfVideo(videoId);
    state.seenCaptures.clear();
    state.attemptedFetchUrls.clear();
    cancelFallbackFetch();
  };

  /**
   * 读取播放器数据并同步字幕轨。以页面地址里的视频为准：
   * 悬浮预览、自动连播预取等会发出其他视频的播放器请求，不能当作切集
   */
  const refreshTracks = (refreshOptions: { preferIntercepted?: boolean; force?: boolean } = {}): void => {
    const pageVideoId = getPageVideoId();
    const candidates = refreshOptions.preferIntercepted
      ? [state.latestPlayerResponse, readPagePlayerResponse(), readInitialPlayerResponse()]
      : [readPagePlayerResponse(), state.latestPlayerResponse, readInitialPlayerResponse()];

    let next: { videoId: string; tracks: SubtitleTrackMeta[] } | null = null;
    for (const candidate of candidates) {
      const extracted = extractCaptionTracks(candidate);
      const extractedVideoId = extracted.videoId;
      if (!extractedVideoId) continue;
      if (pageVideoId && extractedVideoId !== pageVideoId) continue;
      next = { videoId: extractedVideoId, tracks: extracted.tracks };
      break;
    }

    if (!next) {
      if (refreshOptions.force) {
        broadcastTracks();
        replayCaptures();
      }
      return;
    }

    const videoChanged = next.videoId !== state.videoId;
    // 字幕地址带签名，过期后播放器数据会刷新出新的地址
    const urlsChanged = !videoChanged && !hasSameTrackUrls(next.tracks, state.tracks);
    if (videoChanged) resetVideoState(next.videoId);
    if (videoChanged || urlsChanged) {
      state.tracks = next.tracks;
      state.attemptedFetchUrls.clear();
    }
    if (videoChanged || urlsChanged || refreshOptions.force) broadcastTracks();
    if (refreshOptions.force) replayCaptures();
    if (videoChanged || urlsChanged) scheduleProactiveFetch();
  };

  const clearRefreshTimers = (): void => {
    for (const timer of state.refreshTimers) window.clearTimeout(timer);
    state.refreshTimers = [];
  };

  /** 播放器挂载与 SPA 切集有先后：分几轮读取，每一轮都是幂等的 */
  const scheduleTrackRefresh = (): void => {
    clearRefreshTimers();
    state.refreshTimers = TRACK_REFRESH_DELAYS_MS.map(
      (delay) => window.setTimeout(() => refreshTracks(), delay),
    );
  };

  // ---------- 请求代理 ----------

  const onPlayerApiResponse = (response: Response): void => {
    if (!response.ok) return;
    void response
      .clone()
      .json()
      .then((data: unknown) => {
        state.latestPlayerResponse = data;
        refreshTracks({ preferIntercepted: true });
      })
      .catch(() => {
        // 响应体不是 JSON：与拦截器无关
      });
  };

  /** 只读不改：克隆响应体后原样交还页面，读取失败也不影响页面自己的请求 */
  const observeRequest = (href: string, result: Promise<Response>): void => {
    const url = new URL(href);
    if (isPlayerApiUrl(url)) {
      void result.then(onPlayerApiResponse, () => {
        // 页面自己的请求失败与拦截器无关
      });
      return;
    }
    if (!isTimedTextUrl(url)) return;

    const pendingKey = trackNativeRequest(href);
    void (async () => {
      try {
        const response = await result;
        if (response.ok) publishCapturedBody(await response.clone().text(), href, 'intercept-fetch', null);
      } catch {
        // 页面自己的请求失败与拦截器无关
      } finally {
        releaseNativeRequest(pendingKey);
      }
    })();
  };

  const proxyFetch = function (this: unknown, input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const result = nativeFetch.call(this, input, init);
    const href = resolveRequestHref(input);
    if (href) observeRequest(href, result);
    return result;
  };
  (proxyFetch as unknown as Record<symbol, unknown>)[INTERCEPTOR_MARK] = true;

  const originalOpen = XMLHttpRequest.prototype.open;
  const originalSend = XMLHttpRequest.prototype.send;
  const xhrRequestHrefs = new WeakMap<XMLHttpRequest, string>();

  // 用剩余参数原样转发：保持实参个数不变（XHR 把显式传入的 undefined 当作 false，
  // 固定 5 个参数转发会把 open 的 async 变成同步请求）
  const proxyOpen = function (this: XMLHttpRequest, ...args: unknown[]): void {
    const href = resolveRequestHref(args[1]);
    if (href) xhrRequestHrefs.set(this, href);
    else xhrRequestHrefs.delete(this);
    (originalOpen as (...callArgs: unknown[]) => void).apply(this, args);
  };

  /** 按 responseType 读取 XHR 响应体为文本（responseType 非 text 时读取 responseText 会抛错） */
  const readXhrResponse = async (xhr: XMLHttpRequest, href: string): Promise<void> => {
    if (xhr.status < 200 || xhr.status >= 300) return;
    let body: string | null = null;
    try {
      switch (xhr.responseType) {
        case '':
        case 'text':
          body = xhr.responseText;
          break;
        case 'json':
          body = JSON.stringify(xhr.response);
          break;
        case 'arraybuffer':
          body = new TextDecoder().decode(new Uint8Array(xhr.response as ArrayBuffer));
          break;
        case 'blob':
          body = await (xhr.response as Blob).text();
          break;
        default:
          return;
      }
    } catch {
      return;
    }
    if (body !== null) publishCapturedBody(body, href, 'intercept-xhr', null);
  };

  const proxySend = function (this: XMLHttpRequest, ...args: unknown[]): void {
    let pendingKey: string | null = null;
    const href = xhrRequestHrefs.get(this);
    if (href && isTimedTextUrl(new URL(href))) {
      pendingKey = trackNativeRequest(href);
      // loadend 在成功、失败、超时、中止时都会触发
      this.addEventListener(
        'loadend',
        () => void readXhrResponse(this, href).finally(() => releaseNativeRequest(pendingKey)),
        { once: true },
      );
    }
    try {
      (originalSend as (...callArgs: unknown[]) => void).apply(this, args);
    } catch (error) {
      releaseNativeRequest(pendingKey);
      throw error;
    }
  };

  // ---------- 来自 ISOLATED World 的请求 ----------

  const onBridgeRequest = (event: MessageEvent): void => {
    const message = parseSubtitleBridgeMessage(event, ['HELLO', 'GOODBYE', 'FETCH_TRACK']);
    if (!message) return;

    switch (message.type) {
      case 'HELLO': {
        // 控制器在 document_idle 才启动，早于它发生的字幕轨与字幕需要重新广播
        state.isolatedReady = true;
        refreshTracks({ force: true });
        scheduleProactiveFetch();
        break;
      }
      case 'GOODBYE': {
        state.isolatedReady = false;
        cancelFallbackFetch();
        break;
      }
      case 'FETCH_TRACK': {
        if (!state.videoId || message.payload.videoId !== state.videoId) return;
        const track = state.tracks.find((item) => item.trackId === message.payload.trackId);
        if (!track) return;
        cancelOtherFallbackFetches(track.trackId);
        const captured = state.capturesByTrack.get(captureKey(track.videoId, track.trackId));
        if (captured) {
          postCapture(captured);
          return;
        }
        // 控制器只在缺这条轨道时才请求。可能只是原生请求还没返回，所以走同一个宽限窗口
        scheduleFallbackFetch(track);
        break;
      }
      default: {
        const exhaustiveCheck: never = message;
        void exhaustiveCheck;
      }
    }
  };

  // ---------- 安装 ----------

  window.fetch = proxyFetch;
  XMLHttpRequest.prototype.open = proxyOpen;
  XMLHttpRequest.prototype.send = proxySend;
  document.addEventListener('DOMContentLoaded', scheduleTrackRefresh);
  window.addEventListener('load', scheduleTrackRefresh);
  // 事件由页面派发在任意元素上时，window 的捕获阶段监听同样能收到
  window.addEventListener('yt-navigate-finish', scheduleTrackRefresh, true);
  window.addEventListener('message', onBridgeRequest);
  if (document.readyState !== 'loading') scheduleTrackRefresh();

  return () => {
    clearRefreshTimers();
    cancelFallbackFetch();
    document.removeEventListener('DOMContentLoaded', scheduleTrackRefresh);
    window.removeEventListener('load', scheduleTrackRefresh);
    window.removeEventListener('yt-navigate-finish', scheduleTrackRefresh, true);
    window.removeEventListener('message', onBridgeRequest);
    if (window.fetch === proxyFetch) window.fetch = previousFetch;
    if (XMLHttpRequest.prototype.open === proxyOpen) XMLHttpRequest.prototype.open = originalOpen;
    if (XMLHttpRequest.prototype.send === proxySend) XMLHttpRequest.prototype.send = originalSend;
  };
}
