/**
 * Popup 与 Options 共用的语言选项与引擎元数据
 */

import type { EngineId, LanguageCode, PageStylePreset, UiTheme } from './types';

export interface LanguageOption {
  code: LanguageCode;
  label: string;
}

export const SOURCE_LANGUAGE_OPTIONS: LanguageOption[] = [
  { code: 'auto', label: '自动检测' },
  { code: 'en', label: '英语 (English)' },
  { code: 'zh-CN', label: '简体中文' },
  { code: 'zh-TW', label: '繁体中文' },
  { code: 'ja', label: '日语 (日本語)' },
  { code: 'ko', label: '韩语 (한국어)' },
  { code: 'fr', label: '法语 (Français)' },
  { code: 'de', label: '德语 (Deutsch)' },
  { code: 'es', label: '西班牙语 (Español)' },
  { code: 'ru', label: '俄语 (Русский)' },
];

export const TARGET_LANGUAGE_OPTIONS: LanguageOption[] = SOURCE_LANGUAGE_OPTIONS.filter(
  (item) => item.code !== 'auto',
);

export interface EngineOption {
  id: EngineId;
  label: string;
  description: string;
  requiresApiKey: boolean;
}

export const ENGINE_OPTIONS: EngineOption[] = [
  {
    id: 'mock',
    label: '内置 Mock 引擎（零配置）',
    description: '本地模拟返回 [Mock -> 目标语言] 原文，适合零配置调试全链路。',
    requiresApiKey: false,
  },
  {
    id: 'openai-compatible',
    label: 'OpenAI 兼容接口（BYOK）',
    description: '支持 OpenAI、DeepSeek、OpenRouter、本地 Ollama 等标准 Chat Completions API。',
    requiresApiKey: true,
  },
  {
    id: 'baidu',
    label: '百度翻译（开放平台 API）',
    description: '需填写百度翻译开放平台的 APP ID 与密钥（个人标准版免费 1 QPS，建议并发保持 1）。',
    requiresApiKey: true,
  },
  {
    id: 'chrome-builtin',
    label: 'Chrome 内置翻译（暂不可用）',
    description: 'Chrome Built-in Translator API 仅可在页面上下文中调用，当前后台代理模式下暂不可用，预留后续扩展。',
    requiresApiKey: false,
  },
  {
    id: 'deepl',
    label: 'DeepL（预留适配位）',
    description: '预留 DeepL API 适配位，便于后续无缝扩展。',
    requiresApiKey: true,
  },
];

export const STYLE_PRESET_OPTIONS: Array<{
  id: PageStylePreset;
  label: string;
  description: string;
}> = [
  { id: 'subtle', label: '柔和淡雅', description: '略淡文字颜色，不抢占原文视觉焦点' },
  { id: 'highlight', label: '淡蓝高亮', description: '浅蓝底色与圆角内边距，层次分明' },
  { id: 'underline', label: '虚线下划线', description: '继承正文颜色，底部虚线轻提示' },
  { id: 'quote', label: '左侧引用线', description: '左侧主题色竖线与微灰底色，适合长文阅读' },
];

export interface ThemeOption {
  id: UiTheme;
  label: string;
  description: string;
  /** 皮肤权益等级：免费 / 限免 / VIP 专属（当前未在界面展示，预留给后续会员校验） */
  tier: 'free' | 'limited-free' | 'vip';
  /** 用于 Options 皮肤画廊的迷你色卡预览 */
  swatches: [string, string, string];
}

export const THEME_OPTIONS: ThemeOption[] = [
  {
    id: 'default',
    label: '松青极简',
    description: '清爽松青蓝与通透白卡片，耐看百搭',
    tier: 'free',
    swatches: ['#f4f6fa', '#0f766e', '#2563eb'],
  },
  {
    id: 'cyber',
    label: '赛博科技',
    description: '深空墨蓝底色与霓虹青蓝发光描边',
    tier: 'limited-free',
    swatches: ['#07101f', '#06b6d4', '#38bdf8'],
  },
  {
    id: 'healing',
    label: '柔和治愈',
    description: '暖米鼠尾草渐变与莫兰迪低饱和配色',
    tier: 'vip',
    swatches: ['#f8f5ef', '#8ba3c4', '#7ba089'],
  },
  {
    id: 'strawberry',
    label: '粉嫩草莓',
    description: '樱花粉柔光底与草莓果冻高光按钮',
    tier: 'vip',
    swatches: ['#fff0f5', '#ff6b9d', '#ff9ec0'],
  },
  {
    id: 'cream',
    label: '奶油卡通',
    description: '暖黄奶油底、天空蓝立体按键与蜂蜜黄点缀',
    tier: 'vip',
    swatches: ['#fff9e2', '#4ca2f5', '#ffd15c'],
  },
];
