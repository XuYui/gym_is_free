/**
 * 一次运行的状态面：运行锁、日志、断点记录、停止信号。
 * 与站点和浏览器都无关，给一个临时 root 就能单独测。
 * 内容由 reserve.mjs 顶层的同名部分原样搬来：日志格式、断点文件命名、锁的语义都没改。
 */
import {mkdir, open, readFile, unlink, writeFile, appendFile} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import path from 'node:path';
import {shanghaiDate} from './task.mjs';

/** 断点文件：logs/task-<日期>-<项目>-<时段>.json（时段里的冒号去掉）。 */
export function attemptPathFor(logDir, task) {
  return path.join(logDir, `task-${task.date}-${task.project}-${task.time.replaceAll(':', '')}.json`);
}

/** 本地记录里的阶段，只用于日志里说明上次做到哪一步。 */
export function safePhase(record) {
  try { return JSON.parse(record)?.phase || '-'; } catch { return '-'; }
}

/**
 * 抢运行锁（wx 独占创建）。同目录已有锁时抛出带 RUN_LOCKED 标记的错误，
 * 由调用方决定怎么提示——原来的 console.error 与 exit(2) 语义保留在 reserve.mjs。
 *
 * 锁里记了 pid：如果那个进程已经不在（上次被强杀、控制台被 Ctrl+C 掉），
 * 这把锁就是残留，直接接管并说清楚——否则用户只能去手删 .run-lock，
 * 而手删时若进程其实还活着，就变成两个进程抢同一份浏览器配置。
 */
export async function acquireRunLock(lockPath, payload) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const lock = await open(lockPath, 'wx');
      try {
        await lock.writeFile(JSON.stringify(payload));
      } catch (error) {
        // 写不进去就别留一个 0 字节的锁在那儿。
        await lock.close().catch(() => {});
        await unlink(lockPath).catch(() => {});
        throw error;
      }
      return lock;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (attempt === 1) break;
      const contents = await readFile(lockPath, 'utf8').catch(() => '');
      let holder = null;
      try { holder = JSON.parse(contents); } catch {}
      if (Number.isInteger(holder?.pid) && !isProcessAlive(holder.pid)) {
        // 残留锁：写出它的人已经不在了，接管。
        await unlink(lockPath).catch(() => {});
        continue;
      }
      const busy = new Error('已有运行锁，拒绝重复预约。若上次被强制关闭，请确认没有脚本在运行，再检查并移除 .run-lock。');
      busy.code = 'RUN_LOCKED';
      busy.lockContents = contents || '无法读取运行锁';
      busy.lockPid = Number.isInteger(holder?.pid) ? holder.pid : null;
      busy.holderAlive = busy.lockPid === null ? null : isProcessAlive(busy.lockPid);
      throw busy;
    }
  }
  const busy = new Error('已有运行锁，拒绝重复预约。');
  busy.code = 'RUN_LOCKED';
  busy.lockContents = await readFile(lockPath, 'utf8').catch(() => '无法读取运行锁');
  throw busy;
}

/** 这个 pid 还在不在（pid 探活：信号 0 不发信号，只做权限与存在性检查）。 */
function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM：进程存在但不归我们管；ESRCH：真的没了。
    return error.code === 'EPERM';
  }
}

/**
 * 收尾时把浏览器窗口留给用户：只读检查和“只填不提交”都需要它——
 * 结论已经出来了，可页面还得让人自己看一眼、甚至自己点提交，这时不能立刻关窗口。
 * 期间每 250ms 看一眼停止信号：控制台点“结束运行”或按 Ctrl+C 就提前收工。
 */
export async function holdBrowserOpen({context, shouldStop, log, seconds, hint}) {
  if (!context || !(seconds > 0)) return false;
  const readable = seconds >= 60 ? `${Math.round(seconds / 60)} 分钟` : `${seconds} 秒`;
  await log(`${hint}；浏览器保持打开 ${readable}，这期间不会重复提交或支付，完成后在控制台点“结束运行”（或按 Ctrl+C）`, {holdOpenSeconds: seconds});
  try { await context.pages()[0]?.bringToFront?.(); } catch { /* 用户可能已经把窗口关掉了 */ }
  const until = Date.now() + seconds * 1000;
  while (Date.now() < until) {
    if (shouldStop()) {
      await log('收到结束请求，关闭浏览器');
      return true;
    }
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  await log('保持打开的时间到了，自动关闭浏览器', {holdOpenSeconds: seconds});
  return true;
}

/** 从控制台输出里认出 `[12.3s] 本次结果 {...}` 这条结论行，供控制台显示结果卡片。 */
export function parseResultLine(text) {
  const match = /^\[[\d.]+s\]\s*本次结果(?:\s+(\{[\s\S]*\}))?\s*$/.exec(String(text).trim());
  if (!match) return null;
  if (!match[1]) return {};
  try { return JSON.parse(match[1]); } catch { return null; }
}

/**
 * 建一次运行的状态。日志目录先建好（原 reserve.mjs 顶层 await mkdir 的位置），
 * 然后对外给出写日志、记断点、判断是否该停的能力。
 */
export async function createRunState({root, stopFile = null, logDir = path.join(root, 'logs')}) {
  await mkdir(logDir, {recursive: true});
  const started = performance.now();
  let interrupted = false;
  const shouldStop = () => interrupted || (stopFile !== null && existsSync(stopFile));
  function assertActive() { if (shouldStop()) throw new Error('任务已被用户停止'); }
  function checkpoint(task, phase, extra = {}) {
    return writeFile(attemptPathFor(logDir, task), JSON.stringify({task, phase, updatedAt: new Date().toISOString(), ...extra}, null, 2));
  }
  async function priorRecord(task) {
    try { return await readFile(attemptPathFor(logDir, task), 'utf8'); }
    catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
  }
  async function log(event, details = {}) {
    const row = {at: new Date().toISOString(), elapsedSeconds: +((performance.now() - started) / 1000).toFixed(2), event, ...details};
    console.log(`[${row.elapsedSeconds}s] ${event}${Object.keys(details).length ? ' ' + JSON.stringify(details) : ''}`);
    await appendFile(path.join(logDir, `${shanghaiDate()}.jsonl`), JSON.stringify(row) + '\n');
  }
  return {
    started, logDir, log, shouldStop, assertActive, checkpoint, priorRecord,
    /** 用户中断（Ctrl+C / 停止按钮）时把状态标成该停。 */
    interrupt: () => { interrupted = true; }
  };
}
