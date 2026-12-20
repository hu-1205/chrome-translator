/**
 * 播放器控制栏的字幕开关（ISOLATED World，Shadow DOM）
 *
 * 挂在站点的控制栏按钮区（adapter.getControlsContainer()），样式与原生按钮协调，
 * 点击在「双语 → 仅译文 → 关闭 → 双语」之间循环。图标用 createElementNS 画，文案用 textContent，
 * 不使用 innerHTML；具体怎么切换、要不要持久化由 SubtitleController 决定，这里只管按钮本身。
 */

import type { SubtitleDisplayMode, UiLanguage } from '../../../utils/types';
import { t, type I18nKey } from '../../../utils/i18n';
import type { ISubtitleAdapter } from './types';

/** 开关的宿主标签；整页翻译按这个名字跳过 */
export const SUBTITLE_CONTROL_TAG = 'xht-subtitle-control';

/** 与 YouTube 控制栏原生按钮一致 */
const BUTTON_SIZE_PX = 48;
const ICON_SIZE_PX = 24;
const SVG_NAMESPACE = 'http://www.w3.org/2000/svg';

const CONTROL_CSS = `
:host {
  all: initial;
  display: inline-block;
  width: ${BUTTON_SIZE_PX}px;
  height: ${BUTTON_SIZE_PX}px;
  vertical-align: top;
}
.xht-sub-button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  box-sizing: border-box;
  width: 100%;
  height: 100%;
  margin: 0;
  padding: 0;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: #ffffff;
  opacity: 0.9;
  cursor: pointer;
  -webkit-tap-highlight-color: transparent;
  transition: opacity 0.1s ease, background-color 0.1s ease;
  animation: none;
}
.xht-sub-button:hover,
.xht-sub-button:focus-visible {
  background-color: rgba(255, 255, 255, 0.1);
  opacity: 1;
}
.xht-sub-button:focus-visible {
  outline: 1px solid rgba(255, 255, 255, 0.75);
  outline-offset: -2px;
}
.xht-sub-button[data-mode="off"] {
  opacity: 0.55;
}
.xht-sub-button[data-mode="off"]:hover {
  opacity: 0.85;
}
.xht-sub-icon {
  display: block;
  width: ${ICON_SIZE_PX}px;
  height: ${ICON_SIZE_PX}px;
  pointer-events: none;
}
`;

const MODE_LABEL_KEYS: Record<SubtitleDisplayMode, I18nKey> = {
  bilingual: 'subtitleModeBilingual',
  translated: 'subtitleModeTranslated',
  off: 'subtitleModeOff',
};

/** 点击一次后的下一个模式：双语 → 仅译文 → 关闭 → 双语 */
export function nextSubtitleDisplayMode(mode: SubtitleDisplayMode): SubtitleDisplayMode {
  switch (mode) {
    case 'bilingual':
      return 'translated';
    case 'translated':
      return 'off';
    default:
      return 'bilingual';
  }
}

/** 按钮的悬浮提示与无障碍名称，随界面语言 */
export function describeSubtitleSwitch(mode: SubtitleDisplayMode, uiLanguage: UiLanguage): string {
  return t('subtitleSwitchTitle', uiLanguage, { mode: t(MODE_LABEL_KEYS[mode], uiLanguage) });
}

function createSvgElement<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attributes: Record<string, string>,
): SVGElementTagNameMap[K] {
  const element = document.createElementNS(SVG_NAMESPACE, tag);
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
  return element;
}

/**
 * 字幕图标：一个圆角方框（字幕框）。
 * 双语 = 框里两条横线；仅译文 = 一条横线；关闭 = 方框加一条斜线（与「静音」图标同一个视觉语言）
 */
function buildIcon(mode: SubtitleDisplayMode): SVGSVGElement {
  const icon = createSvgElement('svg', {
    viewBox: `0 0 ${ICON_SIZE_PX} ${ICON_SIZE_PX}`,
    'aria-hidden': 'true',
    focusable: 'false',
    class: 'xht-sub-icon',
  });
  const stroke = { fill: 'none', stroke: 'currentColor', 'stroke-width': '1.8', 'stroke-linecap': 'round' };
  const frame = createSvgElement('rect', {
    x: '2.5',
    y: '4.5',
    width: '19',
    height: '15',
    rx: '2.2',
    ...stroke,
  });
  icon.appendChild(frame);

  if (mode === 'off') {
    icon.appendChild(createSvgElement('line', { x1: '4', y1: '4.5', x2: '20', y2: '19.5', ...stroke }));
  } else if (mode === 'translated') {
    icon.appendChild(createSvgElement('line', { x1: '6.5', y1: '12.5', x2: '17.5', y2: '12.5', ...stroke }));
  } else {
    icon.appendChild(createSvgElement('line', { x1: '6.5', y1: '9.5', x2: '17.5', y2: '9.5', ...stroke }));
    icon.appendChild(createSvgElement('line', { x1: '6.5', y1: '14.5', x2: '14.5', y2: '14.5', ...stroke }));
  }
  return icon;
}

export interface SubtitleModeSwitchOptions {
  adapter: ISubtitleAdapter;
  getUiLanguage: () => UiLanguage;
  /** 用户点击开关：带上点击之后应切换到的模式 */
  onSelect: (mode: SubtitleDisplayMode) => void;
}

export class SubtitleModeSwitch {
  private readonly adapter: ISubtitleAdapter;
  private readonly getUiLanguage: () => UiLanguage;
  private readonly onSelect: (mode: SubtitleDisplayMode) => void;
  private mode: SubtitleDisplayMode = 'bilingual';

  private host: HTMLElement | null = null;
  private button: HTMLButtonElement | null = null;

  private readonly stopPropagation = (event: Event): void => {
    // 事件会重定向到宿主元素冒泡出去：站点在播放器上监听点击来暂停 / 播放，不能让它看见这次点击
    event.stopPropagation();
  };

  private readonly handleClick = (event: MouseEvent): void => {
    event.preventDefault();
    event.stopPropagation();
    this.onSelect(nextSubtitleDisplayMode(this.mode));
  };

  constructor(options: SubtitleModeSwitchOptions) {
    this.adapter = options.adapter;
    this.getUiLanguage = options.getUiLanguage;
    this.onSelect = options.onSelect;
  }

  /** 更新图标与提示文字；还没挂载时只记下当前模式 */
  setMode(mode: SubtitleDisplayMode): void {
    this.mode = mode;
    if (!this.button || !this.host) return;
    const label = describeSubtitleSwitch(mode, this.getUiLanguage());
    this.button.dataset.mode = mode;
    this.button.title = label;
    this.button.setAttribute('aria-label', label);
    for (const child of Array.from(this.button.children)) child.remove();
    this.button.appendChild(buildIcon(mode));
  }

  isMounted(): boolean {
    return this.host !== null && this.host.isConnected;
  }

  /** 挂到控制栏；控制栏还没渲染时不显示，之后由 ensureMounted() 补上 */
  mount(): void {
    this.ensureMounted();
  }

  /** 确认开关还在控制栏里：控制栏晚渲染或被站点重建时（重新）挂上去 */
  ensureMounted(): void {
    let container: HTMLElement | null = null;
    try {
      container = this.adapter.getControlsContainer();
    } catch {
      container = null;
    }
    if (!container) {
      this.unmount();
      return;
    }
    if (this.host && this.host.isConnected && this.host.parentElement === container) return;

    this.unmount();
    this.attachTo(container);
  }

  unmount(): void {
    this.host?.remove();
    this.host = null;
    this.button = null;
  }

  private attachTo(container: HTMLElement): void {
    const host = document.createElement(SUBTITLE_CONTROL_TAG);
    // 宿主的关键样式写成内联：页面针对通用选择器的规则压不过它
    host.style.setProperty('all', 'initial', 'important');
    host.style.setProperty('display', 'inline-block', 'important');
    host.style.setProperty('width', `${BUTTON_SIZE_PX}px`, 'important');
    host.style.setProperty('height', `${BUTTON_SIZE_PX}px`, 'important');
    host.style.setProperty('margin', '0', 'important');
    host.style.setProperty('padding', '0', 'important');
    host.style.setProperty('border', '0', 'important');
    host.style.setProperty('background', 'none', 'important');
    host.style.setProperty('vertical-align', 'top', 'important');
    const sibling = container.firstElementChild;
    if (sibling && typeof window !== 'undefined') {
      // 原生按钮用 float 排版时跟随它，否则会被挤到下一行
      const siblingFloat = window.getComputedStyle(sibling).float;
      if (siblingFloat && siblingFloat !== 'none') host.style.setProperty('float', siblingFloat, 'important');
    }

    const shadow = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = CONTROL_CSS;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'xht-sub-button';
    button.addEventListener('click', this.handleClick);
    for (const type of ['pointerdown', 'mousedown', 'mouseup', 'touchstart', 'keydown', 'keyup']) {
      button.addEventListener(type, this.stopPropagation, { passive: true });
    }
    shadow.append(style, button);
    // 放在按钮组最前面：与原生 CC 按钮相邻
    container.prepend(host);

    this.host = host;
    this.button = button;
    this.setMode(this.mode);
  }
}
