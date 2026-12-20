/**
 * 视频字幕解析与清洗（纯函数，不依赖 DOM 与扩展 API）
 *
 * 安全：YouTube 开启了 Trusted Types，这里全程不使用 innerHTML / DOMParser；
 * XML（含 srv3）走手写的轻量标签与实体解析，遇到 DOCTYPE / ENTITY 声明直接拒绝，不解析、不展开。
 */

import type { SubtitleCue, SubtitleSourceFormat } from './types';

/** 响应体长度上限：超长视为异常响应，直接放弃解析 */
const MAX_BODY_LENGTH = 16 * 1024 * 1024;
/** 缺少结束时间时单条字幕的默认显示时长（秒） */
const DEFAULT_CUE_DURATION_SEC = 2;
/** 起始时间差小于该值（秒）的相邻字幕视为同时出现，合并为同一条 */
const SAME_START_TOLERANCE_SEC = 0.02;
/** 判断时间重叠时忽略的误差（秒） */
const OVERLAP_TOLERANCE_SEC = 0.05;
/** 自动生成字幕最后一个碎片至少占用的时长（毫秒） */
const MIN_LAST_SEGMENT_MS = 300;

export interface SubtitleMergeOptions {
  /** 合并后单条字幕的最大长度（CJK 等宽字符按 2 计） */
  maxChars: number;
  /** 相邻碎片之间的停顿大于等于该值（毫秒）时断句 */
  maxGapMs: number;
  /** 合并后单条字幕的最大时长（毫秒） */
  maxDurationMs: number;
}

export const DEFAULT_SUBTITLE_MERGE_OPTIONS: SubtitleMergeOptions = {
  maxChars: 100,
  maxGapMs: 800,
  maxDurationMs: 7000,
};

export interface SubtitleNormalizeOptions {
  /** 把逐词 / 逐短语的碎片合并为完整句子（自动生成字幕，或按词切分的人工字幕） */
  mergeFragments: boolean;
  /** 过滤 [Music] 等纯音效占位。仅用于自动生成字幕：人工字幕里的方括号注释是作者意图，保留 */
  dropSoundEffects: boolean;
  merge?: Partial<SubtitleMergeOptions>;
}

// ==================== 格式识别与入口 ====================

/** 按响应体内容识别格式，不依赖请求里的 fmt 参数 */
export function detectSubtitleFormat(body: string): SubtitleSourceFormat {
  if (typeof body !== 'string' || !body) return 'unknown';
  const head = body.slice(0, 1024).replace(/^\uFEFF/, '').trimStart();
  if (head.startsWith('{')) return 'json3';

  // 跳过 XML 声明与注释后判断根元素
  const root = head
    .replace(/^<\?[\s\S]*?\?>/g, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .trimStart();
  if (/^<transcript[\s>]/i.test(root)) return 'xml';

  const timedTextTag = root.match(/^<timedtext\b([^>]*)>/i);
  if (!timedTextTag) return 'unknown';
  return /\bformat\s*=\s*["']3["']/i.test(timedTextTag[1] ?? '') ? 'srv3' : 'xml';
}

/** 解析字幕响应体为原始碎片（未清洗、未合并） */
export function parseSubtitleBody(
  body: string,
  format: SubtitleSourceFormat = detectSubtitleFormat(body),
): SubtitleCue[] {
  if (typeof body !== 'string' || !body || body.length > MAX_BODY_LENGTH) return [];
  switch (format) {
    case 'json3':
      return parseSubtitleJson3(body);
    case 'xml':
    case 'srv3':
      return parseSubtitleXml(body);
    default:
      return [];
  }
}

// ==================== json3 ====================

interface RawSegment {
  /** 相对事件起点的偏移（毫秒）；缺少时取事件起点 */
  offsetMs: number | null;
  text: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** 事件里的文本片段：常规字幕为 segs 数组，自动生成字幕有时为单个 seg 对象 */
function readJson3Segments(event: Record<string, unknown>): RawSegment[] {
  const rawSegments: unknown[] | null = Array.isArray(event.segs)
    ? event.segs
    : isPlainRecord(event.seg)
      ? [event.seg]
      : null;
  if (!rawSegments) return [];

  const segments: RawSegment[] = [];
  for (const raw of rawSegments) {
    if (!isPlainRecord(raw)) continue;
    const text = typeof raw.utf8 === 'string' ? raw.utf8 : '';
    // 只带时间不带文字的片段（纯换行等）在清洗阶段会被丢弃，这里保留以维持相邻片段的时间关系
    // YouTube 真实 json3 片段使用 tOffsetMs，同时兼容旧夹具/变体的 tStartMs
    segments.push({ offsetMs: toFiniteNumber(raw.tOffsetMs) ?? toFiniteNumber(raw.tStartMs), text });
  }
  return segments;
}

function resolveEventEndMs(startMs: number, durationMs: number, nextStartMs: number | null): number {
  if (durationMs > 0) return startMs + durationMs;
  if (nextStartMs !== null && nextStartMs > startMs) return nextStartMs;
  return startMs + DEFAULT_CUE_DURATION_SEC * 1000;
}

/**
 * 片段起点：偏移量相对事件起点。极少数响应里偏移是绝对时间（远超事件时长），按绝对时间处理
 */
function resolveSegmentStartMs(offsetMs: number | null, eventStartMs: number, durationMs: number): number {
  if (offsetMs === null || offsetMs < 0) return eventStartMs;
  if (durationMs > 0 && offsetMs > durationMs + 1500 && offsetMs >= eventStartMs) return offsetMs;
  return eventStartMs + offsetMs;
}

export function parseSubtitleJson3(body: string): SubtitleCue[] {
  let data: unknown;
  try {
    data = JSON.parse(body);
  } catch {
    return [];
  }
  if (!isPlainRecord(data) || !Array.isArray(data.events)) return [];

  const events: unknown[] = data.events;
  // 预计算每个事件之后最近的事件起点，供缺少时长的事件兜底
  const nextStarts: Array<number | null> = new Array<number | null>(events.length).fill(null);
  for (let index = events.length - 2; index >= 0; index -= 1) {
    const nextEvent = events[index + 1];
    const nextStartMs = isPlainRecord(nextEvent) ? toFiniteNumber(nextEvent.tStartMs) : null;
    nextStarts[index] = nextStartMs !== null && nextStartMs >= 0 ? nextStartMs : (nextStarts[index + 1] ?? null);
  }

  const cues: SubtitleCue[] = [];
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index];
    if (!isPlainRecord(event)) continue;
    const startMs = toFiniteNumber(event.tStartMs);
    if (startMs === null || startMs < 0) continue;

    const segments = readJson3Segments(event);
    if (segments.length === 0) continue;

    const durationMs = toFiniteNumber(event.dDurationMs) ?? 0;
    let eventEndMs = resolveEventEndMs(startMs, durationMs, nextStarts[index] ?? null);
    // 个别事件的时长没有覆盖到最后一个词：至少给最后一个词留出可显示的时间
    const lastSegment = segments[segments.length - 1]!;
    eventEndMs = Math.max(eventEndMs, resolveSegmentStartMs(lastSegment.offsetMs, startMs, durationMs) + MIN_LAST_SEGMENT_MS);

    for (let i = 0; i < segments.length; i += 1) {
      const segment = segments[i]!;
      const next = segments[i + 1];
      const segmentStartMs = resolveSegmentStartMs(segment.offsetMs, startMs, durationMs);
      const segmentEndMs = next
        ? resolveSegmentStartMs(next.offsetMs, startMs, durationMs)
        : eventEndMs;
      cues.push({
        start: segmentStartMs / 1000,
        end: Math.max(segmentStartMs, segmentEndMs) / 1000,
        text: segment.text,
      });
    }
  }
  return cues;
}

// ==================== XML（transcript 与 srv3）====================

/** 遇到文档类型或实体声明一律拒绝：不解析、不展开，杜绝 XXE */
const FORBIDDEN_XML_DECLARATION_RE = /<!\s*(?:DOCTYPE|ENTITY)\b/i;
/** 标签：<、可选的 /、名字、属性（引号内允许出现 >） */
const XML_TAG_RE = /<(\/)?([A-Za-z][^\s/>]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/g;
const XML_ATTR_RE = /([^\s"'=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

const NAMED_XML_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0',
};
const XML_ENTITY_RE = /&#(?:(x[0-9a-fA-F]+)|([0-9]+));|&([A-Za-z][A-Za-z0-9]{1,31});/g;

function decodeCodePoint(codePoint: number): string {
  // 空字符、代理区间与超出 Unicode 范围的码点都不是合法字符
  if (!Number.isFinite(codePoint) || codePoint <= 0 || codePoint > 0x10ffff) return '\uFFFD';
  if (codePoint >= 0xd800 && codePoint <= 0xdfff) return '\uFFFD';
  return String.fromCodePoint(codePoint);
}

/** 解码 XML 实体：五个预定义实体 + 数字字符引用；未知命名实体原样保留 */
function decodeXmlEntities(raw: string): string {
  if (!raw.includes('&')) return raw;
  return raw.replace(XML_ENTITY_RE, (whole: string, hex?: string, decimal?: string, name?: string) => {
    if (hex) return decodeCodePoint(Number.parseInt(hex.slice(1), 16));
    if (decimal) return decodeCodePoint(Number.parseInt(decimal, 10));
    return (name !== undefined && NAMED_XML_ENTITIES[name]) || whole;
  });
}

interface XmlElement {
  name: string;
  attrs: Record<string, string>;
  /** 直接位于该元素下的文本 */
  text: string;
  children: XmlElement[];
}

function parseXmlAttributes(source: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const match of source.matchAll(XML_ATTR_RE)) {
    const name = match[1];
    if (name) attrs[name] = decodeXmlEntities(match[2] ?? match[3] ?? '');
  }
  return attrs;
}

/** 注释直接丢弃；CDATA 里的 & < > 不是实体与标签，转义成普通文本交给统一的实体解码 */
function prepareXmlBody(body: string): string {
  return body.replace(/<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>/g, (whole: string, cdata?: string) => {
    if (cdata === undefined) return '';
    return cdata.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  });
}

/** 手写的最小 XML 标签解析：只建元素树，不解析声明、处理指令与文档类型 */
function buildXmlTree(body: string): XmlElement[] {
  const root: XmlElement = { name: '', attrs: {}, text: '', children: [] };
  const stack: XmlElement[] = [root];
  let cursor = 0;

  for (const match of body.matchAll(XML_TAG_RE)) {
    const top = stack[stack.length - 1]!;
    const index = match.index;
    if (index > cursor) top.text += decodeXmlEntities(body.slice(cursor, index));
    cursor = index + match[0].length;

    const name = (match[2] ?? '').toLowerCase();
    if (match[1] === '/') {
      // 闭合到最近的同名元素；多余或错位的闭合标签直接忽略
      for (let depth = stack.length - 1; depth > 0; depth -= 1) {
        if (stack[depth]!.name === name) {
          stack.length = depth;
          break;
        }
      }
      continue;
    }

    const rest = match[3] ?? '';
    const element: XmlElement = { name, attrs: parseXmlAttributes(rest), text: '', children: [] };
    top.children.push(element);
    if (!/\/\s*$/.test(rest)) stack.push(element);
  }
  return root.children;
}

function flattenXmlText(element: XmlElement): string {
  return element.text + element.children.map(flattenXmlText).join('');
}

/** 读取非负数值属性；缺失或非法时返回 NaN */
function readNonNegativeNumber(value: string | undefined): number {
  const parsed = Number.parseFloat(value ?? '');
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : NaN;
}

/** 经典格式：<transcript><text start="0.24" dur="5.27">…</text>…</transcript>（单位：秒） */
function readTranscriptTextElement(element: XmlElement): SubtitleCue[] {
  const start = readNonNegativeNumber(element.attrs.start);
  if (Number.isNaN(start)) return [];
  const duration = readNonNegativeNumber(element.attrs.dur);
  const end = duration > 0 ? start + duration : start;
  return [{ start, end, text: flattenXmlText(element) }];
}

/** srv3：<p t="…" d="…"> 内含若干 <s t="…">（偏移相对 p，单位：毫秒） */
function readTimedTextParagraph(element: XmlElement): SubtitleCue[] {
  const startMs = readNonNegativeNumber(element.attrs.t);
  if (Number.isNaN(startMs)) return [];

  const segments = element.children.filter((child) => child.name === 's');
  const durationMs = readNonNegativeNumber(element.attrs.d);
  const paragraphEndMs = durationMs > 0 ? startMs + durationMs : startMs;

  if (segments.length === 0) {
    if (!element.text.trim()) return [];
    return [{ start: startMs / 1000, end: paragraphEndMs / 1000, text: element.text }];
  }

  const cues: SubtitleCue[] = [];
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index]!;
    const offsetMs = readNonNegativeNumber(segment.attrs.t);
    const segmentStartMs = startMs + (Number.isNaN(offsetMs) ? 0 : offsetMs);

    const next = segments[index + 1];
    const nextOffsetMs = next ? readNonNegativeNumber(next.attrs.t) : NaN;
    let segmentEndMs = next && !Number.isNaN(nextOffsetMs) ? startMs + nextOffsetMs : paragraphEndMs;

    const ownDurationMs = readNonNegativeNumber(segment.attrs.d);
    if (ownDurationMs > 0) segmentEndMs = segmentStartMs + ownDurationMs;

    cues.push({
      start: segmentStartMs / 1000,
      end: Math.max(segmentStartMs, segmentEndMs) / 1000,
      text: flattenXmlText(segment),
    });
  }
  return cues;
}

export function parseSubtitleXml(body: string): SubtitleCue[] {
  if (!body || body.length > MAX_BODY_LENGTH || FORBIDDEN_XML_DECLARATION_RE.test(body)) return [];

  const cues: SubtitleCue[] = [];
  const walk = (elements: XmlElement[]): void => {
    for (const element of elements) {
      if (element.name === 'text') {
        cues.push(...readTranscriptTextElement(element));
      } else if (element.name === 'p') {
        cues.push(...readTimedTextParagraph(element));
      } else {
        walk(element.children);
      }
    }
  };
  walk(buildXmlTree(prepareXmlBody(body)));
  return cues;
}

// ==================== 文本清洗 ====================

const ZERO_WIDTH_RE = /[\u200b\ufeff]/g;
/** 字幕组 / 解说式的说话人切换标记 */
const SPEAKER_MARKER_RE = /^\s*>+\s*/;
const MUSIC_NOTE_RE = /[\u2669\u266a\u266b]/g;
/** 自动生成字幕里被消音 / 屏蔽的词，形如 [ __ ] */
const BLANK_TOKEN_RE = /[\[（(]\s*_+\s*[\])）]/g;
/** 括号注释（含全角括号与 CJK 引号） */
const ANNOTATION_RE = /[\[(（【「『]\s*([^()[\]{}（）【】「」『』]{1,48}?)\s*[\])）】」』]/g;

/** 含有这些词的括号注释视为音效 / 非语音占位（如 [upbeat music]、[clears throat]、[music fading]） */
const SOUND_EFFECT_WORDS: ReadonlySet<string> = new Set([
  // 音乐
  'music', 'música', 'musica', 'musique', 'musik', 'музыка',
  // 掌声 / 欢呼
  'applause', 'applausi', 'applaus', 'aplausos', 'aplauso', 'applaudissements', 'applausen', 'aplausze',
  'clapping', 'claps', 'cheers', 'cheering', 'chanting', 'ovation',
  // 笑声
  'laughter', 'laughing', 'laughs', 'lachen', 'risas', 'riso', 'risada', 'risate', 'rire', 'смех',
  // 其他常见音效与非语音注释
  'sighs', 'sighing', 'crying', 'sobs', 'sobbing', 'breathing', 'coughing', 'coughs', 'sneezes', 'sneezing',
  'throat', 'screams', 'screaming', 'shouts', 'shouting', 'yelling', 'groans', 'grunts', 'whispers',
  'whispering', 'mumbling', 'humming', 'singing', 'beeps', 'beeping', 'buzzing', 'ringing', 'typing',
  'footsteps', 'barking', 'thunder', 'howling', 'gunshots', 'gunshot', 'explosion', 'explosions',
  'shattering', 'revving',
  'foreign', 'inaudible', 'indistinct', 'silence', 'audio', 'chatter', 'murmurs', 'static', 'engine',
  'wind', 'rain', 'water',
]);

/** 不以空格分词的语言：整条注释命中即视为占位 */
const SOUND_EFFECT_EXACT: ReadonlySet<string> = new Set([
  '音乐', '音樂', '音楽', '음악',
  '掌声', '掌聲', '拍手', '박수', '欢呼声', '歡呼聲', '歓声', '환호',
  '笑声', '笑聲', '笑い', '웃음',
  '背景音乐', '背景音樂',
]);

function isSoundEffectAnnotation(rawAnnotation: string): boolean {
  const annotation = rawAnnotation
    .toLowerCase()
    .replace(/^[\s'"“”‘’:!.,，。、-]+|[\s'"“”‘’:!.,，。、-]+$/g, '');
  if (!annotation) return false;
  if (SOUND_EFFECT_EXACT.has(annotation)) return true;
  if (/foreign language|fremdsprache|langue étrangère|idioma extranjero|外语/.test(annotation)) return true;
  // 时间码（如 [inaudible 00:12]）不参与判断
  const words = annotation.split(/\s+/).filter((word) => !/^\d{1,2}:\d{2}(?::\d{2})?$/.test(word));
  return words.length > 0 && words.length <= 5 && words.some((word) => SOUND_EFFECT_WORDS.has(word));
}

/** 清洗单条字幕文本：去零宽字符与说话人标记、过滤音效占位、空白归一 */
export function cleanSubtitleText(raw: string, options: { dropSoundEffects: boolean }): string {
  let text = raw.replace(ZERO_WIDTH_RE, '').replace(SPEAKER_MARKER_RE, '');
  if (options.dropSoundEffects) {
    text = text
      .replace(MUSIC_NOTE_RE, ' ')
      .replace(BLANK_TOKEN_RE, ' ')
      .replace(ANNOTATION_RE, (whole: string, annotation: string) =>
        isSoundEffectAnnotation(annotation) ? ' ' : whole,
      );
  }
  return text.replace(/\s+/g, ' ').trim();
}

// ==================== 归一化：碎片合并、重叠修正 ====================

/** 宽字符（CJK、全角等）按 2 计的文本长度 */
const WIDE_CHAR_RE =
  /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\u{20000}-\u{3fffd}]/u;

export function measureSubtitleText(text: string): number {
  let size = 0;
  for (const char of text) size += WIDE_CHAR_RE.test(char) ? 2 : 1;
  return size;
}

/** 这些文字之间不使用空格分词（汉字、假名、全角标点）；韩文按空格分词，不在其中 */
const NO_SPACE_SCRIPT_RE = /[\u2e80-\u9fff\uf900-\ufaff\u3040-\u30ff\uff00-\uffef]/;
/** 紧贴前文的标点 */
const NO_SPACE_BEFORE_RE = /^[.,;:!?)\]}、。，；：！？）》」』】…'’"”]/;
/** 之后需要紧贴后文的前括号 / 前引号 */
const NO_SPACE_AFTER_RE = /[([{、（《「『【'‘"“]$/;

/** 拼接两段文本：按标点与书写系统决定是否加空格 */
export function joinSubtitleText(leftText: string, rightText: string): string {
  const left = leftText.trimEnd();
  const right = rightText.trimStart();
  if (!left) return right;
  if (!right) return left;
  const lastChar = left[left.length - 1]!;
  const firstChar = right[0]!;
  const needSpace = !(
    NO_SPACE_BEFORE_RE.test(right) ||
    NO_SPACE_AFTER_RE.test(left) ||
    NO_SPACE_SCRIPT_RE.test(lastChar) ||
    NO_SPACE_SCRIPT_RE.test(firstChar)
  );
  return needSpace ? `${left} ${right}` : left + right;
}

function normalizeWord(word: string): string {
  return word.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

function splitWords(text: string): string[] {
  const trimmed = text.trim();
  return trimmed ? trimmed.split(/\s+/) : [];
}

/**
 * 合并时间上重叠且内容重复的两条字幕（滚动字幕窗口会重复出现旧文本）：
 * 返回合并后的文本；两者没有足够重合时返回 null，交由调用方正常拼接
 */
function mergeRedundantText(current: string, incoming: string): string | null {
  const currentWords = splitWords(current);
  const incomingWords = splitWords(incoming);
  if (currentWords.length === 0 || incomingWords.length === 0) return null;

  // 找出 current 结尾与 incoming 开头最长的重合片段（按词）
  let overlap = 0;
  const maxOverlap = Math.min(currentWords.length, incomingWords.length);
  for (let size = maxOverlap; size >= 1; size -= 1) {
    let matched = true;
    for (let i = 0; i < size; i += 1) {
      if (normalizeWord(currentWords[currentWords.length - size + i]!) !== normalizeWord(incomingWords[i]!)) {
        matched = false;
        break;
      }
    }
    if (matched) {
      overlap = size;
      break;
    }
  }
  if (overlap === 0) return null;
  // 只重合一个词时不轻易当作重复：口语里确实会连说两次同一个词
  if (overlap === 1 && currentWords.length > 1 && incomingWords.length > 1) return null;
  if (overlap === incomingWords.length) return current;
  if (overlap === currentWords.length) return incoming;
  return joinSubtitleText(current, incomingWords.slice(overlap).join(' '));
}

const SENTENCE_END_RE = /[.!?。！？…‥⋯]["'”’」』）)\]]*$/;

function endsWithSentencePunctuation(text: string): boolean {
  return SENTENCE_END_RE.test(text.trimEnd());
}

/** 太短的片段（Dr.、U.S.、No. 等缩写）即使带句号也不算一句话 */
function isLongEnoughToBreak(text: string): boolean {
  return measureSubtitleText(text) >= 12 || splitWords(text).length >= 3;
}

/** 人工字幕保留原有分行，只合并时间重叠且内容重复的相邻条目 */
function collapseRedundantOverlaps(cues: SubtitleCue[]): SubtitleCue[] {
  const result: SubtitleCue[] = [];
  for (const cue of cues) {
    const previous = result[result.length - 1];
    if (previous && cue.start < previous.end - OVERLAP_TOLERANCE_SEC) {
      const merged = mergeRedundantText(previous.text, cue.text);
      if (merged !== null) {
        previous.text = merged;
        previous.end = Math.max(previous.end, cue.end);
        continue;
      }
    }
    result.push({ ...cue });
  }
  return result;
}

/**
 * 自动生成字幕按完整句子合并：以句末标点为主，停顿间隔、最大长度与最大时长兜底
 */
function mergeFragmentsIntoSentences(cues: SubtitleCue[], options: SubtitleMergeOptions): SubtitleCue[] {
  const result: SubtitleCue[] = [];
  let text = '';
  let groupStart = 0;
  let groupEnd = 0;

  const startGroup = (cue: SubtitleCue): void => {
    text = cue.text;
    groupStart = cue.start;
    groupEnd = cue.end;
  };
  const flushGroup = (): void => {
    if (text) result.push({ start: groupStart, end: groupEnd, text });
    text = '';
  };

  for (const cue of cues) {
    if (!text) {
      startGroup(cue);
      continue;
    }

    // 与当前句子回溯重叠：多为滚动窗口重复出现的旧文本，保留信息量更大的一条而不叠加
    if (cue.start < groupEnd - OVERLAP_TOLERANCE_SEC) {
      const merged = mergeRedundantText(text, cue.text);
      if (merged !== null) {
        text = merged;
        groupEnd = Math.max(groupEnd, cue.end);
        continue;
      }
    }

    // 时间差按毫秒取整：避免 0.8 秒因浮点误差被算成 799.99 毫秒而漏掉断句
    const mergedText = joinSubtitleText(text, cue.text);
    const shouldBreak =
      toMilliseconds(cue.start - groupEnd) >= options.maxGapMs ||
      (endsWithSentencePunctuation(text) && isLongEnoughToBreak(text)) ||
      measureSubtitleText(mergedText) > options.maxChars ||
      toMilliseconds(cue.end - groupStart) > options.maxDurationMs;
    if (shouldBreak) {
      flushGroup();
      startGroup(cue);
      continue;
    }

    text = mergedText;
    groupEnd = Math.max(groupEnd, cue.end);
  }
  flushGroup();
  return result;
}

function toMilliseconds(seconds: number): number {
  return Math.round(seconds * 1000);
}

// 缩写（Dr.、U.S.、No.）后的句号不作为句子边界；汉字句末标点后即使没有空格也断句
const SENTENCE_BOUNDARY_RE =
  /(?<!\b[A-Za-z]{1,2}[.!?])(?<=[.!?。！？…]["'”’」』）)\]]{0,3})(?:\s+(?=[A-Z0-9"'“‘「『（(\u3040-\u30ff\u3400-\u9fff])|(?=[\u3040-\u30ff\u3400-\u9fff「『（]))/g;

/** 单条字幕超过长度上限时按句子拆开，并按文字量比例分配时长 */
function splitOversizeCues(cues: SubtitleCue[], maxChars: number): SubtitleCue[] {
  const result: SubtitleCue[] = [];
  for (const cue of cues) {
    const size = measureSubtitleText(cue.text);
    if (size <= maxChars || !(cue.end > cue.start)) {
      result.push(cue);
      continue;
    }

    const sentences = cue.text
      .split(SENTENCE_BOUNDARY_RE)
      .map((sentence) => sentence.trim())
      .filter(Boolean);
    if (sentences.length < 2) {
      result.push(cue);
      continue;
    }

    // 贪心打包：在不超过长度上限的前提下尽量多放句子（长度按拼接后的实际文本度量）
    const chunks: Array<{ text: string; size: number }> = [];
    for (const sentence of sentences) {
      const lastChunk = chunks[chunks.length - 1];
      const joined = lastChunk ? joinSubtitleText(lastChunk.text, sentence) : sentence;
      if (lastChunk && measureSubtitleText(joined) <= maxChars) {
        lastChunk.text = joined;
        lastChunk.size = measureSubtitleText(joined);
      } else {
        chunks.push({ text: sentence, size: measureSubtitleText(sentence) });
      }
    }
    if (chunks.length < 2) {
      result.push(cue);
      continue;
    }

    const totalSize = chunks.reduce((sum, chunk) => sum + chunk.size, 0) || 1;
    const duration = cue.end - cue.start;
    let offset = 0;
    for (const chunk of chunks) {
      const chunkDuration = (duration * chunk.size) / totalSize;
      result.push({ start: cue.start + offset, end: cue.start + offset + chunkDuration, text: chunk.text });
      offset += chunkDuration;
    }
  }
  return result;
}

/**
 * 收尾：保证按时间排序、互不重叠且每条都有正时长。
 * - 同时出现的多条字幕并成一条，而不是互相裁成零时长
 * - 前一条的结束时间越过后一条起点时裁到后一条起点（修正重叠时间戳）
 */
function finalizeCues(cues: SubtitleCue[]): SubtitleCue[] {
  const result: SubtitleCue[] = [];
  for (const cue of cues) {
    const previous = result[result.length - 1];
    if (previous && cue.start <= previous.start + SAME_START_TOLERANCE_SEC) {
      previous.text = mergeRedundantText(previous.text, cue.text) ?? joinSubtitleText(previous.text, cue.text);
      previous.end = Math.max(previous.end, cue.end);
      continue;
    }
    if (previous && previous.end > cue.start) previous.end = cue.start;
    result.push({ ...cue });
  }

  for (let index = 0; index < result.length; index += 1) {
    const cue = result[index]!;
    const next = result[index + 1];
    if (!(cue.end > cue.start)) {
      cue.end = Math.min(cue.start + DEFAULT_CUE_DURATION_SEC, next ? next.start : Infinity);
    }
  }
  return result.filter((cue) => cue.text.trim() && cue.end > cue.start);
}

/** 是否按词 / 短语切成大量碎片（人工字幕也可能带逐词时间轴，需要同样合并） */
export function isFragmentedSubtitleTrack(cues: readonly SubtitleCue[]): boolean {
  const sample = cues.filter((cue) => cue.text.trim()).slice(0, 400);
  if (sample.length < 8) return false;
  let shortCount = 0;
  for (const cue of sample) {
    const words = splitWords(cue.text).length;
    const size = measureSubtitleText(cue.text);
    if ((words <= 2 && size < 16) || size < 8) shortCount += 1;
  }
  return shortCount / sample.length >= 0.6;
}

/**
 * 把原始碎片归一化为可直接展示的字幕：清洗 → 合并 / 去重 → 超长拆分 → 重叠修正。
 * 输出按开始时间升序、互不重叠
 */
export function normalizeSubtitleCues(
  rawCues: readonly SubtitleCue[],
  options: SubtitleNormalizeOptions,
): SubtitleCue[] {
  const cleaned: SubtitleCue[] = [];
  for (const raw of rawCues) {
    if (!Number.isFinite(raw.start) || raw.start < 0) continue;
    const text = cleanSubtitleText(raw.text, { dropSoundEffects: options.dropSoundEffects });
    if (!text) continue;
    cleaned.push({ start: raw.start, end: Number.isFinite(raw.end) ? raw.end : raw.start, text });
  }
  if (cleaned.length === 0) return [];
  cleaned.sort((a, b) => a.start - b.start || a.end - b.end);

  const mergeOptions = { ...DEFAULT_SUBTITLE_MERGE_OPTIONS, ...options.merge };
  const merged = options.mergeFragments
    ? mergeFragmentsIntoSentences(cleaned, mergeOptions)
    : collapseRedundantOverlaps(cleaned);
  return finalizeCues(splitOversizeCues(merged, mergeOptions.maxChars));
}
