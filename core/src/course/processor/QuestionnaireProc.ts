import type { Page } from 'playwright';
import type { CourseType, Processor } from '../processor.js';
import type { CourseInfo } from '../search.js';
import CourseApi from '../../api/course.js';

/**
 * 调查问卷处理器：站点的完成条件是「提交问卷」，已读上报不会置为完成。
 * 全程走接口：取题目实例 → 按题型作答 → 提交 → 回读 is_submitted。
 */
export default class QuestionnaireProc implements Processor {
  name: CourseType = 'questionnaire';
  requiresPage = false;

  async apiExec(info: CourseInfo): Promise<boolean> {
    return await CourseApi.completeQuestionnaireByApi({ activityId: info.activityId });
  }

  async exec(_page: Page): Promise<void> {
    throw new Error('调查问卷通过接口提交完成，不支持页面路径');
  }
}
