/**
 * 品牌与划词悬浮图标通用工具（Popup / Options / Content Script 三端复用）
 *
 * 支持：
 * - 预设文字图标：「胡」（默认）、「翻」、「译」
 * - 自定义上传图片：前端自动居中裁剪缩放为 128x128 PNG/WebP Data URL 存入 chrome.storage.local
 *
 * 安全边界：仅允许 data:image/(png|jpeg|webp|gif);base64,... 格式，严禁 SVG 或外链 URL。
 */

import type { BrandIconPreset } from './types';

export interface BrandIconOption {
  id: BrandIconPreset;
  char?: string;
  label: string;
  description: string;
}

export const BRAND_ICON_OPTIONS: BrandIconOption[] = [
  { id: 'hu', char: '胡', label: '胡（默认）', description: '经典「胡」字徽章' },
  { id: 'fan', char: '翻', label: '翻', description: '简洁「翻」字徽章' },
  { id: 'yi', char: '译', label: '译', description: '简洁「译」字徽章' },
  { id: 'custom', label: '自定义图片', description: '上传本地图片作为专属图标' },
];

const CUSTOM_ICON_DATA_URL_RE = /^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/;
/** 单个自定义图标 Data URL 长度上限（约 200KB Base64） */
export const MAX_CUSTOM_ICON_DATA_URL_LEN = 260_000;
/** 上传原始图片文件大小上限（5MB） */
export const MAX_UPLOAD_ICON_BYTES = 5 * 1024 * 1024;
const ALLOWED_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

/** 校验是否为合法、安全的自定义图标 Data URL */
export function isValidCustomIconDataUrl(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_CUSTOM_ICON_DATA_URL_LEN &&
    CUSTOM_ICON_DATA_URL_RE.test(value)
  );
}

/** 规范化图标预设值 */
export function normalizeBrandIconPreset(value: unknown): BrandIconPreset {
  if (value === 'hu' || value === 'fan' || value === 'yi' || value === 'custom') {
    return value;
  }
  return 'hu';
}

/** 获取文字预设对应的单个汉字 */
export function getPresetIconChar(preset: BrandIconPreset): string {
  if (preset === 'fan') return '翻';
  if (preset === 'yi') return '译';
  return '胡';
}

/**
 * 将图标渲染到目标容器元素（.ct-trigger-btn / .brand-badge / .brand-logo）。
 * 若选择了 custom 且存在合法自定义图片，则渲染 <img>；否则回退渲染文字预设。
 */
export function renderBrandIconElement(
  el: HTMLElement,
  preset: BrandIconPreset | undefined,
  customDataUrl?: string,
): void {
  const normalized = normalizeBrandIconPreset(preset);
  if (normalized === 'custom' && isValidCustomIconDataUrl(customDataUrl)) {
    el.classList.add('has-custom-icon');
    el.replaceChildren();
    const img = document.createElement('img');
    img.className = 'brand-custom-img';
    img.src = customDataUrl;
    img.alt = '';
    img.draggable = false;
    el.appendChild(img);
    return;
  }

  el.classList.remove('has-custom-icon');
  el.textContent = getPresetIconChar(normalized);
}

/**
 * 在浏览器端处理用户上传的图标文件：
 * 校验类型与大小 → 加载图片 → 居中正方形裁剪并缩放至 128x128 → 导出紧凑 Data URL。
 */
export async function processUploadedIconFile(file: File, targetSize = 128): Promise<string> {
  if (!ALLOWED_MIME_TYPES.has(file.type)) {
    throw new Error('仅支持 PNG、JPG、WebP 或 GIF 格式的图片');
  }
  if (file.size > MAX_UPLOAD_ICON_BYTES) {
    throw new Error('图片文件过大，请选择 5MB 以内的图片');
  }

  const rawDataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') resolve(reader.result);
      else reject(new Error('读取图片失败'));
    };
    reader.onerror = () => reject(new Error('读取图片失败'));
    reader.readAsDataURL(file);
  });

  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error('图片解码失败，请更换其他图片'));
    el.src = rawDataUrl;
  });

  const srcW = img.naturalWidth || img.width;
  const srcH = img.naturalHeight || img.height;
  if (srcW <= 0 || srcH <= 0) {
    throw new Error('图片尺寸无效');
  }

  const canvas = document.createElement('canvas');
  canvas.width = targetSize;
  canvas.height = targetSize;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('当前环境不支持图片裁剪');
  }

  // 居中正方形裁剪（object-fit: cover 效果）
  const side = Math.min(srcW, srcH);
  const sx = Math.floor((srcW - side) / 2);
  const sy = Math.floor((srcH - side) / 2);
  ctx.clearRect(0, 0, targetSize, targetSize);
  ctx.drawImage(img, sx, sy, side, side, 0, 0, targetSize, targetSize);

  let output = canvas.toDataURL('image/png');
  if (output.length > MAX_CUSTOM_ICON_DATA_URL_LEN) {
    output = canvas.toDataURL('image/webp', 0.88);
  }
  if (output.length > MAX_CUSTOM_ICON_DATA_URL_LEN) {
    output = canvas.toDataURL('image/jpeg', 0.85);
  }
  if (!isValidCustomIconDataUrl(output)) {
    throw new Error('处理后的图片体积过大，请换一张更简洁的图片');
  }
  return output;
}
