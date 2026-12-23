import type { Page } from 'playwright';
import ProgressBar from 'progress';
import type { CourseType, Processor } from '../processor.js';
import type { CourseInfo } from '../search.js';
import { waitForSPALoaded } from '../../utils.js';
import CourseApi from '../../api/course.js';
import Config from '../../config.js';

export default class PageProc implements Processor {
  name: CourseType = 'page';

  async apiExec(info: CourseInfo): Promise<boolean> {
    return await CourseApi.completeActivityByApi(info);
  }

  async exec(page: Page) {
    // 先尝试检测视频，不依赖 full-screen-mode-content
    const hasVideo = await this.detectAndPlayVideo(page);
    if (hasVideo) {
      console.log('📺 页面包含视频，已按倍速播放完成');
      return;
    }

    // 没有视频，尝试按 PDF/阅读逻辑处理
    const rightScreen = page.locator('div.full-screen-mode-content');

    try {
      await rightScreen.waitFor({ state: 'visible', timeout: 10000 });
    } catch {
      console.warn('PageProc: 未找到可处理的内容，跳过');
      return;
    }

    let scrollH = await rightScreen.evaluate((element) => {
      element.scrollTo({
        left: 0,
        top: element.scrollHeight,
        behavior: 'smooth',
      });
      return element.scrollHeight;
    });

    console.log(`scroll to ${scrollH}`);

    // 仅在确实存在 #previewContentInIframe 时才等待并滚动，避免普通文本页白等 7 秒
    const iframeCount = await page.locator('#previewContentInIframe').count();
    if (iframeCount === 0) return;

    await waitForSPALoaded(page, 5000);

    const iframeHtml = page
      .frameLocator('#previewContentInIframe')
      .locator('html');
    try {
      await iframeHtml.waitFor({ state: 'visible', timeout: 3000 });
    } catch {
      return;
    }

    scrollH = await iframeHtml.evaluate((element) => {
      element.scrollTo({
        left: 0,
        top: element.scrollHeight,
        behavior: 'smooth',
      });
      return element.scrollHeight;
    });

    console.log(`scroll to ${scrollH}`);
  }

  /**
   * 检测页面是否有视频，如果有则按倍速播放完成
   */
  private async detectAndPlayVideo(page: Page): Promise<boolean> {
    const videoCount = await page.locator('video').count();
    let iframeVideoCount = 0;

    if (videoCount === 0 && (await page.locator('#previewContentInIframe').count()) > 0) {
      try {
        iframeVideoCount = await page
          .frameLocator('#previewContentInIframe')
          .locator('video')
          .count();
      } catch {
        // iframe 不存在或跨域不可访问
      }
    }

    if (videoCount === 0 && iframeVideoCount === 0) {
      return false;
    }

    console.log(
      `🎬 检测到视频元素 (主页面: ${videoCount}, iframe: ${iframeVideoCount})`,
    );

    const videoLocator =
      iframeVideoCount > 0
        ? page.frameLocator('#previewContentInIframe').locator('video').first()
        : page.locator('video').first();

    try {
      await videoLocator.waitFor({ state: 'visible', timeout: 10000 });
    } catch {
      console.warn('⚠️ 视频元素不可见，跳过');
      return false;
    }

    const playRate = Config.playRate;
    console.log(`⚡ 设置播放倍速: ${playRate}x`);

    // 合并设置倍速、播放和读取时长为单次 evaluate，减少 CDP 往返
    const duration = await videoLocator.evaluate((video, rate) => {
      const v = video as HTMLVideoElement;
      v.playbackRate = rate;
      v.muted = true;
      v.play().catch(() => void 0);
      return Number.isFinite(v.duration) ? v.duration : 0;
    }, playRate);

    if (!duration || duration <= 0) {
      console.warn('⚠️ 无法获取视频时长，等待固定时间');
      await page.waitForTimeout(5000);
      return true;
    }

    const totalSeconds = Math.ceil(duration);
    const progress = new ProgressBar('🎬 播放中 [:bar] :percent :current/:total秒', {
      head: '>',
      incomplete: ' ',
      total: totalSeconds,
      width: 30,
      clear: true,
    });

    // 单一非重叠轮询循环（修复原先 locator.evaluate({ timeout: 0 }) 参数位错误导致 30s 提前超时 & 定时器重复轮询）
    const maxWaitMs = Math.max(
      60000,
      Math.ceil((duration / Math.max(1, playRate)) * 1000 * 3) + 30000,
    );
    const startedAt = Date.now();
    let lastTime = 0;

    try {
      while (Date.now() - startedAt < maxWaitMs) {
        const snap = await videoLocator
          .evaluate((video) => {
            const v = video as HTMLVideoElement;
            return {
              cur: Number.isFinite(v.currentTime) ? v.currentTime : 0,
              dur: Number.isFinite(v.duration) ? v.duration : 0,
              ended: !!v.ended,
            };
          })
          .catch(() => null);

        if (!snap) break;

        const curSec = Math.floor(snap.cur);
        if (curSec > lastTime) {
          progress.tick(curSec - lastTime);
          lastTime = curSec;
        }

        if (snap.ended || (snap.dur > 0 && snap.cur >= snap.dur - 0.5)) {
          break;
        }

        await page.waitForTimeout(1000);
      }
    } finally {
      progress.terminate();
    }

    return true;
  }
}
