/**
 * 本地轻量语种特征判定（纯函数，零网络开销）
 *
 * 供整页翻译与划词悬浮图标共用，避免将本来就是目标语言的文本误送去翻译或弹出无意义的图标。
 */

import type { LanguageCode } from '../../utils/types';

export const JAPANESE_KANA_RE = /[\u3041-\u3096\u309d-\u309f\u30a1-\u30fa\u30fc-\u30ff]/;
const JAPANESE_KANA_GLOBAL_RE = /[\u3041-\u3096\u309d-\u309f\u30a1-\u30fa\u30fc-\u30ff]/g;
export const KOREAN_HANGUL_RE = /[\uac00-\ud7af]/;

/**
 * 判断当前上下文是否明确属于日/韩语环境（用户手动指定了日/韩源语言，或节点/页面声明了 lang="ja"/"ko"），
 * 避免把「大雪情報」「国会論戦」这类纯汉字日文标题/词语误判为中文而跳过。
 */
export function isNonChineseCjkContext(sourceLang: LanguageCode, el?: Element): boolean {
  if (sourceLang === 'ja' || sourceLang === 'ko') return true;
  const declaredLang =
    el?.closest?.('[lang]')?.getAttribute('lang') ??
    document.documentElement?.getAttribute('lang') ??
    '';
  const baseLang = declaredLang.trim().toLowerCase().split(/[-_]/)[0];
  return baseLang === 'ja' || baseLang === 'ko';
}

/**
 * 判断单段/选中文本是否本身已是目标语言
 */
export function isBlockAlreadyTargetLanguage(
  text: string,
  targetLang: LanguageCode,
  sourceLang: LanguageCode = 'auto',
  el?: Element,
): boolean {
  const cjkCount = (text.match(/[\u4e00-\u9fff]/g) ?? []).length;
  const latinWords = text.match(/[A-Za-z]{2,}/g) ?? [];

  if (targetLang === 'zh-CN' || targetLang === 'zh-TW') {
    // 含日语假名或韩文谚文：肯定不是中文，绝不能按汉字误跳过
    if (JAPANESE_KANA_RE.test(text) || KOREAN_HANGUL_RE.test(text)) {
      return false;
    }
    // 明确处于日/韩语页面或用户指定了日/韩源语言时，纯汉字标题/词语（如「大雪情報」「駅伝」）也要保留翻译
    if (isNonChineseCjkContext(sourceLang, el)) {
      return false;
    }
    if (cjkCount === 0) return false;
    // 纯中文或仅夹杂少量专有英文词（如 "3周前"、"用 AI 写代码"）直接跳过
    if (latinWords.length <= 2) return true;
    const nonSpaceLen = text.replace(/\s+/g, '').length || 1;
    // 中文占比 >= 45% 且不含连续 4 个以上英文单词组成的英文长句
    if (cjkCount / nonSpaceLen >= 0.45 && !/[A-Za-z]+(?:\s+[A-Za-z]+){3,}/.test(text)) {
      return true;
    }
    return false;
  }

  if (targetLang === 'en') {
    // 目标为英文时，若无中日韩等非拉丁字符且包含英文词，跳过
    if (
      cjkCount === 0 &&
      !/[\u3040-\u30ff\uac00-\ud7af\u0400-\u04ff]/.test(text) &&
      latinWords.length > 0
    ) {
      return true;
    }
  }

  if (targetLang === 'ja') {
    if (JAPANESE_KANA_RE.test(text)) {
      return true;
    }
  }

  if (targetLang === 'ko') {
    if (KOREAN_HANGUL_RE.test(text)) {
      return true;
    }
  }

  return false;
}

/**
 * 简单判断页面主体语言是否已与目标语言一致（用于 skipNativePage）
 */
export function isPageAlreadyTargetLanguage(
  targetLang: LanguageCode,
  sourceLang: LanguageCode = 'auto',
): boolean {
  const sample = (document.body?.innerText ?? '').slice(0, 1500).trim();
  if (sample.length < 30) return false;

  const cjkMatches = sample.match(/[\u4e00-\u9fff]/g);
  const cjkRatio = (cjkMatches?.length ?? 0) / sample.length;

  if (targetLang === 'zh-CN' || targetLang === 'zh-TW') {
    if (isNonChineseCjkContext(sourceLang)) return false;
    const kanaCount = (sample.match(JAPANESE_KANA_GLOBAL_RE) ?? []).length;
    if (kanaCount >= 5 || KOREAN_HANGUL_RE.test(sample)) return false;
    return cjkRatio >= 0.35;
  }
  if (targetLang === 'en') {
    const latinMatches = sample.match(/[A-Za-z]/g);
    const latinRatio = (latinMatches?.length ?? 0) / sample.length;
    return latinRatio >= 0.65 && cjkRatio < 0.05;
  }
  return false;
}
