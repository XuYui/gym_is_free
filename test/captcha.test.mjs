// 文字点选验证码：纯函数 + 浏览器 fixture 集成（不访问真实站点，也不依赖 Python 识别服务）。
// 浏览器部分在本机沙箱内可能无法启动 Chrome（spawn EPERM），此时只跑纯函数并打印跳过原因。
import assert from 'node:assert/strict';
import http from 'node:http';
import {chromium} from 'playwright';
import {parsePrompt, toViewport, solveClickWord} from '../lib/captcha.mjs';

// ---------- 1. 纯函数 ----------
assert.deepEqual(parsePrompt('请完成安全验证 请依次点击【许,文,急】'), ['许', '文', '急']);
assert.deepEqual(parsePrompt('请依次点击【一、二，三】'), ['一', '二', '三']);
assert.deepEqual(parsePrompt('没有方括号'), []);
assert.deepEqual(parsePrompt(''), []);

const mapped = toViewport({x_rel: 100, y_rel: 50}, {x: 461, y: 248.5, width: 330, height: 155}, {width: 310, height: 155});
assert.equal(Math.round(mapped.x), 461 + Math.round(100 * 330 / 310));
assert.equal(Math.round(mapped.y * 10) / 10, 298.5);
assert.throws(() => toViewport({x_rel: 1, y_rel: 1}, null, {width: 1, height: 1}));
assert.throws(() => toViewport({x_rel: 1, y_rel: 1}, {x: 0, y: 0, width: 1, height: 1}, null));
console.log('纯函数测试通过：提示解析、坐标换算。');

// ---------- 2. 本地桩识别服务（/solve 与 /captcha/check） ----------
const answers = [];
let checkPolicy = '0000';
let solveCalls = 0;
let failFrom = Infinity;
const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', chunk => chunks.push(chunk));
  req.on('end', () => {
    const body = Buffer.concat(chunks).toString('utf8');
    if (req.url.startsWith('/captcha/check')) {
      res.writeHead(200, {'content-type': 'application/json'});
      res.end(JSON.stringify({repCode: checkPolicy, repMsg: checkPolicy === '0000' ? null : '验证失败'}));
      return;
    }
    answers.push(JSON.parse(body || '{}'));
    solveCalls += 1;
    const answer = solveCalls < failFrom
      ? {ok: true, imgW: 310, imgH: 155, elapsedMs: 210, points: [
          {x_rel: 10, y_rel: 20, word: '一', votes: 4},
          {x_rel: 200, y_rel: 40, word: '二', votes: 4},
          {x_rel: 150, y_rel: 120, word: '三', votes: 4}
        ]}
      : {ok: false, reason: '未识别到提示字 三'};
    res.writeHead(200, {'content-type': 'application/json'});
    res.end(JSON.stringify(answer));
  });
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const endpoint = `http://127.0.0.1:${server.address().port}`;

// fixture 页面：结构与站点一致（.verifybox / .verify-img-panel img / .verify-msg / .verify-refresh），
// 并且像真站点那样：点完最后一个字后 POST /captcha/check，由服务端回执决定通过还是失败。
const FIXTURE = `<!doctype html><meta charset="utf-8"><body>
<div class="verifybox">
  <div class="verify-img-out">
    <div class="verify-img-panel" style="position:relative;width:330px;height:155px">
      <img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==" alt=""
           style="width:330px;height:155px">
    </div>
  </div>
  <div class="verify-bar-area"><span class="verify-msg">请完成安全验证 请依次点击【一,二,三】</span></div>
  <div class="verify-refresh" style="width:20px;height:20px" onclick="window.refreshes=(window.refreshes||0)+1;window.__bump()">刷新</div>
</div>
<script>
  window.clicks = [];
  window.checks = 0;
  window.__bump = () => {
    const img = document.querySelector('.verify-img-panel img');
    img.src = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==' + '#' + (window.refreshes || 0);
  };
  document.querySelector('.verify-img-panel img').addEventListener('click', async event => {
    const rect = event.target.getBoundingClientRect();
    window.clicks.push({
      x: Math.round((event.clientX - rect.left) * 100) / 100,
      y: Math.round((event.clientY - rect.top) * 100) / 100
    });
    if (window.clicks.length < 3) return;
    window.checks += 1;
    const reply = await fetch('/captcha/check', {method: 'POST', body: '{}'}).then(r => r.json()).catch(() => ({repCode: '0'}));
    if (reply.repCode === '0000') document.querySelector('.verifybox').style.display = 'none';
    window.__lastRep = window.__lastRep || [];
    window.__lastRep.push(reply.repCode);
  });
</script></body>`;

let browser;
try {
  browser = await chromium.launch({channel: 'chrome', headless: true});
} catch (error) {
  console.log(`跳过浏览器 fixture 测试：无法启动 Chrome（${String(error.message).split('\n')[0]}）。`);
}

try {
  if (browser) {
    const context = await browser.newContext({viewport: {width: 1200, height: 800}});
    await context.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.pathname === '/captcha/check') {
        return route.fulfill({
          contentType: 'application/json',
          body: JSON.stringify({repCode: checkPolicy, repMsg: checkPolicy === '0000' ? null : '验证失败'})
        });
      }
      return route.fulfill({contentType: 'text/html; charset=utf-8', body: FIXTURE});
    });
    const page = await context.newPage();
    await page.goto('https://fixture.invalid/captcha');

    // ① 正常：站点回执 0000 → 立即判成功，不靠等弹层关闭
    checkPolicy = '0000';
    const events = [];
    const solved = await solveClickWord(page, {
      endpoint, attempts: 2, clickDelayMs: 10, log: async (event, details) => events.push([event, details])
    });
    assert.equal(solved.status, 'solved');
    assert.ok(solved.elapsedMs < 1500, `点完到判通过应很快，实际 ${solved.elapsedMs}ms`);
    assert.deepEqual(answers[0].words, ['一', '二', '三']);
    assert.ok(answers[0].image.startsWith('data:'), '应把内联图片交给识别服务');
    const clicks = await page.evaluate(() => window.clicks);
    assert.equal(clicks.length, 3, '应按提示字个数点击');
    // 图片坐标 → 显示坐标：10/310、200/310、150/310 换算到 330px 宽；浏览器点击落在整数像素上，允许 1.5px 误差
    const expectedX = [10 * 330 / 310, 200 * 330 / 310, 150 * 330 / 310];
    const expectedY = [20, 40, 120];
    clicks.forEach((click, index) => {
      assert.ok(Math.abs(click.x - expectedX[index]) <= 1.5, `第 ${index + 1} 次点击横向位置偏差过大：${click.x} vs ${expectedX[index]}`);
      assert.ok(Math.abs(click.y - expectedY[index]) <= 1.5, `第 ${index + 1} 次点击纵向位置偏差过大：${click.y} vs ${expectedY[index]}`);
    });
    // 点击顺序必须与提示字顺序一致（横向坐标 10 → 200 → 150，不是递增，正好证明按提示词而非按位置排）
    assert.ok(clicks[0].x < clicks[2].x && clicks[2].x < clicks[1].x, '点击顺序应为提示字顺序');
    assert.equal(events[0][0], '识别完成');

    // ② 站点判错：没有一句 DOM 错误文案，只靠 /captcha/check 的回执就要立刻换题重试
    await page.evaluate(() => {
      window.clicks = [];
      window.refreshes = 0;
      window.checks = 0;
      document.querySelector('.verifybox').style.display = 'block';
    });
    checkPolicy = '6207';
    failFrom = solveCalls + 2; // 第一题正常识别（会被站点判错），换题后模拟识别失败
    const startedAt = Date.now();
    const rejected = await solveClickWord(page, {endpoint, attempts: 2, clickDelayMs: 10});
    const rejectedMs = Date.now() - startedAt;
    assert.equal(rejected.status, 'not_solved', '第一题被判错 → 换题 → 第二题识别不出 → 交给人工');
    assert.equal((await page.evaluate(() => window.clicks)).length, 3, '被判错的那次确实点过');
    assert.equal(await page.evaluate(() => window.refreshes), 1, '判错后应换一题再试一次');
    assert.ok(rejectedMs < 4000, `判错到换题不应拖太久，实际 ${rejectedMs}ms`);

    // ③ 没有验证码：直接返回 absent
    await page.evaluate(() => { document.querySelector('.verifybox').style.display = 'none'; });
    const absent = await solveClickWord(page, {endpoint, attempts: 2, appearTimeoutMs: 300});
    assert.equal(absent.status, 'absent');

    console.log('浏览器 fixture 测试通过：按回执秒判通过 → 判错立即换题 → 坐标与顺序正确 → 无验证码立即返回。');
  }
} finally {
  await browser?.close().catch(() => {});
  await new Promise(resolve => server.close(resolve));
}
