/** 本地识别服务的启停管理：脚本自己拉起 Python 服务，结束后关掉。 */
import {spawn} from 'node:child_process';
import {mkdir, open} from 'node:fs/promises';
import path from 'node:path';

/** 去掉尾斜杠：`http://127.0.0.1:18775/` + `/health` 会拼成 `//health`，而服务端只认 `/health`。 */
function trimEndpoint(value) {
  return String(value || '').replace(/\/+$/, '');
}

/** 识别服务自检：服务在跑就返回 /health 的内容（带 slider/text 能力位），否则 null。 */
export async function isHealthy(endpoint, timeoutMs = 900) {
  try {
    const response = await fetch(`${trimEndpoint(endpoint)}/health`, {signal: AbortSignal.timeout(timeoutMs)});
    if (!response.ok) return null;
    const body = await response.json().catch(() => null);
    return body?.ok === true ? body : null;
  } catch {
    return null;
  }
}

/**
 * 结束识别服务进程。Windows 上 python 可能被外层（沙箱/包装器）再包一层，
 * 只 kill 直接子进程会留下孤儿占着端口，所以优先 taskkill /T 结束整棵树。
 */
async function killTree(child) {
  if (!child?.pid) return;
  if (process.platform === 'win32') {
    try {
      await new Promise(resolve => {
        const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {stdio: 'ignore', windowsHide: true});
        killer.once('exit', resolve);
        killer.once('error', resolve);
      });
    } catch {
      // 受限环境里 spawn 会同步抛 EPERM，交给下面的 child.kill() 兜底。
    }
  }
  try { child.kill(); } catch {}
}

/**
 * 保证识别服务在运行：已在跑就直接用，否则拉起 Python 进程并等它自检通过。
 * 返回 {status, stop(), textSolver, message}；status 为 already-running / started / failed。
 * textSolver=false 表示服务在跑但没配外部识别目录：滑块照常自动，文字点选只能人工。
 */
export async function ensureSolver({endpoint, scriptPath, python = 'python', logDir = path.join(process.cwd(), 'logs'), waitMs = 30000, log = () => {}}) {
  endpoint = trimEndpoint(endpoint);
  const running = await isHealthy(endpoint);
  if (running) {
    await log('识别服务已在运行，本轮复用它（结束时不会关掉它）', {endpoint});
    return {status: 'already-running', endpoint, textSolver: running.text !== false, stop: async () => {}};
  }
  const port = String(new URL(endpoint).port || 80);
  const logPath = path.join(logDir, 'captcha-solver.log');
  await mkdir(logDir, {recursive: true});
  const fd = await open(logPath, 'a');
  let child;
  try {
    child = spawn(python, ['-B', scriptPath, '--port', port], {
      stdio: ['ignore', fd.fd, fd.fd], windowsHide: true
    });
  } catch (error) {
    // 受限环境（沙箱）里 spawn 会**同步**抛 EPERM；python 不存在也可能在这里失败。
    // 以前这里直接崩，于是「识别服务不可用 → 转人工」那条路永远走不到。
    await fd.close().catch(() => {});
    return {
      status: 'failed', endpoint, stop: async () => {},
      message: `识别服务启动失败（无法执行 ${python}：${error.message}），详见 ${logPath}`
    };
  }
  let exited = null;
  let spawnError = null;
  let health = null;
  child.once('exit', code => { exited = code; });
  // 没有 'error' 监听时 EventEmitter 会把错误抛成未捕获异常，同样会跳过“转人工”。
  child.once('error', error => { spawnError = error; });
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    if (exited !== null || spawnError) break;
    health = await isHealthy(endpoint);
    if (health) break;
    await new Promise(resolve => setTimeout(resolve, 600));
  }
  await fd.close().catch(() => {});
  if (!health) {
    await killTree(child);
    return {
      status: 'failed', endpoint, textSolver: false, stop: async () => {},
      message: spawnError
        ? `识别服务启动失败（${spawnError.message}），详见 ${logPath}`
        : (exited !== null
          ? `识别服务启动失败（退出码 ${exited}），详见 ${logPath}`
          : `识别服务 ${waitMs / 1000} 秒内未就绪，详见 ${logPath}`)
    };
  }
  await log('识别服务已启动', {endpoint, python});
  if (health.text === false) {
    await log('识别服务没配外部识别目录：文字点选转人工，滑块照常自动', {endpoint});
  }
  // 结束也用 killTree：Windows 上 python 可能被再包一层，只 kill 直接子进程会留孤儿占着 18775。
  return {status: 'started', endpoint, textSolver: health.text !== false, stop: async () => { await killTree(child); }};
}
