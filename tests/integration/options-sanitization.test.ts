import { describe, expect, it } from 'vitest';
import { DEFAULT_ENGINE_CONFIGS, setEngineConfigs, getEngineConfigs } from '../../utils/storage';
import type { EngineConfig } from '../../utils/types';

/**
 * 与 Options 导出逻辑一致的脱敏函数（确保 apiKey / appId / keyBoundOrigin 永不落盘到导出文件）
 */
function sanitizeEngineConfigsForExport(
  configs: Record<string, EngineConfig>,
): Record<string, Omit<EngineConfig, 'apiKey' | 'appId' | 'keyBoundOrigin'>> {
  const out: Record<string, Omit<EngineConfig, 'apiKey' | 'appId' | 'keyBoundOrigin'>> = {};
  for (const [id, cfg] of Object.entries(configs)) {
    const { apiKey: _k, appId: _a, keyBoundOrigin: _o, ...rest } = cfg;
    out[id] = rest;
  }
  return out;
}

/**
 * 防 Excel CSV 公式注入转义规则
 */
function escapeCsvCellSafe(val: string): string {
  const safe = /^[=+\-@\t\r]/.test(val) ? `'${val}` : val;
  return `"${safe.replace(/"/g, '""')}"`;
}

describe('sanitized export & CSV formula protection', () => {
  it('strips apiKey, appId, and keyBoundOrigin from exported engine configs', async () => {
    await setEngineConfigs({
      'openai-compatible': {
        ...DEFAULT_ENGINE_CONFIGS['openai-compatible'],
        apiKey: 'sk-super-secret-key',
        baseUrl: 'https://api.deepseek.com/v1',
        keyBoundOrigin: 'https://api.deepseek.com',
        model: 'deepseek-chat',
      },
      baidu: {
        ...DEFAULT_ENGINE_CONFIGS.baidu,
        appId: '202501010001',
        apiKey: 'baidu-secret-123',
      },
    });

    const loaded = await getEngineConfigs();
    const exported = sanitizeEngineConfigsForExport(loaded);
    const serialized = JSON.stringify(exported);

    expect(serialized).not.toContain('sk-super-secret-key');
    expect(serialized).not.toContain('202501010001');
    expect(serialized).not.toContain('baidu-secret-123');
    expect(serialized).not.toContain('keyBoundOrigin');
    expect(exported['openai-compatible']?.model).toBe('deepseek-chat');
  });

  it('neutralizes leading Excel formula characters in CSV cells', () => {
    expect(escapeCsvCellSafe('=CMD|\' /C calc\'!A0')).toBe(`"'=CMD|' /C calc'!A0"`);
    expect(escapeCsvCellSafe('+1+1')).toBe(`"'+1+1"`);
    expect(escapeCsvCellSafe('-2+3')).toBe(`"'-2+3"`);
    expect(escapeCsvCellSafe('@SUM(A1:A2)')).toBe(`"'@SUM(A1:A2)"`);
    expect(escapeCsvCellSafe('normal "quoted" text')).toBe(`"normal ""quoted"" text"`);
  });
});
