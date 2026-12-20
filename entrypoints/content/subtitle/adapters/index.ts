/**
 * 视频字幕站点适配器注册表
 *
 * 新增站点（B站 / Netflix / 通用 HTML5 <video>）时实现 ISubtitleAdapter 并登记到这里即可，
 * 控制器不感知具体站点。
 */

import type { ISubtitleAdapter } from '../types';
import { youtubeSubtitleAdapter } from './youtube';

const SUBTITLE_ADAPTERS: readonly ISubtitleAdapter[] = [youtubeSubtitleAdapter];

/** 找到负责当前页面的字幕适配器；非视频站点返回 null */
export function getSubtitleAdapter(url: URL): ISubtitleAdapter | null {
  for (const adapter of SUBTITLE_ADAPTERS) {
    try {
      if (adapter.matches(url)) return adapter;
    } catch {
      // 单个适配器异常不影响其他站点的匹配
    }
  }
  return null;
}
