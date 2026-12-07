import test from 'node:test';
import assert from 'node:assert/strict';
import {createBookingFlow} from '../lib/booking-flow.mjs';

// gym 的预约页是 129；这里只验证“登录后落到预约页”这一段编排，不碰真实站点。
const SITE = 'https://ggtypt.nju.edu.cn';
const TARGET = `${SITE}/venue/venue-reservation/129`;
const HOME = `${SITE}/venue/home?id=1`;

/**
 * 假的 page：只实现 ensureAtTarget 这条路径用到的 url()/evaluate()/locator().click()/goto()。
 * gate 为真时 evaluate 报“页面停在统一身份认证登录闸门”。
 * stickyGate 模拟点了也不放行（闸门始终在），此时点击会改一下 URL，避免测试白等点击超时。
 */
function fakePage({url = HOME, gate = false, stickyGate = false, gotoTo = TARGET} = {}) {
  const calls = {click: 0, goto: 0, evaluated: 0};
  let current = url;
  let gateVisible = gate;
  return {
    calls,
    url: () => current,
    isClosed: () => false,
    evaluate: async () => {
      calls.evaluated += 1;
      return gateVisible ? {text: '统一身份认证登录', tag: 'BUTTON'} : null;
    },
    locator: () => ({
      first: () => ({
        click: async () => {
          calls.click += 1;
          if (stickyGate) current = `${HOME}&again=${calls.click}`;
          else gateVisible = false;
        }
      })
    }),
    goto: async next => { calls.goto += 1; current = gotoTo || next; }
  };
}

/** createBookingFlow 要求 config/state 齐备；这里只给 ensureAtTarget 用得到的部分。 */
function makeFlow(runtimeOverrides = {}, overrides = {}) {
  const logs = [];
  const state = {
    log: async (event, details) => logs.push([event, details]),
    assertActive: () => {},
    shouldStop: () => false,
    checkpoint: async () => {},
    priorRecord: async () => undefined
  };
  const config = {
    project: 'gym', times: ['20:00-21:00'], dryRun: false, prepareOnly: false,
    humanTimeout: 200, captchaAttempts: 1, submitRetries: 1, startAt: null, rushWindowMs: 20000,
    ...(overrides.config || {})
  };
  const runtime = {releaseAt: null, releaseWindowMs: 20000, ...runtimeOverrides};
  const flow = createBookingFlow({
    values: {captcha: 'off', 'captcha-endpoint': 'http://127.0.0.1:18775', ...(overrides.values || {})},
    config, runtime, state
  });
  return {flow, logs, runtime};
}

test('登录后停在智慧场馆登录页：点一次「统一身份认证登录」，再落到预约页', async () => {
  const {flow} = makeFlow();
  const page = fakePage({gate: true});
  const out = await flow.ensureAtTarget(page);
  assert.equal(page.calls.click, 1, '只点一次，不反复点');
  assert.equal(page.calls.goto, 1, '点完还要跳到预约页');
  assert.equal(page.url(), TARGET);
  assert.equal(out, page);
});

test('URL 已经是预约页、内容却是闸门页时也要点掉', async () => {
  const {flow} = makeFlow();
  const page = fakePage({url: TARGET, gate: true});
  await flow.ensureAtTarget(page);
  assert.equal(page.calls.click, 1);
  assert.equal(page.calls.goto, 0, '已经在预约页，不需要再跳');
});

test('闸门点不掉时最多点两次，然后叫人接手', async () => {
  const {flow, logs} = makeFlow();
  const page = fakePage({gate: true, stickyGate: true});
  await flow.ensureAtTarget(page);
  assert.equal(page.calls.click, 2, 'MAX_GATE_CLICKS=2，不无限点');
  assert.ok(logs.some(([event]) => /仍停在「统一身份认证登录」页/.test(event)), '要留下让人接手的日志');
});

test('正常停在预约页时不动页面', async () => {
  const {flow} = makeFlow();
  const page = fakePage({url: TARGET});
  await flow.ensureAtTarget(page);
  assert.equal(page.calls.click, 0);
  assert.equal(page.calls.goto, 0);
});

/**
 * 开浏览器第一跳常常落在站点自己的登录路由 /venue/login 上（2026-11-24 用户现场反馈）。
 * 这一页上认不出闸门按钮时，绝不能当成“已经登录好了”继续往下跑。
 */
function fakeLoginRoutePage() {
  const calls = {click: 0, goto: 0, evaluate: 0};
  let current = `${SITE}/venue/login`;
  return {
    calls,
    url: () => current,
    isClosed: () => false,
    // 前两次是闸门探测（没有按钮），第三次是列可点文案。
    evaluate: async () => (++calls.evaluate >= 3 ? ['账号登录', '统一身份认证登录'] : null),
    locator: () => ({first: () => ({click: async () => { calls.click += 1; }})}),
    goto: async next => { calls.goto += 1; current = next; }
  };
}

test('第一跳落在 /venue/login 却认不出闸门按钮：不假装登录好了，报出来交给人', async () => {
  const {flow, logs} = makeFlow();
  const page = fakeLoginRoutePage();
  await flow.ensureAtTarget(page);
  assert.equal(page.calls.click, 0, '没认出按钮就不要乱点');
  assert.equal(page.calls.goto, 0, '也不要在登录页和预约页之间来回跳');
  const reported = logs.find(([event]) => /停在站点登录页，但没找到「统一身份认证登录」按钮/.test(event));
  assert.ok(reported, '要留下明确的“没认出来”日志');
  assert.deepEqual(reported[1].可见的按钮, ['账号登录', '统一身份认证登录'], '把页面上的文案带进日志，便于下次补选择器');
  assert.ok(logs.some(([event]) => /仍停在「统一身份认证登录」页/.test(event)), '最终要明确交给人');
});

// —— 订单页明细等待：2026-11-23 网球演练“跑到支付那步却没支付”的修复 ——
const ORDER_URL = `${SITE}/venue/venue-reservation/1006323?tradeNo=D261123001899`;
const TENNIS = {
  project: 'tennis', venue: '仙林校区室外场地', projectLabel: '室外网球场',
  date: '2026-11-23', time: '21:00-22:00', court: '网球5'
};
const PAY_ONLY = '订单信息\n请您支付：\n¥\n0\n元\n取消订单\n支付';
const DETAIL = '订单信息\n场馆：仙林校区室外场地\n项目：室外网球场\n日期：2026年11月23日\n网球5：21:00-22:00\n请您支付：\n¥\n0\n元\n支付';

/** 假的订单页：waitForFunction 用脚本化的正文依次回答 hasOrderDetail 的判定，模拟“明细后渲染”。 */
function fakeOrderPage(bodies) {
  const calls = {waitForFunction: 0, reload: 0};
  let text = bodies[0];
  let index = 0;
  return {
    calls,
    url: () => ORDER_URL,
    reload: async () => { calls.reload += 1; },
    evaluate: async () => text,
    waitForFunction: async (fn, arg) => {
      calls.waitForFunction += 1;
      text = bodies[Math.min(index, bodies.length - 1)];
      index += 1;
      // 判定函数在页面里读 document.body.innerText，这里临时造一个，别把全局 document 留给别的测试文件。
      const previous = globalThis.document;
      globalThis.document = {body: {innerText: text, textContent: text}};
      let matched = false;
      try {
        matched = fn(arg);
      } finally {
        if (previous === undefined) delete globalThis.document;
        else globalThis.document = previous;
      }
      if (matched) return true;
      throw new Error('page.waitForFunction: Timeout 15000ms exceeded.');
    }
  };
}

test('订单页明细已渲染时立刻放行', async () => {
  const {flow, logs} = makeFlow();
  const page = fakeOrderPage([DETAIL]);
  const out = await flow.ensureOrderDetails(page, TENNIS, {autoMs: 5, handoverMs: 5});
  assert.equal(out.status, 'ready');
  assert.equal(page.calls.waitForFunction, 1);
  assert.equal(logs.length, 0, '明细齐了不该留下告警日志');
});

test('订单页只有支付区时先不支付；明细始终不出现就报错停手', async () => {
  const {flow, logs} = makeFlow();
  const page = fakeOrderPage([PAY_ONLY]);
  await assert.rejects(() => flow.ensureOrderDetails(page, TENNIS, {autoMs: 5, handoverMs: 5}), /订单页明细未出现，未支付/);
  assert.ok(logs.some(([event]) => event === '订单页只有支付区，明细还没渲染；先不支付'));
  assert.ok(logs.some(([event]) => /请在浏览器里刷新订单页/.test(event)));
  assert.ok(logs.some(([event]) => event === '订单页明细始终没出现，未支付；请在浏览器里核对这笔订单'));
});

test('人工刷新后明细出现，就继续核验与支付', async () => {
  const {flow, logs} = makeFlow();
  const page = fakeOrderPage([PAY_ONLY, DETAIL]);
  const out = await flow.ensureOrderDetails(page, TENNIS, {autoMs: 5, handoverMs: 5});
  assert.equal(out.status, 'ready');
  assert.ok(logs.some(([event]) => /明细已出现，继续核验与支付/.test(event)));
  assert.equal(page.calls.reload, 1, '等待人工之前先自己刷一次，别让 0 元支付倒计时干烧');
});

test('订单页日期写零填充（12月01日）也算明细就绪：不该白等到支付倒计时耗尽', async () => {
  const {flow, logs} = makeFlow();
  const padded = DETAIL.replace('2026年11月23日', '2026年12月01日');
  const page = fakeOrderPage([padded]);
  const out = await flow.ensureOrderDetails(page, {...TENNIS, date: '2026-12-01'}, {autoMs: 5, handoverMs: 5});
  assert.equal(out.status, 'ready');
  assert.equal(page.calls.waitForFunction, 1);
  assert.equal(page.calls.reload, 0);
  assert.equal(logs.length, 0, '明细齐了不该留下“先不支付”的告警');
});

test('订单已取消等终态不必等明细', async () => {
  const {flow} = makeFlow();
  const page = fakeOrderPage(['订单信息\n订单已取消']);
  const out = await flow.ensureOrderDetails(page, TENNIS, {autoMs: 5, handoverMs: 5});
  assert.equal(out.status, 'ready');
});

// —— 抢场窗口：--start-at 当作放场时刻 T，T−2s 起盯表，窗口内不把“还没放场”当终态 ——
const SLOT_TASK = {project: 'badminton', date: '2026-11-25', time: '21:00-22:00'};
const FREE_12 = {status: 'available', chosen: {court: '12号'}, entries: [{court: '12号'}, {court: '13号'}]};
const NOT_LOADED = {status: 'unknown', message: '目标时间表未加载或定位不唯一'};
const ALL_TAKEN = {status: 'fully_booked', entries: [{court: '12号'}]};

/** 假的选场页：按脚本依次回答 inspectSlots；记下每次读表的时刻与 reload 次数。 */
function fakeSlotPage(script) {
  const calls = {evaluate: 0, reload: 0, waitFor: 0};
  const readAt = [];
  let index = 0;
  return {
    calls,
    readAt,
    url: () => TARGET,
    evaluate: async () => {
      calls.evaluate += 1;
      readAt.push(Date.now());
      const step = script[Math.min(index, script.length - 1)];
      index += 1;
      return step;
    },
    reload: async () => { calls.reload += 1; },
    locator: () => ({first: () => ({waitFor: async () => { calls.waitFor += 1; }})})
  };
}

test('抢场窗口：还没放场就一直盯表，放出可选场就立刻交回去', async () => {
  const releaseAt = Date.now() + 60;
  const {flow, logs, runtime} = makeFlow({releaseAt, releaseWindowMs: 4000});
  const page = fakeSlotPage([NOT_LOADED, ALL_TAKEN, FREE_12]);
  const slots = await flow.watchForSlot(page, SLOT_TASK);
  assert.equal(slots.status, 'available');
  assert.equal(slots.chosen.court, '12号');
  assert.ok(page.calls.evaluate >= 3, '要反复读表，而不是读一次就下结论');
  assert.ok(logs.some(([event]) => /窗口内还没放出可选的场，继续盯表/.test(event)));
  const released = logs.find(([event]) => event === '放场瞬间');
  assert.ok(released, '要记下放场瞬间');
  assert.equal(released[1].status, 'fully_booked');
  assert.ok(runtime.timings.releasedAt && runtime.timings.readyAt, '耗时刻要留在 timings 里');
});

test('抢场窗口：T 之前就看见可选场也不许提前提交', async () => {
  const releaseAt = Date.now() + 250;
  const {flow, logs} = makeFlow({releaseAt, releaseWindowMs: 4000});
  const page = fakeSlotPage([FREE_12]);
  const slots = await flow.watchForSlot(page, SLOT_TASK);
  assert.equal(slots.status, 'available');
  assert.ok(page.calls.evaluate > 1, 'T 之前那一读不能直接返回');
  assert.ok(page.readAt.at(-1) >= releaseAt, '真正返回的那一读要在放场时刻之后');
  assert.ok(logs.some(([event]) => /已经有可选场了，等放场时刻再提交/.test(event)));
});

test('抢场窗口：窗口结束仍没放出可选场，就把最后一次读数交回调用方', async () => {
  const {flow, logs} = makeFlow({releaseAt: Date.now() - 50, releaseWindowMs: 120});
  const page = fakeSlotPage([NOT_LOADED, ALL_TAKEN]);
  const slots = await flow.watchForSlot(page, SLOT_TASK);
  assert.equal(slots.status, 'fully_booked');
  const released = logs.find(([event]) => event === '放场瞬间');
  assert.ok(released && released[1].status === 'fully_booked');
  assert.ok(page.calls.evaluate <= 4, '窗口一到就停，不会一直盯下去');
});

test('inReleaseWindow：只在 [T−2s, T+窗口] 里为真', async () => {
  const early = makeFlow({releaseAt: Date.now() + 60000, releaseWindowMs: 20000});
  assert.equal(early.flow.inReleaseWindow(), false, '离放场还早，不该进窗口');
  const near = makeFlow({releaseAt: Date.now() - 1000, releaseWindowMs: 20000});
  assert.equal(near.flow.inReleaseWindow(), true, 'T 前 2 秒内算窗口内');
  const late = makeFlow({releaseAt: Date.now() - 60000, releaseWindowMs: 20000});
  assert.equal(late.flow.inReleaseWindow(), false, '窗口过了就不再算');
  const none = makeFlow();
  assert.equal(none.flow.inReleaseWindow(), false, '没有定时就不是抢场');
});

// —— 目标日期不可约：表格压根不在页面上时要说清是“站点上没有这个时段的格子” ——
// 注：reservationPage 找的是 config.project 对应的预约页（makeFlow 默认 gym → 129），
// 所以假页面的 URL 用 TARGET；task 只是选场用的数据。
const NOT_OPEN_SURFACE = {
  cells: 0, hint: '最早于11月26日 08:00可预约', openedDate: '11月26日 08:00', selected: '星期四（11/26）'
};

/** 假的选场页：按函数名分辨“读表格”与“读页面提示”，并记下硬等表格的次数。 */
function fakeSurfacePage({surface, slotSteps = [NOT_LOADED], url = TARGET} = {}) {
  const calls = {evaluate: 0, waitFor: 0, reload: 0};
  let index = 0;
  return {
    calls,
    url: () => url,
    isClosed: () => false,
    bringToFront: async () => {},
    reload: async () => { calls.reload += 1; },
    locator: () => ({first: () => ({waitFor: async () => { calls.waitFor += 1; }})}),
    evaluate: async fn => {
      calls.evaluate += 1;
      if (fn?.name === 'readReserveSurface') return surface;
      const step = slotSteps[Math.min(index, slotSteps.length - 1)];
      index += 1;
      return step;
    }
  };
}

test('表格读不出来时，把站点自己的放场提示带回来', async () => {
  const {flow} = makeFlow();
  const missing = await flow.describeMissingTable(
    fakeSurfacePage({surface: NOT_OPEN_SURFACE}),
    NOT_LOADED
  );
  assert.equal(missing.terminal, true, '格子数为 0 就是页面上没有这个时段的表');
  assert.match(missing.message, /站点提示：最早于11月26日 08:00可预约/);

  const present = await flow.describeMissingTable(fakeSurfacePage({surface: {cells: 12, hint: null}}));
  assert.equal(present.terminal, false, '页面上有格子就不能按不可约收手');
  assert.equal(present.message, '页面上没有这个时段的格子');
});

test('waitTable 用调用方给的超时，窗口里只等 3 秒', async () => {
  const {flow} = makeFlow();
  const seen = [];
  const page = {locator: () => ({first: () => ({waitFor: async options => { seen.push(options); }})})};
  await flow.waitTable(page, {timeoutMs: 3000});
  assert.equal(seen[0].timeout, 3000);
  assert.equal(seen[0].state, 'attached');
});

test('抢场窗口里页面上没有这个时段的格子：不硬等表格，按不可约收手', async () => {
  const page = fakeSurfacePage({surface: NOT_OPEN_SURFACE});
  const {flow, logs} = makeFlow({
    releaseAt: Date.now() + 40,
    releaseWindowMs: 200,
    rushFirst: true,
    context: {pages: () => [page]}
  });
  const out = await flow.bookAttempt(SLOT_TASK, 1, []);
  // 窗口内唯一可能等表格的地方是 watchForSlot 重载后的“尽力而为”（它 .catch 掉），不是 bookAttempt 的硬等。
  assert.ok(page.calls.waitFor <= 1, `窗口内只该有 watchForSlot 的尽力而为，实际等了 ${page.calls.waitFor} 次`);
  assert.ok(!out.failure, '窗口内不该因为“表格没渲染出来”直接失败');
  assert.equal(out.result?.status, 'unavailable');
  assert.match(out.result.message, /站点提示：最早于11月26日 08:00可预约/);
  assert.ok(logs.some(([event]) => event === '站点页面上没有这个时段的格子，按不可约处理（不再重试）'));
  assert.ok(logs.some(([event, details]) => event === '空闲检查' && details.status === 'unknown'));
});

// —— 并行任务：每个任务绑定自己的标签页 ——
// 同一项目两个时段的任务 target 完全相同，按 URL 前缀在 context.pages() 里找会把别人的页抢过来。
test('并行任务：reservationPage 认准自己绑定的标签页，不去抢同 URL 的另一页', async () => {
  const other = fakePage({url: TARGET});
  const own = fakePage({url: TARGET});
  const {flow} = makeFlow({page: own, context: {pages: () => [other, own]}});
  assert.equal(await flow.reservationPage(), own);
});

test('并行任务：绑定页被关掉时退回按 URL 找，找不到就新开一个', async () => {
  const other = fakePage({url: TARGET});
  const closed = {...fakePage({url: TARGET}), isClosed: () => true};
  const fallback = makeFlow({page: closed, context: {pages: () => [other]}});
  assert.equal(await fallback.flow.reservationPage(), other, '绑定的页关了就按 URL 兜底');

  const opened = fakePage({url: HOME, gotoTo: TARGET});
  const fresh = makeFlow({context: {pages: () => [], newPage: async () => opened}});
  assert.equal(await fresh.flow.reservationPage(), opened, '一个现成的都没有就新开');
  assert.equal(opened.calls.goto, 1);
  assert.equal(opened.url(), TARGET);
});

// —— 跑步机时段表分两页（19:00–22:00 在第二页） ——
// 目标时段不在当前页时，读表前先点表头箭头翻页；日期不对就不翻（别在错的日期上乱点）。
function fakePagedPage({dateOk = true} = {}) {
  const calls = {state: 0, click: 0};
  const page = {
    calls,
    evaluate: async fn => {
      if (fn.name === 'timeColumnState') {
        calls.state += 1;
        if (!dateOk) return {hasTarget: false, dateOk: false, hasForward: true, columns: ['11:00-11:30']};
        return calls.click
          ? {hasTarget: true, dateOk: true, hasForward: false, columns: ['19:00-19:30', '21:30-22:00']}
          : {hasTarget: false, dateOk: true, hasForward: true, columns: ['11:00-11:30', '18:30-19:00']};
      }
      if (fn.name === 'clickTimeForward') {
        calls.click += 1;
        return {clicked: true};
      }
      throw new Error(`假页面不认识这个函数：${fn.name}`);
    }
  };
  return page;
}

test('跑步机晚间时段：目标在第二页时先翻页再读表，翻到就停手', async () => {
  const {flow, logs} = makeFlow();
  const page = fakePagedPage();
  const out = await flow.ensureTimeColumn(page, {time: '21:30-22:00', date: '2026-12-01'});
  assert.equal(out, 'ready');
  assert.equal(page.calls.click, 1, '只翻一次就够');
  assert.equal(page.calls.state, 2, '翻页前读一次、翻页后再读一次');
  assert.ok(logs.some(([event]) => event === '选场表翻到下一段时段'));
  assert.ok(logs.some(([event]) => event === '选场表翻到目标时段了'));
});

test('日期不对时不去翻表头箭头，把 wrong_date 交给上层报出来', async () => {
  const {flow, logs} = makeFlow();
  const page = fakePagedPage({dateOk: false});
  const out = await flow.ensureTimeColumn(page, {time: '21:30-22:00', date: '2026-12-01'});
  assert.equal(out, 'wrong_date');
  assert.equal(page.calls.click, 0);
  assert.equal(page.calls.state, 1);
  assert.ok(!logs.some(([event]) => event === '选场表翻到下一段时段'));
});

// —— 提交之后的异常不能再“整条重来”（2026-12-01 全项目审查的 P0） ——
const ORDER_URL_129 = `${SITE}/venue/venue-reservation/1006323?tradeNo=D261201001234`;

/** 提交一切正常的假页面：verifyAndSubmit 把页面“跳”到订单页，读订单时按要求抛错。 */
function fakePostSubmitPage({orderUrl, failAt = '读订单时炸了'}) {
  const calls = {submit: 0, readOrder: 0};
  let current = TARGET;
  return {
    calls,
    url: () => current,
    isClosed: () => false,
    bringToFront: async () => {},
    reload: async () => {},
    goto: async next => { current = next; },
    waitForSelector: async () => {},
    waitForFunction: async () => true,
    locator: () => ({
      first: () => ({click: async () => {}, check: async () => {}, waitFor: async () => {}}),
      waitFor: async () => {},
      click: async () => {},
      check: async () => {},
      textContent: async () => '预约须知：请按时到场，提交后 5 分钟内完成支付。'
    }),
    evaluate: async (fn, arg) => {
      switch (fn.name) {
        case 'timeColumnState': return {hasTarget: true, dateOk: true, hasForward: false, columns: []};
        case 'clickTimeForward': return {clicked: true};
        case 'inspectSlots': return {status: 'available', chosen: {court: '健身房'}, entries: [{court: '健身房', free: true}]};
        case 'fillSelection': return undefined;
        case 'verifyAndSubmit': calls.submit += 1; current = orderUrl; return undefined;
        case 'readOrder': calls.readOrder += 1; throw new Error(failAt);
        default:
          // readAlerts 那个匿名函数是拿选择器字符串当参数的。
          if (typeof arg === 'string' && arg.includes('ivu')) return [];
          return undefined;
      }
    }
  };
}

test('提交之后出错：不再重试提交，收成 needs_manual 交给人', async t => {
  // 这个用例要走真实的 makeTask（时段必须还没过点），所以按上海时间挑下一个整点；太晚就跳过。
  const hour = Number(new Intl.DateTimeFormat('en-GB', {timeZone: 'Asia/Shanghai', hour: '2-digit', hour12: false}).format(new Date()));
  const start = Math.max(9, hour + 1);
  if (start >= 22) { t.skip('上海时间已过 21:00，今天的可约时段用完了'); return; }
  const pad = value => String(value).padStart(2, '0');
  const time = `${pad(start)}:00-${pad(start + 1)}:00`;

  const {flow, logs, runtime} = makeFlow({}, {config: {times: [time], submitRetries: 3}});
  const page = fakePostSubmitPage({orderUrl: ORDER_URL_129});
  // 查订单记录会去开新页：这里故意不给，让它走「读取失败、本次不据此判断」那条路。
  runtime.page = page;
  runtime.context = {pages: () => [page], newPage: async () => { throw new Error('测试不给开新页'); }};

  const out = await flow.bookSlot(time);
  assert.equal(out.status, 'needs_manual', '提交之后的异常要收成 needs_manual');
  assert.equal(page.calls.submit, 1, '提交只发生过一次：绝不能重试再提交一单');
  assert.equal(page.calls.readOrder, 1);
  assert.ok(logs.some(([event]) => event === '已提交一次'));
  const guarded = logs.find(([event]) => event === '提交之后出错，不再重试提交（可能已经建单）；请在浏览器里核对这一笔订单');
  assert.ok(guarded, '要留下明确的“别再重试、去核对订单”日志');
  assert.match(guarded[1].message, /读订单时炸了/);
});

