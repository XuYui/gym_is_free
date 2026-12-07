import test from 'node:test';
import assert from 'node:assert/strict';
import {JSDOM} from 'jsdom';
import {inspectSlots, fillSelection, verifyAndSubmit, readOrder, payVerifiedOrder, readReserveSurface, timeColumnState, clickTimeForward} from '../lib/page-actions.mjs';
import {makeTask, verifyOrder, shanghaiDate} from '../lib/task.mjs';

const now = new Date('2026-11-19T01:00:00Z');
const task = makeTask({project: 'pingpong', time: '20:00-21:00', companion: '张三'}, now);
function fixture(rows, {date = '11月19日', gym = false, colspan = false} = {}) {
  return `<body><h1>仙林校区方肇周体育馆 ${gym ? '一层健身房' : '乒乓球'}</h1>
    <div class="active"><span>${date}</span></div>
    <div>星期五（11/20）最早于11月20日08:00可预约</div>
    <table><thead><tr><td>场地</td><td>19:00-20:00</td><td>20:00-21:00</td></tr></thead><tbody>
    ${rows.map(([court, state, text = '空闲']) => `<tr><td>${court}</td><td><div class="reserveBlock reserved">已预约</div></td><td ${colspan ? 'colspan="2"' : ''}><div class="reserveBlock ${state}">${text}</div></td></tr>`).join('')}
    <tr><td>场地</td><td>19:00-20:00</td><td>20:00-21:00</td></tr></tbody></table>
    ${gym ? '' : '<div class="buddy-row">张三</div>'}
    <label class="text-left ivu-checkbox-wrapper"><input type="checkbox">已阅读并同意</label>
    <div class="proContent">预约须知：5分钟内支付0元。</div><div class="action"><div class="btn">提交</div></div></body>`;
}
function dom(html, url = 'https://ggtypt.nju.edu.cn/venue/venue-reservation/124') {
  const instance = new JSDOM(html, {url});
  globalThis.document = instance.window.document;
  globalThis.location = instance.window.location;
  globalThis.getComputedStyle = instance.window.getComputedStyle.bind(instance.window);
  for (const e of document.querySelectorAll('.reserveBlock.free')) e.addEventListener('click', () => e.classList.toggle('selected'));
  for (const e of document.querySelectorAll('.buddy-row')) e.addEventListener('click', () => e.classList.toggle('active'));
  return instance;
}
function orderBody({date = '2026年11月19日', court = '1号', time = '20:00-21:00', amount = '0'} = {}) {
  return `<body><div>订单信息 仙林校区方肇周体育馆 乒乓球 ${date}</div><div>${court}：${time}</div><div>请您支付： ¥ ${amount} 元</div><div class="btn">支付 <span>（43s）</span></div></body>`;
}
const orderURL = 'https://ggtypt.nju.edu.cn/venue/venue-reservation/123456?tradeNo=D261119000001';

/** 跑步机页面的真实形状：半小时一格，且每行最后一格是 colspan=2 的合并格（站点就这样渲染）。 */
const treadmillHeader = ['场地', '19:00-19:30', '19:30-20:00', '20:00-20:30', '20:30-21:00', '21:00-21:30', '21:30-22:00'];
function treadmillFixture(rows, {date = '11月19日'} = {}) {
  const body = rows.map(([court, cells]) => `<tr><td>${court}</td>${cells.map(([state, text = '空闲'], index) =>
    `<td${index === cells.length - 1 ? ' colspan="2"' : ''}><div class="reserveBlock position ${state}">${text}</div></td>`).join('')}</tr>`).join('');
  return `<body><h1>仙林校区方肇周体育馆 跑步机</h1>
    <div class="active"><span>${date}</span></div>
    <table><thead><tr>${treadmillHeader.map(h => `<td>${h}</td>`).join('')}</tr></thead><tbody>${body}</tbody></table></body>`;
}

test('上海时区跨日正确，拒绝非当日日期及非连续一小时时段', () => {
  assert.equal(shanghaiDate(new Date('2026-11-18T16:01:00Z')), '2026-11-19');
  assert.throws(() => makeTask({time: '20:00-21:00', date: '2026-11-18'}, now), /仅预约/);
  for (const time of ['20:00-22:00', '20:30-21:30', '22:00-23:00']) assert.throws(() => makeTask({time}, now), /时段/);
  assert.equal(makeTask({time: '20：00-21：00'}, now).time, '20:00-21:00');
});
test('跑步机：半小时格子选场，表尾合并格也认得', () => {
  const treadmill = makeTask({project: 'treadmill', time: '20:00-20:30'}, now);
  assert.equal(treadmill.id, 125);
  assert.equal(treadmill.projectLabel, '跑步机');
  assert.equal(treadmill.slotMinutes, 30);
  assert.throws(() => makeTask({project: 'treadmill', time: '20:00-21:00'}, now), /连续半小时/);
  const rows = [
    ['2号跑步机', [['reserved', '已预约'], ['reserved', '已预约'], ['free'], ['reserved', '已预约'], ['reserved', '已预约'], ['free']]],
    ['3号跑步机', [['reserved', '已预约'], ['reserved', '已预约'], ['reserved', '已预约'], ['reserved', '已预约'], ['reserved', '已预约'], ['reserved', '已预约']]]
  ];
  dom(treadmillFixture(rows));
  const result = inspectSlots(treadmill);
  assert.equal(result.status, 'available');
  assert.equal(result.chosen.court, '2号跑步机');
  assert.equal(inspectSlots({...treadmill, time: '21:30-22:00'}).status, 'available');
  assert.equal(inspectSlots({...treadmill, time: '19:00-19:30'}).status, 'fully_booked');
});
test('日期比较不看零填充：站点写「12月01日」也要认成 12 月 1 日', () => {
  const dec = {...makeTask({project: 'treadmill', time: '20:00-20:30'}, now), date: '2026-12-01'};
  const rows = [['2号跑步机', [['free'], ['free'], ['free'], ['free'], ['free'], ['free']]]];
  dom(treadmillFixture(rows, {date: '12月01日'}));
  const ok = inspectSlots(dec);
  assert.equal(ok.status, 'available');
  assert.equal(ok.chosen.court, '2号跑步机');
  // 页面上真是别的日子时，报错要把页面显示的日期带出来（原来只说“不是12月1日”，看不出差在哪）
  dom(treadmillFixture(rows, {date: '12月02日'}));
  const wrong = inspectSlots(dec);
  assert.equal(wrong.status, 'wrong_date');
  assert.match(wrong.message, /当前选中日期不是12月1日/);
  assert.match(wrong.message, /页面显示：12-2/);
  assert.deepEqual(wrong.shownDates, ['12-2']);
});
test('跑步机时段表分两页：认得出目标不在本页、可以往后翻，并点表头那个箭头', () => {
  const header = ['场地', '11:00-11:30', '11:30-12:00', '18:30-19:00'];
  const html = `<body><h1>仙林校区方肇周体育馆 跑步机</h1>
    <div class="active"><span>12月01日</span></div>
    <div class="ivu-table-wrapper reserveTable"><table>
      <thead><tr>${header.map(h => `<td class="ivu-table-cell arrowWrap">${h}</td>`).join('')}
        <td class="ivu-table-cell arrowWrap"><i class="ivu-icon ivu-icon-ios-arrow-forward"></i></td></tr></thead>
      <tbody><tr><td>2号跑步机</td><td><div class="reserveBlock position free">空闲</div></td>
        <td><div class="reserveBlock position free">空闲</div></td>
        <td colspan="2"><div class="reserveBlock position free">空闲</div></td></tr></tbody>
    </table></div></body>`;
  const instance = new JSDOM(html, {url: 'https://ggtypt.nju.edu.cn/venue/venue-reservation/125'});
  globalThis.document = instance.window.document;
  globalThis.location = instance.window.location;
  // jsdom 不做排版，getClientRects 恒为空；“箭头可见吗”必须靠桩，否则永远判成没有箭头。
  instance.window.Element.prototype.getClientRects = function () { return [{width: 16, height: 16}]; };
  const task125 = {...makeTask({project: 'treadmill', time: '20:00-20:30'}, now), date: '2026-12-01'};
  const state = timeColumnState(task125);
  assert.equal(state.dateOk, true);
  assert.equal(state.hasTarget, false);
  assert.equal(state.hasForward, true);
  assert.equal(state.headerArrow, true);
  assert.deepEqual(state.columns, ['11:00-11:30', '11:30-12:00', '18:30-19:00']);
  assert.match(inspectSlots(task125).message, /当前可见：11:00-11:30…18:30-19:00（共 3 格）/);
  let clicked = 0;
  document.querySelector('i.ivu-icon-ios-arrow-forward').addEventListener('click', () => { clicked += 1; });
  assert.equal(clickTimeForward().clicked, true);
  assert.equal(clicked, 1);
  // 第二页到位后：目标可见，也没有下一段了
  dom(treadmillFixture([['2号跑步机', [['free'], ['free'], ['free'], ['free'], ['free'], ['free']]]], {date: '12月01日'}));
  assert.equal(timeColumnState({...task125, time: '21:30-22:00'}).hasTarget, true);
  assert.equal(timeColumnState({...task125, time: '21:30-22:00'}).hasForward, false);
});

test('查完所有行，跳过已约场地，按数字选最小空闲场号并忽略表尾', () => {
  dom(fixture([['1号', 'reserved', '已预约'], ['10号', 'free'], ['2号', 'free']]));
  const result = inspectSlots(task);
  assert.equal(result.status, 'available');
  assert.equal(result.chosen.court, '2号');
  assert.equal(result.entries.length, 3);
});
test('被站点拒过的场不再选，换到下一块空闲场', () => {
  dom(fixture([['1号', 'reserved', '已预约'], ['10号', 'free'], ['12号', 'free']]));
  assert.equal(inspectSlots(task).chosen.court, '10号');
  // 上一枪抢 10 号被拒（“该场已被预约”）→ 这次从候选里去掉它，换 12 号
  const avoided = inspectSlots({...task, avoidCourts: ['10号']});
  assert.equal(avoided.status, 'available');
  assert.equal(avoided.chosen.court, '12号');
  // 空闲场都被拒过就别再硬抢同一块：当成不可用跳过这个时段
  assert.equal(inspectSlots({...task, avoidCourts: ['10号', '12号']}).status, 'unavailable');
});
test('只有所有场地均已预约才返回约满', () => {
  dom(fixture([['1号', 'reserved', '已预约'], ['2号', 'reserved', '已预约']]));
  assert.equal(inspectSlots(task).status, 'fully_booked');
  dom(fixture([['1号', 'reserved', '已预约'], ['2号', 'disabled', '不开放']]));
  assert.equal(inspectSlots(task).status, 'unavailable');
});
test('健身房容量状态使用已观察到的free/reserved class', () => {
  const gym = makeTask({time: '20:00-21:00'}, now);
  dom(fixture([['健身房', 'else free newReservation', '49/50']], {gym: true}));
  assert.equal(inspectSlots(gym).status, 'available');
  dom(fixture([['健身房', 'else reserved reserved', '50/50']], {gym: true}));
  assert.equal(inspectSlots(gym).status, 'fully_booked');
  dom(fixture([['健身房', 'else disabled', '50/50']], {gym: true}));
  assert.equal(inspectSlots(gym).status, 'unavailable');
});
test('错误日期、跨时段合并格、未完成分页均停止', () => {
  dom(fixture([['1号', 'free']], {date: '11月20日'}));
  assert.equal(inspectSlots(task).status, 'wrong_date');
  // This cell really covers both labelled hours, unlike the live trailing overhang.
  dom(fixture([['1号', 'free']], {colspan: true}).replace('<td><div class="reserveBlock reserved">已预约</div></td>', ''));
  assert.equal(inspectSlots(task).status, 'unknown');
  assert.throws(() => fillSelection({...task, court: '1号'}), /跨越多个时段/);
  dom(fixture([['1号', 'free']]) + '<div class="ivu-page-next"></div>');
  assert.equal(inspectSlots(task).status, 'unknown');
});
test('选场及同伴可重复准备，不会切换取消；准备模式绝不提交', () => {
  dom(fixture([['1号', 'free'], ['2号', 'free']]));
  const chosen = {...task, court: '1号', prepareOnly: true};
  let submits = 0;
  document.querySelector('.action .btn').addEventListener('click', () => submits++);
  fillSelection(chosen); fillSelection(chosen);
  assert.equal(document.querySelectorAll('.reserveBlock.selected').length, 1);
  assert.ok(document.querySelector('.buddy-row').classList.contains('active'));
  assert.throws(() => verifyAndSubmit(chosen), /须知/);
  document.querySelector('input').checked = true;
  assert.equal(verifyAndSubmit(chosen).status, 'prepared');
  assert.equal(submits, 0);
  assert.equal(verifyAndSubmit({...chosen, prepareOnly: false}).status, 'submitted');
  assert.equal(submits, 1);
});
test('提交前日期也按数字比：站点写零填充的 12月01日 要认，别的日期仍挡住', () => {
  const day1 = {...makeTask({project: 'pingpong', time: '20:00-21:00', companion: '张三'}, new Date('2026-12-01T01:00:00Z')), court: '1号', prepareOnly: true};
  dom(fixture([['1号', 'free']], {date: '12月01日'}));
  fillSelection(day1);
  document.querySelector('input').checked = true;
  assert.equal(verifyAndSubmit(day1).status, 'prepared');
  dom(fixture([['1号', 'free']], {date: '12月02日'}));
  fillSelection(day1);
  document.querySelector('input').checked = true;
  assert.throws(() => verifyAndSubmit(day1), /提交前日期发生变化/);
});
test('提交前日期：站点只把日期写在 .active 文本里（没有 span）也要认', () => {
  const day1 = {...makeTask({project: 'pingpong', time: '20:00-21:00', companion: '张三'}, new Date('2026-12-01T01:00:00Z')), court: '1号', prepareOnly: true};
  dom(fixture([['1号', 'free']], {date: '12月01日'}));
  // 站点另一种渲染：日期直接是 .active 的文本，没有 <span>。原来只认 span，于是提交前永远判“日期变了”。
  for (const active of document.querySelectorAll('.active')) active.textContent = active.textContent;
  assert.equal(document.querySelector('.active span'), null, '这个夹具就是要没有 span');
  fillSelection(day1);
  document.querySelector('input').checked = true;
  assert.equal(verifyAndSubmit(day1).status, 'prepared');
});
test('缺少指定同伴时，停止且不选择场地', () => {
  dom(fixture([['1号', 'free']]));
  assert.throws(() => fillSelection({...task, court: '1号', companion: '不存在'}), /找不到/);
  assert.equal(document.querySelectorAll('.selected').length, 0);
});
test('其他时段或多个场地已有选择时拒绝继续', () => {
  dom(fixture([['1号', 'free'], ['2号', 'free']]));
  document.querySelector('td .reserved').classList.add('selected');
  assert.equal(inspectSlots(task).status, 'unknown');
});
test('支付页把场号和时间写成空格形式（1号 20:00-21:00）也能核验', () => {
  dom(orderBody().replace('1号：20:00-21:00', '1号 20:00-21:00'), orderURL);
  const order = readOrder();
  assert.equal(order.amount, 0);
  const expected = verifyOrder(order, task, '1号', orderURL);
  let clicks = 0;
  document.querySelector('.btn').addEventListener('click', () => clicks++);
  payVerifiedOrder(expected);
  assert.equal(clicks, 1);
  dom(orderBody().replace('1号：20:00-21:00', '场地：20:00-21:00'), orderURL);
  assert.throws(() => verifyOrder(readOrder(), task, '1号', orderURL));
});
test('订单金额为0且日期、项目、场号、时间一致才允许支付，带子元素按钮正确定位', () => {
  dom(orderBody(), orderURL);
  const order = readOrder();
  assert.equal(order.amount, 0);
  const expected = verifyOrder(order, task, '1号', orderURL);
  let clicks = 0;
  document.querySelector('.btn').addEventListener('click', () => clicks++);
  payVerifiedOrder(expected);
  assert.equal(clicks, 1);
});
test('订单页日期写零填充（12月01日）也要认：核验与支付都不能卡在日期上', () => {
  const firstOfMonth = {...task, date: '2026-12-01'};
  dom(orderBody({date: '2026年12月01日'}), orderURL);
  const expected = verifyOrder(readOrder(), firstOfMonth, '1号', orderURL);
  assert.equal(expected.dateLabel, '2026年12月1日');
  assert.equal(expected.datePattern, '2026年0?12月0?1日');
  let clicks = 0;
  document.querySelector('.btn').addEventListener('click', () => clicks++);
  payVerifiedOrder(expected);
  assert.equal(clicks, 1);
});
test('拒绝非0元、错误日期/场号/时间/域名和多时段订单', () => {
  for (const options of [{amount: '1'}, {date: '2026年11月20日'}, {court: '2号'}, {time: '21:00-22:00'}]) {
    dom(orderBody(options), orderURL);
    assert.throws(() => verifyOrder(readOrder(), task, '1号', orderURL));
  }
  dom(orderBody() + '<div>21:00-22:00</div>', orderURL);
  assert.throws(() => verifyOrder(readOrder(), task, '1号', orderURL), /多个/);
  dom(orderBody(), orderURL);
  assert.throws(() => verifyOrder(readOrder(), task, '1号', orderURL.replace('ggtypt.nju.edu.cn', 'example.com')), /有效/);
});
test('核验后金额或订单号变化，支付前再次拦截', () => {
  dom(orderBody(), orderURL);
  const expected = verifyOrder(readOrder(), task, '1号', orderURL);
  dom(orderBody({amount: '5'}), orderURL);
  assert.throws(() => payVerifiedOrder(expected), /发生变化/);
  dom(orderBody(), orderURL.replace('D261119000001', 'D261119000002'));
  assert.throws(() => payVerifiedOrder(expected), /发生变化/);
});
test('场号和订单号精确匹配，防止1号误匹配11号', () => {
  dom(orderBody({court: '11号'}), orderURL);
  assert.throws(() => verifyOrder(readOrder(), task, '1号', orderURL));
  dom(orderBody(), orderURL);
  const expected = verifyOrder(readOrder(), task, '1号', orderURL);
  dom(orderBody({court: '11号'}), orderURL);
  assert.throws(() => payVerifiedOrder(expected), /发生变化/);
  dom(orderBody(), orderURL.replace('D261119000001', 'D2611190000019'));
  assert.throws(() => payVerifiedOrder(expected), /发生变化/);
});
test('支付按钮祖先与按钮同名时，点击实际btn而非包装层', () => {
  dom(orderBody().replace('<div class="btn">', '<section><div class="btn">').replace('（43s）</span></div>', '（43s）</span></div></section>'), orderURL);
  let clicks = 0;
  document.querySelector('.btn').addEventListener('click', () => clicks++);
  payVerifiedOrder(verifyOrder(readOrder(), task, '1号', orderURL));
  assert.equal(clicks, 1);
});
test('倒计时归零、按钮禁用/隐藏或订单已关闭时不付款', () => {
  dom(orderBody(), orderURL);
  const expected = verifyOrder(readOrder(), task, '1号', orderURL);
  for (const change of [
    html => html.replace('43s', '0s'),
    html => html.replace('class="btn"', 'class="btn disab"'),
    html => html.replace('class="btn"', 'class="btn" aria-disabled="true"'),
    html => html.replace('class="btn"', 'class="btn" style="display:none"'),
    html => html.replace('</body>', '<div>订单已关闭</div></body>')
  ]) {
    dom(change(orderBody()), orderURL);
    assert.equal(readOrder().payable, false);
    assert.throws(() => payVerifiedOrder(expected));
  }
});
test('已选中格不再保留free类时，也不会被重复点击取消', () => {
  dom(fixture([['1号', 'selected']]));
  assert.equal(inspectSlots(task).status, 'selected');
  fillSelection({...task, court: '1号'});
  assert.equal(document.querySelectorAll('.selected').length, 1);
});
test('成功页面或支付按钮消失时不触发重复付款', () => {
  dom(orderBody(), orderURL);
  const expected = verifyOrder(readOrder(), task, '1号', orderURL);
  document.querySelector('.btn').remove();
  assert.throws(() => payVerifiedOrder(expected), /按钮不存在/);
  dom('<body>您已经成功预约</body>', orderURL);
  assert.equal(readOrder().success, true);
  assert.equal(readOrder().payable, false);
});

test('站点把选场表藏起来时，读得出“页面上没有格子”和站点自己写的放场提示', () => {
  dom(fixture([['1号', 'free']]));
  const withCells = readReserveSurface();
  assert.ok(withCells.cells > 0, '正常页面要数得出格子');
  assert.match(withCells.hint, /最早于11月20日08:00可预约/);

  // 目标日期不可约时站点的真实形状：只剩图例，正文里写着下一个可约日期。
  dom('<body><div>智慧场馆</div><div>选择日期 星期四（11/26）最早于11月26日 08:00可预约</div>' +
    '<div class="example reserveBlock freeText">空闲</div><div class="example reserveBlock reservedText">已预约</div></body>');
  const hidden = readReserveSurface();
  assert.equal(hidden.cells, 0, '只剩图例时要报 0 个格子');
  assert.equal(hidden.selected, '星期四（11/26）');
  assert.match(hidden.hint, /最早于11月26日 08:00可预约/);
});
