import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PageTranslator } from '../../entrypoints/content/page-translator';
import { DEFAULT_SYNC_STORAGE } from '../../utils/storage';
import type { BatchTranslateItemResult, RuntimeMessage, SyncStorageSchema } from '../../utils/types';

function createSettings(overrides?: Partial<SyncStorageSchema>): SyncStorageSchema {
  return {
    ...DEFAULT_SYNC_STORAGE,
    ...overrides,
    general: {
      ...DEFAULT_SYNC_STORAGE.general,
      ...overrides?.general,
    },
    pageTranslate: {
      ...DEFAULT_SYNC_STORAGE.pageTranslate,
      loadingStrategy: 'full',
      customExcludeSelectors: ['.skip-me'],
      ...overrides?.pageTranslate,
    },
  };
}

describe('entrypoints/content/page-translator (DOM integration)', () => {
  beforeEach(() => {
    document.head.innerHTML = '';
    document.body.innerHTML = '';
  });

  it('translates eligible paragraphs, skips code/inputs/notranslate/custom selectors, handles <br>, toggles replace mode, and restores cleanly', async () => {
    document.body.innerHTML = `
      <main>
        <h1 id="title">Welcome to XiaoHu Translate</h1>
        <p id="p1">First line<br>Second line with <code>inlineCode()</code></p>
        <p id="p-zh">这是一段本来就是中文的段落，不应再次发送翻译。</p>
        <pre><code>const x = "should never be translated";</code></pre>
        <div class="notranslate"><p>Do not translate this block</p></div>
        <div class="skip-me"><p>Excluded by custom CSS selector</p></div>
        <input type="text" value="Input text" />
        <p id="p-fail">Trigger failure block</p>
      </main>
    `;

    const receivedTexts: string[] = [];
    vi.spyOn(chrome.runtime, 'sendMessage').mockImplementation(async (rawMsg: unknown) => {
      const msg = rawMsg as RuntimeMessage;
      if (msg.type === 'SET_TAB_STATE') {
        return { ok: true, data: msg.payload.state };
      }
      if (msg.type === 'TRANSLATE_BATCH') {
        const results: BatchTranslateItemResult[] = msg.payload.items.map((item) => {
          receivedTexts.push(item.text);
          if (item.text.includes('Trigger failure')) {
            return {
              id: item.id,
              ok: false,
              error: { code: 'NETWORK_ERROR', message: 'Simulated error', retryable: true },
            };
          }
          return {
            id: item.id,
            ok: true,
            data: {
              translatedText: `译：${item.text}`,
              engineId: 'mock',
              fromCache: false,
              usedFallback: false,
            },
          };
        });
        return { ok: true, data: results };
      }
      return { ok: true, data: null };
    });

    const settings = createSettings();
    const translator = new PageTranslator(() => settings);

    await translator.translatePage({ isAutoTrigger: false });
    // 等待队列防抖（80ms）及异步批量请求完成
    await new Promise((r) => setTimeout(r, 150));

    expect(translator.getIsTranslated()).toBe(true);
    // 验证 <br> 转为空格，没有粘连成 "First lineSecond line"
    expect(receivedTexts).toContain('First line Second line with inlineCode()');
    expect(receivedTexts).toContain('Welcome to XiaoHu Translate');
    // 验证代码块、notranslate、自定义排除选择器、纯中文段落均未送翻
    expect(receivedTexts.some((t) => t.includes('should never be translated'))).toBe(false);
    expect(receivedTexts.some((t) => t.includes('Do not translate'))).toBe(false);
    expect(receivedTexts.some((t) => t.includes('Excluded by custom'))).toBe(false);
    expect(receivedTexts.some((t) => t.includes('本来就是中文'))).toBe(false);

    // 验证译文节点已挂载
    const transNodes = document.querySelectorAll('[data-translator-node="translation"]');
    expect(transNodes.length).toBe(3);

    // 切换为仅看译文模式：成功块隐藏原文，失败块保留原文
    await translator.applyVisualSettings('replace', 'highlight', 1.05);
    const titleEl = document.getElementById('title')!;
    const titleHidden =
      titleEl.getAttribute('data-translator-orig-hidden') === '1' ||
      titleEl.childNodes[0]?.nodeValue === '';
    expect(titleHidden).toBe(true);
    const failEl = document.getElementById('p-fail')!;
    expect(failEl.getAttribute('data-translator-orig-hidden')).toBeNull();
    expect(failEl.childNodes[0]?.nodeValue).toBe('Trigger failure block');

    // 一键还原：零节点、零属性、零样式表残留
    await translator.restore();
    expect(translator.getIsTranslated()).toBe(false);
    expect(document.querySelectorAll('[data-translator-node]').length).toBe(0);
    expect(document.querySelectorAll('[data-translator-orig-hidden]').length).toBe(0);
    expect(document.head.querySelectorAll('style[data-translator-style]').length).toBe(0);
    expect(titleEl.textContent).toBe('Welcome to XiaoHu Translate');

    translator.dispose();
  });

  it('skips sr-only / clipped hidden headings, relative-time, LICENSE filename, and .btn links while marking compact blocks', async () => {
    document.body.innerHTML = `
      <main>
        <h2 class="sr-only">Folders and files</h2>
        <h3 style="position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0px, 0px, 0px, 0px);">Stars</h3>
        <div class="btn"><a>Add a README</a></div>
        <div role="tablist"><a role="tab">README</a><a role="tab">GPL-3.0 license</a></div>
        <div id="github-nav-wrap">
          <nav>
            <ul style="display: flex; flex-direction: row;">
              <li><a>Overview</a></li>
              <li><a>Security policy</a></li>
            </ul>
          </nav>
        </div>
        <table>
          <tr>
            <td>LICENSE</td>
            <td id="commit-cell">Initial commit</td>
            <td><relative-time>now</relative-time></td>
          </tr>
        </table>
        <h3 id="about-heading">About</h3>
      </main>
    `;

    const receivedTexts: string[] = [];
    vi.spyOn(chrome.runtime, 'sendMessage').mockImplementation(async (rawMsg: unknown) => {
      const msg = rawMsg as RuntimeMessage;
      if (msg.type === 'SET_TAB_STATE') return { ok: true, data: msg.payload.state };
      if (msg.type === 'TRANSLATE_BATCH') {
        const results: BatchTranslateItemResult[] = msg.payload.items.map((item) => {
          receivedTexts.push(item.text);
          return {
            id: item.id,
            ok: true,
            data: {
              translatedText: `译：${item.text}`,
              engineId: 'mock',
              fromCache: false,
              usedFallback: false,
            },
          };
        });
        return { ok: true, data: results };
      }
      return { ok: true, data: null };
    });

    const settings = createSettings({
      pageTranslate: {
        ...DEFAULT_SYNC_STORAGE.pageTranslate,
        loadingStrategy: 'full',
        stylePreset: 'quote',
      },
    });
    const translator = new PageTranslator(() => settings);

    await translator.translatePage({ isAutoTrigger: false });
    await new Promise((r) => setTimeout(r, 150));

    // 无障碍隐藏标题、按钮、LICENSE 文件名、relative-time 均不得被送翻
    expect(receivedTexts).not.toContain('Folders and files');
    expect(receivedTexts).not.toContain('Stars');
    expect(receivedTexts).not.toContain('Add a README');
    expect(receivedTexts).not.toContain('LICENSE');
    expect(receivedTexts).not.toContain('now');
    expect(receivedTexts.some((t) => t.includes('GPL-3.0 license'))).toBe(false);
    // 外层 <div> 不得吞并内部被跳过的横向 Flex 导航栏文字
    expect(receivedTexts.some((t) => t.includes('Security policy'))).toBe(false);

    // 正常可见内容正常翻译，且表格单元格与短标题标记为紧凑样式
    expect(receivedTexts).toContain('Initial commit');
    expect(receivedTexts).toContain('About');
    const commitTrans = document
      .getElementById('commit-cell')
      ?.querySelector('[data-translator-node="translation"]');
    expect(commitTrans?.getAttribute('data-translator-compact')).toBe('1');
    const aboutTrans = document
      .getElementById('about-heading')
      ?.querySelector('[data-translator-node="translation"]');
    expect(aboutTrans?.getAttribute('data-translator-compact')).toBe('1');

    await translator.restore();
    translator.dispose();
  });

  it('日语网页（含汉字与假名混排及纯汉字标题）在目标语言为中文时不应被误判为中文而跳过', async () => {
    document.documentElement.setAttribute('lang', 'ja');
    document.body.innerHTML = `
      <main>
        <h1 id="ja-kanji-only">大雪情報</h1>
        <h2 id="ja-headline">男子第77回全国高校駅伝</h2>
        <p id="ja-mixed">出場する歌手が歌う曲目が発表されました。東京都心で初雪も観測されています。</p>
      </main>
    `;

    const receivedTexts: string[] = [];
    vi.spyOn(chrome.runtime, 'sendMessage').mockImplementation(async (rawMsg: unknown) => {
      const msg = rawMsg as RuntimeMessage;
      if (msg.type === 'SET_TAB_STATE') {
        return { ok: true, data: msg.payload.state };
      }
      if (msg.type === 'TRANSLATE_BATCH') {
        const results: BatchTranslateItemResult[] = msg.payload.items.map((item) => {
          receivedTexts.push(item.text);
          return {
            id: item.id,
            ok: true,
            data: {
              translatedText: `译：${item.text}`,
              engineId: 'mock',
              fromCache: false,
              usedFallback: false,
            },
          };
        });
        return { ok: true, data: results };
      }
      return { ok: true, data: null };
    });

    const settings = createSettings({
      general: {
        ...DEFAULT_SYNC_STORAGE.general,
        sourceLang: 'auto',
        targetLang: 'zh-CN',
        skipNativePage: true,
      },
    });
    const translator = new PageTranslator(() => settings);

    // 即便是自动触发（skipNativePage=true）也不应跳过日文页
    await translator.translatePage({ isAutoTrigger: true });
    await new Promise((r) => setTimeout(r, 150));

    expect(receivedTexts).toContain('大雪情報');
    expect(receivedTexts).toContain('男子第77回全国高校駅伝');
    expect(receivedTexts).toContain(
      '出場する歌手が歌う曲目が発表されました。東京都心で初雪も観測されています。',
    );

    await translator.restore();
    translator.dispose();
    document.documentElement.removeAttribute('lang');
  });
});
