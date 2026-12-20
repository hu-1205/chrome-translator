# 更新日志 (Changelog)

本项目记录「小胡翻译 (XiaoHu Translate)」各版本的功能新增、体验优化与缺陷修复。

---

## [v0.2.0] - 2026-12-13 ~ 2026-12-20

### 新增功能 (Added)
- **网页视频外挂字幕拦截与双语渲染（一期支持 YouTube）**：
  - **MAIN World 无侵入拦截 + 首包兜底**：`document_start` 代理 `fetch`/`XHR` 读取 `/api/timedtext`，早于脚本注入时从播放器数据主动兜底拉取；兼容解析 `json3` / `xml` / `srv3`（防 XXE），自动合并 ASR 逐词碎片。
  - **优先队列调度与真实中止**：通过 `xht-subtitle-batch` Port 长连接按 `15~20` 条打包翻译，结合 `video.currentTime` / `seeked` 优先翻译当前播放段及后 2 组、后台低并发静默补齐；切集、关闭或改设置立即 `AbortSignal` 真实中止在途请求；走独立内存 LRU 缓存，不挤占全局 4 MB 划词缓存。
  - **Shadow DOM 双语浮层与控制栏开关**：`O(log N)` 二分查找 + 临近切换点精确同步，全屏/剧场/普通模式自适应字号与底部安全间距，`pointer-events: none` 不拦截点击暂停；控制栏提供「双语 → 仅译文 → 关闭」循环开关并持久化至 `storage.sync`。
- **划词图标目标语言防误弹**：在悬浮图标模式下，若选中文本本身已是目标语言（支持中文、英文、日文、韩文，且保留日/韩页面纯汉字上下文保护），自动不弹出悬浮图标；修饰键/直接模式与右键菜单仍保留。
- **自定义品牌与划词悬浮图标**：支持在设置页切换预设文字徽章（`胡` / `翻` / `译`）或上传本地图片（自动居中裁剪为 `128×128` Data URL 仅存本机，仅允许 `png/jpeg/webp/gif`），Popup、设置页与网页划词小图标三端实时联动。
- **大模型「关闭思考模式」开关**：新增 `disableThinking` 配置（默认开启），自动适配 DeepSeek、Qwen3、百炼、本地 Ollama、Gemini 等厂商关思考参数，降低延迟与 Token 消耗；遇不支持该参数的中转接口（HTTP 400 / 422）自动剥离并回退重试。
- **自动化测试体系**：搭建 **Vitest + happy-dom + 内存版 Chrome Extension Mock + Playwright E2E** 全套单元测试、DOM 集成测试与端到端冒烟测试。
- **Chrome 应用商店上架材料**：新增中英文隐私政策文档 [PRIVACY.md](./PRIVACY.md) 与 `1280×800` / `440×280` 商店宣传素材（`docs/store/`），仓库正式迁移至 GitHub。

### 安全与稳定性加固 (Security & Reliability)
- **后台消息鉴权与防 API Key 外泄**：
  - 校验消息发送方来源（仅允许扩展自身 Popup / Options 页面调用特权消息，内容脚本强制绑定自身 `sender.tab.id`）；
  - 新增 `baseUrl` 协议白名单（仅允许 `https://`、`http://localhost`、`http://127.0.0.1`）与 `keyBoundOrigin` 域名绑定机制，防止仅修改接口地址时将旧 Key 发送至其他域名；
  - 新增引擎白名单 `isKnownEngineId` 校验，拦截非法 `engineId`。
- **并发与缓存可靠性**：
  - 修复批量翻译并发复用表 `inFlightRequests` 在漏项或异常回退单条时的永久挂起（死锁）问题；
  - 修复 `bypassCache: true` 强制重译丢项、批量翻译遇限流/鉴权失败未走备用降级引擎等问题；
  - 为本地翻译缓存增加 **4 MB 字节上限**（条数 + 字节双上限 LRU 淘汰），避免写满 `chrome.storage.local` 共享配额；缓存键补齐 `sourceLang`、`baseUrl` 与 `disableThinking`；
  - `fetchWithTimeout` 扩展至响应体读取阶段超时保护；`deepMerge` 增加原型污染防护；配置导入补全字段级 Schema 校验；生词本导出 CSV 增加防公式注入转义与清空二次确认。

### 排版与交互修复 (Fixed & Improved)
- **整页双语排版大幅净化**：
  - 屏蔽屏幕阅读器无障碍隐藏元素（`.sr-only`、`.visually-hidden`、`clip: rect(0,0,0,0)`、`1px×1px` 裁剪隐藏块），彻底消除 GitHub 等站点凭空冒出超大粗体标题的问题；
  - 跳过横向 `<nav>` 选项卡栏、`role="tablist/tab/menu"`、`<time>/<relative-time>`、按钮型链接及 `LICENSE`/`README`/`Makefile` 等无后缀根目录文件名，且防止外层 `<div>` 吞并横向工具条文字；
  - 短 UI 标签与表格单元格自动应用紧凑轻量样式（`data-translator-compact="1"`），移除多余灰底和粗竖线。
- **修复 SPA 双击跳转残留划词浮标**：选区节点脱离 DOM 或被 `<keep-alive>` / `display: none` 隐藏（`0×0`）时不再用鼠标坐标兜底弹出浮标，并监听 `selectionchange`、`hashchange`、`popstate` 自动隐藏。
- **其他细节优化**：
  - 修复日文/韩文整页翻译漏翻：避免将含假名或日韩页面上下文中的纯汉字标题（如「大雪情報」「国会論戦」）误判为中文而跳过，并修复 `skipNativePage` 对日文网页的误跳过；
  - 修复同标签页跳转到新网页后 Popup 仍残留上一页「还原当前网页」状态（需点两次才能翻译）的问题；
  - 修复设置页自动保存自触发 `storage.onChanged` 打断输入与重置密码框可见性；
  - 修复 SPA / 无限滚动页面 DOM 内存泄漏与 600 段配额耗尽；
  - 修复悬停单段翻译（Alt）连按竞态、还原后挂载与排除规则一致性，统一 `<br>` 视为空格；
  - 修复 Popup 子域名规则切换互斥、`optional_host_permissions` 补充 `http://127.0.0.1/*`、右键菜单随界面语言自动切换与动态读取版本号。

---

## [v0.1.0] - 2026-12-11（首个正式上架版本）

- 完成 Manifest V3 最小权限核心架构（WXT + TypeScript strict + 原生 HTML/CSS）；
- 支持防误触 Shadow DOM 划词翻译、悬停单段翻译（Alt）、三级渐进式整页双语对照（全量 / 智能渐进 / 滚到哪翻哪）与一键无残留还原；
- 支持多引擎 BYOK（OpenAI 兼容接口、百度翻译开放平台、内置零配置 Mock）、术语表、生词本收藏与 CSV 导出、Token 用量统计、本地 LRU 缓存、5 套三端联动皮肤与中英双语界面。
