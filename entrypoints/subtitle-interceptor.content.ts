/**
 * 视频字幕拦截器入口（MAIN World，document_start）
 *
 * 必须跑在页面主世界并早于页面脚本执行，才能代理到播放器自己发出的
 * /api/timedtext 与 /youtubei/v1/player 请求。本入口只负责安装拦截器，
 * 全部逻辑在 content/subtitle/interceptor.ts。
 *
 * 限制：主世界脚本受页面 CSP 约束，不能分包，也不能引用 wxt/browser 或任何 chrome.* API。
 * 这里不申请任何新权限，也不新增 host_permissions。
 */

import { installSubtitleInterceptor } from './content/subtitle/interceptor';
import { YOUTUBE_HOST_MATCH_PATTERNS } from './content/subtitle/youtube-tracks';

export default defineContentScript({
  matches: YOUTUBE_HOST_MATCH_PATTERNS,
  world: 'MAIN',
  runAt: 'document_start',

  main() {
    installSubtitleInterceptor();
  },
});
