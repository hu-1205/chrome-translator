import { describe, expect, it, vi } from 'vitest';
import {
  CURRENT_SCHEMA_VERSION,
  DEFAULT_SYNC_STORAGE,
  addVocabularyEntry,
  buildCacheKey,
  clearTranslationCache,
  clearVocabulary,
  deepMerge,
  getCachedTranslation,
  getCachedTranslationsBatch,
  getEngineConfigs,
  getRateLimitUntil,
  getSyncSettings,
  getTabState,
  getTranslationCacheStats,
  getUsageStats,
  getVocabulary,
  hasVocabularyEntry,
  normalizeSubtitleDisplayMode,
  recordUsageStats,
  removeVocabularyEntry,
  resetUsageStats,
  setCacheSettings,
  setCachedTranslation,
  setCachedTranslationsBatch,
  setEngineConfigs,
  setRateLimitUntil,
  setSyncSettings,
  setTabState,
} from '../../utils/storage';
import { chromeMock } from '../setup/chrome-mock';

describe('utils/storage', () => {
  describe('deepMerge & schema migration', () => {
    it('merges defaults recursively and overwrites arrays cleanly', () => {
      const defaults = { a: 1, nested: { x: true, y: 'hi' }, list: ['a', 'b'] };
      const merged = deepMerge(defaults, { nested: { y: 'ok' }, list: ['c'] });
      expect(merged).toEqual({ a: 1, nested: { x: true, y: 'ok' }, list: ['c'] });
    });

    it('blocks prototype pollution keys (__proto__, constructor, prototype)', () => {
      const payload = JSON.parse('{"__proto__":{"polluted":true},"a":2}');
      const merged = deepMerge({ a: 1 }, payload);
      expect(merged.a).toBe(2);
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    });

    it('migrates v1 sync settings by stripping nav from skipTags and bumping schemaVersion', async () => {
      chromeMock.areas.sync.store = {
        schemaVersion: 1,
        pageTranslate: {
          ...DEFAULT_SYNC_STORAGE.pageTranslate,
          skipTags: ['code', 'nav', 'pre'],
        },
      };
      const settings = await getSyncSettings();
      expect(settings.schemaVersion).toBe(CURRENT_SCHEMA_VERSION);
      expect(settings.pageTranslate.skipTags).toEqual(['code', 'pre']);
    });

    it('serializes concurrent setSyncSettings calls without losing patches', async () => {
      await Promise.all([
        setSyncSettings({ general: { targetLang: 'en' } }),
        setSyncSettings({ general: { theme: 'cyber' } }),
        setSyncSettings({ selection: { showTTS: false } }),
      ]);
      const latest = await getSyncSettings();
      expect(latest.general.targetLang).toBe('en');
      expect(latest.general.theme).toBe('cyber');
      expect(latest.selection.showTTS).toBe(false);
    });

    it('serializes concurrent setEngineConfigs calls', async () => {
      await Promise.all([
        setEngineConfigs({ 'openai-compatible': { model: 'deepseek-chat' } }),
        setEngineConfigs({ baidu: { appId: '12345' } }),
      ]);
      const configs = await getEngineConfigs();
      expect(configs['openai-compatible'].model).toBe('deepseek-chat');
      expect(configs.baidu.appId).toBe('12345');
    });
  });

  describe('videoSubtitle · 视频字幕展示模式（v3 新增）', () => {
    it('默认双语；存量配置缺少这一段或值不合法时回退默认，合法值原样保留', async () => {
      expect(CURRENT_SCHEMA_VERSION).toBe(3);
      expect(DEFAULT_SYNC_STORAGE.videoSubtitle).toEqual({ displayMode: 'bilingual' });

      // v2 时代的存量配置：没有 videoSubtitle 这一段
      chromeMock.areas.sync.store = {
        schemaVersion: 2,
        general: { ...DEFAULT_SYNC_STORAGE.general, theme: 'cyber' },
      };
      const legacy = await getSyncSettings();
      expect(legacy.videoSubtitle).toEqual({ displayMode: 'bilingual' });
      expect(legacy.schemaVersion).toBe(CURRENT_SCHEMA_VERSION);
      expect(legacy.general.theme).toBe('cyber');

      chromeMock.areas.sync.store = { ...legacy, videoSubtitle: { displayMode: 'side-by-side' } };
      expect((await getSyncSettings()).videoSubtitle).toEqual({ displayMode: 'bilingual' });

      for (const displayMode of ['translated', 'off'] as const) {
        chromeMock.areas.sync.store = { ...legacy, videoSubtitle: { displayMode } };
        expect((await getSyncSettings()).videoSubtitle).toEqual({ displayMode });
      }
    });

    it('normalizeSubtitleDisplayMode 只认双语 / 仅译文 / 关闭三个值', () => {
      expect(normalizeSubtitleDisplayMode('bilingual')).toBe('bilingual');
      expect(normalizeSubtitleDisplayMode('translated')).toBe('translated');
      expect(normalizeSubtitleDisplayMode('off')).toBe('off');
      for (const invalid of [undefined, null, '', 'BILINGUAL', 42, {}]) {
        expect(normalizeSubtitleDisplayMode(invalid)).toBe('bilingual');
      }
    });

    it('setSyncSettings 只改展示模式、不动其他设置，写入 sync 存储并通知 onChanged', async () => {
      await setSyncSettings({ general: { targetLang: 'en' } });
      const listener = vi.fn();
      chrome.storage.onChanged.addListener(listener);
      try {
        await setSyncSettings({ videoSubtitle: { displayMode: 'translated' } });
      } finally {
        chrome.storage.onChanged.removeListener(listener);
      }

      const stored = await getSyncSettings();
      expect(stored.videoSubtitle.displayMode).toBe('translated');
      expect(stored.general.targetLang).toBe('en');
      expect(chromeMock.areas.sync.set).toHaveBeenCalledWith(
        expect.objectContaining({ videoSubtitle: { displayMode: 'translated' } }),
      );
      // 其他标签页的播放器开关靠这个变化事件跟随
      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledWith(
        expect.objectContaining({
          videoSubtitle: { oldValue: { displayMode: 'bilingual' }, newValue: { displayMode: 'translated' } },
        }),
        'sync',
      );
    });
  });

  describe('translationCache (TTL + LRU + byte cap)', () => {
    it('isolates cache keys by engineId, targetLang, text, and contextFingerprint', () => {
      const k1 = buildCacheKey('openai-compatible', 'zh-CN', 'gift', 's:en|m:gpt-4o-mini');
      const k2 = buildCacheKey('openai-compatible', 'zh-CN', 'gift', 's:de|m:gpt-4o-mini');
      const k3 = buildCacheKey('baidu', 'zh-CN', 'gift', 's:en|m:gpt-4o-mini');
      expect(k1).not.toBe(k2);
      expect(k1).not.toBe(k3);
    });

    it('stores, retrieves in batch, and clears cached translations', async () => {
      await setCachedTranslationsBatch([
        { engineId: 'mock', targetLang: 'zh-CN', text: 'hello', translatedText: '你好' },
        { engineId: 'mock', targetLang: 'zh-CN', text: 'world', translatedText: '世界' },
      ]);

      const hit = await getCachedTranslation('mock', 'zh-CN', 'hello');
      expect(hit).toBe('你好');

      const batchHits = await getCachedTranslationsBatch('mock', 'zh-CN', [
        'hello',
        'world',
        'missing',
      ]);
      expect(batchHits.get('hello')).toBe('你好');
      expect(batchHits.get('world')).toBe('世界');
      expect(batchHits.has('missing')).toBe(false);

      const stats = await getTranslationCacheStats();
      expect(stats.entryCount).toBe(2);
      expect(stats.approxBytes).toBeGreaterThan(20);

      await clearTranslationCache();
      expect((await getTranslationCacheStats()).entryCount).toBe(0);
    });

    it('evicts expired TTL entries on read', async () => {
      await setCacheSettings({ enabled: true, ttlDays: 1, maxEntries: 100 });
      const nowSpy = vi.spyOn(Date, 'now');
      nowSpy.mockReturnValue(1_000_000);
      await setCachedTranslation('mock', 'zh-CN', 'old', '旧译文');

      // Advance by 2 days (> 1 day TTL)
      nowSpy.mockReturnValue(1_000_000 + 2 * 24 * 60 * 60 * 1000);
      const hit = await getCachedTranslation('mock', 'zh-CN', 'old');
      expect(hit).toBeNull();
      nowSpy.mockRestore();
    });

    it('evicts least-recently-used entries when exceeding maxEntries', async () => {
      await setCacheSettings({ enabled: true, ttlDays: 30, maxEntries: 10 });
      const baseNow = Date.now() - 60_000;
      const nowSpy = vi.spyOn(Date, 'now');
      for (let i = 0; i < 12; i += 1) {
        nowSpy.mockReturnValue(baseNow + i * 1000);
        await setCachedTranslation('mock', 'zh-CN', `text-${i}`, `译文-${i}`);
      }
      nowSpy.mockRestore();

      const stats = await getTranslationCacheStats();
      expect(stats.entryCount).toBe(10);
      // Oldest 2 entries evicted
      expect(await getCachedTranslation('mock', 'zh-CN', 'text-0')).toBeNull();
      expect(await getCachedTranslation('mock', 'zh-CN', 'text-1')).toBeNull();
      expect(await getCachedTranslation('mock', 'zh-CN', 'text-11')).toBe('译文-11');
    });
  });

  describe('vocabulary & usageStats & session state', () => {
    it('adds, deduplicates case-insensitively, removes, and clears vocabulary', async () => {
      await addVocabularyEntry({
        source: '  Debounce ',
        target: '防抖',
        sourceLang: 'en',
        targetLang: 'zh-CN',
      });
      await addVocabularyEntry({
        source: 'debounce',
        target: '防抖动',
        sourceLang: 'en',
        targetLang: 'zh-CN',
      });

      const list = await getVocabulary();
      expect(list).toHaveLength(1);
      expect(list[0]?.target).toBe('防抖动');
      expect(await hasVocabularyEntry('DEBOUNCE')).toBe(true);

      await removeVocabularyEntry({ source: 'Debounce' });
      expect(await getVocabulary()).toHaveLength(0);

      await addVocabularyEntry({
        source: 'Throttle',
        target: '节流',
        sourceLang: 'en',
        targetLang: 'zh-CN',
      });
      await clearVocabulary();
      expect(await getVocabulary()).toHaveLength(0);
    });

    it('accumulates usage stats and resets daily bucket cleanly', async () => {
      await recordUsageStats({
        requests: 2,
        promptTokens: 100,
        completionTokens: 50,
        totalTokens: 150,
        cachedPromptTokens: 40,
        localCacheHits: 3,
      });
      const stats = await getUsageStats();
      expect(stats.today.totalTokens).toBe(150);
      expect(stats.total.localCacheHits).toBe(3);

      const reset = await resetUsageStats();
      expect(reset.today.totalTokens).toBe(0);
      expect(reset.total.requests).toBe(0);
    });

    it('persists tabStates and rateLimitUntil in session storage', async () => {
      await setTabState(42, {
        isTranslated: true,
        displayMode: 'bilingual',
        targetLang: 'zh-CN',
        engineId: 'mock',
      });
      expect((await getTabState(42))?.isTranslated).toBe(true);

      await setTabState(42, null);
      expect(await getTabState(42)).toBeNull();

      const future = Date.now() + 30_000;
      await setRateLimitUntil('openai-compatible', future);
      expect(await getRateLimitUntil('openai-compatible')).toBe(future);

      await setRateLimitUntil('openai-compatible', Date.now() - 1000);
      expect(await getRateLimitUntil('openai-compatible')).toBe(0);
    });
  });
});
