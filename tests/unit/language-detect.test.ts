import { beforeEach, describe, expect, it } from 'vitest';
import {
  isBlockAlreadyTargetLanguage,
  isPageAlreadyTargetLanguage,
} from '../../entrypoints/content/language-detect';

describe('entrypoints/content/language-detect', () => {
  beforeEach(() => {
    document.documentElement.removeAttribute('lang');
    document.body.innerHTML = '';
  });

  it('目标语言为中文时跳过纯中文选区，但保留英文与日文选区', () => {
    expect(isBlockAlreadyTargetLanguage('保持', 'zh-CN')).toBe(true);
    expect(isBlockAlreadyTargetLanguage('调用方式保持不变', 'zh-TW')).toBe(true);
    expect(isBlockAlreadyTargetLanguage('用 AI 写代码', 'zh-CN')).toBe(true);

    // 英文专有名词/代码词不跳过
    expect(isBlockAlreadyTargetLanguage('deepseek-v4-flash', 'zh-CN')).toBe(false);
    expect(isBlockAlreadyTargetLanguage('DeepSeek Harness', 'zh-CN')).toBe(false);

    // 含假名或韩文谚文不跳过
    expect(isBlockAlreadyTargetLanguage('運転見合わせ', 'zh-CN')).toBe(false);
    expect(isBlockAlreadyTargetLanguage('ニュース', 'zh-CN')).toBe(false);
    expect(isBlockAlreadyTargetLanguage('한국어', 'zh-CN')).toBe(false);
  });

  it('在日文页面或显式指定日语源语言时，纯汉字日文词（如「駅伝」「大雪情報」）不误判为中文', () => {
    document.documentElement.setAttribute('lang', 'ja');
    const el = document.createElement('span');
    document.body.appendChild(el);

    expect(isBlockAlreadyTargetLanguage('大雪情報', 'zh-CN', 'auto', el)).toBe(false);
    expect(isBlockAlreadyTargetLanguage('大雪情報', 'zh-CN', 'ja')).toBe(false);
  });

  it('目标语言为英文、日语、韩语时正确识别自身语种', () => {
    expect(isBlockAlreadyTargetLanguage('Hello world', 'en')).toBe(true);
    expect(isBlockAlreadyTargetLanguage('你好世界', 'en')).toBe(false);

    expect(isBlockAlreadyTargetLanguage('こんにちは', 'ja')).toBe(true);
    expect(isBlockAlreadyTargetLanguage('Hello', 'ja')).toBe(false);

    expect(isBlockAlreadyTargetLanguage('안녕하세요', 'ko')).toBe(true);
    expect(isBlockAlreadyTargetLanguage('Hello', 'ko')).toBe(false);
  });

  it('isPageAlreadyTargetLanguage 正确区分中文页与日文页', () => {
    document.body.innerHTML =
      '<p>这是一段足够长的中文测试内容，用来验证整页语言检测是否可以准确识别中文页面。</p>';
    expect(isPageAlreadyTargetLanguage('zh-CN')).toBe(true);

    document.body.innerHTML =
      '<p>出場する歌手が歌う曲目が発表されました。東京都心で初雪も観測されています。</p>';
    expect(isPageAlreadyTargetLanguage('zh-CN')).toBe(false);
  });
});
