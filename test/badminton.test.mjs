import test from 'node:test';
import assert from 'node:assert/strict';
import {JSDOM} from 'jsdom';
import {makeTask, verifyOrder, SITE} from '../lib/task.mjs';
import {inspectSlots, fillSelection, verifyAndSubmit, readOrder, payVerifiedOrder} from '../lib/page-actions.mjs';

const now = new Date('2026-11-19T01:00:00Z');
const task = makeTask({project: 'badminton', time: '21:00-22:00', companion: '张三'}, now);
const orderURL = `${SITE}/venue/venue-reservation/123456?tradeNo=D261119000001`;
// Derived from the read-only live structure on Nov 19: courts 7–18, six displayed
// hours, final cells colspan=2, courts 13–18 closed for volleyball after 18:00.
// Free cells below are synthetic scenarios, not observations of live availability.
function fixture({freeCourts = [], companion = true} = {}) {
  const hours = Array.from({length: 6}, (_, i) => `${16 + i}:00-${17 + i}:00`);
  const header = `<td>场地</td>${hours.map(h => `<td>${h}</td>`).join('')}`;
  const rows = Array.from({length: 12}, (_, i) => {
    const court = i + 7;
    return `<tr><td>${court}号</td>${hours.map((_, j) => {
      const state = j === 5 && freeCourts.includes(court) ? 'free' : court >= 13 && j >= 2 ? 'disabled' : 'reserved';
      const text = {free: '空闲', disabled: '不开放 男排训练', reserved: '已预约'}[state];
      return `<td colspan="${j === 5 ? '2' : ''}"><div class="reserveBlock position ${state}">${text}</div></td>`;
    }).join('')}</tr>`;
  }).join('');
  return `<body><h1>仙林校区方肇周体育馆 羽毛球</h1>
    <div class="active"><span>11月19日</span></div><div>星期五（11/20）最早于11月20日08:00可预约</div>
    <table><thead><tr>${header}</tr></thead><tbody>${rows}<tr>${header}</tr></tbody></table>
    <div>同伴 最少1人最多3人</div>${companion ? '<div class="buddy-row">张三</div>' : ''}
    <div class="buddy-row addBtn">新增</div>
    <label class="text-left ivu-checkbox-wrapper"><input type="checkbox">已阅读并同意</label>
    <div class="proContent">预约须知</div><div class="action"><div class="btn">提交</div></div></body>`;
}
function dom(html, url = `${SITE}/venue/venue-reservation/120`) {
  const instance = new JSDOM(html, {url});
  globalThis.document = instance.window.document;
  globalThis.location = instance.window.location;
  globalThis.getComputedStyle = instance.window.getComputedStyle.bind(instance.window);
  for (const e of document.querySelectorAll('.reserveBlock.free')) e.addEventListener('click', () => e.classList.toggle('selected'));
  for (const e of document.querySelectorAll('.buddy-row:not(.addBtn)')) e.addEventListener('click', () => e.classList.toggle('active'));
}
function orderBody({label = '羽毛球', court = '8号', amount = '0'} = {}) {
  return `<body><div>仙林校区方肇周体育馆 ${label} 2026年11月19日</div>
    <div>${court}：21:00-22:00</div><div>请您支付： ¥ ${amount} 元</div>
    <div class="btn">支付 <span>（43s）</span></div></body>`;
}

test('羽毛球映射到方肇周项目120且必须带同伴', () => {
  assert.equal(task.id, 120);
  assert.equal(task.projectLabel, '羽毛球');
  assert.equal(task.requiresCompanion, true);
});
test('真实结构的12个场号全部检查，区分已预约与训练不开放', () => {
  dom(fixture());
  const result = inspectSlots(task);
  assert.equal(result.status, 'unavailable');
  assert.equal(result.entries.length, 12);
  assert.equal(result.entries.filter(e => e.text === '已预约').length, 6);
  assert.equal(result.entries.filter(e => e.text === '不开放 男排训练').length, 6);
  assert.equal(document.querySelectorAll('.selected, .buddy-row.active').length, 0);
  dom(fixture().replaceAll('position disabled', 'position reserved').replaceAll('不开放 男排训练', '已预约'));
  assert.equal(inspectSlots(task).status, 'fully_booked');
});
test('方肇周羽毛球优先选 12 号及以上，且只在项目 120 应用偏好', () => {
  dom(fixture({freeCourts: [7, 8, 11, 12, 15]}));
  assert.equal(inspectSlots(task).chosen.court, '12号');
  assert.equal(inspectSlots({...task, id: 999}).chosen.court, '7号');
});
test('只有 8 号和 11 号空闲时不自动选场，也不报约满', () => {
  dom(fixture({freeCourts: [8, 11]}));
  const result = inspectSlots(task);
  assert.equal(result.status, 'unavailable');
  assert.equal(result.chosen, undefined);
});
test('末列colspan=2仍精确选择21–22点，首选未空闲时回退到其他场，同伴和选场不重复切换', () => {
  dom(fixture({freeCourts: [10, 8]}));
  const result = inspectSlots(task);
  assert.equal(result.status, 'available');
  assert.equal(result.chosen.court, '10号');
  const chosen = {...task, court: result.chosen.court, prepareOnly: true};
  fillSelection(chosen); fillSelection(chosen);
  assert.equal(inspectSlots(task).status, 'selected');
  assert.equal(document.querySelectorAll('.reserveBlock.selected').length, 1);
  assert.equal(document.querySelector('.reserveBlock.selected').closest('tr').cells[0].textContent, '10号');
  assert.equal(document.querySelector('.buddy-row.active').textContent, '张三');
  document.querySelector('input').checked = true;
  let submits = 0;
  document.querySelector('.action .btn').addEventListener('click', () => submits++);
  assert.equal(verifyAndSubmit(chosen).status, 'prepared');
  assert.equal(submits, 0);
  assert.equal(verifyAndSubmit({...chosen, prepareOnly: false}).status, 'submitted');
  assert.equal(submits, 1);
});
test('羽毛球缺少同伴列表时，新增按钮不能当作同伴，选场前及提交前均拦截', () => {
  dom(fixture({freeCourts: [8], companion: false}));
  const chosen = {...task, court: '8号'};
  assert.throws(() => fillSelection(chosen), /必须选择同伴/);
  assert.equal(document.querySelectorAll('.selected').length, 0);
  document.querySelector('.reserveBlock.free').classList.add('selected');
  document.querySelector('input').checked = true;
  assert.throws(() => verifyAndSubmit(chosen), /必须选择同伴/);
});
test('目标格真跨两个已标注时段时，检查、选场与提交全部拒绝', () => {
  dom(fixture({freeCourts: [8]}));
  const free = document.querySelector('.reserveBlock.free');
  const cell = free.closest('td');
  cell.previousElementSibling.remove(); // Span now covers both 20–21 and 21–22.
  assert.equal(inspectSlots(task).status, 'unknown');
  assert.throws(() => fillSelection({...task, court: '8号'}), /跨越多个时段/);
  free.classList.add('selected');
  document.querySelector('input').checked = true;
  assert.throws(() => verifyAndSubmit({...task, time: '20:00-21:00', court: '8号'}), /跨越多个时段/);
});
test('羽毛球订单核对项目、精确场号和0元金额，成功后不能再次支付', () => {
  dom(orderBody(), orderURL);
  const expected = verifyOrder(readOrder(), task, '8号', orderURL);
  let payments = 0;
  document.querySelector('.btn').addEventListener('click', () => { payments++; document.body.textContent = '您已经成功预约'; });
  payVerifiedOrder(expected);
  assert.equal(payments, 1);
  assert.equal(readOrder().success, true);
  assert.throws(() => payVerifiedOrder(expected));
  for (const options of [{label: '乒乓球'}, {court: '18号'}, {amount: '5'}]) {
    dom(orderBody(options), orderURL);
    assert.throws(() => verifyOrder(readOrder(), task, '8号', orderURL));
    assert.throws(() => payVerifiedOrder(expected));
  }
});
