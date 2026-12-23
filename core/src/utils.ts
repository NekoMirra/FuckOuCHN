import type { Page } from 'playwright';
import ReadLine from 'readline';

const MAX_DEBUG_NET_SEEN = 2000;

const HTML_NAMED_ENTITIES: Record<string, string> = {
  nbsp: ' ',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  '#39': "'",
  mdash: '—',
  ndash: '–',
  ldquo: '“',
  rdquo: '”',
  lsquo: '‘',
  rsquo: '’',
  hellip: '…',
  times: '×',
  divide: '÷',
  plusmn: '±',
  copy: '©',
  reg: '®',
  middot: '·',
};

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function envBool(name: string, defaultVal = false) {
  const v = String(process.env[name] ?? '').trim().toLowerCase();
  if (!v) return defaultVal;
  return v === '1' || v === 'true' || v === 'yes' || v === 'on';
}

/**
 * 从新版/旧版国开学习网 URL 中提取 courseId 与 activityId。
 * 支持格式：
 * - /course/123/learning-activity#/456
 * - /course/123/learning-activity/full-screen#/456
 * - /course/123/learning-activity/full-screen#/exam/456
 * - /course/123/learning-activity/full-screen#/learning-activity/456
 * - /exam/456/subjects
 * - ?activity_id=456
 */
function extractActivityIdsFromUrl(rawUrl: string): {
  courseId: number | null;
  activityId: number | null;
} {
  let courseId: number | null = null;
  let activityId: number | null = null;

  try {
    const u = new URL(rawUrl);
    const cidMatch = u.pathname.match(/\/courses?\/(\d+)/i);
    if (cidMatch) courseId = Number(cidMatch[1]);

    const hash = u.hash || '';
    const hashMatch =
      hash.match(/#\/(?:exam|learning-activity|classroom|homework)\/(\d+)/i) ||
      hash.match(/#\/(\d+)(?:$|[/?#])/);
    if (hashMatch) {
      activityId = Number(hashMatch[1]);
    }

    if (!activityId) {
      const pathExamMatch = u.pathname.match(/\/exams?\/(\d+)/i);
      if (pathExamMatch) activityId = Number(pathExamMatch[1]);
    }

    if (!activityId) {
      const qid = u.searchParams.get('activity_id') ?? u.searchParams.get('id');
      if (qid && /^\d+$/.test(qid)) activityId = Number(qid);
    }
  } catch {
    const cidMatch = rawUrl.match(/\/courses?\/(\d+)/i);
    if (cidMatch) courseId = Number(cidMatch[1]);
    const aidMatch =
      rawUrl.match(/#\/(?:exam|learning-activity|classroom|homework)\/(\d+)/i) ||
      rawUrl.match(/#\/(\d+)(?:$|[/?#])/);
    if (aidMatch) activityId = Number(aidMatch[1]);
  }

  return {
    courseId: Number.isFinite(courseId) ? courseId : null,
    activityId: Number.isFinite(activityId) ? activityId : null,
  };
}

function attachDebugNetwork(page: Page) {
  if (!envBool('_DEBUG_NET', false)) return;

  const seen = new Set<string>();
  const shouldLogUrl = (url: string) => url.includes('/api/');
  const markSeen = (key: string): boolean => {
    if (seen.has(key)) return false;
    if (seen.size >= MAX_DEBUG_NET_SEEN) {
      seen.clear();
    }
    seen.add(key);
    return true;
  };

  page.on('request', (req) => {
    const url = req.url();
    if (!shouldLogUrl(url)) return;
    const key = `REQ:${req.method()}:${url}`;
    if (!markSeen(key)) return;
    console.log(`[net] → ${req.method()} ${url}`);
  });

  page.on('response', async (res) => {
    const url = res.url();
    if (!shouldLogUrl(url)) return;
    const key = `RES:${res.status()}:${url}`;
    if (!markSeen(key)) return;

    const ct = (res.headers()['content-type'] ?? '').toLowerCase();
    let extra = '';

    if (ct.includes('application/json')) {
      try {
        const json = await res.json();
        const keys =
          json && typeof json === 'object' ? Object.keys(json).slice(0, 20) : [];
        extra = keys.length ? ` keys=[${keys.join(',')}]` : '';
      } catch {
        // ignore json parse failures
      }
    }

    console.log(`[net] ← ${res.status()} ${url}${extra}`);
  });

  page.on('requestfailed', (req) => {
    const url = req.url();
    if (!shouldLogUrl(url)) return;
    console.warn(`[net] ✖ ${req.method()} ${url} ${req.failure()?.errorText ?? ''}`);
  });
}

/**
 * 安全包装 page.waitForFunction：
 * 修复 Playwright 参数顺序：第 2 参数为 arg，第 3 参数才是 options（timeout/polling）。
 */
async function safeWaitForFunction(
  page: Page,
  fn: () => unknown,
  options?: { timeout?: number; polling?: number | 'raf' },
): Promise<boolean> {
  try {
    await page.waitForFunction(fn, undefined, options ?? { timeout: 15000 });
    return true;
  } catch (e) {
    const msg = (e as any)?.message ?? String(e);
    if (msg && msg.includes('Timeout')) {
      console.warn('⚠️ safeWaitForFunction 超时：', msg);
      return false;
    }
    console.error('❌ safeWaitForFunction 错误：', msg);
    return false;
  }
}

/**
 * 因为 vue/angular 动态加载, 上方使用了 ngProgress 库显示进度
 * 根据 ngProgress 的宽度/透明度判断页面是否加载完成。
 * 若页面不存在 #ngProgress 元素，不死等 30 秒，直接快速通过。
 */
async function waitForSPALoaded(page: Page, timeoutMs = 15000) {
  await page.waitForLoadState('domcontentloaded');

  const ok = await safeWaitForFunction(
    page,
    () => {
      const progressBar = document.querySelector<HTMLElement>('#ngProgress');
      if (!progressBar) return document.readyState !== 'loading';
      const { width, opacity, display } = progressBar.style;
      return width === '0%' || width === '' || opacity === '0' || display === 'none';
    },
    { timeout: timeoutMs, polling: 100 },
  );

  if (!ok) {
    console.warn('⚠️ waitForSPALoaded 超时（或检测失败），将继续执行。');
  }

  // 给 SPA 微任务/首屏渲染一个轻量稳定窗口
  await page.waitForTimeout(100);
}

function input(query: string) {
  const rl = ReadLine.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  return new Promise<string>((resolve) => {
    rl.question(query, (answer) => {
      rl.close();
      resolve(answer);
    });
  });
}

/**
 * 纯 JS 将 HTML 片段转为纯文本，避免逐条通过 Playwright CDP 调用 page.evaluate 带来的巨大通信开销。
 */
function stripHtmlToText(html: string): string {
  if (!html) return '';
  if (!html.includes('<') && !html.includes('&')) {
    return html.trim();
  }

  const withoutScripts = html
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6]|blockquote)>/gi, '\n')
    .replace(/<[^>]+>/g, '');

  const decoded = withoutScripts.replace(
    /&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g,
    (match, entity: string) => {
      if (entity.startsWith('#x') || entity.startsWith('#X')) {
        const cp = parseInt(entity.slice(2), 16);
        return Number.isFinite(cp) ? String.fromCodePoint(cp) : match;
      }
      if (entity.startsWith('#')) {
        const cp = parseInt(entity.slice(1), 10);
        return Number.isFinite(cp) ? String.fromCodePoint(cp) : match;
      }
      return HTML_NAMED_ENTITIES[entity.toLowerCase()] ?? match;
    },
  );

  return decoded
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * 保留既有签名以兼容外部调用，内部改为纯 JS 解析（零 CDP 开销）。
 */
async function parseDOMText(_page: Page, str: string): Promise<string> {
  return stripHtmlToText(str);
}

class ErrorWithRetry {
  private failedTask: (e: any) => Promise<void> | void = (e) => {
    throw e;
  };
  private retryTask: () => Promise<void> | void = async () => {};
  private shouldRetryPredicate: (e: any) => boolean = () => true;

  constructor(
    private taskName: string,
    private maxCnt: number,
  ) {}

  async run(task: () => Promise<void> | void): Promise<boolean> {
    let lastError: any;

    for (let i = 0; i < this.maxCnt; i++) {
      try {
        await task();
        return true;
      } catch (e) {
        lastError = e;
        console.warn(
          `任务: ${this.taskName} 执行失败, 重试: ${i + 1}/${this.maxCnt}, 错误: ${e}`,
        );

        if (!this.shouldRetryPredicate(e)) {
          break;
        }

        if (i < this.maxCnt - 1) {
          try {
            await this.retryTask();
          } catch (retryError) {
            console.warn(`重试任务执行失败: ${retryError}`);
          }
        }
      }
    }

    console.error(`任务: ${this.taskName} 执行失败, 并且达到最大重试次数.`);
    await this.failedTask(lastError);
    return false;
  }

  shouldRetry(predicate: (e: any) => boolean) {
    this.shouldRetryPredicate = predicate;
    return this;
  }

  failed(callback: (e: any) => Promise<void> | void) {
    this.failedTask = callback;
    return this;
  }

  retry(callback: () => Promise<void> | void) {
    this.retryTask = callback;
    return this;
  }
}

function errorWithRetry(taskName: string, maxCnt: number) {
  return new ErrorWithRetry(taskName, maxCnt);
}

export {
  sleep,
  input,
  waitForSPALoaded,
  safeWaitForFunction,
  stripHtmlToText,
  parseDOMText,
  extractActivityIdsFromUrl,
  errorWithRetry,
  attachDebugNetwork,
  envBool,
};
