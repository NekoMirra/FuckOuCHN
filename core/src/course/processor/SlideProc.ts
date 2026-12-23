import type { Page } from 'playwright';
import type { CourseType } from '../processor.js';
import OnlineVideoProc from './OnlineVideoProc.js';
import CourseApi from '../../api/course.js';
import { RiskControlError } from '../../api/axiosInstance.js';
import { extractActivityIdsFromUrl } from '../../utils.js';

/**
 * 微课 (slide) 处理器：
 * 1. 若包含音视频元素（含 iframe 内嵌播放器），直接复用 OnlineVideoProc 倍速播放。
 * 2. 若为纯课件/图文幻灯片微课，自动滚动浏览并上报已读状态。
 */
export default class SlideProc extends OnlineVideoProc {
  override name: CourseType = 'slide';

  override async exec(page: Page) {
    const hasMedia = await this.hasPlayableMedia(page);
    if (hasMedia) {
      await super.exec(page);
      return;
    }

    // 纯图文/PPT 微课：滚动浏览并尝试翻页
    await page
      .evaluate(() => {
        const container =
          document.querySelector<HTMLElement>(
            '.full-screen-mode-content, .slide-content, .activity-content-box, main',
          ) ?? document.scrollingElement;
        if (container) {
          container.scrollTo({ top: container.scrollHeight, behavior: 'smooth' });
        }
      })
      .catch(() => void 0);

    await page.waitForTimeout(800);

    const { activityId } = extractActivityIdsFromUrl(page.url());
    if (activityId) {
      try {
        await CourseApi.markActivityRead(activityId);
      } catch (err) {
        if (err instanceof RiskControlError) throw err;
        try {
          await CourseApi.activitiesRead('slide', activityId);
        } catch (fallbackErr) {
          if (fallbackErr instanceof RiskControlError) throw fallbackErr;
        }
      }
    }

    console.log('✅ 微课(slide)浏览完成');
  }
}
