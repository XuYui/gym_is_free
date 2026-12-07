import test from 'node:test';
import assert from 'node:assert/strict';
import {parseTimes} from '../lib/task.mjs';
import {parseStartAt, describeDelay, formatShanghai, shanghaiEpoch, browserOpenAt, heartbeatCadenceMs, clockOffsetFrom} from '../lib/schedule.mjs';

test('parseTimes 接受单个时段', () => {
  assert.deepEqual(parseTimes('20:00-21:00'), ['20:00-21:00']);
});

test('parseTimes 接受中英文逗号、分号和空格分隔的多个时段', () => {
  assert.deepEqual(parseTimes('20:00-21:00,21:00-22:00'), ['20:00-21:00', '21:00-22:00']);
  // 顺序＝优先级：不按时间排序，写在前面的先抢
  assert.deepEqual(parseTimes('21:00-22:00，20:00-21:00'), ['21:00-22:00', '20:00-21:00']);
  assert.deepEqual(parseTimes(' 19:00-20:00 ; 20:00-21:00 '), ['19:00-20:00', '20:00-21:00']);
  assert.deepEqual(parseTimes('20:00-21:00\t21:00-22:00'), ['20:00-21:00', '21:00-22:00']);
});

test('parseTimes 去重，把错误写法挡在外面', () => {
  assert.deepEqual(parseTimes('20:00-21:00,20:00-21:00'), ['20:00-21:00']);
  assert.throws(() => parseTimes('20:00-22:00'), /连续一小时/);
  assert.throws(() => parseTimes('08:00-09:00'), /连续一小时/);
  assert.throws(() => parseTimes('21:00-23:00'), /连续一小时/);
  assert.throws(() => parseTimes('晚上八点'), /连续一小时/);
  assert.throws(() => parseTimes(''), /连续一小时/);
  assert.throws(() => parseTimes('09:00-10:00,10:00-11:00,11:00-12:00,12:00-13:00,13:00-14:00'), /最多处理4个时段/);
});

test('parseTimes 按格子长度校验：跑步机半小时一格，其余一小时一格', () => {
  assert.deepEqual(parseTimes('20:00-20:30,20:30-21:00', 30), ['20:00-20:30', '20:30-21:00']);
  assert.throws(() => parseTimes('20:00-21:00', 30), /连续半小时/);
  assert.throws(() => parseTimes('20:15-20:45', 30), /连续半小时/);
  assert.throws(() => parseTimes('08:30-09:00', 30), /连续半小时/);
  assert.throws(() => parseTimes('21:30-22:30', 30), /连续半小时/);
  assert.throws(() => parseTimes('20:30-21:30'), /连续一小时/);
});

test('parseTimes 按场馆窗口校验：羽毛球/乒乓球/网球 16:00 起，健身房与跑步机 11:00 起', () => {
  const pingpong = {start: '16:00', end: '22:00'};
  assert.deepEqual(parseTimes('16:00-17:00,21:00-22:00', 60, pingpong), ['16:00-17:00', '21:00-22:00']);
  assert.throws(() => parseTimes('09:00-10:00', 60, pingpong), /须为16:00至22:00/);
  assert.throws(() => parseTimes('15:00-16:00', 60, pingpong), /须为16:00至22:00/);
  const gym = {start: '11:00', end: '22:00'};
  assert.deepEqual(parseTimes('11:00-12:00', 60, gym), ['11:00-12:00']);
  assert.throws(() => parseTimes('09:00-10:00', 60, gym), /须为11:00至22:00/);
  assert.deepEqual(parseTimes('11:00-11:30,21:30-22:00', 30, gym), ['11:00-11:30', '21:30-22:00']);
  assert.throws(() => parseTimes('20:00-21:00', 30, gym), /连续半小时/);
});

test('shanghaiEpoch 与 formatShanghai 在上海时区自洽', () => {
  const at = shanghaiEpoch({year: 2026, month: 11, day: 21, hour: 14, minute: 25, second: 0});
  assert.equal(at, Date.parse('2026-11-21T06:25:00Z'));
  assert.equal(formatShanghai(at), '2026-11-21 14:25:00');
  // 跨年边界：上海已进入 2027 年，UTC 还是 2026-12-31。
  assert.equal(formatShanghai(Date.parse('2026-12-31T16:00:00Z')), '2027-01-01 00:00:00');
});

test('parseStartAt 今天还没到就用今天', () => {
  const now = new Date('2026-11-21T06:25:00Z'); // 上海 14:25
  const start = parseStartAt('20:00', now);
  assert.equal(start.sameDay, true);
  assert.equal(start.at, Date.parse('2026-11-21T12:00:00Z'));
  assert.equal(start.label, '2026-11-21 20:00:00');
});

test('parseStartAt 已经过点就顺延到明天，方便提前一晚挂上 08:00', () => {
  const now = new Date('2026-11-21T06:25:00Z');
  const start = parseStartAt('08:00', now);
  assert.equal(start.sameDay, false);
  assert.equal(start.at, Date.parse('2026-11-22T00:00:00Z'));
  assert.equal(start.label, '2026-11-22 08:00:00');
});

test('parseStartAt 支持秒，且“刚好是现在”也算过点', () => {
  const now = new Date('2026-11-21T06:25:00Z');
  assert.equal(parseStartAt('20:00:30', now).at, Date.parse('2026-11-21T12:00:30Z'));
  assert.equal(parseStartAt('14:25:00', now).sameDay, false);
  assert.throws(() => parseStartAt('8点'), /HH:MM/);
  assert.throws(() => parseStartAt('24:00'), /超出范围/);
});

test('describeDelay 把剩余毫秒说成人话', () => {
  assert.equal(describeDelay(3661000), '1小时1分1秒');
  assert.equal(describeDelay(61000), '1分1秒');
  assert.equal(describeDelay(5000), '5秒');
  assert.equal(describeDelay(-1), '0秒');
});

test('定时还早时先不开浏览器，等到开始前三分钟再开', () => {
  const now = Date.parse('2026-11-21T15:00:00Z');
  const startAt = {at: now + 17 * 3600 * 1000, label: '明天 08:00'}; // 今晚 23:00 挂明早 08:00
  assert.equal(browserOpenAt(startAt, now), startAt.at - 180000);
});

test('定时就在几分钟内就直接开浏览器', () => {
  const now = Date.parse('2026-11-21T15:00:00Z');
  assert.equal(browserOpenAt({at: now + 60000}, now), now);
  assert.equal(browserOpenAt({at: now + 200000}, now), now);
  assert.equal(browserOpenAt({at: now + 300000}, now), now + 120000);
});

test('没有定时就立刻开', () => {
  const now = Date.parse('2026-11-21T15:00:00Z');
  assert.equal(browserOpenAt(null, now), now);
});

test('心跳频率：离放场半小时以上降频，进了半小时恢复 30 秒', () => {
  assert.equal(heartbeatCadenceMs(7 * 3600 * 1000), 600000, '还有 7 小时：10 分钟一条就够了');
  assert.equal(heartbeatCadenceMs(31 * 60 * 1000), 600000, '刚过半小时线还是慢档');
  assert.equal(heartbeatCadenceMs(30 * 60 * 1000), 30000, '正好半小时就恢复正常');
  assert.equal(heartbeatCadenceMs(5 * 60 * 1000), 30000, '最后几分钟要看得见进度');
  assert.equal(heartbeatCadenceMs(0), 30000);
});

test('时钟校准：从 HTTP Date 头算本机与站点的差，坏值返回 null', () => {
  const sentAt = Date.parse('2026-11-25T00:00:00.000Z');
  // 站点时间正好是发请求那一刻，且往返耗时忽略不计 → 差值 0
  assert.equal(clockOffsetFrom('Wed, 25 Nov 2026 00:00:00 GMT', sentAt, sentAt), 0);
  // 往返 200 毫秒：估算单程 100 毫秒，所以站点那一刻比“本机的现在”早 100 毫秒
  assert.equal(clockOffsetFrom('Wed, 25 Nov 2026 00:00:00 GMT', sentAt, sentAt + 200), -100);
  // 站点快 1 秒 → 差值 +1000（HTTP Date 只有秒级精度）
  assert.equal(clockOffsetFrom('Wed, 25 Nov 2026 00:00:01 GMT', sentAt, sentAt), 1000);
  assert.equal(clockOffsetFrom('不是时间', sentAt, sentAt), null);
  assert.equal(clockOffsetFrom(undefined, sentAt, sentAt), null);
});