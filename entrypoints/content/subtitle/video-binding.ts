/**
 * <video> 元素监听器（ISOLATED World）
 *
 * 翻译调度器（按播放位置排优先级）与字幕浮层（按播放时间出字幕）都要跟着同一个 <video> 走，
 * 而播放器可能比内容脚本晚挂载，切集 / 重新渲染时 <video> 还可能被换成另一个元素。
 * 这里把「找到它、盯着它、换了就重新绑」收敛成一处，两边共用，不各写一套。
 */

export interface VideoElementWatcherOptions {
  /** 取当前 <video> 元素；播放器还没挂载时返回 null */
  getVideoElement: () => HTMLVideoElement | null;
  /** 需要监听的事件，如 timeupdate / seeked / play / pause */
  events: readonly string[];
  onEvent: (type: string, video: HTMLVideoElement) => void;
  /** 绑定成功时触发：首次绑定与元素被替换后都会调用 */
  onBound?: (video: HTMLVideoElement) => void;
  /** 视频元素还没挂载时的重试间隔与最多重试次数 */
  retryMs?: number;
  maxAttempts?: number;
}

const DEFAULT_RETRY_MS = 500;
const DEFAULT_MAX_ATTEMPTS = 120;

export class VideoElementWatcher {
  private readonly options: VideoElementWatcherOptions;
  private readonly retryMs: number;
  private readonly maxAttempts: number;
  private bound: HTMLVideoElement | null = null;
  private retryTimer: number | null = null;
  private attempts = 0;
  private active = false;

  private readonly handleEvent = (event: Event): void => {
    if (this.bound) this.options.onEvent(event.type, this.bound);
  };

  constructor(options: VideoElementWatcherOptions) {
    this.options = options;
    this.retryMs = options.retryMs ?? DEFAULT_RETRY_MS;
    this.maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  }

  /** 当前绑定的 <video>；还没挂载或已停止监听时为 null */
  get current(): HTMLVideoElement | null {
    return this.bound;
  }

  /** 开始监听：立即找一次 <video>，没找到就定时重试。重复调用无副作用 */
  start(): void {
    if (this.active) {
      this.check();
      return;
    }
    this.active = true;
    this.attempts = 0;
    this.check();
  }

  /**
   * 立即检查一次：<video> 出现了或被换成了别的元素时重新绑定。
   * 事件只来自已绑定的元素，所以调用方在自己的同步流程里主动调它，才能发现「旧元素被替换」
   */
  check(): void {
    if (!this.active) return;
    let video: HTMLVideoElement | null = null;
    try {
      video = this.options.getVideoElement();
    } catch {
      video = null;
    }
    if (video !== this.bound) {
      this.detach();
      this.bound = video;
      if (video) {
        for (const type of this.options.events) video.addEventListener(type, this.handleEvent);
        this.options.onBound?.(video);
      }
    }
    this.scheduleRetry();
  }

  /** 停止监听并解绑；之后 start() 可以重新开始 */
  stop(): void {
    this.active = false;
    this.clearRetry();
    this.detach();
  }

  private detach(): void {
    const video = this.bound;
    this.bound = null;
    if (!video) return;
    for (const type of this.options.events) video.removeEventListener(type, this.handleEvent);
  }

  private scheduleRetry(): void {
    if (this.bound || this.retryTimer !== null || this.attempts >= this.maxAttempts) return;
    this.attempts += 1;
    this.retryTimer = window.setTimeout(() => {
      this.retryTimer = null;
      this.check();
    }, this.retryMs);
  }

  private clearRetry(): void {
    if (this.retryTimer === null) return;
    window.clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }
}
