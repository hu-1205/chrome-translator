/**
 * Shadow DOM 划词浮窗图标与翻译卡片 UI 控制器
 *
 * 严格遵循安全边界：
 * - 所有翻译请求通过 chrome.runtime.sendMessage 委托 background.ts 代理，不直接 fetch
 * - 所有动态文本均使用 textContent 渲染，避免 XSS
 */

import { renderBrandIconElement } from '../../utils/brand-icon';
import { t } from '../../utils/i18n';
import type {
  EngineId,
  LanguageCode,
  RuntimeMessage,
  RuntimeResponse,
  SerializedTranslatorError,
  SyncStorageSchema,
  TranslateResultPayload,
} from '../../utils/types';

export interface AnchorRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

type CardState =
  | { status: 'loading' }
  | { status: 'success'; result: TranslateResultPayload }
  | { status: 'error'; error: SerializedTranslatorError };

const VIEWPORT_PADDING = 12;
const TRIGGER_SIZE = 30;
const TRIGGER_GAP = 8;
const CARD_GAP = 10;

const ENGINE_DISPLAY_NAMES: Record<EngineId, string> = {
  mock: 'Mock',
  'openai-compatible': 'OpenAI',
  baidu: '百度',
  'chrome-builtin': 'Chrome',
  deepl: 'DeepL',
};

const TTS_LANG_MAP: Record<string, string> = {
  'zh-CN': 'zh-CN',
  'zh-TW': 'zh-TW',
  en: 'en-US',
  ja: 'ja-JP',
  ko: 'ko-KR',
  fr: 'fr-FR',
  de: 'de-DE',
  es: 'es-ES',
  ru: 'ru-RU',
};

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.min(Math.max(value, min), max);
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // 非安全上下文等场景降级为 textarea 复制
  }
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.style.position = 'fixed';
    textarea.style.left = '-9999px';
    textarea.style.top = '-9999px';
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

export class SelectionTranslatorUI {
  private readonly root: HTMLDivElement;
  private getSettings: () => SyncStorageSchema;
  private getCustomIcon: () => string;
  private currentText = '';
  private currentAnchor: AnchorRect | null = null;
  private mode: 'hidden' | 'icon' | 'card' = 'hidden';
  private cardState: CardState = { status: 'loading' };
  private isCurrentFavorited = false;
  private favBtnEl: HTMLButtonElement | null = null;
  /** 收藏状态回查序号：文本切换或手动点击收藏后自增，用于丢弃过期的回查结果 */
  private favStateQuerySeq = 0;
  /** 收藏写入请求防重入锁：避免连点重复写入生词本 */
  private favActionInFlight = false;
  private requestSeq = 0;

  constructor(
    container: HTMLElement,
    getSettings: () => SyncStorageSchema,
    getCustomIcon: () => string = () => '',
  ) {
    this.getSettings = getSettings;
    this.getCustomIcon = getCustomIcon;
    this.root = document.createElement('div');
    this.root.className = 'ct-root';
    this.syncTheme();
    container.appendChild(this.root);
  }

  public syncTheme(): void {
    const theme = this.getSettings().general.theme ?? 'default';
    this.root.setAttribute('data-theme', theme);
    if (this.mode === 'icon') {
      const btn = this.root.querySelector<HTMLButtonElement>('.ct-trigger-btn');
      if (btn) {
        renderBrandIconElement(btn, this.getSettings().general.brandIconPreset, this.getCustomIcon());
      }
    }
  }

  public isVisible(): boolean {
    return this.mode !== 'hidden';
  }

  public isTriggerIconVisible(): boolean {
    return this.mode === 'icon';
  }

  public hide(): void {
    this.requestSeq += 1;
    this.mode = 'hidden';
    this.currentText = '';
    this.currentAnchor = null;
    this.stopSpeaking();
    this.root.replaceChildren();
  }

  /**
   * 展示防误触小图标，用户点击后再发起翻译请求
   */
  public showTriggerIcon(text: string, anchor: AnchorRect): void {
    this.stopSpeaking();
    this.currentText = text;
    this.currentAnchor = anchor;
    this.mode = 'icon';
    this.renderTriggerIcon();
  }

  /**
   * 直接打开翻译卡片并请求后台翻译
   */
  public openCardAndTranslate(
    text: string,
    anchor: AnchorRect,
    bypassCache = false,
  ): void {
    this.stopSpeaking();
    this.currentText = text;
    this.currentAnchor = anchor;
    this.mode = 'card';
    this.cardState = { status: 'loading' };
    this.isCurrentFavorited = false;
    this.renderCard();
    void this.requestTranslation(text, bypassCache);
    void this.refreshFavoritedState(text);
  }

  private renderTriggerIcon(): void {
    this.syncTheme();
    this.root.replaceChildren();
    if (!this.currentAnchor) return;

    const uiLang = this.getSettings().general.uiLanguage ?? 'zh-CN';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ct-trigger-btn';
    btn.title = t('triggerBtnTitle', uiLang);
    btn.setAttribute('aria-label', t('triggerBtnAria', uiLang));
    renderBrandIconElement(btn, this.getSettings().general.brandIconPreset, this.getCustomIcon());

    const left = clamp(
      this.currentAnchor.right + TRIGGER_GAP,
      VIEWPORT_PADDING,
      window.innerWidth - TRIGGER_SIZE - VIEWPORT_PADDING,
    );
    const preferredTop = this.currentAnchor.bottom + TRIGGER_GAP;
    const fallbackTop = this.currentAnchor.top - TRIGGER_SIZE - TRIGGER_GAP;
    const top =
      preferredTop + TRIGGER_SIZE <= window.innerHeight - VIEWPORT_PADDING
        ? preferredTop
        : clamp(fallbackTop, VIEWPORT_PADDING, window.innerHeight - TRIGGER_SIZE - VIEWPORT_PADDING);

    btn.style.left = `${Math.round(left)}px`;
    btn.style.top = `${Math.round(top)}px`;

    // 阻止 mousedown 触发页面选区清除或外部关闭监听
    btn.addEventListener('mousedown', (event) => {
      event.preventDefault();
      event.stopPropagation();
    });

    btn.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (this.currentText && this.currentAnchor) {
        this.openCardAndTranslate(this.currentText, this.currentAnchor, false);
      }
    });

    this.root.appendChild(btn);
  }

  /**
   * 回查生词本，判断当前原文是否已收藏，避免已收藏的词仍显示「收藏」
   */
  private async refreshFavoritedState(text: string): Promise<void> {
    const seq = ++this.favStateQuerySeq;
    const message: RuntimeMessage = {
      type: 'CHECK_VOCABULARY',
      payload: { source: text },
    };

    let favorited = false;
    try {
      const response = (await chrome.runtime.sendMessage(
        message,
      )) as RuntimeResponse<boolean> | undefined;
      favorited = Boolean(response?.ok && response.data);
    } catch {
      // 回查失败时按未收藏展示，不影响正常翻译与收藏
      return;
    }

    // 期间已切换文本、关闭卡片或手动操作过收藏，则丢弃过期的回查结果
    if (seq !== this.favStateQuerySeq || this.currentText !== text || this.mode !== 'card') {
      return;
    }
    this.isCurrentFavorited = favorited;
    this.updateFavoriteBtn();
  }

  private updateFavoriteBtn(): void {
    if (!this.favBtnEl) return;
    const uiLang = this.getSettings().general.uiLanguage ?? 'zh-CN';
    this.favBtnEl.textContent = this.isCurrentFavorited
      ? t('btnFavorited', uiLang)
      : t('btnFavorite', uiLang);
    this.favBtnEl.classList.toggle('ct-action-btn--success', this.isCurrentFavorited);
  }

  /**
   * 切换当前选词的收藏状态。请求期间加防重入锁，避免连点重复写入；
   * 仅当后台确认成功、且卡片仍停留在同一选词时才更新界面状态
   */
  private async toggleFavorite(translatedText: string): Promise<void> {
    if (this.favActionInFlight) return;
    this.favActionInFlight = true;
    if (this.favBtnEl) this.favBtnEl.disabled = true;

    const textAtClick = this.currentText;
    // 手动操作收藏后，仍在途的回查结果已过期
    this.favStateQuerySeq += 1;
    try {
      const wasFavorited = this.isCurrentFavorited;
      const message: RuntimeMessage = wasFavorited
        ? { type: 'REMOVE_VOCABULARY', payload: { source: textAtClick } }
        : {
            type: 'ADD_VOCABULARY',
            payload: {
              source: textAtClick,
              target: translatedText,
              sourceLang:
                this.cardState.status === 'success' && this.cardState.result.detectedSourceLang
                  ? this.cardState.result.detectedSourceLang
                  : this.getSettings().general.sourceLang,
              targetLang: this.getSettings().general.targetLang,
              url: window.location.href,
              title: document.title,
            },
          };
      const res = (await chrome.runtime.sendMessage(message).catch(
        () => undefined,
      )) as RuntimeResponse<unknown> | undefined;

      // 后台未确认成功时保持原状态，避免界面与生词本实际内容不一致
      if (!res?.ok) return;
      // 请求期间选词已变化或卡片已关闭：不再更新
      if (this.currentText !== textAtClick || this.mode !== 'card') return;
      this.isCurrentFavorited = !wasFavorited;
      this.updateFavoriteBtn();
    } finally {
      this.favActionInFlight = false;
      if (this.favBtnEl) this.favBtnEl.disabled = false;
    }
  }

  private async requestTranslation(text: string, bypassCache: boolean): Promise<void> {
    const seq = ++this.requestSeq;
    const settings = this.getSettings();

    const message: RuntimeMessage = {
      type: 'TRANSLATE_TEXT',
      payload: {
        text,
        sourceLang: settings.general.sourceLang,
        targetLang: settings.general.targetLang,
        engineId: settings.general.activeEngineId,
        bypassCache,
      },
    };

    try {
      const response = (await chrome.runtime.sendMessage(
        message,
      )) as RuntimeResponse<TranslateResultPayload> | undefined;

      if (seq !== this.requestSeq || this.mode !== 'card') return;

      if (!response) {
        this.cardState = {
          status: 'error',
          error: {
            code: 'UNKNOWN_ERROR',
            message: t('cardNoResponse', settings.general.uiLanguage),
            retryable: true,
          },
        };
      } else if (response.ok) {
        this.cardState = { status: 'success', result: response.data };
        if (settings.selection.autoCopyResult) {
          void copyTextToClipboard(response.data.translatedText);
        }
      } else {
        this.cardState = { status: 'error', error: response.error };
      }
    } catch (err) {
      if (seq !== this.requestSeq || this.mode !== 'card') return;
      const errMsg = err instanceof Error ? err.message : String(err);
      this.cardState = {
        status: 'error',
        error: {
          code: 'NETWORK_ERROR',
          message: errMsg.includes('Extension context invalidated')
            ? t('cardContextInvalid', settings.general.uiLanguage)
            : t('cardCommError', settings.general.uiLanguage, { msg: errMsg || '' }),
          retryable: true,
        },
      };
    }

    this.renderCard();
  }

  private renderCard(): void {
    this.syncTheme();
    this.root.replaceChildren();
    this.favBtnEl = null;
    if (!this.currentAnchor) return;

    const settings = this.getSettings();
    const uiLang = settings.general.uiLanguage ?? 'zh-CN';
    const card = document.createElement('section');
    card.className = 'ct-card';
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-label', t('appName', uiLang));

    // 防止在卡片内部点击时冒泡触发外部关闭逻辑
    card.addEventListener('mousedown', (event) => {
      event.stopPropagation();
    });
    card.addEventListener('mouseup', (event) => {
      event.stopPropagation();
    });

    // ---- Header ----
    const header = document.createElement('header');
    header.className = 'ct-card-header';

    const brand = document.createElement('div');
    brand.className = 'ct-brand';

    const dot = document.createElement('span');
    dot.className = 'ct-brand-dot';
    brand.appendChild(dot);

    const title = document.createElement('span');
    title.textContent = t('appName', uiLang);
    brand.appendChild(title);

    if (this.cardState.status === 'success') {
      const { result } = this.cardState;
      const engineBadge = document.createElement('span');
      engineBadge.className = result.usedFallback
        ? 'ct-badge ct-badge--fallback'
        : 'ct-badge';
      engineBadge.textContent =
        result.engineId === 'baidu'
          ? uiLang === 'en'
            ? 'Baidu'
            : '百度'
          : (ENGINE_DISPLAY_NAMES[result.engineId] ?? result.engineId);
      brand.appendChild(engineBadge);

      if (result.fromCache) {
        const cacheBadge = document.createElement('span');
        cacheBadge.className = 'ct-badge ct-badge--cache';
        cacheBadge.textContent = t('metaCache', uiLang);
        brand.appendChild(cacheBadge);
      }
    }

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'ct-close-btn';
    closeBtn.title = t('closeEsc', uiLang);
    closeBtn.setAttribute('aria-label', t('closeEsc', uiLang));
    closeBtn.textContent = '×';
    closeBtn.addEventListener('click', () => this.hide());

    header.appendChild(brand);
    header.appendChild(closeBtn);
    card.appendChild(header);

    // ---- Body ----
    const body = document.createElement('div');
    body.className = 'ct-card-body';

    const sourceBox = document.createElement('div');
    sourceBox.className = 'ct-source-box';
    sourceBox.textContent = this.currentText;
    body.appendChild(sourceBox);

    if (this.cardState.status === 'loading') {
      const loading = document.createElement('div');
      loading.className = 'ct-loading';

      const spinner = document.createElement('span');
      spinner.className = 'ct-spinner';
      loading.appendChild(spinner);

      const label = document.createElement('span');
      label.textContent = t('translatingLong', uiLang);
      loading.appendChild(label);

      body.appendChild(loading);
    } else if (this.cardState.status === 'error') {
      const errBox = document.createElement('div');
      errBox.className = 'ct-error-box';

      const errMsg = document.createElement('div');
      errMsg.textContent = this.cardState.error.message;
      errBox.appendChild(errMsg);

      const retryWrap = document.createElement('div');
      const retryBtn = document.createElement('button');
      retryBtn.type = 'button';
      retryBtn.className = 'ct-action-btn ct-action-btn--primary';
      retryBtn.textContent = t('retry', uiLang);
      retryBtn.addEventListener('click', () => {
        if (this.currentText && this.currentAnchor) {
          this.openCardAndTranslate(this.currentText, this.currentAnchor, true);
        }
      });
      retryWrap.appendChild(retryBtn);
      errBox.appendChild(retryWrap);

      body.appendChild(errBox);
    } else {
      const { result } = this.cardState;
      const resultBox = document.createElement('div');
      resultBox.className = 'ct-result-box';
      resultBox.textContent = result.translatedText;
      body.appendChild(resultBox);

      if (result.usedFallback && result.fallbackReason) {
        const note = document.createElement('div');
        note.className = 'ct-fallback-note';
        note.textContent = result.fallbackReason;
        body.appendChild(note);
      }
    }

    card.appendChild(body);

    // ---- Footer ----
    const footer = document.createElement('footer');
    footer.className = 'ct-card-footer';

    const actions = document.createElement('div');
    actions.className = 'ct-actions';

    if (this.cardState.status === 'success') {
      const translatedText = this.cardState.result.translatedText;

      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'ct-action-btn';
      copyBtn.textContent = t('btnCopyTrans', uiLang);
      copyBtn.addEventListener('click', async () => {
        const copied = await copyTextToClipboard(translatedText);
        if (copied) {
          copyBtn.textContent = t('copied', uiLang);
          copyBtn.classList.add('ct-action-btn--success');
          setTimeout(() => {
            copyBtn.textContent = t('btnCopyTrans', uiLang);
            copyBtn.classList.remove('ct-action-btn--success');
          }, 1500);
        }
      });
      actions.appendChild(copyBtn);

      // 生词本收藏按钮（经后台写入 chrome.storage.local）
      const favBtn = document.createElement('button');
      favBtn.type = 'button';
      favBtn.className = this.isCurrentFavorited
        ? 'ct-action-btn ct-action-btn--success'
        : 'ct-action-btn';
      favBtn.textContent = this.isCurrentFavorited
        ? t('btnFavorited', uiLang)
        : t('btnFavorite', uiLang);
      this.favBtnEl = favBtn;
      favBtn.addEventListener('click', () => {
        void this.toggleFavorite(translatedText);
      });
      actions.appendChild(favBtn);

      if (settings.selection.showTTS && 'speechSynthesis' in window) {
        const speakSourceBtn = document.createElement('button');
        speakSourceBtn.type = 'button';
        speakSourceBtn.className = 'ct-action-btn';
        speakSourceBtn.textContent = t('btnSpeakSource', uiLang);
        speakSourceBtn.addEventListener('click', () => {
          const sourceLang =
            this.cardState.status === 'success' && this.cardState.result.detectedSourceLang
              ? this.cardState.result.detectedSourceLang
              : settings.general.sourceLang;
          this.speak(this.currentText, sourceLang);
        });
        actions.appendChild(speakSourceBtn);

        const speakTargetBtn = document.createElement('button');
        speakTargetBtn.type = 'button';
        speakTargetBtn.className = 'ct-action-btn';
        speakTargetBtn.textContent = t('btnSpeakTarget', uiLang);
        speakTargetBtn.addEventListener('click', () => {
          this.speak(translatedText, settings.general.targetLang);
        });
        actions.appendChild(speakTargetBtn);
      }
    } else if (this.cardState.status === 'error') {
      const retryFooterBtn = document.createElement('button');
      retryFooterBtn.type = 'button';
      retryFooterBtn.className = 'ct-action-btn';
      retryFooterBtn.textContent = t('retranslate', uiLang);
      retryFooterBtn.addEventListener('click', () => {
        if (this.currentText && this.currentAnchor) {
          this.openCardAndTranslate(this.currentText, this.currentAnchor, true);
        }
      });
      actions.appendChild(retryFooterBtn);
    }

    const langMeta = document.createElement('span');
    langMeta.className = 'ct-meta-lang';
    langMeta.textContent = `${settings.general.sourceLang} → ${settings.general.targetLang}`;

    footer.appendChild(actions);
    footer.appendChild(langMeta);
    card.appendChild(footer);

    // 先挂载再根据实际渲染尺寸做视口防溢出定位
    this.root.appendChild(card);
    this.positionCardWithinViewport(card, this.currentAnchor);
  }

  private positionCardWithinViewport(card: HTMLElement, anchor: AnchorRect): void {
    const rect = card.getBoundingClientRect();
    const cardWidth = rect.width || 340;
    const cardHeight = rect.height || 180;

    const preferredLeft = anchor.left;
    const left = clamp(
      preferredLeft,
      VIEWPORT_PADDING,
      window.innerWidth - cardWidth - VIEWPORT_PADDING,
    );

    const spaceBelow = window.innerHeight - anchor.bottom - CARD_GAP - VIEWPORT_PADDING;
    const spaceAbove = anchor.top - CARD_GAP - VIEWPORT_PADDING;

    let top: number;
    if (spaceBelow >= cardHeight || spaceBelow >= spaceAbove) {
      top = clamp(
        anchor.bottom + CARD_GAP,
        VIEWPORT_PADDING,
        window.innerHeight - cardHeight - VIEWPORT_PADDING,
      );
    } else {
      top = clamp(
        anchor.top - cardHeight - CARD_GAP,
        VIEWPORT_PADDING,
        window.innerHeight - cardHeight - VIEWPORT_PADDING,
      );
    }

    card.style.left = `${Math.round(left)}px`;
    card.style.top = `${Math.round(top)}px`;
  }

  private speak(text: string, lang: LanguageCode): void {
    if (!('speechSynthesis' in window) || !text.trim()) return;
    try {
      window.speechSynthesis.cancel();
      const utterance = new SpeechSynthesisUtterance(text);
      if (lang && lang !== 'auto') {
        utterance.lang = TTS_LANG_MAP[lang] ?? lang;
      }
      window.speechSynthesis.speak(utterance);
    } catch {
      // 忽略浏览器语音合成不可用异常
    }
  }

  private stopSpeaking(): void {
    if ('speechSynthesis' in window) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        // 忽略
      }
    }
  }
}
