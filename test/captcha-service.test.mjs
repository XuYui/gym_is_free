// 识别服务端到端：真实启动 Python 服务，用已标注的样本核对"识别结果 = 提示字且点落在正确字形框内"。
// 需要本机有 python + ddddocr（captcha_bridge\vendor）；服务起不来时只打印跳过，不判失败。
import assert from 'node:assert/strict';
import test from 'node:test';
import {existsSync} from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import {createServer} from 'node:http';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {askSolver} from '../lib/captcha.mjs';
import {ensureSolver} from '../lib/captcha-service.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const samplesDir = path.join(root, 'captcha_bridge', 'samples');
const TOLERANCE = 14; // 允许的坐标偏差（像素），与 eval_samples.py 一致

// 样本目录已被 .gitignore 忽略：新克隆的仓库里没有标注清单，这时只跳过样本核对，不判失败。
const manifestPath = path.join(samplesDir, 'manifest.json');
const manifest = existsSync(manifestPath) ? JSON.parse(await fs.readFile(manifestPath, 'utf8')) : null;
if (!manifest) console.log('跳过识别服务样本核对：本机没有 captcha_bridge\\samples（已 ignore，见 README）。');
const solver = await ensureSolver({
  endpoint: 'http://127.0.0.1:18798',
  scriptPath: path.join(root, 'captcha_bridge', 'solve_server.py'),
  python: process.env.CAPTCHA_PYTHON || 'python',
  log: async () => {}
});

try {
  if (solver.status === 'failed') {
    console.log(`跳过识别服务测试：${solver.message}（需要 python + captcha_bridge\\vendor\\ddddocr）`);
  } else if (!manifest || solver.textSolver === false) {
    // 没有样本就没有标注框可比；服务在跑但没有文字点选能力（没配外部识别目录）时也跳过，下面两条不依赖样本的用例照旧跑。
    if (!manifest) console.log('跳过识别服务样本核对：本机没有 captcha_bridge\\samples（已 ignore，见 README）。');
    else console.log('跳过识别服务样本核对：服务在跑，但没配文字点选需要的外部识别目录。');
  } else {
    let checked = 0;
    for (const [file, entry] of Object.entries(manifest)) {
      const words = [...entry.prompt];
      const image = (await fs.readFile(path.join(samplesDir, file))).toString('base64');
      const answer = await askSolver(solver.endpoint ?? 'http://127.0.0.1:18798', {image, words, timeoutMs: 60000});
      assert.equal(answer.ok, true, `${file} 识别未通过：${answer.reason}`);
      assert.equal(answer.points.length, words.length, `${file} 点数与提示字数量不一致`);
      words.forEach((word, index) => {
        const box = entry.glyphs[word];
        assert.ok(box, `${file} 缺少 ${word} 的标注框`);
        const point = answer.points[index];
        const [x1, y1, x2, y2] = box;
        assert.ok(
          point.x_rel >= x1 - TOLERANCE && point.x_rel <= x2 + TOLERANCE &&
          point.y_rel >= y1 - TOLERANCE && point.y_rel <= y2 + TOLERANCE,
          `${file} 第 ${index + 1} 个点 ${word} 落在 (${point.x_rel},${point.y_rel})，标注框 ${box}`
        );
      });
      checked++;
    }
    console.log(`识别服务测试通过：${checked} 张样本的点击顺序与坐标全部命中标注字形。`);
  }
} finally {
  await solver.stop?.();
}

// —— 以下两条不用真的起 Python，专门盯 2026-12-01 全项目审查发现的两个坑 ——

test('识别服务：端点末尾多一条斜杠也认得（原来 //health 会 404，白起一次 Python）', async t => {
  const server = createServer((request, response) => {
    if (request.url === '/health') {
      response.writeHead(200, {'content-type': 'application/json'});
      response.end(JSON.stringify({ok: true, yolo: 'stub', ocr: 'stub'}));
      return;
    }
    response.writeHead(404);
    response.end('no');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const port = server.address().port;

  // 双斜杠确实 404 —— 这就是没归一化时的表现。
  const doubled = await fetch(`http://127.0.0.1:${port}//health`).catch(() => ({status: 0}));
  assert.equal(doubled.status, 404);

  const reused = await ensureSolver({
    endpoint: `http://127.0.0.1:${port}/`,
    scriptPath: path.join(root, 'captcha_bridge', 'solve_server.py'),
    python: 'definitely_not_a_python_xyz',
    logDir: os.tmpdir(),
    waitMs: 2000,
    log: async () => {}
  });
  assert.equal(reused.status, 'already-running', '归一化后应当认出已经有一个健康服务在跑');
  assert.equal(reused.textSolver, true, '健康服务没报能力位时按“能自动答题”兼容（老服务）');
  assert.equal(typeof reused.stop, 'function');
});

test('识别服务：python 起不来时返回 failed，不把异常抛给调用方', async () => {
  const solver = await ensureSolver({
    endpoint: 'http://127.0.0.1:18799',
    scriptPath: path.join(root, 'captcha_bridge', 'solve_server.py'),
    python: 'definitely_not_a_python_xyz',
    logDir: os.tmpdir(),
    waitMs: 3000,
    log: async () => {}
  });
  assert.equal(solver.status, 'failed', '受限环境里 spawn 会同步抛错，也要收成 failed');
  assert.match(solver.message, /识别服务启动失败/);
  assert.equal(solver.textSolver, false, '服务没起来时不可能自动答文字验证码');
  await solver.stop?.();
});

test('识别服务没配外部识别目录：/solve 的 503 中文原因要原样带进报错', async t => {
  const server = createServer((request, response) => {
    response.writeHead(503, {'content-type': 'application/json'});
    response.end(JSON.stringify({ok: false, reason: '文字点选识别不可用：没配识别项目目录（captchaSolverDir/TEXT_SELECT_CAPTCHA_DIR）或依赖没装'}));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  await assert.rejects(
    askSolver(endpoint, {image: 'data:image/png;base64,AA==', words: ['才', '掉', '席']}),
    /文字点选识别不可用：没配识别项目目录/
  );
});
