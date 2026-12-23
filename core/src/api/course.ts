import { AxiosResponse } from 'axios';
import { CourseType, CourseProgress } from '../course/search.js';
import { newAxiosInstance, RiskControlError } from './axiosInstance.js';
import { envBool } from '../utils.js';

type ActivityType = 'learning_activities' | 'exams' | 'classrooms';

const Api = newAxiosInstance();

// 缓存验证可用的 modules 路径前缀（避免每次课程组都先触发一次 404）
let preferredModulesPrefix: 'course' | 'courses' | null = 'courses';

// activitiesRead 速率控制：限制两次请求之间的最小间隔，而不是在每次请求完成后无条件死等 5s
const ACTIVITIES_READ_MIN_INTERVAL_MS = (() => {
  const raw = Number(process.env._ACTIVITIES_READ_INTERVAL_MS ?? 1500);
  return Number.isFinite(raw) && raw >= 0 ? raw : 1500;
})();

let nextActivitiesReadSlotAt = 0;

// 同时在途的已读请求上限：令牌桶保证平均速率，这个上限防止瞬时并发把 WAF 打醒
const ACTIVITIES_READ_MAX_IN_FLIGHT = (() => {
  const raw = Number(process.env._ACTIVITIES_READ_MAX_IN_FLIGHT ?? 2);
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : 2;
})();

let activitiesReadInFlight = 0;
const activitiesReadWaiters: Array<() => void> = [];

/** 按最小间隔发放已读上报名额：请求可并发在途，整体速率仍受控 */
async function acquireActivitiesReadSlot(): Promise<void> {
  if (activitiesReadInFlight >= ACTIVITIES_READ_MAX_IN_FLIGHT) {
    const { promise, resolve } = Promise.withResolvers<void>();
    activitiesReadWaiters.push(resolve);
    await promise;
  }
  activitiesReadInFlight++;
  const now = Date.now();
  const slot = Math.max(now, nextActivitiesReadSlotAt);
  nextActivitiesReadSlotAt = slot + ACTIVITIES_READ_MIN_INTERVAL_MS;
  const waitMs = slot - now;
  if (waitMs <= 0) return;
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, waitMs);
  await promise;
}

function releaseActivitiesReadSlot(): void {
  activitiesReadInFlight--;
  const next = activitiesReadWaiters.shift();
  if (next) next();
}

type CourseModuleItem = {
  id: number;
  name?: string;
  title?: string;
};

/**
 * 课程完成度信息
 */
type CourseCompleteness = {
  completed_result: {
    completed: {
      exam_activity?: number[];
      learning_activity?: number[];
    };
    total_activities: number;
    total_completed: number;
  };
  study_completeness: number;
  last_activity?: {
    id: number;
    title: string;
    type: string;
    activity_type: string;
    module_id: number;
  };
};

/**
 * 活动阅读记录
 */
type ActivityRead = {
  activity_id: number;
  activity_type: 'learning_activity' | 'exam_activity';
  completeness: 'full' | 'part' | 'none';
  data?: {
    completeness?: number;
    score?: number;
  };
  last_visited_at: string;
};

/**
 * 活动信息
 */
type ActivityInfo = {
  id: number;
  title: string;
  type: string; // 'online_video' | 'page' | 'material' | 'exam' | 'forum' | 'web_link' | 'classroom' | ...
  hidden: boolean;
  module_id: number;
  syllabus_id?: number;
  // 排序字段
  sort?: number;
  // 解锁条件：null=无条件 | { type: 'after_learning_activity', data: { activity_id: number } }
  unlock_condition?: {
    type: string;
    data?: { activity_id?: number; activity_ids?: number[] };
  } | null;
  // 是否已解锁（前端计算）
  is_unlocked?: boolean;
  // 考试特有字段
  activity_final_score?: number;
  submit_times?: number;
  is_started?: boolean;
  is_closed?: boolean;
};

async function getCourseModules(courseId: number) {
  // 该站点接口在不同学校/版本下可能存在路径差异：/course/{id}/modules vs /courses/{id}/modules
  // 缓存成功的前缀，避免重复 404 往返。
  const prefixes: Array<'course' | 'courses'> = preferredModulesPrefix
    ? [preferredModulesPrefix, preferredModulesPrefix === 'course' ? 'courses' : 'course']
    : ['course', 'courses'];

  let lastErr: any;
  for (const prefix of prefixes) {
    try {
      const resp = await Api.get(`${prefix}/${courseId}/modules`, {
        params: {
          fields: 'id,name,title,sort',
        },
      });
      preferredModulesPrefix = prefix;
      return resp;
    } catch (e) {
      lastErr = e;
    }
  }

  throw lastErr;
}

async function getMyCourses(page: number, page_size: number) {
  return await Api.get('my-courses', {
    params: {
      conditions: JSON.stringify({ status: ['ongoing'], keyword: '' }),
      // 仅请求业务实际需要的精简字段，减少响应体大小与解析耗时
      fields: 'id,name,course_code,start_date,completeness,semester(id,name)',
      page,
      page_size,
    },
  });
}

// https://lms.ouchn.cn/api/course/60000094011/all-activities?module_ids=[60000632770]&activity_types=learning_activities,exams,classrooms
async function getAllActivities(
  courseId: number,
  moduleIds: number[],
  activityTypes: ActivityType[],
) {
  return await Api.get(`course/${courseId}/all-activities`, {
    params: {
      module_ids: `[${moduleIds.join(',')}]`,
      // 该参数在后端通常按逗号分隔解析；某些实现对空格比较敏感。
      activity_types: activityTypes.join(','),
    },
  });
}

/**
 * 返回两个Cookie, 提交某些操作需要携带
 * @param courseType
 * @param id
 * @returns BENSESSCC_TAG session
 */
function isRetryableNetworkError(err: unknown): boolean {
  const e = err as { response?: unknown; code?: string } | null;
  return (
    !e?.response &&
    ['ECONNRESET', 'ECONNABORTED', 'ETIMEDOUT', 'EPIPE', 'EAI_AGAIN'].includes(
      String(e?.code ?? ''),
    )
  );
}

/**
 * 活动进度上报是幂等的（相同区间重复上报无副作用），
 * 但代理链路会间歇性重置连接，因此单独加网络重试
 */
async function postActivityRead(
  url: string,
  body?: Record<string, unknown>,
  attempts = 6,
): Promise<AxiosResponse> {
  await acquireActivitiesReadSlot();

  try {
    let lastError: unknown;
    for (let attempt = 0; attempt < attempts; attempt++) {
      try {
        return await Api.post(url, body);
      } catch (e) {
        lastError = e;
        if (!isRetryableNetworkError(e)) throw e;
        // WAF 按新建 TLS 握手窗口限流，握手被重置需要等满窗口才恢复
        const isHandshakeReset =
          e instanceof Error && e.message.includes('secure TLS connection');
        const { promise, resolve } = Promise.withResolvers<void>();
        setTimeout(resolve, (isHandshakeReset ? 5000 : 800) * (attempt + 1));
        await promise;
      }
    }
    throw lastError;
  } finally {
    releaseActivitiesReadSlot();
  }
}

async function activitiesRead(
  courseType: CourseType,
  id: number,
): Promise<AxiosResponse> {
  return await postActivityRead(`course/activities-read/${courseType}/${id}`);
}

/**
 * 新版通用活动已读上报接口（不带 courseType 路径段，支持携带播放进度 start/end）
 */
async function markActivityRead(
  activityId: number,
  body: Record<string, unknown> = {},
): Promise<AxiosResponse> {
  // 实测：视频/作业/论坛/词汇表等类型仅显式带 completeness=full 时后端才把活动已读记为完成
  return await postActivityRead(`course/activities-read/${activityId}`, {
    ...body,
    completeness: 'full',
  });
}

/**
 * 获取单个活动详情（用于作业/资料/页面等精细判断）
 */
async function getActivityDetail(activityId: number): Promise<any> {
  const resp = await Api.get(`activities/${activityId}`);
  return resp.data;
}

/**
 * 获取课程完成度信息（高效 API）
 * 返回已完成的活动 ID 列表和总活动数
 */
async function getCourseCompleteness(courseId: number): Promise<CourseCompleteness> {
  const resp = await Api.get(`course/${courseId}/my-completeness`);
  return resp.data;
}

/**
 * 获取用户在课程中的所有活动阅读记录（高效 API）
 * 返回每个活动的完成状态：full/part/none
 */
async function getActivityReadsForUser(courseId: number): Promise<ActivityRead[]> {
  const resp = await Api.get(`course/${courseId}/activity-reads-for-user`);
  return resp.data?.activity_reads ?? [];
}

/**
 * 问卷类活动：站点只认「提交问卷」，已读上报不会置为完成。
 * 取题目实例后按题型给出答案并提交，再回读 is_submitted 确认。
 */
async function completeQuestionnaireByApi(info: { activityId: number }): Promise<boolean> {
  const { activityId } = info;
  const first = await Api.get(`questionnaires/${activityId}`);
  if (first.data?.is_submitted) return true;

  const distribute = (await Api.get(`questionnaire/${activityId}/distribute`)).data;
  const subjects = (distribute?.subjects ?? []).map(buildQuestionnaireAnswer);
  if (subjects.length === 0) return false;

  await Api.post(`questionnaire/${activityId}/submissions`, {
    exam_paper_instance_id: distribute.exam_paper_instance_id,
    submission_data: { subjects },
  });

  const after = await Api.get(`questionnaires/${activityId}`);
  return Boolean(after.data?.is_submitted);
}

/**
 * 问卷作答：客观题取第一个选项，简答题给固定文本。
 * 站点按「已提交」计完成，不判分值。
 */
function buildQuestionnaireAnswer(subject: {
  id: number;
  type: string;
  last_updated_at: string;
  options?: Array<{ id: number }>;
}): {
  subject_id: number;
  subject_updated_at: string;
  answer_option_ids: number[];
  answer_text?: string;
} {
  const base = { subject_id: subject.id, subject_updated_at: subject.last_updated_at };
  if (subject.type === 'short_answer') {
    return { ...base, answer_option_ids: [], answer_text: '满意' };
  }
  const firstOption = subject.options?.[0]?.id;
  return { ...base, answer_option_ids: firstOption ? [firstOption] : [] };
}

/**
 * 纯接口完成活动：上报阅读后回读完成度，仅当后端确认 full 才算完成。
 * 任一步失败返回 false，由调用方回退页面处理。
 */
async function completeActivityByApi(
  info: {
    activityId: number;
    courseId: number;
  },
  readBody?: Record<string, unknown>,
): Promise<boolean> {
  try {
    // 词汇表等 Moodle 导入类型站点自己打开页面也只记 part，显式带 completeness=full 才会被后端接受
    await markActivityRead(info.activityId, readBody);
  } catch (err) {
    if (err instanceof RiskControlError) throw err;
    return false;
  }

  try {
    const reads = await getActivityReadsForUser(info.courseId);
    return reads.some(
      (r) => r.activity_id === info.activityId && r.completeness === 'full',
    );
  } catch (err) {
    if (err instanceof RiskControlError) throw err;
    return false;
  }
}

/**
 * 检查活动是否已解锁
 * 根据 unlock_condition 和已完成的活动列表判断
 */
function checkActivityUnlocked(
  act: ActivityInfo,
  completedLearning: Set<number>,
  completedExams: Set<number>,
): boolean {
  const condition = act.unlock_condition;

  // 无解锁条件，默认解锁
  if (!condition) return true;

  switch (condition.type) {
    case 'after_learning_activity': {
      const requiredId = condition.data?.activity_id;
      if (requiredId && !completedLearning.has(requiredId)) {
        return false;
      }
      break;
    }

    case 'after_learning_activities': {
      const requiredIds = condition.data?.activity_ids ?? [];
      for (const id of requiredIds) {
        if (!completedLearning.has(id)) {
          return false;
        }
      }
      break;
    }

    case 'after_exam_activity': {
      const requiredExamId = condition.data?.activity_id;
      if (requiredExamId && !completedExams.has(requiredExamId)) {
        return false;
      }
      break;
    }

    // 其他未知条件类型，保守起见视为未解锁
    default:
      console.warn(`⚠️ 未识别的解锁条件类型: ${condition.type}，活动: ${act.title}`);
      return false;
  }

  return true;
}

type EnrichedActivity = ActivityInfo & {
  progress: CourseProgress;
  moduleId: string;
  moduleName: string;
  moduleSort: number;
};

const TYPE_PRIORITY: Record<string, number> = {
  exam: 0,
  classroom: 1,
  learning_activity: 2,
};

/**
 * 高效获取课程所有活动及完成状态（纯 API，无需 DOM）
 */
async function getUncompletedActivitiesFast(courseId: number): Promise<{
  activities: EnrichedActivity[];
  completeness: number;
  totalActivities: number;
  completedCount: number;
}> {
  // 1. 并发获取 modules + completeness
  const [modulesResp, completenessData] = await Promise.all([
    getCourseModules(courseId),
    getCourseCompleteness(courseId),
  ]);

  const modules: Array<{ id: number; name?: string; title?: string; sort?: number }> =
    modulesResp.data?.modules ?? [];
  const moduleIds = modules.map((m) => m.id);
  const moduleMap = new Map(
    modules.map((m) => [m.id, m.name ?? m.title ?? String(m.id)]),
  );
  const moduleSortMap = new Map(modules.map((m, idx) => [m.id, m.sort ?? idx]));

  if (moduleIds.length === 0) {
    return {
      activities: [],
      completeness: completenessData.study_completeness ?? 0,
      totalActivities: completenessData.completed_result?.total_activities ?? 0,
      completedCount: completenessData.completed_result?.total_completed ?? 0,
    };
  }

  // 2. 获取所有活动
  const activitiesResp = await getAllActivities(courseId, moduleIds, [
    'learning_activities',
    'exams',
    'classrooms',
  ]);
  const activitiesData = activitiesResp.data ?? {};

  // 3. 构建已完成集合
  const completedExams = new Set(
    completenessData.completed_result?.completed?.exam_activity ?? [],
  );
  const completedLearning = new Set(
    completenessData.completed_result?.completed?.learning_activity ?? [],
  );

  // 4. 统一归并处理各类活动
  const allActivities: EnrichedActivity[] = [];
  const collectUncompleted = (
    items: ActivityInfo[] | undefined,
    completedSet: Set<number>,
    skipNotStarted: boolean,
  ) => {
    if (!items?.length) return;
    for (const act of items) {
      if (act.hidden || act.is_closed === true) continue;
      if (skipNotStarted && act.is_started === false) continue;
      if (completedSet.has(act.id)) continue;

      const isUnlocked = checkActivityUnlocked(act, completedLearning, completedExams);
      allActivities.push({
        ...act,
        progress: 'none',
        is_unlocked: isUnlocked,
        moduleId: String(act.module_id ?? ''),
        moduleName: moduleMap.get(act.module_id) ?? 'unknown',
        moduleSort: moduleSortMap.get(act.module_id) ?? 999,
      });
    }
  };

  collectUncompleted(activitiesData.learning_activities, completedLearning, false);
  collectUncompleted(activitiesData.exams, completedExams, true);
  collectUncompleted(activitiesData.classrooms, completedExams, false);

  // 5. 按顺序排序：先按 moduleSort，再按活动类型优先级（exam 优先），最后按活动 sort
  allActivities.sort((a, b) => {
    if (a.moduleSort !== b.moduleSort) return a.moduleSort - b.moduleSort;

    const pa = TYPE_PRIORITY[a.type] ?? 3;
    const pb = TYPE_PRIORITY[b.type] ?? 3;
    if (pa !== pb) return pa - pb;

    return (a.sort ?? 999) - (b.sort ?? 999);
  });

  // 6. 过滤掉未解锁的活动
  let lockedCount = 0;
  const unlockedActivities = allActivities.filter((act) => {
    if (act.is_unlocked === false) {
      lockedCount++;
      if (envBool('_DEBUG_API', false)) {
        console.log(`🔒 活动被锁定，需先完成前置活动: ${act.title}`);
      }
      return false;
    }
    return true;
  });

  if (lockedCount > 0 && !envBool('_DEBUG_API', false)) {
    console.log(`🔒 已跳过 ${lockedCount} 个未解锁活动（需先完成前置活动）`);
  }

  if (envBool('_DEBUG_API', false)) {
    console.log('[API] 最终活动顺序:');
    for (const act of unlockedActivities) {
      console.log(
        `  - moduleSort=${act.moduleSort} sort=${act.sort ?? '-'} type=${act.type} started=${String(act.is_started)} closed=${String(act.is_closed)} progress=${act.progress} title=${act.title}`,
      );
    }
  }

  return {
    activities: unlockedActivities,
    completeness: completenessData.study_completeness ?? 0,
    totalActivities: completenessData.completed_result?.total_activities ?? 0,
    completedCount: completenessData.completed_result?.total_completed ?? 0,
  };
}

export default {
  activitiesRead,
  markActivityRead,
  getActivityDetail,
  getCourseModules,
  getMyCourses,
  getAllActivities,
  getCourseCompleteness,
  getActivityReadsForUser,
  completeActivityByApi,
  completeQuestionnaireByApi,
  getUncompletedActivitiesFast,
};

export type {
  ActivityType,
  CourseModuleItem,
  CourseCompleteness,
  ActivityRead,
  ActivityInfo,
};
