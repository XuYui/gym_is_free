/**
 * 命令行参数面：`npm run reserve`、interactive.mjs 菜单、ui/server.mjs 控制台最终都汇到这里。
 * 只负责「读参数 → 校验 → 给出配置对象」，不碰浏览器、文件系统和进程退出码，
 * 便于离线测试；打印提示和退出码仍由调用方 reserve.mjs 决定。
 * 本文件由 reserve.mjs 顶层的参数段原样搬来，规则未改。
 */
import {parseArgs} from 'node:util';
import path from 'node:path';
import {PROJECTS, PROJECT_KEYS, parseTimes, slotMinutesOf, slotWindowOf} from './task.mjs';
import {parseStartAt} from './schedule.mjs';
import {DEFAULT_ENDPOINT} from './captcha.mjs';

/** parseArgs 的选项表，与 --help 文本一一对应。 */
export const CLI_OPTIONS = {
  project: {type: 'string'}, time: {type: 'string'}, date: {type: 'string'}, companion: {type: 'string'},
  task: {type: 'string', multiple: true},
  browser: {type: 'string', default: 'chrome'}, 'dry-run': {type: 'boolean'},
  'prepare-only': {type: 'boolean'}, help: {type: 'boolean'},
  'human-timeout': {type: 'string', default: '600'}, 'start-at': {type: 'string'}, 'stop-file': {type: 'string'},
  'rush-window': {type: 'string', default: '20'},
  'hold-open': {type: 'string'},
  captcha: {type: 'string', default: 'auto'}, 'captcha-endpoint': {type: 'string', default: process.env.CAPTCHA_ENDPOINT || DEFAULT_ENDPOINT},
  'captcha-attempts': {type: 'string', default: '3'}, 'captcha-python': {type: 'string', default: process.env.CAPTCHA_PYTHON || 'python'},
  retries: {type: 'string', default: '6'},
  'auto-login': {type: 'boolean', default: false}, 'login-user': {type: 'string'}
};

/** 一次运行最多并行几个任务（每个任务一个标签页；再多也没必要，账号的场次规则也兜不住）。 */
export const MAX_TASKS = 4;

export const HELP_TEXT = `用法：npm run reserve -- --project gym --time 20:00-21:00[,21:00-22:00] [--start-at 08:00]
       或：npm run reserve -- --task badminton=21:00-22:00 --task treadmill=20:00-20:30
项目（括号里是当天可选时段的窗口，写窗口外的时段会当场报错）：
       gym 一层健身房(11:00-22:00) / treadmill 跑步机(11:00-22:00，半小时一格)
       pingpong 乒乓球(16:00-22:00) / badminton 羽毛球(16:00-22:00) / tennis 室外网球场(16:00-22:00)
--time 20:00-21:00,21:00-22:00 可写多个时段（最多4个）；**按你写的先后依次抢**，第一个没抢到才抢第二个
       跑步机按半小时写，如 20:00-20:30
--task 项目=时段[,时段][@放场时刻] 一个并行任务，可重复写（最多 ${MAX_TASKS} 个）：
       多个任务共用一次登录、各占一个标签页同时开抢；同一项目不同时段也写成多个 --task。
       @放场时刻 只对这个任务生效（不写就用 --start-at）。例：--task treadmill=20:00-20:30 --task badminton=21:00-22:00
--start-at 08:00 放场时刻（上海时间）：到点抢场；已过点则安排到次日
--rush-window 20 放场时刻的盯表窗口秒数：提前2秒开始每180毫秒读一次表，窗口内“还没放场/已满”都不算约满（0-300，默认20）
--dry-run 仅检查，零点击选场、不提交
--prepare-only 填好表单但不提交（每个任务只处理第一个时段）
--hold-open 60 运行结束后保持浏览器打开的秒数，方便你亲手看/亲手点提交
            默认：只读检查30、只填不提交600、出错或停止120、正常预约0（点控制台的“结束运行”可随时提前关）
--date today|2026-11-25 预约哪天（默认今天）
--companion 姓名 同伴姓名（需要指定同伴的项目；得先在网站“同伴管理”里加过；省略时用 config.local.json 的 companion，都没配就必须显式传）
--browser chrome|msedge|chromium 默认chrome
--human-timeout 600 人工登录/验证码最长等待秒数
--captcha auto|off 自动完成文字点选（默认auto；失败会重来整条链路，不再干等人）
--captcha-attempts 3 验证码最多尝试答题次数（答错会立刻换题重试）
--retries 6 整条提交链路（刷新→选场→提交→验证码）失败后自动重来的总次数（1-8）；每重试一次都会重新读表换一个空场
--captcha-endpoint http://127.0.0.1:18775 识别服务地址
--captcha-python python 启动识别服务用的解释器
--auto-login 用本机保存的账号密码自动登录（先运行 保存登录密码.cmd）
--login-user <学号> 覆盖保存时用的账号（一般不用写）
--stop-file <路径> 内部用：文件出现即停止（供界面按钮使用）
登录由你完成；加了 --auto-login 就由脚本代填。只预约当天、只支付0元。`;

/** 解析命令行；默认读 process.argv，测试可以传自己的数组。 */
export function parseCliArgs(args = process.argv.slice(2)) {
  return parseArgs({options: CLI_OPTIONS, args}).values;
}

/**
 * `--task 项目=时段[,时段][@放场时刻]` 拆成 {project, timeText, startAtRaw}。
 * 时段里带冒号，所以只按第一个 `=` 和最后一个 `@` 切。
 */
export function parseTaskSpec(spec) {
  const text = String(spec ?? '').trim();
  if (!text) throw new Error('--task 后面要写 项目=时段，例如 --task treadmill=20:00-20:30');
  const atIndex = text.lastIndexOf('@');
  const body = atIndex === -1 ? text : text.slice(0, atIndex);
  const startAtRaw = atIndex === -1 ? null : text.slice(atIndex + 1).trim();
  if (atIndex !== -1 && !startAtRaw) throw new Error(`--task ${text} 的 @ 后面要写放场时刻，例如 @08:00`);
  const eqIndex = body.indexOf('=');
  if (eqIndex === -1) throw new Error(`--task 要写成 项目=时段，例如 --task treadmill=20:00-20:30（收到 ${spec}）`);
  const project = body.slice(0, eqIndex).trim();
  const timeText = body.slice(eqIndex + 1).trim();
  if (!PROJECTS[project]) throw new Error(`--task 的项目须为 ${PROJECT_KEYS.join('、')}（收到 ${project || '空'}）`);
  if (!timeText) throw new Error(`--task ${project}= 后面要写时段，例如 20:00-20:30`);
  return {project, timeText, startAtRaw};
}

/** 参数只在启动时校验一次；写错时给出人话提示而不是堆栈。 */
export function validateConfig(values) {
  if (!['auto', 'off'].includes(values.captcha)) throw new Error('captcha 只能是 auto 或 off');
  const attempts = Number(values['captcha-attempts']);
  if (!Number.isInteger(attempts) || attempts < 1 || attempts > 4) throw new Error('captcha-attempts 须为1到4的整数');
  const humanMs = Number(values['human-timeout']) * 1000;
  if (!Number.isFinite(humanMs) || humanMs < 1000 || humanMs > 3600000) throw new Error('human-timeout 须在1至3600秒之间');
  const retries = Number(values.retries);
  if (!Number.isInteger(retries) || retries < 1 || retries > 8) throw new Error('retries 须为1到8的整数');
  const rushWindow = Number(values['rush-window']);
  if (!Number.isFinite(rushWindow) || rushWindow < 0 || rushWindow > 300) throw new Error('rush-window 须为0到300之间的秒数');
  if (!['chrome', 'msedge', 'chromium'].includes(values.browser)) throw new Error('浏览器须为 chrome、msedge 或 chromium');
  const prepare = !!values['prepare-only'];
  const dryRun = !!values['dry-run'];
  const globalStartAt = values['start-at'] ? parseStartAt(values['start-at']) : null;
  // 任务列表：`--task` 可重复写；不写就退回单个 --project/--time（行为与从前一致）。
  const taskSpecs = values.task ?? [];
  if (taskSpecs.length && (values.project || values.time)) {
    throw new Error('--task 与 --project/--time 不能同时用：要么用 --project/--time 跑一个任务，要么用 --task 写一个或多个');
  }
  if (taskSpecs.length > MAX_TASKS) throw new Error(`一次最多并行 ${MAX_TASKS} 个任务`);
  let tasks;
  if (taskSpecs.length) {
    tasks = taskSpecs.map(spec => {
      const parsed = parseTaskSpec(spec);
      let times = parseTimes(parsed.timeText, slotMinutesOf(parsed.project), slotWindowOf(parsed.project));
      if (prepare && times.length > 1) times = times.slice(0, 1);
      return {
        project: parsed.project, times,
        startAtRaw: parsed.startAtRaw ?? values['start-at'] ?? null,
        startAt: parsed.startAtRaw ? parseStartAt(parsed.startAtRaw) : globalStartAt
      };
    });
    const seen = new Set();
    for (const task of tasks) {
      for (const time of task.times) {
        const key = `${task.project}@${time}`;
        if (seen.has(key)) throw new Error(`同一项目的同一时段写了两遍：${task.project} ${time}`);
        seen.add(key);
      }
    }
  } else {
    const chosenProject = values.project || 'gym';
    if (!PROJECTS[chosenProject]) throw new Error(`项目须为 ${PROJECT_KEYS.join('、')}`);
    let chosenTimes = parseTimes(values.time, slotMinutesOf(chosenProject), slotWindowOf(chosenProject));
    if (prepare && chosenTimes.length > 1) chosenTimes = chosenTimes.slice(0, 1);
    tasks = [{
      project: chosenProject, times: chosenTimes,
      startAtRaw: values['start-at'] ?? null, startAt: globalStartAt
    }];
  }
  // 收尾时把浏览器留给用户多久：只读检查和“只填不提交”默认都留一会儿，
  // 否则页面一闪就关，人根本看不清（出错/被停止时也留，方便当场看现场）。
  const rawHold = values['hold-open'];
  let holdOpen;
  if (rawHold === undefined) holdOpen = dryRun ? 30 : prepare ? 600 : 0;
  else {
    holdOpen = Number(rawHold);
    if (!Number.isFinite(holdOpen) || holdOpen < 0 || holdOpen > 86400) throw new Error('hold-open 须为0到86400之间的秒数');
  }
  return {
    tasks, project: tasks[0].project, times: tasks[0].times, dryRun, prepareOnly: prepare,
    humanTimeout: humanMs, captchaAttempts: attempts, submitRetries: retries,
    startAt: globalStartAt,
    rushWindowMs: Math.round(rushWindow * 1000),
    autoLogin: !!values['auto-login'], loginUser: values['login-user'] || null,
    stopFile: values['stop-file'] ? path.resolve(values['stop-file']) : null,
    holdOpen, holdExplicit: rawHold !== undefined
  };
}
