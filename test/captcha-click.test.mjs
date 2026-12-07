// 验证码点击的可靠性回归测试（不访问真实站点，也不依赖 Python 识别服务）。
//
// 覆盖 11-22 首次真实预约的两个失效点：
// 1. /captcha/check 回执是 {code,data:{repCode,...}} 两层结构，只读顶层会把「验证成功」判成失败；
// 2. 点击没进到组件时（遮罩层盖住图片、落点被上一个点的标记压住），组件不会发校验请求，
//    脚本以前只能干等 6 秒再判 timeout——现在必须自己发现并补点。
import assert from 'node:assert/strict';
import http from 'node:http';
import {chromium} from 'playwright';
import {attachCheckWatcher, solveClickWord} from '../lib/captcha.mjs';

// ---------- 1. 回执解析（纯单元，不需要浏览器） ----------
{
  const page = new Map();
  const fakePage = {
    on(type, handler) {
      if (!page.has(type)) page.set(type, []);
      page.get(type).push(handler);
    },
    off(type, handler) {
      page.set(type, (page.get(type) || []).filter(item => item !== handler));
    },
    emit(type, payload) {
      for (const handler of page.get(type) || []) handler(payload);
    }
  };
  const checkResponse = body => ({
    url: () => 'https://ggtypt.nju.edu.cn/venue-server/api/captcha/check',
    status: () => 200,
    json: async () => body
  });
  const watcher = attachCheckWatcher(fakePage);

  // 站点真实结构：repCode 与 result 都在 data 里
  fakePage.emit('request', {url: () => 'https://ggtypt.nju.edu.cn/venue-server/api/captcha/check', method: () => 'POST'});
  fakePage.emit('response', checkResponse({
    code: 200,
    data: {
      repCode: '0000', repMsg: null,
      repData: {captchaType: 'clickWord', token: 'abc', result: true, opAdmin: false},
      success: true
    },
    message: 'OK'
  }));
  // 展开结构（其它版本 / fixture）
  fakePage.emit('response', checkResponse({repCode: '6207', repMsg: '验证失败'}));
  // data 里 result 为 false 但 repCode 也给了非 0000
  fakePage.emit('response', checkResponse({code: 200, data: {repCode: '6207', repData: {result: false}}}));

  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(watcher.verdicts.length, 3, 'data 里只有 repCode 也要记一条判定');
  assert.equal(watcher.verdicts[0].ok, true, '两层结构里的 repCode=0000 必须判成功');
  assert.equal(watcher.verdicts[0].repCode, '0000');
  assert.equal(watcher.verdicts[0].result, true, 'repData.result 也要读出来');
  assert.equal(watcher.verdicts[0].status, 200);
  assert.equal(watcher.verdicts[1].ok, false);
  assert.equal(watcher.verdicts[1].repCode, '6207');
  assert.equal(watcher.verdicts[2].ok, false, 'data 里的 6207 要判失败');
  assert.equal(watcher.verdicts[2].result, false);
  assert.equal(watcher.requests.length, 1, '要记下校验请求确实发出过');

  const other = {url: () => 'https://ggtypt.nju.edu.cn/venue-server/api/captcha/get', status: () => 200, json: async () => ({})};
  fakePage.emit('response', other);
  fakePage.emit('request', {url: () => 'https://ggtypt.nju.edu.cn/venue-server/api/captcha/get', method: () => 'POST'});
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(watcher.verdicts.length, 3, '换题请求不算判定');
  assert.equal(watcher.requests.length, 1, '换题请求不算校验请求');
  watcher.dispose();
  assert.equal(page.get('response').length, 0, 'dispose 要摘掉监听');
  assert.equal(page.get('request').length, 0);
}
console.log('回执解析测试通过：两层结构判成功、展开结构判失败、换题请求不混入。');

// ---------- 2. 桩识别服务 + 桩站点 ----------
let answer = null;
let checkBody = {code: 200, data: {repCode: '0000', repData: {result: true}, success: true}, message: 'OK'};
let solveCalls = 0;
const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', chunk => chunks.push(chunk));
  req.on('end', () => {
    if (req.url.startsWith('/captcha/check')) {
      res.writeHead(200, {'content-type': 'application/json'});
      res.end(JSON.stringify(checkBody));
      return;
    }
    solveCalls += 1;
    res.writeHead(200, {'content-type': 'application/json'});
    res.end(JSON.stringify(answer));
  });
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const endpoint = `http://127.0.0.1:${server.address().port}`;

const IMG = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==';

/** 复刻站点组件的关键行为：点满 3 个点才 POST /captcha/check，每收下一个点渲染一个 .point-area 标记。 */
const PAGE = ({mask = false} = {}) => `<!doctype html><meta charset="utf-8"><body>
<div class="verifybox">
  <div class="verify-img-out">
    <div class="verify-img-panel" style="position:relative;width:330px;height:155px">
      <img src="${IMG}" alt="" style="width:330px;height:155px;display:block">
    </div>
  </div>
  <div class="verify-bar-area"><span class="verify-msg">请依次点击【一,二,三】</span></div>
</div>
${mask ? '<div id="mask" style="position:fixed;left:0;top:0;width:100%;height:100%;z-index:99999"></div>' : ''}
<script>
  window.points = [];
  window.checks = 0;
  const img = document.querySelector('.verify-img-panel img');
  const panel = document.querySelector('.verify-img-panel');
  img.addEventListener('click', event => {
    const rect = img.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    window.points.push({x: Math.round(x), y: Math.round(y)});
    const mark = document.createElement('div');
    mark.className = 'point-area';
    mark.style.cssText = 'position:absolute;width:20px;height:20px;z-index:9999;background:#1abd6c;'
      + 'border-radius:50%;top:' + parseInt(y - 10) + 'px;left:' + parseInt(x - 10) + 'px';
    panel.appendChild(mark);
    if (window.points.length !== 3) return;
    window.checks += 1;
    fetch('/captcha/check', {method: 'POST', body: '{}'}).then(r => r.json()).then(body => {
      if (body.data && body.data.repCode === '0000') document.querySelector('.verifybox').style.display = 'none';
    });
  });
</script></body>`;

let browser;
try {
  browser = await chromium.launch({channel: 'chrome', headless: true});
} catch (error) {
  console.log(`跳过浏览器部分：无法启动 Chrome（${String(error.message).split('\n')[0]}）。`);
}

const solve = (page, options) => solveClickWord(page, {endpoint, attempts: 2, clickDelayMs: 10, ...options});

try {
  if (browser) {
    // ① 正常站点（有点击标记、回执是两层结构）：必须判成功，且只点 3 下
    {
      answer = {ok: true, imgW: 310, imgH: 155, elapsedMs: 200, points: [
        {x_rel: 20, y_rel: 30, word: '一', votes: 4},
        {x_rel: 200, y_rel: 40, word: '二', votes: 4},
        {x_rel: 150, y_rel: 120, word: '三', votes: 4}
      ]};
      checkBody = {code: 200, data: {repCode: '0000', repData: {result: true}, success: true}, message: 'OK'};
      const context = await browser.newContext({viewport: {width: 1000, height: 700}});
      await context.route('**/*', route => new URL(route.request().url()).pathname === '/captcha/check'
        ? route.fulfill({contentType: 'application/json', body: JSON.stringify(checkBody)})
        : route.fulfill({contentType: 'text/html; charset=utf-8', body: PAGE()}));
      const page = await context.newPage();
      await page.goto('https://fixture.invalid/click');
      const solved = await solve(page, {attempts: 2});
      assert.equal(solved.status, 'solved', `两层结构的 0000 必须判成功：${JSON.stringify(solved)}`);
      assert.equal(await page.evaluate(() => window.points.length), 3, '只该点 3 下');
      assert.equal(await page.evaluate(() => window.checks), 1);
      await context.close();
    }

    // ② 图片被整页遮罩盖住（真实鼠标点击全被吃掉）：必须自己补合成点击，仍然成功
    {
      answer = {ok: true, imgW: 310, imgH: 155, elapsedMs: 200, points: [
        {x_rel: 20, y_rel: 30, word: '一', votes: 4},
        {x_rel: 200, y_rel: 40, word: '二', votes: 4},
        {x_rel: 150, y_rel: 120, word: '三', votes: 4}
      ]};
      checkBody = {code: 200, data: {repCode: '0000', repData: {result: true}, success: true}, message: 'OK'};
      const context = await browser.newContext({viewport: {width: 1000, height: 700}});
      await context.route('**/*', route => new URL(route.request().url()).pathname === '/captcha/check'
        ? route.fulfill({contentType: 'application/json', body: JSON.stringify(checkBody)})
        : route.fulfill({contentType: 'text/html; charset=utf-8', body: PAGE({mask: true})}));
      const page = await context.newPage();
      await page.goto('https://fixture.invalid/click-masked');
      const logs = [];
      const solved = await solve(page, {attempts: 2, log: async (event, details) => logs.push([event, details])});
      assert.equal(solved.status, 'solved', `点击被遮罩吃掉时不该判失败：${JSON.stringify(solved)}`);
      assert.equal(await page.evaluate(() => window.points.length), 3, '遮罩下每个点仍要被送进组件');
      await context.close();
    }

    // ③ 两个点挨得很近，后一个落点被前一个的标记压住：必须发现并补点，而不是少点一个
    {
      answer = {ok: true, imgW: 310, imgH: 155, elapsedMs: 200, points: [
        {x_rel: 20, y_rel: 30, word: '一', votes: 4},
        {x_rel: 24, y_rel: 32, word: '二', votes: 4},
        {x_rel: 220, y_rel: 110, word: '三', votes: 4}
      ]};
      checkBody = {code: 200, data: {repCode: '0000', repData: {result: true}, success: true}, message: 'OK'};
      const context = await browser.newContext({viewport: {width: 1000, height: 700}});
      await context.route('**/*', route => new URL(route.request().url()).pathname === '/captcha/check'
        ? route.fulfill({contentType: 'application/json', body: JSON.stringify(checkBody)})
        : route.fulfill({contentType: 'text/html; charset=utf-8', body: PAGE()}));
      const page = await context.newPage();
      await page.goto('https://fixture.invalid/click-close');
      const solved = await solve(page, {attempts: 2});
      assert.equal(solved.status, 'solved', `落点被旧标记压住时必须补点：${JSON.stringify(solved)}`);
      assert.equal(await page.evaluate(() => window.points.length), 3, '三个点一个都不能丢');
      await context.close();
    }

    // ④ 站点真的判错（两层结构里的 6207）：必须判 rejected，而不是把失败当成功
    {
      answer = {ok: true, imgW: 310, imgH: 155, elapsedMs: 200, points: [
        {x_rel: 20, y_rel: 30, word: '一', votes: 4},
        {x_rel: 200, y_rel: 40, word: '二', votes: 4},
        {x_rel: 150, y_rel: 120, word: '三', votes: 4}
      ]};
      checkBody = {code: 200, data: {repCode: '6207', repMsg: '验证失败', repData: {result: false}, success: false}};
      const context = await browser.newContext({viewport: {width: 1000, height: 700}});
      await context.route('**/*', route => new URL(route.request().url()).pathname === '/captcha/check'
        ? route.fulfill({contentType: 'application/json', body: JSON.stringify(checkBody)})
        : route.fulfill({contentType: 'text/html; charset=utf-8', body: PAGE()}));
      const page = await context.newPage();
      await page.goto('https://fixture.invalid/click-bad');
      const rejected = await solve(page, {attempts: 1});
      assert.equal(rejected.status, 'rejected', `站点判错要如实返回 rejected：${JSON.stringify(rejected)}`);
      assert.equal(rejected.repCode, '6207');
      await context.close();
    }

    console.log('浏览器测试通过：两层回执判成功 → 遮罩下补点 → 标记压住落点时补点 → 站点判错如实上报。');
  }
} finally {
  await browser?.close().catch(() => {});
  await new Promise(resolve => server.close(resolve));
}
