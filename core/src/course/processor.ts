import type { Page } from 'playwright';
import type { CourseProgress, CourseInfo } from './search.js';
import Config from '../config.js';

import ApiActivityProc from './processor/ApiActivityProc.js';
import ClassroomProc from './processor/ClassroomProc.js';
import ExamProc from './processor/ExamProc.js';
import ForumProc from './processor/ForumProc.js';
import HomeworkProc from './processor/HomeworkProc.js';
import LessonProc from './processor/LessonProc.js';
import LessonReplayProc from './processor/LessonReplayProc.js';
import MaterialProc from './processor/MaterialProc.js';
import OnlineVideoProc from './processor/OnlineVideoProc.js';
import PageProc from './processor/PageProc.js';
import QuestionnaireProc from './processor/QuestionnaireProc.js';
import SlideProc from './processor/SlideProc.js';
import TencentMeetingProc from './processor/TencentMeetingProc.js';
import WebLinkProc from './processor/WebLinkProc.js';

const COURSE_TYPE = {
  web_link: '线上链接',
  material: '参考资料',
  homework: '作业',
  forum: '讨论',
  online_video: '音视频教材',
  slide: '微课',
  lesson: '录播教材',
  lesson_replay: '教室录播',
  exam: '测试',
  chatroom: 'iSlide 直播',
  classroom: '随堂测试',
  questionnaire: '调查问卷',
  page: '页面',
  scorm: '第三方教材',
  interaction: '互动教材',
  feedback: '教学反馈',
  virtual_classroom: 'Connect 直播',
  zoom: 'Zoom 直播',
  microsoft_teams_meeting: 'Teams 直播',
  webex_meeting: 'Webex 直播',
  welink: 'Welink',
  tencent_meeting: '课堂直播',
  classin: 'ClassIn 直播',
  live_record: '直播',
  select_student: '选人',
  race_answer: '抢答',
  number_rollcall: '数字点名',
  qr_rollcall: '二维码点名',
  dingtalk_meeting: '钉钉会议',
  virtual_experiment: '虚拟仿真实验',
  mix_task: '复合任务',
  vocabulary: '词汇表',
  unknown: '未知',
};

function getCourseType(key: CourseType) {
  return COURSE_TYPE[key];
}

function hasCourseType(key: string) {
  return key in COURSE_TYPE;
}

type StrategyFunc = (page: Page, progress: CourseProgress) => Promise<void>;

type CourseType = keyof typeof COURSE_TYPE;

interface Processor {
  name: CourseType;
  /**
   * 是否需要浏览器先导航到活动页面（默认 true）。
   * 纯 API 驱动的处理器（如 ExamProc/ClassroomProc）可设为 false，避免无意义的页面加载和 SPA 等待。
   */
  requiresPage?: boolean;
  /**
   * 执行条件回调，返回 false 时跳过执行。
   */
  condition?: (courseInfo: CourseInfo) => Promise<boolean>;
  /**
   * 纯接口执行入口：返回 true 表示活动已完成，跳过页面导航与 DOM 解析。
   */
  apiExec?: (courseInfo: CourseInfo) => Promise<boolean>;
  /**
   * 处理课程逻辑
   */
  exec: (page: Page) => Promise<void>;
}

type ProcessorCtor = new () => Processor;

// IMPORTANT:
// 必须「每次处理课程」都创建新实例，防止并发模式下实例内部状态（如 ExamProc.#courseInfo）相互覆盖。
const processorTable: Partial<Record<CourseType, ProcessorCtor>> = {};

function registerProcessor(ctor: ProcessorCtor, name: CourseType) {
  processorTable[name] = ctor;
}

function getProcessor(name: CourseType) {
  const ctor = processorTable[name];
  return ctor ? new ctor() : void 0;
}

function getRegisteredProcessorNames(): CourseType[] {
  return Object.keys(processorTable) as CourseType[];
}

// 视频类处理器名称列表
const VIDEO_PROCESSORS = new Set<CourseType>([
  'online_video',
  'lesson',
  'lesson_replay',
  'slide',
]);

// 判断处理器是否应该启用（细粒度控制）
function shouldEnableProcessor(name: CourseType): boolean {
  if (VIDEO_PROCESSORS.has(name)) {
    return Config.features.enableVideo;
  }

  switch (name) {
    case 'exam':
      return Config.features.enableExam;
    case 'classroom':
      return Config.features.enableClassroom;
    case 'page':
      return Config.features.enablePage;
    case 'material':
      return Config.features.enableMaterial;
    case 'forum':
      return Config.features.enableForum;
    case 'web_link':
      return Config.features.enableWebLink;
    case 'homework':
      return Config.features.enableHomework;
    case 'tencent_meeting':
      return Config.features.enableTencentMeeting;
    default:
      return true;
  }
}

// 静态注册全部 12 种内置处理器：补齐 lesson / lesson_replay / slide / homework，消除启动竞态
const BUILTIN_PROCESSORS: Array<[CourseType, ProcessorCtor]> = [
  ['online_video', OnlineVideoProc],
  ['lesson', LessonProc],
  ['lesson_replay', LessonReplayProc],
  ['slide', SlideProc],
  ['exam', ExamProc],
  ['classroom', ClassroomProc],
  ['page', PageProc],
  ['material', MaterialProc],
  ['forum', ForumProc],
  ['web_link', WebLinkProc],
  ['homework', HomeworkProc],
  ['tencent_meeting', TencentMeetingProc],
  ['questionnaire', QuestionnaireProc],
];

for (const [name, Ctor] of BUILTIN_PROCESSORS) {
  if (shouldEnableProcessor(name)) {
    registerProcessor(Ctor, name);
    console.log(`✅ 已注册处理器: ${name} (${getCourseType(name)})`);
  } else {
    console.log(`⏭️ 跳过处理器: ${name} (${getCourseType(name)}) - 功能已关闭`);
  }
}

// 无专属 DOM 逻辑、只能靠「标记已读」接口完成的类型（词汇表/反馈/第三方教材/各类直播）
const API_ONLY_TYPES: CourseType[] = [
  'vocabulary',
  'feedback',
  'scorm',
  'interaction',
  'mix_task',
  'virtual_experiment',
  'chatroom',
  'virtual_classroom',
  'zoom',
  'microsoft_teams_meeting',
  'webex_meeting',
  'welink',
  'classin',
  'live_record',
  'select_student',
  'race_answer',
  'number_rollcall',
  'qr_rollcall',
  'dingtalk_meeting',
];

const registeredApiOnly = API_ONLY_TYPES.filter((name) => {
  if (!shouldEnableProcessor(name)) {
    return false;
  }
  registerProcessor(ApiActivityProc, name);
  return true;
});

console.log(
  `✅ 已注册接口型处理器: ${registeredApiOnly.length} 种 (${registeredApiOnly
    .map((name) => getCourseType(name))
    .join('、')})`,
);

export type { CourseType, Processor, StrategyFunc };

export {
  getCourseType,
  hasCourseType,
  getProcessor,
  registerProcessor,
  getRegisteredProcessorNames,
};
