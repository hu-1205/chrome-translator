import { describe, expect, it } from 'vitest';
import {
  getPresetIconChar,
  isValidCustomIconDataUrl,
  normalizeBrandIconPreset,
  renderBrandIconElement,
} from '../../utils/brand-icon';
import {
  getCustomBrandIcon,
  getSyncSettings,
  setCustomBrandIcon,
  setSyncSettings,
} from '../../utils/storage';

const SAMPLE_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

describe('brand-icon helpers', () => {
  it('normalizes preset values and maps preset characters correctly', () => {
    expect(normalizeBrandIconPreset('hu')).toBe('hu');
    expect(normalizeBrandIconPreset('fan')).toBe('fan');
    expect(normalizeBrandIconPreset('yi')).toBe('yi');
    expect(normalizeBrandIconPreset('custom')).toBe('custom');
    expect(normalizeBrandIconPreset('unknown')).toBe('hu');

    expect(getPresetIconChar('hu')).toBe('胡');
    expect(getPresetIconChar('fan')).toBe('翻');
    expect(getPresetIconChar('yi')).toBe('译');
    expect(getPresetIconChar('custom')).toBe('胡');
  });

  it('validates custom icon data URLs strictly and rejects SVG or external URLs', () => {
    expect(isValidCustomIconDataUrl(SAMPLE_PNG_DATA_URL)).toBe(true);
    expect(isValidCustomIconDataUrl('data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=')).toBe(false);
    expect(isValidCustomIconDataUrl('https://example.com/icon.png')).toBe(false);
    expect(isValidCustomIconDataUrl('')).toBe(false);
    expect(isValidCustomIconDataUrl(null)).toBe(false);
  });

  it('renders preset text or custom image element cleanly', () => {
    const el = document.createElement('button');

    renderBrandIconElement(el, 'fan');
    expect(el.textContent).toBe('翻');
    expect(el.classList.contains('has-custom-icon')).toBe(false);
    expect(el.querySelector('img')).toBeNull();

    renderBrandIconElement(el, 'custom', SAMPLE_PNG_DATA_URL);
    expect(el.classList.contains('has-custom-icon')).toBe(true);
    const img = el.querySelector('img');
    expect(img).not.toBeNull();
    expect(img?.src).toBe(SAMPLE_PNG_DATA_URL);

    // 自定义图片缺失或非法时自动回退为文字预设「胡」
    renderBrandIconElement(el, 'custom', '');
    expect(el.classList.contains('has-custom-icon')).toBe(false);
    expect(el.textContent).toBe('胡');
  });

  it('persists brandIconPreset in sync storage and customBrandIcon in local storage', async () => {
    const initial = await getSyncSettings();
    expect(initial.general.brandIconPreset).toBe('hu');

    await setSyncSettings({ general: { brandIconPreset: 'yi' } });
    expect((await getSyncSettings()).general.brandIconPreset).toBe('yi');

    await setCustomBrandIcon(SAMPLE_PNG_DATA_URL);
    expect(await getCustomBrandIcon()).toBe(SAMPLE_PNG_DATA_URL);
  });
});
