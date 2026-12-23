import fs from 'node:fs';
import path from 'node:path';

/**
 * 已知无法完成的活动清单。
 * 站点对 submit_limit=0 的练习卷、接口标记已读不生效的问卷/词汇表、无法回放的直播课
 * 永远保留在「未完成」列表里，重启后会再次被拉出来重试，白烧请求。
 * 缓存 12 小时过期，避免站点规则变化后永久跳过。
 */
const CACHE_PATH = path.resolve(process.cwd(), 'test-results', 'skip-cache.json');
const TTL_MS = 12 * 60 * 60 * 1000;

type SkipEntry = { reason: string; ts: number };
type SkipMap = Record<string, SkipEntry>;

let cache: SkipMap | undefined;

function load(): SkipMap {
  if (cache) return cache;
  cache = {};
  if (!fs.existsSync(CACHE_PATH)) return cache;
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(CACHE_PATH, 'utf8'));
    if (raw && typeof raw === 'object') {
      cache = raw as SkipMap;
    }
  } catch (error) {
    // 缓存损坏只会导致多跑一次，按空表继续并明确记录
    console.warn('⚠️ 跳过缓存读取失败，按空表处理:', error);
    cache = {};
  }
  return cache;
}

function save(): void {
  try {
    fs.mkdirSync(path.dirname(CACHE_PATH), { recursive: true });
    fs.writeFileSync(CACHE_PATH, JSON.stringify(load(), null, 2));
  } catch (error) {
    console.warn('⚠️ 跳过缓存写入失败:', error);
  }
}

/** 该活动在有效期内是否已被判定无法完成 */
function isSkipped(activityId: number): boolean {
  const entry = load()[String(activityId)];
  if (!entry?.ts) return false;
  return Date.now() - entry.ts < TTL_MS;
}

/** 记录一个已知无法完成的活动，过期后自动重新尝试 */
function markSkipped(activityId: number, reason: string): void {
  const map = load();
  map[String(activityId)] = { reason: reason.slice(0, 120), ts: Date.now() };
  save();
}

export { isSkipped, markSkipped };
