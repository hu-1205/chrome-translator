/**
 * 端到端测试夹具
 *
 * 每个用例启动一个全新的 Chromium 配置目录并加载未打包的扩展（.output/chrome-mv3），
 * 用例之间不共享存储与状态。默认无头运行，不弹出窗口。
 *
 * 全程使用内置 Mock 引擎，不需要任何接口凭据，也不会访问外部网络。
 */

import path from 'node:path';
import { chromium, expect, test as base } from '@playwright/test';
import type { BrowserContext, Page, Worker } from '@playwright/test';

export const EXTENSION_PATH = path.resolve(process.cwd(), '.output/chrome-mv3');

/** .test 是保留的顶级域，不会解析到真实主机；页面内容由路由直接返回，不发生网络请求 */
export const FIXTURE_URL = 'https://e2e.example.test/article';
export const FIXTURE_PARAGRAPHS = [
  { id: 'p1', text: 'The first paragraph of the fixture page.' },
  { id: 'p2', text: 'Second paragraph with some more words.' },
  { id: 'p3', text: 'Third and final paragraph here.' },
] as const;
const FIXTURE_HTML = `<!doctype html>
<html lang="en">
  <head><title>XiaoHu Translate e2e fixture</title></head>
  <body>
    <main>
      ${FIXTURE_PARAGRAPHS.map((item) => `<p id="${item.id}">${item.text}</p>`).join('\n      ')}
    </main>
  </body>
</html>`;

/** 后台注册的两个右键菜单 */
const MENU_IDS = ['translator-menu-selection', 'translator-menu-toggle-page'];

/** 扩展首次初始化（写入默认配置、注册右键菜单）后的状态 */
export interface ExtensionState {
  schemaVersion: number;
  menus: string[];
}

type ExtensionFixtures = {
  /** 已加载扩展的持久化浏览器上下文 */
  context: BrowserContext;
  /** 扩展后台服务 */
  serviceWorker: Worker;
  extensionId: string;
  /** 后台完成首次初始化后给出状态；超时则使用例失败 */
  extensionReady: Promise<ExtensionState>;
  /** 在新标签页中打开 Popup 页面 */
  openPopup: () => Promise<Page>;
  /** 在新标签页中打开设置页 */
  openOptions: () => Promise<Page>;
  /** 打开测试网页（内容由路由返回），并等内容脚本挂载好界面 */
  openFixturePage: () => Promise<Page>;
};

function readExtensionState(worker: Worker): Promise<{ menus: string[]; schemaVersion?: number }> {
  return worker.evaluate(
    (ids) =>
      new Promise((resolve) => {
        const menus: string[] = [];
        let pending = ids.length;
        for (const id of ids) {
          // 菜单不存在时 update 会报错，以此判断是否已注册
          chrome.contextMenus.update(id, {}, () => {
            if (!chrome.runtime.lastError) menus.push(id);
            pending -= 1;
            if (pending === 0) {
              chrome.storage.sync.get('schemaVersion', (sync) =>
                resolve({ menus, schemaVersion: sync.schemaVersion }),
              );
            }
          });
        }
      }),
    MENU_IDS,
  );
}

async function waitForExtensionReady(worker: Worker): Promise<ExtensionState> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const state = await readExtensionState(worker);
    if (state.schemaVersion !== undefined && state.menus.length === MENU_IDS.length) {
      return { schemaVersion: state.schemaVersion, menus: state.menus.sort() };
    }
    if (Date.now() > deadline) {
      throw new Error(
        `扩展未在 10 秒内完成初始化：schemaVersion=${state.schemaVersion}，已注册的右键菜单=${JSON.stringify(state.menus)}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function openExtensionPage(
  context: BrowserContext,
  extensionId: string,
  page: 'popup.html' | 'options.html',
): Promise<Page> {
  const tab = await context.newPage();
  await tab.goto(`chrome-extension://${extensionId}/${page}`);
  return tab;
}

/**
 * 找到测试网页所在的标签页。
 * 扩展没有该站点的访问权限，后台看不到它的地址；扩展自己的页面地址可见，据此区分
 */
export async function findWebPageTabId(worker: Worker): Promise<number> {
  const tabId = await worker.evaluate(async () => {
    const [match] = (await chrome.tabs.query({})).filter(
      (tab) => !tab.url?.startsWith('chrome-extension://'),
    );
    return match?.id ?? null;
  });
  if (tabId === null) throw new Error('没有找到测试网页所在的标签页');
  return tabId;
}

export const test = base.extend<ExtensionFixtures>({
  context: async ({}, use, testInfo) => {
    // 跟随配置里的 use.headless；命令行加 --headed 即可有界面运行
    const context = await chromium.launchPersistentContext('', {
      // 加载扩展需要完整版 Chromium；默认无头模式使用的精简内核不支持扩展
      channel: 'chromium',
      headless: testInfo.project.use.headless ?? true,
      args: [
        `--disable-extensions-except=${EXTENSION_PATH}`,
        `--load-extension=${EXTENSION_PATH}`,
      ],
    });
    await use(context);
    await context.close();
  },

  serviceWorker: async ({ context }, use) => {
    const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
    await use(worker);
  },

  extensionId: async ({ serviceWorker }, use) => {
    await use(new URL(serviceWorker.url()).host);
  },

  extensionReady: async ({ serviceWorker }, use) => {
    await use(waitForExtensionReady(serviceWorker));
  },

  openPopup: async ({ context, extensionId }, use) => {
    await use(() => openExtensionPage(context, extensionId, 'popup.html'));
  },

  openOptions: async ({ context, extensionId }, use) => {
    await use(() => openExtensionPage(context, extensionId, 'options.html'));
  },

  openFixturePage: async ({ context }, use) => {
    await context.route(FIXTURE_URL, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'text/html; charset=utf-8',
        body: FIXTURE_HTML,
      }),
    );
    await use(async () => {
      // 复用启动时自带的空白标签页，保证上下文里只有一个普通网页
      const page = context.pages()[0] ?? (await context.newPage());
      await page.goto(FIXTURE_URL);
      await page.locator('chrome-translator-selection-ui').waitFor({ state: 'attached' });
      return page;
    });
  },
});

export { expect };
