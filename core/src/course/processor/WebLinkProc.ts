import type { Page } from 'playwright';
import type { CourseType, Processor } from '../processor.js';
import type { CourseInfo } from '../search.js';
import CourseApi from '../../api/course.js';
import { RiskControlError } from '../../api/axiosInstance.js';
import { extractActivityIdsFromUrl } from '../../utils.js';

export default class WebLinkProc implements Processor {
  name: CourseType = 'web_link';

  async apiExec(info: CourseInfo): Promise<boolean> {
    return await CourseApi.completeActivityByApi(info);
  }

  async exec(page: Page) {
    // 兼容多种线上链接按钮形态（观看回放、打开链接、立即访问、外链 a[target="_blank"]）
    const linkBtn = page
      .getByText(/观看回放|打开链接|立即访问|访问链接/)
      .or(page.locator('.activity-web-link a[href], .web-link-activity a[href]'))
      .first();

    const visible = await linkBtn
      .waitFor({ state: 'visible', timeout: 2500 })
      .then(() => true)
      .catch(() => false);

    if (visible) {
      try {
        // 监听可能弹出的新标签页并及时关闭，避免 Electron/Chromium 标签页泄漏
        const popupPromise = page
          .context()
          .waitForEvent('page', { timeout: 2000 })
          .catch(() => null);

        await linkBtn.click({ timeout: 2000, force: true });
        const popup = await popupPromise;
        if (popup && popup !== page) {
          await popup.waitForLoadState('domcontentloaded', { timeout: 5000 }).catch(() => void 0);
          await popup.close().catch(() => void 0);
        } else {
          await page.waitForTimeout(600);
        }
      } catch (e) {
        console.log('⚠️ 线上链接点击失败，将尝试通过 API 标记已读:', (e as Error).message);
      }
    } else {
      console.log('ℹ️ 页面未找到可见的跳转按钮，尝试通过 API 标记线上链接已读');
    }

    // 无论按钮是否可见，均尝试上报已读状态以确保完成度更新
    const { activityId } = extractActivityIdsFromUrl(page.url());
    if (activityId) {
      try {
        await CourseApi.markActivityRead(activityId);
      } catch (err) {
        if (err instanceof RiskControlError) throw err;
        try {
          await CourseApi.activitiesRead('web_link', activityId);
        } catch (fallbackErr) {
          if (fallbackErr instanceof RiskControlError) throw fallbackErr;
        }
      }
    }
  }
}
