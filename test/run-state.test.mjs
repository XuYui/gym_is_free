// 运行状态（锁、日志、断点）从 reserve.mjs 拆出来后，给一个临时目录就能离线测。
import assert from 'node:assert/strict';
import test from 'node:test';
import os from 'node:os';
import path from 'node:path';
import {mkdtemp, readFile, rm, stat, unlink, writeFile} from 'node:fs/promises';
import {createRunState, acquireRunLock, safePhase, attemptPathFor, holdBrowserOpen, parseResultLine} from '../lib/run-state.mjs';
import {shanghaiDate} from '../lib/task.mjs';

const tempRoot = () => mkdtemp(path.join(os.tmpdir(), 'v2-run-state-'));

test('run-state：断点文件按 日期-项目-时段 命名', () => {
  const file = attemptPathFor('C:\\logs', {date: '2026-11-24', project: 'gym', time: '20:00-21:00'});
  assert.equal(path.basename(file), 'task-2026-11-24-gym-2000-2100.json');
});

test('run-state：坏掉的本地记录不炸，只当作“上次没做到哪一步”', () => {
  assert.equal(safePhase('{"phase":"submit_started"}'), 'submit_started');
  assert.equal(safePhase('{"phase":""}'), '-');
  assert.equal(safePhase('不是 JSON'), '-');
  assert.equal(safePhase(undefined), '-');
  assert.equal(safePhase('null'), '-');
});

test('run-state：日志同时进控制台和 logs/<日期>.jsonl', async t => {
  const root = await tempRoot();
  t.after(() => rm(root, {recursive: true, force: true}));
  const state = await createRunState({root});
  assert.equal((await stat(path.join(root, 'logs'))).isDirectory(), true);

  const lines = [];
  const original = console.log;
  console.log = line => lines.push(line);
  try {
    await state.log('任务开始', {project: '一层健身房'});
  } finally {
    console.log = original;
  }
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^\[\d+(\.\d+)?s\] 任务开始 \{"project":"一层健身房"\}$/);

  const rows = (await readFile(path.join(root, 'logs', `${shanghaiDate()}.jsonl`), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].event, '任务开始');
  assert.equal(rows[0].project, '一层健身房');
  assert.equal(typeof rows[0].elapsedSeconds, 'number');
  assert.match(rows[0].at, /^\d{4}-\d{2}-\d{2}T/);

  // 不带 details 时不要多打一个空格。
  console.log = line => lines.push(line);
  try {
    await state.log('任务结束');
  } finally {
    console.log = original;
  }
  assert.match(lines[1], /^\[\d+(\.\d+)?s\] 任务结束$/);
});

test('run-state：断点记录写得进也读得回，没写过时返回 undefined', async t => {
  const root = await tempRoot();
  t.after(() => rm(root, {recursive: true, force: true}));
  const state = await createRunState({root});
  const task = {date: '2026-11-24', project: 'gym', time: '20:00-21:00'};

  assert.equal(await state.priorRecord(task), undefined);
  await state.checkpoint(task, 'submit_started', {court: '41'});
  const record = JSON.parse(await state.priorRecord(task));
  assert.equal(record.phase, 'submit_started');
  assert.equal(record.court, '41');
  assert.deepEqual(record.task, task);
  assert.match(record.updatedAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(safePhase(await state.priorRecord(task)), 'submit_started');
});

test('run-state：停止文件一出现就该停下，中断也走同一条判断', async t => {
  const root = await tempRoot();
  t.after(() => rm(root, {recursive: true, force: true}));

  const state = await createRunState({root});
  state.assertActive();
  assert.equal(state.shouldStop(), false);
  state.interrupt();
  assert.equal(state.shouldStop(), true);
  assert.throws(() => state.assertActive(), {message: '任务已被用户停止'});

  const stopFile = path.join(root, '.stop');
  const waiting = await createRunState({root, stopFile});
  assert.equal(waiting.shouldStop(), false);
  await writeFile(stopFile, '');
  assert.equal(waiting.shouldStop(), true);
  assert.throws(() => waiting.assertActive(), {message: '任务已被用户停止'});
});

test('run-state：交接时把浏览器留给用户，等到点或收到结束请求才收工', async () => {
  const logs = [];
  const log = (event, details = {}) => { logs.push(`${event} ${JSON.stringify(details)}`); return Promise.resolve(); };
  const context = {pages: () => [{bringToFront: async () => { context.fronted += 1; }}], fronted: 0};

  // 没有浏览器、或者秒数为 0，就别摆架子，立刻返回。
  assert.equal(await holdBrowserOpen({context: null, shouldStop: () => false, log, seconds: 30, hint: 'x'}), false);
  assert.equal(await holdBrowserOpen({context, shouldStop: () => false, log, seconds: 0, hint: 'x'}), false);

  // 正常等到超时：日志先说清要等多久，最后说明是等够时间才关的。
  const started = Date.now();
  assert.equal(await holdBrowserOpen({context, shouldStop: () => false, log, seconds: 0.3, hint: '表单已填好'}), true);
  assert.ok(Date.now() - started >= 250, '至少等过一个轮询周期');
  assert.equal(context.fronted, 1);
  assert.match(logs[0], /表单已填好；浏览器保持打开 0\.3 秒/);
  assert.match(logs.at(-1), /保持打开的时间到了，自动关闭浏览器/);

  // 用户在控制台点了“结束运行”：不等满时间就收工。
  logs.length = 0;
  const quick = Date.now();
  assert.equal(await holdBrowserOpen({context, shouldStop: () => true, log, seconds: 30, hint: '只读检查完成'}), true);
  assert.ok(Date.now() - quick < 1000, '停止信号一出现就返回');
  assert.match(logs.at(-1), /收到结束请求，关闭浏览器/);
});

test('run-state：能从控制台输出里认出“本次结果”那行', () => {
  const payload = {result: 'prepared', project: '一层健身房', times: ['20:00-21:00'], holdSeconds: 600, hint: '表单已填好（选场 + 勾须知），还没有提交', entries: [{time: '20:00-21:00', status: 'prepared', court: '41'}]};
  const parsed = parseResultLine(`[12.34s] 本次结果 ${JSON.stringify(payload)}`);
  assert.equal(parsed.result, 'prepared');
  assert.equal(parsed.entries[0].court, '41');
  assert.equal(parsed.holdSeconds, 600);
  assert.deepEqual(parseResultLine('[3s] 本次结果'), {});
  assert.equal(parseResultLine('[3s] 本次结果 {坏 JSON}'), null);
  assert.equal(parseResultLine('[3s] 任务开始 {"project":"一层健身房"}'), null);
  assert.equal(parseResultLine('界面启动：node reserve.mjs --project gym'), null);
});

test('run-state：运行锁独占，占用时给出锁里原来的内容', async t => {
  const root = await tempRoot();
  t.after(() => rm(root, {recursive: true, force: true}));
  const lockPath = path.join(root, '.run-lock');

  // 锁里记的是还活着的进程（拿自己这个进程当例子）：必须拒绝，并把锁里原来的内容带出来。
  const lock = await acquireRunLock(lockPath, {pid: process.pid, project: 'gym', times: ['20:00-21:00']});
  assert.deepEqual(JSON.parse(await readFile(lockPath, 'utf8')).pid, process.pid);
  await assert.rejects(() => acquireRunLock(lockPath, {pid: 1}), error => {
    assert.equal(error.code, 'RUN_LOCKED');
    assert.match(error.message, /已有运行锁，拒绝重复预约/);
    assert.match(error.lockContents, new RegExp(`"pid":${process.pid}`));
    assert.equal(error.lockPid, process.pid);
    assert.equal(error.holderAlive, true);
    return true;
  });

  // 上一轮结束时会关掉并删掉锁；这里照着做，确认之后能重新拿到。
  await lock.close();
  await unlink(lockPath);
  const again = await acquireRunLock(lockPath, {pid: 7});
  await again.close();
});

test('run-state：锁里的进程已经不在时，残留锁会被接管（不用手删 .run-lock）', async t => {
  const root = await tempRoot();
  t.after(() => rm(root, {recursive: true, force: true}));
  const lockPath = path.join(root, '.run-lock');
  // 造一把“上次被强杀留下的”锁：pid 取一个几乎不可能存在的值。
  await writeFile(lockPath, JSON.stringify({pid: 999999, project: 'gym', times: ['20:00-21:00']}));
  const lock = await acquireRunLock(lockPath, {pid: process.pid, project: 'gym'});
  assert.deepEqual(JSON.parse(await readFile(lockPath, 'utf8')).pid, process.pid);
  await lock.close();
  await unlink(lockPath);
});
