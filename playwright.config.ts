import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests/e2e',
  timeout: 30_000,
  retries: 0,
  use: {
    headless: false, // Chrome 加载未打包扩展需使用 headed 或 --headless=new 模式
  },
});
