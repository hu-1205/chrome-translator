# 小胡翻译 (XiaoHu Translate)

一款基于 **WXT + TypeScript + Manifest V3** 构建的轻量级双语翻译浏览器扩展（兼容 Chrome、Edge、PC 端华为浏览器等 Chromium 内核浏览器）。

支持 **防误触 Shadow DOM 划词翻译**、**`Alt` 悬停单段精准翻译**、**三级渐进式整页双语对照**、**多引擎 BYOK（OpenAI 兼容 / 百度翻译 / Mock）**、**大模型 Token 用量统计**、**生词本收藏与导出**、**中英双语界面** 以及 **5 套三端联动皮肤主题**。

---

## 效果预览

### 1. 网页整页双语对照 & Shadow DOM 划词卡片

自动跳过代码块、输入框与同文品牌名，译文就绪后柔和淡入；划词支持一键复制、收藏至生词本与浏览器原生语音朗读（TTS）：

![整页双语与划词效果](./docs/images/08-page-bilingual-selection.png)

### 2. 多套三端联动皮肤主题（弹窗右上角调色盘一键切换）

| 松青极简（免费） | 赛博科技（限免） | 粉嫩草莓（VIP） | 奶油卡通（VIP） |
| :---: | :---: | :---: | :---: |
| ![松青极简](./docs/images/01-popup-default.png) | ![赛博科技](./docs/images/02-popup-cyber.png) | ![粉嫩草莓](./docs/images/03-popup-strawberry.png) | ![奶油卡通](./docs/images/04-popup-cream.png) |

---

## 快速上手（3 分钟安装与配置）

### 第一步：拉取代码并打包

需要本机已安装 [Node.js](https://nodejs.org/)（建议 v18+）：

```bash
git clone https://gitee.com/hu0670/chrome-translator.git
cd chrome-translator
npm install
npm run build
```

打包完成后会在项目下生成 `.output/chrome-mv3/` 目录。

### 第二步：加载到浏览器

1. 在 Chrome / Edge / PC 版华为浏览器地址栏输入 `chrome://extensions/`（华为浏览器也可通过菜单进入「扩展」）。
2. 开启右上角 **开发者模式**。
3. 点击 **加载已解压的扩展程序**，选择项目中的 **`.output/chrome-mv3`** 文件夹即可完成安装。

> **提示**：未配置 API Key 时默认启用内置 **Mock 引擎**，零配置即可体验划词与整页翻译全链路。

### 第三步：配置翻译引擎（支持免费 / 极低价方案）

点击浏览器右上角 **小胡翻译** 图标 → 点击引擎旁的 **「配置 Key」**，直达设置页「翻译引擎 (BYOK)」：

![翻译引擎配置与一键省钱预设](./docs/images/05-options-engines.png)

推荐 3 种最省钱的实用方案：

| 方案 | 成本 | 配置要点 |
| --- | --- | --- |
| **百度翻译开放平台** | 个人认证每月 **100 万字符免费** | 切到「百度翻译」标签，填入 `APP ID` 与密钥，先点「授权该接口域名权限」再点「连通性测试」 |
| **硅基流动（免费 7B）** | **永久 0 元免费** | 切到「OpenAI 兼容接口」，点击 **「硅基流动（免费 7B）」** 一键预设，填入 API Key 即可 |
| **DeepSeek-V3** | 极低价 + **Prompt 缓存 1 折** | 点击 **「DeepSeek-V3（缓存 1 折）」** 一键预设，填入 API Key 即可 |
| **本地 Ollama** | **0 元离线免费** | 点击 **「本地 Ollama（0 元）」** 一键预设，适合本地部署模型 |

测试连通成功后，在 Popup 弹窗中将 **引擎** 切换为对应引擎即可立即生效，无需刷新网页。

---

## 核心功能与操作指南

### 1. 整页三级渐进翻译 & 快捷键

在弹窗顶部可自由选择 **整页翻译加载级别**：

| 级别 | 机制说明 | 适用场景 |
| --- | --- | --- |
| **全量** | 首屏优先，立即分批翻译整页所有段落 | 短文、想一口气全翻完再慢慢看 |
| **智能渐进** | `IntersectionObserver` 预加载当前屏上下 `250px` | 日常阅读技术文档与博客 |
| **滚到哪翻哪** | 仅翻当前屏幕（`40px` 微缓冲）+ `220ms` 驻留确认，快速滑过直接撤回 | 超长页面、GitHub / 论坛快速扫读，**最省 Token** |

**内置全局快捷键**（可在 `设置 → 划词交互 → 自定义快捷键` 中修改）：
- <kbd>Alt</kbd> + <kbd>T</kbd>：一键整页双语翻译 / 彻底还原（DOM 零残留）
- <kbd>Alt</kbd> + <kbd>Shift</kbd> + <kbd>T</kbd>：快速切换「双语对照 / 仅看译文」

### 2. 悬停单段精准翻译（极省 Token）

浏览英文技术文档时如果只想看懂其中一段：
1. 将鼠标悬停在目标英文段落上；
2. **单按并松开 <kbd>Alt</kbd> 键**，即刻只翻译鼠标指着的那一段；
3. 再次轻按 <kbd>Alt</kbd> 即可移除该段译文（支持在设置页更换触发键或关闭）。

### 3. 防误触划词翻译与生词本

- 默认采用「选中文本 → 出现蓝色圆角 **胡** 图标 → 点击展开卡片」防误触模式，自动跳过输入框与黑名单站点。
- 点击卡片底部的 **「☆ 收藏」** 即可收入生词本；在设置页左侧 **「生词本」** 中支持搜索、TTS 朗读、回跳来源页面以及 **一键导出 CSV（UTF-8 BOM，Excel / Anki 直接导入不乱码）**。

### 4. 外观皮肤画廊与中英双语切换

在设置页左侧 **「外观与皮肤」** 中可实时预览并切换全部 5 套皮肤（同步作用于 Popup、设置页与网页 Shadow DOM 划词卡片）；在 **「常规与语言」** 中支持一键切换简体中文 / English 界面：

![外观与皮肤画廊](./docs/images/06-options-themes.png)

### 5. 大模型 Token 用量统计与本地缓存

在设置页 **「缓存与导入导出」** 中可实时查看接口返回的真实 Token 消耗、服务端 Prompt 缓存命中折扣与本地 5000 条 LRU 缓存省下的请求次数，并支持配置 JSON 脱敏导出（自动剔除所有 API Key 与 APP ID）：

![Token 用量统计与缓存管理](./docs/images/07-options-usage.png)

---

## 隐私与安全设计

- **最小权限原则**：仅申请 `storage`、`contextMenus`、`activeTab` 及按需 `optional_host_permissions`。
- **严格隔离密钥**：所有 API Key / APP ID 仅存于本机 `chrome.storage.local`，严禁同步上传或暴露给网页 Content Script；全部外部网络请求由无状态 Background Service Worker 统一代理。
- **样式零污染**：划词浮窗采用 `createShadowRootUi` + `cssInjectionMode: 'ui'` 完全隔离，整页还原后自动移除所有注入节点与样式。

---

## 常用开发命令

```bash
npm run typecheck   # TypeScript 严格类型检查
npm run dev         # 启动 WXT 开发模式（热更新）
npm run build       # 生产打包（输出至 .output/chrome-mv3/）
npm run zip         # 生成用于分发或上架的 .zip 压缩包
```

---

## 开源协议

本项目基于 **GNU General Public License v3.0 (GPL-3.0)** 协议开源。
