/**
 * Content Script 主入口
 *
 * 使用 WXT createShadowRootUi + cssInjectionMode: 'ui' 将划词浮窗与翻译卡片
 * 严格隔离在 Shadow DOM 中，确保零样式污染。
 */

import './style.css';
import { DEFAULT_SYNC_STORAGE, getSyncSettings } from '../../utils/storage';
import type {
  ContentCommandMessage,
  ModifierKey,
  SyncStorageSchema,
} from '../../utils/types';
import { isDomainInList, isEditableElement } from './domain';
import { PageTranslator } from './page-translator';
import { type AnchorRect, SelectionTranslatorUI } from './selection-ui';

const MAX_SELECTION_LENGTH = 5000;

function isModifierPressed(event: MouseEvent, key: ModifierKey): boolean {
  switch (key) {
    case 'Alt':
      return event.altKey;
    case 'Control':
      return event.ctrlKey;
    case 'Shift':
      return event.shiftKey;
    case 'Meta':
      return event.metaKey;
    default:
      return false;
  }
}

function getVisibleSelectionRect(selection: Selection): AnchorRect | null {
  if (selection.rangeCount <= 0) return null;
  if (selection.anchorNode && !selection.anchorNode.isConnected) return null;
  const range = selection.getRangeAt(0);
  const rect = range.getBoundingClientRect();
  if (rect.width <= 0 && rect.height <= 0) return null;
  return {
    left: rect.left,
    top: rect.top,
    right: rect.right,
    bottom: rect.bottom,
    width: rect.width,
    height: rect.height,
  };
}

function getSelectionAnchorRect(
  selection: Selection,
  fallbackX: number,
  fallbackY: number,
): AnchorRect {
  const visible = getVisibleSelectionRect(selection);
  if (visible) return visible;
  return {
    left: fallbackX,
    top: fallbackY,
    right: fallbackX,
    bottom: fallbackY,
    width: 0,
    height: 0,
  };
}

export default defineContentScript({
  matches: ['<all_urls>'],
  cssInjectionMode: 'ui',

  async main(ctx) {
    // 仅在顶层或常规文档中挂载（避免无 body 的特殊文档报错）
    if (!document.body) return;

    let settings: SyncStorageSchema = DEFAULT_SYNC_STORAGE;
    try {
      settings = await getSyncSettings();
    } catch {
      // 兜底使用默认配置
    }

    let selectionUI: SelectionTranslatorUI | null = null;
    const pageTranslator = new PageTranslator(() => settings);
    let lastPointerX = window.innerWidth / 2;
    let lastPointerY = 120;
    let hoverKeyPending = false;
    let mouseUpTimer: number | null = null;

    const ui = await createShadowRootUi(ctx, {
      name: 'chrome-translator-selection-ui',
      position: 'inline',
      anchor: 'body',
      onMount(container) {
        selectionUI = new SelectionTranslatorUI(container, () => settings);
        return selectionUI;
      },
      onRemove(instance) {
        instance?.hide();
        selectionUI = null;
      },
    });
    ui.mount();

    const isEventInsideUi = (event: Event): boolean => {
      return event.composedPath().includes(ui.shadowHost);
    };

    const isSelectionFeatureActive = (): boolean => {
      if (!settings.general.enabled || !settings.selection.enabled) {
        return false;
      }
      if (isDomainInList(window.location.hostname, settings.siteRules.disabledDomains)) {
        return false;
      }
      return true;
    };

    const clearMouseUpTimer = (): void => {
      if (mouseUpTimer !== null) {
        window.clearTimeout(mouseUpTimer);
        mouseUpTimer = null;
      }
    };

    const onMouseDown = (event: MouseEvent) => {
      clearMouseUpTimer();
      if (isEventInsideUi(event)) return;
      if (selectionUI?.isVisible()) {
        selectionUI.hide();
      }
    };

    const onMouseUp = (event: MouseEvent) => {
      lastPointerX = event.clientX;
      lastPointerY = event.clientY;

      // 仅响应鼠标左键松开，忽略 UI 内部操作
      if (event.button !== 0 || isEventInsideUi(event)) return;
      if (!isSelectionFeatureActive() || !selectionUI) return;

      const startHref = window.location.href;
      const targetNode = event.target as Node | null;
      clearMouseUpTimer();

      // 延迟 60ms：既确保浏览器完成选区更新，也等待 SPA 双击跳转/切换标签页完成，避免残留悬浮图标
      mouseUpTimer = window.setTimeout(() => {
        mouseUpTimer = null;
        if (!selectionUI || !isSelectionFeatureActive()) return;
        // 若点击/双击已触发 SPA 路由跳转或点击元素已脱离 DOM，直接放弃弹出
        if (window.location.href !== startHref) return;
        if (targetNode && !targetNode.isConnected) return;

        const selection = window.getSelection();
        if (!selection || selection.isCollapsed) return;
        if (selection.anchorNode && !selection.anchorNode.isConnected) return;

        if (settings.selection.disableInEditable) {
          if (
            isEditableElement(targetNode) ||
            isEditableElement(document.activeElement) ||
            isEditableElement(selection.anchorNode)
          ) {
            return;
          }
        }

        const rawText = selection.toString().trim();
        if (!rawText || rawText.length > MAX_SELECTION_LENGTH) return;

        // 跳过纯空白或纯标点/数字无意义微选区（保留单个英文单词或汉字）
        if (/^[\s\p{P}\p{S}]+$/u.test(rawText)) return;

        // 选区已被隐藏（如 Vue keep-alive / display:none 切换标签页）时宽高为 0，不再用鼠标坐标兜底弹出
        const anchor = getVisibleSelectionRect(selection);
        if (!anchor) return;
        const mode = settings.selection.triggerMode;

        if (mode === 'icon') {
          selectionUI.showTriggerIcon(rawText, anchor);
        } else if (mode === 'direct') {
          selectionUI.openCardAndTranslate(rawText, anchor);
        } else if (mode === 'modifier') {
          if (isModifierPressed(event, settings.selection.modifierKey)) {
            selectionUI.openCardAndTranslate(rawText, anchor);
          }
        }
      }, 60);
    };

    const onSelectionChange = () => {
      if (!selectionUI?.isTriggerIconVisible()) return;
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || !sel.toString().trim() || !getVisibleSelectionRect(sel)) {
        selectionUI.hide();
      }
    };

    const onRouteChange = () => {
      clearMouseUpTimer();
      if (selectionUI?.isVisible()) {
        selectionUI.hide();
      }
    };

    const onMouseMove = (event: MouseEvent) => {
      lastPointerX = event.clientX;
      lastPointerY = event.clientY;
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && selectionUI?.isVisible()) {
        selectionUI.hide();
        return;
      }

      const hoverKey = settings.selection.hoverModifierKey ?? 'Alt';
      if (
        settings.general.enabled &&
        settings.selection.hoverTranslateEnabled &&
        !isDomainInList(window.location.hostname, settings.siteRules.disabledDomains)
      ) {
        if (event.key === hoverKey && !event.repeat) {
          hoverKeyPending = true;
        } else if (hoverKeyPending) {
          // 按下了其他组合键（如 Alt+T），取消单按悬停翻译，绝不干扰快捷键
          hoverKeyPending = false;
        }
      }
    };

    const onKeyUp = (event: KeyboardEvent) => {
      const hoverKey = settings.selection.hoverModifierKey ?? 'Alt';
      if (!hoverKeyPending || event.key !== hoverKey) return;
      hoverKeyPending = false;

      if (isEditableElement(document.activeElement)) return;
      const selection = window.getSelection();
      if (selection && !selection.isCollapsed) return;

      void pageTranslator.toggleSingleBlockAtPoint(lastPointerX, lastPointerY);
    };

    const onRuntimeMessage = (
      message: ContentCommandMessage,
      _sender: chrome.runtime.MessageSender,
      sendResponse: (response?: unknown) => void,
    ) => {
      if (!message || typeof message !== 'object') return false;

      if (message.type === 'CONTEXT_MENU_TRANSLATE_SELECTION') {
        const text = message.payload.text.trim();
        if (!text || !selectionUI) return false;
        const selection = window.getSelection();
        const anchor = selection
          ? getSelectionAnchorRect(selection, lastPointerX, lastPointerY)
          : {
              left: lastPointerX,
              top: lastPointerY,
              right: lastPointerX,
              bottom: lastPointerY,
              width: 0,
              height: 0,
            };
        selectionUI.openCardAndTranslate(text, anchor);
        sendResponse({ ok: true });
        return false;
      }

      if (message.type === 'TOGGLE_PAGE_TRANSLATE') {
        void pageTranslator
          .toggle(message.payload?.displayMode)
          .then(() => {
            sendResponse({ ok: true, isTranslated: pageTranslator.getIsTranslated() });
          })
          .catch(() => {
            // 出错也要回包，否则 Popup 一侧会一直等到消息通道超时
            sendResponse({ ok: false, isTranslated: pageTranslator.getIsTranslated() });
          });
        return true;
      }

      if (message.type === 'RESTORE_PAGE_TRANSLATE') {
        void pageTranslator
          .restore()
          .then(() => {
            sendResponse({ ok: true, isTranslated: false });
          })
          .catch(() => {
            sendResponse({ ok: false, isTranslated: pageTranslator.getIsTranslated() });
          });
        return true;
      }

      if (message.type === 'SET_PAGE_DISPLAY_MODE') {
        void pageTranslator
          .applyVisualSettings(
            message.payload.displayMode,
            settings.pageTranslate.stylePreset,
            settings.pageTranslate.fontSizeScale,
          )
          .then(() => {
            sendResponse({ ok: true });
          })
          .catch(() => {
            sendResponse({ ok: false });
          });
        return true;
      }

      return false;
    };

    const onStorageChanged = (
      _changes: Record<string, chrome.storage.StorageChange>,
      areaName: string,
    ) => {
      if (areaName !== 'sync') return;
      void getSyncSettings().then((next) => {
        settings = next;
        selectionUI?.syncTheme();
        const siteDisabled =
          !next.general.enabled ||
          isDomainInList(window.location.hostname, next.siteRules.disabledDomains);

        if (siteDisabled) {
          selectionUI?.hide();
          // 未开启整页翻译时也可能有悬停单段译文，站点被禁用后一并清理
          if (pageTranslator.getIsTranslated() || pageTranslator.hasAnyTranslations()) {
            void pageTranslator.restore();
          }
          return;
        }

        if (!next.selection.enabled) {
          selectionUI?.hide();
        }

        // 展示模式 / 样式变更同步到已挂载的译文（含未开启整页翻译时的悬停单段译文）
        void pageTranslator.applyVisualSettings(
          next.pageTranslate.displayMode,
          next.pageTranslate.stylePreset,
          next.pageTranslate.fontSizeScale,
        );
      });
    };

    // 页面加载后检查自动翻译域名白名单
    const isSiteDisabled = isDomainInList(
      window.location.hostname,
      settings.siteRules.disabledDomains,
    );
    if (
      settings.general.enabled &&
      !isSiteDisabled &&
      isDomainInList(window.location.hostname, settings.siteRules.autoTranslateDomains)
    ) {
      void pageTranslator.translatePage({ isAutoTrigger: true });
    }

    document.addEventListener('mousemove', onMouseMove, { passive: true });
    document.addEventListener('mousedown', onMouseDown, true);
    document.addEventListener('mouseup', onMouseUp, true);
    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('keyup', onKeyUp, true);
    document.addEventListener('selectionchange', onSelectionChange);
    window.addEventListener('hashchange', onRouteChange);
    window.addEventListener('popstate', onRouteChange);
    chrome.runtime.onMessage.addListener(onRuntimeMessage);
    chrome.storage.onChanged.addListener(onStorageChanged);

    ctx.onInvalidated(() => {
      clearMouseUpTimer();
      pageTranslator.dispose();
      document.removeEventListener('mousemove', onMouseMove);
      document.removeEventListener('mousedown', onMouseDown, true);
      document.removeEventListener('mouseup', onMouseUp, true);
      document.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('keyup', onKeyUp, true);
      document.removeEventListener('selectionchange', onSelectionChange);
      window.removeEventListener('hashchange', onRouteChange);
      window.removeEventListener('popstate', onRouteChange);
      chrome.runtime.onMessage.removeListener(onRuntimeMessage);
      chrome.storage.onChanged.removeListener(onStorageChanged);
    });
  },
});
