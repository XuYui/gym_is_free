# 场地预约助手架构

整理日期：2026-11-23（Asia/Shanghai）。本文描述当前实现；如有出入，以代码为准。下方已知风险不是已批准或已落地的变更。

2026-11-23 做过一次保行为拆分：原先 516 行的 `reserve.mjs` 拆成组合根加三个模块（`lib/cli.mjs`、`lib/run-state.mjs`、`lib/booking-flow.mjs`），其余 10 个 lib 模块文件名与行为未动。等价性证据见 [test/cli.test.mjs](../test/cli.test.mjs)、[test/run-state.test.mjs](../test/run-state.test.mjs) 与拆分当天的 CLI 冒烟比对（同一组参数下新旧 stdout／stderr 与退出码 11/11 逐字一致，逐字比对 23/23 一致；`--help` 随后补了 `--date`、`--companion` 两行说明）。

## 模块地图

按“要改什么”找文件。依赖是单向的：入口 → 编排 → 站点适配，下层不反向引用上层。

| 文件 | 职责 | 改完跑 |
| --- | --- | --- |
| [reserve.mjs](../reserve.mjs) | 组合根：解析参数、装配运行状态与预约流程、**给每个 `--task` 分一页并并发调度**、汇总与退出码、收尾时打「本次结果」并按需把浏览器留给人 | `npm test` |
| [lib/task-runner.mjs](../lib/task-runner.mjs) | 并行调度：`runTasksConcurrently`（`Promise.allSettled`，一个任务抛错不影响别的任务）、`summarizeTaskResults`（整体结论）、`describeTaskResults`（每个任务一行上报） | [task-runner.test.mjs](../test/task-runner.test.mjs) |
| [lib/cli.mjs](../lib/cli.mjs) | 参数表 `CLI_OPTIONS`、`--help` 文本、`parseCliArgs`、`validateConfig`（含 `--hold-open` 的模式默认值、`--rush-window` 的窗口秒数） | [cli.test.mjs](../test/cli.test.mjs) |
| [lib/run-state.mjs](../lib/run-state.mjs) | 运行锁、日志（控制台 + `logs/<日期>.jsonl`）、断点文件、停止开关、收尾交接 `holdBrowserOpen`、结论行解析 `parseResultLine` | [run-state.test.mjs](../test/run-state.test.mjs) |
| [lib/booking-flow.mjs](../lib/booking-flow.mjs) | 登录等待与"是否真的到了预约页"的复查（`ensureAtTarget`）、定时等待与心跳频率、放场窗口盯表（`watchForSlot`／`inReleaseWindow`）、查单、订单页明细就绪等待（`ensureOrderDetails`）、`bookSlot` 的时段循环、`bookAttempt` 的单次尝试 | [booking.test.mjs](../test/booking.test.mjs)、[booking-flow.test.mjs](../test/booking-flow.test.mjs)、[orders.test.mjs](../test/orders.test.mjs) |
| [lib/schedule.mjs](../lib/schedule.mjs) | 上海时区、定时起点、预热窗口；心跳频率（`heartbeatCadenceMs`）、放场窗口常量（`RELEASE_LEAD_MS`／`RELEASE_WINDOW_MS`／`RELEASE_POLL_MS`／`RELEASE_RELOAD_MS`）、站点时钟校准（`readSiteClockOffset`／`clockOffsetFrom`）、本机时区与站点时区的对照（`localTimezone`／`timezoneNotice`） | [schedule.test.mjs](../test/schedule.test.mjs)、[timezone.test.mjs](../test/timezone.test.mjs) |
| [lib/task.mjs](../lib/task.mjs) | 项目（含跑步机的半小时格子 `slotMinutes`、每个项目当天的可选时段窗口 `slotWindow`）、日期、时段和订单核对规则；`parseTimes` **保序**（顺序＝优先级）并按窗口校验；站点时区常量 `SITE_TIMEZONE`（日期、时段、浏览器上下文的唯一时区来源） | [booking.test.mjs](../test/booking.test.mjs)、[badminton.test.mjs](../test/badminton.test.mjs)、[schedule.test.mjs](../test/schedule.test.mjs)、[timezone.test.mjs](../test/timezone.test.mjs) |
| [lib/page-actions.mjs](../lib/page-actions.mjs) | 场地表格、同伴、表单、订单的 DOM 读写（注入页面执行）；`readReserveSurface` 读“选场表在不在页面上”与站点自己写的放场提示 | `npm run test:browser` |
| [lib/login.mjs](../lib/login.mjs)、[lib/slider.mjs](../lib/slider.mjs)、[lib/credential.mjs](../lib/credential.mjs) | 统一身份认证、滑块、凭据读取；本站域上「统一身份认证登录」闸门的识别与点击（`findSiteLoginGate`、`clickSiteLoginGate`），站点登录路由 `/venue/login` 的判定（`isSiteLoginRoute`）与认不出按钮时的线索收集（`listLoginCandidates`） | [login.test.mjs](../test/login.test.mjs)、[slider.test.mjs](../test/slider.test.mjs)、[booking-flow.test.mjs](../test/booking-flow.test.mjs) |
| [lib/captcha.mjs](../lib/captcha.mjs)、[lib/captcha-service.mjs](../lib/captcha-service.mjs)、[solve_server.py](../captcha_bridge/solve_server.py) | 提交后验证码的识别与点选 | [captcha.test.mjs](../test/captcha.test.mjs)、[captcha-click.test.mjs](../test/captcha-click.test.mjs)、[captcha-service.test.mjs](../test/captcha-service.test.mjs) |
| [lib/orders.mjs](../lib/orders.mjs)、[lib/order-page.mjs](../lib/order-page.mjs) | 预约记录冲突筛选、订单页接续与等待 | [orders.test.mjs](../test/orders.test.mjs) |
| [ui/start-args.mjs](../ui/start-args.mjs) | 控制台请求 → `reserve.mjs` 参数：单任务/多任务（`--task`）、时段形状与**场馆窗口**校验（`readTimes` 用 `slotWindowOf(project)`）、秒数范围（`readSeconds`）、同伴与运行方式；规则不合法就在这一层报错，不会去开子进程 | [ui.test.mjs](../test/ui.test.mjs) |
| [ui/index.html](../ui/index.html)、[ui/server.mjs](../ui/server.mjs) | 网页控制台、本机 HTTP、子进程启停与日志转发、「本次结果」卡片与结束后保持打开；任务卡片可加/删（最多 4 个，每个任务的项目与时段，格子**按窗口生成**）；「开始方式」收成一块（定时/立即 + 一个可改的放场时刻，默认 `08:00`），主按钮按下先弹**确认弹窗**（列出各任务与其优先级）；`/api/state` 还提供 `slotWindows` | [ui.test.mjs](../test/ui.test.mjs) |
| [interactive.mjs](../interactive.mjs) | Windows 交互菜单（只转发给 `reserve.mjs`） | 无独立自动化覆盖 |

## 调用链

```text
网页控制台 → 本机 HTTP 服务 → reserve.mjs 子进程
Windows 启动器 → interactive.mjs → reserve.mjs 子进程
npm run reserve → reserve.mjs（组合根）
                       ↓
lib/cli.mjs 解析与校验 → lib/run-state.mjs 建立锁、日志、断点 → lib/booking-flow.mjs 执行预约
                       ↓
校验参数 → 运行锁 → 定时预热／立即启动 → 登录 → 预查预约记录
 → 到点刷新（定时）→ 按时段选场 → 表单核验 → 提交 → 等待站点验证及订单结果
 → 订单核验 → 仅 0 元支付 → 验证结果 → 日志与汇总
```

- [ui/index.html](../ui/index.html) 管按钮、确认和任务选项（每个任务一张卡片：项目、时段；**每任务自己的放场时刻已在 2026-12-03 删掉**，控制台只填一个公共放场时刻（默认 08:00、仅定时模式显示），命令行仍可用 `--task …@时刻` 逐个覆盖）；[ui/server.mjs](../ui/server.mjs) 监听本机环回地址，启停子进程和转发日志，请求怎么变成命令行参数由 [ui/start-args.mjs](../ui/start-args.mjs) 负责（多个任务就拼成多个 `--task`）。CLI 不传 `--start-at` 即立即运行。
- [reserve.mjs](../reserve.mjs) 只做装配与主流程（任务拆分、并发调度、汇总、退出码）；每个 `--task` 一个标签页与一份 `runtime`（自己的 `page`／`releaseAt`／`timings`），共享同一个浏览器、识别服务和运行锁。N 个任务一起等到各自的放场时刻，然后同时开抢。[cli.mjs](../lib/cli.mjs) 管参数与提示，[task-runner.mjs](../lib/task-runner.mjs) 管并发与结论汇总，[run-state.mjs](../lib/run-state.mjs) 管锁、日志、断点、停止，[booking-flow.mjs](../lib/booking-flow.mjs) 管登录等待、到点刷新、选场下单和查单。[schedule.mjs](../lib/schedule.mjs) 计算上海时区、定时起点及预热窗口。定了 `--start-at` 时，`reserve.mjs` 先读一次站点时钟、等到 `T−2s` 进入抢场窗口，窗口里由 `watchForSlot` 盯表：没看到目标时段的真实表格就整页刷新（`RELEASE_RELOAD_MS` 节流），看到后 180ms 一读、到点立刻提交，收尾打一条「抢场耗时明细」（多任务时每任务一条）。
- [task.mjs](../lib/task.mjs) 维护项目、日期、时段和订单核对规则；[page-actions.mjs](../lib/page-actions.mjs) 负责场地表格、同伴、表单、订单的 DOM 读写。只读模式在空闲检查后返回；准备模式只填表单、不点提交，两种模式收尾都会把浏览器保持打开一段（见差异表），准备模式就是留给你自己点提交。
- 登录相关入口见 [login.mjs](../lib/login.mjs)、[slider.mjs](../lib/slider.mjs) 和 [credential.mjs](../lib/credential.mjs)；站点验证与本地辅助服务的现有边界见 [captcha.mjs](../lib/captcha.mjs)、[captcha-service.mjs](../lib/captcha-service.mjs) 和 [solve_server.py](../captcha_bridge/solve_server.py)。登录验证与提交后验证是两处独立阶段。
- [orders.mjs](../lib/orders.mjs) 读取站点记录并做同日期、同时段的冲突筛选（不限项目，已取消不算）；[order-page.mjs](../lib/order-page.mjs) 报告订单页（同标签或新标签）、拒绝或等待超时。非零金额、订单信息不匹配均不应支付。
- 本地任务记录只用于审计；运行锁用于避免同目录并发，不能证明站点是否已下单。日志里的阶段文字不等于服务器订单状态。

## 本机端口（与 V1 分开）

| 用途 | 本仓库默认 | V1 默认 | 覆盖方式 |
| --- | --- | --- | --- |
| 验证码识别服务 | `http://127.0.0.1:18775` | `http://127.0.0.1:18765` | `--captcha-endpoint`、环境变量 `CAPTCHA_ENDPOINT`；单独启动脚本时 `--port` 或 `CAPTCHA_SOLVER_PORT` |
| 网页控制台 | `18776` | `18766` | `--port`、环境变量 `UI_PORT` |

[ensureSolver](../lib/captcha-service.mjs#L46-L51) 在服务已就绪时直接复用；两版端口分开后，V1 与 V2 可以同时运行，不会抢占端口，也不会在对方运行到一半时被 `stop()` 杀掉识别服务。

## 与 V1 的差异

保行为拆分本身不改逻辑。当前与 V1 的差异只有下面这几处，改动时不要顺手把这些“改回 V1”：

| 差异 | 位置 | 原因 |
| --- | --- | --- |
| 登录后多一道站点闸门兜底：识别本站域上可见的「统一身份认证登录」并点一次，再复查是否真的到了预约页 | [login.mjs](../lib/login.mjs) 的 `findSiteLoginGate`／`clickSiteLoginGate`／`isSiteLoginRoute`／`listLoginCandidates`、[booking-flow.mjs](../lib/booking-flow.mjs#L138-L153) 的 `ensureAtTarget` | 首次登录会落在智慧场馆自己的登录页；V1 的判据只有“不在 authserver 域”就算已登录，于是直接跳预约页，后续卡在选场。点两次仍不放行就记日志交给人，不猜、不绕过验证。2026-11-24 现场补充：全新浏览器第一跳打开 `/venue/login` 时，会被丢到统一身份认证，登录成功后又**回到 `/venue/login`**；这一页上确实有一个 `<a>统一身份认证登录</a>`，点它一次即走完 OAuth 换票（URL 出现 `oauth_token`）落到 `/venue/home`，实测可放行。文案匹配规则：`统一身份认证登录`／`统一身份验证登录` 两种完整写法一定认；只写「统一身份认证」四个字的写法要求元素文字够短（≤12 字）才认，因为首页有一句「使用南京大学统一身份认证账号和密码登录。」整句也含这四个字、绝不能当按钮点（[login.test.mjs](../test/login.test.mjs) 用这两条真实字符串做回归）。这一页上认不出按钮时**不当成已登录**，而是把页面上可见的按钮文案写进日志（`停在站点登录页，但没找到「统一身份认证登录」按钮`）再交给人 |
| 订单页明细（场馆／项目／日期）就绪后才核验与支付；明细迟到时先自动等 15 秒，自己刷一次页面，再在浏览器里给人 60 秒刷新时间，始终不出现就记日志停手，不重试提交。**日期必须按正则比**（站点 1–9 号写零填充 `2026年12月01日`） | [booking-flow.mjs](../lib/booking-flow.mjs#L304-L343) 的 `ensureOrderDetails`、[page-actions.mjs](../lib/page-actions.mjs) 的 `hasOrderDetail`／`payVerifiedOrder`、[task.mjs](../lib/task.mjs) 的 `dateLabel`／`dateLabelPattern` | 2026-11-23 的网球演练：订单页先画出页头和支付区、明细行后到，V1 只看支付区就核验，于是把“还没渲染”判成“订单信息不一致”，在支付前停下（订单 1006323 未支付）。核验规则本身没有放松。2026-12-01 网球实机又暴露同一类问题的第二个面：明细其实**早就画好了**，只因为日期逐字比较（`2026年12月1日` vs 站点的 `2026年12月01日`）一直判“没就绪”，白等到 0 元支付的约 60 秒倒计时耗尽、订单被站点自动取消（页面最终显示「您已成功取消预约」）；现在明细、核验、支付前复核三处都走 `dateLabelPattern` 正则 |
| `--date`、`--companion` 写进了 `--help` | [cli.mjs](../lib/cli.mjs) | 两个参数本来就在生效（控制台会传 `--companion`），V1 只是没写进帮助文本 |
| 抢场失败会换场重来：站点拒单分两类——**场级**（该场被抢）记下这块场、刷新后换一块空场再提交，**时段级**（约满／重复／过期／繁忙）不再重试；同一时段整条链路默认试 6 次（`--retries`） | [order-page.mjs](../lib/order-page.mjs) 的 `COURT_FAILURE_HINTS`／`SLOT_FAILURE_HINTS`／`classifyFailure`、[booking-flow.mjs](../lib/booking-flow.mjs) 的 `bookSlot` 重试循环与 `bookAttempt` 拒绝分支、[page-actions.mjs](../lib/page-actions.mjs) 的 `avoidCourts`（被拒过的场不再入选） | V1 把拒绝一视同仁地当“别再试”，而实际篮子里最常见的恰恰是“这一枪的场被别人抢了”：换一块空场就有机会。V1 还有两个反效果——词表里没有「已被预定」这类一字之差的写法（认不出来反而会换场，但要先白等 25 秒），等待窗口 25 秒对放场那几秒太奢侈。现在：补词并分类、提交后等待压到 12 秒（自己没答上验证码 6 秒，被抢由浮层文案在 1.2 秒内识别）、`--retries` 默认 3 提到 6（每枪都重读表格换场） |
| 定时抢场按“放场时刻”办：`--start-at` 视为站点放场的时刻 T，流程先读一次站点时钟，等到 `T−2s` 进入抢场窗口（`--rush-window`，默认 20 秒），窗口内每 180ms 读表、读不到表就整页刷新（`RELEASE_RELOAD_MS = 600` 节流，窗口多久刷多久）、到点立刻提交；窗口里“表格没加载/日期不对/已满/不可约”都不算约满，站点若回「还没到预约时间」也只当继续盯表；收尾打一条「抢场耗时明细」 | [schedule.mjs](../lib/schedule.mjs) 的 `heartbeatCadenceMs`／`RELEASE_LEAD_MS`／`RELEASE_WINDOW_MS`／`readSiteClockOffset`／`clockOffsetFrom`、[booking-flow.mjs](../lib/booking-flow.mjs#L403-L460) 的 `watchForSlot`／`inReleaseWindow`／`describeMissingTable`、[reserve.mjs](../reserve.mjs) 的窗口等待与耗时汇总、[order-page.mjs](../lib/order-page.mjs) 的 `WINDOW_FAILURE_HINTS`、[cli.mjs](../lib/cli.mjs) 的 `--rush-window`、[ui/index.html](../ui/index.html) 的定时输入（去掉了秒位、默认 `08:00`） | 2026-11-25 首枪成功后复盘：`--start-at` 以前填 08:00:49（界面有“秒”那一段），白让 49 秒；更要命的是若填 08:00:00 而站点数据晚 0.3~1 秒刷出，旧逻辑读到「未放场」会把**整个时段判死**（11-24 跑步机日志连续 3 次 `status=unknown` 就是这种）。现在窗口内的这些状态一律视为“再等等”，只有窗口结束才允许报约满；等待期心跳从 30 秒一条降到离定时 30 分钟外 10 分钟一条，日志不再动辄上千行。2026-11-25 现场补充：目标日期不可约时站点会把整张选场表藏起来（页面上只剩 5 个图例块、正文写着「最早于…可预约」），窗口内因此不再硬等表格，读不到就带上站点提示按“不可约”收手（`站点页面上没有这个时段的格子，按不可约处理（不再重试）`），不再 6 次 × 15 秒白等 |
| 识别服务与控制台端口与 V1 分开 | 见上表 | 两版可能同时跑，同端口会互相抢占或复用对方的识别服务 |
| 时段窗口随项目走：健身房与跑步机 11:00–22:00，乒乓球／羽毛球／网球 16:00–22:00；**前后端同一份数据**——控制台只画窗口内的格子，命令行／控制台写窗口外的时段当场报错 | [task.mjs](../lib/task.mjs) 的 `PROJECTS[*].slotWindow`／`slotWindowOf`／`slotWindowText`／`isSlotText`／`parseTimes(input, slotMinutes, window)`、[cli.mjs](../lib/cli.mjs)、[ui/start-args.mjs](../ui/start-args.mjs)、[ui/server.mjs](../ui/server.mjs) 的 `/api/state.slotWindows`、[ui/index.html](../ui/index.html) | 2026-12-03 早上按 `09:00-10:00` 抢羽毛球：那个时段当天根本不存在（羽毛球窗口 16:00 起，页面可见 `16:00-17:00…21:00-22:00`），26 秒白烧在不存在的时段上，轮到 `21:00-22:00` 时已经不可用；窗口数据来自 2026-12-03 的只读探针（当时健身房/跑步机 11:00 起、其余 16:00 起） |
| 时段顺序＝优先级：不再按时间排序，命令行与控制台都按你写的先后依次抢（第一个没抢到才轮到第二个） | [task.mjs](../lib/task.mjs) 的 `parseTimes`（已去掉 `sort`）、[ui/index.html](../ui/index.html) 的 chip ①②③ 徽标与 `.task-order` 总结行、[docs/booking-rules.md](booking-rules.md) | 用户要自己定优先级：当天可约的时段不多、先抢哪个是策略，不该由程序按时间排 |
| 控制台把「开始方式」收成一块并加确认弹窗：模式 chip（定时／立即）+ 一个可改的放场时刻（默认 `08:00`）+ 主按钮「开始抢场」，按下后弹窗列出每个任务的项目与优先级，确认才提交 | [ui/index.html](../ui/index.html) 的 `#startModes`／`#confirm`／`buildPayload()`，`#startNow` 已移除 | 用户反馈：定时时间填在上面、定时/立即按钮在下面，两处分散容易点错；抢场前需要一个能一眼核对「抢哪个场、什么顺序」的确认 |
| 跑步机（id 125）成为可约项目：半小时一格，时段按项目的格子长度校验；**晚间时段在“第二页”**：目标时段不在可见表头里时先点表头那个右箭头翻页再读表（`ensureTimeColumn`），日期比较改成比“几月几日”的数字而不是逐字相等 | [task.mjs](../lib/task.mjs) 的 `PROJECTS.slotMinutes`／`isSlotText`／`parseTimes(input, slotMinutes)`、[cli.mjs](../lib/cli.mjs)、[ui/server.mjs](../ui/server.mjs)、[ui/index.html](../ui/index.html)、[booking-flow.mjs](../lib/booking-flow.mjs#L345-L369) 的 `ensureTimeColumn`、[page-actions.mjs](../lib/page-actions.mjs) 的 `timeColumnState`／`clickTimeForward` 与 `inspectSlots` 的日期判定 | 站点把跑步机做成独立项目（0.5 小时为单位、每人每天最多 2 个连续时段），V1 只有 4 个项目且固定 1 小时一格。真实页面核对过表头与场地名（2026-11-23）。2026-12-01 跑步机连续 6 次「当前选中日期不是12月1日」的根因是**站点在 1–9 号写零填充 `12月01日`、而旧代码逐字比较**（所有项目都会中招）；同日还发现时段表被分页成两段（第一页 11:00–19:00，第二页 19:00–22:00，翻页不换 URL、没有回退箭头、也没有 `.ivu-page` 元素），不翻页的话晚间时段永远读不到。两条都在 [booking.test.mjs](../test/booking.test.mjs)、[booking-flow.test.mjs](../test/booking-flow.test.mjs) 有回归 |
| 运行收尾有交接：`--hold-open <秒>` 把浏览器留给人，并打一条 `本次结果 {...}` 给控制台显示结论卡片 | [run-state.mjs](../lib/run-state.mjs) 的 `holdBrowserOpen`／`parseResultLine`、[reserve.mjs](../reserve.mjs)、[ui/server.mjs](../ui/server.mjs)、[ui/index.html](../ui/index.html) | 只读检查与“只填不提交”原先只记一行日志就关窗口，用户看不清页面、也不知道结论。默认只读 30 秒、只填 600 秒（等你手动点提交）、出错或停止 120 秒、正常预约 0；交接期间不重复提交、不支付，点上「结束运行」随时收工 |
| 并行多任务：`--task 项目=时段[,时段][@放场时刻]` 可重复写（最多 4 个），一次登录、每个任务一个标签页、各自等自己的放场时刻（控制台填一个公共时刻，命令行可用 `--task …@时刻` 逐个覆盖）并同时开抢；一个任务失败不影响其它任务，`本次结果` 里一个任务一条 | [cli.mjs](../lib/cli.mjs) 的 `--task`／`parseTaskSpec`／`MAX_TASKS`、[task-runner.mjs](../lib/task-runner.mjs)、[reserve.mjs](../reserve.mjs) 的任务拆分与并发调度、[booking-flow.mjs](../lib/booking-flow.mjs) 的 `reservationPage` 认自己的 `runtime.page` | 用户要一个 21:00 的羽毛球场和一个 20:00 的跑步机同时抢。**不需要开两个 Chrome**：同一个 `.browser-profile` 不能被两个 Chrome 进程同时用（SingletonLock），各用一份 profile 就等于两个会话、同账号会被互相踢下线；两个进程还要重复解决识别服务归属、`.run-lock` 互斥、日志与停止开关分叉。2026-11-29 实测（同账号、同一浏览器、两个标签页同一瞬间提交）：乒乓球 20:00-21:00 出单 `D261129002085`、一层健身房 21:00-22:00 出单 `D261129002087`，两条链路真的重叠，没有 401、没有被判重复预约、没有掉线——读侧（6 轮并发刷新 + 接口 + cookie 指纹）与写侧都被站点接受。识别服务单实例也能并发（同一张图 3 连发各 ≈0.72 秒），所以不额外起多个实例。控制台（P3，2026-11-29）也能开多个任务：任务卡片可加/删、每张卡片选自己的项目与时段、想用别的放场时刻就在那张卡片里单独填（留空则用页面上的公共时间）；上限取自 `/api/state` 的 `maxTasks`，参数拼装与校验在 [ui/start-args.mjs](../ui/start-args.mjs) |

| 出问题时不再假装成功：重试用尽仍没约上 → `本次结果` 的 `book_failed`（退出码 1、控制台显示失败）；提交之后出错 → `needs_manual`（退出码 1，提示人工核对，且不再重试提交） | [task-runner.mjs](../lib/task-runner.mjs) 的 `summarizeTaskResults`／`shouldExitNonZero`、[booking-flow.mjs](../lib/booking-flow.mjs#L633-L645) 的 `settleSubmittedOrder` 边界、[reserve.mjs](../reserve.mjs)、[ui/index.html](../ui/index.html) 的 `RESULT_LABELS` | 2026-12-01 审查发现：`not_booked` 走 `no_booking`、退出码 0，控制台徽章是绿色的“已完成”，用户会以为约上了；另外提交后任何 `throw` 都会逃出重试循环，既没核验也没提示。现在“没约上”与“需要人工核对”都显式报出来 |
| 运行锁能自愈、识别服务起不来不再崩 | [run-state.mjs](../lib/run-state.mjs) 的 `acquireRunLock`（残留锁按 pid 探活接管）、[captcha-service.mjs](../lib/captcha-service.mjs)（`spawn` 同步抛兜底、端点尾斜杠归一、复用已有实例时写明“复用它”）、[cli.mjs](../lib/cli.mjs)（参数错误走 exit 2） | 审查发现：崩溃留下的 `.run-lock` 只能手删（提示语还教用户手删——若子进程还活着，手删就成了两进程并发）；受限环境里 `spawn` 会**同步抛** `EPERM`，原来会让整个进程崩掉、连“转人工”都走不到；`--captcha off` 时 `runtime.solver` 是 `undefined`（不是 `'failed'`），被误当成“可以自动答题”，人工窗口还被压到 6 秒 |
| 控制台只服务本机页面 | [ui/server.mjs](../ui/server.mjs) 的 `originAllowed`／`starting`／分块行缓冲、[ui/start-args.mjs](../ui/start-args.mjs) 的类型与范围校验 | 审查发现：任意网页一个 `fetch` 或一个自动提交的 `<form>` 就能触发真实预约（没有 Host/Origin 校验、`/api/start` 不要求 JSON、去重只靠 `state.child`）；`本次结果` 行被 stdout 分块切断时会静默丢掉结论卡片；`times`／`holdOpen` 形状不对会变成英文栈或把 `-1` 塞给子进程 |
| 窗口级拒绝有 90 秒宽限、恢复分支先排除旧记录 | [booking-flow.mjs](../lib/booking-flow.mjs#L713-L741) 的拒绝分支与 `WINDOW_RETRY_GRACE_MS`、[booking-flow.mjs](../lib/booking-flow.mjs#L744-L772) 的恢复分支 | 审查发现：站点若回「还没到预约时间」而窗口已过（放场比我们晚十几秒），整个时段会被判死；恢复分支原来排在明确拒绝之前、也不区分“开跑前就存在的记录”，会把被别人抢走的情况误记成成功 |

另外，[page-actions.mjs](../lib/page-actions.mjs) 里方肇周羽毛球（项目 120）优先 12 号及以上场地、避开 8／11 号的选场偏好，是从 V1 工作区导入的现场行为，不属新增差异；`lib/task.mjs` 的 tennis 未设 `requiresCompanion`。

## 已知风险（2026-12-01 审查后）

- [checkOrders](../lib/booking-flow.mjs#L472-L485) 把读取失败转为 `null`：失败时仍会继续提交，只记一条 `读取站点预约记录失败，本次不据此判断` 并附「可能需要重新登录」的提示；[readOrders](../lib/orders.mjs#L59-L80) 未遍历分页。加载中不能当作空表；即使读到当前页，也不能证明完整历史没有冲突。
- 定时起跑路径 [bookAttempt](../lib/booking-flow.mjs#L539-L640) 跳过即时查单（只在重试时才查）；预查只记录冲突提示。这与普通路径不同。
- 订单页未出现时，[恢复分支](../lib/booking-flow.mjs#L744-L772) 只在**排除掉开跑前就存在的记录**（基线 tradeNo 差集）之后才可能报成功；它现在排在明确拒绝之后，记录里显示未支付／待支付时收成 `needs_manual`、不再当成功。仍未覆盖：同一时段里本次新产生但**属于别的项目**的记录仍可能被当成本次成功——站点记录没有可靠的“本次动作”标识，这种情况要人工核对。没有找到记录不等于确认未建单。
- 提交之后出错（[booking-flow.mjs#L633-L645](../lib/booking-flow.mjs#L633-L645)）一律收成 `needs_manual`、不再重试提交；这是刻意的取舍：宁可人工核对，也不重复下单。
- 控制台 `/api/*` 只接受本机 Host 与同源 Origin（[ui/server.mjs](../ui/server.mjs) 的 `originAllowed`），并拒绝非 JSON 的 `/api/start`；这不是鉴权，本机其它程序仍可直接调用。
- 单独审核查单三态、定时首轮、提交／支付后的重试边界、结果分类与启动模式；不要把这些行为调整混进模块搬迁。

## 验证入口

| 类型 | 命令或入口 | 范围 |
| --- | --- | --- |
| 默认测试 | `npm test` | 收集 [test/](../test/) 下的 `*.test.mjs`；包含纯逻辑、模拟 DOM、环回 HTTP、本地识别样本与 Chrome fixture。注意 Chrome 子分支可能只打印跳过，不一定计入 Node 的跳过汇总。 |
| 离线冒烟 | `npm run test:browser` | [browser-smoke.mjs](../test/browser-smoke.mjs) 使用临时 Chrome 和拦截页面；验证同／新标签订单接续、只提交和支付一次、场地被抢时停手不支付。不由 `npm test` 收集，也不驱动 `reserve.mjs`，因此覆盖不到 `bookAttempt` 的编排。 |
| 站点只读 | `--dry-run` | 仍启动真实浏览器、访问预约站点并可能需要登录；不是常规测试，不用于替代离线验证。**今天不要再跑选场/提交类现场操作时，这个也要停**（它会读表、会登录）。 |
| 文档锚点 | `npm run check:anchors` | 扫 `docs/*.md` 与 `AGENTS.md` 里的 `#L` 锚点，检查目标文件在、行号没超范围。**只校验范围，判断不了锚点是否还指着对的内容**——重组或插入代码后仍要人工抽查（加 `--show` 会打印每个锚点落在哪一行）。纯离线、不需要 Chrome；改动 `lib/` 里的行数后先跑它。 |
| 真实订单运维 | [退订脚本](../test/_cancel-order.mjs) | 必须传订单号；没有预览模式；不进常规测试，真实操作另行授权。 |

Windows 本机使用 Node.js 22.15+、Playwright 和已安装的 Chrome。部分测试还依赖本机 Python、[captcha_bridge/](../captcha_bridge/) 下的 `vendor/` 和 `samples/`。这些本地依赖及现场样本不纳入 Git；仅克隆源码并 `npm ci` 后，还不能直接复跑所有测试。原使用说明、人工操作流程和历史记录留在原工作区，不随克隆分发。
