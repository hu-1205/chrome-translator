# 隐私政策 / Privacy Policy — 小胡翻译 (XiaoHu Translate)

最后更新日期 / Last Updated: 2026-12-13

## 1. 数据收集与去向 (Data Collection & Transmission)
- **无开发者服务器 / No Developer Backend**：小胡翻译是一款纯客户端、BYOK（Bring Your Own Key）模式的开源浏览器扩展。本扩展不运营任何中转服务器，**不会**向开发者收集、上传或存储任何个人身份信息、浏览历史或使用遥测数据。
- **待翻译文本 / Text Submitted for Translation**：仅在用户主动触发划词翻译、悬停单段翻译、快捷查词或整页翻译时，当前选中的文本或页面正文段落会直接由浏览器后台（Service Worker）发送到**用户自行配置并授权的第三方翻译服务商接口**（如 OpenAI 兼容接口、DeepSeek、百度翻译开放平台或本机 Ollama）。相关数据处理遵循对应服务商自身的隐私政策。
- **未配置密钥时 / Default Mock Mode**：若用户未配置任何外部 API Key，扩展仅在本地运行内置 Mock 适配器，不产生任何外部网络请求。

## 2. 本地与同步存储 (Local & Synced Storage)
- **敏感凭证仅存本机 (`chrome.storage.local`)**：用户的 API Key、百度翻译 APP ID 及绑定域名信息严格保存在本机浏览器本地存储中，**绝不写入 `chrome.storage.sync`**，也不会暴露给任何网页脚本；导出配置文件时会自动脱敏剔除。
- **本地功能数据 (`chrome.storage.local`)**：翻译缓存（LRU/TTL）、生词本收藏、术语表和 Token 用量统计仅保存在本机，用户可随时在设置页一键清空。
- **通用偏好设置 (`chrome.storage.sync`)**：界面语言、皮肤主题、默认语言对与站点黑白名单保存在浏览器同步存储中，用于同一浏览器账号跨设备同步。

## 3. 权限使用说明 (Permissions)
- `storage`：保存用户配置、本地缓存、生词本与本机 API 凭证。
- `contextMenus`：提供网页右键菜单快捷翻译与整页翻译入口。
- `activeTab`：响应用户点击扩展弹窗或快捷键时，控制当前标签页的整页翻译与还原。
- `optional_host_permissions`：仅在用户配置外部翻译接口并主动授权后，用于向目标翻译接口发起请求。

## 4. 联系方式 (Contact)
如对本隐私政策有任何疑问，请通过项目仓库提交 Issue 联系开发者：
- 开源仓库：https://github.com/hu-1205/chrome-translator
- 联系邮箱：husongsong0670@gmail.com
