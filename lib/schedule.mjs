import {SITE, SITE_TIMEZONE} from './task.mjs';

// 定时启动：站点时区（上海）全年固定 UTC+8、没有夏令时，所以可以直接用 UTC 换算。
const OFFSET_MS = 8 * 3600 * 1000;

function shanghaiParts(now) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: SITE_TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
  }).formatToParts(now);
  const get = type => Number(parts.find(p => p.type === type).value);
  return {year: get('year'), month: get('month'), day: get('day'), hour: get('hour'), minute: get('minute'), second: get('second')};
}

/** 上海时区某个时刻转成 epoch 毫秒。 */
export function shanghaiEpoch({year, month, day, hour = 0, minute = 0, second = 0}) {
  return Date.UTC(year, month - 1, day, hour, minute, second) - OFFSET_MS;
}

/** 把 epoch 毫秒格式化回上海时间，便于日志。 */
export function formatShanghai(ms) {
  const p = shanghaiParts(new Date(ms));
  const pad = value => String(value).padStart(2, '0');
  return `${p.year}-${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)}:${pad(p.second)}`;
}

/**
 * 解析 `--start-at 08:00[:00]`：今天这个点还没到就用今天，已经过了（或刚好是现在）就用明天。
 * 返回 {at, sameDay, label}；格式不对抛错。
 */
export function parseStartAt(text, now = new Date()) {
  const match = /^(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(String(text ?? '').trim());
  if (!match) throw new Error('start-at 须写成 HH:MM 或 HH:MM:SS，例如 08:00');
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  const second = Number(match[3] || 0);
  if (hour > 23 || minute > 59 || second > 59) throw new Error('start-at 的时间超出范围');
  const today = shanghaiParts(now);
  let at = shanghaiEpoch({year: today.year, month: today.month, day: today.day, hour, minute, second});
  let sameDay = at > now.getTime();
  if (!sameDay) {
    at += 24 * 3600 * 1000;
    sameDay = false;
  }
  return {at, sameDay, label: formatShanghai(at)};
}

/** 剩余时间的中文描述，用于日志与进度提示。 */
export function describeDelay(ms) {
  const total = Math.max(0, Math.round(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours) return `${hours}小时${minutes}分${seconds}秒`;
  if (minutes) return `${minutes}分${seconds}秒`;
  return `${seconds}秒`;
}

/**
 * 心跳频率：定时离得远时不必每 30 秒报一次（2026-11-25 那晚 7 小时打了 844 条、日志 100KB），
 * 但进入最后半小时要恢复 30 秒一条——那时人就在旁边看着。见 docs/rush-optimization.md 的 A4。
 */
export const HEARTBEAT_NEAR_WINDOW_MS = 30 * 60 * 1000;
export const HEARTBEAT_CALM_MS = 600000;
export const HEARTBEAT_NEAR_MS = 30000;

/** 按“还差多久”给心跳间隔：还有半小时以上用 10 分钟，进了半小时恢复 30 秒。 */
export function heartbeatCadenceMs(left) {
  return left > HEARTBEAT_NEAR_WINDOW_MS ? HEARTBEAT_CALM_MS : HEARTBEAT_NEAR_MS;
}

/**
 * 抢场窗口：把 `--start-at` 当作“放场时刻”T。提前 RELEASE_LEAD_MS 开始盯表，
 * 最多盯 RELEASE_WINDOW_MS —— 2026-11-25 设成 08:00:49 白让 49 秒，而站点放场是 08:00；
 * 窗口内不能把“还没放场”当成“已约满”。见 docs/rush-optimization.md 的 B 段。
 */
export const RELEASE_LEAD_MS = 2000;
export const RELEASE_WINDOW_MS = 20000;
/** 盯表间隔：读一次表只要几十毫秒，放场那一两秒里站点数据随时会变。 */
export const RELEASE_POLL_MS = 180;
/** 表格压根没渲染出来时的重载间隔；窗口内 reload 一次要几百毫秒，所以只在必要时做。 */
export const RELEASE_RELOAD_MS = 600;

/**
 * 从 HTTP Date 响应头算“本机与站点差多少毫秒”（站点给的是秒级时间，所以只有 ±500ms 分辨率）。
 * sentAt 是发请求前的本机毫秒，receivedAt 是收到响应后的本机毫秒。
 */
export function clockOffsetFrom(dateHeader, sentAt, receivedAt = Date.now()) {
  const site = Date.parse(dateHeader);
  if (!Number.isFinite(site)) return null;
  const localAtSite = sentAt + (receivedAt - sentAt) / 2;
  return Math.round(site - localAtSite);
}

/** 读一次站点时钟；纯属参考信息，失败就返回 null，绝不影响抢场。 */
export async function readSiteClockOffset({url = SITE, timeoutMs = 3000} = {}) {
  const sentAt = Date.now();
  try {
    const response = await fetch(url, {method: 'HEAD', signal: AbortSignal.timeout(timeoutMs)});
    return clockOffsetFrom(response.headers.get('date'), sentAt, Date.now());
  } catch {
    return null;
  }
}

/** 定时离得远时不要一直开着浏览器：留 LEAD_MS 余量给“开窗口 + 自动登录 + 预热识别服务”。 */
export const OPEN_LEAD_MS = 180000;
/** 距离开始不足这个时间就直接开浏览器，省得干等两分钟。 */
export const OPEN_SOON_MS = 240000;

/**
 * 该在什么时刻打开浏览器。
 * 没有定时、或马上就到 → 立刻；定时还早 → 开始前 OPEN_LEAD_MS 再打开。
 */
export function browserOpenAt(startAt, now = Date.now()) {
  if (!startAt || !Number.isFinite(startAt.at)) return now;
  return startAt.at - now > OPEN_SOON_MS ? startAt.at - OPEN_LEAD_MS : now;
}

/** 本机时区：只用来提示，不参与任何时间计算。 */
export function localTimezone() {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || '';
}

/**
 * 本机时区与站点时区的对照，写进启动日志。
 * 脚本全程按上海时间算；本机在别的时区时把两边都写出来，免得照着本机时钟误判“今天还早”。
 */
export function timezoneNotice(now = new Date(), local = localTimezone()) {
  return {local, site: SITE_TIMEZONE, differs: local !== SITE_TIMEZONE, shanghaiNow: formatShanghai(now.getTime())};
}
