import chalk from 'chalk';
import 'dotenv/config';

const BASE_SSO_URL = (process.env._SSO_BASE_URL || 'https://iam.pt.ouchn.cn/am').replace(
  /\/+$/,
  '',
);

const API_BASE_URL = (process.env._API_BASE_URL || 'https://lms.ouchn.cn').replace(
  /\/+$/,
  '',
);

const API_ORIGIN = (() => {
  try {
    return new URL(API_BASE_URL).origin;
  } catch {
    return 'https://lms.ouchn.cn';
  }
})();

const { _PROXY_HOST: host, _PROXY_PORT: port } = process.env;
const { _API: api, _KEY: key, _MODEL: model, _Qps } = process.env;

const parseBoundedNumber = (
  raw: string | undefined,
  defaultVal: number,
  min: number,
  max: number,
): number => {
  if (raw == null || raw.trim() === '') return defaultVal;
  const n = Number(raw);
  if (!Number.isFinite(n)) return defaultVal;
  return Math.min(max, Math.max(min, n));
};

const qps = parseBoundedNumber(_Qps, 1, 0.1, 100);
const playRate = parseBoundedNumber(process.env._PLAY_RATE, 8, 0.5, 16);
const totalPoints = parseBoundedNumber(process.env._TOTAL_POINTS, 100, 0, 100);
const examMaxRetries = Math.floor(
  parseBoundedNumber(process.env._EXAM_MAX_RETRIES, 2, 0, 20),
);

const { _ACCOUNT: account, _PASSWORD: password } = process.env;

// 功能开关
const parseEnvBool = (val: string | undefined, defaultVal: boolean): boolean => {
  if (val === undefined || val === '') return defaultVal;
  const v = val.trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes' || v === 'on';
};

const {
  _ENABLE_VIDEO,
  _ENABLE_EXAM,
  _ENABLE_PAGE,
  _ENABLE_MATERIAL,
  _ENABLE_FORUM,
  _ENABLE_WEBLINK,
  _ENABLE_CLASSROOM,
  _ENABLE_HOMEWORK,
  _ENABLE_TENCENT_MEETING,
} = process.env;

/**
 * 判断 URL 是否为登录/认证跳转页（兼容新版 Keycloak lms-identity.ouchn.cn 及旧版 iam.pt.ouchn.cn）。
 */
function isAuthRedirectUrl(rawUrl: string): boolean {
  if (!rawUrl) return false;
  const lower = rawUrl.toLowerCase();
  if (
    lower.startsWith(BASE_SSO_URL.toLowerCase()) ||
    lower.includes('iam.pt.ouchn.cn') ||
    lower.includes('lms-identity.ouchn.cn') ||
    lower.includes('/auth/realms/') ||
    lower.includes('/protocol/cas/login') ||
    lower.includes('/broker/oauth2-client/')
  ) {
    return true;
  }
  try {
    const u = new URL(rawUrl);
    if (u.origin !== API_ORIGIN) return true;
    return /\/(login|sso|auth)\b/i.test(u.pathname);
  } catch {
    return false;
  }
}

/**
 * 判断 URL 是否已处于已登录的 LMS 站点主页/用户页。
 */
function isAuthenticatedLmsUrl(rawUrl: string): boolean {
  if (!rawUrl || isAuthRedirectUrl(rawUrl)) return false;
  try {
    const u = new URL(rawUrl);
    return u.origin === API_ORIGIN && u.pathname.startsWith('/user');
  } catch {
    return false;
  }
}

const Config = {
  user: {
    account,
    password,
  },
  urls: {
    login: () => BASE_SSO_URL,
    user: () => `${API_BASE_URL}/user`,
    course: () => `${API_BASE_URL}/course`,
    // 适配新版登录主页 URL（兼容 /user/index、/user/index#/ 与 /user/courses#/）
    home: () => `${Config.urls.user()}/index`,
    userCourses: () => `${API_BASE_URL}/user/courses#/`,
    isAuthRedirectUrl,
    isAuthenticatedLmsUrl,
  },
  proxy:
    host && port && Number.isFinite(Number(port))
      ? { host, port: Number(port) }
      : void 0,
  ai: { api, key, model, qps },
  // 功能开关（细粒度控制）
  features: {
    enableVideo: parseEnvBool(_ENABLE_VIDEO, true),
    enableExam: parseEnvBool(_ENABLE_EXAM, true),
    enableClassroom: parseEnvBool(_ENABLE_CLASSROOM, true),
    enablePage: parseEnvBool(_ENABLE_PAGE, true),
    enableMaterial: parseEnvBool(_ENABLE_MATERIAL, true),
    enableForum: parseEnvBool(_ENABLE_FORUM, true),
    enableWebLink: parseEnvBool(_ENABLE_WEBLINK, true),
    enableHomework: parseEnvBool(_ENABLE_HOMEWORK, true),
    enableTencentMeeting: parseEnvBool(_ENABLE_TENCENT_MEETING, true),
    strictCompletionCheck: parseEnvBool(process.env._STRICT_COMPLETION_CHECK, false),
  },

  browser: {
    headless: parseEnvBool(process.env._HEAD_LESS, false),
    slowMo() {
      const a = parseBoundedNumber(process.env._SLOW_MO_MIN, 6000, 0, 60000);
      const b = parseBoundedNumber(process.env._SLOW_MO_MAX, 9000, 0, 60000);
      const min = Math.min(a, b);
      const max = Math.max(a, b);
      return Math.floor(Math.random() * (max - min + 1)) + min;
    },
  },
  playRate,
  totalPoints,
  examMaxRetries,
};

function printConfigStatus() {
  console.log('\n========== 功能开关 ==========');
  console.log(
    '📹 视频刷课 (online_video/lesson/lesson_replay/slide):',
    Config.features.enableVideo ? '✅ 开启' : '❌ 关闭',
  );
  console.log('📝 考试答题 (exam):', Config.features.enableExam ? '✅ 开启' : '❌ 关闭');
  console.log(
    '📝 随堂测试 (classroom):',
    Config.features.enableClassroom ? '✅ 开启' : '❌ 关闭',
  );
  console.log('📄 页面浏览 (page):', Config.features.enablePage ? '✅ 开启' : '❌ 关闭');
  console.log(
    '📚 参考资料 (material):',
    Config.features.enableMaterial ? '✅ 开启' : '❌ 关闭',
  );
  console.log('💬 讨论论坛 (forum):', Config.features.enableForum ? '✅ 开启' : '❌ 关闭');
  console.log(
    '🔗 线上链接 (web_link):',
    Config.features.enableWebLink ? '✅ 开启' : '❌ 关闭',
  );
  console.log(
    '📋 作业处理 (homework):',
    Config.features.enableHomework ? '✅ 开启' : '❌ 关闭',
  );
  console.log(
    '🎥 腾讯会议 (tencent_meeting):',
    Config.features.enableTencentMeeting ? '✅ 开启' : '❌ 关闭',
  );
  console.log('================================\n');
  console.log('视频倍速:', Config.playRate);
  console.log('考试分数及格线(百分比):', Config.totalPoints);
  console.log('考试最多重试次数:', Config.examMaxRetries);

  if (Config.browser.headless) {
    console.log('无头模式已启用');
  }

  if (Config.ai && Config.ai.api && Config.ai.key && Config.ai.model) {
    console.log('AI已启用:');
    console.log('API', Config.ai.api);
    console.log('Key', '*'.repeat(Math.min(16, Config.ai.key.length)));
    console.log('Model', Config.ai.model);
    console.log('QPS', Config.ai.qps);
  }

  if (Config.proxy) {
    console.log(
      '代理:',
      chalk.green(`http://${Config.proxy.host}:${Config.proxy.port}`),
    );
  }
}

export default Config;

export {
  API_BASE_URL,
  BASE_SSO_URL,
  isAuthRedirectUrl,
  isAuthenticatedLmsUrl,
  printConfigStatus,
};
