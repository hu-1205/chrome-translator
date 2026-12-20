/**
 * 小胡翻译 Chrome MV3 扩展端到端测试
 *
 * 运行：npm run test:e2e（先构建扩展，再在无头 Chromium 中加载 .output/chrome-mv3）
 * 首次运行前需下载浏览器：npx playwright install chromium
 * 想看着浏览器跑：npx playwright test --headed
 *
 * 全程使用内置 Mock 引擎，不需要任何接口凭据，也不访问外部网络。
 */

import { expect, test, FIXTURE_PARAGRAPHS, findWebPageTabId } from './fixtures';

/** 划词界面挂在 Shadow DOM 中；Playwright 的选择器默认可以穿透开放的 Shadow DOM */
const SELECTION_UI = 'chrome-translator-selection-ui';

test('扩展加载后写入默认配置并注册右键菜单，设置页版本号读取自扩展清单', async ({
  extensionReady,
  openOptions,
  serviceWorker,
}) => {
  const state = await extensionReady;
  // v3：新增视频字幕展示模式（videoSubtitle），存量配置缺失时回退默认
  expect(state.schemaVersion).toBe(3);
  expect(state.menus).toEqual(['translator-menu-selection', 'translator-menu-toggle-page']);

  const options = await openOptions();
  const manifestVersion = await serviceWorker.evaluate(() => chrome.runtime.getManifest().version);
  await expect(options.locator('.brand-name')).toHaveText('小胡翻译');
  await expect(options.locator('.brand-ver')).toHaveText(`v${manifestVersion}`);
  await expect(options.locator('.nav-list')).toHaveAttribute('aria-label', '设置导航');
});

test('Popup 快捷查词经后台服务完成翻译', async ({ openPopup }) => {
  const popup = await openPopup();
  await expect(popup.locator('.brand-title')).toHaveText('小胡翻译');

  await popup.fill('#quick-input', 'Hello, Playwright!');
  await popup.click('#btn-quick-translate');

  await expect(popup.locator('#quick-result-text')).toHaveText('[Mock -> zh-CN] Hello, Playwright!');
  await expect(popup.locator('#quick-result-meta')).toContainText('mock');
});

test('只有扩展自己的页面能调用后台的特权消息，普通网页无法直接联系扩展', async ({
  openOptions,
  openPopup,
  openFixturePage,
}) => {
  const options = await openOptions();
  expect(
    await options.evaluate(() => chrome.runtime.sendMessage({ type: 'GET_VOCABULARY' })),
  ).toEqual({ ok: true, data: [] });

  const popup = await openPopup();
  expect(
    await popup.evaluate(() => chrome.runtime.sendMessage({ type: 'GET_VOCABULARY' })),
  ).toEqual({ ok: true, data: [] });

  // 网页的主世界拿不到扩展的运行时接口：外部页面无法绕过内容脚本直接给后台发消息
  const page = await openFixturePage();
  expect(
    await page.evaluate(
      () => typeof (globalThis as unknown as { chrome?: { runtime?: unknown } }).chrome?.runtime,
    ),
  ).toBe('undefined');
});

test('在网页上选中文字后出现翻译入口，点开后的卡片显示译文', async ({ openFixturePage }) => {
  const page = await openFixturePage();
  const expected = FIXTURE_PARAGRAPHS[1];
  const box = await page.locator(`#${expected.id}`).boundingBox();
  if (!box) throw new Error('没有找到用于划词的段落');

  // 用真实的鼠标拖动选中整段
  const middleY = box.y + box.height / 2;
  await page.mouse.move(box.x + 2, middleY);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width - 2, middleY, { steps: 12 });
  await page.mouse.up();

  const trigger = page.locator(`${SELECTION_UI} .ct-trigger-btn`);
  await expect(trigger).toBeVisible();
  await trigger.click();

  const card = page.locator(`${SELECTION_UI} .ct-card`);
  await expect(card.locator('.ct-source-box')).toHaveText(expected.text);
  await expect(card.locator('.ct-result-box')).toHaveText(`[Mock -> zh-CN] ${expected.text}`);
  await expect(card.locator('.ct-badge').first()).toHaveText('Mock');
});

test('整页翻译：开启后页面出现译文，可切换展示模式，还原后零残留', async ({
  openFixturePage,
  openPopup,
  serviceWorker,
}) => {
  const page = await openFixturePage();
  const popup = await openPopup();
  const tabId = await findWebPageTabId(serviceWorker);
  // Popup 页面向网页里的内容脚本发指令，与用户点击 Popup 按钮时走的是同一条通路
  const send = (message: object) =>
    popup.evaluate(
      ([id, command]) => chrome.tabs.sendMessage(id, command),
      [tabId, message] as const,
    );

  expect(await send({ type: 'TOGGLE_PAGE_TRANSLATE', payload: { displayMode: 'bilingual' } })).toEqual({
    ok: true,
    isTranslated: true,
  });

  const translations = page.locator('[data-translator-node="translation"]');
  await expect(translations).toHaveCount(FIXTURE_PARAGRAPHS.length);
  for (const item of FIXTURE_PARAGRAPHS) {
    const paragraph = page.locator(`#${item.id}`);
    await expect(paragraph).toContainText(item.text);
    await expect(paragraph).toContainText(`[Mock -> zh-CN] ${item.text}`);
  }

  // 后台记录了标签页状态，Popup 据此显示「还原」按钮
  expect(
    await popup.evaluate(
      (id) => chrome.runtime.sendMessage({ type: 'GET_TAB_STATE', payload: { tabId: id } }),
      tabId,
    ),
  ).toMatchObject({ ok: true, data: { isTranslated: true, displayMode: 'bilingual' } });

  // 切换为「仅看译文」：隐藏原文，段落里只剩译文
  expect(await send({ type: 'SET_PAGE_DISPLAY_MODE', payload: { displayMode: 'replace' } })).toEqual({
    ok: true,
  });
  for (const item of FIXTURE_PARAGRAPHS) {
    await expect(page.locator(`#${item.id}`)).toHaveText(`[Mock -> zh-CN] ${item.text}`);
  }

  expect(await send({ type: 'RESTORE_PAGE_TRANSLATE' })).toEqual({ ok: true, isTranslated: false });
  await expect(page.locator('[data-translator-node]')).toHaveCount(0);
  for (const item of FIXTURE_PARAGRAPHS) {
    await expect(page.locator(`#${item.id}`)).toHaveText(item.text);
  }
  expect(
    await page.evaluate(() => document.querySelectorAll('style[data-translator-style]').length),
  ).toBe(0);
});

test('设置页切换界面语言后，已打开的 Popup 与右键菜单同步更新', async ({
  extensionReady,
  openOptions,
  openPopup,
  serviceWorker,
}) => {
  await extensionReady;
  // 记录后台注册右键菜单时使用的标题（右键菜单没有读取接口）
  await serviceWorker.evaluate(() => {
    const menus = chrome.contextMenus;
    const originalCreate = menus.create;
    const record = globalThis as unknown as { menuTitles?: string[] };
    record.menuTitles = [];
    menus.create = function (
      properties: chrome.contextMenus.CreateProperties,
      callback?: () => void,
    ) {
      record.menuTitles?.push(properties.title ?? '');
      return originalCreate.call(menus, properties, callback);
    };
  });

  const popup = await openPopup();
  await expect(popup.locator('.brand-title')).toHaveText('小胡翻译');

  const options = await openOptions();
  await options.selectOption('#opt-ui-lang', 'en');

  // 已打开的 Popup 实时切换，无需重开
  await expect(popup.locator('.brand-title')).toHaveText('XiaoHu Translate');
  await expect(popup.locator('#btn-page-translate')).toHaveText('Translate Page');
  await expect(popup.locator('#select-source-lang')).toHaveAttribute('aria-label', 'Source language');
  await expect(options.locator('.brand-name')).toHaveText('XiaoHu Translate');

  await expect
    .poll(() =>
      serviceWorker.evaluate(
        () =>
          (globalThis as unknown as { menuTitles?: string[] }).menuTitles?.slice(-2) ?? [],
      ),
    )
    .toEqual(['Translate selected text', 'Translate / Restore page']);
});
