import type { Page } from 'playwright';
import type { CourseType, Processor } from '../processor.js';
import type { CourseInfo } from '../search.js';
import CourseApi from '../../api/course.js';
import { RiskControlError } from '../../api/axiosInstance.js';
import { extractActivityIdsFromUrl } from '../../utils.js';

export default class Material implements Processor {
  name: CourseType = 'material';

  async apiExec(info: CourseInfo): Promise<boolean> {
    return await CourseApi.completeActivityByApi(info);
  }

  /**
   * 自动滚动 PDF/页面内容到底部（合并多容器检测，减少无效往返与固定等待）
   */
  private async scrollToBottom(page: Page) {
    let scrolled = false;

    if ((await page.locator('#file-previewer iframe').count()) > 0) {
      try {
        const iframeBody = page
          .frameLocator('#file-previewer iframe')
          .locator('body, html')
          .first();
        await iframeBody.evaluate((el) => {
          el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
        });
        scrolled = true;
      } catch {
        // iframe 不可访问或跨域
      }
    }

    const containerScrolled = await page
      .evaluate(() => {
        const selectors = [
          '#file-previewer .content',
          '#file-previewer .pdf-viewer',
          '#file-previewer .viewer-container',
          '#file-previewer [class*="scroll"]',
        ];
        let didScroll = false;
        for (const sel of selectors) {
          const el = document.querySelector<HTMLElement>(sel);
          if (el && el.scrollHeight > el.clientHeight) {
            el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
            didScroll = true;
          }
        }
        return didScroll;
      })
      .catch(() => false);

    if (scrolled || containerScrolled) {
      await page.waitForTimeout(400);
    }
  }

  async exec(page: Page) {
    const found = await page
      .waitForSelector('div.activity-material, .attachment-row', {
        state: 'visible',
        timeout: 10000,
      })
      .then(() => true)
      .catch(() => false);

    const pdfs = found
      ? await page
        .locator(
          '.activity-material a:has-text("查看"), .activity-material a:has-text("预览"), .attachment-row a:has-text("查看")',
        )
        .all()
      : [];

    console.log(`发现 ${pdfs.length} 个可预览资料`);

    const previewer = page.locator('#file-previewer');
    const closeBtn = page.locator('#file-previewer .header > a.close');

    let consecutiveFailures = 0;

    for (let i = 0; i < pdfs.length; i++) {
      const pdf = pdfs[i];
      try {
        if (i > 0) {
          await previewer.waitFor({ state: 'hidden', timeout: 2000 }).catch(() => void 0);
        }

        await pdf.click({ timeout: 5000 });
        await previewer.waitFor({ state: 'visible', timeout: 10000 });

        await page.waitForTimeout(500);
        await this.scrollToBottom(page);
        console.log(`  📜 已滚动 PDF ${i + 1}/${pdfs.length} 到底部`);

        await closeBtn.click({ timeout: 5000 });
        await previewer.waitFor({ state: 'hidden', timeout: 5000 });

        console.log(`  ✅ 查看 PDF ${i + 1}/${pdfs.length}`);
        consecutiveFailures = 0;
      } catch (e) {
        consecutiveFailures += 1;
        console.warn(
          `  ⚠️ PDF ${i + 1} 处理失败（连续 ${consecutiveFailures} 次），尝试关闭弹窗继续: ${String(e).slice(0, 100)}`,
        );
        await closeBtn.click({ timeout: 2000, force: true }).catch(() => void 0);
        await previewer.waitFor({ state: 'hidden', timeout: 3000 }).catch(() => void 0);

        if (await previewer.isVisible().catch(() => false)) {
          await page.keyboard.press('Escape').catch(() => void 0);
          await page.waitForTimeout(300);
        }

        if (await previewer.isVisible().catch(() => false)) {
          console.warn(`  🔄 弹窗无法关闭，强制重载页面...`);
          await page.reload({ timeout: 60000, waitUntil: 'domcontentloaded' }).catch(() => {
            console.error(`  ❌ 页面重载失败`);
          });
          await page.waitForTimeout(1000);
          break;
        }

        if (consecutiveFailures >= 3) {
          console.warn('  ⏭️ 连续 3 次失败，跳过剩余资料，改由接口上报已读');
          break;
        }
      }
    }

    // 兜底：资料无法在线预览或连续处理失败时，通过 API 触发已读上报
    if (pdfs.length === 0 || consecutiveFailures > 0) {
      const { activityId } = extractActivityIdsFromUrl(page.url());
      if (activityId) {
        try {
          await CourseApi.markActivityRead(activityId);
        } catch (err) {
          if (err instanceof RiskControlError) throw err;
          try {
            await CourseApi.activitiesRead('material', activityId);
          } catch (fallbackErr) {
            if (fallbackErr instanceof RiskControlError) throw fallbackErr;
          }
        }
      }
    }
  }
}
