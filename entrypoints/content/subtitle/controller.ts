/**
 * 视频字幕生命周期协调器（ISOLATED World）
 *
 * 串联：MAIN World 拦截器的消息 → 字幕轨选择 → 解析归一化 → 批量翻译调度（subtitle/translator）
 *      → 字幕浮层与控制栏开关（subtitle/overlay、subtitle/control-bar）。
 *
 * 展示模式（双语 / 仅译文 / 关闭）保存在 sync 设置的 videoSubtitle 里：播放器控制栏的开关改它，
 * 其他标签页通过 chrome.storage.onChanged 跟随。
 *
 * 切集判定以页面地址里的视频为准：切集后 MAIN World 可能还在广播上一个视频的数据，一律忽略。
 */

import { normalizeSubtitleDisplayMode, setSyncSettings } from '../../../utils/storage';
import type { SubtitleDisplayMode, SyncStorageSchema } from '../../../utils/types';
import { parseSubtitleBridgeMessage, postSubtitleBridgeMessage } from './bridge';
import { SubtitleModeSwitch } from './control-bar';
import { SubtitleOverlay } from './overlay';
import { createPortSubtitleBatchTransport, type SubtitleBatchTransport } from './transport';
import {
  SubtitleTranslator,
  type SubtitleLogger,
  type SubtitleTranslatorConfig,
  type SubtitleTranslatorProgress,
} from './translator';
import {
  SUBTITLE_BRIDGE_CHANNEL,
  SUBTITLE_BRIDGE_VERSION,
  MemorySubtitleCacheStore,
  type ISubtitleAdapter,
  type ISubtitleCacheStore,
  type SubtitleCaptureErrorPayload,
  type SubtitleCapturePayload,
  type SubtitleCue,
  type SubtitleTrackMeta,
} from './types';
import { selectPreferredSubtitleTrack } from './youtube-tracks';

const LOG_PREFIX = '[小胡翻译][视频字幕]';
/** 握手超时：超过该时间 MAIN World 没有任何回应，多半是扩展重载后页面未刷新 */
const HANDSHAKE_TIMEOUT_MS = 5000;
/** 定期确认浮层与控制栏开关还挂在播放器里（播放器晚渲染、被站点重建、全屏切换） */
const HEARTBEAT_MS = 1000;

/**
 * 字幕译文缓存：只放在进程内存里，不写入全局 4 MB 的 translationCache（避免长视频把日常划词缓存挤掉）。
 * 放在模块级，同一个页面里切集再切回、停用后再启用都能复用
 */
const sharedSubtitleCache = new MemorySubtitleCacheStore();

const CAPTURE_SOURCE_LABELS = {
  'intercept-fetch': '拦截原生 fetch',
  'intercept-xhr': '拦截原生 XHR',
  'fallback-fetch': '未开 CC，兜底拉取',
} as const;

function formatCueSample(cue: SubtitleCue): string {
  return `[${cue.start.toFixed(2)}s → ${cue.end.toFixed(2)}s] ${cue.text}`;
}

/** 字幕轨的主语言与目标语言相同（如 zh 与 zh-Hans）时无需翻译；目标语言为 auto 时不做判断 */
export function isSameSubtitleLanguage(trackLanguage: string, targetLang: string): boolean {
  const target = targetLang.trim().toLowerCase().split(/[-_]/)[0];
  if (!target || target === 'auto') return false;
  return trackLanguage.trim().toLowerCase().split(/[-_]/)[0] === target;
}

/** 读取字幕展示模式；设置里缺失或不合法时回退为双语 */
function readDisplayMode(settings: SyncStorageSchema): SubtitleDisplayMode {
  return normalizeSubtitleDisplayMode(settings?.videoSubtitle?.displayMode);
}

function createDefaultLogger(): SubtitleLogger {
  return {
    debug: (message) => console.debug(`${LOG_PREFIX} ${message}`),
    info: (message) => console.info(`${LOG_PREFIX} ${message}`),
    warn: (message) => console.warn(`${LOG_PREFIX} ${message}`),
  };
}

export interface SubtitleControllerOptions {
  adapter: ISubtitleAdapter;
  getSettings: () => SyncStorageSchema;
  /** 握手超时；仅单测需要缩短 */
  handshakeTimeoutMs?: number;
  /** 以下均仅单测需要替换 */
  transport?: SubtitleBatchTransport;
  cache?: ISubtitleCacheStore;
  logger?: SubtitleLogger;
  translatorConfig?: Partial<SubtitleTranslatorConfig>;
  onTranslationProgress?: (progress: SubtitleTranslatorProgress) => void;
  /** 切换展示模式后的持久化方式；默认写入 chrome.storage.sync */
  persistDisplayMode?: (mode: SubtitleDisplayMode) => Promise<unknown>;
  /** 定期确认浮层与开关挂载状态的间隔；传 0 关闭 */
  heartbeatMs?: number;
}

export class SubtitleController {
  private readonly adapter: ISubtitleAdapter;
  private readonly getSettings: () => SyncStorageSchema;
  private readonly handshakeTimeoutMs: number;
  private readonly translator: SubtitleTranslator;
  private readonly overlay: SubtitleOverlay;
  private readonly modeSwitch: SubtitleModeSwitch;
  private readonly persistDisplayMode: (mode: SubtitleDisplayMode) => Promise<unknown>;
  private readonly heartbeatMs: number;

  private started = false;
  private displayMode: SubtitleDisplayMode = 'bilingual';
  /** 页面地址里的当前视频；非标准视频页时以拦截器报告的视频为准 */
  private pageVideoId: string | null = null;
  private tracks: SubtitleTrackMeta[] = [];
  private preferredTrackId: string | null = null;
  /** 当前采用的字幕轨；采用后不再被其他轨道的响应覆盖（首选轨道除外） */
  private adoptedTrackId: string | null = null;
  /** 当前采用字幕轨的语种代码（用于设置切换目标语言时判断是否同语种免翻译） */
  private adoptedLanguageCode: string | null = null;
  /** 当前采用字幕的响应体：拦截器重发同一份内容时据此跳过重新解析 */
  private adoptedBody: string | null = null;
  private cues: SubtitleCue[] = [];
  private capturedTrackIds = new Set<string>();
  private failedTrackIds = new Set<string>();
  private unwatchNavigation: (() => void) | null = null;
  private handshakeTimer: number | null = null;
  private handshakeResolved = false;
  private heartbeatTimer: number | null = null;

  constructor(options: SubtitleControllerOptions) {
    this.adapter = options.adapter;
    this.getSettings = options.getSettings;
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS;
    this.heartbeatMs = options.heartbeatMs ?? HEARTBEAT_MS;
    this.displayMode = readDisplayMode(options.getSettings());
    this.persistDisplayMode =
      options.persistDisplayMode ?? ((mode) => setSyncSettings({ videoSubtitle: { displayMode: mode } }));

    this.overlay = new SubtitleOverlay({
      adapter: options.adapter,
      getDisplayMode: () => this.displayMode,
      // 浮层挂上 / 被移除时，重新决定要不要隐藏站点原生字幕
      onMountChange: () => this.syncNativeCaptions(),
    });
    this.modeSwitch = new SubtitleModeSwitch({
      adapter: options.adapter,
      getUiLanguage: () => this.getSettings().general.uiLanguage,
      onSelect: (mode) => this.selectDisplayMode(mode),
    });
    // 设置里的模式先同步给开关：之后挂载时图标与提示文字才对得上
    this.modeSwitch.setMode(this.displayMode);
    this.translator = new SubtitleTranslator({
      adapter: options.adapter,
      cache: options.cache ?? sharedSubtitleCache,
      transport: options.transport ?? createPortSubtitleBatchTransport(),
      config: options.translatorConfig,
      logger: options.logger ?? createDefaultLogger(),
      onProgress: (progress) => {
        // 新一批译文到了：立即按当前播放时间重绘，译文一到就上屏
        this.overlay.refresh();
        options.onTranslationProgress?.(progress);
      },
    });
  }

  /** 当前视频归一化后的字幕；译文由翻译调度器回填到 translatedText */
  getCurrentCues(): SubtitleCue[] {
    return this.cues;
  }

  getCurrentVideoId(): string | null {
    return this.pageVideoId;
  }

  /** 当前字幕的翻译进度；没有进行中的翻译时返回 null */
  getTranslationProgress(): SubtitleTranslatorProgress | null {
    return this.translator.getProgress();
  }

  /** 当前字幕展示模式 */
  getDisplayMode(): SubtitleDisplayMode {
    return this.displayMode;
  }

  /** 开始监听：重复调用无副作用 */
  start(): void {
    if (this.started) return;
    this.started = true;
    window.addEventListener('message', this.onBridgeNotice);
    this.unwatchNavigation = this.adapter.watchNavigation(this.onNavigation);

    this.handshakeTimer = window.setTimeout(() => {
      this.handshakeTimer = null;
      if (this.handshakeResolved) return;
      console.warn(`${LOG_PREFIX} 字幕拦截器（MAIN World）未响应，请刷新页面后重试`);
    }, this.handshakeTimeoutMs);
    if (this.heartbeatMs > 0) {
      this.heartbeatTimer = window.setInterval(this.ensureUiMounted, this.heartbeatMs);
    }
    this.onNavigation();
  }

  /**
   * 设置变化后重新安排字幕翻译与展示（源语言、目标语言、当前引擎、展示模式、界面语言）。
   * 相关设置没变时重复调用无副作用，不会打断在途请求
   */
  syncSettings(): void {
    if (!this.started) return;
    const settings = this.getSettings();
    const mode = readDisplayMode(settings);
    if (mode !== this.displayMode) {
      this.applyDisplayMode(mode);
    } else {
      // 界面语言可能变了：刷新开关的提示文字
      this.modeSwitch.setMode(mode);
    }

    // 首选轨道随源语言设置变化：新的首选轨道到达后会自动接管并重新翻译
    const preferred = selectPreferredSubtitleTrack(this.tracks, settings.general.sourceLang);
    const preferredTrackId = preferred?.trackId ?? null;
    if (preferredTrackId !== this.preferredTrackId) {
      this.preferredTrackId = preferredTrackId;
      if (preferredTrackId && preferredTrackId !== this.adoptedTrackId && this.pageVideoId) {
        // 之前拿到过也不保留响应体，仍需请拦截器重发
        this.requestTrack(this.pageVideoId, preferredTrackId, { force: true });
      }
    }
    this.syncOverlay();
    this.startTranslation();
  }

  /**
   * 用户在播放器控制栏切换了展示模式：立即生效并持久化。
   * 关闭模式会隐藏浮层、恢复原生字幕并中止在途翻译；切回双语 / 仅译文时立即恢复
   */
  selectDisplayMode(mode: SubtitleDisplayMode): void {
    if (!this.started) return;
    this.applyDisplayMode(mode);
    void this.persistDisplayMode(mode).catch((err: unknown) => {
      console.warn(`${LOG_PREFIX} 字幕展示模式保存失败：${err instanceof Error ? err.message : String(err)}`);
    });
  }

  /** 停止监听并清空状态；扩展被全局或按站点禁用时调用 */
  stop(): void {
    if (!this.started) return;
    this.started = false;
    window.removeEventListener('message', this.onBridgeNotice);
    this.unwatchNavigation?.();
    this.unwatchNavigation = null;
    if (this.handshakeTimer !== null) {
      window.clearTimeout(this.handshakeTimer);
      this.handshakeTimer = null;
    }
    if (this.heartbeatTimer !== null) {
      window.clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.pageVideoId = null;
    this.resetForCurrentVideo();
    this.handshakeResolved = false;
    // 通知拦截器停止主动兜底拉取：扩展已在此页面停用
    postSubtitleBridgeMessage({ channel: SUBTITLE_BRIDGE_CHANNEL, version: SUBTITLE_BRIDGE_VERSION, type: 'GOODBYE' });
  }

  dispose(): void {
    this.stop();
    this.translator.dispose();
    this.overlay.dispose();
    this.modeSwitch.unmount();
  }

  private readPageVideoId(): string | null {
    try {
      return this.adapter.getVideoId(new URL(window.location.href));
    } catch {
      return null;
    }
  }

  /** 以页面地址为准：地址里没有视频 ID 时接受拦截器报告的任何视频 */
  private isCurrentVideo(videoId: string): boolean {
    return !this.pageVideoId || videoId === this.pageVideoId;
  }

  /** 请拦截器补拉指定字幕轨；之前拉取失败的轨道不再重复请求 */
  private requestTrack(videoId: string, trackId: string, options: { force?: boolean } = {}): void {
    if (this.failedTrackIds.has(trackId)) return;
    if (!options.force && this.capturedTrackIds.has(trackId)) return;
    postSubtitleBridgeMessage({
      channel: SUBTITLE_BRIDGE_CHANNEL,
      version: SUBTITLE_BRIDGE_VERSION,
      type: 'FETCH_TRACK',
      payload: { videoId, trackId },
    });
  }

  /** 当前采用的字幕轨与目标语言同语种：不需要翻译，也不显示浮层 */
  private isSameLanguageAsTarget(): boolean {
    if (!this.adoptedLanguageCode) return false;
    return isSameSubtitleLanguage(this.adoptedLanguageCode, this.getSettings().general.targetLang);
  }

  private applyDisplayMode(mode: SubtitleDisplayMode): void {
    this.displayMode = mode;
    this.modeSwitch.setMode(mode);
    this.syncOverlay();
    this.startTranslation();
  }

  /** 当前视频有需要本扩展出字幕的情况：已采用字幕轨，且不是与目标语言同语种 */
  private hasTranslatableSubtitles(): boolean {
    return this.started && this.cues.length > 0 && !this.isSameLanguageAsTarget();
  }

  /**
   * 浮层与控制栏开关的挂载状态：有可翻译的字幕时出现，否则（没有字幕、同语种免翻译）一并撤下；
   * 关闭模式下浮层不显示，但开关保留着方便再打开
   */
  private syncOverlay(): void {
    if (!this.hasTranslatableSubtitles()) {
      this.modeSwitch.unmount();
      this.overlay.setActive(false);
      return;
    }
    this.modeSwitch.ensureMounted();
    const show = this.displayMode !== 'off';
    this.overlay.setActive(show);
    // 模式变了就要立即按新模式重绘：视频暂停时没有任何 timeupdate，不主动刷新会停在旧画面
    if (show) this.overlay.refresh();
  }

  /**
   * 站点原生字幕的显隐：我们的浮层确实挂在播放器里并正在显示时才隐藏（只动样式，不关 CC 开关）。
   * 关闭模式、没有字幕、同语种免翻译、扩展停用时一律恢复原生字幕
   */
  private syncNativeCaptions(): void {
    this.adapter.setNativeCaptionsHidden(
      this.hasTranslatableSubtitles() && this.displayMode !== 'off' && this.overlay.isMounted(),
    );
  }

  /** 播放器晚渲染或被站点重建后，把浮层与控制栏开关（重新）挂回去 */
  private readonly ensureUiMounted = (): void => {
    if (!this.hasTranslatableSubtitles()) return;
    this.overlay.ensureMounted();
    this.modeSwitch.ensureMounted();
  };

  private resetForCurrentVideo(): void {
    // 切集 / 停止：清空旧字幕的显示，中止上一个视频的在途翻译，迟到结果随会话作废
    this.translator.cancel();
    this.overlay.setCues(null);
    this.modeSwitch.unmount();
    this.adapter.setNativeCaptionsHidden(false);
    this.tracks = [];
    this.preferredTrackId = null;
    this.adoptedTrackId = null;
    this.adoptedLanguageCode = null;
    this.adoptedBody = null;
    this.cues = [];
    this.capturedTrackIds.clear();
    this.failedTrackIds.clear();
  }

  private markHandshakeResolved(): void {
    this.handshakeResolved = true;
    if (this.handshakeTimer !== null) {
      window.clearTimeout(this.handshakeTimer);
      this.handshakeTimer = null;
    }
  }

  /** 采用字幕后自动启动翻译：按当前播放位置排优先级，经后台长连接批量翻译 */
  private startTranslation(): void {
    if (!this.started || !this.pageVideoId || !this.adoptedTrackId || this.cues.length === 0) return;
    // 关闭模式：不翻译，在途请求立即中止（省额度）
    if (this.displayMode === 'off') {
      this.translator.cancel();
      return;
    }
    const { sourceLang, targetLang, activeEngineId } = this.getSettings().general;
    // 字幕本身就是目标语言（如中文视频译成中文，或用户在设置里把目标语言改成了字幕语种）：不需要翻译
    if (this.adoptedLanguageCode && isSameSubtitleLanguage(this.adoptedLanguageCode, targetLang)) {
      this.translator.cancel();
      console.info(
        `${LOG_PREFIX} 字幕语种（${this.adoptedLanguageCode}）与目标语言相同，无需翻译`,
      );
      return;
    }
    void this.translator.start({
      videoId: this.pageVideoId,
      trackId: this.adoptedTrackId,
      cues: this.cues,
      sourceLang,
      targetLang,
      engineId: activeEngineId,
    });
  }

  private readonly onNavigation = (): void => {
    const pageVideoId = this.readPageVideoId();
    if (pageVideoId !== this.pageVideoId) {
      this.pageVideoId = pageVideoId;
      this.resetForCurrentVideo();
    }
    // 切集后让 MAIN World 重新广播当前字幕轨与最近一次字幕，补齐监听建立前丢失的消息
    postSubtitleBridgeMessage({
      channel: SUBTITLE_BRIDGE_CHANNEL,
      version: SUBTITLE_BRIDGE_VERSION,
      type: 'HELLO',
      payload: { pageVideoId },
    });
  };

  private readonly onBridgeNotice = (event: MessageEvent): void => {
    const message = parseSubtitleBridgeMessage(event, ['TRACKS', 'CAPTURE', 'CAPTURE_ERROR']);
    if (!message) return;
    this.markHandshakeResolved();

    switch (message.type) {
      case 'TRACKS':
        this.handleTracks(message.payload.videoId, message.payload.tracks);
        break;
      case 'CAPTURE':
        this.handleCapture(message.payload);
        break;
      case 'CAPTURE_ERROR':
        this.handleCaptureError(message.payload);
        break;
      default: {
        const exhaustiveCheck: never = message;
        void exhaustiveCheck;
      }
    }
  };

  private handleTracks(videoId: string | null, tracks: SubtitleTrackMeta[]): void {
    if (videoId === null) {
      console.info(`${LOG_PREFIX} 字幕拦截器已就绪（当前页面不是视频页）`);
      return;
    }
    if (!this.isCurrentVideo(videoId)) return;
    if (!this.pageVideoId) this.pageVideoId = videoId;

    this.tracks = tracks;
    if (tracks.length === 0) {
      console.info(`${LOG_PREFIX} 视频 ${videoId} 没有可用字幕轨`);
      return;
    }

    const preferred = selectPreferredSubtitleTrack(tracks, this.getSettings().general.sourceLang);
    this.preferredTrackId = preferred?.trackId ?? null;
    const trackLabels = tracks
      .map((track) => `${track.trackId}${track.isAutoGenerated ? '（自动生成）' : ''}`)
      .join('、');
    console.info(`${LOG_PREFIX} 发现字幕轨 ${tracks.length} 条（视频 ${videoId}）：${trackLabels}`);

    // 首选轨道还没拿到（原生选的是别的语种，或设置里指定了源语言）：请拦截器补拉
    if (preferred && preferred.trackId !== this.adoptedTrackId) {
      this.requestTrack(videoId, preferred.trackId);
    }
  }

  private handleCapture(payload: SubtitleCapturePayload): void {
    if (!this.isCurrentVideo(payload.videoId)) return;
    if (!this.pageVideoId) this.pageVideoId = payload.videoId;
    this.capturedTrackIds.add(payload.trackId);

    // 站点自带的机器翻译轨道不是原始语种：译文由本扩展自己翻译，不采用
    if (payload.translatedToLanguage) return;

    const isPreferred = this.preferredTrackId !== null && payload.trackId === this.preferredTrackId;
    const isAdopted = payload.trackId === this.adoptedTrackId;
    if (this.adoptedTrackId && !isAdopted && !isPreferred) return;

    // 同一条轨道、同样的内容被重发（握手、补拉、切集后的定时刷新都会重放最近一次字幕）：
    // 保持现有字幕与在途翻译，不重新解析
    if (isAdopted && payload.body === this.adoptedBody) {
      console.debug(`${LOG_PREFIX} 字幕内容未变化，继续当前翻译（轨道 ${payload.trackId}）`);
      // 切集或播放器重建后浮层可能被移除：顺手确认一下挂载状态
      this.ensureUiMounted();
      return;
    }

    this.adoptedTrackId = payload.trackId;
    this.adoptedLanguageCode = payload.languageCode;
    this.adoptedBody = payload.body;
    const { cues, rawCount } = this.adapter.parse(payload.body, payload.format, payload);
    this.cues = cues;
    console.info(
      `${LOG_PREFIX} 已获取字幕：${CAPTURE_SOURCE_LABELS[payload.source]}，轨道 ${payload.trackId}` +
        `（${payload.isAutoGenerated ? '自动生成' : '人工'}），格式 ${payload.format}，` +
        `原始 ${rawCount} 条 → 合并后 ${cues.length} 条`,
    );
    console.info(`${LOG_PREFIX} 前 3 条样例：`, cues.slice(0, 3).map(formatCueSample));

    // 交给浮层并挂上控制栏开关；是否显示、要不要隐藏原生字幕由当前模式与语种决定
    this.overlay.setCues(cues);
    this.syncOverlay();
    this.syncNativeCaptions();
    this.startTranslation();
  }

  private handleCaptureError(payload: SubtitleCaptureErrorPayload): void {
    if (!this.isCurrentVideo(payload.videoId)) return;
    // 失败的轨道不再重复请求
    this.failedTrackIds.add(payload.trackId);
    console.warn(
      `${LOG_PREFIX} 获取字幕失败（${CAPTURE_SOURCE_LABELS[payload.source]}，轨道 ${payload.trackId}）：${payload.message}`,
    );
  }
}
