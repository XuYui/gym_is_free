# 站点地图：怎么进、每页是什么

给下一个 agent 减少探查成本。所有 URL 都相对 `https://ggtypt.nju.edu.cn`（`SITE`，见 [task.mjs](../lib/task.mjs)）。
标注含义：**[代码]** = 仓库源码里的常量；**[探针]** = 2026-11-25 ~ 12-03 只读探针实测；**[待验证]** = 还没看过，要用就自己探（配方见 [施工笔记](handoff-notes.md) 第 5 节）。

## 0. 一图流

```
未登录 ──开任意受保护页──> authserver.nju.edu.cn/authserver/login?service=…
                              （账号密码 + 滑块，脚本 autoLogin + slider 处理）
/venue/login  [代码 login.mjs + 探针]
  ├─ 未登录：302 到 authserver；登录完回到 /venue/login
  └─ 页面上有 <a>统一身份认证登录</a> 闸门 → 点一次 → ?oauth_token=…
                                        → /venue/home   [探针 12-01]

/venue/home  [探针]  顶部导航：首页 / 场馆介绍 / 规章制度 / 场地预约 / 预约记录 / 同伴管理 / 场地验票 / 使用须知
   └─「场地预约」→ /venue/venue-introduce   馆场列表；要加新项目就从这里进
   └─「预约记录」→ /venue/orders            历史订单（脚本用它查重）

/venue/venue-introduce  [探针]  场馆 + 各场馆的场地项目（羽毛球场/乒乓球/跑步机/健身房/网球场…）
   └─ 选中项目 → /venue/venue-reservation/<项目id>   ← 选场表（预约界面）
        选场 + 勾须知 + 提交
           └─ 站点弹「点选验证码」（.verifybox），回执走 /captcha/check
                └─ 通过 → /venue/venue-reservation/<订单号>?tradeNo=D…  ← 订单信息（支付界面）
                      └─ 点「支付」→ 0 元支付完成 → 正文「您已经成功预约」
```

## 1. 页面表

| 页面 | URL | 怎么进去 | 关键 DOM／特征 | 用途与坑 |
| --- | --- | --- | --- | --- |
| 站点登录路由 | `/venue/login` **[代码]**（[login.mjs](../lib/login.mjs)） | 未登录时被丢过来 | 页脚容器里有 `<a>统一身份认证登录</a>` 闸门 **[探针]** | 闸门点一次即走 OAuth（`?oauth_token=…`）→ `/venue/home`；脚本的 `findSiteLoginGate` / `clickSiteLoginGate` / `ensureAtTarget` 处理。首页那句「使用南京大学统一身份认证账号和密码登录。」**不是**闸门 |
| 统一身份认证 | `authserver.nju.edu.cn/authserver/login?service=…` | 未登录访问站点任意受保护页会 302 到这里 | 账号密码 + **滑块** | 滑块由 [slider.mjs](../lib/slider.mjs) + 识别服务（18775）自动解；登录完回 `service` 指的那一页 |
| 首页 | `/venue/home` **[探针]** | 登录后 | 标题「首页-智慧场馆管理系统」；顶部导航 8 项 | 导航文案是入口索引；「场地预约」跳的是 `venue-introduce` 而不是预约页 |
| 馆场/项目列表 | `/venue/venue-introduce` **[探针]** | 首页导航「场地预约」 | 场馆卡片 + 每个场馆下的场地项目 | **加新项目从这里进**（或直接读接口，见第 3 节）：拿到项目 id 才能拼预约页 URL |
| **选场表（预约界面）** | `/venue/venue-reservation/<项目id>` **[代码]**（[booking-flow.mjs](../lib/booking-flow.mjs) 的 `target`） | 由列表点进去／直接拼 URL | 日期条 `.date_box_title`（「选择日期」+ 站点提示如「最早于12月02日 08:00可预约」）；表外壳 `.ivu-table-wrapper.reserveTable` > `.ivu-table-body` > `table` + `.spaceTable`（冻结的「场地」列）；时间表 thead 是 `HH:MM-HH:MM` 列；格子 `tbody .reserveBlock`（class 含 `free`/`reserved`/`selected`）；表尾列可能是 `colspan=2` | 选场、读须知都在这一页。**跑步机是半小时一格且分两页**（第二页 19:00–22:00，翻页不换 URL、没有 `.ivu-page`，只有表头 `arrowWrap` 里一个右箭头）；已过点的时段不显示，窗口随项目不同（见第 2 节） |
| 点选验证码 | 同一页的弹层 | 提交后站点弹出 | `.verifybox` 图 + 提示字 | 回执走 `/captcha/check` **[代码]**（[captcha.mjs](../lib/captcha.mjs) 的 `CHECK_URL_HINT`）；`{errorCode:1,errorMsg:"success"}` 才算过 |
| **订单信息（支付界面）** | `/venue/venue-reservation/<订单号>?tradeNo=D…` **[探针]** | 提交成功后在**新标签页**打开 | 正文「订单信息 / 请您支付：¥ 0 元 / 取消订单 / 支付 （Ns）」+ 明细行（场馆、日期、项目、场号时段） | 0 元也要点「支付」；**倒计时约 60 秒**，归零后站点自动取消订单、场次放回公开池；终态文案「您已经成功预约」/「您已成功取消预约」。`orderTradeNo` 只认本站 origin + `/^D\d+$/`（[order-page.mjs](../lib/order-page.mjs)） |
| 预约记录 | `/venue/orders` **[代码]**（[orders.mjs](../lib/orders.mjs) 的 `ORDERS_URL`） | 首页导航「预约记录」 | 订单列表（可翻页） | 脚本用它查重／核对；页面变体还有 `?tradeNo` 的单据页 |
| 同伴管理 | **[待验证]** | 首页导航 |  | 站点侧同伴要先加好，脚本只选不新建 |
| 场地验票 / 规章制度 / 场馆介绍 / 使用须知 | **[待验证]** | 首页导航 |  | 使用须知正文也能从接口读（见第 3 节） |

## 2. 项目 id 与时段窗口

id 用 `GET /venue-server/api/front/website/venues?page=0&size=10` 一次拿全（**[探针]**，2026-11-25 就是用这个找到跑步机的）。
**窗口与格子长度只有下面 5 个是实测的**，其它项目要用先探：

| 项目 | id | 场馆 | 窗口 | 格子 |
| --- | --- | --- | --- | --- |
| 一层健身房 | `129` | 仙林校区方肇周体育馆 | 11:00–22:00 **[探针 12-03]** | 1 小时 **[探针]** |
| 跑步机 | `125` | 仙林校区方肇周体育馆 | 11:00–22:00 **[探针 12-03]** | **半小时**，两页 **[探针 12-01]** |
| 乒乓球 | `124` | 仙林校区方肇周体育馆 | 16:00–22:00 **[探针 12-03]** | 1 小时 **[探针]** |
| 羽毛球 | `120` | 仙林校区方肇周体育馆 | 16:00–22:00 **[探针 12-03]** | 1 小时 **[探针]** |
| 室外网球场 | `153` | 仙林校区室外场地 | 16:00–22:00 **[探针 12-03]** | 1 小时 **[探针]** |
| 匹克球 / 负一层健身房 / 教职工健身房（国会） | `146` / `162` / `165` | 仙林校区方肇周体育馆 | 未实测 | 未实测 |
| 室外匹克球 / 信息中心北篮球场 | `145` / `144` | 仙林校区室外场地 | 未实测 | 未实测 |
| 羽毛球 / 健身房 / 健身房跑步机 | `126` / `130` / `128` | 仙林校区四组团体育馆 | 未实测 | 未实测 |
| 羽毛球 / 北园室外篮球场 / 南园室外篮球场 / 室外排球场 / 北园北匹克球场 | `127` / `142` / `143` / `156` / `160` | 鼓楼校区体育馆 | 未实测 | 未实测 |
| 乒乓球房 / 健身房 / 健身房跑步机 / 游泳馆 / 体操房 | `132` / `131` / `133` / `137` / `161` | 鼓楼校区吕志和游泳馆 | 未实测 | 未实测 |
| 乒乓球 / 羽毛球 / 健身房 / 舞蹈房 / 风雨球场（匹克球/网球/篮球）/ 健身房跑步机 | `136` / `135` / `150` / `163` / `157` / `154` / `155` / `170` | 浦口校区左涤江运动馆 | 未实测 | 未实测 |
| 羽毛球 / 乒乓球 | `167` / `168` | 苏州校区文体中心体育馆 | 未实测 | 未实测 |
| 网球场 / 匹克球 / 西区篮球场 / 笼式足球 | `171` / `172` / `173` / `174` | 苏州校区室外场地 | 未实测 | 未实测 |

**加一个新项目的完整流程**：① 拿 id（接口或 `venue-introduce` 点进去）；② 只读探针读 `/venue/venue-reservation/<id>`，记下时间表表头（窗口）与格子长度、有没有第二页；③ 写进 [task.mjs](../lib/task.mjs) 的 `PROJECTS`（`slotMinutes` + `slotWindow`）；④ 补一条 [booking.test.mjs](../test/booking.test.mjs) 的夹具 / 窗口断言；⑤ 控制台与命令行会自动跟着 `/api/state.slotWindows` 与 `slotWindowOf` 走。

## 3. 接口（省掉点页面的功夫）

| 接口 | 说明 |
| --- | --- |
| `GET /venue-server/api/front/website/venues?page=0&size=10` **[探针]** | 场馆 → `siteList[]{id, siteName}`，找项目 id 最快 |
| `GET /venue-server/api/reservation/day/info` **[探针]** | 当天放场/状态数据（我的只读探针用它比对表头；参数形态看 `test/_probe-parallel.mjs`） |
| `GET /venue-server/api/front/website/protocols/code/WEBSITE_DECLARE` **[探针]** | 使用须知正文（0.5/1 小时、08:00 开放、提前 1 小时取消等规则的出处） |
| `/captcha/check` **[代码]** | 点选验证码回执 |
| `/venue-server/api/reservation/order/submit`、`/venue-server/api/orders/mine` **[待验证，来自已归档的 V2 平行实现]** | 提交订单／我的订单的接口形态；**V2 那套已归档到 `archive/v2-impl` 分支、不在现行链路里**，要用先自己探一遍再加进代码 |

## 4. 这份地图怎么维护

- 探针配方与坑：见 [施工笔记](handoff-notes.md) 第 5 节（起 18775 识别服务 → 用 `.browser-profile` + `channel:'chrome'` → 先 `goto(SITE)` 再 `autoLogin` → 只读读表）。
- 只读探查也算现场操作，要用户当次授权；探针脚本放 `test/_probe-*.mjs`（被 `.gitignore` 忽略）。
- 读到新东西就回来改这份表，并只写**实际看到过**的（拿不准的标 [待验证]）。
