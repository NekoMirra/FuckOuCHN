import type { Browser, Cookie } from 'playwright';

import * as fs from 'fs';
import { promises as fsp } from 'fs';
import path from 'path';
import {
  API_BASE_URL,
  isAuthRedirectUrl,
  isAuthenticatedLmsUrl,
} from './config.js';

const cookieFilename = path.join(process.cwd(), '.cookies.txt');

// 需要持久化的 LMS 会话与网关 WAF Cookie
const PERSISTED_COOKIE_NAMES = [
  'session',
  'HWWAFSESID',
  'HWWAFSESTIME',
  'BENSESSCC_TAG',
];

const SAME_SITE_MAP: Record<string, Cookie['sameSite']> = {
  STRICT: 'Strict',
  LAX: 'Lax',
  NONE: 'None',
};

let cachedCookies: Array<Cookie> | null = null;
let cachedMtimeMs = -1;

interface LoginConfig {
  account?: string;
  password?: string;
  loginApi: string;
  homeApi: string;
}

function normalizeCookies(cookies: Array<Cookie>): Array<Cookie> {
  return cookies.map((raw) => {
    const cookie: any = { ...raw };
    for (const k in cookie) {
      if (cookie[k] === null) {
        cookie[k] = undefined;
      }
    }
    if (typeof cookie.sameSite === 'string') {
      cookie.sameSite = SAME_SITE_MAP[cookie.sameSite.toUpperCase()] ?? 'Lax';
    }
    return cookie as Cookie;
  });
}

function invalidateCookieCache() {
  cachedCookies = null;
  cachedMtimeMs = -1;
}

async function persistContextCookies(
  context: ReturnType<Browser['contexts']>[number],
) {
  try {
    const all = await context.cookies([API_BASE_URL]);
    const filtered = filterCookies(all, PERSISTED_COOKIE_NAMES);
    if (filtered.length > 0) {
      await storeCookies(filtered);
    }
  } catch (e) {
    console.warn('保存浏览器 Cookie 失败:', (e as any)?.message ?? e);
  }
}

async function login(browser: Browser, config: LoginConfig) {
  const context =
    browser.contexts().length == 0
      ? await browser.newContext()
      : browser.contexts()[0];

  const cookies = await restoreCookies();

  if (cookies.length != 0) {
    await context.clearCookies();

    const toRestore = filterCookies(cookies, PERSISTED_COOKIE_NAMES);
    if (toRestore.length > 0) {
      await context.addCookies(toRestore).catch(async (e) => {
        console.warn('解析Cookie文件失败:', e);
        invalidateCookieCache();
        await fsp.rm(cookieFilename, { force: true }).catch(() => void 0);
      });
    }
  }

  // Electron 多窗口 + CDP 场景：避开 UI 窗口。
  let page =
    context.pages().length == 0 ? await context.newPage() : context.pages()[0];

  for (const p of context.pages()) {
    const name = await p
      .evaluate(() => window.name)
      .then(String)
      .catch(() => '');
    if (name === 'IMS_AUTOMATION') {
      page = p;
      break;
    }
  }

  let lastGotoError: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await page.goto(config.homeApi, {
        timeout: 1000 * 30,
        waitUntil: 'domcontentloaded',
      });
      lastGotoError = undefined;
      break;
    } catch (e) {
      lastGotoError = e;
      console.warn(`⚠️ 打开首页失败（第 ${attempt + 1} 次）: ${(e as Error).message}`);
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, 3000);
      await promise;
    }
  }
  if (lastGotoError) throw lastGotoError;

  // 给 SSO 302/JS 跳转一点缓冲时间，确保判断是否停留在认证页准确
  await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => void 0);

  const currentUrl = page.url();
  const needsLogin =
    isAuthRedirectUrl(currentUrl) ||
    (config.loginApi ? currentUrl.startsWith(config.loginApi) : false);

  if (!needsLogin && isAuthenticatedLmsUrl(currentUrl)) {
    console.log('✅ 已经登录');
    await persistContextCookies(context);
    return page;
  }

  console.warn(`⚠️ 需要登录（当前页面: ${currentUrl}）`);

  const { account, password } = config;

  if (account && password) {
    try {
      // 兼容新版/旧版登录表单：尝试勾选协议并填充账号密码
      const agree = page.locator('#agreeCheckBox, input[type="checkbox"]').first();
      if ((await agree.count()) > 0 && (await agree.isVisible().catch(() => false))) {
        await agree.setChecked(true).catch(() => void 0);
      }

      const accountInput = page
        .locator(
          'input[placeholder*="登录名"], input[placeholder*="账号"], input[placeholder*="用户名"], input[name="username"], input#username',
        )
        .first();
      const passwordInput = page
        .locator(
          'input[placeholder*="密码"], input[type="password"], input[name="password"], input#password',
        )
        .first();

      if (
        (await accountInput.isVisible({ timeout: 5000 }).catch(() => false)) &&
        (await passwordInput.isVisible({ timeout: 5000 }).catch(() => false))
      ) {
        await accountInput.fill(account);
        await passwordInput.fill(password);

        const submitBtn = page
          .getByRole('button', { name: /^\s*登\s*录\s*$/ })
          .or(page.locator('button[type="submit"], input[type="submit"]'))
          .first();
        if (await submitBtn.isVisible({ timeout: 3000 }).catch(() => false)) {
          await submitBtn.click();
        }

        // 新版统一身份认证会在首次登录时弹出隐私协议确认框，不处理会一直卡在登录页
        const agreeBtn = page.locator('button:has-text("同意")').first();
        if (
          await agreeBtn
            .isVisible({ timeout: 3000 })
            .catch(() => false)
        ) {
          await agreeBtn.click().catch(() => void 0);
          console.log('ℹ️ 已确认隐私协议弹窗');
          await page
            .locator('button:has-text("登 录"), button:has-text("登录")')
            .first()
            .click({ timeout: 3000 })
            .catch(() => void 0);
        }

        console.log('ℹ️ 已自动填充登录信息，如弹出人机验证请在浏览器窗口中手动完成...');
      } else {
        console.warn('⚠️ 未识别到标准登录输入框，请在浏览器窗口中手动完成登录');
      }
    } catch (e) {
      console.warn(
        '⚠️ 自动填充登录表单失败，请直接在浏览器窗口中手动完成登录:',
        (e as any)?.message ?? e,
      );
    }
  } else {
    console.warn('缺少账号或密码, 请在浏览器窗口中手动输入登录');
  }

  // 等待跳转到新版或旧版 LMS 用户主页（兼容 /user/index、/user/index#/、/user/courses#/）
  await page.waitForURL((url) => isAuthenticatedLmsUrl(url.href), {
    timeout: 1000 * 60 * 5,
  });

  await persistContextCookies(context);
  console.log('✅ 登录成功并已缓存会话 Cookie');

  return page;
}

async function storeCookies(cookies: Array<Cookie>) {
  const normalized = normalizeCookies(cookies);
  const s = JSON.stringify(normalized);
  await fsp.writeFile(cookieFilename, s, 'utf-8');
  cachedCookies = normalized;
  try {
    const stat = await fsp.stat(cookieFilename);
    cachedMtimeMs = stat.mtimeMs;
  } catch {
    cachedMtimeMs = Date.now();
  }
}

async function restoreCookies(): Promise<Array<Cookie>> {
  try {
    const stat = await fsp.stat(cookieFilename);
    if (cachedCookies && stat.mtimeMs === cachedMtimeMs) {
      return cachedCookies;
    }
    const content = await fsp.readFile(cookieFilename, 'utf-8');
    const parsed: Cookie[] = JSON.parse(content);
    cachedCookies = normalizeCookies(parsed);
    cachedMtimeMs = stat.mtimeMs;
    return cachedCookies;
  } catch (e: any) {
    if (e?.code === 'ENOENT' || !fs.existsSync(cookieFilename)) {
      cachedCookies = [];
      cachedMtimeMs = -1;
      return [];
    }
    console.warn('读取 Cookie 缓存失败:', e?.message ?? e);
    return [];
  }
}

/**
 * @param cookies Cookie数组
 * @param names 需要哪些Cookie匹配的name
 * @returns 过滤后符合names的Cookie数组
 */
function filterCookies(cookies: Array<Cookie>, names: string[]) {
  const nameSet = new Set(names);
  return cookies.filter((cookie) => nameSet.has(cookie.name));
}

export {
  LoginConfig,
  PERSISTED_COOKIE_NAMES,
  filterCookies,
  login,
  restoreCookies,
  storeCookies,
  persistContextCookies,
  invalidateCookieCache,
};
