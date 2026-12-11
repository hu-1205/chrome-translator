import { defineConfig } from 'wxt';

export default defineConfig({
  manifest: {
    name: '小胡翻译',
    description: '小胡翻译：支持划词翻译、整页双语对照与多引擎 BYOK 适配的轻量级 Chrome 翻译扩展',
    version: '0.1.0',
    permissions: ['storage', 'contextMenus', 'activeTab'],
    optional_host_permissions: ['https://*/*', 'http://localhost/*'],
    icons: {
      16: 'icon/16.png',
      32: 'icon/32.png',
      48: 'icon/48.png',
      128: 'icon/128.png',
    },
  },
});
