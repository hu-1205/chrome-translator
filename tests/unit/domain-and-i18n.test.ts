import { describe, expect, it } from 'vitest';
import { isDomainInList, isEditableElement, normalizeDomain } from '../../entrypoints/content/domain';
import {
  applyI18nToDocument,
  getLocalizedEngineMeta,
  getLocalizedLanguageLabel,
  getLocalizedPresetMeta,
  getLocalizedThemeMeta,
  t,
} from '../../utils/i18n';

describe('entrypoints/content/domain', () => {
  it('normalizes full URLs, ports, paths, and whitespace', () => {
    expect(normalizeDomain('  HTTPS://Docs.GitHub.com:443/en/get-started  ')).toBe(
      'docs.github.com',
    );
    expect(normalizeDomain('example.com:8080/foo/bar')).toBe('example.com');
    expect(normalizeDomain('   ')).toBe('');
  });

  it('matches exact domains and subdomains without false suffix matches', () => {
    const rules = ['github.com', 'https://developer.mozilla.org/en-US'];
    expect(isDomainInList('github.com', rules)).toBe(true);
    expect(isDomainInList('gist.github.com', rules)).toBe(true);
    expect(isDomainInList('developer.mozilla.org', rules)).toBe(true);
    // 相近后缀不得误匹配
    expect(isDomainInList('mygithub.com', rules)).toBe(false);
    expect(isDomainInList('evil-github.com', rules)).toBe(false);
    expect(isDomainInList('', rules)).toBe(false);
  });

  it('detects editable elements accurately', () => {
    document.body.innerHTML = `
      <input id="inp" type="text" />
      <textarea id="ta"></textarea>
      <div id="ce" contenteditable="true"><span id="ce-child">hi</span></div>
      <p id="plain">normal text</p>
    `;

    expect(isEditableElement(document.getElementById('inp'))).toBe(true);
    expect(isEditableElement(document.getElementById('ta'))).toBe(true);
    expect(isEditableElement(document.getElementById('ce'))).toBe(true);
    expect(isEditableElement(document.getElementById('ce-child'))).toBe(true);
    expect(isEditableElement(document.getElementById('plain'))).toBe(false);
    expect(isEditableElement(null)).toBe(false);
  });
});

describe('utils/i18n', () => {
  it('interpolates placeholders in both zh-CN and en', () => {
    expect(t('pillRunning', 'zh-CN', { mode: '全量翻译', done: 3, total: 10 })).toBe(
      '小胡翻译 · 全量翻译中 (3/10)',
    );
    expect(t('pillRunning', 'en', { mode: 'Full', done: 3, total: 10 })).toBe(
      'XiaoHu · Full (3/10)',
    );
  });

  it('applies data-i18n attributes to DOM elements', () => {
    document.body.innerHTML = `
      <h1 data-i18n="appName"></h1>
      <input data-i18n-placeholder="quickPlaceholder" />
      <button data-i18n-title="openOptionsTitle"></button>
      <span data-i18n-tip="tipEngine"></span>
    `;

    applyI18nToDocument('en', 'appSettingsTitle');
    expect(document.documentElement.lang).toBe('en');
    expect(document.title).toBe('XiaoHu Translate · Settings');
    expect(document.querySelector('h1')?.textContent).toBe('XiaoHu Translate');
    expect(document.querySelector('input')?.placeholder).toContain('Ctrl+Enter');
    expect(document.querySelector('button')?.title).toBe('Open Settings');
    expect(document.querySelector('span')?.getAttribute('data-tip')).toContain('API keys');
  });

  it('localizes language, engine, preset, and theme metadata', () => {
    expect(getLocalizedLanguageLabel('zh-CN', '简体中文', 'en')).toBe('Chinese (Simplified)');
    expect(
      getLocalizedEngineMeta('baidu', { label: '百度', description: 'desc' }, 'en').label,
    ).toBe('Baidu Translate API');
    expect(
      getLocalizedPresetMeta('quote', { label: '引用', description: 'desc' }, 'en').label,
    ).toBe('Left Quote Bar');
    expect(
      getLocalizedThemeMeta('cyber', { label: '赛博', description: 'desc' }, 'en').label,
    ).toBe('Cyber Tech');
  });
});
