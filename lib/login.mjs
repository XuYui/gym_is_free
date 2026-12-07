/**
 * 统一身份认证（authserver.nju.edu.cn）自动登录，以及场地预约站点自己的
 * “统一身份认证登录”闸门页（见 findSiteLoginGate）。
 * 只做“填表 + 点登录”这两件事：密码框的加盐加密由页面自己的 JS 在提交时完成
 * （见站点 login.js 的 checkForm()），所以不要用 form.submit() 之类的捷径。
 */
import {SITE} from './task.mjs';

export const LOGIN_HOST = 'authserver.nju.edu.cn';
/** 场地预约站点域名：登录态刚建好或过期时，站点会先给一个“统一身份认证登录”闸门页。 */
export const SITE_HOST = new URL(SITE).hostname;
/**
 * 闸门按钮文案。完整短语按“认证/验证”两种写法认；另外按钮上只写「统一身份认证」四个字也认，
 * 但那种写法要求元素文字足够短——场馆首页有一句「使用南京大学统一身份认证账号和密码登录。」，
 * 整句话里也含这四个字，绝不能当按钮点（2026-11-24 现场探针实测踩到）。
 */
export const GATE_TEXTS = ['统一身份认证登录', '统一身份验证登录'];
const GATE_SHORT_TEXTS = ['统一身份认证', '统一身份验证'];
const MAX_SHORT_LABEL = 12;
/** 文档和日志里提的那个完整文案。 */
export const GATE_TEXT = '统一身份认证登录';
/** 站点自己的登录路由：登录态没建好时，开浏览器第一跳常常被丢到这里。 */
const SITE_LOGIN_PATH = '/venue/login';
/** 命中闸门时先给元素打标记，再按标记点，省得再写一套脆弱的 CSS 选择器。 */
const GATE_MARK = 'data-clh-login-gate';

/** 站点 login.js 里的错误提示容器（LOGIN_*_ID 旁边的那些 tip）。 */
const ERROR_SELECTORS = [
  '.item-error-tip', '#showErrorTip', '#pwdErrorTip', '#nameErrorTip', '#captchaErrorTip',
  '#msg', '.auth_error', '.login-error', '#errorMsg', '.authError', '.loginError'
];

/** 图形/滑块验证码容器：出现即说明这次要过验证（滑块能自动过，其余转人工）。 */
const CAPTCHA_SELECTORS = [
  '.login-main #captchaDiv', '#captcha', '#captchaImg', '.container-ge', '.geetest_panel', '.verifybox',
  '#captcha-id', '#sliderDiv .sliderContainer'
];

export function isLoginPage(page) {
  try {
    return new URL(page.url()).hostname === LOGIN_HOST;
  } catch {
    return false;
  }
}

/**
 * URL 是不是站点自己的登录路由（/venue/login）。开浏览器第一跳、登录态刚过期时落在这里：
 * 这一页上没有「统一身份认证登录」按钮时不能当成“已经登录好了”，要交给人。
 */
export function isSiteLoginRoute(url) {
  try {
    const {pathname} = new URL(url);
    return pathname === SITE_LOGIN_PATH || pathname.startsWith(`${SITE_LOGIN_PATH}/`);
  } catch {
    return false;
  }
}

/**
 * 场地预约站点上的“统一身份认证登录”闸门：统一身份认证过了之后，站点有时不直接进场地页，
 * 而是先停在一个只有这个按钮的页面，点一下才放行（点它不会再要一次账号密码）。
 * 命中时给元素打上标记并返回它的信息；不在本站、或者页面上没有这个按钮时返回 null。
 */
export async function findSiteLoginGate(page) {
  let current = '';
  try { current = page.url(); } catch { return null; }
  let host = '';
  try { host = new URL(current).hostname; } catch { return null; }
  if (!host || host === LOGIN_HOST || !(host === SITE_HOST || host.endsWith(`.${SITE_HOST}`))) return null;
  const found = await page.evaluate(({texts, shorts, maxShort, mark}) => {
    const flat = value => String(value ?? '').replace(/\s+/g, '');
    const needles = texts.map(flat);
    const shortNeedles = shorts.map(flat);
    const shown = element => {
      const rect = element.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };
    // 完整短语一定认；只写「统一身份认证」四个字的写法要求文字够短，
    // 免得把「使用南京大学统一身份认证账号和密码登录。」这种整句说明当成按钮。
    const looksLikeGate = text =>
      needles.some(needle => text.includes(needle))
      || (text.length <= maxShort && shortNeedles.some(needle => text.includes(needle)));
    const hits = [...document.querySelectorAll('body *')]
      .filter(element => looksLikeGate(flat(element.textContent)) && shown(element));
    // 命中的元素里如果有一个包含另一个，外层是容器：只认最深的那些。
    const deepest = hits.filter(element => !hits.some(other => other !== element && element.contains(other)));
    for (const element of deepest) {
      const target = element.closest('button, a, [role="button"], input[type="button"], input[type="submit"], .ivu-btn, .el-button') || element;
      if (!shown(target)) continue;
      target.setAttribute(mark, '1');
      return {text: (flat(target.textContent) || flat(element.textContent)).slice(0, 40), tag: target.tagName};
    }
    return null;
  }, {texts: GATE_TEXTS, shorts: GATE_SHORT_TEXTS, maxShort: MAX_SHORT_LABEL, mark: GATE_MARK}).catch(() => null);
  return found ? {...found, url: current} : null;
}

/**
 * 站点登录页上没认出闸门按钮时，列出页面上可见、像按钮的文案。
 * 这一类“没找到”只能靠日志补线索：把页面自己写的字带回来，下次就能照着补选择器。
 */
export async function listLoginCandidates(page, limit = 8) {
  return await page.evaluate(max => {
    const shown = element => {
      const rect = element.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };
    const textOf = element => String(element.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 24);
    const out = [];
    const nodes = [...document.querySelectorAll('button, a, [role="button"], input[type="button"], input[type="submit"], [class*="btn"], [class*="login"]')];
    for (const element of nodes) {
      if (!shown(element)) continue;
      const text = textOf(element) || String(element.value ?? '').trim().slice(0, 24);
      if (!text || out.includes(text)) continue;
      out.push(text);
      if (out.length >= max) break;
    }
    return out;
  }, limit).catch(() => []);
}

/** 当前页面是否停在“统一身份认证登录”闸门。 */
export async function hasSiteLoginGate(page) {
  return !!(await findSiteLoginGate(page));
}

/**
 * 闸门出现时点一次「统一身份认证登录」，等页面跳走（或闸门消失）。
 * 只点一次，限次由调用方负责；返回 {status: 'absent'|'clicked'|'failed'}。
 */
export async function clickSiteLoginGate(page, {log = async () => {}, timeoutMs = 15000} = {}) {
  const gate = await findSiteLoginGate(page);
  if (!gate) return {status: 'absent'};
  await log('停在智慧场馆登录页，点一次「统一身份认证登录」', {页面: gate.url, 按钮: gate.text});
  const before = gate.url;
  try {
    await page.locator(`[${GATE_MARK}]`).first().click({timeout: 5000});
  } catch (error) {
    return {status: 'failed', message: `点击统一身份认证登录失败：${error.message}`};
  } finally {
    // 标记只是点击用的临时锚点，点完就撤掉；页面已经跳走时撤不掉也没关系。
    await page.evaluate(mark => document.querySelector(`[${mark}]`)?.removeAttribute(mark), GATE_MARK).catch(() => {});
  }
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (page.url() !== before) return {status: 'clicked', url: page.url()};
    if (!(await hasSiteLoginGate(page))) return {status: 'clicked', url: page.url()};
    await sleep(300);
  }
  return {status: 'clicked', url: page.url(), timeout: true};
}

/** 页面上出现的登录错误提示（取第一个非空的）。 */
export async function readLoginError(page) {
  for (const selector of ERROR_SELECTORS) {
    const locator = page.locator(selector).first();
    if (await locator.count().catch(() => 0) === 0) continue;
    if (!(await locator.isVisible().catch(() => false))) continue;
    const text = (await locator.textContent().catch(() => ''))?.trim();
    if (text) return text;
  }
  return '';
}

/** 页面是否正在要求验证码。 */
export async function needsCaptcha(page) {
  for (const selector of CAPTCHA_SELECTORS) {
    const locator = page.locator(selector).first();
    if (await locator.count().catch(() => 0) === 0) continue;
    if (await locator.isVisible().catch(() => false)) return true;
  }
  return false;
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** 出问题时把"现在到底是哪个页面"写进日志，便于对照排查。 */
async function describePage(page) {
  let url = '';
  let title = '';
  try { url = page.url(); } catch { url = '(取不到)'; }
  try { title = (await page.title()).trim(); } catch { title = '(取不到)'; }
  return `当前页面 ${url}｜标题 ${title || '(空)'}`;
}

/**
 * 尝试自动登录。
 * 返回 {status: 'ok'|'needs-captcha'|'failed'|'timeout', message?}
 * 不做密码重试：密码错了再试只会把账号锁住，转人工更安全。
 * 如果传了 solveSlider（滑块求解器回调），遇到拼图滑块会先试着自动拖过去。
 */
export async function autoLogin(page, {
  username, password, log = async () => {}, timeoutMs = 30000, solveSlider = null
} = {}) {
  if (!username || !password) return {status: 'failed', message: '没有可用的账号密码'};
  if (!isLoginPage(page)) return {status: 'ok'};
  const deadline = Date.now() + timeoutMs;
  const usernameInput = page.locator('#username').first();
  try {
    // 登录页有“账号登录 / 扫码登录”两个视图：扫码视图下输入框是隐藏的。
    // 所以先等元素存在，再确保它可见，必要时切回“账号登录”。
    await usernameInput.waitFor({state: 'attached', timeout: 20000});
  } catch {
    return {status: 'timeout', message: `登录页没加载出账号输入框（${await describePage(page)}）`};
  }
  if (!(await usernameInput.isVisible().catch(() => false))) {
    await page.locator('#userNameLogin_a').first().click({timeout: 3000}).catch(() => {});
    await sleep(400);
  }
  if (!(await usernameInput.isVisible().catch(() => false))) {
    return {status: 'timeout', message: `账号输入框不可见（${await describePage(page)}）`};
  }

  await page.fill('#username', username);
  await page.fill('#password', password);
  if (await imageCaptchaVisible()) {
    // 图形码我们不解，连登录都不点，省得白提交一次。
    return {status: 'needs-captcha', message: '这次登录要求图形验证码'};
  }
  // 直接点登录：站点的 startLogin() -> checkForm() 会在这时候把密码加密写进
  // #saltPassword，再决定弹不弹验证码。先自己调 checkNeedCaptcha() 再滑滑块是不行的——
  // 滑完站点直接 submit 表单，而 #saltPassword 还是空的，会被打回“必须录入密码。”。
  await log('自动登录：已填入账号密码，点击登录');
  await page.click('#login_submit');

  const sliderPossible = typeof solveSlider === 'function';
  let sliderRounds = 0;
  const started = Date.now();
  while (Date.now() < deadline) {
    if (!isLoginPage(page)) {
      await log('自动登录成功');
      return {status: 'ok'};
    }
    if (await imageCaptchaVisible()) {
      // 图形码我们不解，直接交给人。
      const error = await readLoginError(page);
      return {status: 'needs-captcha', message: error || '这次登录要求图形验证码'};
    }
    if (await needsCaptcha(page)) {
      if (!sliderPossible) {
        return {status: 'needs-captcha', message: '这次登录要求滑块验证码（没有可用的滑块求解器）'};
      }
      sliderRounds += 1;
      const solved = await trySlider();
      if (solved === 'solved') {
        const after = await waitNavigate('滑块通过后');
        if (after.status === 'ok') return after;
        if (after.status === 'failed') return after;
      }
      if (sliderRounds >= 3) {
        const error = await readLoginError(page);
        return {status: 'needs-captcha', message: error || '滑块连续 3 次没有自动通过'};
      }
      // 站点在失败 1 秒后换一张图，等它换完再来一轮。
      await sleep(1200);
      continue;
    }
    const error = await readLoginError(page);
    if (error) return {status: 'failed', message: error};
    if (Date.now() - started > 15000) {
      // 既没跳走也没报错：多半是页面在等别的东西（比如二次验证），交给人。
      return {status: 'timeout', message: '点了登录但页面没有跳转（可能需要二次验证）'};
    }
    await sleep(300);
  }
  return {status: 'timeout', message: '等待登录跳转超时'};

  /** 图形验证码（不是滑块）是否可见。 */
  async function imageCaptchaVisible() {
    for (const selector of ['#captchaImg', '.login-main #captchaDiv']) {
      const locator = page.locator(selector).first();
      if (await locator.count().catch(() => 0) === 0) continue;
      if (await locator.isVisible().catch(() => false)) return true;
    }
    return false;
  }

  /** 有滑块就滑一次；返回 'solved' | 'skipped'。 */
  async function trySlider() {
    if (typeof solveSlider !== 'function') return 'skipped';
    const result = await solveSlider(page).catch(error => ({status: 'failed', message: String(error?.message || error)}));
    if (result?.status === 'solved') return 'solved';
    await log(`滑块没有自动通过：${result?.message || result?.status || '未知原因'}`);
    return 'skipped';
  }

  /** 滑块通过后表单会被站点自己提交，这里等它跳走。 */
  async function waitNavigate(label) {
    const until = Date.now() + 12000;
    while (Date.now() < until) {
      if (!isLoginPage(page)) {
        await log('自动登录成功');
        return {status: 'ok'};
      }
      const error = await readLoginError(page);
      if (error) return {status: 'failed', message: error};
      await sleep(300);
    }
    return {status: 'timeout', message: `${label}页面没有跳转`};
  }
}
