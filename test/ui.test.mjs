// 控制台只用本机 HTTP 接口，不启动浏览器也不碰预约网站，所以可以在任何环境跑。
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {readFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseStartRequest} from '../ui/start-args.mjs';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const port = 19000 + Math.floor(Math.random() * 800);
const base = `http://127.0.0.1:${port}`;

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

async function waitHealth(timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const reply = await fetch(`${base}/api/health`);
      if (reply.ok) return true;
    } catch { /* 还没起来 */ }
    await wait(200);
  }
  return false;
}

// 参数拼装是纯逻辑：页面上的点击最终都落到这几个形状上，规则错了在这一层就该被拦住。
test('控制台：请求拼成 reserve.mjs 参数（单任务、多任务、点选顺序就是优先级）', () => {
  const single = parseStartRequest({project: 'gym', times: ['20:00-21:00'], startAt: '08:00', autoLogin: true}, {stopFile: 'ui/.stop'});
  assert.deepEqual(single.args.slice(0, 4), ['--project', 'gym', '--time', '20:00-21:00']);
  assert.ok(single.args.includes('--start-at'));
  assert.ok(single.args.includes('--auto-login'));
  assert.ok(single.args.includes('--stop-file'));
  assert.equal(single.params.taskCount, 1);

  const many = parseStartRequest({tasks: [
    {project: 'gym', times: ['21:00-22:00', '20:00-21:00'], startAt: '08:00'},
    {project: 'treadmill', times: ['20:00-20:30']}
  ]}, {stopFile: 'ui/.stop'});
  const taskArgs = many.args.filter((value, index) => many.args[index - 1] === '--task');
  // 点选顺序＝优先级：原样交给脚本，不按时间重排；每个任务自己的 @ 只作用于它自己
  assert.deepEqual(taskArgs, ['gym=21:00-22:00,20:00-21:00@08:00', 'treadmill=20:00-20:30']);
  assert.ok(!many.args.includes('--project'));
  assert.equal(many.params.taskCount, 2);
  assert.equal(many.params.tasks[1].label, '跑步机');

  // 同伴只在项目要求时才带；多任务里只要有一个项目要同伴就带上，脚本再按项目取用
  const withCompanion = parseStartRequest({tasks: [{project: 'gym', times: ['20:00-21:00']}, {project: 'badminton', times: ['21:00-22:00']}], companion: '张三'});
  const at = withCompanion.args.indexOf('--companion');
  assert.deepEqual(withCompanion.args.slice(at, at + 2), ['--companion', '张三']);
  assert.ok(!parseStartRequest({project: 'gym', times: ['20:00-21:00'], companion: '张三'}).args.includes('--companion'));

  assert.throws(() => parseStartRequest({tasks: Array.from({length: 5}, () => ({project: 'gym', times: ['20:00-21:00']}))}), /一次最多并行 4 个任务/);
  assert.throws(() => parseStartRequest({tasks: [{project: 'gym', times: ['20:00-21:00']}, {project: 'gym', times: ['20:00-21:00']}]}), /同一项目的同一时段写了两遍：一层健身房 20:00-21:00/);
  assert.throws(() => parseStartRequest({tasks: [{times: ['20:00-21:00']}]}), /每个任务都要选项目/);
  assert.throws(() => parseStartRequest({tasks: [{project: 'treadmill', times: ['20:00-21:00']}]}), /连续半小时/);
  assert.throws(() => parseStartRequest({tasks: [{project: 'gym', times: ['20:00-21:00'], startAt: '25:00'}]}));
});

test('控制台：坏形状的请求给中文报错，别变成 TypeError 或把 -1 塞给子进程', () => {
  // times 写成非数组/非字符串：原来会在 .join 上抛英文 TypeError，现在是能看懂的一句话。
  assert.throws(() => parseStartRequest({tasks: [{project: 'gym', times: 3}]}), /第 1 个任务的时段要写成数组/);
  assert.throws(() => parseStartRequest({project: 'gym', times: {a: 1}}), /时段要写成数组/);
  // 多任务模式下顶层的 startAt 要作为没填自己时刻的那些任务的兜底（原来被静默丢掉 → 变成立即开抢）。
  const fallback = parseStartRequest({tasks: [{project: 'gym', times: ['20:00-21:00']}, {project: 'pingpong', times: ['21:00-22:00'], startAt: '08:30'}], startAt: '08:00'});
  assert.deepEqual(fallback.args.filter((_, index) => fallback.args[index - 1] === '--task'), [
    'gym=20:00-21:00@08:00', 'pingpong=21:00-22:00@08:30'
  ]);
  // 秒数：写错范围/负数当场 400，而不是拼出 `--hold-open -1` 让 util.parseArgs 报 ambiguous。
  assert.throws(() => parseStartRequest({project: 'gym', times: ['20:00-21:00'], holdOpen: -1}), /结束后保持打开（秒）须为0到86400之间的整数/);
  assert.throws(() => parseStartRequest({project: 'gym', times: ['20:00-21:00'], humanTimeout: 0}), /人工等待上限（秒）须为1到3600之间的整数/);
  assert.throws(() => parseStartRequest({project: 'gym', times: ['20:00-21:00'], humanTimeout: 99999}), /人工等待上限（秒）/);
  // 空任务数组原来会静默回退成“老形状”，报个明白话更好。
  assert.throws(() => parseStartRequest({tasks: []}), /至少要有一个任务/);
  assert.throws(() => parseStartRequest({tasks: 'x'}), /tasks 要写成数组/);
});

test('控制台：静态页、状态接口、参数校验', async t => {
  const child = spawn(process.execPath, ['ui/server.mjs', '--port', String(port)], {
    cwd: root, stdio: 'ignore', windowsHide: true
  });
  let spawnFailed = null;
  child.on('error', error => { spawnFailed = error; });
  t.after(() => { child.kill(); });

  const started = await waitHealth();
  if (spawnFailed || !started) {
    t.skip(`跳过控制台测试：在这个环境里起不了子进程（${spawnFailed?.message || '等待超时'}）`);
    return;
  }

  const page = await fetch(base);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /场馆预约助手/);
  assert.match(html, /api\/start/);
  // 开始方式收在一个区域：模式 chip + 一个放场时刻 + 一个主按钮（原来是“上面填时间、下面点按钮”两处分散）
  assert.match(html, /id="startModes"/);
  assert.match(html, /data-start="scheduled"[^>]*>定时（到点开抢）</);
  assert.match(html, /data-start="now"[^>]*>立即开始</);
  assert.match(html, /id="start"[^>]*>开始抢场</);
  assert.doesNotMatch(html, /id="startNow"/);
  // 提交前必须有确认弹窗：列表里写清要抢的场地与优先级
  assert.match(html, /id="confirm"[^>]*hidden/);
  assert.match(html, /id="confirmBody"/);
  assert.match(html, /id="confirmOk"/);
  // 定时只到分钟：以前是 step="1"，界面里能留下 08:00:49 这种值，白让 49 秒（见 docs/rush-optimization.md 的 A1）
  assert.match(html, /<input type="time" id="startAt"[^>]*value="08:00"/);
  assert.doesNotMatch(html, /id="startAt"[^>]*step=/);

  const state = await (await fetch(`${base}/api/state`)).json();
  assert.equal(state.running, false);
  assert.equal(state.exitCode, null);
  assert.equal(state.projects.gym, '一层健身房');
  assert.equal(state.projects.treadmill, '跑步机');
  assert.equal(state.slotMinutes.gym, 60);
  assert.equal(state.slotMinutes.treadmill, 30);
  // 每个场馆当天的可选窗口不一样（2026-12-03 只读探针读到的表头）：健身房/跑步机 11:00 起，其余 16:00 起
  assert.deepEqual(state.slotWindows.gym, {start: '11:00', end: '22:00'});
  assert.deepEqual(state.slotWindows.treadmill, {start: '11:00', end: '22:00'});
  assert.deepEqual(state.slotWindows.badminton, {start: '16:00', end: '22:00'});
  assert.deepEqual(state.slotWindows.pingpong, {start: '16:00', end: '22:00'});
  assert.deepEqual(state.slotWindows.tennis, {start: '16:00', end: '22:00'});
  // 项目下拉现在是每个任务卡片自己建的，选项表在页面脚本里
  assert.match(html, /\['treadmill', '跑步机（125）'\]/);
  // 结束后保持打开的秒数可以留空（按运行方式默认），页面上得有这个入口
  assert.match(html, /id="holdOpen"[^>]*placeholder="只读30 \/ 只填600 \/ 出错120"/);
  assert.match(html, /id="result"/);
  // 开始按钮前必须有一行提醒：把系统代理关掉，否则浏览器连不上站点
  // （2026-12-02 羽毛球抢场就是死在 ERR_PROXY_CONNECTION_FAILED 上）
  assert.match(html, /id="proxyHint"[^>]*class="hint danger"|class="hint danger"[^>]*id="proxyHint"/);
  assert.match(html, /关掉系统代理/);
  // 结论卡片的数据来自脚本收尾那条 `本次结果 {...}`；没跑过时是 null，别显示空卡片
  assert.equal(state.summary, null);
  // P3：控制台能一次开多个任务（--task），页面上是任务卡片而不是单套项目/时段
  assert.equal(state.maxTasks, 4);
  assert.match(html, /id="tasks"/);
  assert.match(html, /id="addTask"/);

  const noProject = await fetch(`${base}/api/start`, {
    method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({times: ['20:00-21:00']})
  });
  assert.equal(noProject.status, 400);
  assert.match((await noProject.json()).error, /请选择项目/);

  const badTime = await fetch(`${base}/api/start`, {
    method: 'POST', headers: {'content-type': 'application/json'},
    body: JSON.stringify({project: 'gym', times: ['20:00-22:00']})
  });
  assert.equal(badTime.status, 400);
  assert.match((await badTime.json()).error, /连续一小时/);

  const badTreadmill = await fetch(`${base}/api/start`, {
    method: 'POST', headers: {'content-type': 'application/json'},
    body: JSON.stringify({project: 'treadmill', times: ['20:00-21:00']})
  });
  assert.equal(badTreadmill.status, 400);
  assert.match((await badTreadmill.json()).error, /连续半小时/);

  const badStart = await fetch(`${base}/api/start`, {
    method: 'POST', headers: {'content-type': 'application/json'},
    body: JSON.stringify({project: 'gym', times: ['20:00-21:00'], startAt: '25:00'})
  });
  assert.equal(badStart.status, 400);

  // 多任务的规则也在这里拦住：不合法就 400，绝不会真的去开一个子进程
  const tooMany = await fetch(`${base}/api/start`, {
    method: 'POST', headers: {'content-type': 'application/json'},
    body: JSON.stringify({tasks: Array.from({length: 5}, () => ({project: 'gym', times: ['20:00-21:00']}))})
  });
  assert.equal(tooMany.status, 400);
  assert.match((await tooMany.json()).error, /一次最多并行 4 个任务/);

  const duplicate = await fetch(`${base}/api/start`, {
    method: 'POST', headers: {'content-type': 'application/json'},
    body: JSON.stringify({tasks: [{project: 'gym', times: ['20:00-21:00']}, {project: 'gym', times: ['20:00-21:00']}]})
  });
  assert.equal(duplicate.status, 400);
  assert.match((await duplicate.json()).error, /同一项目的同一时段写了两遍/);

  const noTaskProject = await fetch(`${base}/api/start`, {
    method: 'POST', headers: {'content-type': 'application/json'},
    body: JSON.stringify({tasks: [{times: ['20:00-21:00']}]})
  });
  assert.equal(noTaskProject.status, 400);
  assert.match((await noTaskProject.json()).error, /每个任务都要选项目/);

  const noTask = await (await fetch(`${base}/api/stop`, {method: 'POST'})).json();
  assert.equal(noTask.stopped, false);

  const logs = await (await fetch(`${base}/api/logs?after=0`)).json();
  assert.deepEqual(logs.lines, []);
});

// 结论卡片是给用户看的门面：只喂一条 state.summary，确认它真的渲染出来，并在交接时给出“结束运行”。
// P3：任务卡片 —— 加任务、换项目换格子、每个任务自己的放场时刻，最后一次性提交成 tasks。
test('控制台：多任务编辑器能加/删任务、按项目给格子，并把 tasks 一次提交', async () => {
  const {JSDOM} = await import('jsdom');
  const html = await readFile(path.join(root, 'ui', 'index.html'), 'utf8');
  const started = [];
  const dom = new JSDOM(html, {
    url: base, runScripts: 'dangerously',
    beforeParse(window) {
      window.confirm = () => true;
      window.alert = () => {};
      window.fetch = async (url, options = {}) => {
        const target = String(url);
        if (target.includes('/api/start')) started.push(JSON.parse(options.body));
        return {
          json: async () => target.includes('/api/state')
            ? {running: false, exitCode: null, summary: null, maxTasks: 4, slotMinutes: {gym: 60, treadmill: 30}, params: null}
            : target.includes('/api/logs') ? {lines: []} : {started: true}
        };
      };
    }
  });
  try {
    await wait(50);
    const doc = dom.window.document;
    const cards = () => [...doc.querySelectorAll('#tasks .task')];
    assert.equal(cards().length, 1);
    // 首屏给一个例子时段，省得每次都从零开始选
    assert.equal(cards()[0].querySelector('.chip.on').dataset.slot, '20:00-21:00');

    for (let i = 0; i < 4; i++) doc.getElementById('addTask').click();
    assert.equal(cards().length, 4);
    assert.equal(doc.getElementById('addTask').disabled, true); // 到上限就加不动了
    assert.equal(doc.getElementById('start').disabled, true);   // 还有空任务时不让开始

    // 第二个任务换成跑步机：格子按 11:00→22:00 每半小时一格（21 个边界 → 22 格）
    const second = cards()[1];
    const select = second.querySelector('.task-project');
    select.value = 'treadmill';
    select.onchange();
    assert.equal(second.querySelectorAll('.task-slots .chip').length, 22);
    // 点选顺序就是优先级：后点的排在前面（不按时间排序）
    second.querySelector('.task-slots .chip[data-slot="20:00-20:30"]').click();
    second.querySelector('.task-slots .chip[data-slot="19:30-20:00"]').click();
    assert.match(second.querySelector('.task-order').textContent, /①20:00-20:30，②19:30-20:00/);

    // 另外两个任务补上时段；一个用全局 08:00，另一个是别的项目所以不构成重复
    cards()[2].querySelector('.task-project').value = 'pingpong';
    cards()[2].querySelector('.task-project').onchange();
    cards()[2].querySelector('.task-slots .chip[data-slot="21:00-22:00"]').click();
    cards()[3].querySelector('.task-project').value = 'tennis';
    cards()[3].querySelector('.task-project').onchange();
    cards()[3].querySelector('.task-slots .chip[data-slot="20:00-21:00"]').click();
    assert.equal(doc.getElementById('start').disabled, false);

    // 主按钮先弹确认：弹窗里要能看到场地与优先级，确认后才真的提交
    doc.getElementById('start').onclick();
    assert.equal(doc.getElementById('confirm').hidden, false);
    assert.match(doc.getElementById('confirmBody').textContent, /跑步机/);
    assert.match(doc.getElementById('confirmBody').textContent, /要抢：①20:00-20:30，②19:30-20:00/);
    assert.match(doc.getElementById('confirmBody').textContent, /定时 08:00/);
    doc.getElementById('confirmOk').onclick();
    await wait(20);
    assert.equal(started.length, 1);
    assert.deepEqual(started[0].tasks, [
      {project: 'gym', times: ['20:00-21:00'], startAt: '08:00'},
      {project: 'treadmill', times: ['20:00-20:30', '19:30-20:00'], startAt: '08:00'},
      {project: 'pingpong', times: ['21:00-22:00'], startAt: '08:00'},
      {project: 'tennis', times: ['20:00-21:00'], startAt: '08:00'}
    ]);
    assert.equal(doc.getElementById('confirm').hidden, true);

    // 删掉第二个任务：卡片跟着少一个，剩下的还能继续删（说明按钮只留给了多任务）
    cards()[1].querySelector('.del').click();
    assert.equal(cards().length, 3);
    assert.equal(cards()[0].querySelector('.del').textContent, '删除');
  } finally {
    dom.window.close();
  }
});

test('控制台：多任务结论卡片一个任务一行', async () => {
  const {JSDOM} = await import('jsdom');
  const html = await readFile(path.join(root, 'ui', 'index.html'), 'utf8');
  const summary = {
    result: 'error', taskCount: 2, failure: '跑步机：指定时段已结束', holdSeconds: 0,
    tasks: [
      {项目: '一层健身房', projectKey: 'gym', times: ['20:00-21:00'], 结果: [{time: '20:00-21:00', court: '健身房', status: 'success', tradeNo: 'D1'}], 错误: null},
      {项目: '跑步机', projectKey: 'treadmill', times: ['20:00-20:30'], 结果: [], 错误: '指定时段已结束'}
    ]
  };
  const dom = new JSDOM(html, {
    url: base, runScripts: 'dangerously',
    beforeParse(window) {
      window.fetch = async url => ({
        json: async () => (String(url).includes('/api/state')
          ? {running: false, exitCode: 1, summary, slotMinutes: {}, maxTasks: 4, params: null}
          : {lines: []})
      });
    }
  });
  try {
    await wait(50);
    const card = dom.window.document.getElementById('result');
    assert.equal(card.hidden, false);
    assert.match(card.textContent, /本次结果：2 个任务｜出错停止/);
    assert.match(card.textContent, /一层健身房｜20:00-21:00 · 健身房 · success/);
    assert.match(card.textContent, /跑步机｜错误：指定时段已结束/);
    assert.match(card.textContent, /原因：跑步机：指定时段已结束/);
    assert.equal(card.querySelectorAll('button').length, 0); // 没有交接时不给“结束运行”
  } finally {
    dom.window.close();
  }
});

// 结论卡片是给用户看的门面：只喂一条 state.summary，确认它真的渲染出来，并在交接时给出“结束运行”。
test('控制台：结论卡片显示本次结果与手动提交提示', async () => {
  const {JSDOM} = await import('jsdom');
  const html = await readFile(path.join(root, 'ui', 'index.html'), 'utf8');
  const summary = {
    result: 'prepared', project: '一层健身房', times: ['20:00-21:00'], failure: null, holdSeconds: 600,
    hint: '表单已填好（选场 + 勾须知），还没有提交',
    entries: [{time: '20:00-21:00', court: '41', status: 'prepared'}]
  };
  const dom = new JSDOM(html, {
    url: base, runScripts: 'dangerously',
    beforeParse(window) {
      window.fetch = async url => ({
        json: async () => (String(url).includes('/api/state')
          ? {running: true, exitCode: null, summary, slotMinutes: {treadmill: 30}}
          : {lines: []})
      });
    }
  });
  try {
    await wait(50); // 等页面里那一轮 pollState 落地
    const card = dom.window.document.getElementById('result');
    assert.equal(card.hidden, false);
    assert.match(card.textContent, /本次结果：表单已填好，还没提交/);
    assert.match(card.textContent, /一层健身房｜20:00-21:00 · 41 · prepared/);
    assert.match(card.textContent, /浏览器还开着/);
    const buttons = [...card.querySelectorAll('button')].map(button => button.textContent);
    assert.deepEqual(buttons, ['结束运行（关闭浏览器）']);
  } finally {
    dom.window.close(); // 页面里有 setInterval，不关掉这个测试进程会一直挂着
  }
});
