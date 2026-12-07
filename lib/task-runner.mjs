/**
 * 多任务并发的编排与汇总：一次运行可以带多个任务（`--task` 可重复写），
 * 它们共用同一个浏览器上下文与识别服务，各自占一个标签页，同时开抢。
 *
 * 两条约定：
 * ① 一个任务的异常只落在它自己的结果里，不打断别的任务（Promise.allSettled）。
 * ② 整体结论与单任务时的口径一致：全中 success、中一部分 partial、全满 fully_booked、
 *    有任务报错 error、重试用尽没约上 book_failed、提交了但没核验完 needs_manual
 *    （后四种都会让退出码为 1，但其它任务的订单照常保留）。
 *
 * 依据：2026-11-29 现场演练——同一账号、同一浏览器、两个标签页同时提交，
 * 站点两个订单都接受（乒乓球 D261129002085 / 一层健身房 D261129002087）。
 */

/**
 * 并发跑每个任务。`runOne(task, index)` 返回 `{results: [...]}`（每个时段一条），抛错即该任务失败。
 * 返回的 `task` 就是传进来的那个对象本身（调用方可以按 index 自己配数据）。
 * @returns `[{task, results, error}]`，顺序与传入一致。
 */
export async function runTasksConcurrently(tasks, runOne) {
  const settled = await Promise.allSettled(tasks.map((task, index) => runOne(task, index)));
  return tasks.map((task, index) => {
    const outcome = settled[index];
    if (outcome.status === 'fulfilled') {
      const value = outcome.value ?? {};
      return {task, results: Array.isArray(value.results) ? value.results : [], error: null};
    }
    const reason = outcome.reason;
    return {task, results: [], error: reason?.message || String(reason)};
  });
}

/** 把各任务的结果摊平成一条条时段记录，并给出整体结论。 */
export function summarizeTaskResults(taskResults, {dryRun = false, prepareOnly = false} = {}) {
  const entries = [];
  const failures = [];
  for (const item of taskResults) {
    if (item.error) failures.push({project: item.task.project, message: item.error});
    for (const result of item.results) {
      entries.push({
        project: item.task.project, time: result.time, status: result.status,
        court: result.court || null, message: result.message || null, tradeNo: result.tradeNo || null
      });
    }
  }
  const successes = entries.filter(entry => ['success', 'already_booked'].includes(entry.status));
  /** 重试用尽仍没约上（含被站点按“时段级”拒掉）：这是失败，不能算“完成”。 */
  const missed = entries.filter(entry => ['not_booked', 'rejected'].includes(entry.status));
  /** 已经点过提交、但订单没核验完（可能建了单没付钱）：必须交给人，且绝不再重试提交。 */
  const manual = entries.filter(entry => entry.status === 'needs_manual');
  const totalSlots = taskResults.reduce((sum, item) => sum + item.task.times.length, 0);
  let result;
  if (failures.length) result = 'error';
  else if (dryRun) result = 'dry_run';
  else if (prepareOnly) result = 'prepared';
  else if (manual.length) result = 'needs_manual';
  else if (missed.length) result = successes.length ? 'partial' : 'book_failed';
  else if (successes.length) result = successes.length === totalSlots ? 'success' : 'partial';
  else if (entries.length && entries.every(entry => ['fully_booked', 'unavailable'].includes(entry.status))) result = 'fully_booked';
  else result = 'no_booking';
  /**
   * 退出码口径：只读/准备模式永远不算失败；
   * 其余只要“有任务报错 / 有单要人工核对 / 重试用尽没约上”，就让进程退出码为 1，
   * 控制台徽章才不会把“没抢到”渲染成绿色的“已完成”。
   */
  const shouldExitNonZero = !dryRun && !prepareOnly && (failures.length > 0 || manual.length > 0 || missed.length > 0);
  return {result, entries, failures, successes, missed, manual, totalSlots, shouldExitNonZero};
}

/** 每个任务在上报里长什么样：控制台据此一行一个任务地显示，不用再去查项目表。 */
export function describeTaskResults(tasks, taskResults) {
  return tasks.map((task, index) => {
    const item = taskResults[index] ?? {results: [], error: null};
    return {
      项目: task.label ?? task.project, projectKey: task.project, times: task.times,
      结果: item.results.map(result => ({
        time: result.time, status: result.status, court: result.court || null,
        message: result.message || null, tradeNo: result.tradeNo || null
      })),
      错误: item.error
    };
  });
}
