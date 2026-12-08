/** 退订刚生成的测试订单：打开预约记录 → 找到订单号所在行 → 点“自主退订” → 确认 → 复核状态。 */
import {chromium} from 'playwright';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {ensureSolver} from '../lib/captcha-service.mjs';
import {autoLogin} from '../lib/login.mjs';
import {solveSlider} from '../lib/slider.mjs';
import {loadCredential} from '../lib/credential.mjs';
import {ORDERS_URL, readOrderTable, parseOrderRow} from '../lib/orders.mjs';
import {SITE_TIMEZONE} from '../lib/task.mjs';

const [tradeNo, ...extraArgs] = process.argv.slice(2);
if (extraArgs.length || !/^D\d{6,}$/.test(tradeNo ?? '') || tradeNo !== tradeNo?.trim()) {
  console.error('用法：node test/_cancel-order.mjs <订单号>（将真实退订，仅在明确授权后运行）');
  process.exit(1);
}
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
setTimeout(() => { console.log('超时退出'); process.exit(3); }, 240000).unref();

const context = await chromium.launchPersistentContext(path.join(root, '.browser-profile'), {
  channel: 'chrome', headless: false, viewport: {width: 1440, height: 960}, timezoneId: SITE_TIMEZONE
});
context.setDefaultTimeout(20000);
const page = context.pages()[0] || await context.newPage();
await page.goto(ORDERS_URL, {waitUntil: 'domcontentloaded'});
if (new URL(page.url()).hostname === 'authserver.nju.edu.cn') {
  await ensureSolver({
    endpoint: 'http://127.0.0.1:18775', scriptPath: path.join(root, 'captcha_bridge', 'solve_server.py'),
    python: 'python', logDir: path.join(root, 'logs'), log: async () => {}
  });
  const credential = await loadCredential();
  const result = await autoLogin(page, {
    username: credential.username, password: credential.password, log: async () => {},
    solveSlider: page => solveSlider(page, {endpoint: 'http://127.0.0.1:18775', log: async () => {}})
  }).catch(error => ({status: 'failed', message: error.message}));
  console.log('登录结果', JSON.stringify(result));
  await page.goto(ORDERS_URL, {waitUntil: 'domcontentloaded'});
}
await page.waitForFunction(() => document.body.innerText.includes('订单号'), undefined, {timeout: 20000});

const row = page.locator('tbody tr').filter({hasText: tradeNo});
console.log('命中行数', await row.count());
if (!(await row.count())) { console.log(await page.evaluate(readOrderTable).then(t => t.rows.map(r => r.text).join('\n'))); process.exit(1); }
console.log('行 HTML:', (await row.first().evaluate(el => el.innerHTML)).slice(0, 1500));

const cancel = row.first().locator('.ivu-poptip-confirm button');
console.log('退订候选', await cancel.count(), await cancel.allInnerTexts().catch(() => []));
await cancel.first().click();
await page.waitForTimeout(800);
const modal = await page.evaluate(() => {
  const box = [...document.querySelectorAll('.ivu-poptip-confirm')].find(el => el.innerText.includes('确定') || el.innerText.includes('删除'));
  return box ? box.innerText.replace(/\s+/g, ' ').slice(0, 400) : null;
});
console.log('确认框:', modal);
if (modal) {
  const confirm = page.locator('.ivu-poptip-confirm .ivu-btn-primary');
  console.log('确认按钮数', await confirm.count());
  await confirm.first().click();
  await page.waitForTimeout(2500);
}
await page.reload({waitUntil: 'domcontentloaded'});
await page.waitForFunction(() => document.body.innerText.includes('订单号'), undefined, {timeout: 20000});
const table = await page.evaluate(readOrderTable);
for (const r of table.rows) {
  const o = parseOrderRow(r, table.heads);
  if (o.tradeNo === tradeNo) console.log('最终状态:', JSON.stringify(o));
}
await context.close().catch(() => {});
process.exit(0);
