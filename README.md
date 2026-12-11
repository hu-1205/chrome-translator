# 小胡翻译 (XiaoHu Translator)

一款基于 **WXT + TypeScript + Manifest V3** 构建的轻量级 Chrome 双语翻译扩展。支持**划词翻译**、**三级渐进式整页双语对照**、**多引擎 BYOK（自带密钥）** 以及 **5 套三端联动皮肤主题**。

---

## 核心特性

- **防误触划词翻译（Shadow DOM 严格隔离）**
  - 使用 `createShadowRootUi` + `cssInjectionMode: 'ui'` 挂载，零样式污染原网页。
  - 支持三种触发模式：**先出小图标（防误触）**、**划词直出卡片**、**按住修饰键划词**。
  - 自动屏蔽输入框 / 可编辑区域与黑名单站点，内置视口防溢出定位、一键复制、浏览器原生语音朗读（TTS）与失败重试。
- **三级渐进式整页双语对照 & 一键无损还原**
  - **全量翻译 (`full`)**：首屏优先，立即分批翻译整页正文。
  - **智能渐进 (`preload`)**：基于 `IntersectionObserver`（视口 ±250px 预加载），滚动阅读几乎无等待感。
  - **滚到哪翻哪 (`viewport`)**：严格视口微缓冲 + `150ms` 驻留确认，快速滑过自动撤回不发请求，大幅节省 API 额度。
  - 零「译文中...」满屏占位，译文就绪后柔和淡入；右下角极轻进度胶囊提示。
  - 智能跳过代码块（`<pre>` / `<code>`）、数学公式（`.katex` / `.MathJax`）、ARIA 搜索/输入控件、版本号、包名、文件路径与同文重复品牌名；支持 `MutationObserver` + `toggle` 事件捕获动态弹出的抽屉与评论流。
  - 支持「双语对照 / 仅看译文」无损切换、4 种译文视觉样式与一键彻底还原（DOM 零残留）。
- **多引擎 BYOK（自带 API Key）与零配置调试**
  - **OpenAI 兼容接口**：支持 OpenAI、DeepSeek、OpenRouter、硅基流动、本地 Ollama 等标准 Chat Completions API。
  - **百度翻译开放平台**：内置零依赖标准 UTF-8 MD5 签名与错误码归一化。
  - **内置 Mock 引擎**：未配置 API Key 时自动回退至 Mock，零配置即可跑通全链路调试。
  - 预留 **Chrome Built-in Translator** 与 **DeepL** 适配位，易于扩展。
- **5 套三端联动皮肤主题**
  - 内置 **松青极简**（免费）、**赛博科技**（限免）与 **柔和治愈 / 粉嫩草莓 / 奶油卡通**（VIP 皮肤权益预留）。
  - Popup 顶栏支持调色盘一键循环切肤，Options 设置页提供独立「外观与皮肤」画廊，Popup、设置页与网页 Shadow DOM 划词卡片实时同步换肤。
- **隐私与安全架构**
  - **最小权限原则**：仅申请 `storage`、`contextMenus`、`activeTab` 及按需 `optional_host_permissions`。
  - **严格安全边界**：API Key / APP ID 仅存储在本机 `chrome.storage.local`，严禁同步或暴露给 Content Script；所有外部网络请求均由无状态 Background Service Worker 统一代理。
  - **本地缓存与数据管理**：内置 TTL + LRU 本地翻译缓存、自定义术语表、站点黑白名单、配置 JSON 脱敏导出（自动剔除密钥）与安全导入。

---

## 技术栈与目录结构

- **框架**：WXT + TypeScript（`strict` 模式）+ 原生 HTML / CSS（无重型 UI 运行时依赖，生产包约 190 KB）
- **目录规划**：

```text
chrome-translator/
├── wxt.config.ts                # Manifest V3 清单与权限配置
├── public/icon/                 # 16 / 32 / 48 / 128 px 扩展图标
├── utils/
│   ├── types.ts                 # 全局存储模型、引擎接口与判别联合消息协议
│   ├── storage.ts               # sync / local / session 三层存储与 TTL+LRU 缓存
│   ├── constants.ts             # 语言选项、引擎元数据与皮肤分级配置
│   └── translators/             # 翻译引擎适配层（openai-compatible / baidu / mock 等）
└── entrypoints/
    ├── background.ts            # 无状态 Service Worker：消息代理、并发队列、限流与降级
    ├── content/                 # Shadow DOM 划词 UI + 渐进式整页翻译引擎
    ├── popup/                   # 360px 快捷弹窗
    └── options/                 # 独立标签页完整设置控制台（实时自动保存）
```

---

## 本地开发与安装

### 1. 安装依赖

```bash
npm install
```

### 2. 开发联调 / 生产构建

```bash
# 类型检查
npm run typecheck

# 开发模式（热更新）
npm run dev

# 生产打包（输出至 .output/chrome-mv3/）
npm run build

# 生成发布用压缩包
npm run zip
```

### 3. 加载到 Chrome 浏览器

1. 打开 `chrome://extensions/`，开启右上角 **开发者模式**。
2. 点击 **加载已解压的扩展程序**，选择项目下的 `.output/chrome-mv3` 目录。
3. 点击浏览器工具栏上的 **小胡翻译** 图标 → 点击 **「配置 Key」**，填写你自己的 OpenAI 兼容接口或百度翻译开放平台密钥，测试连通后切换引擎即可使用。

---

## 开源协议

本项目基于 **GNU General Public License v3.0 (GPL-3.0)** 协议开源。欢迎个人学习、使用与交流。
