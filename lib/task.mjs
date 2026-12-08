import {localCompanion} from './local-config.mjs';

export const SITE = 'https://ggtypt.nju.edu.cn';
/**
 * 场馆在南京：日期、时段、放场时刻一律按上海时区算，与本机时区无关。
 * 浏览器上下文也用它（reserve.mjs 的 timezoneId），所以本机在别的时区时，页面里看到的仍是站点时间。
 */
export const SITE_TIMEZONE = 'Asia/Shanghai';
/**
 * 项目表：键是命令行/界面用的英文名，值里的 id 是站点 venue-reservation/<id> 里的号。
 * slotMinutes 是站点表格里一个格子的长度：跑步机按半小时一格（使用须知：跑步机 0.5 小时为单位），
 * 其余项目按一小时一格。
 * slotWindow 是该场馆**当天可选时段的窗口**（表头第一格到最后一格）：每个场馆不一样，
 * 09:00 或 10:00 这类格子根本不存在，选之前就该拦住。
 * 数据来源：2026-12-03 11:17 的只读探针（逐个打开 venue-reservation/<id> 读表头，不点场地、不提交），
 * 并与 2026-12-01 09:07 的同类探针、2026-12-03 08:00 羽毛球抢场日志（当时可见 16:00-17:00…21:00-22:00）对照一致。
 * 站点若调整窗口，以页面表头为准（流程日志里的「当前可见」会写出来）。
 */
export const PROJECTS = {
  gym: {id: 129, venue: '仙林校区方肇周体育馆', projectLabel: '一层健身房', slotMinutes: 60, slotWindow: {start: '11:00', end: '22:00'}},
  pingpong: {id: 124, venue: '仙林校区方肇周体育馆', projectLabel: '乒乓球', requiresCompanion: true, slotMinutes: 60, slotWindow: {start: '16:00', end: '22:00'}},
  badminton: {id: 120, venue: '仙林校区方肇周体育馆', projectLabel: '羽毛球', requiresCompanion: true, slotMinutes: 60, slotWindow: {start: '16:00', end: '22:00'}},
  treadmill: {id: 125, venue: '仙林校区方肇周体育馆', projectLabel: '跑步机', slotMinutes: 30, slotWindow: {start: '11:00', end: '22:00'}},
  tennis: {id: 153, venue: '仙林校区室外场地', projectLabel: '室外网球场', slotMinutes: 60, slotWindow: {start: '16:00', end: '22:00'}}
};
/** 项目英文名清单，只用来拼人话提示。 */
export const PROJECT_KEYS = Object.keys(PROJECTS);
/** 该项目一个时段多少分钟。 */
export function slotMinutesOf(project) {
  return PROJECTS[project]?.slotMinutes ?? 60;
}
/** 该项目当天可选时段的窗口（`{start: '16:00', end: '22:00'}`）。 */
export function slotWindowOf(project) {
  return PROJECTS[project]?.slotWindow ?? {start: '09:00', end: '22:00'};
}
const slotUnit = minutes => (minutes === 30 ? '连续半小时' : '连续一小时');
const slotExample = minutes => (minutes === 30 ? '20:00-20:30' : '20:00-21:00');
function minutesOf(clock) {
  const [hour, minute] = String(clock).split(':').map(Number);
  return hour * 60 + minute;
}
/** 时段文本是否正好是站点网格上的一个格子：在窗口内、长度对得上、落在整点/半点上。 */
export function isSlotText(text, slotMinutes = 60, window = null) {
  const match = /^(\d{2}):(\d{2})-(\d{2}):(\d{2})$/.exec(String(text ?? '').trim());
  if (!match) return false;
  const start = minutesOf(`${match[1]}:${match[2]}`);
  const end = minutesOf(`${match[3]}:${match[4]}`);
  const step = slotMinutes === 30 ? 30 : 60;
  const open = window ? minutesOf(window.start) : 9 * 60;
  const close = window ? minutesOf(window.end) : 22 * 60;
  return end - start === slotMinutes && start >= open && end <= close &&
    start % step === 0 && end % step === 0;
}
/** 把这个窗口写成提示里用的样子：`16:00至22:00`。 */
export function slotWindowText(window) {
  return window ? `${window.start}至${window.end}` : '09:00至22:00';
}
export function shanghaiDate(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {timeZone: SITE_TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit'}).formatToParts(now);
  return ['year', 'month', 'day'].map(t => parts.find(p => p.type === t).value).join('-');
}
/**
 * 把 `20:00-21:00,21:00-22:00`（跑步机是 `20:00-20:30,20:30-21:00`）这类输入拆成时段数组：
 * 去重、**保持写下来的顺序（顺序就是优先级：先抢前面的）**，最多 4 个。
 * 只检查格式、格子长度与该项目当天的可选窗口，不检查“是否已过点”（那要用运行时的时间判断）。
 */
export function parseTimes(input, slotMinutes = 60, window = null) {
  const label = slotWindowText(window);
  const raw = String(input ?? '').replaceAll('：', ':').split(/[,，;；\s]+/).map(t => t.trim()).filter(Boolean);
  if (!raw.length) throw new Error(`时段须为${label}内的${slotUnit(slotMinutes)}，例如${slotExample(slotMinutes)}`);
  for (const time of raw) {
    if (!isSlotText(time, slotMinutes, window))
      throw new Error(`时段 ${time} 不合法：须为${label}内的${slotUnit(slotMinutes)}`);
  }
  const unique = [...new Set(raw)];
  if (unique.length > 4) throw new Error('一次最多处理4个时段');
  return unique;
}
export function makeTask(values, now = new Date()) {
  const project = values.project || 'gym';
  if (!PROJECTS[project]) throw new Error(`项目须为 ${PROJECT_KEYS.join('、')}`);
  const date = values.date === undefined || values.date === 'today' ? shanghaiDate(now) : values.date;
  if (date !== shanghaiDate(now)) throw new Error('当前版本仅预约上海时区的当天，避免误选未开放日期');
  const slotMinutes = slotMinutesOf(project);
  const window = slotWindowOf(project);
  const time = String(values.time || '').replaceAll('：', ':').replace(/\s/g, '');
  if (!isSlotText(time, slotMinutes, window))
    throw new Error(`时段须为${slotWindowText(window)}内的${slotUnit(slotMinutes)}，例如${slotExample(slotMinutes)}`);
  const endMinutes = minutesOf(time.split('-')[1]);
  const [localHour, localMinute] = new Intl.DateTimeFormat('en-GB', {
    timeZone: SITE_TIMEZONE, hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).format(now).split(':').map(Number);
  if (localHour * 60 + localMinute >= endMinutes) throw new Error('指定时段已结束');
  return {project, ...PROJECTS[project], date, time, companion: values.companion || localCompanion(), prepareOnly: !!values.prepareOnly};
}
/** 订单页上的日期写法：`2026-11-23` → `2026年11月23日`。核验与“等明细”都用它。 */
export function dateLabel(date) {
  const [year, month, day] = String(date).split('-').map(Number);
  return `${year}年${month}月${day}日`;
}
/**
 * 站点在 1–9 号会把月/日写成零填充（`2026年12月01日`），比对日期文字不能逐字全等。
 * 返回的正则同时认 `2026年12月1日` 与 `2026年12月01日`（月、日前的 0 都可选）。
 * 2026-12-01 网球实机：订单页明细其实早就渲染好了，就因为这条全等比较，流程一直当“明细没出来”，
 * 白等到 0 元支付的倒计时耗尽、订单被站点取消。
 */
export function dateLabelPattern(date) {
  const [year, month, day] = String(date).split('-').map(Number);
  return new RegExp(`${year}年0?${month}月0?${day}日`);
}
export function verifyOrder(order, task, court, url) {
  const address = new URL(url);
  const tradeNo = address.searchParams.get('tradeNo');
  if (address.origin !== SITE || !/^D\d+$/.test(tradeNo || '')) throw new Error('不是有效订单页');
  const orderDate = dateLabel(task.date);
  const datePattern = dateLabelPattern(task.date);
  const expectedTime = task.time.replace(/\s+/g, '');
  if (!order.body.includes(task.venue) || !order.body.includes(task.projectLabel) || !datePattern.test(order.body))
    throw new Error('订单的场馆、日期、项目、场号或时间与任务不一致');
  const ranges = [...new Set([...order.body.matchAll(/\d{2}:\d{2}\s*-\s*\d{2}:\d{2}/g)].map(m => m[0].replace(/\s+/g, '')))];
  if (ranges.length !== 1) throw new Error('订单包含多个或无法确认的时段');
  if (ranges[0] !== expectedTime) throw new Error('订单的场号或时间与任务不一致');
  // 场号要整块匹配（1号 不能命中 11号），页面可能写成“1号：20:00-21:00”或“1号 20:00-21:00”。
  if (!new RegExp('(?<!\\d)' + court.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?!\\d)').test(order.body))
    throw new Error('订单的场号与任务不一致');
  if (order.amount !== 0) throw new Error('订单金额不是0元，停止自动支付');
  if (!order.payable) throw new Error('订单不可支付或倒计时已结束');
  return {...task, court, tradeNo, dateLabel: orderDate, datePattern: datePattern.source};
}
