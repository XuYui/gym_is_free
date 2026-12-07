// 订单页可能出现在当前标签页，也可能被站点用 window.open 新开一个标签页；
// 统一在这里找，避免只盯着初始 page 等到超时。
export const SITE_ORIGIN = 'https://ggtypt.nju.edu.cn';

/**
 * 场级拒绝：这一枪抢的那个场被别人拿走了。换一个空场再试是有意义的，
 * 所以这类文案由调用方转成“可重试”，而不是放弃整个时段。
 */
export const COURT_FAILURE_HINTS = [
  '已被预约', '已被预定', '已被占用', '已被抢', '已被他人', '已被别人', '已被其他', '已预定', '手慢', '请重新选择'
];

/**
 * 窗口级拒绝：站点还没到放场时间，这一枪太早了。既不是场被抢、也不该把时段判死——
 * 抢场窗口里遇到它就回去继续盯表（见 docs/rush-optimization.md 的 B4）。
 * 注意「当前时间不可预约」要在「不可预约」之前判，所以它的完整写法也放在这里。
 */
export const WINDOW_FAILURE_HINTS = [
  '未到预约时间', '没到预约时间', '预约未开始', '预约尚未开始', '不在预约时间', '未开放', '暂未开放', '当前时间不可预约'
];

/**
 * 时段级拒绝：整个时段本身就下不了单（满了、重复、过期、站点繁忙），换场也没用，不再重试。
 */
export const SLOT_FAILURE_HINTS = [
  '已约满', '已售完', '名额已满', '重复预约', '订单已存在', '不可预约', '系统繁忙', '超出可预约', '已经过期', '预约失败', '操作失败'
];

/** 全部拒绝文案（窗口级、场级与时段级的并集）；出现这些就不必再干等订单页。 */
export const FAILURE_HINTS = [...WINDOW_FAILURE_HINTS, ...COURT_FAILURE_HINTS, ...SLOT_FAILURE_HINTS];

/**
 * 一条拒绝文案属于哪一类：'window'（还没放场，继续等）／'court'（换场还能再试）／'slot'（这个时段没戏）。
 * 先判窗口级（措辞最具体），再判时段级：万一站点把「该场地已被预约，该时段已约满」写在一句里，按“没戏”处理更保守。
 */
export function classifyFailure(text) {
  const value = String(text ?? '');
  if (WINDOW_FAILURE_HINTS.some(hint => value.includes(hint))) return 'window';
  if (SLOT_FAILURE_HINTS.some(hint => value.includes(hint))) return 'slot';
  if (COURT_FAILURE_HINTS.some(hint => value.includes(hint))) return 'court';
  return 'unknown';
}

const ALERT_SELECTOR = [
  '.ivu-message-notice-content', '.ivu-message', '.ivu-notice-notice-content', '.ivu-notice',
  '.ivu-modal-confirm-body', '.ivu-modal-confirm', '.ivu-modal-body'
].join(', ');

/** 从网址里取订单号；不是本站的订单页则返回 null。 */
export function orderTradeNo(raw) {
  let url;
  try { url = raw instanceof URL ? raw : new URL(String(raw)); } catch { return null; }
  if (url.origin !== SITE_ORIGIN) return null;
  const fromHash = url.hash.includes('?') ? new URLSearchParams(url.hash.slice(url.hash.indexOf('?'))).get('tradeNo') : null;
  const tradeNo = url.searchParams.get('tradeNo') || fromHash || '';
  return /^D\d+$/.test(tradeNo) ? tradeNo : null;
}

/**
 * 在当前浏览器上下文里找已经打开的订单页。
 * `pageOwner`／`ownerKey`：并行运行时每张页都有主人，别人的订单页不能拿——同时下单的两个任务
 * 各自会开一张订单页，抓错了就会去核验、支付别人的订单，自己的订单反而没人管。
 */
export function findOrderPage(context, {pageOwner, ownerKey} = {}) {
  for (const page of context.pages()) {
    if (page.isClosed()) continue;
    const owner = pageOwner?.get(page);
    if (owner && owner !== ownerKey) continue;
    if (orderTradeNo(page.url())) return page;
  }
  return null;
}

/** 找到就**立刻**认领（同步完成）：两个任务同时轮询时，不能都抓住同一张订单页。 */
export function claimOrderPage(context, {pageOwner, ownerKey} = {}) {
  const page = findOrderPage(context, {pageOwner, ownerKey});
  if (page && pageOwner && ownerKey) pageOwner.set(page, ownerKey);
  return page;
}

/**
 * 等订单页出现（同标签跳转或新开标签都算）。
 * 返回找到的 page，后续读写都必须在这个 page 上做。
 */
export async function waitForOrderPage(context, {timeoutMs = 600000, intervalMs = 250, pageOwner, ownerKey} = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const page = claimOrderPage(context, {pageOwner, ownerKey});
    if (page) {
      await page.bringToFront().catch(() => {});
      return page;
    }
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
  throw new Error('等待订单页超时：没有出现带订单号的订单页');
}

/** 收集指定标签页上可见的提示条/弹窗文字（站点用 ivu-message 之类的浮层报错）。 */
async function readAlerts(pages) {
  const texts = new Set();
  for (const page of pages) {
    if (page.isClosed()) continue;
    try {
      const found = await page.evaluate(selector => [...document.querySelectorAll(selector)]
        .filter(element => {
          const rect = element.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        })
        .map(element => element.textContent.replace(/\s+/g, ' ').trim()), ALERT_SELECTOR);
      for (const text of found) if (text) texts.add(text);
    } catch { /* 页面正在跳转时读不到属正常，下一轮再试 */ }
  }
  return [...texts];
}

/**
 * 提交（含验证码）之后等结果，三种结局：
 * order（拿到订单页）/ rejected（站点提示已被预约等，未产生订单）/ timeout。
 * 先报错能立刻退回人工，不必白等到 humanTimeout。
 */
export async function waitForOrderOutcome(context, {timeoutMs = 600000, intervalMs = 300, isInterrupted, alertPages, pageOwner, ownerKey} = {}) {
  const deadline = Date.now() + timeoutMs;
  const alertTargets = alertPages ?? context.pages();
  let reported = null;
  while (Date.now() < deadline) {
    if (isInterrupted?.()) throw new Error('任务已被用户停止');
    const page = claimOrderPage(context, {pageOwner, ownerKey});
    if (page) {
      await page.bringToFront().catch(() => {});
      return {status: 'order', page};
    }
    const failure = (await readAlerts(alertTargets)).find(text => FAILURE_HINTS.some(hint => text.includes(hint)));
    if (failure) {
      if (reported === failure) return {status: 'rejected', message: failure, kind: classifyFailure(failure)};
      // 提示可能和订单页同时出现（比如站点先弹提示再跳转），给一次确认机会。
      reported = failure;
      await new Promise(resolve => setTimeout(resolve, 1200));
      const late = claimOrderPage(context, {pageOwner, ownerKey});
      if (late) {
        await late.bringToFront().catch(() => {});
        return {status: 'order', page: late};
      }
      continue;
    }
    reported = null;
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
  return {status: 'timeout'};
}
