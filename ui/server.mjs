// 极简控制台：在浏览器里点几下，就能定时、多时段地预约，不用记命令行参数。
// 只绑定 127.0.0.1，仅本机可访问；/api/* 会校验 Host 与 Origin（见 originAllowed），
// 避免别的网页借道发起真实预约（跨站简单请求没有预检，光靠 content-type 拦不住）。
import {createServer} from 'node:http';
import {readFile, unlink, writeFile} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {spawn} from 'node:child_process';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {PROJECTS, slotMinutesOf, slotWindowOf} from '../lib/task.mjs';
import {localBrowser, localCompanion, saveLocalConfig} from '../lib/local-config.mjs';
import {MAX_TASKS} from '../lib/cli.mjs';
import {parseResultLine} from '../lib/run-state.mjs';
import {parseStartRequest} from './start-args.mjs';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const {values: options} = parseArgs({options: {
  port: {type: 'string', default: process.env.UI_PORT || '18776'}
}});
const requestedPort = Number(options.port);
if (!Number.isInteger(requestedPort) || requestedPort < 1024 || requestedPort > 65535) throw new Error('端口须为1024到65535之间的整数');
// 默认端口被占用时往后找（最多 10 个）；显式 --port / UI_PORT 时保持报错，
// 免得你以为控制台还停在指定的端口上。
const explicitPort = process.argv.some(arg => arg === '--port' || arg.startsWith('--port=')) || Boolean(process.env.UI_PORT);
const PORT_TRIES = 10;
const hostsFor = value => [`127.0.0.1:${value}`, `localhost:${value}`, `[::1]:${value}`];
let port = requestedPort;
let allowedHosts = hostsFor(port);
let allowedOrigins = hostsFor(port).map(host => `http://${host}`);
const stopFile = path.join(root, 'ui', '.stop');

/**
 * 只接受来自本机这个页面的请求：
 * - Host 必须是 127.0.0.1/localhost/<port>：防 DNS rebinding（rebinding 后攻击方会变成“同源”）。
 * - 带 Origin 时必须与之一致：跨站 fetch/form 都会带 Origin，这里挡下来。
 * 没有 Origin 的请求（curl、脚本、健康检查）交给 Host 那一条兜。
 */
function originAllowed(request) {
  if (!allowedHosts.includes(String(request.headers.host || ''))) return false;
  const origin = request.headers.origin;
  if (origin === undefined) return true;
  return allowedOrigins.includes(origin);
}

const state = {
  child: null,
  starting: false,
  params: null,
  startedAt: null,
  exitCode: null,
  lines: [],
  summary: null,
  nextId: 1,
  childExitAt: null
};

/** 子进程输出可能被内核按 chunk 切开：每个流留一段“半行”，下一次拼起来再切。 */
const pending = {stdout: '', stderr: ''};

function record(text, stream = 'system') {
  const raw = String(text);
  // 我们自己拼的整行直接切；子进程的 chunk 先与残留的半行拼接。
  const pieces = stream === 'system' ? raw.split(/\r?\n/) : (pending[stream] + raw).split(/\r?\n/);
  if (stream !== 'system') pending[stream] = pieces.pop() ?? '';
  for (const piece of pieces) {
    if (!piece.trim()) continue;
    state.lines.push({id: state.nextId++, stream, text: piece});
    // 脚本收尾会在 stdout 打一条 `本次结果 {...}`，抓出来供页面显示结论卡片，免得人自己翻日志。
    // 只认子进程 stdout：界面回显（system）里也带着用户可控参数，不能被伪造成“预约成功”。
    const parsed = stream === 'stdout' ? parseResultLine(piece) : null;
    if (parsed) state.summary = {...parsed, capturedAt: new Date().toISOString()};
  }
  // 日志只保留最近 3000 行，够看完整一次运行又不至于把内存撑爆。
  if (state.lines.length > 3000) state.lines.splice(0, state.lines.length - 3000);
}

/** 启动一个预约子进程。`starting` 是同步占位：两次点击/两个并发请求不能同时走进来。 */
async function startRun(body) {
  if (state.child || state.starting) throw new Error('已有任务在运行，请先停止或等它结束');
  state.starting = true;
  try {
    return await launchRun(body);
  } finally {
    state.starting = false;
  }
}

async function launchRun(body) {
  // 参数拼装（单任务/多任务、每个任务的放场时刻）都在 start-args.mjs 里，纯逻辑、可单测
  const {args, params} = parseStartRequest(body, {stopFile, browser: localBrowser() || 'chrome'});
  // 在控制台里填过的同伴姓名记进本机 config.local.json（不进版本库），下次自动带出。
  const companion = String(body?.companion || '').trim();
  if (companion) saveLocalConfig({companion});
  if (existsSync(stopFile)) await unlink(stopFile);
  state.lines = [];
  pending.stdout = '';
  pending.stderr = '';
  state.summary = null;
  state.nextId = 1;
  state.exitCode = null;
  state.childExitAt = null;
  state.startedAt = new Date().toISOString();
  state.params = params;
  record(`界面启动：node reserve.mjs ${args.join(' ')}`);
  let child;
  try {
    child = spawn(process.execPath, [path.join(root, 'reserve.mjs'), ...args], {
      cwd: root, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: false
    });
  } catch (error) {
    // 被系统或沙箱拒绝创建进程时 spawn 会同步抛错，给一句能看懂的话，别让界面只剩“开始”没反应。
    state.startedAt = null;
    state.params = null;
    record(`无法启动 node 进程：${error.message}。请在普通命令行窗口里运行 npm run ui（不要在被限制的沙箱里运行）。`, 'stderr');
    throw new Error(`无法启动 node 进程：${error.message}`);
  }
  state.child = child;
  child.stdout.on('data', chunk => record(chunk, 'stdout'));
  child.stderr.on('data', chunk => record(chunk, 'stderr'));
  child.on('exit', code => {
    state.exitCode = code === null ? -1 : code;
    state.childExitAt = new Date().toISOString();
    state.child = null;
    record(`进程结束，退出码 ${state.exitCode}${code === 0 ? '' : '（可看上面的日志定位原因）'}`);
  });
  child.on('error', error => {
    state.child = null;
    record(`无法启动进程：${error.message}`, 'stderr');
  });
  return {started: true};
}

async function stopRun() {
  if (!state.child) return {stopped: false, reason: '没有正在运行的任务'};
  record('界面请求停止：已写停止标记，脚本会在下一个检查点退出（不会继续提交或支付）');
  await writeFile(stopFile, new Date().toISOString());
  return {stopped: true};
}

const html = async () => readFile(path.join(root, 'ui', 'index.html'), 'utf8');

function json(response, code, payload) {
  const body = JSON.stringify(payload);
  response.writeHead(code, {'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store'});
  response.end(body);
}

async function readBody(request) {
  let raw = '';
  for await (const chunk of request) {
    raw += chunk;
    if (raw.length > 64 * 1024) throw new Error('请求体过大');
  }
  if (!raw) return {};
  try { return JSON.parse(raw); } catch { throw new Error('请求体不是合法 JSON'); }
}

const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url, `http://127.0.0.1:${port}`);
    const isApi = url.pathname.startsWith('/api/');
    // 接口一律先过 Host/Origin：别的网页借道（跨站 fetch/form）与 DNS rebinding 都挡在这里。
    if (isApi && !originAllowed(request)) {
      return json(response, 403, {error: '拒绝来自其它站点或其它主机的请求'});
    }
    if (request.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      const page = await html();
      response.writeHead(200, {'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store'});
      response.end(page);
      return;
    }
    if (request.method === 'GET' && url.pathname === '/api/state') {
      return json(response, 200, {
        running: !!state.child, starting: state.starting, startedAt: state.startedAt, params: state.params,
        exitCode: state.exitCode, childExitAt: state.childExitAt, lastId: state.nextId - 1,
        summary: state.summary,
        projects: Object.fromEntries(Object.entries(PROJECTS).map(([key, value]) => [key, value.projectLabel])),
        slotMinutes: Object.fromEntries(Object.keys(PROJECTS).map(key => [key, slotMinutesOf(key)])),
        slotWindows: Object.fromEntries(Object.keys(PROJECTS).map(key => [key, slotWindowOf(key)])),
        companionProjects: Object.entries(PROJECTS).filter(([, value]) => value.requiresCompanion).map(([key]) => key),
        companionDefault: localCompanion(),
        maxTasks: MAX_TASKS
      });
    }
    if (request.method === 'GET' && url.pathname === '/api/logs') {
      const after = Number(url.searchParams.get('after') || 0);
      return json(response, 200, {lines: state.lines.filter(line => line.id > after), lastId: state.nextId - 1});
    }
    if (request.method === 'POST' && url.pathname === '/api/start') {
      // 只收 JSON：跨站表单（text/plain、无预检）连解析都不给机会。
      if (!String(request.headers['content-type'] || '').includes('application/json')) {
        return json(response, 415, {error: '请用 application/json 提交'});
      }
      const body = await readBody(request);
      return json(response, 200, await startRun(body));
    }
    if (request.method === 'POST' && url.pathname === '/api/stop') {
      return json(response, 200, await stopRun());
    }
    if (request.method === 'GET' && url.pathname === '/api/health') return json(response, 200, {ok: true});
    json(response, 404, {error: '没有这个接口'});
  } catch (error) {
    json(response, 400, {error: error.message});
  }
});

let portTries = 0;
server.on('error', error => {
  if (!explicitPort && error?.code === 'EADDRINUSE' && portTries < PORT_TRIES) {
    portTries += 1;
    console.log(`端口 ${port} 被占用，改用 ${port + 1}`);
    port += 1;
    allowedHosts = hostsFor(port);
    allowedOrigins = hostsFor(port).map(host => `http://${host}`);
    server.listen(port, '127.0.0.1');
    return;
  }
  console.error(`控制台起不来：${error?.message || error}`);
  process.exit(1);
});
server.listen(port, '127.0.0.1', () => {
  console.log(`控制台已启动：http://127.0.0.1:${port}`);
  console.log('在这个页面里选择项目、时段和时间点“开始”；弹出的 Chrome 窗口用来登录。');
  console.log('任务运行期间请保持这个窗口开着（关掉它可能连带结束正在跑的预约）；要提前收尾就在页面上点“停止”，或按 Ctrl+C。');
});
// Ctrl+C 退出前先把正在跑的预约收干净：写停止标记让它自己收尾（关浏览器、放锁），
// 最多等 8 秒；再不走才强杀。否则会留下 .run-lock 和一个还占着浏览器配置的进程。
process.on('SIGINT', async () => {
  const child = state.child;
  if (child) {
    record('收到 Ctrl+C：已写停止标记，等脚本自己收尾（最多 8 秒）');
    await writeFile(stopFile, new Date().toISOString()).catch(() => {});
    await new Promise(resolve => {
      const timer = setTimeout(() => {
        try { child.kill(); } catch {}
        resolve();
      }, 8000);
      child.once('exit', () => { clearTimeout(timer); resolve(); });
    });
  }
  server.close();
  process.exit(0);
});
