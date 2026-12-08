/**
 * 预约决策与站点交互的编排：登录等待、放场轮询、重复预约核对、单时段提交链路。
 * 原 reserve.mjs L118-428 整体搬到这里；除把顶层的可变状态（浏览器上下文、识别服务、
 * 定时首轮标记）收进调用方传进来的 runtime 对象外，逐行保持原样，规则未改。
 * 入口 reserve.mjs 负责开浏览器、预热识别服务，并把这些能力注入进来。
 *
 * 与 V1 的差异（四处）：
 * ① V1 只要不是 authserver 域名就认作“已登录”，统一身份认证过后若站点停在“统一身份认证登录”
 *    闸门页，后续就会卡在选场。这里加了闸门识别并点一次放行（ensureAtTarget / passLoginGate）。
 * ② V1 看到支付区就核验订单，而订单页的明细行是后渲染的，明细没出来时 verifyOrder 会按
 *    “信息不一致”拒绝支付。这里改成等明细（场馆／项目／日期）就绪后再核验（ensureOrderDetails）。
 *    日期不能用字符串全等比较：站点在 1–9 号写零填充（2026年12月01日），所以明细与核验都用
 *    dateLabelPattern 的正则（2026-12-01 实机就是被这一步卡住、白等到 0 元支付倒计时耗尽的）。
 * ③ V1 到点只读一次表，读到“还没放场/已满”就直接判该时段结束。这里把 --start-at 当作放场时刻 T：
 *    T−2 秒起盯表（watchForSlot），窗口内（默认 20 秒）不把未放场状态当终态，也不在 T 之前提交；
 *    站点回“还没到预约时间”按可重试处理（kind === 'window'）。见 docs/rush-optimization.md 的 B 段。
 * ④ V1 心跳固定 30 秒一条；这里离放场还有半小时以上时降到 10 分钟一条（heartbeatCadenceMs）。
 * ⑤ 跑步机的时段表分两页（第一页到 19:00，19:00–22:00 在第二页，翻页不换 URL），读表前先把目标
 *    时段翻到可见的那一页（ensureTimeColumn）；另外日期比较改成比“几月几日”的数字，因为站点在
 *    1–9 号渲染的是零填充（12月01日），原来按字符串全等比较会把每月头九天全判成 wrong_date。
 * 其余编排与 V1 一致。
 */
import {SITE, PROJECTS, makeTask, verifyOrder, dateLabel, dateLabelPattern} from './task.mjs';
import {inspectSlots, fillSelection, verifyAndSubmit, readOrder, payVerifiedOrder, hasOrderDetail, readReserveSurface, timeColumnState, clickTimeForward} from './page-actions.mjs';
import {solveClickWord} from './captcha.mjs';
import {waitForOrderOutcome, orderTradeNo} from './order-page.mjs';
import {readOrders, hasConflict} from './orders.mjs';
import {describeDelay, heartbeatCadenceMs, RELEASE_LEAD_MS, RELEASE_POLL_MS, RELEASE_RELOAD_MS} from './schedule.mjs';
import {autoLogin, isLoginPage, hasSiteLoginGate, clickSiteLoginGate, isSiteLoginRoute, listLoginCandidates} from './login.mjs';
import {solveSlider} from './slider.mjs';
import {loadCredential} from './credential.mjs';
import {safePhase} from './run-state.mjs';

/**
 * @param values 已解析的原始命令行参数（makeTask 需要其中的 project/date/companion）
 * @param config 校验后的配置（cli.mjs 的 validateConfig 结果）
 * @param runtime 一次运行里会变的对象：{context, solver, rushFirst}
 * @param state  run-state.mjs 的运行状态：日志、停止判断、断点记录
 */
export function createBookingFlow({values, config, runtime, state}) {
  const {project, times, dryRun, prepareOnly, humanTimeout, captchaAttempts, submitRetries, startAt, rushWindowMs} = config;
  const {log, assertActive, shouldStop, checkpoint, priorRecord} = state;
  const captchaEndpoint = values['captcha-endpoint'];
  /** captcha=off 时连滑块的本地识别也不用，全部交给人。 */
  const sliderEnabled = values.captcha !== 'off';
  const useAutoLogin = config.autoLogin;
  const loginUser = config.loginUser;
  const target = `${SITE}/venue/venue-reservation/${PROJECTS[project].id}`;

  /** 小睡；rush 阶段要靠它做毫秒级等待。 */
  const sleep = ms => new Promise(resolve => setTimeout(resolve, Math.max(0, ms)));

  /** 站点登录闸门最多点两次：在假页面上反复点没有意义，剩下的交给人。 */
  const MAX_GATE_CLICKS = 2;
  let gateClicks = 0;
  /** 站点登录页上报过一次就够了，别在每一轮里刷同一行日志。 */
  let loginPageReported = false;

  /** 订单页明细（场馆／项目／日期）的等待窗口：先自动等，再给人一段刷新时间。 */
  const ORDER_DETAIL_AUTO_MS = 15000;
  const ORDER_DETAIL_HANDOVER_MS = 60000;
  /** 提交并答对验证码之后，等订单页的上限；答对才可能下单，答不上就不必等太久。 */
  const ORDER_WAIT_MS = 12000;
  const CAPTCHA_FAIL_WAIT_MS = 6000;
  /** 时段表分页（跑步机）：翻一页后等它重画完，以及一次检查里最多翻几页。 */
  const TIME_PAGE_WAIT_MS = 900;
  const MAX_TIME_TURNS = 3;
  /** 抢场窗口里找订单页要更勤：这几秒是按毫秒计的。 */
  const ORDER_POLL_MS = 300;
  const ORDER_POLL_FAST_MS = 120;
  /**
   * 站点回了窗口级拒绝（「还没到预约时间／暂未开放」）时，把“窗口”往后宽限这么久。
   * 站点自己的放场时刻可能比我们晚十几秒，旧行为是窗口一过就把整个时段判死、整晚白打。
   */
  const WINDOW_RETRY_GRACE_MS = 90000;
  /** 站点预约记录缓存：同一条链路的几次 attempt 之间不必每枪都新开标签页去读。 */
  const ORDERS_CACHE_MS = 3000;
  /** 抢场记时账：reserve.mjs 收尾时打一条「抢场耗时明细」。 */
  if (!runtime.timings) runtime.timings = {};
  const timings = runtime.timings;

  /**
   * 是不是在“放场窗口”里：--start-at 是放场时刻 T，T − RELEASE_LEAD_MS 起算，到 T + rushWindowMs 结束。
   * 窗口内不做省时的小动作（查站点记录、长睡眠、慢轮询），因为那几秒就是要抢的。
   */
  function inReleaseWindow(now = Date.now()) {
    if (!Number.isFinite(runtime.releaseAt)) return false;
    if (now >= runtime.releaseAt - RELEASE_LEAD_MS && now <= runtime.releaseAt + (runtime.releaseWindowMs ?? rushWindowMs ?? 0)) return true;
    // 站点自己的放场时刻可能比我们晚十几秒：窗口过了以后按“宽限”继续算在窗口里（继续盯表、快轮询），
    // 别在 08:00:20 就把整个时段判死、整晚白打。
    return now <= (runtime.windowGraceUntil ?? 0);
  }

  /**
   * 站点回“还没到预约时间”时还值不值得继续盯表：窗口内，或窗口刚过、还在宽限期内。
   * 没有 --start-at（releaseAt 非有限）时永远是 false——那时站点说没开放就是真没开放。
   */
  function windowHasChance(now = Date.now()) {
    if (!Number.isFinite(runtime.releaseAt)) return false;
    if (inReleaseWindow(now)) return true;
    return now <= runtime.releaseAt + (runtime.releaseWindowMs ?? rushWindowMs ?? 0) + WINDOW_RETRY_GRACE_MS;
  }

  /**
   * 站点自己的「统一身份认证登录」闸门：识别到就点一次。
   * 返回 'none'（没有闸门）/ 'clicked'（点过了，继续等跳转）/ 'stuck'（点满次数或压根没认出按钮）。
   */
  async function passLoginGate(page) {
    let gated = await hasSiteLoginGate(page).catch(() => false);
    if (!gated && isSiteLoginRoute(page.url())) {
      // 站点登录页有时先渲染一个空的跳转页，按钮隔一拍才出来：给它一拍。
      await sleep(1500);
      gated = await hasSiteLoginGate(page).catch(() => false);
    }
    if (!gated) {
      if (isSiteLoginRoute(page.url())) {
        if (!loginPageReported) {
          loginPageReported = true;
          await log('停在站点登录页，但没找到「统一身份认证登录」按钮；请在浏览器里完成这一页的登录',
            {页面: page.url(), 可见的按钮: await listLoginCandidates(page)});
        }
        return 'stuck';
      }
      return 'none';
    }
    if (gateClicks >= MAX_GATE_CLICKS) return 'stuck';
    gateClicks += 1;
    const result = await clickSiteLoginGate(page, {log});
    if (result.status === 'failed') await log('统一身份认证登录没点成，请在浏览器里点一次', {message: result.message});
    return 'clicked';
  }

  /**
   * 确保停在预约页：统一身份认证登录页 → 走登录；站点登录闸门 → 点一次；
   * 其它页面 → 跳到预约页。站点自己会在预约页、闸门页、首页之间来回跳，所以最多往返 3 轮。
   * 注意顺序：站点可能是“URL 已经是预约页、内容却是闸门页”，所以先查闸门再看 URL。
   */
  async function ensureAtTarget(page) {
    for (let round = 0; round < 3; round++) {
      if (isLoginPage(page)) { await waitForLogin(page); continue; }
      const gate = await passLoginGate(page);
      if (gate === 'stuck') {
        await log('仍停在「统一身份认证登录」页，请在浏览器里点一次，然后重跑', {页面: page.url()});
        return page;
      }
      if (gate === 'clicked') continue;
      if (page.url().startsWith(target)) return page;
      await page.goto(target, {waitUntil: 'domcontentloaded'});
    }
    return page;
  }

  /** 等到人工登录完成；期间可被停止。每 10 秒报一次当前停在哪个页面，便于判断卡在哪。
   *  开了 --auto-login 就先代填账号密码；失败一次就转人工（不重试，避免把账号试锁）。 */
  async function waitForLogin(page) {
    const deadline = Date.now() + humanTimeout;
    let triedAuto = false;
    if (useAutoLogin) {
      let credential = null;
      try {
        credential = await loadCredential();
        if (credential && loginUser) credential = {...credential, username: loginUser};
      } catch (error) {
        await log('读取保存的登录密码失败', {message: error.message});
      }
      if (!credential) {
        await log('没有保存过登录密码，请先运行 保存登录密码.cmd；这次改由你手动登录');
      } else {
        await log('尝试自动登录', {username: credential.username});
        const result = await autoLogin(page, {
          username: credential.username, password: credential.password, log,
          // 登录页可能要拼图滑块：借用同一个识别服务（No-Puzzle-Captcha）算偏移。
          solveSlider: sliderEnabled ? page => solveSlider(page, {endpoint: captchaEndpoint, log}) : null
        }).catch(error => ({status: 'failed', message: error.message}));
        triedAuto = true;
        if (result.status === 'ok') {
          const gate = await passLoginGate(page);
          if (gate !== 'stuck') {
            const url = new URL(page.url());
            await log('登录完成', {url: `${url.origin}${url.pathname}`, 方式: '自动'});
            await ensureAtTarget(page);
            return;
          }
          await log('自动登录后仍停在「统一身份认证登录」页，改由你在浏览器里点一次');
        } else {
          await log('自动登录没有成功，改为人工登录', {reason: result.message || result.status});
        }
      }
    }
    await log(triedAuto ? '已转人工：请在浏览器里完成登录，登录后自动继续' : '请在浏览器中手动登录，登录后自动继续');
    let lastReport = 0;
    while (Date.now() < deadline) {
      assertActive();
      let url;
      try { url = new URL(page.url()); } catch { url = null; }
      if (url && url.origin === SITE && url.hostname !== 'authserver.nju.edu.cn') {
        // 站点自己的登录闸门也满足“在本站”，点掉它再算登录完成。
        const gate = await passLoginGate(page);
        if (gate === 'stuck') throw new Error('仍停在「统一身份认证登录」页：请在浏览器里点一次统一身份认证登录后再运行');
        if (gate === 'clicked') continue;
        await log('登录完成', {url: `${url.origin}${url.pathname}`});
        await ensureAtTarget(page);
        return;
      }
      if (Date.now() - lastReport > 10000) {
        lastReport = Date.now();
        const where = !url ? '空白页'
          : url.hostname === 'authserver.nju.edu.cn' ? '统一身份认证登录页（等你输入账号密码）'
          : `${url.origin}${url.pathname}`;
        await log('等待登录中', {当前页面: where});
      }
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    throw new Error('等待登录超时：请在浏览器里完成统一身份认证后再运行');
  }

  /** 等到指定时刻；离得远时 10 分钟报一次，进入最后半小时每 30 秒报一次。 */
  async function waitUntil(at, {reason = '定时开始'} = {}) {
    let lastReport = 0;
    for (;;) {
      assertActive();
      const left = at - Date.now();
      if (left <= 0) return;
      if (left > 3000) {
        if (Date.now() - lastReport > heartbeatCadenceMs(left)) {
          lastReport = Date.now();
          // 键不能叫 at：日志事件自己的 ISO 时间戳也叫 at，会被这个字段盖掉。
          await log(`等待${reason}`, {目标: startAt?.label || null, remaining: describeDelay(left)});
        }
        await sleep(Math.min(left - 3000, 1000));
      } else if (left > 800) {
        await sleep(50);
      } else {
        // 抢场窗口只有几百毫秒，最后一段不能再按秒睡。
        await sleep(10);
      }
    }
  }

  /** 拿到一个停在预约页的标签页；没有就新开一个。 */
  async function reservationPage() {
    // 并行运行时每个任务绑定自己的标签页：按 URL 前缀在 context.pages() 里找会在
    // “同项目多时段”时把别人的页抢过来（两个任务的 target 一模一样）。
    if (runtime.page && !runtime.page.isClosed()) return runtime.page;
    const ownedByOther = page => {
      const owner = runtime.pageOwner?.get(page);
      return Boolean(owner) && owner !== runtime.ownerKey;
    };
    for (const page of runtime.context.pages()) {
      if (page.isClosed()) continue;
      // 别的任务认领过的页不能拿来用：订单页在新标签页打开时我们会关掉自己那一页，
      // 之后同一项目还有下一个时段，按 URL 找就会抢到另一个任务的页。
      if (ownedByOther(page)) continue;
      if (page.url().startsWith(target)) {
        runtime.page = page;
        if (runtime.pageOwner && runtime.ownerKey) runtime.pageOwner.set(page, runtime.ownerKey);
        return page;
      }
    }
    const page = await runtime.context.newPage();
    runtime.page = page;
    if (runtime.pageOwner && runtime.ownerKey) runtime.pageOwner.set(page, runtime.ownerKey);
    await page.goto(target, {waitUntil: 'domcontentloaded'});
    await ensureAtTarget(page);
    return page;
  }

  async function waitTable(page, {timeoutMs = 15000} = {}) {
    await page.locator('table tbody .reserveBlock').first().waitFor({state: 'attached', timeout: timeoutMs});
  }

  /**
   * 表格读不出来时，把站点自己的说法带回来：格子数为 0 说明页面上就没有这个时段的表
   * （目标日期还没开放／当天已不可约），此时应当按“不可约”收手，别再重试 6 次白等。
   */
  async function describeMissingTable(page, slots = null) {
    const surface = await page.evaluate(readReserveSurface).catch(() => null);
    const cells = surface?.cells ?? null;
    const hint = surface?.hint || null;
    const fallback = slots?.message || '页面上没有这个时段的格子';
    return {
      surface,
      cells,
      hint,
      terminal: cells === 0,
      message: hint ? `${fallback}（站点提示：${hint}）` : fallback
    };
  }

  /** 等订单页就绪（文案或“支付（Ns）”按钮任一出现）。 */
  async function waitOrderReady(orderPage) {
    await orderPage.waitForFunction(() => {
      const text = document.body.innerText;
      if (text.includes('请您支付') || text.includes('您已经成功预约') || text.includes('订单已取消') || text.includes('订单已关闭')) return true;
      return [...document.querySelectorAll('body *')].some(e => /^支付\s*[（(]\d+s[）)]$/.test(e.textContent.trim()) && e.getBoundingClientRect().width > 0);
    }, undefined, {timeout: 15000});
  }

  /**
   * 等订单页明细真的渲染出来再核验。
   * 明细（场馆／项目／日期）没出现就先不支付：先在自动窗口里等，再在浏览器里给人一段时间刷新，
   * 始终不出现就报明确错误并结束——不重试提交，避免重复下单；已经提交过的订单留给人核对。
   */
  async function ensureOrderDetails(orderPage, selectedTask, {autoMs = ORDER_DETAIL_AUTO_MS, handoverMs = ORDER_DETAIL_HANDOVER_MS} = {}) {
    const markers = [selectedTask.venue, selectedTask.projectLabel].filter(Boolean);
    // 日期用正则（站点 1–9 号写零填充），不能用字符串全等。
    const patterns = [dateLabelPattern(selectedTask.date).source];
    const readText = async () => orderPage.evaluate(() => document.body.innerText || '').catch(() => '');
    const waitDetail = async timeoutMs => {
      try {
        await orderPage.waitForFunction(hasOrderDetail, {markers, patterns}, {timeout: timeoutMs, polling: 250});
        return true;
      } catch {
        return false;
      }
    };
    if (await waitDetail(autoMs)) return {status: 'ready'};
    await log('订单页只有支付区，明细还没渲染；先不支付', {
      time: selectedTask.time, url: orderPage.url(), tradeNo: orderTradeNo(orderPage.url()),
      waitedMs: autoMs, pageText: (await readText()).slice(0, 600)
    });
    if (handoverMs > 0) {
      await log(`请在浏览器里刷新订单页：明细出现就自动继续核验与支付（最多等 ${Math.round(handoverMs / 1000)} 秒，这期间不会重复提交）`, {
        time: selectedTask.time, url: orderPage.url()
      });
      // 明细后到多半只是没渲染完；自己先刷一次，别让 0 元支付的倒计时在干等里烧完。
      if (typeof orderPage.reload === 'function') await orderPage.reload({timeout: 20000}).catch(() => {});
      if (await waitDetail(handoverMs)) {
        await log('订单页明细已出现，继续核验与支付', {time: selectedTask.time});
        return {status: 'ready'};
      }
    }
    await log('订单页明细始终没出现，未支付；请在浏览器里核对这笔订单', {
      time: selectedTask.time, url: orderPage.url(), tradeNo: orderTradeNo(orderPage.url()), pageText: (await readText()).slice(0, 600)
    });
    throw new Error('订单页明细未出现，未支付：请核对订单后手动支付；不会自动重试提交');
  }

  /**
   * 目标时段不在可见表头里时，点表头的“下一段时段”箭头。
   * 为什么需要：跑步机的时段表分两页（第一页到 19:00，19:00–22:00 在第二页），翻页不换 URL、
   * 也没有回退箭头；不翻页的话 inspectSlots 只会报“目标时间表未加载”，晚间时段永远抢不到。
   * 只在日期已经是目标日期时才翻（日期不对就先别点），最多翻 MAX_TIME_TURNS 次。
   */
  async function ensureTimeColumn(page, task) {
    for (let turn = 0; turn <= MAX_TIME_TURNS; turn += 1) {
      const state = await page.evaluate(timeColumnState, task).catch(() => null);
      if (!state) return 'unknown';
      if (state.hasTarget) {
        if (turn) await log('选场表翻到目标时段了', {time: task.time, 翻了: turn, 可见: state.columns});
        return 'ready';
      }
      if (!state.dateOk) return 'wrong_date';
      if (!state.hasForward) {
        await log('选场表里没有这个时段，也没有下一段可翻', {time: task.time, 可见: state.columns});
        return 'absent';
      }
      const click = await page.evaluate(clickTimeForward).catch(() => null);
      if (!click?.clicked) return 'absent';
      await log('选场表翻到下一段时段', {time: task.time, 当前可见: state.columns});
      await sleep(TIME_PAGE_WAIT_MS);
    }
    await log('选场表翻了多次仍没看到目标时段', {time: task.time});
    return 'absent';
  }

  /**
   * 放场瞬间轮询：站点 08:00 才把新一天的时段放出来，刚过点那一两秒页面里可能还是旧的
   * “未开放/已满”。这里反复读表格，必要时重新加载页面拿新数据，一看到可选就返回。
   */
  async function pollSlots(page, task, {timeoutMs = 12000, intervalMs = 200, maxReloads = 2} = {}) {
    const until = Date.now() + timeoutMs;
    let last = null;
    let reloads = 0;
    let lastReload = Date.now();
    while (Date.now() < until) {
      assertActive();
      await ensureTimeColumn(page, task);
      last = await page.evaluate(inspectSlots, task).catch(() => null);
      if (last && ['available', 'selected'].includes(last.status)) return last;
      if (last && last.status === 'fully_booked') return last;
      if (Date.now() - lastReload > 900 && reloads < maxReloads) {
        reloads += 1;
        lastReload = Date.now();
        await log('页面还没放出新时段，重新加载一次', {reloads});
        await page.reload({waitUntil: 'domcontentloaded'}).catch(() => {});
        await waitTable(page).catch(() => {});
        continue;
      }
      await sleep(intervalMs);
    }
    return last;
  }

  /**
   * 放场窗口里的盯表：从 T − RELEASE_LEAD_MS 起每 RELEASE_POLL_MS 读一次表格（不整页 reload），
   * 窗口内把 unknown／wrong_date／fully_booked／unavailable 都当作“还没放出来”，
   * 到 T 之后一读到 available／selected 就返回；窗口结束仍没有，就把最后一次读数交回调用方按终态处理。
   * 为什么这么做：站点 08:00 才放当天时段，而 --start-at 之前被当成“到点只读一次表”，
   * 一旦 T 比真实放场早几百毫秒，那一枪就会把整个时段判成约满（见 docs/rush-optimization.md 的 B2/B3）。
   */
  async function watchForSlot(page, task, {until = Number.isFinite(runtime.releaseAt) ? runtime.releaseAt + (runtime.releaseWindowMs ?? rushWindowMs ?? 0) : Date.now()} = {}) {
    const deadline = until;
    let last = null;
    let released = false;
    let announcedHold = false;
    let reloads = 0;
    let lastReload = 0;
    timings.windowStart = Date.now();
    while (Date.now() <= deadline) {
      assertActive();
      await ensureTimeColumn(page, task);
      const readAt = Date.now();
      last = await page.evaluate(inspectSlots, task).catch(() => null);
      if (last) {
        const usable = ['available', 'selected'].includes(last.status);
        const located = usable || ['fully_booked', 'unavailable'].includes(last.status);
        if (located && !released) {
          // 「放场瞬间」：第一次看见这个时段的真实格子（有空的、或者确实占满了）。
          released = true;
          timings.releasedAt = readAt;
          await log('放场瞬间', {
            time: task.time, date: task.date, status: last.status, courts: last.entries?.length,
            距目标: `${((readAt - runtime.releaseAt) / 1000).toFixed(2)}s`
          });
        }
        if (usable && Date.now() >= runtime.releaseAt) {
          timings.readyAt = Date.now();
          return last;
        }
        if (!announcedHold) {
          announcedHold = true;
          timings.heldAt = Date.now();
          await log(usable ? '已经有可选场了，等放场时刻再提交' : '窗口内还没放出可选的场，继续盯表', {
            time: task.time, status: last.status, chosen: last.chosen?.court, message: last.message,
            距目标: `${((Date.now() - runtime.releaseAt) / 1000).toFixed(2)}s`
          });
        }
      }
      // 表格压根没渲染出来才重载，而且要节制：窗口内 reload 一次就是几百毫秒。
      if ((!last || last.status === 'unknown') && Date.now() - lastReload > RELEASE_RELOAD_MS && reloads < 5) {
        reloads += 1;
        lastReload = Date.now();
        await page.reload({waitUntil: 'domcontentloaded'}).catch(() => {});
        await waitTable(page).catch(() => {});
        continue;
      }
      await sleep(RELEASE_POLL_MS);
    }
    timings.windowEndAt = Date.now();
    return last;
  }

  /**
   * 站点预约记录缓存：{at, orders, ms}。
   * 本地 logs/task-*.json 只是记录，能不能再下单、到底有没有下单，一律以这里的服务器数据为准。
   */
  let ordersSnapshot = null;
  /**
   * 开跑前站点记录里就存在的订单号：恢复分支靠它区分“这次约上的”和“本来就在那儿的”。
   * 没有这个基线，一次“被别人抢了”的拒单会被一条旧记录截胡成“成功”。
   */
  const baselineTradeNos = new Set();
  async function checkOrders(label, {maxAgeMs = 0} = {}) {
    if (ordersSnapshot && Date.now() - ordersSnapshot.at <= maxAgeMs) return ordersSnapshot;
    try {
      const result = await readOrders(runtime.context);
      ordersSnapshot = {at: Date.now(), orders: result.orders, ms: result.ms};
      const active = result.orders.filter(order => !order.cancelled);
      await log(`${label}：已从站点读取预约记录`, {ms: result.ms, total: result.orders.length, active: active.length});
      return ordersSnapshot;
    } catch (error) {
      // 读不到就必须说清“要不要信它”：会话过期时这里也会失败，多半需要用户重新登录。
      await log(`${label}：读取站点预约记录失败，本次不据此判断`, {message: error.message, 提示: '若反复失败，请检查浏览器里是否已掉登录'});
      return null;
    }
  }
  /** 站点记录里同时段已有有效预约时，把它当成“已经约上了”。maxAgeMs 可复用刚读过的快照（省一次开页）。 */
  async function existingOrder(task, {maxAgeMs = 0} = {}) {
    const snapshot = await checkOrders('核对预约记录', {maxAgeMs});
    if (!snapshot) return null;
    return hasConflict(snapshot.orders, task);
  }

  /** 登录后先看一眼站点记录：哪些时段已经有有效预约，提前说清楚；顺便记下基线订单号。 */
  async function reportExistingOrders() {
    const snapshot = await checkOrders('登录后');
    if (!snapshot) return;
    for (const order of snapshot.orders) if (order?.tradeNo) baselineTradeNos.add(order.tradeNo);
    for (const time of times) {
      let task;
      try { task = {...makeTask({...values, time}, new Date()), time}; }
      catch { continue; }
      const conflict = hasConflict(snapshot.orders, task);
      if (conflict) await log('注意：站点预约记录里这个时段已经有有效预约，本次不会重复下单', {
        time, tradeNo: conflict.tradeNo, space: conflict.space, orderStatus: conflict.orderStatus, payStatus: conflict.payStatus
      });
    }
  }

  /** 预约单个时段：整条链路（刷新→选场→提交→验证码→订单页）失败就自动重来。 */
  async function bookSlot(time) {
    const task = {...makeTask({...values, time, prepareOnly}, new Date()), time};
    const prior = await priorRecord(task);
    if (prior !== undefined) {
      await log('上次运行留有本地记录（只作参考，是否重复以站点预约记录为准）', {time, phase: safePhase(prior)});
    }
    let failure = null;
    /** 这个时段里已经被站点拒过的场（“该场已被预约”）：下一枪别再抢同一块。 */
    const avoidCourts = [];
    for (let attempt = 1; attempt <= submitRetries; attempt++) {
      assertActive();
      if (attempt > 1) await log(`整条链路重试：第 ${attempt} 次`, {time, 上次失败: failure});
      let outcome;
      try {
        outcome = await bookAttempt(task, attempt, avoidCourts);
      } catch (error) {
        // 用户喊停不算失败，直接把停止信号往上抛。
        if (shouldStop() || /已被用户停止/.test(error.message || '')) throw error;
        // 点提交之前的异常（选场、须知、勾选、提交前校验）都还在“没下单”的阶段：
        // 值得按整条重来处理——否则一次抖动就吃掉 --retries 的其余机会，后面的时段也不跑了。
        // 点提交之后的异常由 bookAttempt 自己收成 needs_manual，不会走到这里。
        failure = error.message;
        await log('这条链路出错，按可整条重来处理', {time, attempt, message: error.message});
        if (attempt < submitRetries) await sleep(inReleaseWindow() ? 150 : 300);
        continue;
      }
      const {result, failure: why} = outcome;
      if (result) return result;
      failure = why;
      // 抢场窗口里这几百毫秒也贵：窗口内只歇一小会儿，窗口外保持原来的节奏。
      if (attempt < submitRetries) await sleep(inReleaseWindow() ? 150 : (attempt === 1 ? 400 : 900));
    }
    await log(`时段 ${time} 连续 ${submitRetries} 次都没约上`, {time, 上次失败: failure});
    return {time, status: 'not_booked', message: failure};
  }

  /** 一遍完整提交；返回 {result} 表示到此为止，{failure} 表示值得整条重来。 */
  async function bookAttempt(task, attempt, avoidCourts = []) {
    const {time} = task;
    // 只影响“挑哪个场”：被拒过的场从候选里去掉，其余字段与任务一致。
    const attemptTask = avoidCourts.length ? {...task, avoidCourts: [...avoidCourts]} : task;
    const page = await reservationPage();
    if (attempt > 1) {
      // 上一次可能停在半截：验证码弹层没关、勾选状态是旧的。整条链路重试就连页面一起重来。
      await page.bringToFront().catch(() => {});
      await page.reload({waitUntil: 'domcontentloaded'}).catch(() => {});
      await log('重试前刷新选场页面', {time, attempt});
    }
    const rush = runtime.rushFirst;
    if (!rush) {
      // 定时任务刚过点的第一枪不查记录：那一秒要留给选场，重复预约站点自己会拦。
      // 重试之间可以复用刚读过的快照（ORDERS_CACHE_MS），省掉一次开标签页的开销。
      const conflict = await existingOrder(task, {maxAgeMs: ORDERS_CACHE_MS});
      if (conflict) {
        await log('站点预约记录里这个时段已经有有效预约，不再提交', {
          time, tradeNo: conflict.tradeNo, space: conflict.space, orderStatus: conflict.orderStatus, payStatus: conflict.payStatus
        });
        return {result: {time, status: 'already_booked', court: conflict.space, tradeNo: conflict.tradeNo}};
      }
    }
    // 放场窗口里不做硬等：格子可能到点才出现，由 watchForSlot 自己轮询（见 docs/rush-optimization.md 的 B3）。
    if (!inReleaseWindow()) {
      try {
        await waitTable(page, {timeoutMs: rush ? 5000 : 15000});
      } catch {
        const missing = await describeMissingTable(page);
        await log('选场表格没渲染出来', {
          time, 站点提示: missing.hint, 格子数: missing.cells,
          说明: missing.terminal ? '站点页面上没有这个时段的格子（目标日期可能还没开放／当天不可约）' : '表格还没画出来'
        });
        return {failure: `选场表格没渲染出来：${missing.message}`};
      }
    }
    // 定时任务刚过点：窗口内盯表（T−2s 到 T+窗口，见 watchForSlot），窗口外沿用“轮询一次”或“读一次”。
    // 读表之前先把目标时段翻到可见的那一页（跑步机的时段表分两页，见 ensureTimeColumn）。
    await ensureTimeColumn(page, attemptTask);
    const slots = inReleaseWindow()
      ? await watchForSlot(page, attemptTask)
      : (rush ? await pollSlots(page, attemptTask) : await page.evaluate(inspectSlots, attemptTask));
    const wasRush = rush;
    runtime.rushFirst = false;
    if (!slots) {
      const missing = await describeMissingTable(page);
      await log('选场表格没渲染出来', {time, 站点提示: missing.hint, 格子数: missing.cells, attempt});
      return {failure: `选场表格读不出状态：${missing.message}`};
    }
    await log('空闲检查', {time, status: slots.status, courts: slots.entries?.length, chosen: slots.chosen?.court, message: slots.message});
    if (slots.status === 'unknown' && wasRush) {
      // 抢场窗口走完还是 unknown：多数是“页面上根本没有这个时段的表”（今天不可约），
      // 再重试只是白等 6 次 15 秒；带上站点自己的提示按不可约收手。
      const missing = await describeMissingTable(page, slots);
      if (missing.terminal) {
        await log('站点页面上没有这个时段的格子，按不可约处理（不再重试）', {
          time, 站点提示: missing.hint, 当前选择日期: missing.surface?.selected ?? null
        });
        return {result: {time, status: 'unavailable', message: missing.message}};
      }
    }
    if (slots.status === 'fully_booked' || slots.status === 'unavailable') {
      await log(slots.status === 'fully_booked' ? `时段 ${time} 已约满，跳过` : `时段 ${time} 不可用，跳过（未确认为约满）`);
      return {result: {time, status: slots.status}};
    }
    if (!['available', 'selected'].includes(slots.status)) return {failure: slots.message || '页面状态不明确'};
    const selectedTask = {...task, court: slots.chosen.court};
    if (dryRun) {
      await log('只读检查完成，未选场、未提交、未支付', {time, candidate: slots.chosen.court});
      return {result: {time, status: 'dry_run', court: slots.chosen.court}};
    }
    await page.evaluate(fillSelection, selectedTask);
    const rules = await page.locator('.proContent').textContent().catch(() => null);
    if (!rules?.includes('预约') || !rules.includes('支付')) return {failure: '预约须知未加载'};
    await log('已读取预约须知', {time, characters: rules.length});
    await page.locator('label.text-left.ivu-checkbox-wrapper input[type=checkbox]').check();
    makeTask({...values, time}, new Date()); // 登录/等待之后复核日期与时段
    if (!prepareOnly) await checkpoint(task, 'submit_started', {court: selectedTask.court});
    assertActive();
    timings.filledAt = Date.now();
    await page.evaluate(verifyAndSubmit, selectedTask);
    timings.submittedAt = Date.now();
    if (prepareOnly) {
      await log('表单准备完成，未提交；浏览器关闭后未保存的选择会丢失');
      return {result: {time, status: 'prepared', court: slots.chosen.court}};
    }
    await log('已提交一次', {time, attempt, court: selectedTask.court});
    // 提交已经点过了：从这里往下的异常都不能再“整条重来”——订单可能已经建出来，重试会重复下单。
    try {
      return await settleSubmittedOrder();
    } catch (error) {
      if (shouldStop()) throw error;
      await log('提交之后出错，不再重试提交（可能已经建单）；请在浏览器里核对这一笔订单', {
        time, court: selectedTask.court, message: error.message
      });
      return {result: {time, status: 'needs_manual', court: selectedTask.court, message: error.message}};
    }

    /**
     * 点过提交之后的收尾：答验证码 → 等订单页／拒绝 → 核验 → 支付。
     * 这里的异常一律不再重试提交，由上面收成 needs_manual 交给人。
     */
    async function settleSubmittedOrder() {
      // --captcha off 时 runtime.solver 是 undefined（不是 'failed'）：不能拿它当“可以自动答题”，
      // 否则选了人工模式却只给 CAPTCHA_FAIL_WAIT_MS（6 秒），人根本来不及点。
      // 识别服务在、但没配外部识别目录（textSolver=false）时同理：滑块照样自动，文字点选直接等人。
      const solverUsable = values.captcha !== 'off' && runtime.solver?.status !== 'failed'
        && runtime.solver?.textSolver !== false;
      // 验证码只在 submitData() 之前出现：答对才会真正下单，答错不会产生订单。
      let captcha = null;
      if (solverUsable) {
        captcha = await solveClickWord(page, {
          endpoint: values['captcha-endpoint'], attempts: captchaAttempts,
          log: async (event, details) => log(`验证码：${event}`, {...details, time})
        });
        await log('验证码处理结果', {...captcha, time});
      } else {
        await log('这次不自动识别文字验证码（没配文字点选能力或选了人工模式），请在浏览器里手动完成验证码', {time, 验证码方式: values.captcha});
      }
    timings.captchaAt = Date.now();
    const solved = ['solved', 'absent'].includes(captcha?.status);
    // 自己没答上验证码时站点不会下单：等一小会儿拿不到订单页就整条重来，不再干等人。
    // 「被抢」这类拒绝由上面的文案检测在 1.2 秒内识别，跟这个窗口无关；这里只兜“什么都没出现”的情况，
    // 所以窗口按实测（正常下单 0.3~2 秒出现订单页）留足余量就够，放场那几秒不该白等。
      const waitMs = solverUsable ? (solved ? ORDER_WAIT_MS : CAPTCHA_FAIL_WAIT_MS) : humanTimeout;
    const outcome = await waitForOrderOutcome(runtime.context, {
      timeoutMs: waitMs, isInterrupted: shouldStop,
      // 只认自己这一页上的浮层：并行时别的任务收到的“已被预约”不能算到本任务头上。
      alertPages: [page],
      // 订单页同样要认领：同时下单的两个任务各自会开一张订单页，抓错了会去核验/支付别人的订单。
      pageOwner: runtime.pageOwner, ownerKey: runtime.ownerKey,
      // 抢场窗口里订单页要看得更勤：这几秒是按毫秒算的。
      intervalMs: inReleaseWindow() ? ORDER_POLL_FAST_MS : ORDER_POLL_MS
    });
    if (outcome.status === 'order') {
      const orderPage = outcome.page;
      timings.orderAt = Date.now();
      if (orderPage !== page) {
        await log('订单页在新标签页打开；已切换过去并关闭原页面，避免再次提交产生重复订单', {time});
        await page.close().catch(() => {});
      }
      await waitOrderReady(orderPage).catch(async error => {
        await log('订单页支付区没在15秒内就绪，继续等明细', {time, message: error.message});
      });
      // 明细没渲染出来就不核验、不支付：2026-11-23 的网球演练就是在这里把“还没画出来”误判成“信息不一致”。
      await ensureOrderDetails(orderPage, selectedTask);
      const order = await orderPage.evaluate(readOrder);
      if (order.success) throw new Error('订单已显示成功，但本次未核验其信息；请检查预约记录，停止重复操作');
      makeTask({...values, time}, new Date()); // 人工等待之后复核，没过期的任务才支付
      let expected;
      try {
        expected = verifyOrder(order, task, selectedTask.court, orderPage.url());
      } catch (error) {
        await log('订单核验未通过，未支付', {time, message: error.message, amount: order.amount, url: orderPage.url(), pageText: order.body.slice(0, 600)});
        throw error;
      }
      await checkpoint(task, 'payment_started', {court: expected.court, tradeNo: expected.tradeNo});
      await log('订单核对通过', {time, court: expected.court, amount: order.amount, tradeNo: expected.tradeNo});
      timings.verifiedAt = Date.now();
      assertActive();
      await orderPage.evaluate(payVerifiedOrder, expected);
      await orderPage.waitForFunction(() => document.body.innerText.includes('您已经成功预约'), undefined, {timeout: 15000});
      await checkpoint(task, 'success', {court: expected.court, tradeNo: expected.tradeNo});
      await log('预约成功，0元支付已完成', {time, project: task.projectLabel, date: task.date, court: expected.court, tradeNo: expected.tradeNo});
      timings.paidAt = Date.now();
      if (orderPage !== page) await orderPage.close().catch(() => {});
      return {result: {time, status: 'success', court: expected.court, tradeNo: expected.tradeNo}};
    }
    if (outcome.status === 'rejected') {
      await checkpoint(task, 'rejected', {court: selectedTask.court, message: outcome.message, kind: outcome.kind});
      if (outcome.kind === 'window' && windowHasChance()) {
        // 站点说还没到放场时间：可能我们抢跑了，也可能站点放场比我们晚十几秒。
        // 这既不是“场被抢”，更不该把整个时段判死——把窗口往后宽限一段，继续盯表。
        if (!inReleaseWindow()) {
          runtime.windowGraceUntil = Date.now() + WINDOW_RETRY_GRACE_MS;
          await log('站点说还没到预约时间，再盯表一会儿', {
            time, 站点提示: outcome.message, attempt, 宽限秒: Math.round(WINDOW_RETRY_GRACE_MS / 1000)
          });
        } else {
          await log('站点说还没到预约时间，继续盯表', {time, 站点提示: outcome.message, attempt});
        }
        return {failure: `还没到预约时间：${outcome.message}`};
      }
      if (outcome.kind === 'court') {
        // 抢的那个场被别人拿走了：换一个空场还有机会。把这块场记进“别再抢”，下一次 attempt 会先刷新页面、
        // 重查站点记录，再重新读表挑当前空闲的场，所以这里回一个“值得重来”，而不是放弃整个时段。
        avoidCourts.push(selectedTask.court);
        await log('抢的那个场被抢了，换一个空场再试', {
          time, 站点提示: outcome.message, court: selectedTask.court, attempt,
          剩余次数: submitRetries - attempt, 已避开: [...avoidCourts]
        });
        return {failure: `场被抢：${outcome.message}`};
      }
      // 站点明确回了时段级拒绝（已约满／重复预约／已过期等），换场也是同一句话，不再重试提交。
      await log('提交被站点拒绝，未产生订单；不再重试', {time, 站点提示: outcome.message});
      return {result: {time, status: 'rejected', message: outcome.message}};
    }
    // 没看到订单页、站点也没回拒绝（可能浮层没被识别到）：去站点记录里核对，免得把“其实已经成了”误判成失败。
    // 必须放在拒绝分支之后——否则「被别人抢了」会被一条开跑之前就存在的旧记录截胡成“成功”。
    const conflict = await existingOrder(task);
    if (conflict) {
      if (baselineTradeNos.has(conflict.tradeNo)) {
        // 这条记录在本次运行开始前就存在：不是这次约上的，不能算成功。
        await log('这个时段在本次运行之前就已经有有效预约，本次没有下单', {
          time, tradeNo: conflict.tradeNo, space: conflict.space, payStatus: conflict.payStatus
        });
        await page.close().catch(() => {});
        return {result: {time, status: 'already_booked', court: conflict.space, tradeNo: conflict.tradeNo}};
      }
      if (/未支付|待支付/.test(conflict.payStatus || '')) {
        // 建了单但没付钱：绝不重试提交（会重复下单），交给人在浏览器里付。
        await log('站点记录里这个时段的订单还没支付：已建单但没付钱，请在浏览器里核对并支付', {
          time, tradeNo: conflict.tradeNo, space: conflict.space, payStatus: conflict.payStatus
        });
        return {
          result: {
            time, status: 'needs_manual', court: conflict.space, tradeNo: conflict.tradeNo,
            message: `站点记录里这个时段的订单还没支付（${conflict.payStatus}）`
          }
        };
      }
      await checkpoint(task, 'success', {court: conflict.space, tradeNo: conflict.tradeNo, recovered: 'order-page-missing'});
      await log('订单页没出现，但站点预约记录里已有这个时段，按成功处理', {
        time, tradeNo: conflict.tradeNo, space: conflict.space, payStatus: conflict.payStatus
      });
      await page.close().catch(() => {});
      return {result: {time, status: 'success', court: conflict.space, tradeNo: conflict.tradeNo, recovered: true}};
    }
    const message = !solverUsable
      ? '人工完成验证码后没有等到订单页'
      : (solved ? '提交后没有出现订单页' : `验证码没有通过（${captcha?.status ?? '未处理'}）`);
    await checkpoint(task, 'no_order', {court: selectedTask.court, message});
    await log('本次没有下单，准备整条链路重来', {time, 原因: message, 验证码: captcha?.status ?? '未处理'});
    return {failure: message};
    } // settleSubmittedOrder 结束
  }

  /** target 也对外给出：入口需要在预约页与登录页之间跳转。 */
  return {target, ensureAtTarget, waitForLogin, waitUntil, reservationPage, waitTable, waitOrderReady, ensureOrderDetails, describeMissingTable, ensureTimeColumn, pollSlots, watchForSlot, inReleaseWindow, checkOrders, existingOrder, reportExistingOrders, bookSlot, bookAttempt};
}
