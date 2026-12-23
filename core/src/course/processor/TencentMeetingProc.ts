import type { Page } from 'playwright';

import type { CourseType, Processor } from '../processor.js';
import type { CourseInfo } from '../search.js';
import CourseApi from '../../api/course.js';

/**
 * 直播课活动：回放不可用，站点按观看/参与状态计完成度，
 * 因此只用「标记已读」接口完成；接口未生效时记失败，不假装完成。
 */
export default class TencentMeetingProc implements Processor {
  name: CourseType = 'tencent_meeting';
  requiresPage = false;

  async apiExec(info: CourseInfo): Promise<boolean> {
    return await CourseApi.completeActivityByApi(info);
  }

  async exec(_page: Page): Promise<void> {
    throw new Error('直播课无法通过回放完成，标记已读接口未生效');
  }
}
