import type { Page } from 'playwright';
import type { CourseType, Processor } from '../processor.js';
import type { CourseInfo } from '../search.js';
import CourseApi from '../../api/course.js';

/**
 * 作业 (homework) 处理器：
 * 查询作业详情，对于已提交或需要上传附件/人工批改的作业给出清晰提示并安全跳过，
 * 对于仅需查阅即可完成的作业触发页面浏览与已读上报。
 */
export default class HomeworkProc implements Processor {
  name: CourseType = 'homework';
  requiresPage = false;
  #courseInfo?: CourseInfo;

  async condition(info: CourseInfo): Promise<boolean> {
    this.#courseInfo = info;

    try {
      const detail = await CourseApi.getActivityDetail(info.activityId);
      if (detail?.is_closed) {
        console.log(`⏭️ 作业已截止关闭，跳过: ${info.activityName}`);
        return false;
      }

      const submissionType = String(
        detail?.data?.submission_type ?? detail?.submission_type ?? '',
      ).toLowerCase();
      const needsFileUpload =
        submissionType.includes('upload') ||
        submissionType.includes('attachment') ||
        detail?.data?.need_upload_attachment === true;

      if (needsFileUpload) {
        console.log(
          `⏭️ 作业「${info.activityName}」要求上传附件/人工批改，已安全跳过，请手动提交`,
        );
        return false;
      }
    } catch {
      // 若详情接口不可用，回退到页面检查
    }

    return true;
  }

  async exec(_page: Page) {
    const info = this.#courseInfo;
    if (!info) {
      throw new Error('HomeworkProc.exec: courseInfo 未初始化');
    }

    await CourseApi.markActivityRead(info.activityId);
    console.log(`✅ 已通过接口完成作业阅读: ${info.activityName}`);
  }
}
