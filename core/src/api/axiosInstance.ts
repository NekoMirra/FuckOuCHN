import axios, { AxiosError, HttpStatusCode } from 'axios';
import http from 'http';
import https from 'https';
import { HttpsProxyAgent } from 'https-proxy-agent';
import Config, { API_BASE_URL } from '../config.js';
import { restoreCookies } from '../login.js';

export class AuthExpiredError extends Error {
  constructor(message = '登录会话已过期或未登录，请重新登录') {
    super(message);
    this.name = 'AuthExpiredError';
  }
}

export class RiskControlError extends Error {
  constructor(message = '检测到风控/网关拦截 (HTTP 418/403)，请暂停后重试') {
    super(message);
    this.name = 'RiskControlError';
  }
}

// 复用 TCP/TLS 连接池，避免每次 API 请求重复握手
// 站点 WAF 按新建 TLS 连接数限流，单连接 keep-alive 复用最稳（实测 6 连全通，单次 100ms）
const sharedHttpAgent = new http.Agent({
  keepAlive: true,
  maxSockets: 1,
  keepAliveMsecs: 60000,
});

const sharedHttpsAgent = new https.Agent({
  keepAlive: true,
  maxSockets: 1,
  keepAliveMsecs: 60000,
});

const DEFAULT_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36',
  Accept: 'application/json, text/plain, */*',
  'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
  Origin: API_BASE_URL,
  Referer: `${API_BASE_URL}/user/index`,
  Pragma: 'no-cache',
  'Cache-Control': 'no-cache',
  'sec-ch-ua-platform': '"Windows"',
  'sec-ch-ua':
    '"Not A(Brand";v="8", "Chromium";v="136", "Google Chrome";v="136"',
  'sec-ch-ua-mobile': '?0',
  'Sec-Fetch-Site': 'same-origin',
  'Sec-Fetch-Mode': 'cors',
  'Sec-Fetch-Dest': 'empty',
  dnt: '1',
  'sec-gpc': '1',
};

function parseCookieString(raw: string): Array<[string, string]> {
  const pairs: Array<[string, string]> = [];
  for (const seg of String(raw ?? '').split(';')) {
    const trimmed = seg.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    pairs.push([trimmed.slice(0, eq).trim(), trimmed.slice(eq + 1).trim()]);
  }
  return pairs;
}

// axios 内置 proxy 每次请求新建连接，站点 WAF 会按新建连接数限流并断开（ECONNRESET）；
// 用共享的代理 agent 维持 keep-alive 连接池，避免触发限流
// maxSockets 控制在 1：实测同一出口第 5 条新建连接开始被重置，单连接复用最稳
let proxyAgent: HttpsProxyAgent<string> | undefined;
function getProxyAgent(proxy: { host: string; port: number } | undefined) {
  if (!proxy) return undefined;
  if (!proxyAgent) {
    proxyAgent = new HttpsProxyAgent(`http://${proxy.host}:${proxy.port}`, {
      keepAlive: true,
      maxSockets: 1,
      keepAliveMsecs: 60000,
    });
  }
  return proxyAgent;
}

function newAxiosInstance(url: string = '') {
  if (url) url = '/' + url;

  const proxy = Config.proxy;
  const agent = getProxyAgent(proxy);

  const axiosInstance = axios.create({
    baseURL: `${API_BASE_URL}/api${url}`,
    withCredentials: true,
    timeout: 20000,
    httpsAgent: agent ?? sharedHttpsAgent,
    httpAgent: sharedHttpAgent,
    headers: { ...DEFAULT_HEADERS },
  });

  axiosInstance.interceptors.request.use(async (config) => {
    const cookieMap = new Map<string, string>();

    const restored = await restoreCookies();
    for (const cookie of restored) {
      if (cookie.name && cookie.value != null) {
        cookieMap.set(cookie.name, cookie.value);
      }
    }

    const sources = [
      axiosInstance.defaults.headers['Cookie'],
      axiosInstance.defaults.headers.common?.['Cookie'],
      config.headers?.['Cookie'],
    ];

    for (const src of sources) {
      if (typeof src === 'string' && src.trim()) {
        for (const [k, v] of parseCookieString(src)) {
          cookieMap.set(k, v);
        }
      }
    }

    if (cookieMap.size > 0) {
      config.headers['Cookie'] = Array.from(cookieMap.entries())
        .map(([k, v]) => `${k}=${v}`)
        .join('; ');
    }

    return config;
  });

  axiosInstance.interceptors.response.use(
    async (response) => {
      switch (response.status) {
        case HttpStatusCode.Found: {
          throw new AuthExpiredError('接口返回 302 重定向，登录会话可能已失效');
        }
        case HttpStatusCode.BadRequest: {
          const detail = response.data?.message ?? response.data;
          throw new Error(`API 请求参数异常 (HTTP 400): ${String(detail ?? '')}`);
        }
      }
      return response;
    },
    async (error: AxiosError) => {
      const status = error.response?.status;
      if (status === HttpStatusCode.Unauthorized) {
        return Promise.reject(new AuthExpiredError('API 返回 401 未授权，请重新登录'));
      }
      if (status === 418) {
        return Promise.reject(
          new RiskControlError('网关返回 HTTP 418 (WAF 拦截)，已暂停请求以保护账号'),
        );
      }

      // 代理链路会间歇性重置空闲连接；幂等请求自动重试，非幂等请求交给上层控制
      const config = error.config as (typeof error.config & { __retryCount?: number }) | undefined;
      const retriable =
        !error.response &&
        ['ECONNRESET', 'ECONNABORTED', 'ETIMEDOUT', 'EPIPE', 'EAI_AGAIN'].includes(
          String(error.code ?? ''),
        );
      // WAF 在建连阶段拒绝时，短退避会连续撞同一窗口，需要更长的梯度
      const isHandshakeFailure =
        error instanceof Error && error.message.includes('secure TLS connection');
      if (retriable && config && ['get', 'head'].includes(String(config.method))) {
        config.__retryCount = (config.__retryCount ?? 0) + 1;
        const limit = isHandshakeFailure ? 8 : 6;
        if (config.__retryCount <= limit) {
          const { promise, resolve } = Promise.withResolvers<void>();
          const backoff = isHandshakeFailure
            ? Math.min(30000, 3000 * config.__retryCount)
            : Math.min(10000, 1000 * config.__retryCount);
          setTimeout(resolve, backoff);
          await promise;
          return axiosInstance.request(config);
        }
      }
      return Promise.reject(error);
    },
  );

  return axiosInstance;
}

export { newAxiosInstance, sharedHttpAgent, sharedHttpsAgent };
