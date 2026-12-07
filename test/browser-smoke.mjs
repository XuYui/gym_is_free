// Browser integration against fully intercepted fixture pages. No booking-site requests leave this browser.
import assert from 'node:assert/strict';
import {chromium} from 'playwright';
import {makeTask, SITE, verifyOrder} from '../lib/task.mjs';
import {inspectSlots, fillSelection, verifyAndSubmit, readOrder, payVerifiedOrder} from '../lib/page-actions.mjs';
import {waitForOrderPage, waitForOrderOutcome, orderTradeNo} from '../lib/order-page.mjs';

const task = makeTask({project: 'gym', time: '20:00-21:00'}, new Date('2026-11-19T01:00:00Z'));

async function runScenario(browser, {orderOpensInNewTab, slotTaken = false}) {
  const context = await browser.newContext();
  let submits = 0;
  let payments = 0;
  await context.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== SITE) return route.abort();
    if (url.pathname === '/fixture-submit') { submits++; return route.fulfill({json: {ok: true}}); }
    if (url.pathname === '/fixture-pay') { payments++; return route.fulfill({json: {ok: true}}); }
    const html = url.searchParams.has('tradeNo') ? `<body>
      <div>仙林校区方肇周体育馆 一层健身房 2026年11月19日</div>
      <div>健身房：20:00-21:00</div><div>请您支付： ¥ 0 元</div>
      <div class="btn-group"><div class="btn" onclick="fetch('/fixture-pay').then(()=>{document.body.innerHTML='您已经成功预约'})">支付 <span>（43s）</span></div></div>
      </body>` : `<body><h1>仙林校区方肇周体育馆 一层健身房</h1>
      <div class="active"><span>11月19日</span></div>
      <table><thead><tr><td>场地</td><td>20:00-21:00</td></tr></thead><tbody>
      <tr><td>健身房</td><td><div class="reserveBlock free" onclick="this.classList.toggle('selected')">41/50</div></td></tr>
      <tr><td>场地</td><td>20:00-21:00</td></tr></tbody></table>
      <div class="proContent">预约须知：支付0元</div>
      <label class="text-left ivu-checkbox-wrapper"><input type="checkbox">已阅读并同意</label>
      <div class="action"><div class="btn" onclick="fetch('/fixture-submit').then(()=>{document.getElementById('fixture-continue').hidden=false})">提交</div></div>
      <div id="fixture-toast"></div>
      <button id="fixture-continue" hidden onclick="${slotTaken
        ? "document.getElementById('fixture-toast').innerHTML='<div class=\\'ivu-message\\'><div class=\\'ivu-message-notice-content\\'>该场地已被预约，请重新选择</div></div>'"
        : orderOpensInNewTab
        ? "window.open('/venue/pay-order?tradeNo=D261119000001','_blank')"
        : "location.href='/venue/venue-reservation/123?tradeNo=D261119000001'"}">测试中模拟验证码通过后的跳转</button></body>`;
    await route.fulfill({contentType: 'text/html; charset=utf-8', body: html});
  });
  const page = await context.newPage();
  await page.goto(`${SITE}/venue/venue-reservation/129`);
  const inspection = await page.evaluate(inspectSlots, task);
  assert.equal(inspection.status, 'available');
  const selectedTask = {...task, court: inspection.chosen.court};
  await page.evaluate(fillSelection, selectedTask);
  await page.locator('input[type=checkbox]').check();
  await page.evaluate(verifyAndSubmit, selectedTask);
  await page.locator('#fixture-continue').waitFor({state: 'visible'});
  assert.equal(submits, 1);
  assert.equal(payments, 0);
  // This is a fixture button, not a real CAPTCHA or its UI.
  await page.locator('#fixture-continue').click();
  if (slotTaken) {
    const started = Date.now();
    const outcome = await waitForOrderOutcome(context, {timeoutMs: 8000});
    assert.equal(outcome.status, 'rejected');
    assert.match(outcome.message, /已被预约/);
    assert.ok(Date.now() - started < 6000, '站点拒绝后应快速停手，而不是等到超时');
    assert.equal(payments, 0);
    await context.close();
    return {submits, payments};
  }
  const orderPage = await waitForOrderPage(context, {timeoutMs: 15000});
  assert.equal(orderPage.isClosed(), false);
  assert.equal(orderTradeNo(orderPage.url()), 'D261119000001');
  if (!orderOpensInNewTab) assert.equal(orderPage, page);
  const order = await orderPage.evaluate(readOrder);
  const expected = verifyOrder(order, task, selectedTask.court, orderPage.url());
  await orderPage.evaluate(payVerifiedOrder, expected);
  await orderPage.waitForFunction(() => document.body.innerText.includes('您已经成功预约'));
  assert.equal(payments, 1);
  await context.close();
  return {submits, payments};
}

const browser = await chromium.launch({channel: 'chrome', headless: true});
try {
  const sameTab = await runScenario(browser, {orderOpensInNewTab: false});
  assert.equal(sameTab.payments, 1);
  const newTab = await runScenario(browser, {orderOpensInNewTab: true});
  assert.equal(newTab.payments, 1);
  const taken = await runScenario(browser, {orderOpensInNewTab: true, slotTaken: true});
  assert.equal(taken.payments, 0);
  console.log('Chrome离线集成测试通过：选场 → 提交一次 → 模拟接续（同标签/新标签）→ 核对订单 → 支付一次 → 成功；场地被抢时快速停手、不支付。所有网络请求已拦截。');
} finally {
  await browser.close();
}
