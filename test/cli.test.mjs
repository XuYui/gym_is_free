// 参数面单独成模块后就能离线测：不启动浏览器、不碰文件系统，只验规则。
import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import {HELP_TEXT, CLI_OPTIONS, MAX_TASKS, parseCliArgs, validateConfig} from '../lib/cli.mjs';
import {PROJECT_KEYS} from '../lib/task.mjs';

const config = (...args) => validateConfig(parseCliArgs(args));

test('cli：默认值就是健身房、当天、chrome、自动验证码', () => {
  const cfg = config('--time', '20:00-21:00');
  assert.equal(cfg.project, 'gym');
  assert.deepEqual(cfg.times, ['20:00-21:00']);
  assert.equal(cfg.dryRun, false);
  assert.equal(cfg.prepareOnly, false);
  assert.equal(cfg.humanTimeout, 600000);
  assert.equal(cfg.captchaAttempts, 3);
  assert.equal(cfg.submitRetries, 6);
  assert.equal(cfg.rushWindowMs, 20000, '抢场盯表窗口默认 20 秒');
  assert.equal(cfg.startAt, null);
  assert.equal(cfg.autoLogin, false);
  assert.equal(cfg.loginUser, null);
  assert.equal(cfg.stopFile, null);
});

test('cli：多个时段按先后保留，prepare-only 只留第一个', () => {
  // 顺序＝优先级：写的先后就是要抢的先后，不再按时间排序
  assert.deepEqual(config('--time', '20:00-21:00,21:00-22:00').times, ['20:00-21:00', '21:00-22:00']);
  assert.deepEqual(config('--time', '21:00-22:00,20:00-21:00').times, ['21:00-22:00', '20:00-21:00']);
  assert.deepEqual(config('--time', '20:00-21:00,21:00-22:00', '--prepare-only').times, ['20:00-21:00']);
  assert.equal(config('--time', '20:00-21:00', '--prepare-only').prepareOnly, true);
});

test('cli：时段窗口随项目变，写了不存在的时段当场挡住', () => {
  // 2026-12-03 只读探针：健身房/跑步机 11:00 起，乒乓球/羽毛球/网球 16:00 起
  assert.throws(() => config('--time', '09:00-10:00', '--project', 'badminton'), /须为16:00至22:00/);
  assert.throws(() => config('--time', '11:00-12:00', '--project', 'tennis'), /须为16:00至22:00/);
  assert.throws(() => config('--time', '09:00-10:00', '--project', 'gym'), /须为11:00至22:00/);
  assert.throws(() => config('--task', 'badminton=09:00-10:00'), /须为16:00至22:00/);
  assert.deepEqual(config('--time', '16:00-17:00', '--project', 'badminton').times, ['16:00-17:00']);
  assert.deepEqual(config('--time', '11:00-12:00', '--project', 'gym').times, ['11:00-12:00']);
  assert.deepEqual(config('--time', '11:00-11:30', '--project', 'treadmill').times, ['11:00-11:30']);
});

test('cli：写错的参数给出人话提示而不是堆栈', () => {
  const bad = (message, ...args) => assert.throws(() => config(...args), {message});
  bad('captcha 只能是 auto 或 off', '--time', '20:00-21:00', '--captcha', 'bogus');
  bad('captcha-attempts 须为1到4的整数', '--time', '20:00-21:00', '--captcha-attempts', '5');
  bad('captcha-attempts 须为1到4的整数', '--time', '20:00-21:00', '--captcha-attempts', '0');
  bad('human-timeout 须在1至3600秒之间', '--time', '20:00-21:00', '--human-timeout', '0');
  bad('human-timeout 须在1至3600秒之间', '--time', '20:00-21:00', '--human-timeout', '3601');
  bad('retries 须为1到8的整数', '--time', '20:00-21:00', '--retries', '9');
  bad('rush-window 须为0到300之间的秒数', '--time', '20:00-21:00', '--rush-window', '301');
  bad('浏览器须为 chrome、msedge 或 chromium', '--time', '20:00-21:00', '--browser', 'firefox');
  bad(`项目须为 ${PROJECT_KEYS.join('、')}`, '--time', '20:00-21:00', '--project', 'bogus');
  assert.throws(() => config('--time', '25:00-26:00'), /时段 25:00-26:00 不合法/);
  assert.throws(() => config(), /时段须为11:00至22:00/);
});

test('cli：边界值取两端都收', () => {
  assert.equal(config('--time', '11:00-12:00', '--captcha-attempts', '1').captchaAttempts, 1);
  assert.equal(config('--time', '11:00-12:00', '--captcha-attempts', '4').captchaAttempts, 4);
  assert.equal(config('--time', '11:00-12:00', '--human-timeout', '1').humanTimeout, 1000);
  assert.equal(config('--time', '11:00-12:00', '--human-timeout', '3600').humanTimeout, 3600000);
  assert.equal(config('--time', '11:00-12:00', '--retries', '1').submitRetries, 1);
  assert.equal(config('--time', '11:00-12:00', '--retries', '8').submitRetries, 8);
  assert.equal(config('--time', '11:00-12:00', '--rush-window', '0').rushWindowMs, 0);
  assert.equal(config('--time', '11:00-12:00', '--rush-window', '300').rushWindowMs, 300000);
  assert.equal(config('--time', '11:00-12:00', '--rush-window', '5').rushWindowMs, 5000);
  for (const project of ['gym', 'pingpong', 'badminton', 'tennis']) {
    assert.equal(config('--time', '16:00-17:00', '--project', project).project, project);
  }
  assert.equal(config('--time', '11:00-11:30', '--project', 'treadmill').project, 'treadmill');
});

test('cli：结束后保持打开默认按运行方式给，写了就听写的', () => {
  assert.equal(config('--time', '20:00-21:00').holdOpen, 0);
  assert.equal(config('--time', '20:00-21:00').holdExplicit, false);
  assert.equal(config('--time', '20:00-21:00', '--dry-run').holdOpen, 30);
  assert.equal(config('--time', '20:00-21:00', '--prepare-only').holdOpen, 600);
  assert.equal(config('--time', '20:00-21:00', '--dry-run', '--hold-open', '5').holdOpen, 5);
  assert.equal(config('--time', '20:00-21:00', '--hold-open', '5').holdExplicit, true);
  // 负数要写成 --hold-open=-1，否则 parseArgs 会把它当成另一个选项（这层错误也照样挡在场外）
  assert.throws(() => config('--time', '20:00-21:00', '--hold-open', '-1'));
  assert.throws(() => config('--time', '20:00-21:00', '--hold-open=-1'), /hold-open 须为0到86400之间的秒数/);
  assert.throws(() => config('--time', '20:00-21:00', '--hold-open', 'abc'), /hold-open 须为0到86400之间的秒数/);
});

test('cli：跑步机按时段半小时校验，一小时写法当场挡住', () => {
  const cfg = config('--time', '20:00-20:30,20:30-21:00', '--project', 'treadmill');
  assert.deepEqual(cfg.times, ['20:00-20:30', '20:30-21:00']);
  assert.throws(() => config('--time', '20:00-21:00', '--project', 'treadmill'), /连续半小时/);
  assert.throws(() => config('--time', '20:15-20:45', '--project', 'treadmill'), /连续半小时/);
});

test('cli：定时、停止文件、自动登录这些开关原样落到配置里', () => {
  const cfg = config('--time', '20:00-21:00', '--start-at', '08:00', '--stop-file', 'ui/.stop', '--auto-login', '--login-user', '123456');
  assert.equal(typeof cfg.startAt.at, 'number');
  assert.equal(typeof cfg.startAt.label, 'string');
  assert.equal(path.isAbsolute(cfg.stopFile), true);
  assert.equal(cfg.stopFile.endsWith(path.join('ui', '.stop')), true);
  assert.equal(cfg.autoLogin, true);
  assert.equal(cfg.loginUser, '123456');
});

test('cli：识别服务地址与解释器可从命令行覆盖', () => {
  const values = parseCliArgs(['--time', '20:00-21:00', '--captcha-endpoint', 'http://127.0.0.1:9', '--captcha-python', 'py']);
  assert.equal(values['captcha-endpoint'], 'http://127.0.0.1:9');
  assert.equal(values['captcha-python'], 'py');
  assert.throws(() => parseCliArgs(['--nope']), /Unknown option/);
});

test('cli：--help 文本覆盖面向用户的开关（带界面的入口也照它传参）', () => {
  const documented = ['project', 'time', 'start-at', 'dry-run', 'prepare-only', 'browser', 'human-timeout',
    'captcha', 'captcha-attempts', 'retries', 'captcha-endpoint', 'captcha-python', 'auto-login', 'login-user', 'stop-file', 'date', 'companion', 'task'];
  for (const key of documented) assert.ok(HELP_TEXT.includes(`--${key}`), `--help 里没有 --${key}`);
  for (const key of documented) assert.ok(key in CLI_OPTIONS, `选项表里没有 ${key}`);
});

test('cli：--task 可以写多个并行任务，每个任务自己的项目与格子长度', () => {
  const cfg = config('--task', 'badminton=21:00-22:00', '--task', 'treadmill=20:00-20:30,20:30-21:00');
  assert.deepEqual(cfg.tasks.map(task => [task.project, task.times]), [
    ['badminton', ['21:00-22:00']],
    ['treadmill', ['20:00-20:30', '20:30-21:00']]
  ]);
  // 兼容字段仍指向第一个任务：日志、运行锁和控制台都沿用它们。
  assert.equal(cfg.project, 'badminton');
  assert.deepEqual(cfg.times, ['21:00-22:00']);
  // 不写 --task 时退回单个任务，形状一致。
  const single = config('--time', '20:00-21:00');
  assert.equal(single.tasks.length, 1);
  assert.equal(single.tasks[0].project, single.project);
});

test('cli：--task 的 @放场时刻只作用于那个任务，其余跟 --start-at', () => {
  const cfg = config('--start-at', '08:00', '--task', 'badminton=21:00-22:00@00:00', '--task', 'treadmill=20:00-20:30');
  assert.match(cfg.tasks[0].startAt.label, / 00:00:00$/);
  assert.equal(cfg.tasks[0].startAtRaw, '00:00');
  assert.equal(cfg.tasks[1].startAt.label, cfg.startAt.label, '没写 @ 的任务用全局 --start-at');
  assert.equal(cfg.tasks[1].startAtRaw, '08:00');
});

test('cli：--task 写错了当场给提示，不至于跑到浏览器才知道', () => {
  const bad = (message, ...args) => assert.throws(() => config(...args), {message});
  bad('--task 与 --project/--time 不能同时用：要么用 --project/--time 跑一个任务，要么用 --task 写一个或多个',
      '--task', 'gym=20:00-21:00', '--project', 'gym');
  bad(`一次最多并行 ${MAX_TASKS} 个任务`,
      '--task', 'gym=20:00-21:00', '--task', 'pingpong=20:00-21:00', '--task', 'badminton=20:00-21:00',
      '--task', 'treadmill=20:00-20:30', '--task', 'tennis=20:00-21:00');
  assert.throws(() => config('--task', 'gym'), /要写成 项目=时段/);
  assert.throws(() => config('--task', 'gym='), /后面要写时段/);
  assert.throws(() => config('--task', 'bogus=20:00-21:00'), /--task 的项目须为/);
  assert.throws(() => config('--task', 'gym=20:00-21:00', '--task', 'gym=20:00-21:00'), /同一项目的同一时段写了两遍/);
  assert.throws(() => config('--task', 'gym=20:00-21:00@'), /@ 后面要写放场时刻/);
  assert.throws(() => config('--task', 'treadmill=20:00-21:00'), /连续半小时/);
});

test('cli：--prepare-only 对每个任务都只留第一个时段', () => {
  const cfg = config('--task', 'gym=20:00-21:00,21:00-22:00', '--task', 'treadmill=20:00-20:30,20:30-21:00', '--prepare-only');
  assert.deepEqual(cfg.tasks.map(task => task.times.length), [1, 1]);
  assert.equal(cfg.prepareOnly, true);
});
