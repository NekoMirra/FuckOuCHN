import type { Page } from 'playwright';
import type { Processor } from '../processor.js';
import type { CourseInfo, CourseType } from '../search.js';
import CourseApi from '../../api/course.js';
import * as ForumApi from '../../api/forum.js';

export default class ForumProc implements Processor {
  name: CourseType = 'forum';

  async condition(_info: CourseInfo) {
    // 是否已完成交给 apiExec 查主贴判定：part 状态仍需区分「已发过」与「未发过」
    return true;
  }

  /**
   * 讨论活动全走接口：先查讨论区主贴，已有主贴即视为完成；
   * 没有主贴才发布一条，避免站点「内容重复」拒绝。
   */
  async apiExec(info: CourseInfo): Promise<boolean> {
    const categoryId = await ForumApi.getCategoryId(info.activityId);
    if (!categoryId) return false;

    const topics = await ForumApi.listTopics(categoryId);
    if (topics.length > 0) {
      console.log(`💬 讨论区已有 ${topics.length} 个主贴，判定已完成`);
      // 站点对讨论活动的完成记录只认显式 completeness=full，空 body 会停在 part
      await CourseApi.markActivityRead(info.activityId, { completeness: 'full' });
      return true;
    }

    const ok = await ForumApi.createTopic(
      categoryId,
      '学习交流与体会',
      '通过本节课程的学习，对核心知识点有了更清晰的理解，收获颇丰。',
    );
    if (!ok) return false;

    console.log('✅ 已通过接口发布讨论主题');
    await CourseApi.markActivityRead(info.activityId, { completeness: 'full' });
    return true;
  }

  async exec(page: Page) {
    const topic = page.locator('.forum-topic-detail').first();

    let title = '学习交流与体会';
    let content = '通过本节课程的学习，对核心知识点有了更清晰的理解，收获颇丰。';

    const hasTopic = await topic
      .waitFor({ state: 'visible', timeout: 10000 })
      .then(() => true)
      .catch(() => false);

    if (hasTopic) {
      const titleText = (
        await topic
          .locator('.topic-title')
          .first()
          .textContent({ timeout: 3000 })
          .catch(() => '')
      )?.trim();
      const contentText = (
        await topic
          .locator('.topic-content')
          .first()
          .textContent({ timeout: 3000 })
          .catch(() => '')
      )?.trim();

      if (titleText) title = titleText;
      if (contentText) content = contentText;
    }

    const publishBtn = page.getByText(/发表帖子|发表主题|发帖/).first();
    const canPublish = await publishBtn
      .waitFor({ state: 'visible', timeout: 8000 })
      .then(() => true)
      .catch(() => false);

    if (!canPublish) {
      console.warn('ForumProc: 未找到发表帖子按钮，跳过');
      return;
    }

    await publishBtn.click();

    const form = page.locator('.topic-form-section, #add-topic-popup').first();
    await form.waitFor({ state: 'visible', timeout: 8000 });

    const titleInput = form.locator('input[name="title"], input[type="text"]').first();
    await titleInput.waitFor({ state: 'visible', timeout: 5000 });
    await titleInput.fill(title);

    // 兼容旧版 Simditor 富文本编辑器与新版 textarea / contenteditable 编辑器
    const contentInput = form
      .locator('.simditor-body > p, .simditor-body, [contenteditable="true"], textarea')
      .first();
    await contentInput.waitFor({ state: 'visible', timeout: 5000 });
    await contentInput.click();
    await contentInput.fill(content).catch(async () => {
      await contentInput.evaluate((el, text) => {
        if ('value' in el) {
          (el as HTMLTextAreaElement).value = text;
          el.dispatchEvent(new Event('input', { bubbles: true }));
        } else {
          el.textContent = text;
          el.dispatchEvent(new Event('input', { bubbles: true }));
        }
      }, content);
    });

    const saveBtn = page
      .locator('#add-topic-popup .form-buttons, .topic-form-section')
      .getByRole('button', { name: /保存|提交|发表/ })
      .first();

    // 等待发帖请求完成或弹窗关闭，避免立刻跳转导致 POST 被中止
    const respPromise = page
      .waitForResponse(
        (res) =>
          res.request().method() === 'POST' &&
          /topic|forum|post/i.test(res.url()),
        { timeout: 10000 },
      )
      .catch(() => null);

    await saveBtn.click();
    await respPromise;
    await page
      .locator('#add-topic-popup')
      .waitFor({ state: 'hidden', timeout: 5000 })
      .catch(() => void 0);

    console.log('✅ 论坛发帖完成');
  }
}
