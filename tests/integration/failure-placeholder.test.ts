import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PageTranslator } from '../../entrypoints/content/page-translator';
import { DEFAULT_SYNC_STORAGE } from '../../utils/storage';
import type { RuntimeMessage, SyncStorageSchema, UiLanguage } from '../../utils/types';

function createSettings(uiLanguage: UiLanguage): SyncStorageSchema {
  return {
    ...DEFAULT_SYNC_STORAGE,
    general: { ...DEFAULT_SYNC_STORAGE.general, uiLanguage },
    // 全量策略：不依赖视口观察器
    pageTranslate: { ...DEFAULT_SYNC_STORAGE.pageTranslate, loadingStrategy: 'full' },
  };
}

function appendParagraph(id: string, text: string): HTMLElement {
  const paragraph = document.createElement('p');
  paragraph.id = id;
  paragraph.textContent = text;
  document.body.appendChild(paragraph);
  return paragraph;
}

const CASES: Array<[UiLanguage, string]> = [
  ['zh-CN', '[翻译失败]'],
  ['en', '[Translation Failed]'],
];

describe('失败占位文案随界面语言', () => {
  beforeEach(() => {
    document.head.replaceChildren();
    document.body.replaceChildren();
  });

  it('整页翻译：失败块带本地化的失败前缀与后台返回的原因', async () => {
    for (const [uiLanguage, prefix] of CASES) {
      document.body.replaceChildren();
      appendParagraph('p-fail', 'Block that fails to translate');
      vi.spyOn(chrome.runtime, 'sendMessage').mockImplementation(async (rawMsg: unknown) => {
        const msg = rawMsg as RuntimeMessage;
        if (msg.type === 'SET_TAB_STATE') {
          return { ok: true, data: msg.payload.state };
        }
        if (msg.type === 'TRANSLATE_BATCH') {
          return {
            ok: true,
            data: msg.payload.items.map((item) => ({
              id: item.id,
              ok: false,
              error: { code: 'TIMEOUT', message: 'request timed out', retryable: true },
            })),
          };
        }
        return { ok: true, data: null };
      });

      const translator = new PageTranslator(() => createSettings(uiLanguage));
      await translator.translatePage({ isAutoTrigger: false });
      // 等待队列防抖（80ms）及异步批量请求完成
      await new Promise((resolve) => setTimeout(resolve, 150));

      const placeholder = document.querySelector('[data-translator-node="translation"]');
      expect(placeholder?.getAttribute('data-translator-state')).toBe('error');
      expect(placeholder?.textContent).toBe(`${prefix} request timed out`);

      await translator.restore();
      translator.dispose();
    }
  });

  it('悬停单段翻译：失败占位与整页翻译使用同一前缀', async () => {
    for (const [uiLanguage, prefix] of CASES) {
      document.body.replaceChildren();
      const target = appendParagraph('hover-target', 'Paragraph hovered for translation');
      document.elementFromPoint = () => target;
      vi.spyOn(chrome.runtime, 'sendMessage').mockImplementation(async (rawMsg: unknown) => {
        const msg = rawMsg as RuntimeMessage;
        if (msg.type === 'TRANSLATE_TEXT') {
          return {
            ok: false,
            error: { code: 'NETWORK_ERROR', message: 'network down', retryable: true },
          };
        }
        return { ok: true, data: null };
      });

      const translator = new PageTranslator(() => createSettings(uiLanguage));
      await translator.toggleSingleBlockAtPoint(10, 10);

      const placeholder = document.querySelector('[data-translator-node="translation"]');
      expect(placeholder?.getAttribute('data-translator-state')).toBe('error');
      expect(placeholder?.textContent).toBe(`${prefix} network down`);

      await translator.restore();
      translator.dispose();
    }
  });
});
