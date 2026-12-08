/**
 * 文字点选验证码（AJ-Captcha 的 clickWord 模式）自动处理。
 *
 * 站点在「提交」时先弹验证组件，验证通过后才真正下单，所以这里的失败必须能安全回退到人工点击。
 * 处理流程：读取题目与图片 -> 交给本地识别服务 -> 按顺序点击 -> 等待弹层结果。
 */

// V2 用自己的端口，避免和 V1（默认 18765）同时运行时复用/抢占同一个识别服务。
export const DEFAULT_ENDPOINT = 'http://127.0.0.1:18775';

/** 从提示文本里取出需要依次点击的字，例如「请依次点击【许,文,急】」-> ['许','文','急']。 */
export function parsePrompt(text) {
  const matched = /【(.+?)】/.exec(text || '');
  if (!matched) return [];
  return matched[1].split(/[,，、]/).map(word => word.trim()).filter(Boolean);
}

/** 把原图坐标换算成视口坐标：识别服务给的是原图像素，页面按比例缩放过。 */
export function toViewport(point, rect, image) {
  if (!rect || !image?.width || !image?.height) throw new Error('验证码图片尺寸缺失');
  return {
    x: rect.x + point.x_rel * (rect.width / image.width),
    y: rect.y + point.y_rel * (rect.height / image.height)
  };
}

/** 在页面里读取验证码状态。必须是自包含函数，供 page.evaluate 使用。 */
export function readCaptcha() {
  const box = document.querySelector('.verifybox');
  if (!box) return {present: false};
  const style = getComputedStyle(box);
  const bounds = box.getBoundingClientRect();
  if (style.display === 'none' || style.visibility === 'hidden' || bounds.width === 0) return {present: false};
  const panel = box.querySelector('.verify-img-panel');
  const img = panel?.querySelector('img');
  const rect = img?.getBoundingClientRect();
  const marks = box.querySelectorAll('.point-area').length;
  const msg = box.querySelector('.verify-msg')?.textContent.trim() || '';
  const text = (box.innerText || '').replace(/\s+/g, ' ');
  const kind = box.querySelector('.verify-move-block, .verify-sub-block, .verify-slider') ? 'slide'
    : /【.+?】/.test(msg) ? 'clickWord' : 'unknown';
  const retry = /验证失败|请重试|校验失败|点击验证码图片/.test(text);
  return {
    present: true,
    kind,
    msg: msg || text,
    /** 组件已经收下的点击标记数：只有真收下才会渲染 .point-area，是「点击是否生效」的证据。 */
    marks,
    image: img?.getAttribute('src') || '',
    imageRect: rect ? {x: rect.x, y: rect.y, width: rect.width, height: rect.height} : null,
    imageSize: img ? {width: img.naturalWidth, height: img.naturalHeight} : null,
    error: retry ? text : ''
  };
}

/** 刷新验证码（换一题）。 */
export function refreshCaptcha() {
  const box = document.querySelector('.verifybox');
  const btn = box?.querySelector('.verify-refresh');
  if (!btn) return false;
  btn.click();
  return true;
}

/**
 * 逐个预检落点：这个视口坐标到底会不会打到验证码图片上。
 *
 * 站点的点击处理挂在 <img @click> 上，而且外面套着 `bindingClick` 开关，命中不了图片的点击会被
 * 静默丢弃——不报错、不换题、也不发 /captcha/check，表现就是「点了但什么都没发生」。
 * 常见干扰：换图时的全屏加载圈、上一轮遗留的 .point-area 标记（z-index:9999）、弹层入场动画期间的旧坐标。
 * 必须是自包含函数，供 page.evaluate 使用。
 */
export function hitTestPoints(points) {
  const box = document.querySelector('.verifybox');
  const img = box?.querySelector('.verify-img-panel img');
  const rect = img?.getBoundingClientRect();
  const describe = element => {
    if (!element) return 'none';
    const className = typeof element.className === 'string'
      ? element.className.trim().split(/\s+/).filter(Boolean).join('.') : '';
    return element.tagName + (className ? '.' + className : '');
  };
  return {
    present: !!rect,
    rect: rect ? {x: rect.x, y: rect.y, width: rect.width, height: rect.height} : null,
    marks: box ? box.querySelectorAll('.point-area').length : 0,
    points: (points || []).map(point => {
      const hits = document.elementsFromPoint(point.x, point.y).slice(0, 4).map(describe);
      return {
        x: point.x,
        y: point.y,
        inside: !!rect && point.x >= rect.left && point.x <= rect.right && point.y >= rect.top && point.y <= rect.bottom,
        onImage: hits[0] === 'IMG',
        top: hits[0] || 'none',
        hits
      };
    })
  };
}

/**
 * 绕过命中测试，直接把点击喂给图片元素。
 *
 * 组件的 canvasClick 只读 offsetX/offsetY，所以合成事件必须显式带上这两个值；这样即使有遮罩盖着、
 * 窗口被最小化或者落点被旧标记压住，点击也能进到组件里。识别服务给的坐标是确定的，点击方式不该
 * 成为失败点。必须是自包含函数，供 page.evaluate 使用。
 */
export function dispatchImageClick(point) {
  const img = document.querySelector('.verifybox .verify-img-panel img');
  if (!img) return {ok: false, reason: 'no-image'};
  const rect = img.getBoundingClientRect();
  const event = new MouseEvent('click', {
    bubbles: true, cancelable: true, view: window, button: 0,
    clientX: point.x, clientY: point.y, screenX: point.x, screenY: point.y
  });
  const offsetX = Math.round(point.x - rect.left);
  const offsetY = Math.round(point.y - rect.top);
  Object.defineProperty(event, 'offsetX', {value: offsetX});
  Object.defineProperty(event, 'offsetY', {value: offsetY});
  img.dispatchEvent(event);
  return {ok: true, offsetX, offsetY};
}

/** 识别服务拒绝时把它写的中文原因带出来（比如“文字点选识别不可用：没配识别项目目录…”）。 */
async function refusalReason(response) {
  const body = await response.json().catch(() => null);
  return body?.reason || `识别服务返回 HTTP ${response.status}`;
}

/** 请求本地识别服务：传原图（data URL 或裸 base64）与提示字，拿回按顺序排列的像素坐标。 */
export async function askSolver(endpoint, {image, words, timeoutMs = 12000}) {
  if (!image) throw new Error('缺少验证码图片');
  const payload = image.startsWith('data:') ? image : `data:image/png;base64,${image}`;
  const response = await fetch(`${endpoint}/solve`, {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({image: payload, words}),
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!response.ok) throw new Error(await refusalReason(response));
  return response.json();
}

/**
 * 读验证码状态。验证通过后站点通常会直接跳转订单页，此时页面上下文已销毁，
 * 必须当作「验证码已结束」处理，否则会把一次成功的预约当成异常抛出。
 */
async function safeCaptchaState(page) {
  try {
    return await page.evaluate(readCaptcha);
  } catch {
    return {present: false, navigated: true};
  }
}

/** 换一题；页面已经跳走时不再报错。 */
async function safeRefresh(page) {
  try {
    await page.evaluate(refreshCaptcha);
  } catch {
    // 页面已进入订单页，说明上一次其实已经通过，无需刷新。
  }
}

async function waitOutcome(page, {timeoutMs = 4000, intervalMs = 100} = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = await safeCaptchaState(page);
    if (state.navigated) return 'closed';
    if (!state.present) return 'closed';
    if (state.error) return 'rejected';
    await page.waitForTimeout(intervalMs);
  }
  return 'timeout';
}

/**
 * 提交后验证码弹层可能晚几百毫秒出现，题目文字也可能比图片还慢，先给它一点时间；
 * 只有看到题目文字才算真的就绪，否则容易在弹层刚出来时误判成不支持的题型。
 * 前 1.2 秒用 60ms 的细粒度轮询，尽量早一秒开始识别。
 */
async function waitForCaptcha(page, {timeoutMs = 8000} = {}) {
  const started = Date.now();
  const deadline = started + timeoutMs;
  let last = {present: false};
  while (Date.now() < deadline) {
    const state = await safeCaptchaState(page);
    if (state.navigated) return {present: false};
    if (state.present) {
      last = state;
      if (state.kind === 'clickWord') return state;
    }
    await page.waitForTimeout(Date.now() - started < 1200 ? 60 : 200);
  }
  return last;
}

/**
 * 监听站点对验证码的判定。AJ-Captcha 的 /captcha/check 会回 repCode，"0000" 为通过。
 * 这份回执比等弹层关闭或错误文案快 100~900ms，是"答错立刻换题"的关键。
 *
 * 注意响应体的两层结构：站点真实返回的是
 *   {"code":200,"data":{"repCode":"0000","repMsg":null,"repData":{...,"result":true},"success":true}}
 * 前端之所以能用 `s.repCode`，是因为 ajax 封装把 data 拆出来了。这里直接读原始响应体，必须同时兼容
 * 展开（fixture/其它版本）和 data 嵌套两种形态——只读顶层会让「验证成功」被当成「站点判定未通过」，
 * 11-22 08:03 那次预约已经下单成功却被判失败、白转人工就是这个 bug。
 */
export const CHECK_URL_HINT = '/captcha/check';

export function attachCheckWatcher(page) {
  const verdicts = [];
  const requests = [];
  const onRequest = request => {
    try {
      if (!request.url().includes(CHECK_URL_HINT)) return;
      requests.push({at: Date.now(), method: request.method()});
    } catch {
      // 请求对象读不到就忽略。
    }
  };
  const handler = async response => {
    try {
      if (!response.url().includes(CHECK_URL_HINT)) return;
      const body = await response.json().catch(() => null);
      const payload = body && typeof body === 'object' && body.data && typeof body.data === 'object' ? body.data : body;
      const repCode = payload?.repCode ?? body?.repCode ?? null;
      const result = payload?.repData?.result ?? payload?.result ?? body?.result ?? null;
      verdicts.push({
        ok: repCode === '0000' || result === true,
        repCode,
        result,
        status: response.status(),
        at: Date.now()
      });
    } catch {
      // 响应体读不到就忽略，后面还有 DOM 兜底。
    }
  };
  page.on('request', onRequest);
  page.on('response', handler);
  return {
    verdicts,
    requests,
    dispose: () => {
      page.off('request', onRequest);
      page.off('response', handler);
    }
  };
}

/** 等一条新的判定回执（只看 from 之后新增的，避免把上一轮的结果算到这一轮）。 */
async function waitVerdict(watcher, from, {timeoutMs = 6000, intervalMs = 40} = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (watcher.verdicts.length > from) return watcher.verdicts[from];
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
  return null;
}

/** 等站点真的发出 /captcha/check：点满字数后组件会 setTimeout 400ms 再提交，没发就是点击没被接收。 */
async function waitCheckRequest(watcher, from, {timeoutMs = 1600, intervalMs = 50} = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (watcher.requests.length > from) return true;
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
  return false;
}

/** 读组件已经收下的点击标记数；页面已经跳走时返回 -1（不能当成 0，否则会误判成「点没被接收」）。 */
async function readMarkCount(page) {
  try {
    return await page.evaluate(() => document.querySelectorAll('.verifybox .point-area').length);
  } catch {
    return -1;
  }
}

const MARK_NUDGES = [{x: 14, y: 12}, {x: -14, y: 12}, {x: 12, y: -14}];

/**
 * 把识别出的坐标变成一个「确定能进组件」的落点。
 * 先看命中测试：正下方是图片就正常点；被加载圈盖住就等它消失；被旧标记或其它层压住就错开十几像素。
 * 都不行就走合成事件，直接喂给 img——不能再出现「点了但组件没收到」这种无声失败。
 */
async function resolvePoint(page, target, {settleMs = 1200} = {}) {
  const deadline = Date.now() + settleMs;
  let last = null;
  while (Date.now() < deadline) {
    const probe = (await page.evaluate(hitTestPoints, [target]).catch(() => null))?.points?.[0] || null;
    if (!probe) break;
    last = probe;
    if (probe.onImage) return {point: target, mode: 'trusted', probe};
    if (!probe.inside) break;
    if (/spin|loading|mask/i.test(probe.top)) {
      await page.waitForTimeout(120);
      continue;
    }
    break;
  }
  for (const offset of MARK_NUDGES) {
    const candidate = {x: target.x + offset.x, y: target.y + offset.y};
    const probe = (await page.evaluate(hitTestPoints, [candidate]).catch(() => null))?.points?.[0] || null;
    if (probe?.onImage) return {point: candidate, mode: 'trusted', probe, nudged: offset};
  }
  return {point: target, mode: 'synthetic', probe: last};
}

/**
 * 依次点击 prompt 里的字，并逐点确认点击真的被组件收下。
 *
 * 判据是 .point-area 标记数（组件收下一个点才会渲染）：有标记可看却不增加，说明这一下被吃掉了，
 * 立刻补一次合成点击；一个标记都看不到的页面（fixture/其它版本组件）不启用这层校验，行为与以前一致。
 * forceSynthetic 用于上一轮已经完全点不动的场景，直接全程合成事件。
 */
async function clickPointsVerified(page, points, {clickDelayMs = 150, forceSynthetic = false} = {}) {
  const layers = [];
  const nudged = [];
  let marksSeen = false;
  for (const [index, target] of points.entries()) {
    const resolved = forceSynthetic
      ? {point: target, mode: 'synthetic'}
      : await resolvePoint(page, target);
    if (resolved.nudged) nudged.push({index, from: target, to: resolved.point, top: resolved.probe?.top});
    const before = await readMarkCount(page);
    if (resolved.mode === 'synthetic') {
      await page.evaluate(dispatchImageClick, resolved.point);
    } else {
      await page.mouse.click(resolved.point.x, resolved.point.y);
    }
    let after = await readMarkCount(page);
    // 有标记却不动 = 点击被遮挡层/旧标记吃了，补一发合成点击。
    if (marksSeen && after === before) {
      await page.evaluate(dispatchImageClick, resolved.point);
      after = await readMarkCount(page);
    }
    if (after > before) marksSeen = true;
    layers.push({index, mode: resolved.mode, before, after, top: resolved.probe?.top});
    await page.waitForTimeout(Math.max(40, clickDelayMs + Math.round((Math.random() - 0.5) * 60)));
  }
  return {marks: await readMarkCount(page), marksSeen, layers, nudged};
}

/** 点换题，然后等图片 src 真的变了；比盲等固定时长快，也不会拖到下一张图还没加载就点。 */
async function refreshAndWait(page, previousSrc, {timeoutMs = 1500, intervalMs = 60} = {}) {
  await safeRefresh(page);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = await safeCaptchaState(page);
    if (state.navigated || !state.present) return {gone: true};
    if (state.image && state.image !== previousSrc) return {fresh: true, state};
    await page.waitForTimeout(intervalMs);
  }
  return {fresh: false};
}

/**
 * 自动完成文字点选。
 * 返回 {status}：absent（没有验证码）/ solved / unsupported（题型不支持）/ service_unavailable /
 * not_solved（识别失败）/ rejected（点了但被判定错误）/ timeout（点了但站点没回执）。
 *
 * 速度与准确率的取舍：
 * - 点击间隔默认 150ms（AJ-Captcha 只校验点击坐标，不校验节奏），三次点击约 0.45 秒；
 * - 以 /captcha/check 的回执判成败，一次答题从"点完"到"确认"通常 40~120ms；
 * - 判错立即换题重试，不等站点自己 1 秒后换图；
 * - 识别不出（服务说不确定）时一次都不点，直接换题，避免白挨一次失败。
 *
 * 可靠性（11-22 首次真实预约失败的教训）：
 * - 点击必须被证明收下了：组件收下一个点才渲染 .point-area，点完还要等到 /captcha/check 真的发出；
 *   收不到就换题重来，而不是干等 6 秒再判 timeout（那样既丢时间又看不出原因）；
 * - 落点被加载圈/旧标记遮挡时先错开、再不行直接合成事件，「点了没反应」不该是没法兜底的失败；
 * - 回执按站点真实的两层结构解析，别把「验证成功」读成「站点判定未通过」。
 */
export async function solveClickWord(page, {
  endpoint = DEFAULT_ENDPOINT, attempts = 3, clickDelayMs = 150, appearTimeoutMs = 5000,
  verdictTimeoutMs = 6000, log = () => {}
} = {}) {
  const watcher = attachCheckWatcher(page);
  let forceSynthetic = false;
  try {
    // 后台标签页会被浏览器降频，点击也可能直接丢掉；先切到前台，人也看得见脚本在点。
    await page.bringToFront?.().catch(() => {});
    for (let attempt = 1; attempt <= attempts; attempt++) {
      let state = attempt === 1
        ? await waitForCaptcha(page, {timeoutMs: appearTimeoutMs})
        : await safeCaptchaState(page);
      if (!state.present) return {status: 'absent'};
      if (state.kind !== 'clickWord') {
        await log('验证码题型无法自动处理，转人工', {attempt, kind: state.kind, msg: state.msg});
        return {status: 'unsupported', kind: state.kind, msg: state.msg};
      }
      if (state.marks > 0) {
        // 上一轮残留的点既会让这一轮坐标错位，也会挡住落点：先换一题干净的开始。
        await refreshAndWait(page, state.image);
        state = await safeCaptchaState(page);
        if (!state.present) return {status: 'absent'};
      }
      const words = parsePrompt(state.msg);
      if (words.length < 2 || words.length > 6) return {status: 'unsupported', kind: state.kind, words};
      let answer;
      try {
        answer = await askSolver(endpoint, {image: state.image, words});
      } catch (error) {
        return {status: 'service_unavailable', words, message: error.message};
      }
      if (!answer?.ok || !Array.isArray(answer.points) || answer.points.length !== words.length) {
        await log('识别未通过，直接换题（不点击）', {attempt, reason: answer?.reason || '服务未返回完整坐标', words});
        if (attempt < attempts) await refreshAndWait(page, state.image);
        continue;
      }
      await log('识别完成', {
        attempt, words, votes: answer.points.map(point => point.votes),
        elapsedMs: answer.elapsedMs
      });
      // 识别期间站点可能已经换题（判错后 700ms 自动换图），那样识别出的坐标全都对不上。
      const current = await safeCaptchaState(page);
      if (!current.present) return {status: 'absent'};
      if (current.image && state.image && current.image !== state.image) {
        await log('识别期间题目被换掉，重新识别', {attempt});
        if (attempt < attempts) await refreshAndWait(page, state.image);
        continue;
      }
      const points = answer.points.map(point => toViewport(
        point, current.imageRect || state.imageRect, {width: answer.imgW, height: answer.imgH}
      ));
      const requestsBefore = watcher.requests.length;
      const mark = watcher.verdicts.length;
      const clickedAt = Date.now();
      const clicked = await clickPointsVerified(page, points, {clickDelayMs, forceSynthetic});
      const posted = await waitCheckRequest(watcher, requestsBefore);
      if (!posted) {
        // 满字数后组件会自己发 /captcha/check；没发就是点击压根没进到组件里。
        await log('点击没被验证码接收（站点没发出校验请求），换题重来', {
          attempt, words, expectedMarks: points.length, marks: clicked.marks,
          marksSeen: clicked.marksSeen, modes: clicked.layers.map(layer => layer.mode),
          nudged: clicked.nudged, elapsedMs: Date.now() - clickedAt
        });
        forceSynthetic = true;
        if (attempt < attempts) await refreshAndWait(page, state.image);
        else return {status: 'timeout', attempt, words, reason: 'click_not_registered', marks: clicked.marks};
        continue;
      }
      const verdict = await waitVerdict(watcher, mark, {timeoutMs: verdictTimeoutMs, intervalMs: 40});
      const elapsedMs = Date.now() - clickedAt;
      if (verdict?.ok) {
        await log('验证通过', {
          attempt, elapsedMs, totalMs: answer.elapsedMs + elapsedMs,
          marks: clicked.marks, nudged: clicked.nudged.length
        });
        return {status: 'solved', attempt, words, elapsedMs, totalMs: answer.elapsedMs + elapsedMs};
      }
      if (verdict && !verdict.ok) {
        await log('站点判定未通过，立刻换题重试', {
          attempt, repCode: verdict.repCode, elapsedMs, marks: clicked.marks,
          modes: clicked.layers.map(layer => layer.mode), nudged: clicked.nudged
        });
        if (attempt < attempts) await refreshAndWait(page, state.image);
        else return {status: 'rejected', attempt, words, repCode: verdict.repCode, elapsedMs};
        continue;
      }
      // 没等到回执：退回 DOM 判断（通过后弹层会关闭或直接跳订单页）。
      const outcome = await waitOutcome(page, {timeoutMs: 2500, intervalMs: 100});
      if (outcome === 'closed') return {status: 'solved', attempt, words, elapsedMs};
      await log('点击后未通过', {
        attempt, outcome, elapsedMs, marks: clicked.marks,
        modes: clicked.layers.map(layer => layer.mode), nudged: clicked.nudged
      });
      if (attempt < attempts) await refreshAndWait(page, state.image);
      else return {status: outcome === 'rejected' ? 'rejected' : 'timeout', attempt, words, marks: clicked.marks};
    }
    return {status: 'not_solved'};
  } finally {
    watcher.dispose();
  }
}
