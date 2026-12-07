# 施工笔记：给下一个 agent

一句话定位：本仓库（V2）是 V1 的**保行为重构 + 增量改进**；V1 在另一份工作区（本机路径写在被忽略的 `config.local.json` 的 `v1Path`，默认 `..\court_helper_ds`）。日常入口是网页控制台（`npm run ui`，18776）与命令行（`npm run reserve`）；先读[架构](architecture.md)开头的模块地图（按“要改什么”排），排障看[排障索引](troubleshooting.md)，抢场改造的待办看[抢场优化清单](rush-optimization.md)。

> 根目录那 4 份中文运营 Markdown（`场地预约完整流程.md`、`场地预约操作记录.md`、`自动预约使用说明.md`、`环境修复记录.md`）是**从 V1 抄来的历史记录**，被 `.gitignore` 忽略、不在搜索范围里；里面的端口（18766）和路径都属于 V1，别当成 V2 现状。

## 0. 一页速查

- 验收：`npm test`（当前 **144 项 / 141 通过 / 0 失败 / 3 跳过**——3 个跳过是沙箱里起不了 Chrome 的滑块用例）+ `npm run test:browser`。改了 `lib/` 的行数后跑 `npm run check:anchors`（当前 54 个锚点）。
- 沙箱与权限：写 `.git`（branch/commit/checkout）、删 `test/` 下的文件、启动 Chrome 都需要 `sandbox_permissions: danger-full-access`。子进程（node、pwsh）**写不了** `docs/`、`test/`（`EPERM`），改这些目录要用文件工具。
- 环境：这里的 `pwsh` 是 **Windows PowerShell 5.1**——读 UTF-8 日志要 `Get-Content -Encoding UTF8`；`>` 重定向按 UTF-16LE 写；**`.ps1` 必须存成 UTF-8 with BOM**，否则 5.1 按 GBK 解析会报语法错（`tools/save-login.ps1` 踩过）。
- 起浏览器：必须 `channel: 'chrome'`（Playwright 自带 chromium 没装）。沙箱里 `node --test` 默认隔离会 `spawn EPERM`，所以本仓库的测试脚本用 `--test-isolation=none`。

## 1. 硬规则（违反会造成真实损失）

1. **只改 V2**：V1 只读，不复用它的凭据/会话/运行锁/日志，不把本仓库 remote 指回去（已断开）。端口刻意分开：识别服务 18775、控制台 18776。
2. **现场操作要单独授权**：真实选场、提交、支付、退订都要用户明确同意。`--dry-run` 与只读检查**同样算现场操作**（会登录、会读表）；用户说“今天不要再选场/提交”就立刻停。站点要求**提前 1 小时**取消，约上当晚的场就撤不掉。
3. **不假装成功**：没有同一订单的权威回执就不报成功。**提交之后**出错一律 `needs_manual` 交人，**不再重试提交**（会重复下单）。
4. 凭据、会话、现场日志、探针产物不进 Git、不外传；分享片段先脱敏。

## 2. 站点行为：最贵的几条经验

- **任何与站点文字的比较都要容错**。站点在每个月 1–9 号把日期写成零填充（`2026年12月01日`），本地 `dateLabel()` 生成的是 `2026年12月1日`。这一条先后坑了三处（选场表日期判定、提交前复核、订单页明细就绪 + 订单核验/支付前复核）：第一轮只修了选场表，第二天真机又栽在订单页。**修这类问题要横向扫完所有链，别只修报错的那一处。** 现在统一用 `dateLabelPattern()` 出正则，`verifyOrder`／`hasOrderDetail`／`payVerifiedOrder` 都按正则比。
- **时段表可能分页，而且没有分页控件**。跑步机第一页到 19:00，19:00–22:00 在第二页；页面里**没有** `.ivu-page`，翻页不换 URL，也没有回退箭头，只有表头右端 `arrowWrap` 里一个 `<i class="ivu-icon ivu-icon-ios-arrow-forward">`。只能点 `.reserveTable thead` 里那个箭头——页面别处（横幅轮播）有同类箭头，用 `locator(...).first()` 会点错并把页面带到 `/venue/home`。
- **订单页是分阶段渲染的**：先出页头/订单信息/¥0/支付按钮，明细文字可能晚到。0 元订单的支付倒计时约 **60 秒**，归零后站点会自己取消订单并把场次放回公开池（2026-12-01 网球实机就是这样白等掉的）。所以：等明细要有上限、要自己刷一次页面、超时后**绝不重试提交**。
- **放场时刻按天变**：日常 08:00 放当天场，但日期区也会出现「最早于11月30日 00:00可预约」这种 00:00 的情况，别写死。
- **可选时段窗口随项目不同**（2026-12-03 只读探针实测）：健身房（129）/跑步机（125）`11:00–22:00`，乒乓球（124）/羽毛球（120）/室外网球（153）`16:00–22:00`；跑步机半小时一格、每天最多 2 个连续时段。窗口写在 [task.mjs](../lib/task.mjs) 的 `PROJECTS[*].slotWindow`，命令行与控制台共用同一份数据。站点若调整，抢场日志里的 `当前可见：…` 就是当天真实的表头。
- **拒单文案会变**，要按三类分别处理：**场级**（该场被抢 → 记下这块场、换一块再来）、**时段级**（约满/重复/过期 → 不再重试）、**窗口级**（还没到时间 → 继续盯表）。词表在 [order-page.mjs](../lib/order-page.mjs)，见到新文案就补词并加回归。
- **浏览器连不上站点，先怀疑系统代理**：2026-11-27 与 12-02 两次事故都是系统代理（`ProxyEnable=1`、`ProxyServer=127.0.0.1:10808`）还开着、而代理服务已经退出；代码里从不设置 proxy，Chromium 继承系统设置，于是首次 `page.goto` 直接 `net::ERR_PROXY_CONNECTION_FAILED at https://ggtypt.nju.edu.cn/venue/venue-reservation/...`，整轮白等、没有提交也没有支付。控制台开始按钮上方那行红字 `#proxyHint` 就是提醒这件事（排障表首行有完整特征）。本机 18775／18776 不受影响，因为系统代理绕过列表含 `127.*`、`localhost`、`<local>`。

## 3. 并发（并行多任务）

- 正确形态是**一个进程 + 一个浏览器 + 每个任务一个标签页**（`--task`，最多 4 个）。两个 Chrome 不行：同一个 `.browser-profile` 有 SingletonLock，复制 profile 就等于两个会话、同账号单点登录会互相踢下线。唯一值得开两个 Chrome 的场景是**不同账号**。
- 同账号并发**实测可行**：读侧两页 6 轮并发刷新（`day/info` 每轮 200、cookie 指纹零轮换），写侧两页同一瞬间各提交一单都成功（无 401、无重复、无掉线）。识别服务单实例 3 并发各约 0.72s，不需要按任务多起实例。
- **页面归属必须显式认领**：按 URL 前缀在 `context.pages()` 里找页，会让「同项目不同时段」的两个任务互抢标签页（订单页在新标签打开后原页会被关掉）。现在每页在 `pageOwner` 里登记所属任务，订单页用 `claimOrderPage()` 同步认领，浮层只读自己那一页。

## 4. 工程习惯

- **改行为要留证据**：`本次结果 {...}`、`抢场耗时明细`、每类拒绝的具体文案，都是给人（和下一个 agent）看的。
- **结果分类就是验收的一部分**：`success / partial / book_failed / needs_manual / fully_booked / no_booking / dry_run / prepared / stopped / error`；「没约上」必须是非 0 退出码，不能让控制台显示绿色的「已完成」。
- 错误要写成人话并带下一步，例如 `选场表里没有这个时段，也没有下一段可翻（当前可见：16:00-17:00…21:00-22:00）`。
- 提交分小步、每步可回退；交付说明写清「改了什么／验证到什么程度／没验证什么／怎么回退」。

## 5. 只读现场探查：自己登录去看页面

页面的整体结构、从哪儿进、每页是什么，先看[站点地图](site-map.md)（登录 → 首页导航 → 馆场列表 → 选场表 → 支付页，以及项目 id 表）；本节讲的是**怎么做探针**。

需要确认站点结构（表头时段、分页形态、闸门页、按钮文案、项目 id）时，**不用让用户手动登录、也不用用户截图**——本仓库的自动登录（账号密码 + 滑块识别）可以直接在探针里复用。这就是 2026-11-25 ~ 12-03 那几轮「自己登录看页面」的做法，骨架如下（探针放 `test/_probe-*.mjs`，被 `.gitignore` 忽略、不进仓库）：

```js
// 1) 起识别服务（滑块靠它），用仓库同一套，别自己拼 python 命令
const solver = await ensureSolver({
  endpoint: DEFAULT_ENDPOINT,                       // 18775
  scriptPath: path.join(root, 'captcha_bridge', 'solve_server.py'),
  logDir: path.join(root, 'logs'), log,
});

// 2) 用仓库自己的浏览器配置起 Chrome（必须 channel:'chrome'；沙箱里要 danger-full-access）
const context = await chromium.launchPersistentContext(path.join(root, '.browser-profile'), {
  channel: 'chrome', headless: false, viewport: {width: 1440, height: 960}, timezoneId: 'Asia/Shanghai',
});
const page = context.pages()[0] || await context.newPage();

// 3) 先访问站点首页，再自动登录（对 about:blank 调 autoLogin 一定失败）
await page.goto(SITE, {waitUntil: 'domcontentloaded'});
const {username, password} = await loadCredential();
const result = await autoLogin(page, {
  username, password, log,
  solveSlider: () => solveSlider(page, {endpoint: DEFAULT_ENDPOINT, log}), // 回调签名照抄 booking-flow.mjs
});
if (result.status !== 'ok') throw new Error(`自动登录没成功：${result.status}`);
```

- **顺序不能反**：先 `goto(SITE)` 再 `autoLogin`；对 `about:blank` 调它只会得到 `failed`／`needs-captcha`。
- **`solveSlider` 回调要写成 `() => solveSlider(page, {endpoint, log})`**。写成 `options => solveSlider(page, {...options})` 会报 `Cannot read properties of undefined (reading 'replace')`（`slider.mjs` 内部要对 endpoint 做字符串处理），表现是「滑块连续几次没通过」。
- **会话不跨浏览器进程保留**：`.browser-profile` 里的 cookie 还在，但站点登录态会过期——**每次跑探针都要重新登录**，别假设还登着（直接开预约页会被丢到 authserver）。
- 登录后可能落在**站点自己的登录路由** `/venue/login`（那里有「统一身份认证登录」闸门）。别自己写点击逻辑，直接复用 `findSiteLoginGate()`／`clickSiteLoginGate()`（[login.mjs](../lib/login.mjs)）与 `ensureAtTarget()`（[booking-flow.mjs](../lib/booking-flow.mjs)）。
- 想少猜 id：`GET https://ggtypt.nju.edu.cn/venue-server/api/front/website/venues?page=0&size=10` 一次拿到「场馆 → 项目 id／名称」全表（2026-11-25 就是这样找到跑步机＝仙林校区方肇周体育馆 `125`）。页面结构问题用 `page.evaluate()` 调仓库里已有的自包含函数（`inspectSlots`／`readReserveSurface`／`timeColumnState`），**别在探针里重写解析**。
- **探针必须只读**：不点场地格子、不点提交、不支付。只读同样算「现场操作」，需要用户当次授权（`--dry-run` 同理）。
- 输出落根目录 `.tmp-*.out`／`.tmp-*.json`（`.gitignore` 已忽略 `/.tmp-*`），探针脚本被 `/test/_*.mjs` 忽略；用完清理。
- 探针里的点击可能把页面带走（2026-12-01 用 `locator('i.ivu-icon-ios-arrow-forward').first()` 点到了横幅轮播箭头，页面跑到 `/venue/home`）：**先确认有没有产生订单**（只读探针不会下单），再回到目标页继续；要限定作用域（翻页箭头只在 `.reserveTable thead` 里）。

## 6. 沙箱里的测试技巧

- 假 page 用 `fn.name` 分派注入的函数（`evaluate` 收到的是函数本身）；`globalThis.document` 用完要还原，否则污染同进程的其它测试文件。
- jsdom 不做排版：可见性判定依赖 `getClientRects()`，要自己桩，否则一切都被判成不可见。
- jsdom realm 里造出来的数组与主 realm 的 `Array.prototype` 不同，`deepStrictEqual` 会判不等且 diff 只显示 `[Array]`——比较前 `[...arr]` 摊开。
- 页面脚本里任何 `$('id')` 都必须在 HTML 里真实存在：`render()` 在加载时就会跑一遍，缺一个 id 会导致整个脚本中断、jsdom 用例集体失败（踩过一次：漏了 `#companionField`）。

## 7. 现在还没做（别当成 bug）

- **现场验证类**（要用户重新授权）：被拒分类／`avoidCourts`／`--retries 6` 的真实触发、订单明细修复的现场复现。
- **已取消/暂缓**：P1 预作战（取消）、C1 到点延迟 0.61s、C2 接口盯表、C4 多时段一次读（暂缓）。
- **明确不修**及理由：见[全项目审查报告](review-2026-12-01.md)第二节。
