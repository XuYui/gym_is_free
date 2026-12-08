# 场地预约助手

一个在**自己电脑上**跑的小工具：用你自己保存的账号密码自动登录南京大学场馆预约网站，自动完成滑块与文字点选验证码，按你选的日期和时段去抢场、提交订单并完成 0 元支付；也可以只做只读检查（不选场、不提交）或只填不提交。

两个入口：网页控制台（点几下就行）和命令行（支持多任务并行）。附带的文档里写了模块地图、站点每一页的结构和历年踩坑记录，方便接手继续开发。

> **先读这段**
> - 只用于本人账号的正当预约，请遵守场馆网站的使用条款；站点要求人机验证时，由你在浏览器窗口里完成，本项目不绕过验证。
> - 真实的选场、提交、支付都属于**现场操作**，请只在明确打算约的那一次运行里执行。站点要求**提前 1 小时**取消，一旦约上当晚的场就撤不掉，别拿真实时段做"顺手试一下"。

## 需要什么

| 依赖 | 说明 |
| --- | --- |
| Windows 10/11 | 保存密码用的是 Windows DPAPI，启动器是 `.cmd`；目前不支持 Linux/macOS 的凭据保存 |
| Node.js ≥ 22.15 | 运行脚本 |
| Chrome 或 Edge | 默认用系统装的 Chrome。这台机器没装 Chrome 时：在 `config.local.json` 里写 `"browser": "msedge"`（Windows 自带 Edge），或 `npx playwright install chromium` 后写 `"browser": "chromium"`；命令行也可以直接 `--browser msedge` |
| Python 3.10+（可选） | 只有想让脚本自动认验证码时才需要，见下文 |
| 本机时区 | 任意时区都行，不用改系统设置：日期、时段、放场时刻和浏览器都按上海时间（`Asia/Shanghai`）算。本机时区不是上海时区时，`检查环境.cmd` 和启动日志会写出上海当前时间——别照着本机时钟判断"今天还早"，站点那边可能已经过点 |

## 安装

**先自检**：双击仓库根目录的 `检查环境.cmd`（不需要 Node），它逐项告诉你缺什么、给出安装命令。干净机器上通常要先装 Git 与 Node ≥ 22.15：

```powershell
winget install --id Git.Git -e
winget install --id OpenJS.NodeJS.LTS -e        # 装完关掉终端重开
```

然后：

```powershell
git clone https://github.com/xiaolu7096/gym_is_free.git
cd gym_is_free
npm install                        # 会下载 playwright 与它自带的浏览器（约 200MB）
npm test                           # 期望 0 失败
npx playwright install chromium    # 只用系统 Chrome 的话可以跳过
```

没有 winget / 没有管理员权限 / 下载慢的替代做法（便携版、用户级安装、npm 镜像、跳过浏览器下载）见 [新机器上手](docs/setup-on-new-machine.md) 第 1 节。

保存登录信息（学号 + 密码，用 DPAPI 加密后存在本机 `credentials/`，不会进 Git）：

```powershell
.\保存登录密码.cmd                  # 双击运行，或在 PowerShell 里执行
```

## 用法一：网页控制台（推荐）

```powershell
npm run ui
```

默认端口是 `18776`：被别的程序占用时，启动日志会自己往后找一个（最多 10 个），**以日志里打印的地址为准**；也可以用 `npm run ui -- --port 18800` 或环境变量 `UI_PORT` 指定（显式指定的端口被占用就直接报错，不会偷偷换）。

然后浏览器打开 <http://127.0.0.1:18776> ：加一个或多个任务（项目 + 日期 + 时段，多个时段按顺序即优先级）→ 选开始方式（立即开始 / 到点开抢 / 只读检查 / 只填不提交）→ 点「开始抢场」。

几个要点：

- **同伴**：乒乓球、羽毛球这类项目必须指定同伴，而且这个同伴得**先在网站的"同伴管理"里用对方学号添加过**（只需加一次）。在控制台里填一次就会记到本机的 `config.local.json`，下次自动带出，也可以随时在框里改。
- **只读检查**：会登录、会读场地表，但不会选场、不会提交，也不会支付。适合先确认点位和时段。
- **只填不提交**：脚本把场地、同伴、须知都填好，然后**保持浏览器打开**，由你亲手点提交。
- 开始按钮上方有一行红色提醒：如果之前开过 VPN/代理，把系统代理也一并关掉，否则浏览器连站点都打不开。

## 用法二：命令行

```powershell
# 单个任务：羽毛球 21:00-22:00，早上 8 点开抢，同伴张三
npm run reserve -- --project badminton --time 21:00-22:00 --companion 张三 --auto-login --start-at 08:00

# 多个任务并行（最多 4 个）
npm run reserve -- --task badminton=21:00-22:00 --task treadmill=20:00-20:30 --auto-login

npm run reserve -- --help        # 全部参数
```

常用参数：

| 参数 | 作用 |
| --- | --- |
| `--project` / `--time` | 单个任务的项目与时段（可用逗号给多个时段） |
| `--task 项目=时段[,时段]` | 一个任务，可重复传，实现并行 |
| `--companion 姓名` | 同伴姓名（需要同伴的项目必填，或用配置文件里的默认值） |
| `--dry-run` | 只读检查：登录、读表，不选场不提交 |
| `--prepare-only` | 只填不提交，填好后留给你手动提交 |
| `--start-at 08:00` | 到点开抢；填的时刻已过点则自动安排到明天 |
| `--rush-window 20` | 放场前后盯表的窗口秒数（默认 20） |
| `--retries 6` | 每个时段的尝试次数（1–8，默认 6；每次都会重新读表换一个空场） |
| `--hold-open 60` | 结束后把浏览器多留 60 秒，方便你看清楚页面 |
| `--browser chrome\|chromium\|edge` | 用哪个浏览器 |

项目键：`gym`（一层健身房）、`pingpong`（乒乓球）、`badminton`（羽毛球）、`tennis`（室外网球）、`treadmill`（跑步机）。

## 本机私有配置（可选）

把示例复制成 `config.local.json`（这个文件名已在 `.gitignore` 里，不会上传）：

```powershell
Copy-Item config.local.example.json config.local.json
```

```json
{
  "companion": "张三",
  "captchaSolverDir": "D:\\你的识别项目目录",
  "browser": "chrome",
  "v1Path": "..\\court_helper_ds"
}
```

| 字段 | 作用 |
| --- | --- |
| `companion` | 常用同伴姓名：控制台、交互菜单、命令行都会拿它当默认值。只有乒乓球、羽毛球、四组团羽毛球需要同伴，且姓名要和场馆网站「同伴管理」里显示的**完全一致** |
| `captchaSolverDir` | 验证码识别用的外部项目目录，见下节（等价于环境变量 `TEXT_SELECT_CAPTCHA_DIR`） |
| `browser` | 用哪个浏览器跑：`chrome`（默认）/ `msedge` / `chromium`。机器上没装 Chrome 就填 `msedge` |
| `v1Path` | 只在读文档时用得到：老版本（V1）工作区的位置，源码和文档里不再写死绝对路径 |

## 自动识别验证码（可选）

**不装也能用**：脚本认不出验证码、或识别服务没起来时，会转成人工——你在浏览器窗口里点完那几个字、拖完滑块，脚本在同一次尝试里接着往下走。登录滑块和提交后的文字点选都是这个规则。

想让它自己认，要凑齐下面三样（缺哪样就退回人工，不会因此报错退出）：

1. **Python 3.10+** 和识别服务的依赖：

   ```powershell
   pip install -r captcha_bridge/requirements.txt
   ```

   这个文件里装着文字点选要的 `ddddocr`、滑块拼图要的 `No-Puzzle-Captcha`，以及 `numpy` / `opencv-python` / `onnxruntime`。仓库不带 `captcha_bridge/vendor/`（本机缓存，约 85MB），装了 pip 版就够。
2. **一个外部识别项目目录**（只有文字点选需要它）：里面要有 `src/utils/yolo_onnx.py` 和 `model/best_v3.onnx` 这类文件，把它配到本机 `config.local.json` 的 `captchaSolverDir`（或环境变量 `TEXT_SELECT_CAPTCHA_DIR`）。**滑块只靠上面的 pip 依赖就自动；没配这个目录时，服务照常启动，只有文字点选转人工**。
3. 不用手动开服务：脚本按需自己拉起（识别服务端口 `18775`，与老版本的 `18765` 分开）。

## 目录结构

| 路径 | 作用 |
| --- | --- |
| `reserve.mjs` | 组合根：解析参数 → 建任务 → 并发调度 → 收尾交接 |
| `interactive.mjs` | 双击 `启动预约助手.cmd` 进入的交互菜单 |
| `ui/` | 网页控制台：`server.mjs`（本地 HTTP + 启停 + 日志转发）、`index.html`（任务卡片与结果卡）、`start-args.mjs`（请求 → 命令行参数） |
| `lib/` | 站点适配与业务：`login` / `slider` / `captcha*`（登录与验证码）、`page-actions`（读表、选场、提交、订单页）、`order-page`（订单核验、支付、拒单分类）、`booking-flow`（登录等待 → 盯表 → 下单编排）、`schedule`（定时与放场窗口）、`task`（项目表、时段校验）、`task-runner`（并行调度）、`orders` / `ledger`（记录与账本）、`cli` / `run-state` / `local-config`（参数、运行态、本机配置） |
| `captcha_bridge/` | 可选的文字点选识别服务（Python） |
| `tools/` | 保存登录密码等本机脚本 |
| `test/` | 离线测试（jsdom 夹具 + `node:test`）与浏览器冒烟 |
| `docs/` | 架构、站点地图、排障索引、施工笔记、抢场改造清单 |

## 测试

```powershell
npm test                 # 离线单元测试
npm run test:browser     # 浏览器冒烟（需要本机有 Chrome/Chromium/Edge）
npm run check:anchors    # 检查文档里 #L 行锚点是否还对得上代码
```

新克隆的仓库里没有 `captcha_bridge/samples`（本机抓的样本）和 `captcha_bridge/vendor`（识别库），用到它们的用例会自己跳过、不算失败；本机没装 Chrome 时浏览器相关用例同样只打印跳过。

## 在别的机器上跑：它会动到什么

- **只写本仓库目录**：`credentials/`（学号 + DPAPI 加密的密码）、`.browser-profile/`（浏览器会话）、`logs/`（现场日志，含 `logs/captcha-solver.log`）、`config.local.json`、`ui/.stop`、`.run-lock`。不写注册表、不装系统服务、不改系统代理、不读别的目录。
- **只连两处**：场馆站点 `https://ggtypt.nju.edu.cn`（含统一身份认证的 `authserver.nju.edu.cn`）和本机 `127.0.0.1:18775`／`18776`。没有遥测、没有第三方上报。
- **只在你自己执行时才动的三条命令**：`npm install`（装到 `node_modules/`）、`npx playwright install chromium`（浏览器下载到用户目录，约 150MB）、`pip install -r captcha_bridge/requirements.txt`（装进你的 Python 环境）。
- **密码**：磁盘上只有 DPAPI 密文，绑"当前 Windows 用户"，换设备或换 Windows 账号都解不开；明文只在运行期间的内存里，日志里也不会出现。所以每台设备都要重新保存一次。
- **账号安全**：只对**金额 0 元**的订单自动支付（非 0 元会立刻停下）；提交之后出错一律转人工核对、不重复提交；自动登录失败一次就转人工，不会反复试密码把账号试锁。
- ⚠️ **同一个账号不要在两台设备上同时跑**：同一个浏览器配置在同一账号下会互相踢下线，也可能抢到重复订单。要么轮流用，要么固定在一台上跑。
- `credentials/` 和 `.browser-profile/` 按凭据对待：不要拷给别人、不要放进共享盘或网盘、不要提交。关闭系统代理后再跑（VPN 关了也要把代理服务关掉，控制台按钮上方也有一行红字提醒）。

## 什么不会被提交

`credentials/`（账号与加密密码）、`.browser-profile/`（浏览器会话）、`logs/`（现场日志）、`config.local.json`、`.v2-state/`、`test/_*.mjs`（现场探针）、`captcha_bridge/samples|vendor/`、`node_modules/` 都在 `.gitignore` 里。

所以**克隆到新设备后需要重新保存一次登录密码**（`.browser-profile/` 也一样：首次运行会重新走一次登录）。

## 更多文档

- [docs/setup-on-new-machine.md](docs/setup-on-new-machine.md)：**换一台新机器**（哪怕是干净系统）时按这份配：先跑 `检查环境.cmd` 自检，再按第 1 节装依赖、配配置、对故障表
- [docs/architecture.md](docs/architecture.md)：模块地图，按"要改什么"排
- [docs/site-map.md](docs/site-map.md)：从登录到支付，每一页的入口、URL、关键 DOM 与项目 id
- [docs/troubleshooting.md](docs/troubleshooting.md)：出问题先看这里
- [docs/handoff-notes.md](docs/handoff-notes.md)：站点行为、沙箱权限、并发与验收的踩坑经验
- [docs/rush-optimization.md](docs/rush-optimization.md)：抢场链路的改造清单与验收口径
- [docs/booking-rules.md](docs/booking-rules.md)：预约业务规则
- [docs/review-2026-12-01.md](docs/review-2026-12-01.md)：全项目审查报告（修了什么、哪些是故意不修）
- [AGENTS.md](AGENTS.md)：给 AI agent 的入口与边界（在这个仓库里用 agent 改代码时先让它读这份）

## 许可与责任

仅供个人学习与本人预约使用，请遵守场馆网站的使用条款。本项目不提供任何保证，使用造成的后果由使用者自负。
