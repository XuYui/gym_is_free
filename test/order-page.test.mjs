import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FAILURE_HINTS, COURT_FAILURE_HINTS, SLOT_FAILURE_HINTS, WINDOW_FAILURE_HINTS, classifyFailure,
  waitForOrderOutcome, orderTradeNo, findOrderPage, claimOrderPage
} from '../lib/order-page.mjs';

/**
 * waitForOrderOutcome 的假上下文：页面只有 URL 与 evaluate。
 * readAlerts 的 evaluate 会把 ALERT_SELECTOR 当第二个参数传进来，据此把浮层文案喂回去。
 */
function fakeContext(alerts = [], {url = 'https://ggtypt.nju.edu.cn/venue/venue-reservation/120'} = {}) {
  const page = {
    isClosed: () => false,
    url: () => url,
    bringToFront: async () => {},
    evaluate: async (fn, arg) => (typeof arg === 'string' && arg.includes('ivu-message') ? alerts : null)
  };
  return {pages: () => [page]};
}

test('拒绝文案分两类：场级换场还有机会，时段级换场也没用', () => {
  assert.equal(classifyFailure('该场地已被预约，请重新选择'), 'court');
  assert.equal(classifyFailure('该场已被预定'), 'court', '站点写“预定”也要算场级拒绝');
  assert.equal(classifyFailure('该场次已被他人预约'), 'court');
  assert.equal(classifyFailure('手慢了，场地被别人抢走了'), 'court');
  assert.equal(classifyFailure('该时段所有场地均已约满'), 'slot');
  assert.equal(classifyFailure('您已预约过该时段，重复预约'), 'slot');
  assert.equal(classifyFailure('系统繁忙，请稍后再试'), 'slot');
  assert.equal(classifyFailure('周六场地维护'), 'unknown');
  assert.equal(classifyFailure(undefined), 'unknown');
  assert.ok(COURT_FAILURE_HINTS.every(hint => FAILURE_HINTS.includes(hint)), '场级词表要并进总词表');
  assert.ok(SLOT_FAILURE_HINTS.every(hint => FAILURE_HINTS.includes(hint)), '时段级词表要并进总词表');
  assert.ok(WINDOW_FAILURE_HINTS.every(hint => FAILURE_HINTS.includes(hint)), '窗口级词表也要并进总词表');
});

test('窗口级拒绝：还没到放场时间既不是“场被抢”，也不该把时段判死', () => {
  assert.equal(classifyFailure('还没到预约时间，请稍后再试'), 'window');
  assert.equal(classifyFailure('当前时间不可预约'), 'window', '“不可预约”前面带“当前时间”时优先按窗口级处理');
  assert.equal(classifyFailure('该时段暂未开放'), 'window');
  assert.equal(classifyFailure('该时段已约满'), 'slot', '真满还是时段级');
});

test('拒单检测认得出窗口级拒绝（kind=window 交给调用方回窗口里继续等）', async () => {
  const outcome = await waitForOrderOutcome(fakeContext(['还没到预约时间']), {timeoutMs: 4000, intervalMs: 20});
  assert.equal(outcome.status, 'rejected');
  assert.equal(outcome.kind, 'window');
});

test('拒单检测带上类别：场级拒绝交给调用方去换场重试', async () => {
  const courtOutcome = await waitForOrderOutcome(fakeContext(['该场已被预定']), {timeoutMs: 4000, intervalMs: 20});
  assert.equal(courtOutcome.status, 'rejected');
  assert.equal(courtOutcome.kind, 'court');
  assert.equal(courtOutcome.message, '该场已被预定');

  const slotOutcome = await waitForOrderOutcome(fakeContext(['该时段已约满']), {timeoutMs: 4000, intervalMs: 20});
  assert.equal(slotOutcome.status, 'rejected');
  assert.equal(slotOutcome.kind, 'slot');
});

test('既没有订单页也没有提示时按超时收场（不误报拒绝）', async () => {
  const started = Date.now();
  const outcome = await waitForOrderOutcome(fakeContext([]), {timeoutMs: 400, intervalMs: 20});
  assert.equal(outcome.status, 'timeout');
  assert.ok(Date.now() - started < 3000, '超时窗口要按时收工');
});

test('订单号只认本站订单页', () => {
  assert.equal(orderTradeNo('https://ggtypt.nju.edu.cn/venue/venue-reservation/1006323?tradeNo=D261123001899'), 'D261123001899');
  assert.equal(orderTradeNo('https://ggtypt.nju.edu.cn/venue/venue-reservation/1006323'), null);
  assert.equal(orderTradeNo('https://elsewhere.example/venue/venue-reservation/1?tradeNo=D261123001899'), null);
  assert.equal(findOrderPage(fakeContext([])), null);
});

// ── 并行多任务：订单页与浮层都要分清“是不是我的” ──────────────────────────────
const ORDER_URL = 'https://ggtypt.nju.edu.cn/venue/venue-reservation/1006323?tradeNo=D261123001899';
const OTHER_ORDER_URL = 'https://ggtypt.nju.edu.cn/venue/venue-reservation/1006324?tradeNo=D261123001900';

function fakePage({url, alerts = [], closed = false}) {
  return {
    isClosed: () => closed,
    url: () => url,
    bringToFront: async () => {},
    evaluate: async (fn, arg) => (typeof arg === 'string' && arg.includes('ivu-message') ? alerts : null)
  };
}
const fakePages = pages => ({pages: () => pages});

test('并行时另一任务已认领的订单页不抢，只认自己那张', () => {
  const other = fakePage({url: OTHER_ORDER_URL});
  const mine = fakePage({url: ORDER_URL});
  const pageOwner = new Map([[other, 'task-1']]);

  assert.equal(findOrderPage(fakePages([other]), {pageOwner, ownerKey: 'task-0'}), null, '别人的订单页不算数');
  assert.equal(claimOrderPage(fakePages([other, mine]), {pageOwner, ownerKey: 'task-0'}), mine);
  assert.equal(pageOwner.get(mine), 'task-0', '认领后要登记主人（同步完成，避免两边同时抓住同一张）');
});

test('另一个任务先开好的订单页不会被等走：自己那张没出现就一直等', async () => {
  const other = fakePage({url: OTHER_ORDER_URL});
  const pageOwner = new Map([[other, 'task-1']]);
  const outcome = await waitForOrderOutcome(fakePages([other]), {timeoutMs: 300, intervalMs: 20, pageOwner, ownerKey: 'task-0'});

  assert.equal(outcome.status, 'timeout');
  assert.equal(pageOwner.get(other), 'task-1', '别人的主人不能被改写');
});

test('浮层只读自己那一页：别的任务的“已被预约”不算本任务的拒绝', async () => {
  const other = fakePage({url: 'https://ggtypt.nju.edu.cn/venue/venue-reservation/125', alerts: ['该场地已被预约，请重新选择']});
  const mine = fakePage({url: 'https://ggtypt.nju.edu.cn/venue/venue-reservation/120'});
  const outcome = await waitForOrderOutcome(fakePages([other, mine]), {timeoutMs: 300, intervalMs: 20, alertPages: [mine]});

  assert.equal(outcome.status, 'timeout', '自己页上没有提示就不该按被拒收场');
  const all = await waitForOrderOutcome(fakePages([other, mine]), {timeoutMs: 3000, intervalMs: 20});
  assert.equal(all.status, 'rejected', '不传 alertPages 时仍是老行为（全部页一起看）');
});
