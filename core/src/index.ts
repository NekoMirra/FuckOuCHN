import 'source-map-support/register.js';
import chalk from 'chalk';
import type { Browser, Page } from 'playwright-core';
import { format } from 'util';
import { exit } from 'process';

import Config from './config.js';
import * as Activity from './activity.js';
import * as Processor from './course/processor.js';
import * as Search from './course/search.js';
import {
  login,
  LoginConfig,
  persistContextCookies,
} from './login.js';
import { AuthExpiredError, RiskControlError } from './api/axiosInstance.js';
import { isSkipped, markSkipped } from './course/skipCache.js';
import { errorWithRetry, input, waitForSPALoaded } from './utils.js';
import type { CourseInfo } from './course/search.js';
import type { ActivityInfo } from './activity.js';

// 风控冷却：命中 HTTP 418 后等待并重扫未完成课程，次数有上限，避免无人值守时无限循环
const RISK_COOLDOWN_MS = (() => {
  const raw = Number(process.env._RISK_COOLDOWN_MS ?? 30 * 60 * 1000);
  if (!Number.isFinite(raw)) return 30 * 60 * 1000;
  return Math.min(2 * 60 * 60 * 1000, Math.max(60 * 1000, raw));
})();

const RISK_MAX_COOLDOWNS = (() => {
  const raw = Number(process.env._RISK_MAX_COOLDOWNS ?? 3);
  if (!Number.isFinite(raw)) return 3;
  return Math.min(10, Math.max(0, Math.floor(raw)));
})();

// 运行控制：面板上的暂停/继续/停止只改这里的状态，活动处理前统一等待
type RunnerControlState = 'running' | 'paused' | 'stopped';

let controlState: RunnerControlState = 'running';

class RunnerStoppedError extends Error {
  constructor() {
    super('用户已停止运行');
    this.name = 'RunnerStoppedError';
  }
}

function control(action: 'pause' | 'resume' | 'stop'): RunnerControlState {
  controlState =
    action === 'pause' ? 'paused' : action === 'resume' ? 'running' : 'stopped';
  return controlState;
}

async function waitForControl(): Promise<void> {
  while (controlState === 'paused') {
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, 500);
    await promise;
  }
  if (controlState === 'stopped') throw new RunnerStoppedError();
}

type RunnerProgressEvent =
  | {
    kind: 'groupList';
    groups: Array<{ title: string; percent: string | null; selected: boolean }>;
    ts: number;
  }
  | {
    kind: 'groupStart';
    groupTitle: string;
    totalCourses: number;
    concurrency: number;
    ts: number;
  }
  | {
    kind: 'groupEnd';
    groupTitle: string;
    ts: number;
  }
  | {
    kind: 'groupError';
    groupTitle: string;
    message: string;
    ts: number;
  }
  | {
    kind: 'courseStart';
    groupTitle: string;
    workerTag?: string;
    index: number;
    total: number;
    course: Pick<
      CourseInfo,
      'moduleName' | 'syllabusName' | 'activityName' | 'type' | 'progress' | 'activityId'
    >;
    ts: number;
  }
  | {
    kind: 'courseDone';
    groupTitle: string;
    workerTag?: string;
    index: number;
    total: number;
    course: Pick<CourseInfo, 'activityName' | 'type' | 'activityId'>;
    ts: number;
  }
  | {
    kind: 'courseSkip';
    groupTitle: string;
    workerTag?: string;
    index: number;
    total: number;
    reason: string;
    course: Pick<CourseInfo, 'activityName' | 'type' | 'activityId'>;
    ts: number;
  }
  | {
    kind: 'courseError';
    groupTitle: string;
    workerTag?: string;
    index: number;
    total: number;
    message: string;
    course: Pick<CourseInfo, 'activityName' | 'type' | 'activityId'>;
    ts: number;
  };

class IMSRunner {
  private page?: Page;
  private readonly selectedTitles = new Set<string>();
  private readonly progressListeners = new Set<(e: RunnerProgressEvent) => void>();

  // 视频类活动类型列表（需要顺序处理的类型）
  private readonly VIDEO_ACTIVITY_TYPES = new Set([
    'online_video',
    'lesson',
    'lesson_replay',
    'slide',
  ]);

  constructor() { }

  private getLowestNLimit(totalCourses: number) {
    const raw = process.env._LOWEST_N;
    if (raw == null || String(raw).trim() === '') return totalCourses;
    const n = Math.floor(Number(raw));
    if (!Number.isFinite(n) || n <= 0) return totalCourses;
    return n;
  }

  private pickCourses(all: CourseInfo[]) {
    const n = this.getLowestNLimit(all.length);
    const picked = all.slice(0, Math.min(Math.max(n, 1), all.length));
    return { picked, pickedN: picked.length, totalN: all.length, n };
  }

  private isVideoActivity(type: string): boolean {
    return this.VIDEO_ACTIVITY_TYPES.has(type);
  }

  onProgress(listener: (e: RunnerProgressEvent) => void) {
    this.progressListeners.add(listener);
    return () => this.progressListeners.delete(listener);
  }

  private emitProgress(e: RunnerProgressEvent) {
    for (const l of this.progressListeners) {
      try {
        l(e);
      } catch {
        // ignore listener errors
      }
    }
  }

  private emitGroupList(listItems: ActivityInfo[]) {
    this.emitProgress({
      kind: 'groupList',
      groups: listItems.map((it) => ({
        title: it.title,
        percent: it.percent ?? null,
        selected: this.selectedTitles.has(it.title),
      })),
      ts: Date.now(),
    });
  }

  // 面板展示的是站点完成度，每跑完一个课程组重新取一次，避免用本地任务数冒充进度
  private async refreshGroupProgress(listItems: ActivityInfo[]) {
    try {
      const fresh = await Activity.getActivities();
      const byTitle = new Map(fresh.map((it) => [it.title, it.percent ?? null]));
      for (const it of listItems) {
        if (byTitle.has(it.title)) it.percent = byTitle.get(it.title) ?? null;
      }
      this.emitGroupList(listItems);
      const sample = listItems
        .slice(0, 3)
        .map((it) => `${it.title} ${it.percent ?? '?'}`)
        .join('、');
      console.log(chalk.gray(`🔁 课程组完成度已刷新：${sample}`));
    } catch (e) {
      console.warn(
        '⚠️ 刷新课程组完成度失败:',
        e instanceof Error ? e.message : String(e),
      );
    }
  }

  private getConcurrency() {
    const raw = Number(process.env._CONCURRENCY ?? 1);
    const n = Number.isFinite(raw) ? Math.floor(raw) : 1;
    // 允许设置为 0：表示“自动并发”（按课程数，最多 6）。
    return Math.min(Math.max(n, 0), 6);
  }

  private resolveConcurrencyForCourses(totalCourses: number) {
    const cfg = this.getConcurrency();
    if (totalCourses <= 0) return 0;
    const desired = cfg === 0 ? Math.min(6, totalCourses) : Math.min(cfg, 6);
    return Math.min(Math.max(desired, 1), totalCourses);
  }

  private isLikelyUiPageByUrl(p: Page) {
    const u = (p.url?.() ?? '').toLowerCase();
    return u.includes('/index.html') || u.endsWith('index.html');
  }

  private async isUiPage(p: Page) {
    if (this.isLikelyUiPageByUrl(p)) return true;
    const name = await p
      .evaluate(() => window.name)
      .then(String)
      .catch(() => '');
    return name === 'IMS_UI';
  }

  private async collectNonUiPages(context: ReturnType<Page['context']>) {
    const pages = context.pages();
    const checks = await Promise.all(
      pages.map(async (p) => ({ p, isUi: await this.isUiPage(p) })),
    );
    return checks.filter((x) => !x.isUi).map((x) => x.p);
  }

  private async waitForWorkerPages(
    context: ReturnType<Page['context']>,
    needed: number,
    timeoutMs = 5000,
  ) {
    const start = Date.now();
    let last: Page[] = [];

    while (Date.now() - start < timeoutMs) {
      last = await this.collectNonUiPages(context);
      if (last.length >= needed) return last;
      await new Promise((r) => setTimeout(r, 200));
    }

    return last;
  }

  async restart() {
    if (this.page) await this.start(this.page);
  }

  // 主入口
  async start(page: Page) {
    this.page = page;

    if (await this.checkRiskStatus(page)) {
      throw new RiskControlError('页面检测到风控封禁提示，已自动停止运行以保护账号');
    }
    await this.initSession(page);

    const listItems = await Activity.getActivities();
    const selected = await this.selectCourseGroup(listItems);
    this.selectedTitles.clear();
    for (const it of selected) this.selectedTitles.add(it.title);

    this.emitGroupList(listItems);
    console.log(
      chalk.gray(
        `🧭 已下发课程组完成度到面板（${listItems.length} 组，执行顺序按完成度升序）`,
      ),
    );

    let lastResumeAt = 0;

    // 长课程组跑几十分钟，面板上的完成度不能只在组结束时变一次
    setInterval(() => {
      void this.refreshGroupProgress(listItems);
    }, 120000).unref();

    for (let attempt = 0; ; attempt++) {
      try {
        for (const item of selected) {
          console.log(chalk.bold('-'.repeat(60)));
          console.log(chalk.cyan(`开始执行课程组: ${item.title}`));
          await this.processCourseGroup(page, item);
          await this.refreshGroupProgress(listItems);
        }

        console.log(chalk.greenBright('🎉 全部课程执行完毕!'));
        return;
      } catch (e) {
        if (e instanceof RunnerStoppedError) {
          console.log(chalk.yellow('⏹️ 已按要求停止运行'));
          return;
        }
        if (!(e instanceof RiskControlError) || attempt >= RISK_MAX_COOLDOWNS) {
          throw e;
        }

        const sinceResume = Date.now() - lastResumeAt;
        if (lastResumeAt > 0 && sinceResume < 5 * 60 * 1000) {
          throw new RiskControlError(
            `冷却恢复后 ${(sinceResume / 60000).toFixed(1)} 分钟内再次触发风控，当前请求密度仍超限`,
          );
        }

        const minutes = (RISK_COOLDOWN_MS / 60000).toFixed(1);
        console.log(
          chalk.yellow(
            `⏳ [${new Date().toISOString()}] 触发风控，冷却 ${minutes} 分钟后继续（第 ${attempt + 1}/${RISK_MAX_COOLDOWNS} 次）`,
          ),
        );
        const { promise, resolve } = Promise.withResolvers<void>();
        setTimeout(resolve, RISK_COOLDOWN_MS);
        await promise;

        await this.initSession(page);
        if (await this.checkRiskStatus(page)) {
          throw new RiskControlError('冷却后仍检测到风控封禁提示，停止运行');
        }
        lastResumeAt = Date.now();
        console.log(
          chalk.yellow(
            `▶️ [${new Date().toISOString()}] 冷却结束，会话已刷新，重新扫描未完成课程`,
          ),
        );
      }
    }
  }

  // 检查风控状态
  private async checkRiskStatus(page: Page): Promise<boolean> {
    const blockedText =
      '您好，您的账号被检测到异常访问行为，您的账号将被禁止访问教学平台，时限1小时。';

    const count = await page
      .getByText(blockedText, { exact: false })
      .count()
      .catch(() => 0);

    if (count > 0) {
      console.error(chalk.bgRed(`⚠️ 检测到风控提示，账号可能已被封禁1小时`));
      await page
        .screenshot({ path: 'risk_detected.png', fullPage: true })
        .catch(() => void 0);
      return true;
    }

    return false;
  }

  // 初始化会话 cookie（通过 Playwright context.cookies 捕获包含 HttpOnly 与 WAF 在内的完整 Cookie）
  private async initSession(page: Page) {
    await persistContextCookies(page.context());
  }

  // 用户选择课程组
  private async selectCourseGroup(listItems: ActivityInfo[]) {
    console.log(chalk.bold('\n可选课程组:'));
    console.log(chalk.gray(`0. 全部课程`));

    listItems.forEach((item, i) =>
      console.log(`${i + 1}. ${item.title}  ${item.percent ?? ''}`),
    );

    const parseGroupPercent = (raw: ActivityInfo['percent']) => {
      const s = String(raw ?? '').trim();
      if (!s) return NaN;
      const m = s.match(/(\d+(?:\.\d+)?)/);
      if (!m) return NaN;
      const n = Number(m[1]);
      return Number.isFinite(n) ? n : NaN;
    };

    const pickUncompleted = () => {
      const uncompleted = listItems.filter((it) => {
        const p = parseGroupPercent(it.percent);
        if (!Number.isFinite(p)) return true;
        return p < 100;
      });
      return uncompleted.length > 0 ? uncompleted : listItems;
    };

    const getGroupLowestN = () => {
      const raw = process.env._GROUP_LOWEST_N ?? process.env._LOWEST_GROUP_N;
      if (raw == null || String(raw).trim() === '') return 3;
      const n = Math.floor(Number(String(raw).trim()));
      return Number.isFinite(n) && n > 0 ? n : 3;
    };

    const pickLowestGroups = () => {
      const candidates = pickUncompleted();
      const n = Math.min(getGroupLowestN(), candidates.length);
      const sorted = [...candidates].sort((a, b) => {
        const pa = parseGroupPercent(a.percent);
        const pb = parseGroupPercent(b.percent);

        const aBad = !Number.isFinite(pa);
        const bBad = !Number.isFinite(pb);
        if (aBad !== bBad) return aBad ? 1 : -1;
        if (Number.isFinite(pa) && Number.isFinite(pb) && pa !== pb) return pa - pb;

        return a.title.localeCompare(b.title, 'zh-CN');
      });
      return sorted.slice(0, n);
    };

    const compareGroups = (a: ActivityInfo, b: ActivityInfo) => {
      const pa = parseGroupPercent(a.percent);
      const pb = parseGroupPercent(b.percent);
      const aBad = !Number.isFinite(pa);
      const bBad = !Number.isFinite(pb);
      if (aBad !== bBad) return aBad ? 1 : -1;
      if (Number.isFinite(pa) && Number.isFinite(pb) && pa !== pb) return pa - pb;
      return a.title.localeCompare(b.title, 'zh-CN');
    };

    // 1) 环境变量强制选择
    const envIndexRaw =
      process.env._GROUP_INDEX ?? process.env._GROUP ?? process.env._COURSE_GROUP;
    if (envIndexRaw != null && String(envIndexRaw).trim() !== '') {
      const parts = String(envIndexRaw)
        .trim()
        .split(/[,，\s]+/)
        .filter(Boolean);
      const nums = parts.map((p) => Math.floor(Number(p)));
      if (parts.length > 1 && nums.every((n) => Number.isFinite(n))) {
        const picked = nums
          .map((n) => listItems[n - 1])
          .filter((it): it is ActivityInfo => Boolean(it));
        if (picked.length > 0) {
          console.log(
            chalk.gray(
              `\n✅ 使用 _GROUP_INDEX 多选：${picked.map((x) => x.title).join('、')}`,
            ),
          );
          return [...picked].sort(compareGroups);
        }
      }
      const n = Number(String(parts[0] ?? '').trim());
      if (Number.isFinite(n)) {
        const idx = Math.floor(n);
        // 0 = 全部课程组，按完成度从低到高排序，优先刷落后的
        if (idx === 0) return [...listItems].sort(compareGroups);
        if (idx >= 1 && idx <= listItems.length) return [listItems[idx - 1]];
        console.warn(
          chalk.yellow(
            `⚠️ _GROUP_INDEX=${envIndexRaw} 超出范围(1..${listItems.length})，将使用默认策略。`,
          ),
        );
      } else {
        console.warn(
          chalk.yellow(`⚠️ _GROUP_INDEX=${envIndexRaw} 不是数字，将使用默认策略。`),
        );
      }
    }

    const envTitleRaw = process.env._GROUP_TITLE;
    if (envTitleRaw && String(envTitleRaw).trim()) {
      const raw = String(envTitleRaw).trim();
      let matcher: (t: string) => boolean;
      if (raw.startsWith('/') && raw.endsWith('/') && raw.length > 2) {
        try {
          const re = new RegExp(raw.slice(1, -1));
          matcher = (t) => re.test(t);
        } catch {
          matcher = (t) => t.includes(raw);
        }
      } else {
        const needle = raw.toLowerCase();
        matcher = (t) => t.toLowerCase().includes(needle);
      }

      const matched = listItems.filter((it) => matcher(it.title));
      if (matched.length > 0) {
        console.log(
          chalk.gray(
            `\n✅ 使用 _GROUP_TITLE 匹配到 ${matched.length} 个课程组：${matched
              .map((x) => x.title)
              .join('、')}`,
          ),
        );
        return matched;
      }
      console.warn(
        chalk.yellow(`⚠️ _GROUP_TITLE 未匹配到课程组：${raw}，将使用默认策略。`),
      );
    }

    // 2) 非交互环境：不要卡住等待输入，直接走默认策略
    const nonInteractive =
      !process.stdin.isTTY ||
      String(process.env._NON_INTERACTIVE ?? '').trim() === '1' ||
      String(process.env._NON_INTERACTIVE ?? '').trim().toLowerCase() === 'true';
    if (nonInteractive) {
      const chosen = pickLowestGroups();
      console.log(
        chalk.gray(
          `\n🧭 当前为非交互模式（无法从控制台读取输入），默认执行进度最低的前 ${chosen.length} 个课程组：${chosen
            .map((x) => `${x.title}(${x.percent ?? '?'})`)
            .join('、')}（可用 _GROUP_LOWEST_N 调整）`,
        ),
      );
      return chosen;
    }

    const timeoutPromise = new Promise<string>((resolve) =>
      setTimeout(() => resolve(''), 20000),
    );
    const userInput = String(
      await Promise.race([
        input('请输入序号选择课程组(20秒后默认只刷未完成课程组): '),
        timeoutPromise,
      ]),
    ).trim();

    if (!userInput) {
      const chosen = pickLowestGroups();
      if (chosen.length > 0) {
        console.log(
          chalk.gray(
            `\n⏱️ 超时未选择，默认执行进度最低的前 ${chosen.length} 个课程组：${chosen
              .map((x) => `${x.title}(${x.percent ?? '?'})`)
              .join('、')}（可用 _GROUP_LOWEST_N 调整）`,
          ),
        );
        return chosen;
      }

      console.log(chalk.gray('\n⏱️ 超时未选择，未找到“未完成课程组”，回退为全部课程组'));
      return listItems;
    }

    const num = Number(userInput);
    if (isNaN(num)) {
      console.error(chalk.red('❌ 请输入数字'));
      exit(1);
    }

    return num === 0 ? listItems : [listItems[num - 1]];
  }

  // 执行课程组（支持智能串行/并行）
  private async processCourseGroup(page: Page, item: ActivityInfo) {
    try {
      const allCourses = await Search.getUncompletedCourses(page, item);

      const { picked: courses, pickedN, totalN, n: limitN } = this.pickCourses(allCourses);
      const concurrency = this.resolveConcurrencyForCourses(courses.length);

      if (totalN > 0 && pickedN > 0 && pickedN < totalN) {
        console.log(
          chalk.gray(
            `[${item.title}] 默认只执行前 ${pickedN} 个课程（共 ${totalN} 个候选）。` +
            ` 可通过 _LOWEST_N 调整执行数量。`,
          ),
        );
      }

      this.emitProgress({
        kind: 'groupStart',
        groupTitle: item.title,
        totalCourses: courses.length,
        concurrency,
        ts: Date.now(),
      });

      if (courses.length === 0) {
        console.log(chalk.gray(`[${item.title}] 没有需要处理的课程，跳过。`));
        this.emitProgress({
          kind: 'groupEnd',
          groupTitle: item.title,
          ts: Date.now(),
        });
        return;
      }

      // 分离视频类活动和非视频类活动
      const videoActivities = courses.filter((c) => this.isVideoActivity(c.type));
      const nonVideoActivities = courses.filter((c) => !this.isVideoActivity(c.type));

      // 1. 处理视频类活动：已读上报走接口，不依赖播放顺序，允许并发
      if (videoActivities.length > 0) {
        const videoConcurrency = Math.min(concurrency, videoActivities.length);
        if (videoConcurrency > 1) {
          console.log(
            chalk.cyan(
              `📹 检测到 ${videoActivities.length} 个视频活动，使用 ${videoConcurrency} 个窗口并发处理`,
            ),
          );
          await this.processCourseGroupConcurrently(
            page,
            item,
            videoActivities,
            videoConcurrency,
          );

          // 并发跑完后补扫一次：播放类活动可能解锁后续视频
          const remainingBudget = limitN - (videoActivities.length + nonVideoActivities.length);
          if (remainingBudget > 0) {
            const queued = new Set(videoActivities.map((c) => c.activityId));
            const refreshed = await Search.getUncompletedCourses(page, item);
            const newlyUnlocked = refreshed
              .filter((c) => this.isVideoActivity(c.type) && !queued.has(c.activityId))
              .slice(0, remainingBudget);
            if (newlyUnlocked.length > 0) {
              console.log(chalk.green(`✅ 发现并追加 ${newlyUnlocked.length} 个新解锁的视频活动`));
              await this.processCourseGroupConcurrently(
                page,
                item,
                newlyUnlocked,
                Math.min(concurrency, newlyUnlocked.length),
              );
            }
          }
        } else {
          console.log(
            chalk.cyan(`📹 检测到 ${videoActivities.length} 个视频活动，单窗口顺序处理`),
          );

          const queuedVideoIds = new Set(videoActivities.map((c) => c.activityId));
          for (let i = 0; i < videoActivities.length; i++) {
            const course = videoActivities[i];
            try {
              await this.processSingleCourse(
                page,
                item.title,
                course,
                i + 1,
                videoActivities.length,
              );
            } catch (e) {
              if (e instanceof RiskControlError || e instanceof AuthExpiredError) throw e;
              console.error(
                chalk.red(
                  `跳过失败视频活动: ${course.activityName ?? course.activityId} - ${e instanceof Error ? e.message : String(e)}`,
                ),
              );
            }

            // 每处理完 3 个视频检查是否有新解锁的视频，真正追加到队列而非丢弃
            const remainingBudget = limitN - (videoActivities.length + nonVideoActivities.length);
            if (remainingBudget > 0 && (i + 1) % 3 === 0) {
              console.log(chalk.gray('🔄 刷新活动列表以检查新解锁的活动...'));
              const refreshed = await Search.getUncompletedCourses(page, item);
              const newlyUnlocked = refreshed.filter(
                (c) => this.isVideoActivity(c.type) && !queuedVideoIds.has(c.activityId),
              );
              const toAdd = newlyUnlocked.slice(0, remainingBudget);
              if (toAdd.length > 0) {
                for (const act of toAdd) {
                  queuedVideoIds.add(act.activityId);
                  videoActivities.push(act);
                }
                console.log(
                  chalk.green(`✅ 发现并追加 ${toAdd.length} 个新解锁的视频活动`),
                );
              }
            }
          }
        }
      }

      // 2. 处理非视频类活动（支持并发）
      if (nonVideoActivities.length > 0) {
        if (concurrency <= 1 || nonVideoActivities.length <= 1) {
          for (const [i, course] of nonVideoActivities.entries()) {
            try {
              await this.processSingleCourse(
                page,
                item.title,
                course,
                i + 1,
                nonVideoActivities.length,
              );
            } catch (e) {
              if (e instanceof RiskControlError || e instanceof AuthExpiredError) throw e;
              console.error(
                chalk.red(
                  `跳过失败活动: ${course.activityName ?? course.activityId} - ${e instanceof Error ? e.message : String(e)}`,
                ),
              );
            }
          }
        } else {
          console.log(
            chalk.yellow(
              `⚡ 非视频活动并发处理：${Math.min(concurrency, nonVideoActivities.length)} 个窗口`,
            ),
          );
          await this.processCourseGroupConcurrently(
            page,
            item,
            nonVideoActivities,
            concurrency,
          );
        }
      }

      this.emitProgress({
        kind: 'groupEnd',
        groupTitle: item.title,
        ts: Date.now(),
      });
    } catch (e: any) {
      console.error(
        chalk.red(`[${item.title}] 课程组执行异常: ${e.message ?? e}`),
      );

      this.emitProgress({
        kind: 'groupError',
        groupTitle: item.title,
        message: String(e?.message ?? e),
        ts: Date.now(),
      });

      if (e instanceof RiskControlError || e instanceof AuthExpiredError) {
        throw e;
      }
    }
  }

  private async processCourseGroupConcurrently(
    mainPage: Page,
    item: ActivityInfo,
    courses: CourseInfo[],
    concurrency: number,
  ) {
    const context = mainPage.context();
    const workerCount = Math.min(concurrency, courses.length);

    let nonUiPages = await this.waitForWorkerPages(context, workerCount, 5000);

    // 保证 mainPage 在列表最前（W1 固定为主窗口）
    nonUiPages = [mainPage, ...nonUiPages.filter((p) => p !== mainPage)];
    const workerPages = nonUiPages.slice(0, workerCount);

    while (workerPages.length < workerCount) {
      try {
        workerPages.push(await context.newPage());
      } catch {
        break;
      }
    }

    if (workerPages.length <= 1) {
      console.log(
        chalk.yellow(
          '⚠️ 当前运行环境不支持创建额外页面，已自动降级为串行。' +
          '（Electron CDP 下需要预创建多个窗口或将 _CONCURRENCY 设为 1）',
        ),
      );
      for (const [i, course] of courses.entries()) {
        await this.processSingleCourse(
          mainPage,
          item.title,
          course,
          i + 1,
          courses.length,
        );
      }
      return;
    }

    console.log(
      chalk.gray(
        `可用窗口(Page)数量：${context.pages().length}，将使用 ${workerPages.length}/${workerCount} 个 worker 窗口。`,
      ),
    );

    // 直接使用 URL 导航，不再预先为每个 worker 打开课程组列表页（省去每窗口 3x SPA 等待）
    let next = 0;
    await Promise.all(
      workerPages.map(async (p, wi) => {
        const tag = `W${wi + 1}`;
        // 轻微错峰启动，降低瞬间并发尖峰
        if (wi > 0) {
          await new Promise((r) => setTimeout(r, wi * 250));
        }
        while (true) {
          const idx = next++;
          if (idx >= courses.length) return;
          const course = courses[idx];

          await this.processSingleCourse(
            p,
            item.title,
            course,
            idx + 1,
            courses.length,
            tag,
          );
        }
      }),
    );
  }

  // 执行单个课程
  private async processSingleCourse(
    page: Page,
    groupTitle: string,
    course: CourseInfo,
    index: number,
    total: number,
    workerTag?: string,
  ) {
    const prefix = workerTag ? `[${workerTag}] ` : '';

    await waitForControl();

    // 站点保留在未完成列表里的必然失败项，重启后不再重复尝试
    if (isSkipped(course.activityId)) {
      console.log(`${prefix}⏭️ 已知无法完成，跳过: ${course.activityName}`);
      this.emitProgress({
        kind: 'courseSkip',
        groupTitle,
        workerTag,
        index,
        total,
        reason: '已知无法完成',
        course: {
          activityName: course.activityName,
          type: course.type,
          activityId: course.activityId,
        },
        ts: Date.now(),
      });
      return;
    }

    this.emitProgress({
      kind: 'courseStart',
      groupTitle,
      workerTag,
      index,
      total,
      course: {
        moduleName: course.moduleName,
        syllabusName: course.syllabusName,
        activityName: course.activityName,
        type: course.type,
        progress: course.progress,
        activityId: course.activityId,
      },
      ts: Date.now(),
    });
    console.log(
      chalk.bgBlueBright(
        format(
          `${prefix}%s %s %s %s : %d/%d`,
          course.moduleName,
          course.syllabusName ?? '',
          course.activityName,
          course.progress,
          index,
          total,
        ),
      ),
    );

    const processor = Processor.getProcessor(course.type);
    if (!processor) {
      console.warn(
        '⚠️ 不支持的课程类型:',
        Processor.getCourseType(course.type),
      );

      this.emitProgress({
        kind: 'courseSkip',
        groupTitle,
        workerTag,
        index,
        total,
        reason: '不支持的课程类型',
        course: {
          activityName: course.activityName,
          type: course.type,
          activityId: course.activityId,
        },
        ts: Date.now(),
      });
      return;
    }

    if (processor.condition && !(await processor.condition(course))) {
      this.emitProgress({
        kind: 'courseSkip',
        groupTitle,
        workerTag,
        index,
        total,
        reason: 'condition=false',
        course: {
          activityName: course.activityName,
          type: course.type,
          activityId: course.activityId,
        },
        ts: Date.now(),
      });
      return;
    }

    if (processor.apiExec) {
      try {
        if (await processor.apiExec(course)) {
          console.log(`${prefix}✅ 已通过接口完成: ${course.activityName}`);
          this.emitProgress({
            kind: 'courseDone',
            groupTitle,
            workerTag,
            index,
            total,
            course: {
              activityName: course.activityName,
              type: course.type,
              activityId: course.activityId,
            },
            ts: Date.now(),
          });
          return;
        }
      } catch (e) {
        if (e instanceof RiskControlError || e instanceof AuthExpiredError) throw e;
        console.warn(`${prefix}⚠️ 接口执行失败，回退页面:`, e);
      }
    }

    const needsPage = processor.requiresPage !== false;

    if (needsPage) {
      const activityUrl = this.buildActivityUrl(course);
      console.log(`${prefix}📍 导航到活动: ${activityUrl}`);

      try {
        await page.goto(activityUrl, {
          timeout: 60000,
          waitUntil: 'domcontentloaded',
        });
      } catch (e) {
        console.warn(`${prefix}⚠️ 导航失败:`, e);
        this.emitProgress({
          kind: 'courseSkip',
          groupTitle,
          workerTag,
          index,
          total,
          reason: '导航失败',
          course: {
            activityName: course.activityName,
            type: course.type,
            activityId: course.activityId,
          },
          ts: Date.now(),
        });
        return;
      }
    }

    let fatalError: unknown = null;

    const succeeded = await errorWithRetry(`处理课程: ${course.activityName}`, 3)
      .shouldRetry(
        (e) => !(e instanceof RiskControlError) && !(e instanceof AuthExpiredError),
      )
      .retry(async () => {
        if (needsPage) {
          await page.reload({ timeout: 60000, waitUntil: 'domcontentloaded' });
        }
      })
      .failed((e) => {
        console.log(`执行出错: ${e}`);
        const reason = e instanceof Error ? e.message : String(e);
        // 类型层面无法完成的活动写入缓存，避免每轮重启重复消耗请求
        if (reason.includes('仅支持接口标记已读') || reason.includes('无法通过回放')) {
          markSkipped(course.activityId, reason);
        }
        if (e instanceof RiskControlError || e instanceof AuthExpiredError) {
          fatalError = e;
        }

        this.emitProgress({
          kind: 'courseError',
          groupTitle,
          workerTag,
          index,
          total,
          message: String(e),
          course: {
            activityName: course.activityName,
            type: course.type,
            activityId: course.activityId,
          },
          ts: Date.now(),
        });
      })
      .run(async () => {
        if (needsPage) {
          await waitForSPALoaded(page);
          if (await this.checkRiskStatus(page)) {
            throw new RiskControlError('页面检测到风控封禁提示，已停止执行');
          }
        }
        await processor.exec(page);
      });

    if (fatalError) {
      throw fatalError;
    }

    // 仅在执行成功时才发射 courseDone，避免失败任务被 UI 同时计入完成和失败
    if (succeeded) {
      this.emitProgress({
        kind: 'courseDone',
        groupTitle,
        workerTag,
        index,
        total,
        course: {
          activityName: course.activityName,
          type: course.type,
          activityId: course.activityId,
        },
        ts: Date.now(),
      });
    }
  }

  private buildActivityUrl(course: CourseInfo): string {
    const baseUrl = Config.urls.course();
    if (course.type === 'exam') {
      return `${baseUrl}/${course.courseId}/learning-activity/full-screen#/exam/${course.activityId}`;
    }
    return `${baseUrl}/${course.courseId}/learning-activity/full-screen#/${course.activityId}`;
  }
}

export const ims = {
  login(browser: Browser, config: LoginConfig) {
    const runner = new IMSRunner();
    return {
      onProgress(listener: (e: RunnerProgressEvent) => void) {
        return runner.onProgress(listener);
      },
      control(action: 'pause' | 'resume' | 'stop') {
        return control(action);
      },
      async start() {
        const page = await login(browser, config);
        return await runner.start(page).catch((e) => {
          if (e instanceof RiskControlError || e instanceof AuthExpiredError) {
            throw e;
          }
          console.error('IMSRunner 运行异常:', e);
          return runner;
        });
      },
    };
  },
};

export type { RunnerProgressEvent };
