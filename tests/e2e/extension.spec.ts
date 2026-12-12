/**
 * Playwright Chrome MV3 扩展端到端冒烟测试模板
 *
 * 运行前准备：
 * 1. npm install -D @playwright/test && npx playwright install chromium
 * 2. npm run build（生成 .output/chrome-mv3 产物）
 * 3. npm run test:e2e
 */

import path from 'node:path';
import { chromium, expect, test } from '@playwright/test';

const EXTENSION_PATH = path.resolve(process.cwd(), '.output/chrome-mv3');

test('loads XiaoHu Translate extension popup and translates with built-in Mock engine', async () => {
  const context = await chromium.launchPersistentContext('', {
    headless: false,
    args: [
      `--disable-extensions-except=${EXTENSION_PATH}`,
      `--load-extension=${EXTENSION_PATH}`,
    ],
  });

  try {
    let [serviceWorker] = context.serviceWorkers();
    if (!serviceWorker) {
      serviceWorker = await context.waitForEvent('serviceworker');
    }
    const extensionId = serviceWorker.url().split('/')[2];
    expect(extensionId).toBeTruthy();

    const popup = await context.newPage();
    await popup.goto(`chrome-extension://${extensionId}/popup.html`);

    await expect(popup.locator('.brand-title')).toHaveText('小胡翻译');
    await popup.fill('#quick-input', 'Hello, Playwright!');
    await popup.click('#btn-quick-translate');
    await expect(popup.locator('#quick-result-text')).toContainText('[Mock -> zh-CN]');
  } finally {
    await context.close();
  }
});
