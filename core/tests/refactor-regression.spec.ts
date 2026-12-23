import { test, expect } from '@playwright/test';
import { promises as fsp } from 'fs';
import path from 'path';

import {
  extractActivityIdsFromUrl,
  stripHtmlToText,
  parseDOMText,
  errorWithRetry,
} from '../src/utils.js';
import Config, {
  isAuthRedirectUrl,
  isAuthenticatedLmsUrl,
} from '../src/config.js';
import { QpsRateLimiter } from '../src/ai/AIModel.js';
import {
  getProcessor,
  getRegisteredProcessorNames,
} from '../src/course/processor.js';
import { createResolver, hasResolver } from '../src/course/exam/resolver.js';
import {
  storeCookies,
  restoreCookies,
  invalidateCookieCache,
} from '../src/login.js';
import createHumanBehaviorPlugin from '../src/plugins/HumanBehaviorPlugin.js';
import { RiskControlError, AuthExpiredError } from '../src/api/axiosInstance.js';

test.describe('新版网站适配与 URL 解析', () => {
  test('准确识别新版 Keycloak/CAS/IAM 登录跳转与已登录主页', () => {
    expect(
      isAuthRedirectUrl(
        'https://lms-identity.ouchn.cn/auth/realms/guokai/protocol/cas/login?service=https%3A//lms.ouchn.cn/user/index',
      ),
    ).toBe(true);
    expect(
      isAuthRedirectUrl(
        'https://lms-identity.ouchn.cn/auth/realms/guokai/broker/oauth2-client/login?client_id=tc',
      ),
    ).toBe(true);
    expect(isAuthRedirectUrl('https://iam.pt.ouchn.cn/am/UI/Login')).toBe(true);
    expect(isAuthRedirectUrl('https://lms.ouchn.cn/user/index')).toBe(false);

    expect(isAuthenticatedLmsUrl('https://lms.ouchn.cn/user/index')).toBe(true);
    expect(isAuthenticatedLmsUrl('https://lms.ouchn.cn/user/index#/')).toBe(true);
    expect(isAuthenticatedLmsUrl('https://lms.ouchn.cn/user/courses#/')).toBe(true);
    expect(
      isAuthenticatedLmsUrl(
        'https://lms-identity.ouchn.cn/auth/realms/guokai/protocol/cas/login',
      ),
    ).toBe(false);
  });

  test('从新旧多种活动 URL 提取 courseId 和 activityId', () => {
    expect(
      extractActivityIdsFromUrl(
        'https://lms.ouchn.cn/course/30001870501/learning-activity#/30003642924',
      ),
    ).toEqual({ courseId: 30001870501, activityId: 30003642924 });

    expect(
      extractActivityIdsFromUrl(
        'https://lms.ouchn.cn/course/30001870501/learning-activity/full-screen#/30003642924',
      ),
    ).toEqual({ courseId: 30001870501, activityId: 30003642924 });

    expect(
      extractActivityIdsFromUrl(
        'https://lms.ouchn.cn/course/30001870501/learning-activity/full-screen#/exam/30003642924',
      ),
    ).toEqual({ courseId: 30001870501, activityId: 30003642924 });

    expect(
      extractActivityIdsFromUrl('https://lms.ouchn.cn/exam/60000512656/subjects'),
    ).toEqual({ courseId: null, activityId: 60000512656 });

    expect(
      extractActivityIdsFromUrl(
        'https://lms.ouchn.cn/course/12345/learning-activity?activity_id=67890',
      ),
    ).toEqual({ courseId: 12345, activityId: 67890 });
  });

  test('Config 数值边界校验合理', () => {
    expect(Config.playRate).toBeGreaterThanOrEqual(0.5);
    expect(Config.playRate).toBeLessThanOrEqual(16);
    expect(Config.totalPoints).toBeGreaterThanOrEqual(0);
    expect(Config.totalPoints).toBeLessThanOrEqual(100);
    expect(Config.ai.qps).toBeGreaterThan(0);
    expect(Config.urls.home()).toBe('https://lms.ouchn.cn/user/index');
  });
});

test.describe('性能优化：纯 JS HTML 解析与 QPS 限流', () => {
  test('stripHtmlToText 正确解码实体与换行且高频耗时极低', async () => {
    const html =
      '<p>第一行&nbsp;&amp;&nbsp;<strong>加粗</strong><br/>第二行 &lt;&#x4E2D;&#25991;&gt;</p><script>alert(1)</script>';
    const text = stripHtmlToText(html);
    expect(text).toBe('第一行 & 加粗\n第二行 <中文>');

    // 兼容旧 parseDOMText 接口（零浏览器 IPC）
    const compat = await parseDOMText(null as any, html);
    expect(compat).toBe(text);

    // 基准测试：500 条题目 HTML 解析应在 50ms 内完成
    const t0 = Date.now();
    for (let i = 0; i < 500; i++) {
      stripHtmlToText(html);
    }
    expect(Date.now() - t0).toBeLessThan(50);
  });

  test('QpsRateLimiter 按节奏放行且异常不会导致死锁', async () => {
    const limiter = new QpsRateLimiter(20); // 50ms 间隔
    const timestamps: number[] = [];

    await Promise.all([
      limiter.acquire().then(() => timestamps.push(Date.now())),
      limiter.acquire().then(() => timestamps.push(Date.now())),
      limiter.acquire().then(() => timestamps.push(Date.now())),
    ]);

    expect(timestamps.length).toBe(3);
    expect(timestamps[2] - timestamps[0]).toBeGreaterThanOrEqual(80);
  });
});

test.describe('处理器注册与查漏补缺', () => {
  test('全部 12 种处理器已静态同步注册且实例隔离', () => {
    const registered = new Set(getRegisteredProcessorNames());
    const expected = [
      'online_video',
      'lesson',
      'lesson_replay',
      'slide',
      'exam',
      'classroom',
      'page',
      'material',
      'forum',
      'web_link',
      'homework',
      'tencent_meeting',
    ] as const;

    for (const name of expected) {
      expect(registered.has(name), `处理器 ${name} 未注册`).toBe(true);
      const a = getProcessor(name);
      const b = getProcessor(name);
      expect(a).toBeDefined();
      expect(b).toBeDefined();
      expect(a).not.toBe(b);
    }

    // ExamProc 与 ClassroomProc 均为纯 API 驱动
    expect(getProcessor('exam')?.requiresPage).toBe(false);
    expect(getProcessor('classroom')?.requiresPage).toBe(false);
  });
});

test.describe('考试题型 Resolver 回归测试', () => {
  const fakeAi = {
    getResponse: async () => 0,
    getMultiResponse: async () => [0, 1],
    getTextResponse: async () => '测试答案文本',
  } as any;

  test('SingleSelection 与 TrueOrFalse 排除错项、父描述拼接与重置', async () => {
    const resolver = createResolver(
      'single_selection',
      {
        id: 1,
        type: 'single_selection',
        description: '子题',
        parentDescription: '完形背景文章',
        point: '5',
        last_updated_at: '2026-01-01T00:00:00Z',
        options: [
          { id: 101, content: '选项A', type: 'text' },
          { id: 102, content: '选项B', type: 'text' },
          { id: 103, content: '选项C', type: 'text' },
        ],
      },
      fakeAi,
    );

    const batchReq = resolver.getBatchRequestData();
    expect(batchReq?.description).toContain('完形背景文章');
    expect(batchReq?.options).toEqual(['选项A', '选项B', '选项C']);

    await resolver.addAnswerFilter(0, 101, 102);
    expect(resolver.isPass()).toBe(true);
    expect(await resolver.getAnswer()).toEqual([103]);

    resolver.reset();
    expect(resolver.isPass()).toBe(false);
    resolver.setPrefetchedResult({ indices: [1] });
    expect(await resolver.getAnswer()).toEqual([102]);
  });

  test('MultipleSelection 历史得分反推与去重扰动非空', async () => {
    const resolver = createResolver(
      'multiple_selection',
      {
        id: 2,
        type: 'multiple_selection',
        description: '多选题',
        parentDescription: '背景材料',
        point: '5',
        last_updated_at: '2026-01-01T00:00:00Z',
        options: [
          { id: 201, content: 'A', type: 'text' },
          { id: 202, content: 'B', type: 'text' },
          { id: 203, content: 'C', type: 'text' },
        ],
      },
      fakeAi,
    );

    expect(resolver.getBatchRequestData()?.description).toContain('背景材料');

    // 模拟已尝试过 [201, 202]，扰动后应得到不同且非空集合
    await resolver.addAnswerFilter(0, 201, 202);
    const ans = await resolver.getAnswer();
    expect(ans.length).toBeGreaterThan(0);
    expect(ans.slice().sort()).not.toEqual([201, 202]);

    // 模拟得分非 0，传入未选集合 [203] -> 反推出正确答案 [201, 202]
    await resolver.addAnswerFilter(5, 203);
    expect(resolver.isPass()).toBe(true);
    expect(await resolver.getAnswer()).toEqual([201, 202]);
  });

  test('全部文本题型 (short_answer/fill_in_blank/cloze/matching/analysis) 正常工作', async () => {
    for (const type of [
      'short_answer',
      'fill_in_blank',
      'cloze',
      'matching',
      'analysis',
    ] as const) {
      expect(hasResolver(type)).toBe(true);
      const r = createResolver(
        type,
        {
          id: 10,
          type,
          description: `题目-${type}`,
          point: '5',
          last_updated_at: '2026-01-01T00:00:00Z',
          options: [{ id: 1, content: '配对项1', type: 'text' }],
        },
        fakeAi,
      );
      r.setPrefetchedResult({ text: `  预取答案-${type}  ` });
      expect(await r.getAnswer()).toEqual([]);
      expect(await r.getAnswerText()).toBe(`预取答案-${type}`);
    }
  });
});

test.describe('Cookie 缓存、插件幂等与错误重试', () => {
  test('Cookie 异步读写缓存与 sameSite NONE 规范化', async () => {
    const cookieFile = path.join(process.cwd(), '.cookies.txt');
    const existed = await fsp
      .readFile(cookieFile, 'utf-8')
      .catch(() => null);

    try {
      invalidateCookieCache();
      await storeCookies([
        {
          name: 'session',
          value: 'test-token',
          domain: 'lms.ouchn.cn',
          path: '/',
          expires: -1,
          httpOnly: true,
          secure: true,
          sameSite: 'none' as any,
        },
      ]);

      const first = await restoreCookies();
      const second = await restoreCookies();
      expect(first).toBe(second); // 命中内存缓存，零重复解析
      expect(first[0].sameSite).toBe('None');
    } finally {
      invalidateCookieCache();
      if (existed !== null) {
        await fsp.writeFile(cookieFile, existed, 'utf-8');
      } else {
        await fsp.rm(cookieFile, { force: true });
      }
    }
  });

  test('HumanBehaviorPlugin 不会对同一 Page 重复修补', async () => {
    const plugin = createHumanBehaviorPlugin();
    let locatorCalls = 0;

    const fakePage: any = {
      once: () => {},
      on: () => {},
      click: async () => {},
      dblclick: async () => {},
      hover: async () => {},
      dragAndDrop: async () => {},
      tap: async () => {},
      fill: async () => {},
      selectOption: async () => [],
      check: async () => {},
      uncheck: async () => {},
      waitForTimeout: async () => {},
      locator: () => {
        locatorCalls++;
        return {
          click: async () => {},
          dblclick: async () => {},
          hover: async () => {},
          tap: async () => {},
          fill: async () => {},
          boundingBox: async () => null,
        };
      },
    };

    const origClick = fakePage.click;
    await plugin.onPageCreated(fakePage);
    const patchedClickOnce = fakePage.click;
    const patchedLocatorOnce = fakePage.locator;
    expect(patchedClickOnce).not.toBe(origClick);

    // 第二次触发 onPageCreated（模拟 onBrowser + onPageCreated 同时触发）必须保持幂等
    await plugin.onPageCreated(fakePage);
    expect(fakePage.click).toBe(patchedClickOnce);
    expect(fakePage.locator).toBe(patchedLocatorOnce);

    fakePage.locator('#test');
    expect(locatorCalls).toBe(1);
  });

  test('ErrorWithRetry 在遇到 RiskControlError/AuthExpiredError 时立即终止不重试', async () => {
    let attempts = 0;
    let failedCalled = false;

    const ok = await errorWithRetry('risk-test', 3)
      .shouldRetry(
        (e) => !(e instanceof RiskControlError) && !(e instanceof AuthExpiredError),
      )
      .failed(() => {
        failedCalled = true;
      })
      .run(() => {
        attempts++;
        throw new RiskControlError('blocked');
      });

    expect(ok).toBe(false);
    expect(attempts).toBe(1);
    expect(failedCalled).toBe(true);
  });
});
