import type { Frame, Page } from 'playwright';
import ProgressBar from 'progress';
import type { CourseType, Processor } from '../processor.js';
import type { CourseInfo } from '../search.js';
import Config from '../../config.js';
import CourseApi from '../../api/course.js';
import { RiskControlError } from '../../api/axiosInstance.js';
import { extractActivityIdsFromUrl } from '../../utils.js';

// 缓存可用的 activitiesRead 路径模式，避免每个视频都先触发一次 404
let preferredReadMode: 'learning_activity' | 'typed' | 'generic' | null = null;

type MediaSnapshot = {
  exists: boolean;
  cur: number;
  dur: number;
  paused: boolean;
  ready: number;
  ended: boolean;
  cssPlaying: boolean;
};

type MediaTarget = {
  frame: Frame;
  mediaType: 'video' | 'audio';
};

type ActivityDetailShape = {
  duration?: number;
  uploads?: Array<{
    duration?: number;
    audio?: { duration?: number } | null;
    videos?: Array<{ duration?: number }>;
  }> | null;
};

export default class OnlineVideoProc implements Processor {
  name: CourseType = 'online_video';

  /**
   * 供子类（如 SlideProc）检测页面主框架或 iframe 中是否存在可播放媒体。
   */
  protected async hasPlayableMedia(page: Page): Promise<boolean> {
    return (await this.detectMediaTarget(page)) !== null;
  }

  async exec(page: Page) {
    const { activityId, courseId } = extractActivityIdsFromUrl(page.url());

    // 播放器依赖真实用户手势才能起播，自动化环境下会一直卡在暂停态；
    // 站点按接口记录的观看区间判定完成度，优先直接上报并校验
    if (activityId && (await this.completeByApi(activityId, courseId))) {
      console.log('✅ 已通过接口完成视频进度上报');
      return;
    }

    const target = await this.detectMediaTarget(page);
    if (!target) {
      console.warn('❌ 未检测到音视频元素，跳过');
      return;
    }

    const { frame, mediaType } = target;
    console.log('✅ 检测到媒体类型:', mediaType);

    await this.setPlaybackRate(frame, mediaType);
    const [start, end] = await this.getMediaTime(frame, mediaType);

    const startSeconds = this.timeStringToNumber(start);
    const totalSeconds = this.timeStringToNumber(end);
    if (totalSeconds > 0 && startSeconds >= totalSeconds - 1) {
      console.log('ℹ️ 视频已播放至末尾，跳过播放阶段');
      await this.notifyAndVerifyCompletion(page, totalSeconds);
      return;
    }

    await this.preparePlayback(frame, mediaType);
    const progress =
      totalSeconds > 0 ? this.createProgress(startSeconds, totalSeconds) : null;

    let finalDuration = totalSeconds;
    try {
      finalDuration = await this.watchUntilPlaybackEnd(
        page,
        frame,
        mediaType,
        progress,
        startSeconds,
        end,
      );
    } finally {
      progress?.terminate();
    }

    await this.notifyAndVerifyCompletion(page, finalDuration);

    console.log('✅ 播放完毕');
  }

  private async completeByApi(
    activityId: number,
    courseId: number | null,
  ): Promise<boolean> {
    let duration = 0;
    try {
      const raw: unknown = await CourseApi.getActivityDetail(activityId);
      const detail = raw as ActivityDetailShape | null;
      duration = this.resolveDuration(detail);
    } catch (e) {
      // 详情接口对部分活动返回 403，仍可用通用已读端点上报，不因取不到时长就放弃
      if (e instanceof RiskControlError) throw e;
      console.warn('⚠️ 获取活动详情失败，改用通用已读上报:', (e as Error).message);
    }
    try {
      // 已读接口 201 即代表后端置为 full（CDP 抓包实证）；严格模式由 reportAndVerify 内部回读确认
      return await this.reportAndVerify(activityId, courseId, duration);
    } catch (e) {
      // 风控拦截必须冒泡到运行入口停机，回退页面只会继续撞墙
      if (e instanceof RiskControlError) throw e;
      console.warn('⚠️ 接口上报视频进度失败，回退页面播放:', (e as Error).message);
      return false;
    }
  }

  /** 纯接口完成视频活动，失败返回 false 由调用方回退页面播放。 */
  async apiExec(info: CourseInfo): Promise<boolean> {
    const done = await this.completeByApi(info.activityId, info.courseId);
    if (done) console.log(`✅ 已通过接口完成视频: ${info.activityName}`);
    return done;
  }

  private resolveDuration(detail: any): number {
    let max = 0;
    const consider = (value: unknown) => {
      const num = Number(value);
      if (Number.isFinite(num) && num > max) max = num;
    };

    consider(detail?.duration);
    for (const upload of detail?.uploads ?? []) {
      consider(upload?.duration);
      consider(upload?.audio?.duration);
      for (const video of upload?.videos ?? []) consider(video?.duration);
    }
    return max;
  }

  // -------------------------------
  // 🧩 核心统一轮询监控
  // -------------------------------

  private async readMediaSnapshot(
    frame: Frame,
    mediaType: 'video' | 'audio',
    enforceRate: number,
  ): Promise<MediaSnapshot> {
    return await frame.evaluate(
      ({ type, rate }) => {
        const el =
          (document.querySelector(type) as HTMLMediaElement | null) ??
          (document.querySelector('video, audio') as HTMLMediaElement | null);
        if (!el) {
          return {
            exists: false,
            cur: 0,
            dur: 0,
            paused: true,
            ready: 0,
            ended: false,
            cssPlaying: false,
          };
        }

        // 若播放器在切清晰度/缓冲后重置了倍速，及时重新应用安全倍速
        const clampedRate = Math.min(16, Math.max(0.5, rate));
        if (Math.abs(el.playbackRate - clampedRate) > 0.05) {
          try {
            el.playbackRate = clampedRate;
          } catch {
            // ignore unsupported rate
          }
        }
        if (!el.muted) el.muted = true;

        const container = el.closest('.mvp-replay-player, .player, .video-player');
        const cls = container?.className ?? '';
        const cssPlaying = cls.includes('playing') || cls.includes('is-playing');
        return {
          exists: true,
          cur: Number.isFinite(el.currentTime) ? el.currentTime : 0,
          dur: Number.isFinite(el.duration) ? el.duration : 0,
          paused: el.paused,
          ready: el.readyState,
          ended: !!el.ended,
          cssPlaying,
        };
      },
      { type: mediaType, rate: enforceRate },
    );
  }

  private async watchUntilPlaybackEnd(
    page: Page,
    frame: Frame,
    mediaType: 'video' | 'audio',
    progress: ProgressBar | null,
    initialSec: number,
    endLabel: string,
  ): Promise<number> {
    let activeFrame = frame;
    const rate = Math.min(16, Math.max(0.5, Config.playRate));

    // 阶段 1：等待开始播放（最长 2 分钟）
    const startTimeoutMs = 120000;
    const startAt = Date.now();
    let started = false;
    let lastKnownDur = this.timeStringToNumber(endLabel);

    while (Date.now() - startAt < startTimeoutMs) {
      try {
        const snap = await this.readMediaSnapshot(activeFrame, mediaType, rate);
        if (snap.dur > 0) lastKnownDur = snap.dur;
        if (snap.ended) return lastKnownDur;
        if (snap.exists && ((snap.cur > 0 && !snap.paused) || snap.cssPlaying)) {
          started = true;
          break;
        }
      } catch {
        // ignore transient evaluation errors
      }
      await page.waitForTimeout(500);
    }

    if (!started) {
      console.warn('⚠️ 等待视频开始播放超时（2 分钟），将启用基于进度的恢复与监控');
    }

    // 阶段 2：单一非重叠循环处理进度更新、卡顿恢复与结束确认
    const maxConfirmWaitMs = 5 * 60 * 1000;
    const confirmStart = Date.now();

    let prevSec = initialSec;
    let lastMonitorSec = -1;
    let stableTicks = 0;
    let consecutiveConfirm = 0;

    while (Date.now() - confirmStart < maxConfirmWaitMs) {
      try {
        const snap = await this.readMediaSnapshot(activeFrame, mediaType, rate);
        if (snap.dur > 0) lastKnownDur = snap.dur;

        const curSec = Math.floor(snap.cur);
        if (progress && curSec > prevSec) {
          progress.tick(curSec - prevSec, {
            tcur: this.timeNumberToString(curSec),
            tend: endLabel,
          });
          prevSec = curSec;
        }

        if (snap.ended) {
          console.log(
            `✅ 媒体 ended 标志为 true，立即结束: cur=${snap.cur.toFixed(1)} dur=${snap.dur.toFixed(1)}`,
          );
          return lastKnownDur;
        }

        const isNearEnd = snap.dur > 0 && snap.cur >= Math.max(0, snap.dur - 1);
        const isPlayable = !snap.paused && snap.ready >= 3;

        if (isNearEnd && isPlayable) {
          consecutiveConfirm++;
          if (consecutiveConfirm >= 2) {
            console.log(
              `✅ 播放结束确认: cur=${snap.cur.toFixed(1)} dur=${snap.dur.toFixed(1)} ready=${snap.ready}`,
            );
            return lastKnownDur;
          }
        } else {
          consecutiveConfirm = 0;
        }

        if (curSec === lastMonitorSec && curSec >= 0) {
          stableTicks++;
        } else {
          stableTicks = 0;
        }
        lastMonitorSec = curSec;

        if (stableTicks >= 5 && stableTicks % 5 === 0 && (snap.paused || snap.ready < 3)) {
          console.log('⚠️ 检测到播放异常（暂停/缓冲），尝试恢复播放');
          await this.attemptRecoverPlayback(activeFrame, mediaType);
        }

        if (stableTicks >= 20) {
          console.warn('⚠️ 多次恢复失败，准备刷新页面');
          try {
            await page.reload({ timeout: 15000, waitUntil: 'domcontentloaded' });
            const newTarget = await this.detectMediaTarget(page);
            if (newTarget) {
              activeFrame = newTarget.frame;
              await this.setPlaybackRate(activeFrame, newTarget.mediaType);
              await this.preparePlayback(activeFrame, newTarget.mediaType);
            }
          } catch {
            console.error('❌ 页面刷新失败');
          }
          stableTicks = 0;
        }
      } catch (e) {
        console.warn('⚠️ 播放监控评估失败，继续轮询:', (e as any)?.message ?? e);
      }

      await page.waitForTimeout(1000);
    }

    console.warn('⚠️ 结束确认在最大等待时间内未通过，进行最终检查后继续');
    const finalSnap = await this.readMediaSnapshot(activeFrame, mediaType, rate).catch(
      () => null,
    );
    if (
      finalSnap &&
      !finalSnap.ended &&
      !(finalSnap.dur > 0 && finalSnap.cur >= Math.max(0, finalSnap.dur - 1))
    ) {
      console.warn(
        `⚠️ 最终检查显示未到末尾 (cur=${finalSnap.cur} dur=${finalSnap.dur} ended=${finalSnap.ended})，再等待 10s`,
      );
      await page.waitForTimeout(10000);
    }
    return lastKnownDur;
  }

  private async notifyAndVerifyCompletion(page: Page, durationSec = 0) {
    const ids = extractActivityIdsFromUrl(page.url());
    if (!ids.activityId) return;
    await this.reportAndVerify(ids.activityId, ids.courseId, durationSec);
  }

  private async reportAndVerify(
    activityId: number,
    courseId: number | null,
    durationSec = 0,
  ): Promise<boolean> {
    try {

      let readCalled = false;
      // 站点对 learning_activity/typed 两个端点返回 403，generic 端点仍可用，故通用端点优先
      const modes: Array<'learning_activity' | 'typed' | 'generic'> = preferredReadMode
        ? [
          preferredReadMode,
          ...(['generic', 'learning_activity', 'typed'] as const).filter(
            (m) => m !== preferredReadMode,
          ),
        ]
        : ['generic', 'learning_activity', 'typed'];

      for (const mode of modes) {
        try {
          if (mode === 'learning_activity') {
            await CourseApi.activitiesRead('learning_activity' as any, activityId);
          } else if (mode === 'typed') {
            await CourseApi.activitiesRead(this.name, activityId);
          } else {
            const payload =
              durationSec > 0 ? { start: 0, end: Math.ceil(durationSec) } : {};
            await CourseApi.markActivityRead(activityId, payload);
          }
          preferredReadMode = mode;
          console.log(`✅ 已通知后端活动已阅读: ${activityId} (mode=${mode})`);
          readCalled = true;
          break;
        } catch (err: any) {
          if (err instanceof RiskControlError) throw err;
          const status = err?.response?.status;
          const msg = err?.message ?? String(err);
          if (status === 404 || status === 405 || msg.includes('404')) {
            continue;
          }
          console.warn('⚠️ activitiesRead 调用失败:', msg);
        }
      }

      if (!readCalled) {
        console.warn('⚠️ 所有 activitiesRead 上报方式均未成功，后端可能依赖页面自身心跳');
      }

      if (courseId && Config.features.strictCompletionCheck) {
        const checkDelays = [2000, 3000, 5000, 5000, 5000, 10000];
        let confirmed = false;
        for (const delay of checkDelays) {
          try {
            const reads = await CourseApi.getActivityReadsForUser(courseId);
            if (
              reads.some(
                (r) => r.activity_id === activityId && r.completeness === 'full',
              )
            ) {
              confirmed = true;
              console.log(`✅ 后端确认活动已完成: ${activityId}`);
              break;
            }
          } catch {
            // ignore single check error
          }
          const { promise, resolve } = Promise.withResolvers<void>();
          setTimeout(resolve, delay);
          await promise;
        }

        if (!confirmed) {
          throw new Error(
            `活动 ${activityId} 未被后端确认完成 (strictCompletionCheck=true)`,
          );
        }
      }
      return readCalled;
    } catch (err) {
      if (err instanceof RiskControlError) throw err;
      console.warn('⚠️ 标记/确认活动已读失败:', err instanceof Error ? err.message : String(err));
      if (Config.features.strictCompletionCheck) throw err;
      return false;
    }
  }

  // -------------------------------
  // 🧩 工具方法区域（兼容主页面与 iframe 播放器）
  // -------------------------------

  private async detectMediaTarget(page: Page): Promise<MediaTarget | null> {
    // 简短等待主页面媒体元素挂载
    await page
      .locator('video, audio')
      .first()
      .waitFor({ state: 'attached', timeout: 6000 })
      .catch(() => void 0);

    // 扫描主框架及所有子 iframe，适配新版嵌入式播放器
    for (const frame of page.frames()) {
      try {
        if ((await frame.locator('video').count()) > 0) {
          await this.showVideoControls(frame);
          return { frame, mediaType: 'video' };
        }
        if ((await frame.locator('audio').count()) > 0) {
          return { frame, mediaType: 'audio' };
        }
      } catch {
        // 忽略已销毁或跨域受限 frame
      }
    }

    return null;
  }

  private async showVideoControls(frame: Frame) {
    await frame
      .locator('div.mvp-replay-player-all-controls')
      .evaluate((el) => el.classList.remove('mvp-replay-player-hidden-control'))
      .catch(() => void 0);
  }

  private async setPlaybackRate(frame: Frame, mediaType: 'video' | 'audio') {
    const rate = Math.min(16, Math.max(0.5, Config.playRate));
    await frame.evaluate(
      ({ type, r }) => {
        const media = document.querySelector(type) as HTMLMediaElement | null;
        if (media) {
          try {
            media.playbackRate = r;
          } catch {
            // ignore unsupported playbackRate
          }
          media.muted = true;
        }
      },
      { type: mediaType, r: rate },
    );
  }

  private async getMediaTime(
    frame: Frame,
    mediaType: 'video' | 'audio',
  ): Promise<[string, string]> {
    try {
      if (mediaType === 'video') {
        const raw = await frame
          .locator('div.mvp-time-display')
          .first()
          .textContent({ timeout: 3000 });
        const parts = raw?.split('/') ?? [];
        if (parts.length === 2 && parts[0].trim() && parts[1].trim()) {
          return [parts[0].trim(), parts[1].trim()];
        }
      } else {
        const cur = await frame
          .locator('.current-time')
          .first()
          .textContent({ timeout: 3000 });
        const dur = await frame
          .locator('.duration')
          .first()
          .textContent({ timeout: 3000 });
        if (cur?.trim() && dur?.trim()) {
          return [cur.trim(), dur.trim()];
        }
      }
    } catch {
      // 回退到 HTMLMediaElement 属性读取
    }

    const { cur, dur } = await frame.evaluate(
      ({ type }) => {
        const el = document.querySelector(type) as HTMLMediaElement | null;
        return {
          cur: Number.isFinite(el?.currentTime) ? el!.currentTime : 0,
          dur: Number.isFinite(el?.duration) ? el!.duration : 0,
        };
      },
      { type: mediaType },
    );
    return [this.timeNumberToString(cur), this.timeNumberToString(dur)];
  }

  private async preparePlayback(frame: Frame, mediaType: 'video' | 'audio') {
    if (mediaType === 'video') {
      await this.showVideoControls(frame);
      await frame.evaluate(() => {
        const el = document.querySelector('video') as HTMLVideoElement | null;
        if (!el) return;
        try {
          el.muted = true;
          void el.play();
        } catch {
          // ignore
        }
      });
    } else {
      await frame.evaluate(() => {
        const el = document.querySelector('audio') as HTMLAudioElement | null;
        if (!el) return;
        try {
          el.muted = true;
          void el.play();
        } catch {
          // ignore
        }
      });
      await this.clickSafely(frame, '.play');
      await this.clickSafely(frame, '.volume');
    }
  }

  private async clickSafely(frame: Frame, selector: string) {
    const el = frame.locator(selector).first();
    try {
      if (await el.isVisible({ timeout: 1000 })) {
        await el.click({ timeout: 2000 });
      }
    } catch {
      // ignore non-clickable helper controls
    }
  }

  private async attemptRecoverPlayback(
    frame: Frame,
    mediaType: 'video' | 'audio',
  ): Promise<boolean> {
    try {
      const rate = Math.min(16, Math.max(0.5, Config.playRate));
      const played = await frame.evaluate(
        async ({ type, r }) => {
          const el = document.querySelector(type) as HTMLMediaElement | null;
          if (!el) return false;
          try {
            el.muted = true;
            el.playbackRate = r;
            await el.play();
            if (!el.paused) return true;
            if (Number.isFinite(el.duration) && el.duration > 0) {
              el.currentTime = Math.min(el.duration, (el.currentTime || 0) + 0.5);
            }
            await el.play();
            return !el.paused;
          } catch {
            return false;
          }
        },
        { type: mediaType, r: rate },
      );

      if (played) return true;

      if (mediaType === 'video') {
        await this.clickSafely(frame, '.mvp-toggle-play.mvp-first-btn-margin');
      }
    } catch (e) {
      console.warn('⚠️ 恢复播放时出现错误', e);
    }
    return false;
  }

  // -------------------------------
  // ⏱️ 时间处理 + 进度条
  // -------------------------------

  private createProgress(cur: number, end: number) {
    const bar = new ProgressBar('🎬 正在播放 [:bar] :percent :tcur/:tend', {
      head: '>',
      incomplete: ' ',
      total: Math.max(1, end),
      width: 30,
      clear: true,
    });
    if (cur > 0) {
      bar.tick(Math.min(cur, end), {
        tcur: this.timeNumberToString(cur),
        tend: this.timeNumberToString(end),
      });
    }
    return bar;
  }

  private timeNumberToString(sec: number): string {
    const safe = Math.max(0, Math.floor(sec));
    const h = Math.floor(safe / 3600)
      .toString()
      .padStart(2, '0');
    const m = Math.floor((safe % 3600) / 60)
      .toString()
      .padStart(2, '0');
    const s = Math.floor(safe % 60)
      .toString()
      .padStart(2, '0');
    return `${h}:${m}:${s}`;
  }

  private timeStringToNumber(time: string): number {
    const parts = time.split(':').map(Number);
    if (parts.some((n) => isNaN(n) || n < 0)) return 0;
    const [h, m, s] = [0, 0, 0, ...parts].slice(-3);
    return h * 3600 + m * 60 + s;
  }
}
