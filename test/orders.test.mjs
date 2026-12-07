import test from 'node:test';
import assert from 'node:assert/strict';
import {parseOrderRow, findConflicts, hasConflict} from '../lib/orders.mjs';

const HEADS = ['序号', '订单类型·订单号', '预约场馆', '使用日期', '场地及使用时间', '支付状态', '订单状态', '金额·支付方式', '下单时间', '操作'];
const row = cells => ({cells, text: cells.join(' ')});
const GYM = row(['1', '自主退订 [在线预约] D000001', '仙林校区仙林校区方肇周体育馆一层健身房', '2026-11-22', '健身房 21:00-22:00', '已支付', '已取消', '0元', '2026-11-22 11:05:08', '详情']);
const BADMINTON = row(['2', '[在线预约] D000002', '仙林校区仙林校区方肇周体育馆羽毛球馆', '2026-11-22', '15号 16:00-17:00', '已支付', '已取消', '0元', '2026-11-22 08:03:26', '详情']);

test('预约记录：健身房行拆出订单号、日期、时段、场地、状态', () => {
  const order = parseOrderRow(GYM, HEADS);
  assert.equal(order.tradeNo, 'D000001');
  assert.equal(order.date, '2026-11-22');
  assert.equal(order.time, '21:00-22:00');
  assert.equal(order.space, '健身房');
  assert.equal(order.payStatus, '已支付');
  assert.equal(order.orderStatus, '已取消');
  assert.equal(order.cancelled, true);
});

test('预约记录：羽毛球行把场号与时段分开，取消的算失效', () => {
  const order = parseOrderRow(BADMINTON, HEADS);
  assert.equal(order.tradeNo, 'D000002');
  assert.equal(order.time, '16:00-17:00');
  assert.equal(order.space, '15号');
  assert.equal(order.cancelled, true);
});

test('重复预约判定：同一天同时段且仍有效的记录才算冲突', () => {
  const task = {date: '2026-11-22', time: '21:00-22:00'};
  const active = parseOrderRow(row(['1', 'D000001', '体育馆健身房', '2026-11-22', '健身房 21:00-22:00', '已支付', '正常', '0元', '2026-11-22 11:05:08', '详情']), HEADS);
  assert.equal(hasConflict([active], task).tradeNo, 'D000001');
  // 已取消的那两条不再挡人
  assert.deepEqual(findConflicts([parseOrderRow(GYM, HEADS), parseOrderRow(BADMINTON, HEADS)], task), []);
  // 不同时段、不同日期都不挡
  assert.deepEqual(findConflicts([active], {date: '2026-11-22', time: '20:00-21:00'}), []);
  assert.deepEqual(findConflicts([active], {date: '2026-11-21', time: '21:00-22:00'}), []);
  // 空记录也不炸
  assert.equal(hasConflict([], task), null);
});

test('重复预约判定：时段写法带空格也能对上', () => {
  const order = parseOrderRow(row(['1', 'D261122009999', '体育馆', '2026-11-22', '健身房 09:00-10:00', '已支付', '正常', '0元', '', '详情']), HEADS);
  const task = {date: '2026-11-22', time: '09:00 - 10:00'};
  assert.equal(hasConflict([order], task)?.tradeNo, 'D261122009999');
});
