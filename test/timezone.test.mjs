// 时区纪律：场馆在南京，日期、时段、放场时刻与浏览器上下文都按上海时区算，与本机时区无关。
// 这些用例把“按上海时间”锁死：本机在别的时区（甚至跨日）时，结论不能变，源码里也不能再冒出第二处时区或本机时间取值。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile, readdir} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {SITE_TIMEZONE, shanghaiDate, makeTask} from '../lib/task.mjs';
import {parseStartAt, timezoneNotice} from '../lib/schedule.mjs';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const read = file => readFile(path.join(root, file), 'utf8');

test('站点时区只有一个来源：SITE_TIMEZONE，源码里不再写死第二处', async () => {
  assert.equal(SITE_TIMEZONE, 'Asia/Shanghai');
  const lib = (await readdir(path.join(root, 'lib'))).filter(name => name.endsWith('.mjs')).map(name => `lib/${name}`);
  const sources = [...lib, 'reserve.mjs', 'test/_cancel-order.mjs'];
  const withLiteral = [];
  for (const file of sources) if ((await read(file)).includes('Asia/Shanghai')) withLiteral.push(file);
  assert.deepEqual(withLiteral, ['lib/task.mjs'], '时区字面量只应出现在 SITE_TIMEZONE 的定义处');

  // 浏览器上下文必须跟着同一个常量走：本机时区不是上海时区时，页面里看到的仍是站点时间。
  for (const file of ['reserve.mjs', 'test/_cancel-order.mjs']) {
    assert.match(await read(file), /timezoneId:\s*SITE_TIMEZONE/, `${file} 的浏览器上下文要按站点时区启动`);
  }
  // 控制台页面是独立文档、没法 import，单独核对它写的时区与常量一致。
  const html = await read('ui/index.html');
  const zones = [...html.matchAll(/timeZone:\s*'([^']+)'/g)].map(match => match[1]);
  assert.ok(zones.length > 0, '控制台页面应显式指定时区');
  assert.deepEqual([...new Set(zones)], [SITE_TIMEZONE]);
});

test('lib 里不出现本机时间取值：日期与时刻只能经由站点时区换算', async () => {
  const lib = (await readdir(path.join(root, 'lib'))).filter(name => name.endsWith('.mjs')).map(name => `lib/${name}`);
  const localGetters = /\b(getHours|getMinutes|getDate|getMonth|getFullYear|getDay|getTimezoneOffset|toLocaleDateString|toLocaleTimeString)\s*\(/;
  for (const file of [...lib, 'reserve.mjs']) {
    assert.doesNotMatch(await read(file), localGetters, `${file} 用了本机时间取值，会让结果随本机时区变`);
  }
});

test('跨日按上海时区算：本机还在昨天，脚本已经进入新的一天', () => {
  // 这一刻上海是 12-09 00:30，UTC-7 的本机还是 12-08 09:30。
  const now = new Date('2026-12-08T16:30:00Z');
  assert.equal(shanghaiDate(now), '2026-12-09');
  const task = makeTask({project: 'gym', time: '20:00-21:00'}, now);
  assert.equal(task.date, '2026-12-09');
  // 站点的“今天”才是今天：按本机日期传 --date 会被拒。
  assert.throws(() => makeTask({project: 'gym', time: '20:00-21:00', date: '2026-12-08'}, now), /仅预约/);
});

test('时段是否已过点按上海时间算：本机才上午，站点那边可能已经收工', () => {
  // 上海 23:30（本机 UTC-7 是 08:30）：当天所有时段都已结束。
  const late = new Date('2026-12-08T15:30:00Z');
  assert.throws(() => makeTask({project: 'gym', time: '20:00-21:00'}, late), /指定时段已结束/);
  // 上海 07:30：同一个时段还没开始，可以约。
  const early = new Date('2026-12-07T23:30:00Z');
  assert.equal(makeTask({project: 'gym', time: '20:00-21:00'}, early).date, '2026-12-08');
});

test('放场时刻按上海时间解析：过点就顺延到上海的明天', () => {
  const late = parseStartAt('08:00', new Date('2026-12-08T15:30:00Z')); // 上海 23:30
  assert.equal(late.sameDay, false);
  assert.equal(late.at, Date.parse('2026-12-09T00:00:00Z'));
  assert.equal(late.label, '2026-12-09 08:00:00');

  const early = parseStartAt('08:00', new Date('2026-12-07T23:30:00Z')); // 上海 07:30
  assert.equal(early.sameDay, true);
  assert.equal(early.at, Date.parse('2026-12-08T00:00:00Z'));
  assert.equal(early.label, '2026-12-08 08:00:00');
});

test('timezoneNotice 报出本机时区与上海当前时间，供启动日志提示', () => {
  const now = new Date('2026-12-08T15:30:00Z');
  const foreign = timezoneNotice(now, 'America/Phoenix');
  assert.equal(foreign.local, 'America/Phoenix');
  assert.equal(foreign.site, SITE_TIMEZONE);
  assert.equal(foreign.differs, true);
  assert.equal(foreign.shanghaiNow, '2026-12-08 23:30:00');

  const same = timezoneNotice(now, SITE_TIMEZONE);
  assert.equal(same.differs, false);
  assert.equal(same.shanghaiNow, '2026-12-08 23:30:00');
});

test('启动时把时区差异说清楚，避免照着本机时钟误判今天', async () => {
  const source = await read('reserve.mjs');
  assert.match(source, /timezoneNotice\(\)/);
  assert.match(source, /本机时区与站点不同/);
});
