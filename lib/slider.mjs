/**
 * 统一身份认证的拼图滑块（captchaSwitch=2 时的 longbow.slidercaptcha）。
 *
 * 站点把滑块做成“真拖动才能过”：拖完会 POST /common/verifySliderCaptcha.htl，
 * 签名用的 safeSecure 就在页面里，我们无法伪造，只能把滑块真的拖过去。
 * 我们做的事：取出背景图/小图 → 本地识别偏移 → 按画布比例换成像素 → 拖 → 等结果。
 */

/** 滑块相关的 DOM 位置（都来自 longbow.slidercaptcha.js 的 initDOM）。 */
export const SLIDER_ROOT = '#sliderDiv';
export const SLIDER_SUCCESS = '.sliderContainer_success';
export const SLIDER_FAIL = '.sliderContainer_fail';
export const SLIDER_HANDLE = `${SLIDER_ROOT} .slider`;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** 当前页面上的滑块状态（图片、画布宽度、是否已成功/失败）。 */
export async function readSlider(page) {
  return page.evaluate(({root, success, fail}) => {
    const element = document.querySelector(root);
    if (!element) return {present: false};
    const visible = !!(element.offsetWidth || element.offsetHeight || element.getClientRects().length);
    if (!visible) return {present: false};
    const big = document.querySelector('#slider-img1');
    const small = document.querySelector('#slider-img2');
    const box = element.getBoundingClientRect();
    const canvas = element.querySelector('canvas');
    return {
      present: true,
      success: !!element.querySelector(success),
      fail: !!element.querySelector(fail),
      moving: !!element.querySelector('.sliderContainer_active'),
      width: Math.round(box.width),
      height: Math.round(box.height),
      canvasWidth: canvas ? canvas.width : 0,
      big: big ? {src: big.getAttribute('src') || '', w: big.naturalWidth, h: big.naturalHeight} : null,
      small: small ? {src: small.getAttribute('src') || '', w: small.naturalWidth, h: small.naturalHeight} : null
    };
  }, {root: SLIDER_ROOT, success: SLIDER_SUCCESS, fail: SLIDER_FAIL});
}

/** 等滑块出现（提交登录后可能要等 1~2 秒才注入）。 */
export async function waitForSlider(page, {timeoutMs = 4000, intervalMs = 150} = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = await readSlider(page).catch(() => ({present: false}));
    if (state.present) return state;
    await sleep(intervalMs);
  }
  return {present: false};
}

/** 识别服务拒绝时把它写的中文原因带出来（比如“no_puzzle_captcha 不可用”）。 */
async function refusalReason(response) {
  const body = await response.json().catch(() => null);
  return body?.reason || `识别服务返回 ${response.status}`;
}

/** 问本地识别服务要偏移量（背景图里孔洞的左上角像素坐标）。 */
async function askSliderSolver(endpoint, {background, puzzle, timeoutMs = 15000}) {
  const response = await fetch(`${endpoint.replace(/\/$/, '')}/solve-slider`, {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({background, puzzle}),
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!response.ok) throw new Error(await refusalReason(response));
  const payload = await response.json();
  if (!payload.ok) throw new Error(payload.reason || '识别失败');
  return payload;
}

/** 画布宽度（站点把 590 宽的背景图画进 278 的画布里）与把手宽度，都从插件常量来。 */
const CANVAS_WIDTH = 278;
const HANDLE_WIDTH = 40;

/** 生成一条“像人手”的拖动轨迹，单位是画布内的 CSS 像素。 */
export function buildTrack(distance, {random = Math.random} = {}) {
  const target = Math.max(2, Math.min(CANVAS_WIDTH - HANDLE_WIDTH, Math.round(distance)));
  const steps = Math.max(14, Math.min(46, Math.round(target / 4)));
  const room = CANVAS_WIDTH - HANDLE_WIDTH - target;
  // 真手常会推过一点再拉回；贴着行程上限时改成“先差一点、再补上来”，
  // 因为插件对越界事件直接丢弃（w+40>width），推过去也补不回来。
  const overshoot = room >= 10 ? 3 + random() * 5 : -(3 + random() * 4);
  const peak = Math.min(CANVAS_WIDTH - HANDLE_WIDTH, Math.max(0, target + overshoot));
  const amp = 2 + random() * 2.4;
  const freq = 0.8 + random() * 0.7;
  const points = [];
  const push = (x, y, hold) => points.push({x, y, hold});
  // 按下后先挪一两像素，和插件在 mousedown 时插的那个 {0,0,0} 拉开一点
  for (let i = 0; i <= steps; i += 1) {
    const u = i / steps;
    const eased = 1 - (1 - u) ** (2 + random() * 0.9);
    let x = peak * eased;
    if (i > 0 && i < steps) x += (random() - 0.5) * 2.4;
    const y = amp * Math.sin(2 * Math.PI * freq * u) * (1 - 0.65 * u) + (random() - 0.5) * 1.4;
    // 间隔从 20ms 起、平方分布：多数 20~40ms，偶尔 80ms 以上；到 0.8/0.92 附近停一下
    let hold = 20 + 62 * random() ** 2;
    if (i === Math.round(steps * 0.8) || i === Math.round(steps * 0.92)) hold += 70 + random() * 90;
    push(i === 0 ? 0.5 + random() : x, y, hold);
  }
  // 过冲回调：指数收敛回目标点，最后一步精确落点
  const correction = 4 + Math.round(random() * 3);
  for (let k = 1; k <= correction; k += 1) {
    const ratio = 1 - Math.exp(-3 * k / correction);
    const x = peak - (peak - target) * ratio + (k < correction ? (random() - 0.5) * 1.6 : 0);
    push(x, (random() - 0.5) * 1.2, 24 + random() * 34);
  }
  points[points.length - 1] = {x: target, y: 0, hold: 40 + random() * 40};
  // 站点要 300ms 以上、至少 10 个点；这里留足余量，单步不超过 45px
  const total = points.reduce((sum, p) => sum + p.hold, 0);
  if (total < 600) {
    const k = 600 / Math.max(total, 1);
    for (const p of points) p.hold *= k;
  }
  for (let i = 1; i < points.length; i += 1) {
    if (Math.abs(points[i].x - points[i - 1].x) > 45) {
      const mid = {x: (points[i].x + points[i - 1].x) / 2, y: (points[i].y + points[i - 1].y) / 2, hold: 24};
      points.splice(i, 0, mid);
      i += 1;
    }
  }
  return points;
}

/**
 * 把滑块拖到 toX（画布内的像素位移）。
 * 站点的采样规则：间隔 <20ms 的事件会被丢弃、单步位移 <2px 也会被丢弃，
 * 所以轨迹要慢、要有纵向漂移、要有停顿——这些正是服务端判“像不像人”能看到的材料。
 */
export async function dragTo(page, toX) {
  const handle = page.locator(SLIDER_HANDLE).first();
  const box = await handle.boundingBox();
  if (!box) throw new Error('找不到滑块把手');
  const startX = box.x + box.width / 2;
  const startY = box.y + box.height / 2;
  await page.mouse.move(startX, startY);
  await sleep(40 + Math.random() * 60);
  await page.mouse.down();
  for (const point of buildTrack(toX)) {
    await page.mouse.move(startX + point.x, startY + point.y);
    await sleep(point.hold);
  }
  await page.mouse.up();
}

/**
 * 拖动结束后等结果：成功 / 失败 / 滑块消失 / 没反应。
 * 站点自己的判定（verifySliderCaptcha 的 errorCode=1）最可靠，DOM 上的
 * sliderContainer_success/fail 只是它的副作用，所以两者都看。
 */
async function waitSliderOutcome(page, {timeoutMs = 5000, intervalMs = 150, verdicts = [], from = 0} = {}) {
  const mine = () => verdicts.slice(from);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const seen = mine();
    if (seen.length) return seen[seen.length - 1] === 1 ? 'success' : 'fail';
    const state = await readSlider(page).catch(() => ({present: false}));
    if (state.success) return 'success';
    if (state.fail) return 'fail';
    if (!state.present) return 'gone';
    await sleep(intervalMs);
  }
  const seen = mine();
  return seen.length ? (seen[seen.length - 1] === 1 ? 'success' : 'fail') : 'timeout';
}

/**
 * 站点只在“确实需要验证码”时才用 ajax 把滑块注入页面，有时这个注入会晚于我们的检查。
 * 这里按站点自己的入口（captchaSwitch=2 时的 createSliderCaptcha）催一次，不算作弊——
 * 只是提前把站点本来就要画的滑块画出来。
 */
async function forceRenderSlider(page) {
  return page.evaluate(() => {
    if (typeof createSliderCaptcha !== 'function') return false;
    if (String(typeof captchaSwitch === 'string' ? captchaSwitch : captchaSwitch) !== '2') return false;
    const holder = document.querySelector('#sliderCaptchaDiv');
    if (holder && holder.innerHTML.trim()) return false; // 站点自己已经画好了，别重复初始化
    createSliderCaptcha();
    return true;
  }).catch(() => false);
}

/**
 * 等滑块“安静”下来：站点自己的注入/换图可能比我们晚一拍，
 * 图还在换的时候去拖，拖的是上一张图的坐标，站点一定判错。
 */
async function waitSliderSettled(page, {timeoutMs = 4000, intervalMs = 350} = {}) {
  const deadline = Date.now() + timeoutMs;
  let last = '';
  while (Date.now() < deadline) {
    const state = await readSlider(page).catch(() => ({present: false}));
    if (!state.present) return state;
    const src = `${state.big?.src?.length || 0}:${state.small?.src?.length || 0}:${state.width}`;
    if (src === last && !state.moving) return state;
    last = src;
    await sleep(intervalMs);
  }
  return readSlider(page).catch(() => ({present: false}));
}

/**
 * 自动完成一次滑块验证。
 * 返回 {status: 'solved'|'absent'|'gave-up'|'service-unavailable', message?, attempts}
 */
/** 滑块通过后站点会自己提交表单并跳走，此时判定响应可能还没被我们收到。 */
function leftLoginPage(page) {
  try {
    return new URL(page.url()).hostname !== 'authserver.nju.edu.cn';
  } catch {
    return false;
  }
}

export async function solveSlider(page, {endpoint, attempts = 3, log = async () => {}} = {}) {
  let first = await readSlider(page).catch(() => ({present: false}));
  if (!first.present) {
    const forced = await forceRenderSlider(page);
    if (forced) {
      await log('页面还没画滑块，按站点入口催了一次');
      await waitForSlider(page, {timeoutMs: 5000});
    }
  }
  first = await waitSliderSettled(page);
  if (!first.present) return {status: 'absent'};

  // 站点对这次滑块的判定结果（errorCode 1 才算过），比 DOM class 更可靠。
  const verdicts = [];
  const onResponse = async response => {
    if (!response.url().includes('verifySliderCaptcha')) return;
    try {
      const body = await response.json();
      verdicts.push(Number(body?.errorCode));
      await log(`站点判定 ${JSON.stringify(body)}`);
    } catch {
      /* 响应不是 JSON 就忽略，交给 DOM 判定 */
    }
  };
  page.on('response', onResponse);

  let plan = null;
  let usedSrc = '';
  let imageTries = 0;
  const nudges = [0, -2, 2, -4, 4, -6, 6];
  try {
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      const state = await readSlider(page);
      if (!state.present) {
        if (verdicts.length && verdicts[verdicts.length - 1] === 1) return {status: 'solved', message: '滑块已通过并关闭', attempts: attempt};
        if (leftLoginPage(page)) return {status: 'solved', message: '滑块已消失且页面已跳转', attempts: attempt};
        if (!verdicts.length) return {status: 'gave-up', message: '滑块消失了，但没拿到站点判定', attempts: attempt};
        return {status: 'gave-up', message: `站点判定 ${verdicts[verdicts.length - 1]}`, attempts: attempt};
      }
      if (!state.big?.src || !state.small?.src) {
        await sleep(400);
        continue;
      }
      if (state.big.src !== usedSrc || !plan) {
        usedSrc = state.big.src;
        imageTries = 0;
        try {
          plan = await askSliderSolver(endpoint, {background: state.big.src, puzzle: state.small.src});
          await log(`滑块识别：背景 ${plan.imgW}x${plan.imgH}，孔洞 x=${plan.x}`);
        } catch (error) {
          const message = error?.name === 'TimeoutError' ? '识别服务超时' : String(error?.message || error);
          await log(`滑块识别不可用：${message}`);
          return {status: 'service-unavailable', message, attempts: attempt};
        }
      }
      // 站点背景图画在宽 278 的画布上，所以孔洞的画布坐标要按这个比例换算。
      const canvasWidth = state.canvasWidth || 278;
      // 拖之前再确认一次图没换：站点换图后按旧坐标拖必然判错。
      const confirm = await readSlider(page).catch(() => ({present: false}));
      if (!confirm.present || (confirm.big?.src && confirm.big.src !== usedSrc)) {
        plan = null;
        continue;
      }
      const base = Math.round(plan.x * canvasWidth / plan.imgW);
      const target = Math.max(2, Math.min(base + nudges[imageTries % nudges.length], 240));
      imageTries += 1;
      await log(`滑块拖动：第 ${attempt} 次，目标 ${target}px（识别 ${base}px）`);
      const mark = verdicts.length;
      await dragTo(page, target);
      const outcome = await waitSliderOutcome(page, {verdicts, from: mark});
      if (outcome === 'success') {
        await log('滑块验证通过');
        return {status: 'solved', attempts: attempt};
      }
      if (outcome === 'fail') {
        await log('滑块没有通过，换一张重试');
        await sleep(1200);
        plan = null;
        continue;
      }
      if (outcome === 'gone') {
        // 成功时站点会先提交表单再收起滑块，判定响应可能比 DOM 晚到一拍
        await sleep(400);
        const seen = verdicts.slice(mark);
        if (seen.length && seen[seen.length - 1] === 1) {
          await log('滑块验证通过');
          return {status: 'solved', attempts: attempt};
        }
        if (leftLoginPage(page)) {
          // 没抓到判定，但页面已经跳走：服务端显然放行了。
          await log('滑块通过，页面已经跳转');
          return {status: 'solved', attempts: attempt};
        }
        await log('滑块拖动后消失了，但没有站点判定，按失败处理');
        plan = null;
        continue;
      }
      await log('滑块拖动后没有结果，按失败处理');
    }
    return {status: 'gave-up', message: `${attempts} 次都没对`, attempts};
  } finally {
    page.off('response', onResponse);
  }
}
