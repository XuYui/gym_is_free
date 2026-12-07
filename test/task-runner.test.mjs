// 多任务并发的编排层：不碰浏览器、不碰站点，只验“并发起来”“失败不扩散”“结论怎么算”。
import assert from 'node:assert/strict';
import test from 'node:test';
import {runTasksConcurrently, summarizeTaskResults, describeTaskResults} from '../lib/task-runner.mjs';

const task = (project, times = ['20:00-21:00']) => ({project, times, label: project});

test('task-runner：两个任务真的同时在跑，结果按传入顺序回来', async () => {
  const started = [];
  const gates = [];
  const tasks = [task('gym'), task('pingpong')];
  const running = runTasksConcurrently(tasks, async item => {
    started.push(item.project);
    await new Promise(resolve => gates.push(resolve));
    return {results: [{time: item.times[0], status: 'success', court: '1号'}]};
  });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(started, ['gym', 'pingpong'], '两个任务都进了各自的链路才叫并发');
  gates.forEach(resolve => resolve());
  const settled = await running;
  assert.deepEqual(settled.map(item => item.task.project), ['gym', 'pingpong']);
  assert.equal(settled[0].error, null);
  assert.equal(settled[1].results[0].status, 'success');
});

test('task-runner：一个任务失败不打断另一个，订单照常留在结果里', async () => {
  const settled = await runTasksConcurrently([task('gym'), task('pingpong')], async item => {
    if (item.project === 'gym') throw new Error('验证码没答上来');
    return {results: [{time: item.times[0], status: 'success', court: '1号', tradeNo: 'D261129002085'}]};
  });
  assert.equal(settled[0].error, '验证码没答上来');
  assert.deepEqual(settled[0].results, []);
  assert.equal(settled[1].error, null);
  assert.equal(settled[1].results[0].tradeNo, 'D261129002085');
});

test('task-runner：抛出来的不是 Error 也不会拖垮整轮', async () => {
  const settled = await runTasksConcurrently([task('gym')], async () => { throw '字符串错误'; });
  assert.equal(settled[0].error, '字符串错误');
});

test('task-runner：runOne 拿到原任务对象与下标，返回的 task 也是同一个引用', async () => {
  const tasks = [task('gym'), task('pingpong')];
  const seen = [];
  const settled = await runTasksConcurrently(tasks, async (item, index) => {
    seen.push([item, index]);
    return {results: []};
  });
  assert.deepEqual(seen.map(entry => entry[1]), [0, 1], 'runOne 要能按下标取到自己的运行数据');
  assert.equal(seen[0][0], tasks[0]);
  // 汇总层要读 task.project / task.times，这里必须是原对象（曾经错传过包装对象，直接把收尾打崩）。
  assert.equal(settled[0].task, tasks[0]);
  assert.deepEqual(settled[1].task.times, ['20:00-21:00']);
  assert.equal(summarizeTaskResults(settled).totalSlots, 2);
});

test('task-runner：整体结论与单任务口径一致，有任务报错就是 error', () => {
  const two = [{task: task('gym', ['20:00-21:00', '21:00-22:00']), results: [
    {time: '20:00-21:00', status: 'success', court: '健身房'},
    {time: '21:00-22:00', status: 'fully_booked'}
  ], error: null}];
  const partial = summarizeTaskResults(two);
  assert.equal(partial.result, 'partial');
  assert.equal(partial.entries.length, 2);
  assert.equal(partial.successes.length, 1);
  assert.equal(partial.totalSlots, 2);

  const one = [{task: task('gym'), results: [{time: '20:00-21:00', status: 'success'}], error: null}];
  assert.equal(summarizeTaskResults(one).result, 'success');
  assert.equal(summarizeTaskResults([{task: task('gym'), results: [{time: '20:00-21:00', status: 'already_booked'}], error: null}]).result, 'success');
  assert.equal(summarizeTaskResults([{task: task('gym'), results: [{time: '20:00-21:00', status: 'fully_booked'}], error: null}]).result, 'fully_booked');
  assert.equal(summarizeTaskResults([{task: task('gym'), results: [{time: '20:00-21:00', status: 'no_booking'}], error: null}]).result, 'no_booking');
  assert.equal(summarizeTaskResults(one, {dryRun: true}).result, 'dry_run');
  assert.equal(summarizeTaskResults(one, {prepareOnly: true}).result, 'prepared');

  const failed = summarizeTaskResults([{task: task('gym'), results: [], error: '炸了'}]);
  assert.equal(failed.result, 'error', '一个任务报错，整体就是 error');
  assert.deepEqual(failed.failures, [{project: 'gym', message: '炸了'}]);
});

test('task-runner：重试用尽仍没约上时是 book_failed，并且退出码按失败算', () => {
  const missed = summarizeTaskResults([{task: task('gym'), results: [{time: '20:00-21:00', status: 'not_booked', message: '当前选中日期不是12月1日'}], error: null}]);
  assert.equal(missed.result, 'book_failed');
  assert.equal(missed.missed.length, 1);
  assert.equal(missed.shouldExitNonZero, true, '没约上是失败，退出码要非 0，别让控制台显示“已完成”');

  // 混合：抢到一个、另一个重试用尽 → partial，但仍按失败退出。
  const mixed = summarizeTaskResults([{task: task('gym', ['20:00-21:00', '21:00-22:00']), results: [
    {time: '20:00-21:00', status: 'success'},
    {time: '21:00-22:00', status: 'not_booked'}
  ], error: null}]);
  assert.equal(mixed.result, 'partial');
  assert.equal(mixed.shouldExitNonZero, true);

  // 站点静态拒绝（rejected）同样算“没约上”。
  const rejected = summarizeTaskResults([{task: task('gym'), results: [{time: '20:00-21:00', status: 'rejected'}], error: null}]);
  assert.equal(rejected.result, 'book_failed');
  assert.equal(rejected.shouldExitNonZero, true);
});

test('task-runner：提交后需要人工核对是 needs_manual，退出码非 0，但不算“任务报错”', () => {
  const summary = summarizeTaskResults([{task: task('gym'), results: [{time: '20:00-21:00', status: 'needs_manual', court: '健身房', message: '提交之后出错'}], error: null}]);
  assert.equal(summary.result, 'needs_manual');
  assert.equal(summary.manual.length, 1);
  assert.equal(summary.failures.length, 0, '这不是任务崩了，是有一笔要人去核');
  assert.equal(summary.shouldExitNonZero, true);

  // 只读检查/只填不提交本来就不该按失败退出。
  const dry = summarizeTaskResults([{task: task('gym'), results: [{time: '20:00-21:00', status: 'not_booked'}], error: null}], {dryRun: true});
  assert.equal(dry.result, 'dry_run');
  assert.equal(dry.shouldExitNonZero, false);
  const prepared = summarizeTaskResults([{task: task('gym'), results: [{time: '20:00-21:00', status: 'needs_manual'}], error: null}], {prepareOnly: true});
  assert.equal(prepared.shouldExitNonZero, false);
});

test('task-runner：上报里一个任务一条，带项目名与每个时段的结果', () => {
  const tasks = [task('gym'), task('treadmill', ['20:00-20:30'])];
  const described = describeTaskResults(tasks, [
    {task: tasks[0], results: [{time: '20:00-21:00', status: 'success', court: '健身房', tradeNo: 'D1'}], error: null},
    {task: tasks[1], results: [], error: '被抢光了'}
  ]);
  assert.deepEqual(described[0], {
    项目: 'gym', projectKey: 'gym', times: ['20:00-21:00'],
    结果: [{time: '20:00-21:00', status: 'success', court: '健身房', message: null, tradeNo: 'D1'}],
    错误: null
  });
  assert.equal(described[1].错误, '被抢光了');
  assert.deepEqual(described[1].结果, []);
});
