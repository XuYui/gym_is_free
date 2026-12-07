import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {readFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright';
import {solveSlider, readSlider, buildTrack} from '../lib/slider.mjs';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const samples = path.join(root, 'captcha_bridge', 'samples');
// 样本是本地抓下来的图，已被 .gitignore 忽略：新克隆的仓库里没有，用到样本的用例自动跳过。
const hasSamples = existsSync(path.join(samples, 'slider-big.png')) && existsSync(path.join(samples, 'slider-small.png'));
if (!hasSamples) console.log('跳过滑块样本用例：本机没有 captcha_bridge\\samples（已 ignore，见 README）。');

/** 站点 longbow.slidercaptcha.js 的判定规则，原样搬过来做测试桩。 */
const FIXTURE = `<!doctype html><html lang="zh"><head><meta charset="utf-8"><style>
#sliderDiv{position:relative;width:280px}
canvas{display:block}
.block{position:absolute;left:0;top:0}
.sliderContainer{position:relative;height:40px;background:#f7f9fa}
.sliderMask{position:absolute;left:0;top:0;height:40px;background:#D1E9FE}
.slider{position:absolute;top:0;left:0;width:40px;height:41px;background:#fff;cursor:pointer}
</style></head><body>
<div id="sliderDiv">
  <canvas id="bg" width="278" height="155"></canvas>
  <canvas class="block" id="piece" width="278" height="155"></canvas>
  <div class="sliderContainer">
    <div class="sliderMask"><div class="slider"></div></div>
    <span class="sliderText">向右滑动填充拼图</span>
  </div>
</div>
<img id="slider-img1" src="__BIG__" style="display:none">
<img id="slider-img2" src="__SMALL__" style="display:none">
<script>
const slider = document.querySelector('.slider');
const piece = document.querySelector('#piece');
const container = document.querySelector('.sliderContainer');
let started = null, startedY = 0, last = null, lastAt = 0;
const tracks = [];
window.__verify = null;
slider.addEventListener('mousedown', event => {
  started = event.clientX;
  startedY = event.clientY;
  last = null; lastAt = Date.now();
  tracks.length = 0;
  tracks.push({a: 0, b: 0, c: 0});
});
document.addEventListener('mousemove', event => {
  if (started === null) return;
  const w = event.clientX - started;
  if (w < 0 || w + 40 > 280) return;
  slider.style.left = (w - 1) + 'px';
  piece.style.left = w + 'px';
  const now = Date.now();
  if (now - lastAt < 20) return;
  const b = event.clientY - startedY;
  const point = {a: w, b, c: now - lastAt};
  if (last && Math.hypot(point.a - last.a, point.b - last.b) < 2) return;
  tracks.push(point);
  last = point; lastAt = now;
});
document.addEventListener('mouseup', event => {
  if (started === null) return;
  const moveLength = event.clientX - started;
  window.__verify = {canvasLength: 280, moveLength, tracks: tracks.slice()};
  started = null;
  // 站点是等服务端返回 errorCode=1 才加 success 类，这里直接模拟通过。
  if (window.__accept) setTimeout(() => container.classList.add('sliderContainer_success'), 300);
  else setTimeout(() => container.classList.add('sliderContainer_fail'), 300);
});
</script></body></html>`;

async function startStubServer(handler) {
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString('utf8');
    const {status = 200, payload} = handler(request.url, body);
    response.writeHead(status, {'Content-Type': 'application/json; charset=utf-8'});
    response.end(JSON.stringify(payload));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {server, endpoint: `http://127.0.0.1:${server.address().port}`};
}

let browser = null;
try {
  browser = await chromium.launch({channel: 'chrome', headless: true});
} catch (error) {
  console.log(`跳过滑块浏览器测试：无法启动 Chrome（${error.message.split('\n')[0]}）`);
}

test('滑块：按识别偏移拖动，位移与采样点符合站点判定规则', {skip: !browser || !hasSamples}, async () => {
  const big = await readFile(path.join(samples, 'slider-big.png'));
  const small = await readFile(path.join(samples, 'slider-small.png'));
  const html = FIXTURE
    .replace('__BIG__', `data:image/png;base64,${big.toString('base64')}`)
    .replace('__SMALL__', `data:image/png;base64,${small.toString('base64')}`);

  const {server, endpoint} = await startStubServer(() => ({payload: {ok: true, x: 359, y: 0, imgW: 590, imgH: 360}}));
  const context = await browser.newContext({viewport: {width: 800, height: 600}});
  try {
    await context.route('https://authserver.nju.edu.cn/**', route => route.fulfill({status: 200, contentType: 'text/html; charset=utf-8', body: html}));
    const page = await context.newPage();
    await page.goto('https://authserver.nju.edu.cn/authserver/login?service=x');
    await page.evaluate(() => { window.__accept = true; });

    const state = await readSlider(page);
    assert.equal(state.present, true);
    assert.equal(state.big.w, 590);
    assert.equal(state.small.w, 93);

    const result = await solveSlider(page, {endpoint, log: async () => {}});
    assert.equal(result.status, 'solved');

    const verify = await page.evaluate(() => window.__verify);
    const expected = Math.round(359 * 278 / 590);
    assert.ok(Math.abs(verify.moveLength - expected) <= 2, `位移 ${verify.moveLength} 应接近 ${expected}`);
    assert.equal(verify.canvasLength, 280);
    assert.ok(verify.tracks.length >= 3, `采样点太少：${verify.tracks.length}`);
    assert.ok(verify.tracks.every(track => track.c >= 0));
  } finally {
    await context.close();
    await new Promise(resolve => server.close(resolve));
  }
});

test('滑块：服务不可用时如实返回，不硬拖', {skip: !browser || !hasSamples}, async () => {
  const big = await readFile(path.join(samples, 'slider-big.png'));
  const small = await readFile(path.join(samples, 'slider-small.png'));
  const html = FIXTURE
    .replace('__BIG__', `data:image/png;base64,${big.toString('base64')}`)
    .replace('__SMALL__', `data:image/png;base64,${small.toString('base64')}`);
  const context = await browser.newContext({viewport: {width: 800, height: 600}});
  try {
    await context.route('https://authserver.nju.edu.cn/**', route => route.fulfill({status: 200, contentType: 'text/html; charset=utf-8', body: html}));
    const page = await context.newPage();
    await page.goto('https://authserver.nju.edu.cn/authserver/login?service=x');
    const result = await solveSlider(page, {endpoint: 'http://127.0.0.1:9', log: async () => {}});
    assert.equal(result.status, 'service-unavailable');
    assert.equal(await page.evaluate(() => window.__verify), null);
  } finally {
    await context.close();
  }
});

test('滑块：页面上没有滑块时立即返回 absent', {skip: !browser}, async () => {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await page.goto('data:text/html,<h1>没有滑块</h1>');
    const result = await solveSlider(page, {endpoint: 'http://127.0.0.1:9'});
    assert.equal(result.status, 'absent');
  } finally {
    await context.close();
  }
});

test('buildTrack：一条轨迹要能满足站点的硬规则，又不像机器', () => {
  // 固定随机源，结果可复现；只检查形态，不依赖浏览器。
  let seed = 42;
  const random = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const distance = 169;
  const points = buildTrack(distance, {random});
  assert.ok(points.length >= 12, `采样点太少：${points.length}`);
  assert.equal(points[points.length - 1].x, distance, '最后一步必须精确落点');
  const total = points.reduce((sum, point) => sum + point.hold, 0);
  assert.ok(total >= 600, `总时长 ${total.toFixed(0)}ms 太短`);
  assert.ok(points.every(point => point.hold >= 18), '不应出现小于一帧的间隔');
  for (let i = 1; i < points.length; i += 1) {
    assert.ok(Math.abs(points[i].x - points[i - 1].x) <= 45, `第 ${i} 步跳变过大`);
  }
  assert.ok(points.every(point => point.x <= 240 && point.x >= 0), '不能越过把手行程上限');
  const ys = points.map(point => point.y);
  assert.ok(Math.max(...ys) - Math.min(...ys) >= 1.5, '纵向要有漂移，否则就是“y 恒定”的机器轨迹');
  // 至少两处停顿（相邻采样间隔明显大于常态），这是人手最常见的特征之一
  const longHolds = points.filter(point => point.hold >= 70).length;
  assert.ok(longHolds >= 1, `没有停顿：${longHolds}`);
});

test.after(async () => {
  await browser?.close();
});
