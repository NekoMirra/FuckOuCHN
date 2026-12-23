import type { Page } from 'playwright';
import type { CourseType, Processor } from '../processor.js';
import type { CourseInfo } from '../search.js';
import CourseApi from '../../api/course.js';

/**
 * 仅通过「标记活动已读」接口完成的通用处理器。
 * 覆盖调查问卷、词汇表、教学反馈、第三方教材与各类直播活动：
 * 站点把已读计入完成度时接口即足，接口未生效时明确失败，不伪装完成。
 */
export default class ApiActivityProc implements Processor {
  name: CourseType = 'unknown';
  requiresPage = false;

  async apiExec(info: CourseInfo): Promise<boolean> {
    // 2026-12-22 实测：activities-read 带 {completeness:'full'} 后，词汇表记录从 part 变为 full
    return await CourseApi.completeActivityByApi(info, { completeness: 'full' });
  }

  async exec(_page: Page): Promise<void> {
    throw new Error('该活动类型仅支持接口标记已读，接口未生效');
  }
}
