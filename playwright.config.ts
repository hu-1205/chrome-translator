import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests/e2e',
  // 每个用例都要启动一次浏览器并等扩展完成初始化
  timeout: 60_000,
  // 默认串行：每个用例各自启动浏览器，依次执行更稳定
  workers: 1,
  fullyParallel: false,
  retries: 0,
  reporter: [['list']],
  use: {
    // 无头运行不弹出窗口；需要观察过程时用 `npx playwright test --headed`
    headless: true,
    // 失败时保留trace，便于排查
    trace: 'retain-on-failure',
  },
});
