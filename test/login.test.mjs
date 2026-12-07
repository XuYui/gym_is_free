import test from 'node:test';
import assert from 'node:assert/strict';
import {autoLogin, isLoginPage, needsCaptcha, readLoginError, hasSiteLoginGate, clickSiteLoginGate,
  findSiteLoginGate, listLoginCandidates, isSiteLoginRoute} from '../lib/login.mjs';

const LOGIN_URL = 'https://authserver.nju.edu.cn/authserver/login?service=x';
const HOME_URL = 'https://ggtypt.nju.edu.cn/venue/venue-reservation/129';

/**
 * 最小的 page 替身：只实现 login.mjs 用到的那几个方法。
 * visible 决定 isVisible() 的返回值，texts 决定 textContent()。
 * clickThrows 用来模拟点击失败（元素不可见/被遮挡）。
 */
function fakePage({url = LOGIN_URL, visible = [], texts = {}, evaluate, clickThrows = false} = {}) {
  const calls = {fill: [], click: 0, evaluated: 0};
  const node = selector => ({
    first: () => node(selector),
    count: async () => (visible.includes(selector) || texts[selector] !== undefined ? 1 : 0),
    isVisible: async () => visible.includes(selector) || texts[selector] !== undefined,
    textContent: async () => texts[selector] ?? '',
    waitFor: async () => {},
    fill: async value => { calls.fill.push([selector, value]); },
    click: async () => { calls.click += 1; if (clickThrows) throw new Error('element is not visible'); }
  });
  return {
    calls,
    url: () => url,
    locator: node,
    evaluate: async fn => { calls.evaluated += 1; return evaluate ? evaluate(fn) : undefined; },
    fill: async (selector, value) => { calls.fill.push([selector, value]); },
    click: async selector => { calls.click += 1; }
  };
}

test('isLoginPage 只认统一身份认证域名', () => {
  assert.equal(isLoginPage(fakePage()), true);
  assert.equal(isLoginPage(fakePage({url: HOME_URL})), false);
  assert.equal(isLoginPage({url: () => 'not a url'}), false);
});

test('needsCaptcha 看到验证码容器才算需要', async () => {
  assert.equal(await needsCaptcha(fakePage({visible: ['.login-main #captchaDiv']})), true);
  assert.equal(await needsCaptcha(fakePage({visible: ['#username']})), false);
});

test('readLoginError 取第一个可见且非空的提示', async () => {
  assert.equal(await readLoginError(fakePage({texts: {'#pwdErrorTip': '  密码错误  '}})), '密码错误');
  assert.equal(await readLoginError(fakePage()), '');
});

test('不在登录页时直接当作已登录', async () => {
  const result = await autoLogin(fakePage({url: HOME_URL}), {username: 'u', password: 'p'});
  assert.equal(result.status, 'ok');
});

test('没有账号密码时不提交', async () => {
  const page = fakePage({visible: ['#username']});
  const result = await autoLogin(page, {username: '', password: ''});
  assert.equal(result.status, 'failed');
  assert.equal(page.calls.click, 0);
});

test('账号填完发现要图形验证码就停手，不白提交一次密码', async () => {
  const page = fakePage({visible: ['#username', '.login-main #captchaDiv']});
  const result = await autoLogin(page, {username: 'u', password: 'p'});
  assert.equal(result.status, 'needs-captcha');
  assert.equal(page.calls.click, 0, '不能点登录，避免累计密码错误次数');
});

test('出现拼图滑块时先自动过，过了等站点自己跳转', async () => {
  let polls = 0;
  const page = fakePage({
    visible: ['#username', '#sliderDiv .sliderContainer'],
    // 前几次仍停在登录页，模拟拖动通过后站点自己提交表单再跳转
    url: undefined
  });
  page.url = () => (++polls > 3 ? HOME_URL : LOGIN_URL);
  let slid = 0;
  const result = await autoLogin(page, {
    username: 'u', password: 'p',
    solveSlider: async () => { slid += 1; return {status: 'solved'}; }
  });
  assert.equal(slid, 1, '有滑块就应该尝试自动过');
  assert.equal(result.status, 'ok');
  // 必须点一次登录：站点的 checkForm() 在点击时才把密码加密写进 #saltPassword，
  // 而滑块通过后是站点自己 submit 表单，这时候 #saltPassword 必须有值。
  assert.equal(page.calls.click, 1, '先点登录触发滑块，滑块通过后由站点提交表单');
});

test('滑块没自动过，仍然转人工而不是硬点登录', async () => {
  const page = fakePage({visible: ['#username', '#sliderDiv .sliderContainer']});
  const result = await autoLogin(page, {
    username: 'u', password: 'p',
    solveSlider: async () => ({status: 'gave-up'})
  });
  assert.equal(result.status, 'needs-captcha');
  assert.equal(page.calls.click, 1, '只点一次登录，滑块失败不重试密码');
});

test('站点闸门只在本站域上认，统一身份认证页上的同名文案不算', async () => {
  const onAuth = fakePage({url: LOGIN_URL, evaluate: () => ({text: '统一身份认证登录', tag: 'BUTTON'})});
  const onSite = fakePage({url: HOME_URL, evaluate: () => ({text: '统一身份认证登录', tag: 'BUTTON'})});
  assert.equal(await hasSiteLoginGate(onAuth), false);
  assert.equal(await hasSiteLoginGate(onSite), true);
});

test('闸门出现时点一次「统一身份认证登录」，点完等页面跳走', async () => {
  let checks = 0;
  // 第一次探测命中闸门（打标记），点完就消失——对应站点点一下就放行
  const page = fakePage({url: HOME_URL, evaluate: () => (++checks === 1 ? {text: '统一身份认证登录', tag: 'BUTTON'} : null)});
  const logged = [];
  const result = await clickSiteLoginGate(page, {log: async (event, details) => logged.push([event, details])});
  assert.equal(result.status, 'clicked');
  assert.equal(page.calls.click, 1);
  assert.match(logged[0][0], /停在智慧场馆登录页/);
});

test('没有闸门时什么都不点', async () => {
  const page = fakePage({url: HOME_URL});
  const result = await clickSiteLoginGate(page, {});
  assert.equal(result.status, 'absent');
  assert.equal(page.calls.click, 0);
});

test('闸门点不动时报 failed，不假装点过', async () => {
  const page = fakePage({
    url: HOME_URL, evaluate: () => ({text: '统一身份认证登录', tag: 'BUTTON'}), clickThrows: true
  });
  const result = await clickSiteLoginGate(page, {timeoutMs: 50});
  assert.equal(result.status, 'failed');
  assert.match(result.message, /点击统一身份认证登录失败/);
});

test('isSiteLoginRoute 只认站点自己的登录路由', () => {
  assert.equal(isSiteLoginRoute('https://ggtypt.nju.edu.cn/venue/login'), true);
  assert.equal(isSiteLoginRoute('https://ggtypt.nju.edu.cn/venue/login?service=x'), true);
  assert.equal(isSiteLoginRoute('https://ggtypt.nju.edu.cn/venue/venue-reservation/125'), false);
  assert.equal(isSiteLoginRoute('https://authserver.nju.edu.cn/authserver/login'), false);
  assert.equal(isSiteLoginRoute('not a url'), false);
});

/**
 * 闸门的识别是在页面里跑的（连“最深的文字节点 → 最近的按钮”这段也在页面里），
 * 所以这里用 jsdom 造一个真 DOM 来验：假 page 只把 evaluate 转发进 jsdom 的窗口。
 * jsdom 不做排版，getBoundingClientRect 恒为 0，先给它一个非零矩形，否则“可见”判定全灭。
 */
async function domPage(html, url = 'https://ggtypt.nju.edu.cn/venue/login') {
  const {JSDOM} = await import('jsdom');
  const dom = new JSDOM(html, {url, runScripts: 'outside-only'});
  dom.window.eval('Element.prototype.getBoundingClientRect = () => ({width: 100, height: 20, top: 0, left: 0, right: 100, bottom: 20})');
  return {
    dom,
    url: () => dom.window.location.href,
    evaluate: async (fn, arg) => dom.window.eval(`(${fn.toString()})`)(arg)
  };
}

test('站点登录页：按钮文案在“认证/验证”两种写法与嵌套结构下都认，标记打在按钮上', async () => {
  const page = await domPage(`<!doctype html><html><body>
    <div class="login-wrap">场地预约 · 南京大学</div>
    <button id="sso"><span>统一身份认证</span>登录</button>
    <a href="#" id="help">使用帮助</a>
  </body></html>`);
  const {document} = page.dom.window;

  const gate = await findSiteLoginGate(page);
  assert.equal(gate.tag, 'BUTTON');
  assert.match(gate.text, /统一身份认证登录/);
  assert.equal(document.getElementById('sso').getAttribute('data-clh-login-gate'), '1');
  assert.equal(document.querySelector('span').getAttribute('data-clh-login-gate'), null, '标记不能落在纯文字节点上');

  document.getElementById('sso').innerHTML = '<span>统一身份验证</span>登录';
  assert.equal((await findSiteLoginGate(page)).tag, 'BUTTON', '站点把“认证”写成“验证”也要认');

  document.getElementById('sso').innerHTML = '<span>点这里进入</span>';
  assert.equal(await findSiteLoginGate(page), null);
  // 注意：这个数组是在 jsdom 的 realm 里造的，摊开一层换成当前 realm 的数组再比，
  // 否则 deepStrictEqual 会因为 Array.prototype 不同而判不等（真实 Playwright 会把它序列化过来）。
  assert.deepEqual([...(await listLoginCandidates(page))], ['场地预约 · 南京大学', '点这里进入', '使用帮助'],
    '认不出按钮时要把页面上的文字带回来，日志里才有补线索');
});

/**
 * 下面两条用的是 2026-11-24 现场探针带回来的真实字符串：
 * 全新浏览器第一跳打开 /venue/login → 统一身份认证 → 回到 /venue/login，
 * 那一页上确实有一个 <a>统一身份认证登录</a>；点完落到 /venue/home，
 * 首页上还有一句说明文字「使用南京大学统一身份认证账号和密码登录。」——
 * 句子里也含「统一身份认证」四个字，但绝对不能当按钮点。
 */
test('站点登录页：真闸门藏在页脚容器里也能认出来，取到的是那个链接', async () => {
  const page = await domPage(`<!doctype html><html><body>
    <div class="foot">智慧场馆管理系统
      <a href="/venue/login?oauth_token=159d09cdc231449cbcbf05dbe007b86e">统一身份认证登录</a>
      Copyright © Nanjing University All Rights Reserved
    </div>
  </body></html>`);
  const gate = await findSiteLoginGate(page);
  assert.equal(gate.tag, 'A', '要取到最深的那个可点元素，而不是外面的容器');
  assert.equal(gate.text, '统一身份认证登录');
});

test('站点登录页：首页那整句说明里的“统一身份认证”不算闸门', async () => {
  const page = await domPage(`<!doctype html><html><body>
    <div class="tips"><span>使用南京大学统一身份认证账号和密码登录。</span></div>
    <a href="#" id="help">使用帮助</a>
  </body></html>`, 'https://ggtypt.nju.edu.cn/venue/home');
  assert.equal(await findSiteLoginGate(page), null, '整句说明不是按钮，误点会让正常流程以为还有闸门');

  const short = await domPage(`<!doctype html><html><body>
    <a href="#" id="sso">统一身份认证</a>
  </body></html>`);
  const gate = await findSiteLoginGate(short);
  assert.equal(gate.tag, 'A', '按钮上只写四个字的写法也要认');
  assert.equal(gate.text, '统一身份认证');
});
