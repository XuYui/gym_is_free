// 控制台收到的那份 JSON 怎么变成 reserve.mjs 的命令行参数。
// 单独放一个模块：这里全是不碰网络的纯逻辑，能直接单测；server.mjs 只管 HTTP 与子进程。
// 与 CLI 的规则保持一致：--task 与 --project/--time 互斥，最多 MAX_TASKS 个任务，同一项目同一时段不能写两遍。
import {PROJECTS, parseTimes, slotMinutesOf, slotWindowOf} from '../lib/task.mjs';
import {parseStartAt} from '../lib/schedule.mjs';
import {MAX_TASKS} from '../lib/cli.mjs';

const label = project => PROJECTS[project].projectLabel;

/** 时段既可能来自页面（数组），也可能来自手写请求（逗号串）；其它类型当场报错，别让它变成 TypeError。 */
function readTimes(value, field) {
  if (value === undefined || value === null) return '';
  if (Array.isArray(value)) return value.map(item => String(item)).join(',');
  if (typeof value === 'string') return value;
  throw new Error(`${field}要写成数组，例如 ["20:00-21:00"]`);
}

/** 秒数参数：留空用默认值，写了就必须是范围内的整数（否则子进程会收到 -1 这种参数直接崩）。 */
function readSeconds(value, {field, min, max, fallback}) {
  if (value === undefined || value === null || value === '') return fallback;
  const number = Number(value);
  if (!Number.isInteger(number) || number < min || number > max) {
    throw new Error(`${field}须为${min}到${max}之间的整数`);
  }
  return number;
}

// 页面既能提交一个任务（老形状 project/times/startAt），也能提交多个（tasks 数组）。
// 老形状保留下来，是为了让控制台旧页面、已有的测试和手写请求都还能用。
function readSpecs(body) {
  const hasTasks = Object.prototype.hasOwnProperty.call(body, 'tasks');
  if (hasTasks && !Array.isArray(body.tasks)) throw new Error('tasks 要写成数组，每一项是一个任务');
  const many = Array.isArray(body.tasks) && body.tasks.length > 0;
  if (hasTasks && !many) throw new Error('至少要有一个任务');
  if (many) {
    const fallbackStart = body.startAt ? String(body.startAt) : '';
    return {
      many: true,
      specs: body.tasks.map((task, index) => ({
        project: String(task?.project || ''),
        times: readTimes(task?.times, `第 ${index + 1} 个任务的时段`),
        // 任务没写自己的放场时刻就用顶层的公共时刻（与 CLI 里 --task 的 @ 覆盖 --start-at 同一套优先级）
        startAt: task?.startAt ? String(task.startAt) : fallbackStart
      }))
    };
  }
  return {
    many: false,
    specs: [{
      project: String(body.project || ''),
      times: readTimes(body.times, '时段'),
      startAt: body.startAt ? String(body.startAt) : ''
    }]
  };
}

export function parseStartRequest(body = {}, {stopFile, browser = 'chrome'} = {}) {
  // 浏览器是本机偏好（config.local.json 的 browser），由 server.mjs 读好传进来；默认 chrome，与 CLI 一致。
  if (!['chrome', 'msedge', 'chromium'].includes(browser)) throw new Error('浏览器须为 chrome、msedge 或 chromium');
  const {many, specs} = readSpecs(body);
  const humanTimeout = readSeconds(body.humanTimeout, {field: '人工等待上限（秒）', min: 1, max: 3600, fallback: 600});
  const holdOpen = readSeconds(body.holdOpen, {field: '结束后保持打开（秒）', min: 0, max: 86400, fallback: null});
  if (specs.length > MAX_TASKS) throw new Error(`一次最多并行 ${MAX_TASKS} 个任务`);
  const seen = new Set();
  const tasks = specs.map(spec => {
    if (many && !spec.project) throw new Error('每个任务都要选项目');
    if (!PROJECTS[spec.project]) throw new Error('请选择项目');
    const times = parseTimes(spec.times, slotMinutesOf(spec.project), slotWindowOf(spec.project));
    for (const time of times) {
      const key = `${spec.project} ${time}`;
      if (seen.has(key)) throw new Error(`同一项目的同一时段写了两遍：${label(spec.project)} ${time}`);
      seen.add(key);
    }
    // 先在本机校验格式：出错时页面拿到的是「放场时刻要写成 HH:MM」，不是子进程的堆栈
    const startAt = spec.startAt ? parseStartAt(spec.startAt) : null;
    return {project: spec.project, label: label(spec.project), times, startAtRaw: spec.startAt, startAt};
  });

  const args = [];
  if (many) {
    for (const task of tasks) {
      args.push('--task', `${task.project}=${task.times.join(',')}${task.startAtRaw ? `@${task.startAtRaw}` : ''}`);
    }
  } else {
    args.push('--project', tasks[0].project, '--time', tasks[0].times.join(','));
    if (tasks[0].startAtRaw) args.push('--start-at', tasks[0].startAtRaw);
  }
  args.push('--browser', browser,
    '--captcha', body.captcha === 'off' ? 'off' : 'auto',
    '--human-timeout', String(humanTimeout));
  if (stopFile) args.push('--stop-file', stopFile);
  if (body.autoLogin) args.push('--auto-login');
  if (body.dryRun) args.push('--dry-run');
  if (body.prepareOnly) args.push('--prepare-only');
  // 同伴是项目级要求（羽毛球/乒乓球必填），多任务时只要有其中一个需要就带上，由脚本按项目取用；
  // 没填时由脚本在选场前报“必须选择同伴”，控制台默认值来自 config.local.json（见 README）。
  const companion = String(body.companion || '').trim();
  if (companion && tasks.some(task => PROJECTS[task.project].requiresCompanion)) {
    args.push('--companion', companion);
  }
  if (holdOpen !== null) args.push('--hold-open', String(holdOpen));
  const params = {
    taskCount: tasks.length,
    tasks: tasks.map(task => ({project: task.project, label: task.label, times: task.times, startAt: task.startAtRaw || null})),
    // 兼容字段：日志与旧页面按第一个任务显示
    times: tasks[0].times,
    startAt: tasks[0].startAtRaw || null,
    dryRun: !!body.dryRun,
    prepareOnly: !!body.prepareOnly,
    autoLogin: !!body.autoLogin
  };
  return {args, params, tasks};
}
