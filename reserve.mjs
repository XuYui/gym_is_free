/**
 * 入口：把参数、运行状态、任务编排三块拼起来，本身只留主流程
 * （开浏览器 → 登录一次 → 每个任务一个标签页 → 并发抢场 → 汇总）。
 *
 * 想改参数规则、--help 文本或默认值  → lib/cli.mjs
 * 想改运行锁、日志、断点记录、停止判断 → lib/run-state.mjs
 * 想改登录等待、放场轮询、重复预约核对、提交链路 → lib/booking-flow.mjs
 * 想改多任务并发与结果汇总 → lib/task-runner.mjs
 *
 * 并行依据：2026-11-29 现场演练——同一账号、同一浏览器、两个标签页同时提交，
 * 站点两个订单都接受（见 docs/architecture.md 的差异表）。
 */
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {unlink} from 'node:fs/promises';
import {chromium} from 'playwright';
import {SITE, PROJECTS, SITE_TIMEZONE} from './lib/task.mjs';
import {ensureSolver} from './lib/captcha-service.mjs';
import {hasCredential} from './lib/credential.mjs';
import {describeDelay, browserOpenAt, formatShanghai, readSiteClockOffset, heartbeatCadenceMs, timezoneNotice, RELEASE_LEAD_MS} from './lib/schedule.mjs';
import {HELP_TEXT, parseCliArgs, validateConfig} from './lib/cli.mjs';
import {acquireRunLock, createRunState, holdBrowserOpen} from './lib/run-state.mjs';
import {createBookingFlow} from './lib/booking-flow.mjs';
import {readReserveSurface} from './lib/page-actions.mjs';
import {runTasksConcurrently, summarizeTaskResults, describeTaskResults} from './lib/task-runner.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const lockPath = path.join(root, '.run-lock');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const label = project => PROJECTS[project].projectLabel;

let values;
try {
  values = parseCliArgs();
} catch (error) {
  // 未知参数、缺值、像 `--hold-open -1` 这种被当成选项的值，都在这里：给友好提示，别抛裸栈。
  console.error(`参数错误：${error.message}`);
  console.error('用 --help 查看用法。');
  process.exit(2);
}
if (values.help) {
  console.log(HELP_TEXT);
  process.exit(0);
}
let config;
try { config = validateConfig(values); }
catch (error) {
  console.error(`参数错误：${error.message}`);
  console.error('用 --help 查看用法。');
  process.exit(2);
}
const {tasks, dryRun, prepareOnly, humanTimeout, captchaAttempts, submitRetries, startAt, rushWindowMs, stopFile, holdOpen, holdExplicit, autoLogin: useAutoLogin} = config;
const captchaEndpoint = values['captcha-endpoint'];

const state = await createRunState({root, stopFile});
const {log, assertActive, shouldStop} = state;
/** 共享的东西：浏览器上下文与识别服务。任务是共享它们、各占一个标签页。 */
const shared = {context: undefined, solver: undefined, pageOwner: new Map()};
let lock;
process.once('SIGINT', () => { state.interrupt(); shared.context?.close().catch(() => {}); });

/** 开浏览器之前的等待：离得远就慢慢等，最后几秒按毫秒级收（与 booking-flow 的 waitUntil 同款）。 */
async function waitForOpen(at, 目标) {
  let lastReport = 0;
  for (;;) {
    assertActive();
    const left = at - Date.now();
    if (left <= 0) return;
    if (left > 3000) {
      if (Date.now() - lastReport > heartbeatCadenceMs(left)) {
        lastReport = Date.now();
        await log('等待打开浏览器', {目标, remaining: describeDelay(left)});
      }
      await sleep(Math.min(left - 3000, 1000));
    } else if (left > 800) {
      await sleep(50);
    } else {
      await sleep(10);
    }
  }
}

/** 抢场耗时明细：每个任务一份，用来判断改造有没有真的缩短（docs/rush-optimization.md 的 B7）。 */
async function logReleaseTimings(taskLog, runtime) {
  const t = runtime.timings;
  const rel = mark => (Number.isFinite(t[mark]) ? `${((t[mark] - runtime.releaseAt) / 1000).toFixed(2)}s` : null);
  const dur = (from, to) => {
    const a = from === 'T' ? runtime.releaseAt : t[from];
    const b = to === 'T' ? runtime.releaseAt : t[to];
    return Number.isFinite(a) && Number.isFinite(b) ? `${((b - a) / 1000).toFixed(2)}s` : null;
  };
  await taskLog('抢场耗时明细', {
    放场时刻: formatShanghai(runtime.releaseAt),
    开始盯表: rel('windowStart'), 放场瞬间: rel('releasedAt'), 可抢: rel('readyAt'), 提交: rel('submittedAt'),
    盯表到可抢: dur('releasedAt', 'readyAt'), 可抢到提交: dur('readyAt', 'submittedAt'),
    验证码: dur('submittedAt', 'captchaAt'), 订单页: dur('captchaAt', 'orderAt'),
    核验: dur('orderAt', 'verifiedAt'), 支付: dur('verifiedAt', 'paidAt'),
    合计到支付完成: dur('T', 'paidAt'), 放场到支付完成: dur('releasedAt', 'paidAt')
  });
}

try {
  lock = await acquireRunLock(lockPath, {
    pid: process.pid,
    tasks: tasks.map(task => ({project: task.project, times: task.times})),
    startAt: startAt?.label || null
  });
} catch (error) {
  if (error.code !== 'RUN_LOCKED') throw error;
  console.error(error.message);
  console.error(error.lockContents);
  process.exit(2);
}

let taskResults = [];
let result = 'error';
let failure = null;

try {
  await log('任务开始', {
    project: label(tasks[0].project),
    并行任务数: tasks.length,
    任务: tasks.map(task => ({项目: label(task.project), projectKey: task.project, times: task.times, 放场时刻: task.startAt?.label || null})),
    dryRun, prepareOnly, autoLogin: useAutoLogin, rushWindowMs,
    // 原文与目标都记：曾经把 08:00:49 当成“设的 08:00”，光看日志看不出差别（docs/rush-optimization.md 的 A2）。
    原文: values['start-at'] ?? null, 目标: startAt?.label || null
  });
  // 本机时区不是上海时区时先说清楚：日期、时段、放场时刻和浏览器都按上海时间，
  // 照着本机时钟看会以为“今天还早”，实际站点那边可能已经过点（docs/setup-on-new-machine.md 第 7 节）。
  const zone = timezoneNotice();
  if (zone.differs) {
    await log('本机时区与站点不同：全程按上海时间运行', {
      本机时区: zone.local, 站点时区: zone.site, 上海当前时间: zone.shanghaiNow
    });
  }
  if (useAutoLogin && !(await hasCredential())) {
    await log('警告：开了 --auto-login 但本机没有保存登录密码，届时仍需人工登录（先运行 保存登录密码.cmd）');
  }
  assertActive();
  // 定时任务离得远时先不开浏览器：留着空窗口过夜既费电也没意义，登录态还会先过期。
  // 留 2 分钟余量给“开浏览器 + 自动登录 + 预热识别服务”。多个任务按最早的那个时刻开。
  const earliest = tasks.map(task => task.startAt).filter(Boolean).sort((a, b) => a.at - b.at)[0] || null;
  const openAt = browserOpenAt(earliest);
  if (openAt > Date.now() + 1000) {
    await log('已设置定时开始，先等待；临近开始时再打开浏览器', {目标: earliest.label, remaining: describeDelay(earliest.at - Date.now())});
    await waitForOpen(openAt, earliest.label);
  }
  if (values.captcha === 'auto' && (useAutoLogin || (!dryRun && !prepareOnly))) {
    // 先把识别服务拉起来：登录可能就要滑块，预约时验证码弹层只有几秒窗口，冷启动会拖慢。
    shared.solver = await ensureSolver({
      endpoint: captchaEndpoint, scriptPath: path.join(root, 'captcha_bridge', 'solve_server.py'),
      python: values['captcha-python'], logDir: state.logDir, log
    });
    if (shared.solver.status === 'failed') await log('识别服务不可用，验证码与滑块都将转人工', {message: shared.solver.message});
  }
  shared.context = await chromium.launchPersistentContext(path.join(root, '.browser-profile'), {
    ...(values.browser !== 'chromium' ? {channel: values.browser} : {}),
    headless: false, viewport: {width: 1440, height: 960}, timezoneId: SITE_TIMEZONE
  });
  assertActive();
  shared.context.setDefaultTimeout(15000);

  // ── 准备阶段（串行）：登录一次，然后每个任务一个标签页、停在各自的预约页
  const firstPage = shared.context.pages()[0] || await shared.context.newPage();
  const taskRuns = [];
  for (const [index, task] of tasks.entries()) {
    const runtime = {
      context: shared.context, solver: shared.solver, page: null,
      // 并行时每个任务认领自己的标签页：抢场页与订单页都只认自己那张，
      // 否则同项目的两个任务（或两个同时下单的任务）会互相抢页、核验到别人的订单。
      ownerKey: `task-${index}`, pageOwner: shared.pageOwner,
      rushFirst: false, releaseAt: task.startAt?.at ?? null, releaseWindowMs: rushWindowMs, timings: {}
    };
    const taskLog = (event, details = {}) => log(event, {项目: label(task.project), projectKey: task.project, ...details});
    const taskValues = {...values, project: task.project, time: task.times.join(','), 'start-at': task.startAtRaw ?? values['start-at']};
    const taskConfig = {...config, project: task.project, times: task.times, startAt: task.startAt ?? null};
    const taskState = {...state, log: taskLog};
    const flow = createBookingFlow({values: taskValues, config: taskConfig, runtime, state: taskState});
    const page = index === 0 ? firstPage : await shared.context.newPage();
    runtime.page = page;
    shared.pageOwner.set(page, runtime.ownerKey);
    await flow.ensureAtTarget(page);
    if (!page.url().startsWith(SITE)) throw new Error(`未到达预约网站（${label(task.project)}），请检查登录或网络`);
    taskRuns.push({task, taskName: label(task.project), runtime, flow, page, log: taskLog});
  }
  // 每个任务都看一眼自己的时段（并行时以前只有第一个任务查），顺带把基线订单号记进各自 flow。
  for (const item of taskRuns) await item.flow.reportExistingOrders();
  if (taskRuns.length > 1) {
    await log('并行任务各就一页，等各自的放场时刻', {任务数: taskRuns.length, 标签页: taskRuns.map(item => ({项目: item.taskName, url: item.page.url()}))});
  }
  if (startAt) {
    // 站点时钟只作参考：触发仍按本机时钟走，这里只是把“差多少”写进日志，省得下次再猜。
    const offset = await readSiteClockOffset().catch(() => null);
    await log('时钟校准', {
      本机与站点相差: offset === null ? '读不到站点时间（不影响抢场）' : `${offset > 0 ? '+' : ''}${offset} 毫秒`,
      说明: '站点时间来自 HTTP Date，只有秒级精度（约 ±500 毫秒）；触发用的是校准前的本机时钟'
    });
    for (const item of taskRuns) {
      await item.log('已登录；按计划等待开始', {目标: item.task.startAt?.label || null, remaining: item.task.startAt ? describeDelay(item.task.startAt.at - Date.now()) : null});
    }
  }
  assertActive();

  // ── 抢场阶段（并发）：每个任务自己等放场时刻、自己盯表、自己下单
  taskResults = await runTasksConcurrently(tasks, async (task, index) => {
    const item = taskRuns[index];
    const {runtime, flow, log: taskLog} = item;
    const results = [];
    if (task.startAt) {
      // 把 --start-at 当作“放场时刻”T：留最后 RELEASE_LEAD_MS 给 booking-flow 盯表，而不是到点只读一次表。
      runtime.releaseAt = task.startAt.at;
      if (task.startAt.at - Date.now() > RELEASE_LEAD_MS) {
        await flow.waitUntil(task.startAt.at - RELEASE_LEAD_MS, {reason: '放场时刻'});
      }
      await taskLog('进入抢场窗口', {
        放场时刻: formatShanghai(task.startAt.at), 盯到: formatShanghai(task.startAt.at + rushWindowMs),
        距放场毫秒: Date.now() - task.startAt.at
      });
      const page = await flow.reservationPage();
      await page.reload({waitUntil: 'domcontentloaded'}).catch(async () => {
        await page.goto(flow.target, {waitUntil: 'domcontentloaded'});
      });
      await flow.ensureAtTarget(page);
      if (!page.url().startsWith(flow.target)) {
        // 闸门没点掉或掉回登录页时，后面 6 次重试都会对着错页面白打——窗口里直接报出来。
        await taskLog('抢场窗口里没到达预约页', {page: page.url()});
        throw new Error('抢场前没有到达预约页：登录或「统一身份认证登录」闸门没过');
      }
      // 窗口里不硬等表格：格子可能到点才出现，交给 bookAttempt 的 watchForSlot；
      // 等不到时把站点自己写的放场提示带进日志（目标日期不可约时就是它）。
      await flow.waitTable(page, {timeoutMs: 3000}).catch(async () => {
        const surface = await page.evaluate(readReserveSurface).catch(() => null);
        await taskLog('选场表格还没渲染出来，交给盯表循环', {站点提示: surface?.hint || null, 格子数: surface?.cells ?? null});
      });
      runtime.rushFirst = true;
    }
    for (const time of task.times) {
      assertActive();
      const outcome = await flow.bookSlot(time);
      results.push(outcome);
      await taskLog('时段处理结束', {...outcome});
    }
    if (task.startAt && runtime.timings.windowStart) await logReleaseTimings(taskLog, runtime);
    return {results};
  });

  const summary = summarizeTaskResults(taskResults, {dryRun, prepareOnly});
  result = shouldStop() ? 'stopped' : summary.result;
  for (const item of summary.failures) {
    await log('任务失败', {项目: label(item.project), message: item.message});
    failure = failure ? `${failure}；${label(item.project)}：${item.message}` : `${label(item.project)}：${item.message}`;
  }
  // 有任务报错、有单要人工核对、或重试用尽没约上，都要把退出码标出来；
  // 其它任务已经产生的订单照常保留、照常报告。
  if (summary.missed.length) await log('这些时段重试用尽仍没约上', {detail: summary.missed});
  if (summary.manual.length) await log('这些时段已提交但没核验完，需要人工核对', {detail: summary.manual});
  if (summary.shouldExitNonZero) process.exitCode = 1;
  if (summary.entries.length > 1) await log('多时段汇总', {total: summary.entries.length, success: summary.successes.length, detail: summary.entries});
} catch (error) {
  failure = error.message;
  result = shouldStop() ? 'stopped' : 'error';
  await log(shouldStop() ? '用户停止任务' : '停止执行', {message: error.message, summary: summarizeTaskResults(taskResults, {dryRun, prepareOnly}).entries});
  process.exitCode = 1;
} finally {
  try { await shared.solver?.stop?.(); } catch {}
  let summary = {entries: [], successes: []};
  try {
    summary = summarizeTaskResults(taskResults, {dryRun, prepareOnly});
    // 先把结论说清楚：控制台据此显示“本次结果”卡片，不用人从日志流里找。
    // 出错/被停止优先于模式文案——否则一次在登录阶段就失败的只读检查会写成“只读检查完成”。
    const hint = result === 'error' ? `运行出错停下${failure ? '：' + failure : ''}`
      : result === 'stopped' ? '运行被停止'
      : dryRun ? '只读检查完成：没有选场、没有提交、没有支付'
      : prepareOnly ? '表单已填好（选场 + 勾须知），还没有提交'
      : result === 'success' ? (tasks.length > 1 ? `${summary.successes.length} 个时段全部预约成功` : '本次预约成功')
      : result === 'partial' ? '部分时段预约成功，其余没约上'
      : result === 'needs_manual' ? '有订单已提交但没核验完：请到站点预约记录里核对'
      : result === 'book_failed' ? '重试用尽仍没约上'
      : result === 'fully_booked' ? '目标时段都已约满'
      : '本次运行结束';
    let holdSeconds = holdOpen;
    if (!holdExplicit && (result === 'error' || result === 'stopped')) holdSeconds = 120;
    await log('本次结果', {
      result, project: label(tasks[0].project), projectKey: tasks[0].project, times: tasks[0].times,
      并行任务数: tasks.length,
      tasks: describeTaskResults(tasks.map(task => ({...task, label: label(task.project)})), taskResults),
      dryRun, prepareOnly, stopped: shouldStop(), failure, holdSeconds, hint, entries: summary.entries
    });
    await holdBrowserOpen({context: shared.context, shouldStop, log, seconds: holdSeconds, hint});
  } catch (error) {
    // 上报或交接本身出错，也要把浏览器和锁收干净：否则会留下一个假的“正在运行”，下次直接拒跑。
    await log('收尾出错（已下的订单不受影响，请到站点预约记录里核对）', {message: error.message}).catch(() => {});
  }
  await shared.context?.close().catch(() => {});
  await lock.close();
  await unlink(lockPath).catch(() => {});
  await log('任务结束', {result, booked: summary.entries.filter(entry => entry.status === 'success')}).catch(() => {});
}
