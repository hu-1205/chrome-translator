/**
 * 整页渐进式双语对照翻译与一键还原引擎
 *
 * 设计要点：
 * - 视口优先渐进翻译（IntersectionObserver + rootMargin 250px 预加载）：滚动到哪翻到哪，首屏极速且省额度
 * - 零“译文中...”占位刷屏：译文返回后再插入 DOM 并伴随柔和淡入动效，不抖动布局
 * - 右下角极轻进度胶囊：实时反馈翻译进度，完成后自动淡出
 * - 结合 MutationObserver + toggle 事件监听动态抽屉/弹窗/无限滚动内容
 * - 支持「双语对照 (bilingual) / 仅看译文 (replace)」无损切换、4 种视觉预设与一键干净还原
 */

import { t } from '../../utils/i18n';
import type {
  BatchTranslateItemResult,
  LanguageCode,
  PageDisplayMode,
  PageLoadingStrategy,
  PageStylePreset,
  RuntimeMessage,
  RuntimeResponse,
  SyncStorageSchema,
} from '../../utils/types';
import { isDomainInList } from './domain';

const STYLE_ELEMENT_ATTR = 'data-translator-style';
const TRANSLATION_NODE_ATTR = 'data-translator-node';
const ORIG_HIDDEN_ATTR = 'data-translator-orig-hidden';

const HARD_SKIP_TAGS = new Set([
  'script',
  'style',
  'noscript',
  'template',
  'svg',
  'math',
  'code',
  'pre',
  'kbd',
  'var',
  'samp',
  'iframe',
  'object',
  'embed',
  'canvas',
  'video',
  'audio',
  'input',
  'textarea',
  'select',
  'option',
  'button',
  'time',
  'relative-time',
  'chrome-translator-selection-ui',
]);

const INLINE_CODE_TAGS = new Set(['code', 'kbd', 'var', 'samp']);

/** 跳过 ARIA 交互/搜索/输入控件角色，防止模拟输入框与工具条被误翻变形 */
const HARD_SKIP_ROLES = new Set([
  'search',
  'searchbox',
  'combobox',
  'textbox',
  'button',
  'toolbar',
  'menubar',
  'menu',
  'menuitem',
  'tablist',
  'tab',
  'spinbutton',
  'slider',
  'switch',
  'checkbox',
  'radio',
]);

const HARD_SKIP_CLASSES = [
  'notranslate',
  'katex',
  'MathJax',
  'mjx-container',
  'sr-only',
  'sr-only-focusable',
  'visually-hidden',
  'screen-reader-text',
  'screen-reader-only',
  'assistive-text',
  'a11y-hidden',
  'btn',
  'Button',
];

const BLOCK_CANDIDATE_TAGS = new Set([
  'p',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'li',
  'blockquote',
  'dd',
  'dt',
  'figcaption',
  'caption',
  'summary',
  'td',
  'th',
  'div',
  'section',
  'article',
]);

const MAX_BATCH_ITEMS = 16;
const MAX_BATCH_CHARS = 2400;
const MAX_BLOCKS_PER_PAGE = 600;
const MAX_BLOCK_TEXT_LENGTH = 2000;
const MUTATION_DEBOUNCE_MS = 320;
const QUEUE_FLUSH_DEBOUNCE_MS = 80;
const VIEWPORT_DWELL_MS = 220;

interface PendingBlock {
  element: HTMLElement;
  text: string;
}

interface TranslatedBlockRecord {
  id: string;
  hostEl: HTMLElement;
  transNode: HTMLSpanElement;
  sourceText: string;
  insertedAfter: boolean;
  savedTextNodes: Map<Text, string>;
  hiddenElements: HTMLElement[];
}

function isSkippableText(raw: string): boolean {
  const text = raw.replace(/\s+/g, ' ').trim();
  if (text.length < 2) return true;
  if (/^[\d\s\p{P}\p{S}]+$/u.test(text)) return true;
  if (/^(https?:\/\/|www\.)\S+$/i.test(text)) return true;
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text)) return true;
  // 裸域名或带路径域名（如 magnitude.dev、space.langbot.app/cloud）
  if (/^[a-z0-9-]+(\.[a-z0-9-]+)+(\/\S*)?$/i.test(text)) return true;
  // 仓库路径或目录路径（无空格且含 /，如 hu-1205/Java、integrations/pi）
  if (/^[^\s/]+\/[^\s]+$/.test(text)) return true;
  // 点开头隐藏目录/配置文件或常见源码文件名（如 .github、.changeset、package.json）
  if (/^\.[a-z0-9._-]+$/i.test(text)) return true;
  if (/^[a-z0-9._-]+\.(md|json|ts|tsx|js|jsx|yml|yaml|lock|toml|txt|py|go|rs|java|css|html|sh|xml|ini|cfg)$/i.test(text)) {
    return true;
  }
  // 常见无后缀仓库根目录文件名（如 LICENSE、README、Makefile、Dockerfile）
  if (/^(LICENSE|README|CHANGELOG|CONTRIBUTING|SECURITY|NOTICE|AUTHORS|COPYING|Makefile|Dockerfile|Jenkinsfile|Procfile|Gemfile|Rakefile|Vagrantfile)$/i.test(text)) {
    return true;
  }
  // Git commit 短/长哈希
  if (/^[0-9a-f]{7,40}$/i.test(text)) return true;
  // 版本号（如 v0.3.25、1.2.0-beta.1）
  if (/^v?\d+(\.\d+){1,3}(-[a-z0-9._-]+)?$/i.test(text)) return true;
  // @ 用户名或作用域包名（如 @magnitudedev/cli@0.3.25、@username）
  if (/^@[a-z0-9._-]+(\/[a-z0-9._-]+)?(@[a-z0-9._-]+)?$/i.test(text)) return true;
  // Issue/PR 编号与简写计数（如 #1234、16.6k、1.4k）
  if (/^#\d+$/.test(text)) return true;
  if (/^\d+(\.\d+)?[kKmMbB+]$/.test(text)) return true;
  return false;
}

/**
 * 判断译文与原文是否实质相同（如专有名词 / 品牌名 "🎭 Playwright" -> "🎭 Playwright"），
 * 相同则跳过重复挂载，避免双语模式下出现两行一模一样的文字。
 */
function isRedundantTranslation(source: string, translated: string): boolean {
  const clean = (s: string) =>
    s
      .replace(/[\p{P}\p{S}\s]+/gu, '')
      .trim()
      .toLowerCase();
  const a = clean(source);
  const b = clean(translated);
  return a.length > 0 && a === b;
}

/**
 * 判断单段文本是否本身已是目标语言，避免把原本就是中文的段落/标签送去大模型重翻烧 Token
 */
function isBlockAlreadyTargetLanguage(text: string, targetLang: LanguageCode): boolean {
  const cjkCount = (text.match(/[\u4e00-\u9fff]/g) ?? []).length;
  const latinWords = text.match(/[A-Za-z]{2,}/g) ?? [];

  if (targetLang === 'zh-CN' || targetLang === 'zh-TW') {
    if (cjkCount === 0) return false;
    // 纯中文或仅夹杂少量专有英文词（如 "3周前"、"用 AI 写代码"）直接跳过
    if (latinWords.length <= 2) return true;
    const nonSpaceLen = text.replace(/\s+/g, '').length || 1;
    // 中文占比 >= 45% 且不含连续 4 个以上英文单词组成的英文长句
    if (cjkCount / nonSpaceLen >= 0.45 && !/[A-Za-z]+(?:\s+[A-Za-z]+){3,}/.test(text)) {
      return true;
    }
    return false;
  }

  if (targetLang === 'en') {
    // 目标为英文时，若无中日韩等非拉丁字符且包含英文词，跳过
    if (cjkCount === 0 && !/[\u3040-\u30ff\uac00-\ud7af\u0400-\u04ff]/.test(text) && latinWords.length > 0) {
      return true;
    }
  }
  return false;
}

/**
 * 简单判断页面主体语言是否已与目标语言一致（用于 skipNativePage）
 */
function isPageAlreadyTargetLanguage(targetLang: LanguageCode): boolean {
  const sample = (document.body?.innerText ?? '').slice(0, 1500).trim();
  if (sample.length < 30) return false;

  const cjkMatches = sample.match(/[\u4e00-\u9fff]/g);
  const cjkRatio = (cjkMatches?.length ?? 0) / sample.length;

  if (targetLang === 'zh-CN' || targetLang === 'zh-TW') {
    return cjkRatio >= 0.35;
  }
  if (targetLang === 'en') {
    const latinMatches = sample.match(/[A-Za-z]/g);
    const latinRatio = (latinMatches?.length ?? 0) / sample.length;
    return latinRatio >= 0.65 && cjkRatio < 0.05;
  }
  return false;
}

function buildPageTranslatorCss(fontSizeScale: number): string {
  const clampedScale = Math.min(1.3, Math.max(0.75, fontSizeScale || 0.95));
  return `
@keyframes ct-trans-fade-in {
  from {
    opacity: 0;
    transform: translateY(3px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}

[${ORIG_HIDDEN_ATTR}="1"] {
  display: none !important;
}

[${TRANSLATION_NODE_ATTR}="translation"] {
  display: block;
  margin-top: 0.3em;
  margin-bottom: 0.2em;
  font-family: inherit;
  font-size: ${clampedScale}em;
  line-height: 1.55;
  font-weight: 400;
  letter-spacing: normal;
  overflow-wrap: break-word;
  white-space: pre-wrap;
  box-sizing: border-box;
  animation: ct-trans-fade-in 0.22s ease-out;
}

[${TRANSLATION_NODE_ATTR}="translation"][data-translator-heading="1"] {
  font-weight: 600;
  margin-top: 0.2em;
  line-height: 1.35;
}

[${TRANSLATION_NODE_ATTR}="translation"][data-translator-state="error"] {
  color: #b91c1c;
  font-size: 0.85em;
}

[${TRANSLATION_NODE_ATTR}="translation"][data-translator-preset="subtle"] {
  color: inherit;
  opacity: 0.78;
}

[${TRANSLATION_NODE_ATTR}="translation"][data-translator-preset="highlight"] {
  color: #1e3a8a;
  background-color: rgba(219, 234, 254, 0.55);
  padding: 4px 8px;
  border-radius: 6px;
}

[${TRANSLATION_NODE_ATTR}="translation"][data-translator-preset="underline"] {
  color: inherit;
  border-bottom: 1.5px dashed rgba(37, 99, 235, 0.55);
  padding-bottom: 2px;
}

[${TRANSLATION_NODE_ATTR}="translation"][data-translator-preset="quote"] {
  color: inherit;
  opacity: 0.88;
  border-left: 3px solid #0f766e;
  background-color: rgba(148, 163, 184, 0.1);
  padding: 4px 10px;
  border-radius: 0 6px 6px 0;
}

/* 表格单元格与短 UI 标签采用紧凑轻量样式，避免满屏灰框与粗竖线干扰排版 */
[${TRANSLATION_NODE_ATTR}="translation"][data-translator-compact="1"] {
  margin-top: 0.15em;
  margin-bottom: 0.1em;
  line-height: 1.4;
}

[${TRANSLATION_NODE_ATTR}="translation"][data-translator-compact="1"][data-translator-preset="quote"],
[${TRANSLATION_NODE_ATTR}="translation"][data-translator-compact="1"][data-translator-preset="highlight"] {
  border-left: none;
  background-color: transparent;
  padding: 0;
  border-radius: 0;
  color: inherit;
  opacity: 0.72;
}

[${TRANSLATION_NODE_ATTR}="progress-pill"] {
  position: fixed;
  right: 18px;
  bottom: 18px;
  z-index: 2147483646;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 7px 13px;
  border-radius: 999px;
  background: rgba(15, 23, 42, 0.86);
  backdrop-filter: blur(8px);
  -webkit-backdrop-filter: blur(8px);
  color: #f8fafc;
  font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', sans-serif;
  font-size: 12px;
  font-weight: 500;
  line-height: 1;
  box-shadow: 0 8px 24px rgba(15, 23, 42, 0.24);
  pointer-events: none;
  transition: opacity 0.25s ease, transform 0.25s ease;
}

[${TRANSLATION_NODE_ATTR}="progress-pill"][data-translator-hidden="1"] {
  opacity: 0;
  transform: translateY(6px);
}

[${TRANSLATION_NODE_ATTR}="progress-dot"] {
  width: 8px;
  height: 8px;
  border-radius: 999px;
  background: linear-gradient(135deg, #14b8a6, #3b82f6);
  flex-shrink: 0;
}
`;
}

type InsertPlacement = 'inside' | 'after' | 'skip';

function getCachedStyle(
  el: Element,
  cache?: WeakMap<Element, CSSStyleDeclaration>,
): CSSStyleDeclaration {
  if (!cache) return window.getComputedStyle(el);
  let style = cache.get(el);
  if (!style) {
    style = window.getComputedStyle(el);
    cache.set(el, style);
  }
  return style;
}

/**
 * 判定译文节点的安全插入策略：
 * - 宿主自身为横向 flex/grid 或被 overflow/line-clamp 裁剪时，不能插在内部（会导致横向挤压成竖排或被裁剪）
 * - 若父容器允许，改为插入在宿主紧后方 ('after')
 * - 若父容器本身也是横向 flex/grid 或表格行（如单行工具条、commit 顶栏），为防止破坏布局直接跳过 ('skip')
 */
function resolveInsertPlacement(
  hostEl: HTMLElement,
  styleCache?: WeakMap<Element, CSSStyleDeclaration>,
): InsertPlacement {
  const style = getCachedStyle(hostEl, styleCache);
  const isHorizontalFlex =
    (style.display === 'flex' || style.display === 'inline-flex') &&
    (style.flexDirection === 'row' || style.flexDirection === 'row-reverse');
  const isGrid = style.display === 'grid' || style.display === 'inline-grid';
  const isClipped =
    style.overflow === 'hidden' ||
    style.overflow === 'clip' ||
    style.overflowY === 'hidden' ||
    style.overflowY === 'clip' ||
    (Boolean(style.webkitLineClamp) && style.webkitLineClamp !== 'none');

  if (!isHorizontalFlex && !isGrid && !isClipped) {
    return 'inside';
  }

  const parent = hostEl.parentElement;
  if (!parent) return 'skip';

  const parentTag = parent.tagName.toLowerCase();
  if (
    parentTag === 'tr' ||
    parentTag === 'table' ||
    parentTag === 'thead' ||
    parentTag === 'tbody' ||
    parentTag === 'tfoot'
  ) {
    return isHorizontalFlex || isGrid ? 'skip' : 'inside';
  }

  const parentStyle = getCachedStyle(parent, styleCache);
  const parentIsHorizontalFlex =
    (parentStyle.display === 'flex' || parentStyle.display === 'inline-flex') &&
    (parentStyle.flexDirection === 'row' || parentStyle.flexDirection === 'row-reverse');
  const parentIsGrid =
    parentStyle.display === 'grid' || parentStyle.display === 'inline-grid';

  if (parentIsHorizontalFlex || parentIsGrid) {
    return 'skip';
  }

  return 'after';
}

/** 排除判定上下文：由设置构建一次，整页扫描与悬停单段翻译共用同一套规则 */
interface ExcludeContext {
  skipTags: Set<string>;
  customSelectors: string[];
}

function buildExcludeContext(settings: SyncStorageSchema): ExcludeContext {
  const skipTags = new Set<string>(HARD_SKIP_TAGS);
  for (const tag of settings.pageTranslate.skipTags) {
    const cleaned = tag.trim().toLowerCase();
    if (cleaned) skipTags.add(cleaned);
  }

  const customSelectors = settings.pageTranslate.customExcludeSelectors
    .map((s) => s.trim())
    .filter(Boolean);

  return { skipTags, customSelectors };
}

function isExcludedElement(el: Element, ctx: ExcludeContext): boolean {
  const tag = el.tagName.toLowerCase();
  if (ctx.skipTags.has(tag)) return true;
  if (el.hasAttribute(TRANSLATION_NODE_ATTR)) return true;
  if (el.getAttribute('translate') === 'no') return true;
  for (const cls of HARD_SKIP_CLASSES) {
    if (el.classList.contains(cls)) return true;
  }
  const role = el.getAttribute('role')?.trim().toLowerCase();
  if (role && HARD_SKIP_ROLES.has(role)) return true;
  if (el.getAttribute('aria-hidden') === 'true') return true;
  if (el instanceof HTMLElement && el.isContentEditable) return true;

  for (const selector of ctx.customSelectors) {
    try {
      if (el.matches(selector)) return true;
    } catch {
      // 忽略用户误填的非法 CSS 选择器
    }
  }
  return false;
}

function isHorizontalFlexStyle(style: CSSStyleDeclaration): boolean {
  const isFlex = style.display === 'flex' || style.display === 'inline-flex';
  if (!isFlex) return false;
  const dir = style.flexDirection;
  return !dir || dir === 'row' || dir === 'row-reverse';
}

/**
 * 判断 <nav> 是否为横向导航栏/选项卡栏（如 GitHub 的 README | License 选项卡、顶部导航条）。
 * 纵向侧边栏抽屉（block 或 flex-direction: column）保持可翻译，横向导航条整体跳过，避免被外层 <div> 吞并成一行乱码。
 */
function isHorizontalNavElement(
  el: Element,
  styleCache: WeakMap<Element, CSSStyleDeclaration>,
): boolean {
  if (el.tagName.toLowerCase() !== 'nav') return false;
  if (isHorizontalFlexStyle(getCachedStyle(el, styleCache))) return true;
  for (const child of Array.from(el.children)) {
    const childTag = child.tagName.toLowerCase();
    if (childTag === 'ul' || childTag === 'ol' || childTag === 'div') {
      if (isHorizontalFlexStyle(getCachedStyle(child, styleCache))) {
        return true;
      }
    }
  }
  return false;
}

function isVisibleElement(
  el: HTMLElement,
  styleCache: WeakMap<Element, CSSStyleDeclaration>,
): boolean {
  const style = getCachedStyle(el, styleCache);
  if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
    return false;
  }
  // 过滤屏幕阅读器专用无障碍隐藏样式（clip: rect(0,0,0,0) / clip-path: inset(50%) / 1px×1px overflow:hidden）
  if (style.clip === 'rect(0px, 0px, 0px, 0px)' || style.clip === 'rect(0, 0, 0, 0)') {
    return false;
  }
  if (typeof style.clipPath === 'string' && /^inset\(\s*(50%|100%)/i.test(style.clipPath)) {
    return false;
  }
  if (
    (style.overflow === 'hidden' || style.overflow === 'clip') &&
    (style.position === 'absolute' || style.position === 'fixed')
  ) {
    const w = Number.parseFloat(style.width);
    const h = Number.parseFloat(style.height);
    if (Number.isFinite(w) && Number.isFinite(h) && w <= 1 && h <= 1) {
      return false;
    }
  }
  return true;
}

/**
 * 提取块内可译文本（整页扫描与悬停单段翻译共用）：
 * 跳过被排除的子元素、不可见内容与标记为不翻译的内联代码；
 * 除完整文本外同步统计「非内联代码文本」，仅由代码等构成的无意义段落返回空串
 */
function extractTranslatableText(
  rootEl: HTMLElement,
  ctx: ExcludeContext,
  styleCache: WeakMap<Element, CSSStyleDeclaration> = new WeakMap(),
): string {
  let fullText = '';
  let nonCodeText = '';

  const walk = (node: Node, insideInlineCode: boolean): void => {
    if (node.nodeType === Node.TEXT_NODE) {
      const val = node.nodeValue ?? '';
      if (val) {
        fullText += val;
        if (!insideInlineCode) {
          nonCodeText += val;
        }
      }
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;

    const childEl = node as Element;
    const tag = childEl.tagName.toLowerCase();

    if (INLINE_CODE_TAGS.has(tag)) {
      if (
        childEl.getAttribute('translate') === 'no' ||
        childEl.classList.contains('notranslate')
      ) {
        return;
      }
      for (const grand of Array.from(childEl.childNodes)) {
        walk(grand, true);
      }
      return;
    }

    if (isExcludedElement(childEl, ctx)) return;
    if (isHorizontalNavElement(childEl, styleCache)) return;
    if (childEl instanceof HTMLElement && !isVisibleElement(childEl, styleCache)) return;

    // <br> 记为空格：textContent 不含换行，否则「第一行<br>第二行」会粘连成「第一行第二行」
    if (tag === 'br') {
      fullText += ' ';
      nonCodeText += ' ';
      return;
    }

    for (const grand of Array.from(childEl.childNodes)) {
      walk(grand, insideInlineCode);
    }
  };

  for (const child of Array.from(rootEl.childNodes)) {
    walk(child, false);
  }

  if (isSkippableText(nonCodeText)) {
    return '';
  }
  return fullText.replace(/\s+/g, ' ').trim();
}

export class PageTranslator {
  private getSettings: () => SyncStorageSchema;
  private isTranslated = false;
  private currentDisplayMode: PageDisplayMode = 'bilingual';
  private currentStrategy: PageLoadingStrategy = 'preload';
  private runId = 0;
  private blockSeq = 0;
  private records: TranslatedBlockRecord[] = [];
  private trackedHosts = new WeakSet<HTMLElement>();
  /** 悬停单段翻译涉及（请求中或已挂载）的宿主；不随整页翻译重置，避免同一段落重复翻译 */
  private hoverHosts = new WeakSet<Element>();
  private hoverHostCount = 0;
  private observedBlockMap = new Map<HTMLElement, string>();
  private dwellTimers = new Map<HTMLElement, number>();
  private queuedBlocks: PendingBlock[] = [];
  private inFlightCount = 0;
  private completedCount = 0;
  private totalQueuedCount = 0;

  private intersectionObserver: IntersectionObserver | null = null;
  private mutationObserver: MutationObserver | null = null;
  private onToggleHandler: ((event: Event) => void) | null = null;
  private pendingMutationRoots = new Set<HTMLElement>();
  private mutationTimer: number | null = null;
  private queueFlushTimer: number | null = null;
  private progressPill: HTMLDivElement | null = null;
  private progressTextEl: HTMLSpanElement | null = null;
  private hidePillTimer: number | null = null;

  constructor(getSettings: () => SyncStorageSchema) {
    this.getSettings = getSettings;
  }

  public getIsTranslated(): boolean {
    return this.isTranslated;
  }

  /**
   * 悬停单段精准翻译（最省 Token）：
   * - 若鼠标所指段落已有译文，则移除该段译文（一键开关）
   * - 否则仅请求并挂载这一段的译文，不触发整页扫描
   */
  public async toggleSingleBlockAtPoint(clientX: number, clientY: number): Promise<void> {
    const settings = this.getSettings();
    if (!settings.general.enabled) return;
    if (isDomainInList(window.location.hostname, settings.siteRules.disabledDomains)) return;

    const hit = document.elementFromPoint(clientX, clientY);
    if (!hit || !(hit instanceof HTMLElement)) return;

    // 若点在已生成的译文节点上，找到对应记录直接移除
    const existingTransNode = hit.closest(`[${TRANSLATION_NODE_ATTR}="translation"]`);
    if (existingTransNode) {
      const rec = this.records.find((r) => r.transNode === existingTransNode);
      if (rec) {
        this.removeBlockRecord(rec);
      }
      return;
    }

    // 与整页翻译共用同一套排除判定
    const ctx = buildExcludeContext(settings);

    // 向上寻找最近的候选正文块，沿途（含命中元素自身）任一节点被排除即跳过
    let targetEl: HTMLElement | null = hit;
    while (targetEl && targetEl !== document.body) {
      if (isExcludedElement(targetEl, ctx)) return;
      if (BLOCK_CANDIDATE_TAGS.has(targetEl.tagName.toLowerCase())) break;
      targetEl = targetEl.parentElement;
    }
    if (!targetEl || targetEl === document.body) return;

    // 候选块之上的祖先被排除（如外层 notranslate 容器）同样跳过，与整页扫描一致
    for (
      let ancestor = targetEl.parentElement;
      ancestor && ancestor !== document.body;
      ancestor = ancestor.parentElement
    ) {
      if (isExcludedElement(ancestor, ctx)) return;
    }

    // 若该段已翻译，再次轻按触发键则还原这一段
    const existingRec = this.records.find((r) => r.hostEl === targetEl);
    if (existingRec) {
      this.removeBlockRecord(existingRec);
      return;
    }

    // 该段的悬停请求正在进行中：连按不重复发起，也不提前释放其占用
    if (this.hoverHosts.has(targetEl)) return;

    if (resolveInsertPlacement(targetEl) === 'skip') return;

    // 按整页翻译的规则取文本：排除内联代码、translate="no" 与不可见内容，仅剩代码的段落视为无可译文本
    const rawText = extractTranslatableText(targetEl, ctx);
    if (
      !rawText ||
      rawText.length > MAX_BLOCK_TEXT_LENGTH ||
      isBlockAlreadyTargetLanguage(rawText, settings.general.targetLang)
    ) {
      return;
    }

    // 记录请求发起时的悬停占用表：仅 restore() 会替换它，据此判断请求期间是否发生过整页还原
    const hoverSetAtRequest = this.hoverHosts;
    this.ensureStyleInjected(settings.pageTranslate.fontSizeScale);
    this.trackedHosts.add(targetEl);
    this.trackHoverHost(targetEl);

    const msg: RuntimeMessage = {
      type: 'TRANSLATE_TEXT',
      payload: {
        text: rawText,
        sourceLang: settings.general.sourceLang,
        targetLang: settings.general.targetLang,
        engineId: settings.general.activeEngineId,
      },
    };

    try {
      const res = (await chrome.runtime.sendMessage(
        msg,
      )) as RuntimeResponse<{ translatedText: string }> | undefined;
      // 异步返回后复核：节点仍在文档内、期间未发生整页还原、插件仍启用且当前站点未被禁用。
      // 仅 runId 变化但未经过还原（如请求期间直接开启整页翻译）时悬停占用仍在，照常处理；
      // 新一轮翻译若在还原后启动，已把该段当作普通块重新收集，这里挂载的结果重复时会被丢弃
      const latestSettings = this.getSettings();
      const ownershipReset = this.hoverHosts !== hoverSetAtRequest;
      if (
        !targetEl.isConnected ||
        (ownershipReset && !this.isTranslated) ||
        !latestSettings.general.enabled ||
        isDomainInList(window.location.hostname, latestSettings.siteRules.disabledDomains)
      ) {
        if (!ownershipReset) this.releaseHoverHost(targetEl);
        return;
      }
      if (res?.ok && res.data.translatedText) {
        // 页面未处于整页翻译态时，单段译文跟随当前设置的展示模式（「仅看译文」时隐藏原文）
        if (!this.isTranslated) {
          this.currentDisplayMode = latestSettings.pageTranslate.displayMode;
        }
        const mounted = !isRedundantTranslation(rawText, res.data.translatedText)
          ? this.mountTranslatedNode(
              `hover_${++this.blockSeq}`,
              { element: targetEl, text: rawText },
              res.data.translatedText,
              'done',
              latestSettings,
            )
          : false;
        if (!mounted) {
          if (!ownershipReset) this.releaseHoverHost(targetEl);
          return;
        }
        // 整页翻译进行中时该段已由悬停翻译完成，取消其排队观察，避免再翻一次
        this.intersectionObserver?.unobserve(targetEl);
        this.observedBlockMap.delete(targetEl);
        const dwellTimer = this.dwellTimers.get(targetEl);
        if (dwellTimer !== undefined) {
          window.clearTimeout(dwellTimer);
          this.dwellTimers.delete(targetEl);
        }
      } else if (res && !res.ok) {
        // 与整页翻译的失败占位使用同一套文案
        const uiLang = latestSettings.general.uiLanguage ?? 'zh-CN';
        this.mountTranslatedNode(
          `hover_${++this.blockSeq}`,
          { element: targetEl, text: rawText },
          `${t('pageTranslateFailedPrefix', uiLang)} ${res.error.message}`,
          'error',
          latestSettings,
        );
        // 失败占位不占用该段，后续整页翻译可重新翻译
        if (!ownershipReset) this.releaseHoverHost(targetEl);
      } else {
        if (!ownershipReset) this.releaseHoverHost(targetEl);
      }
    } catch {
      this.releaseHoverHost(targetEl);
    }
  }

  public async toggle(overrideDisplayMode?: PageDisplayMode): Promise<void> {
    if (this.isTranslated) {
      await this.restore();
    } else {
      await this.translatePage({
        displayMode: overrideDisplayMode,
        isAutoTrigger: false,
      });
    }
  }

  public async translatePage(options?: {
    displayMode?: PageDisplayMode;
    isAutoTrigger?: boolean;
  }): Promise<void> {
    const settings = this.getSettings();
    if (!settings.general.enabled) return;

    if (
      options?.isAutoTrigger &&
      settings.general.skipNativePage &&
      isPageAlreadyTargetLanguage(settings.general.targetLang)
    ) {
      return;
    }

    if (this.isTranslated) {
      await this.restore();
    }

    const currentRun = ++this.runId;
    const displayMode = options?.displayMode ?? settings.pageTranslate.displayMode;
    this.currentDisplayMode = displayMode;
    this.currentStrategy = settings.pageTranslate.loadingStrategy ?? 'preload';
    this.isTranslated = true;
    this.trackedHosts = new WeakSet<HTMLElement>();
    this.observedBlockMap.clear();
    this.clearAllDwellTimers();
    this.queuedBlocks = [];
    this.inFlightCount = 0;
    this.completedCount = 0;
    this.totalQueuedCount = 0;

    this.ensureStyleInjected(settings.pageTranslate.fontSizeScale);

    const blocks = this.collectTranslatableBlocks(document.body, settings);
    if (blocks.length === 0) {
      this.isTranslated = false;
      this.removeStyleElement();
      await this.syncSessionState(null);
      return;
    }

    await this.syncSessionState({
      isTranslated: true,
      displayMode,
      targetLang: settings.general.targetLang,
      engineId: settings.general.activeEngineId,
    });

    // 同步会话状态期间可能已被还原或开启了新一轮翻译：过期的一轮不再启动观察器
    if (currentRun !== this.runId || !this.isTranslated) return;

    if (this.currentStrategy !== 'full') {
      this.startIntersectionObserver(currentRun, this.currentStrategy);
    }
    this.startMutationObserver(currentRun);
    this.registerBlocksForTranslate(blocks, currentRun);
  }

  /**
   * 按当前所选策略分发待翻译块：
   * - full：整页全量翻译（当前首屏段落排最前，立即分批翻译整页）
   * - preload：智能预加载（视口上下 250px 缓冲，进入即翻译）
   * - viewport：严格视口按需（视口 40px 微缓冲 + 220ms 驻留防快速滚屏浪费）
   */
  private registerBlocksForTranslate(
    blocks: PendingBlock[],
    currentRun: number,
  ): void {
    if (!this.isTranslated || currentRun !== this.runId) return;

    // 注册新块前先清理已脱离文档的节点，释放其占用的段数配额
    this.purgeDetachedBlocks();

    const remainingCapacity =
      MAX_BLOCKS_PER_PAGE -
      (this.records.length + this.observedBlockMap.size + this.queuedBlocks.length);
    if (remainingCapacity <= 0) return;

    const slice = blocks.slice(0, remainingCapacity);

    if (this.currentStrategy === 'full') {
      const inView: PendingBlock[] = [];
      const outOfView: PendingBlock[] = [];
      const vh = window.innerHeight;

      for (const blk of slice) {
        if (this.trackedHosts.has(blk.element)) continue;
        this.trackedHosts.add(blk.element);
        const rect = blk.element.getBoundingClientRect();
        if (rect.bottom >= 0 && rect.top <= vh) {
          inView.push(blk);
        } else {
          outOfView.push(blk);
        }
      }

      const ordered = [...inView, ...outOfView];
      if (ordered.length > 0) {
        this.queuedBlocks.push(...ordered);
        this.totalQueuedCount += ordered.length;
        this.scheduleQueueFlush(currentRun);
      }
      return;
    }

    for (const blk of slice) {
      if (this.trackedHosts.has(blk.element)) continue;
      this.trackedHosts.add(blk.element);
      this.observedBlockMap.set(blk.element, blk.text);
      this.intersectionObserver?.observe(blk.element);
    }
  }

  private clearAllDwellTimers(): void {
    for (const timer of this.dwellTimers.values()) {
      window.clearTimeout(timer);
    }
    this.dwellTimers.clear();
  }

  /**
   * 清理已脱离文档的节点并释放其占用的段数配额：
   * SPA 路由切换、虚拟列表回收后，旧块若一直滞留在 records 与 observedBlockMap 中，
   * 既造成强引用泄漏，也会把 MAX_BLOCKS_PER_PAGE 配额耗尽，导致后续动态内容不再翻译
   */
  private purgeDetachedBlocks(): void {
    if (this.records.length > 0) {
      let writeIndex = 0;
      for (let readIndex = 0; readIndex < this.records.length; readIndex += 1) {
        const rec = this.records[readIndex];
        if (!rec) continue;
        // 译文节点已被站点改写移除的记录同样失效：保留会让该块之后的新译文被当作重复而丢弃
        if (rec.hostEl.isConnected && rec.transNode.isConnected) {
          this.records[writeIndex] = rec;
          writeIndex += 1;
          continue;
        }
        // 先还原原文再丢弃：节点若被框架重新插回文档，不会残留被清空的原文与隐藏属性
        this.restoreOriginalContent(rec);
        rec.transNode.remove();
        this.trackedHosts.delete(rec.hostEl);
        this.untrackHoverHost(rec.hostEl);
      }
      this.records.length = writeIndex;
    }

    for (const el of this.observedBlockMap.keys()) {
      if (el.isConnected) continue;
      this.intersectionObserver?.unobserve(el);
      this.observedBlockMap.delete(el);
    }

    for (const el of this.dwellTimers.keys()) {
      if (el.isConnected) continue;
      const timer = this.dwellTimers.get(el);
      if (timer !== undefined) window.clearTimeout(timer);
      this.dwellTimers.delete(el);
    }
  }

  private startIntersectionObserver(
    currentRun: number,
    strategy: Exclude<PageLoadingStrategy, 'full'>,
  ): void {
    this.stopIntersectionObserver();
    const isStrictViewport = strategy === 'viewport';
    const rootMargin = isStrictViewport ? '40px 0px 40px 0px' : '250px 0px 250px 0px';

    this.intersectionObserver = new IntersectionObserver(
      (entries) => {
        if (!this.isTranslated || currentRun !== this.runId) return;

        let added = false;

        for (const entry of entries) {
          const el = entry.target as HTMLElement;

          if (!entry.isIntersecting) {
            // 严格视口模式：未驻留满 220ms 即滑出屏幕，直接撤回不发请求
            if (isStrictViewport) {
              const existingTimer = this.dwellTimers.get(el);
              if (existingTimer !== undefined) {
                window.clearTimeout(existingTimer);
                this.dwellTimers.delete(el);
              }
            }
            continue;
          }

          if (!this.observedBlockMap.has(el)) continue;

          if (!isStrictViewport) {
            const text = this.observedBlockMap.get(el);
            this.intersectionObserver?.unobserve(el);
            this.observedBlockMap.delete(el);
            if (text) {
              this.queuedBlocks.push({ element: el, text });
              this.totalQueuedCount += 1;
              added = true;
            }
          } else if (!this.dwellTimers.has(el)) {
            const timer = window.setTimeout(() => {
              this.dwellTimers.delete(el);
              if (!this.isTranslated || currentRun !== this.runId) return;
              const text = this.observedBlockMap.get(el);
              if (!text || !el.isConnected) return;
              this.intersectionObserver?.unobserve(el);
              this.observedBlockMap.delete(el);
              this.queuedBlocks.push({ element: el, text });
              this.totalQueuedCount += 1;
              this.scheduleQueueFlush(currentRun);
            }, VIEWPORT_DWELL_MS);
            this.dwellTimers.set(el, timer);
          }
        }

        if (added) {
          this.scheduleQueueFlush(currentRun);
        }
      },
      {
        rootMargin,
        threshold: 0,
      },
    );
  }

  private scheduleQueueFlush(currentRun: number): void {
    if (this.queueFlushTimer !== null) return;
    this.queueFlushTimer = window.setTimeout(() => {
      this.queueFlushTimer = null;
      void this.flushTranslationQueue(currentRun);
    }, QUEUE_FLUSH_DEBOUNCE_MS);
  }

  private async flushTranslationQueue(currentRun: number): Promise<void> {
    if (!this.isTranslated || currentRun !== this.runId) return;
    if (this.queuedBlocks.length === 0) return;

    // 取出当前已进入视口的所有块，按小批次并发渐进翻译
    const pending = this.queuedBlocks.splice(0, this.queuedBlocks.length);
    const settings = this.getSettings();
    this.updateProgressPill();

    // 按「条数上限 + 字符上限」动态打包：短词最多 16 条合 1 包，长段自动拆小，极大压缩请求次数
    const batches: PendingBlock[][] = [];
    let currentBatch: PendingBlock[] = [];
    let currentChars = 0;

    for (const blk of pending) {
      const len = blk.text.length;
      if (
        currentBatch.length > 0 &&
        (currentBatch.length >= MAX_BATCH_ITEMS || currentChars + len > MAX_BATCH_CHARS)
      ) {
        batches.push(currentBatch);
        currentBatch = [];
        currentChars = 0;
      }
      currentBatch.push(blk);
      currentChars += len;
    }
    if (currentBatch.length > 0) {
      batches.push(currentBatch);
    }

    // 每批独立发给后台（后台按引擎 maxConcurrency 精确流控），先返回先渲染
    await Promise.all(
      batches.map((batch) => this.translateSingleBatch(batch, currentRun, settings)),
    );
  }

  private async translateSingleBatch(
    batch: PendingBlock[],
    currentRun: number,
    settings: SyncStorageSchema,
  ): Promise<void> {
    if (!this.isTranslated || currentRun !== this.runId || batch.length === 0) return;

    this.inFlightCount += batch.length;
    this.updateProgressPill();

    const idToBlock = new Map<string, PendingBlock>();
    const items = batch.map((blk) => {
      const id = `blk_${currentRun}_${++this.blockSeq}`;
      idToBlock.set(id, blk);
      return { id, text: blk.text };
    });

    const message: RuntimeMessage = {
      type: 'TRANSLATE_BATCH',
      payload: {
        items,
        sourceLang: settings.general.sourceLang,
        targetLang: settings.general.targetLang,
        engineId: settings.general.activeEngineId,
      },
    };

    try {
      const response = (await chrome.runtime.sendMessage(
        message,
      )) as RuntimeResponse<BatchTranslateItemResult[]> | undefined;

      if (!this.isTranslated || currentRun !== this.runId) return;

      if (response && response.ok) {
        for (const item of response.data) {
          const blk = idToBlock.get(item.id);
          if (!blk || !blk.element.isConnected) continue;
          if (item.ok && item.data) {
            if (isRedundantTranslation(blk.text, item.data.translatedText)) {
              continue;
            }
            this.mountTranslatedNode(item.id, blk, item.data.translatedText, 'done', settings);
          } else {
            // 单条失败时静默提示或轻量标记，避免破坏整页观感
            const uiLang = settings.general.uiLanguage ?? 'zh-CN';
            const errText = item.error?.message ?? t('pageTranslateFailedFallback', uiLang);
            this.mountTranslatedNode(
              item.id,
              blk,
              `${t('pageTranslateFailedPrefix', uiLang)} ${errText}`,
              'error',
              settings,
            );
          }
        }
      }
    } catch {
      // 忽略页面跳转或扩展重载时的通信中断
    } finally {
      this.inFlightCount = Math.max(0, this.inFlightCount - batch.length);
      this.completedCount += batch.length;
      if (this.isTranslated && currentRun === this.runId) {
        this.updateProgressPill();
      }
    }
  }

  /**
   * 译文就绪后再挂载至 DOM（零“译文中...”占位，带柔和淡入动效）。
   * 返回是否真正挂载：同一宿主只保留一条译文，重复结果会被丢弃。
   */
  private mountTranslatedNode(
    id: string,
    block: PendingBlock,
    text: string,
    state: 'done' | 'error',
    settings: SyncStorageSchema,
  ): boolean {
    const existingIdx = this.records.findIndex((r) => r.hostEl === block.element);
    const existing = existingIdx >= 0 ? this.records[existingIdx] : undefined;
    if (state === 'done') {
      if (existing) {
        // 已有正常译文：悬停翻译与整页翻译并发命中同一段落时丢弃本次结果
        if (existing.transNode.getAttribute('data-translator-state') !== 'error') return false;
        // 仅有失败占位：移除后由本次译文替换
        this.removeBlockRecord(existing);
      }
    } else if (existing) {
      return false;
    }

    const transNode = document.createElement('span');
    transNode.setAttribute(TRANSLATION_NODE_ATTR, 'translation');
    transNode.setAttribute('data-translator-preset', settings.pageTranslate.stylePreset);
    transNode.setAttribute('data-translator-state', state);
    transNode.setAttribute('translate', 'no');
    if (/^H[1-6]$/.test(block.element.tagName)) {
      transNode.setAttribute('data-translator-heading', '1');
    }
    const hostTag = block.element.tagName.toLowerCase();
    const isCompactBlock =
      hostTag === 'td' ||
      hostTag === 'th' ||
      hostTag === 'dt' ||
      hostTag === 'summary' ||
      (block.text.length < 24 && !block.text.includes('. ') && hostTag !== 'p');
    if (isCompactBlock) {
      transNode.setAttribute('data-translator-compact', '1');
    }
    transNode.textContent = text;

    const placement = resolveInsertPlacement(block.element);
    if (placement === 'skip') return false;

    const insertedAfter = placement === 'after';
    if (insertedAfter) {
      const hostStyle = window.getComputedStyle(block.element);
      const hostFontSize = hostStyle.fontSize;
      if (hostFontSize) {
        const parsedSize = Number.parseFloat(hostFontSize);
        if (Number.isFinite(parsedSize) && parsedSize > 0) {
          const scale = Math.min(1.3, Math.max(0.75, settings.pageTranslate.fontSizeScale || 0.95));
          transNode.style.fontSize = `${(parsedSize * scale).toFixed(1)}px`;
        }
      }
      // 同步宿主的水平对齐方式（解决居中卡片/居中标题下方译文歪向左侧的问题）
      const isFlexCentered =
        (hostStyle.display === 'flex' || hostStyle.display === 'inline-flex') &&
        hostStyle.justifyContent === 'center';
      if (isFlexCentered || hostStyle.textAlign === 'center') {
        transNode.style.textAlign = 'center';
      } else if (hostStyle.textAlign === 'right' || hostStyle.textAlign === 'end') {
        transNode.style.textAlign = hostStyle.textAlign;
      }
      block.element.insertAdjacentElement('afterend', transNode);
    } else {
      block.element.appendChild(transNode);
    }

    const record: TranslatedBlockRecord = {
      id,
      hostEl: block.element,
      transNode,
      sourceText: block.text,
      insertedAfter,
      savedTextNodes: new Map(),
      hiddenElements: [],
    };
    if (this.currentDisplayMode === 'replace' && state === 'done') {
      this.hideOriginalContent(record);
    }
    this.records.push(record);
    return true;
  }

  private updateProgressPill(): void {
    if (!document.body) return;

    if (!this.progressPill) {
      const pill = document.createElement('div');
      pill.setAttribute(TRANSLATION_NODE_ATTR, 'progress-pill');
      pill.setAttribute('translate', 'no');

      const dot = document.createElement('span');
      dot.setAttribute(TRANSLATION_NODE_ATTR, 'progress-dot');

      const label = document.createElement('span');
      pill.appendChild(dot);
      pill.appendChild(label);

      document.body.appendChild(pill);
      this.progressPill = pill;
      this.progressTextEl = label;
    }

    if (this.hidePillTimer !== null) {
      window.clearTimeout(this.hidePillTimer);
      this.hidePillTimer = null;
    }

    const uiLang = this.getSettings().general.uiLanguage ?? 'zh-CN';
    this.progressPill.removeAttribute('data-translator-hidden');
    const modeLabel =
      this.currentStrategy === 'full'
        ? t('pillModeFull', uiLang)
        : this.currentStrategy === 'viewport'
          ? t('pillModeViewport', uiLang)
          : t('pillModePreload', uiLang);

    if (this.inFlightCount > 0 || this.queuedBlocks.length > 0) {
      if (this.progressTextEl) {
        this.progressTextEl.textContent = t('pillRunning', uiLang, {
          mode: modeLabel,
          done: this.completedCount,
          total: this.totalQueuedCount,
        });
      }
    } else {
      if (this.progressTextEl) {
        this.progressTextEl.textContent = t('pillDone', uiLang, {
          done: this.completedCount,
        });
      }
      this.hidePillTimer = window.setTimeout(() => {
        this.progressPill?.setAttribute('data-translator-hidden', '1');
      }, 1600);
    }
  }

  private removeProgressPill(): void {
    if (this.hidePillTimer !== null) {
      window.clearTimeout(this.hidePillTimer);
      this.hidePillTimer = null;
    }
    this.progressPill?.remove();
    this.progressPill = null;
    this.progressTextEl = null;
  }

  private startMutationObserver(currentRun: number): void {
    this.stopMutationObserver();
    if (!document.body) return;

    const isOwnMutationTarget = (node: Node | null): boolean => {
      if (!node || node.nodeType !== Node.ELEMENT_NODE) return false;
      const el = node as Element;
      return (
        el.hasAttribute(TRANSLATION_NODE_ATTR) ||
        el.tagName.toLowerCase() === 'chrome-translator-selection-ui'
      );
    };

    const enqueueDynamicRoot = (el: HTMLElement) => {
      this.pendingMutationRoots.add(el);
      if (this.mutationTimer !== null) {
        window.clearTimeout(this.mutationTimer);
      }
      this.mutationTimer = window.setTimeout(() => {
        this.mutationTimer = null;
        if (!this.isTranslated || currentRun !== this.runId) {
          this.pendingMutationRoots.clear();
          return;
        }
        const pendingRoots = Array.from(this.pendingMutationRoots);
        this.pendingMutationRoots.clear();

        // 动态扫描前先清理已脱离文档的节点：释放段数配额，并让被回收复用的节点可以重新翻译
        this.purgeDetachedBlocks();

        const roots = pendingRoots.filter((r) => r.isConnected);
        if (roots.length === 0) return;

        const latestSettings = this.getSettings();
        const collected: PendingBlock[] = [];
        const seen = new Set<HTMLElement>();

        for (const root of roots) {
          for (const blk of this.collectTranslatableBlocks(root, latestSettings)) {
            if (!seen.has(blk.element) && !this.trackedHosts.has(blk.element)) {
              seen.add(blk.element);
              collected.push(blk);
            }
          }
        }

        if (collected.length > 0) {
          this.registerBlocksForTranslate(collected, currentRun);
        }
      }, MUTATION_DEBOUNCE_MS);
    };

    this.mutationObserver = new MutationObserver((mutations) => {
      if (!this.isTranslated || currentRun !== this.runId) return;

      for (const m of mutations) {
        if (m.type === 'childList') {
          for (const added of Array.from(m.addedNodes)) {
            if (added.nodeType !== Node.ELEMENT_NODE) continue;
            const el = added as HTMLElement;
            if (isOwnMutationTarget(el)) continue;
            enqueueDynamicRoot(el);
          }
        } else if (m.type === 'attributes') {
          const target = m.target;
          if (target.nodeType !== Node.ELEMENT_NODE) continue;
          const el = target as HTMLElement;
          if (isOwnMutationTarget(el) || this.trackedHosts.has(el)) continue;
          enqueueDynamicRoot(el);
        }
      }
    });

    this.mutationObserver.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['hidden', 'open', 'aria-hidden', 'aria-expanded'],
    });

    this.onToggleHandler = (event: Event) => {
      if (!this.isTranslated || currentRun !== this.runId) return;
      const target = event.target;
      if (!(target instanceof HTMLElement) || isOwnMutationTarget(target)) return;
      enqueueDynamicRoot(target);
    };
    document.addEventListener('toggle', this.onToggleHandler, true);
  }

  public dispose(): void {
    this.stopIntersectionObserver();
    this.stopMutationObserver();
    this.removeProgressPill();
  }

  private stopIntersectionObserver(): void {
    if (this.intersectionObserver) {
      this.intersectionObserver.disconnect();
      this.intersectionObserver = null;
    }
    this.clearAllDwellTimers();
    if (this.queueFlushTimer !== null) {
      window.clearTimeout(this.queueFlushTimer);
      this.queueFlushTimer = null;
    }
    this.observedBlockMap.clear();
    this.queuedBlocks = [];
  }

  private stopMutationObserver(): void {
    if (this.mutationObserver) {
      this.mutationObserver.disconnect();
      this.mutationObserver = null;
    }
    if (this.onToggleHandler) {
      document.removeEventListener('toggle', this.onToggleHandler, true);
      this.onToggleHandler = null;
    }
    if (this.mutationTimer !== null) {
      window.clearTimeout(this.mutationTimer);
      this.mutationTimer = null;
    }
    this.pendingMutationRoots.clear();
  }

  /** 是否有已挂载的译文（整页翻译或悬停单段翻译） */
  public hasAnyTranslations(): boolean {
    return this.records.length > 0;
  }

  /**
   * 动态切换展示模式（双语对照 / 仅看译文）或样式预设，无需重新请求接口。
   * 页面未处于整页翻译态但存在悬停单段译文时，同样要把新的视觉设置应用到这些译文上
   */
  public async applyVisualSettings(
    displayMode: PageDisplayMode,
    stylePreset: PageStylePreset,
    fontSizeScale: number,
  ): Promise<void> {
    if (!this.isTranslated && this.records.length === 0) return;

    this.ensureStyleInjected(fontSizeScale);
    const scale = Math.min(1.3, Math.max(0.75, fontSizeScale || 0.95));
    for (const rec of this.records) {
      rec.transNode.setAttribute('data-translator-preset', stylePreset);
      if (rec.insertedAfter) {
        const parsedSize = Number.parseFloat(window.getComputedStyle(rec.hostEl).fontSize);
        if (Number.isFinite(parsedSize) && parsedSize > 0) {
          rec.transNode.style.fontSize = `${(parsedSize * scale).toFixed(1)}px`;
        }
      }
    }

    if (displayMode !== this.currentDisplayMode) {
      this.applyDisplayMode(displayMode);
      // 仅整页翻译态需要同步标签页状态（Popup 据此显示当前模式）
      if (this.isTranslated) {
        const settings = this.getSettings();
        await this.syncSessionState({
          isTranslated: true,
          displayMode,
          targetLang: settings.general.targetLang,
          engineId: settings.general.activeEngineId,
        });
      }
    }
  }

  /**
   * 一键完整还原网页原始 DOM，确保零节点与零样式残留
   */
  public async restore(): Promise<void> {
    this.runId += 1;
    this.isTranslated = false;
    this.stopIntersectionObserver();
    this.stopMutationObserver();
    this.removeProgressPill();

    for (const rec of this.records) {
      this.restoreOriginalContent(rec);
      rec.transNode.remove();
    }
    this.records = [];
    this.trackedHosts = new WeakSet<HTMLElement>();
    this.hoverHosts = new WeakSet<Element>();
    this.hoverHostCount = 0;
    this.inFlightCount = 0;
    this.completedCount = 0;
    this.totalQueuedCount = 0;

    document.querySelectorAll(`[${TRANSLATION_NODE_ATTR}]`).forEach((node) => node.remove());
    document.querySelectorAll(`[${ORIG_HIDDEN_ATTR}]`).forEach((el) => {
      el.removeAttribute(ORIG_HIDDEN_ATTR);
    });

    this.removeStyleElement();
    await this.syncSessionState(null);
  }

  private trackHoverHost(el: Element): void {
    if (this.hoverHosts.has(el)) return;
    this.hoverHosts.add(el);
    this.hoverHostCount += 1;
  }

  private untrackHoverHost(el: Element): void {
    if (!this.hoverHosts.has(el)) return;
    this.hoverHosts.delete(el);
    this.hoverHostCount = Math.max(0, this.hoverHostCount - 1);
  }

  /** 悬停翻译未挂载译文（冗余、失败或节点已断开）时，释放对该段落的占用 */
  private releaseHoverHost(el: HTMLElement): void {
    this.trackedHosts.delete(el);
    this.untrackHoverHost(el);
  }

  /** 移除单条译文记录并还原对应原文（供悬停单段翻译的开关使用） */
  private removeBlockRecord(rec: TranslatedBlockRecord): void {
    this.restoreOriginalContent(rec);
    rec.transNode.remove();
    const idx = this.records.indexOf(rec);
    if (idx >= 0) {
      this.records.splice(idx, 1);
    }
    this.releaseHoverHost(rec.hostEl);
  }

  private applyDisplayMode(mode: PageDisplayMode): void {
    this.currentDisplayMode = mode;
    for (const rec of this.records) {
      // 失败占位不是译文：「仅看译文」模式下跳过它并保留原文，避免整块内容从页面上消失
      const isErrorPlaceholder =
        rec.transNode.getAttribute('data-translator-state') === 'error';
      if (mode === 'replace' && !isErrorPlaceholder) {
        this.hideOriginalContent(rec);
      } else {
        this.restoreOriginalContent(rec);
      }
    }
  }

  private hideOriginalContent(rec: TranslatedBlockRecord): void {
    if (rec.insertedAfter) {
      rec.hostEl.setAttribute(ORIG_HIDDEN_ATTR, '1');
      return;
    }
    if (rec.savedTextNodes.size > 0 || rec.hiddenElements.length > 0) return;
    for (const child of Array.from(rec.hostEl.childNodes)) {
      if (child === rec.transNode) continue;
      if (child.nodeType === Node.TEXT_NODE) {
        const textNode = child as Text;
        if (textNode.nodeValue && textNode.nodeValue.trim().length > 0) {
          rec.savedTextNodes.set(textNode, textNode.nodeValue);
          textNode.nodeValue = '';
        }
      } else if (child.nodeType === Node.ELEMENT_NODE) {
        const childEl = child as HTMLElement;
        if (!childEl.hasAttribute(TRANSLATION_NODE_ATTR)) {
          childEl.setAttribute(ORIG_HIDDEN_ATTR, '1');
          rec.hiddenElements.push(childEl);
        }
      }
    }
  }

  private restoreOriginalContent(rec: TranslatedBlockRecord): void {
    if (rec.insertedAfter) {
      rec.hostEl.removeAttribute(ORIG_HIDDEN_ATTR);
      return;
    }
    for (const [textNode, originalValue] of rec.savedTextNodes.entries()) {
      textNode.nodeValue = originalValue;
    }
    rec.savedTextNodes.clear();

    for (const childEl of rec.hiddenElements) {
      childEl.removeAttribute(ORIG_HIDDEN_ATTR);
    }
    rec.hiddenElements = [];
  }

  private collectTranslatableBlocks(
    root: HTMLElement | null,
    settings: SyncStorageSchema,
  ): PendingBlock[] {
    if (!root) return [];

    const ctx = buildExcludeContext(settings);
    const styleCache = new WeakMap<Element, CSSStyleDeclaration>();

    let ancestor: Element | null = root;
    while (ancestor && ancestor !== document.body) {
      if (isExcludedElement(ancestor, ctx) || isHorizontalNavElement(ancestor, styleCache)) {
        return [];
      }
      ancestor = ancestor.parentElement;
    }

    const candidates: HTMLElement[] = [];

    if (
      root !== document.body &&
      !isExcludedElement(root, ctx) &&
      !isHorizontalNavElement(root, styleCache) &&
      BLOCK_CANDIDATE_TAGS.has(root.tagName.toLowerCase())
    ) {
      candidates.push(root);
    }

    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT, {
      acceptNode(node) {
        const el = node as Element;
        if (isExcludedElement(el, ctx) || isHorizontalNavElement(el, styleCache)) {
          return NodeFilter.FILTER_REJECT;
        }
        const tag = el.tagName.toLowerCase();
        if (BLOCK_CANDIDATE_TAGS.has(tag)) {
          return NodeFilter.FILTER_ACCEPT;
        }
        return NodeFilter.FILTER_SKIP;
      },
    });

    let current = walker.nextNode();
    while (current) {
      candidates.push(current as HTMLElement);
      current = walker.nextNode();
    }

    // O(n) 叶子块筛选：每选中一个块，沿 parentElement 标记其祖先，避免 O(n²) 的 contains 遍历
    const selectedAncestors = new Set<Element>();
    const markAncestorsSelected = (el: Element): void => {
      let p = el.parentElement;
      while (p && !selectedAncestors.has(p)) {
        selectedAncestors.add(p);
        if (p === root) break;
        p = p.parentElement;
      }
    };

    // 悬停翻译涉及的段落（含其内部子块）视为已翻译：不重复收集，但照常标记祖先，
    // 避免父块被整体翻译后与悬停译文内容重叠
    const hasHoverHosts = this.hoverHostCount > 0;
    const isCoveredByHoverHost = (el: Element): boolean => {
      for (let node: Element | null = el; node && node !== document.body; node = node.parentElement) {
        if (this.hoverHosts.has(node)) return true;
      }
      return false;
    };

    const results: PendingBlock[] = [];

    for (let i = candidates.length - 1; i >= 0; i -= 1) {
      const el = candidates[i];
      if (!el || selectedAncestors.has(el) || !isVisibleElement(el, styleCache)) continue;

      if (hasHoverHosts && isCoveredByHoverHost(el)) {
        markAncestorsSelected(el);
        continue;
      }

      // 提前过滤掉插入译文必然导致横向挤压变形的单行 Flex/Grid 工具条容器；
      // 若其内部确有文本，则顺带标记祖先容器，防止外层 <div> 把被跳过的选项卡栏/工具条文字整条吞并后再翻成一行
      if (resolveInsertPlacement(el, styleCache) === 'skip') {
        if ((el.textContent ?? '').trim().length > 0) {
          markAncestorsSelected(el);
        }
        continue;
      }

      const text = extractTranslatableText(el, ctx, styleCache);
      if (isSkippableText(text)) continue;
      if (text.length > MAX_BLOCK_TEXT_LENGTH) continue;
      if (isBlockAlreadyTargetLanguage(text, settings.general.targetLang)) continue;

      results.push({ element: el, text });
      markAncestorsSelected(el);
    }

    results.reverse();
    return results.slice(0, MAX_BLOCKS_PER_PAGE);
  }

  private ensureStyleInjected(fontSizeScale: number): void {
    let styleEl = document.head.querySelector(
      `style[${STYLE_ELEMENT_ATTR}="page"]`,
    ) as HTMLStyleElement | null;
    if (!styleEl) {
      styleEl = document.createElement('style');
      styleEl.setAttribute(STYLE_ELEMENT_ATTR, 'page');
      document.head.appendChild(styleEl);
    }
    styleEl.textContent = buildPageTranslatorCss(fontSizeScale);
  }

  private removeStyleElement(): void {
    document.head
      ?.querySelectorAll(`style[${STYLE_ELEMENT_ATTR}="page"]`)
      .forEach((el) => el.remove());
  }

  private async syncSessionState(
    state: {
      isTranslated: boolean;
      displayMode: PageDisplayMode;
      targetLang: LanguageCode;
      engineId: SyncStorageSchema['general']['activeEngineId'];
    } | null,
  ): Promise<void> {
    try {
      const message: RuntimeMessage = {
        type: 'SET_TAB_STATE',
        payload: { state },
      };
      await chrome.runtime.sendMessage(message);
    } catch {
      // 忽略扩展上下文失效时的状态同步异常
    }
  }
}
