/**
 * 视频外挂字幕浮层（ISOLATED World，Shadow DOM）
 *
 * - 挂在播放器容器内（adapter.getPlayerContainer()），宿主页面的样式进不来，站点的整页翻译也不会碰到它；
 * - 只负责「此刻该显示什么」：按播放时间二分查找命中的字幕，命中条目和文本没变就不碰 DOM；
 * - 不拦截任何鼠标事件：点击暂停、双击全屏、拖拽进度条都照常落到播放器上；
 * - 字幕内容与译文由 SubtitleController / SubtitleTranslator 提供，这里不做翻译，也不决定展示模式。
 *
 * 安全：YouTube 开启了 Trusted Types，这里全程只用 createElement + textContent，不使用 innerHTML。
 */

import type { SubtitleDisplayMode } from '../../../utils/types';
import type { ISubtitleAdapter, SubtitleCue } from './types';
import { VideoElementWatcher } from './video-binding';

/** 浮层的宿主标签；整页翻译按这个名字跳过 */
export const SUBTITLE_OVERLAY_TAG = 'xht-subtitle-overlay';

/**
 * 层级：要盖住视频和底部渐变遮罩，又要让播放器的菜单 / 弹层盖住自己。
 * YouTube 播放器内部由下到上依次是视频、底部渐变（58）、控制栏（59）、字幕（60）
 */
const OVERLAY_Z_INDEX = 60;
const FONT_STACK =
  '"YouTube Noto", Roboto, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans", "Helvetica Neue", Arial, sans-serif';
/** 播放器高度为参考高度时的字号与底部间距（底部间距给进度条和控制栏留着） */
const DEFAULT_FONT_SIZE_PX = 22;
const DEFAULT_BOTTOM_PX = 64;
const REFERENCE_PLAYER_HEIGHT_PX = 540;
const MIN_SCALE = 0.62;
const MAX_SCALE = 2.4;
const MIN_FONT_SIZE_PX = 15;
const MAX_FONT_SIZE_PX = 54;
/**
 * 底部间距的下限：站点控制栏（约 48px）加进度条（约 5px）在任何尺寸的播放器里都占着底部这一带，
 * 小窗里也要让开；上限防止大屏上字幕飘得太高
 */
const MIN_BOTTOM_PX = 60;
const MAX_BOTTOM_PX = 110;
/**
 * timeupdate 约每 250ms 才来一次，字幕切换会晚最多 250ms。
 * 距离「当前字幕结束」或「下一条字幕开始」不到这么久时，改用定时器到点精确切换
 */
const MAX_BOUNDARY_TIMER_MS = 2000;
const BOUNDARY_TIMER_SLACK_MS = 4;
/**
 * 定时器到点了、播放时间却没走到切换点（刚好在字幕切换前卡住）：至少隔这么久再看一次，
 * 否则播放时间停在切换点前一两毫秒时会每隔几毫秒空转一回
 */
const STALL_RETRY_MS = 50;

const OVERLAY_CSS = `
:host {
  all: initial;
}
.xht-sub-box {
  display: inline-block;
  box-sizing: border-box;
  max-width: 86%;
  margin: 0;
  padding: 10px 18px;
  border: 0;
  border-radius: 10px;
  background: rgba(12, 16, 24, 0.78);
  box-shadow: 0 4px 18px rgba(0, 0, 0, 0.28);
  color: #ffffff;
  font-family: ${FONT_STACK};
  font-size: var(--xht-sub-font-size, ${DEFAULT_FONT_SIZE_PX}px);
  font-size-adjust: none;
  font-weight: 600;
  font-style: normal;
  font-variant: normal;
  letter-spacing: normal;
  line-height: 1.45;
  text-align: center;
  text-transform: none;
  text-decoration: none;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  cursor: default;
  text-shadow: 0 1px 2px rgba(0, 0, 0, 0.9), 0 0 6px rgba(0, 0, 0, 0.65);
  pointer-events: none;
  user-select: none;
  animation: xht-sub-fade-in 0.16s ease-out;
}
.xht-sub-box[hidden] {
  display: none;
}
.xht-sub-line {
  display: block;
}
.xht-sub-line[hidden] {
  display: none;
}
/* 原文：副行，字号略小、颜色柔和 */
.xht-sub-original {
  margin-top: 3px;
  font-size: 0.8em;
  font-weight: 400;
  color: rgba(232, 238, 246, 0.84);
}
@keyframes xht-sub-fade-in {
  from {
    opacity: 0;
  }
  to {
    opacity: 1;
  }
}
@media (prefers-reduced-motion: reduce) {
  .xht-sub-box {
    animation: none;
  }
}
`;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * 最后一个 start 不晚于 currentTime 的字幕下标；没有则返回「下一个开始位置 - 1」的语义由调用方处理。
 * 字幕按开始时间升序且互不重叠，所以命中当前时间的至多一条
 */
function findLastStartedIndex(cues: readonly SubtitleCue[], currentTime: number): number {
  let low = 0;
  let high = cues.length - 1;
  let found = -1;
  while (low <= high) {
    const middle = (low + high) >>> 1;
    if (cues[middle]!.start <= currentTime) {
      found = middle;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return found;
}

/** 第一个 start 晚于 currentTime 的字幕下标；之后没有字幕时为 -1 */
function findNextStartIndex(cues: readonly SubtitleCue[], currentTime: number): number {
  let low = 0;
  let high = cues.length - 1;
  let found = -1;
  while (low <= high) {
    const middle = (low + high) >>> 1;
    if (cues[middle]!.start > currentTime) {
      found = middle;
      high = middle - 1;
    } else {
      low = middle + 1;
    }
  }
  return found;
}

function findActiveSubtitleCueIndex(cues: readonly SubtitleCue[], currentTime: number): number {
  if (cues.length === 0 || !(currentTime >= 0)) return -1;
  const candidate = findLastStartedIndex(cues, currentTime);
  if (candidate < 0) return -1;
  // 归一化后的字幕互不重叠，命中的只可能是这一条；再向前多看一条，容忍人工字幕的微小重叠
  for (let index = candidate; index >= candidate - 1 && index >= 0; index -= 1) {
    const cue = cues[index]!;
    if (currentTime < cue.end) return index;
  }
  return -1;
}

/**
 * 二分查找当前播放时间命中的字幕（O(log N)，不做全量遍历）。
 * 一条字幕的生效范围是 [start, end)；落在两条字幕之间、超出首尾或数组为空时返回 null
 */
export function findActiveSubtitleCue(
  cues: readonly SubtitleCue[],
  currentTime: number,
): SubtitleCue | null {
  const index = findActiveSubtitleCueIndex(cues, currentTime);
  return index >= 0 ? cues[index]! : null;
}

/** 按播放器高度放大字号与底部间距：全屏、剧场模式下画面变大，字幕跟着变大 */
export function resolveSubtitleLayout(playerHeight: number): { fontSizePx: number; bottomPx: number } {
  const ratio = playerHeight > 0 ? playerHeight / REFERENCE_PLAYER_HEIGHT_PX : 1;
  const scale = clamp(Number.isFinite(ratio) ? ratio : 1, MIN_SCALE, MAX_SCALE);
  return {
    fontSizePx: Math.round(clamp(DEFAULT_FONT_SIZE_PX * scale, MIN_FONT_SIZE_PX, MAX_FONT_SIZE_PX)),
    // 底部间距不跟着等比放大：控制栏和进度条的高度不随播放器变化，按平方根缓慢增长就够
    bottomPx: Math.round(clamp(DEFAULT_BOTTOM_PX * Math.sqrt(scale), MIN_BOTTOM_PX, MAX_BOTTOM_PX)),
  };
}

const RTL_PATTERN = /[\u0590-\u05ff\u0600-\u06ff\u0750-\u077f\u08a0-\u08ff\ufb50-\ufdff\ufe70-\ufeff]/;

/** 文字里含阿拉伯语、希伯来语等从右到左的字符时按 rtl 排版，否则 ltr */
export function detectTextDirection(text: string): 'ltr' | 'rtl' {
  return RTL_PATTERN.test(text) ? 'rtl' : 'ltr';
}

/** 宿主元素的关键样式全部写成内联 !important：页面的通用选择器压不过它 */
function applyHostStyles(host: HTMLElement): void {
  const style = host.style;
  style.setProperty('all', 'initial', 'important');
  style.setProperty('position', 'absolute', 'important');
  style.setProperty('left', '0', 'important');
  style.setProperty('right', '0', 'important');
  style.setProperty('bottom', `${DEFAULT_BOTTOM_PX}px`, 'important');
  style.setProperty('z-index', String(OVERLAY_Z_INDEX), 'important');
  style.setProperty('display', 'flex', 'important');
  style.setProperty('justify-content', 'center', 'important');
  style.setProperty('align-items', 'flex-end', 'important');
  style.setProperty('pointer-events', 'none', 'important');
  style.setProperty('user-select', 'none', 'important');
  style.setProperty('margin', '0', 'important');
  style.setProperty('padding', '0', 'important');
  style.setProperty('border', '0', 'important');
  style.setProperty('background', 'none', 'important');
  style.setProperty('visibility', 'visible', 'important');
  style.setProperty('opacity', '1', 'important');
  style.setProperty('transform', 'none', 'important');
}

function readPlayerHeight(container: HTMLElement): number {
  const layoutHeight = container.clientHeight || Math.round(container.getBoundingClientRect().height);
  return Number.isFinite(layoutHeight) ? layoutHeight : 0;
}

export interface SubtitleOverlayOptions {
  adapter: ISubtitleAdapter;
  /** 当前展示模式 */
  getDisplayMode: () => SubtitleDisplayMode;
  /**
   * 仅译文模式下这一条的译文还没到怎么办：先显示原文（默认，不留空档），或先不显示。
   * 两种做法都不会出现「翻译中」之类的占位文字
   */
  translatedFallback?: 'original' | 'hidden';
  /** 挂载状态变化时通知：宿主据此决定是否隐藏站点原生字幕 */
  onMountChange?: (mounted: boolean) => void;
  /** 视频元素还没挂载时的重试间隔；仅单测需要缩短 */
  videoBindRetryMs?: number;
}

export class SubtitleOverlay {
  private readonly adapter: ISubtitleAdapter;
  private readonly getDisplayMode: () => SubtitleDisplayMode;
  private readonly translatedFallback: 'original' | 'hidden';
  private readonly onMountChange: ((mounted: boolean) => void) | undefined;
  private readonly watcher: VideoElementWatcher;

  private cues: readonly SubtitleCue[] | null = null;
  private active = false;

  private host: HTMLElement | null = null;
  private box: HTMLElement | null = null;
  private mainLine: HTMLElement | null = null;
  private subLine: HTMLElement | null = null;
  private lastMain = '';
  private lastSub = '';

  private resizeObserver: ResizeObserver | null = null;
  private boundaryTimer: number | null = null;
  /** 刚刚到点、但播放时间还没走到的切换点；仅在下一次 render 里参考 */
  private stalledBoundary: number | null = null;

  private readonly onFullscreenChange = (): void => this.applyLayout();

  constructor(options: SubtitleOverlayOptions) {
    this.adapter = options.adapter;
    this.getDisplayMode = options.getDisplayMode;
    this.translatedFallback = options.translatedFallback ?? 'original';
    this.onMountChange = options.onMountChange;
    this.watcher = new VideoElementWatcher({
      getVideoElement: () => this.adapter.getVideoElement(),
      events: ['timeupdate', 'seeked', 'play', 'pause'],
      onEvent: () => this.render(),
      // 视频元素挂上或被替换后立即按它的播放时间出一次字幕
      onBound: () => this.render(),
      retryMs: options.videoBindRetryMs,
    });
  }

  /** 设置当前视频的字幕；传 null 表示当前视频没有可显示的字幕（切集、停止） */
  setCues(cues: readonly SubtitleCue[] | null): void {
    this.cues = cues && cues.length > 0 ? cues : null;
    this.lastMain = '';
    this.lastSub = '';
    this.sync();
  }

  /**
   * 是否显示浮层：关闭模式、字幕与目标语言同语种时关闭。
   * 已采用的字幕会保留，重新打开时立即恢复
   */
  setActive(active: boolean): void {
    if (this.active === active) return;
    this.active = active;
    this.sync();
  }

  /** 按当前播放时间重绘：字幕、模式变化，或新一批译文到达时调用 */
  refresh(): void {
    if (!this.active || !this.cues) return;
    this.ensureMounted();
    this.render();
  }

  /** 浮层是否挂在播放器里 */
  isMounted(): boolean {
    return this.host !== null && this.host.isConnected;
  }

  /** 卸载并清空：移除宿主元素、停掉全部监听 */
  dispose(): void {
    this.active = false;
    this.cues = null;
    this.unmountHost();
  }

  private sync(): void {
    if (this.active && this.cues) {
      this.ensureMounted();
      this.render();
    } else {
      this.unmountHost();
    }
  }

  /** 确认浮层挂在当前的播放器容器里：播放器晚挂载或被站点重建时（重新）挂上去 */
  ensureMounted(): void {
    if (!this.active || !this.cues) return;
    let container: HTMLElement | null = null;
    try {
      container = this.adapter.getPlayerContainer();
    } catch {
      container = null;
    }
    // 播放器还没出现：保持未挂载，等调用方下次再确认（控制器定期调用）
    if (!container) {
      this.unmountHost();
      return;
    }
    if (this.host && this.host.isConnected && this.host.parentElement === container) {
      // 顺便确认 <video> 没有被换成别的元素
      this.watcher.start();
      return;
    }
    this.unmountHost();
    this.mount(container);
  }

  private mount(container: HTMLElement): void {
    const host = document.createElement(SUBTITLE_OVERLAY_TAG);
    applyHostStyles(host);
    const shadow = host.attachShadow({ mode: 'open' });

    const style = document.createElement('style');
    style.textContent = OVERLAY_CSS;
    const mainLine = document.createElement('span');
    mainLine.className = 'xht-sub-line xht-sub-translated';
    const subLine = document.createElement('span');
    subLine.className = 'xht-sub-line xht-sub-original';
    subLine.hidden = true;
    const box = document.createElement('div');
    box.className = 'xht-sub-box';
    box.hidden = true;
    box.append(mainLine, subLine);
    shadow.append(style, box);

    container.appendChild(host);
    this.host = host;
    this.box = box;
    this.mainLine = mainLine;
    this.subLine = subLine;

    // 全屏、剧场模式、窗口缩放都会改变播放器尺寸
    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => this.applyLayout());
      this.resizeObserver.observe(container);
    }
    document.addEventListener('fullscreenchange', this.onFullscreenChange);
    this.applyLayout();
    this.watcher.start();
    this.onMountChange?.(true);
  }

  private unmountHost(): void {
    const wasMounted = this.host !== null;
    this.watcher.stop();
    this.clearBoundaryTimer();
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    document.removeEventListener('fullscreenchange', this.onFullscreenChange);
    this.host?.remove();
    this.host = null;
    this.box = null;
    this.mainLine = null;
    this.subLine = null;
    this.lastMain = '';
    this.lastSub = '';
    if (wasMounted) this.onMountChange?.(false);
  }

  /** 按播放器尺寸更新字号与底部间距 */
  private applyLayout(): void {
    if (!this.host) return;
    const container = this.host.parentElement;
    if (!container) return;
    const { fontSizePx, bottomPx } = resolveSubtitleLayout(readPlayerHeight(container));
    this.host.style.setProperty('--xht-sub-font-size', `${fontSizePx}px`);
    this.host.style.setProperty('bottom', `${bottomPx}px`, 'important');
  }

  /** 当前这一刻该显示的主行 / 副行文字；都为空时不显示 */
  private resolveVisibleText(time: number): { main: string; sub: string; boundary: number | null } {
    const cues = this.cues;
    if (!cues || cues.length === 0) return { main: '', sub: '', boundary: null };

    const index = findActiveSubtitleCueIndex(cues, time);
    const cue = index >= 0 ? cues[index]! : null;
    // 下一个需要切换画面的时间点：当前字幕结束，或者空档之后下一条开始
    const next = cues[index >= 0 ? index + 1 : findNextStartIndex(cues, time)];
    const boundary = cue ? cue.end : next ? next.start : null;

    const mode = this.getDisplayMode();
    if (!cue || mode === 'off') return { main: '', sub: '', boundary };

    const translated = cue.translatedText?.trim() ?? '';
    if (mode === 'bilingual') {
      // 译文在上、原文在下；译文还没到时先只显示原文，不留空档
      return translated ? { main: translated, sub: cue.text, boundary } : { main: cue.text, sub: '', boundary };
    }
    if (translated) return { main: translated, sub: '', boundary };
    return this.translatedFallback === 'original'
      ? { main: cue.text, sub: '', boundary }
      : { main: '', sub: '', boundary };
  }

  private render(): void {
    // 上一次定时器到点后还没走到切换点：这次按卡顿处理
    const stalledBoundary = this.stalledBoundary;
    this.clearBoundaryTimer();
    if (!this.active || !this.cues || !this.box || !this.mainLine || !this.subLine) return;
    const video = this.watcher.current;
    if (!video) {
      this.updateText('', '');
      return;
    }
    const time = video.currentTime;
    const { main, sub, boundary } = this.resolveVisibleText(time);
    this.updateText(main, sub);

    // 播放中且临近切换点：定时器到点再画一次，字幕切换不必等下一次 timeupdate
    if (boundary === null || video.paused) return;
    let delayMs = (boundary - time) * 1000;
    if (!(delayMs > 0) || delayMs > MAX_BOUNDARY_TIMER_MS) return;
    if (stalledBoundary === boundary) delayMs = Math.max(delayMs, STALL_RETRY_MS);
    this.boundaryTimer = window.setTimeout(() => {
      this.boundaryTimer = null;
      this.stalledBoundary = boundary;
      this.render();
    }, delayMs + BOUNDARY_TIMER_SLACK_MS);
  }

  /** 只在文字真的变化时才写 DOM；高频 timeupdate 不会造成无效重绘 */
  private updateText(main: string, sub: string): void {
    if (main === this.lastMain && sub === this.lastSub) return;
    this.lastMain = main;
    this.lastSub = sub;
    if (this.mainLine) {
      this.mainLine.textContent = main;
      this.mainLine.dir = detectTextDirection(main);
    }
    if (this.subLine) {
      this.subLine.textContent = sub;
      this.subLine.dir = detectTextDirection(sub);
      this.subLine.hidden = sub === '';
    }
    if (this.box) this.box.hidden = main === '' && sub === '';
  }

  private clearBoundaryTimer(): void {
    this.stalledBoundary = null;
    if (this.boundaryTimer === null) return;
    window.clearTimeout(this.boundaryTimer);
    this.boundaryTimer = null;
  }
}
