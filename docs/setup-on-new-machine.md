# 新机器上手（给 agent 读的配置指南）

这份文档写给**在一台新机器上接手这个仓库的 agent**：读完就能把项目配到能跑，遇到已知的坑直接对表。人类读者看 [README](../README.md) 更舒服。

## 0. 先搞清楚这是什么

- 本仓库是南京大学场馆预约助手：自动登录（账号密码 + 滑块）→ 过文字点选验证码 → 抢场 → 提交订单 → 0 元支付，另带一个本机网页控制台。能跑通的前提是**有本人在场馆网站可用的账号**。
- 一切现场动作（登录、读表、选场、提交、支付）都会真的打到站点。**新机器上的第一次运行只允许 `--dry-run`（只读检查），而且要先问用户这一次是否授权**；不要拿真实时段做测试（站点要求提前 1 小时取消）。
- 你已经拿到的是「发布用」仓库：本机凭据、浏览器会话、日志、`config.local.json`、`captcha_bridge` 的样本和第三方依赖都**不在**里面，需要按下面重新准备。

## 1. 干净机器：从零配到能跑

目标机器上**什么都没装**也能配好。按下面顺序走，每一步都有可核对的输出；卡住就查 §7。

| 依赖 | 必备？ | 缺了会怎样 | 一行装（有 winget 时） |
| --- | --- | --- | --- |
| Git | **必备** | 克隆不下来 | `winget install --id Git.Git -e` |
| Node.js ≥ 22.15 | **必备** | 什么都跑不了 | `winget install --id OpenJS.NodeJS.LTS -e` |
| Chrome（系统自带 Edge 也行） | **必备** | 浏览器起不来 | `winget install --id Google.Chrome -e`；有 Edge 就跳过，改用 `--browser msedge` |
| Python 3.10+ | 可选 | 只能人工点验证码 | `winget install --id Python.Python.3.12 -e` |
| 外部识别项目目录 | 可选 | 文字点选转人工 | 见 §5.1（要人提供，不能从网上搜） |

### 1.1 先自检（30 秒，不写任何文件）

双击仓库根目录的 `检查环境.cmd`，或：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File tools\check-env.ps1
```

它逐项打印 `[ OK ] / [MISS] / [BLOCK]`：`[BLOCK]` 必须先装（脚本退出码 1，末尾直接给安装命令），`[MISS]` 都是可选项。刚克隆下来通常看到 `[BLOCK] 没有 Node.js`、`[BLOCK] 没有 Git`。

### 1.2 装依赖（按这台机器的情况三选一）

1. **有 winget（Win10 1809+ / Win11）**：用上表的「一行装」，装完**关掉所有 PowerShell 窗口再重开**（PATH 才会生效），然后重跑 1.1 自检。
2. **没有 winget**：用官网安装包。
   - Node LTS：<https://nodejs.org/zh-cn/download> → Windows Installer (`.msi`)，安装时勾 "Add to PATH"
   - Git：<https://git-scm.com/download/win> → 64-bit Git for Windows Setup
   - Chrome：<https://www.google.cn/chrome/>（有 Edge 可以不装）
3. **没有管理员权限**：用便携版，全部放用户目录。
   - Node：`node-vXX-win-x64.zip` 解压到 `%LOCALAPPDATA%\node`，然后把这个目录加进用户 PATH：
     ```powershell
     $p = [Environment]::GetEnvironmentVariable('Path','User')
     [Environment]::SetEnvironmentVariable('Path', $p + ';' + "$env:LOCALAPPDATA\node", 'User')
     ```
     重开终端后 `node -v` 应出版本号。
   - Git：`PortableGit-*.7z` 解压即用（需要时把 `...\PortableGit\cmd` 加进 PATH）。
   - Chrome：安装包支持「仅为我安装」，不需要管理员。

> 用 nvm-windows / fnm / volta 管 Node 也行，只要 `node -v` ≥ 22.15、`npm -v` 能跑。

### 1.3 克隆、装依赖、跑测试

```powershell
git clone https://github.com/xiaolu7096/gym_is_free.git
cd gym_is_free
npm install                   # 会下载 playwright 与它自带的浏览器（约 200MB）
npm test                      # 期望：fail 0（干净机器：155 tests / 152 pass / 3 skipped）
npm run check:anchors         # 期望：55 个锚点通过
```

- `npm install` 只装依赖，不碰站点、不写凭据。
- 源慢或装到一半超时：`npm config set registry https://registry.npmmirror.com` 后重试（还原：`npm config delete registry`）。
- 不想下 Playwright 自带浏览器（本机有 Chrome/Edge 就够）：先 `$env:PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD='1'` 再 `npm install`，运行时用系统 Chrome 或 `--browser msedge`。
- 测试纯离线（jsdom 夹具），不需要登录、不碰站点；缺 Python/识别样本时会自动跳过对应用例，所以 `skipped` 数量会变——**只看 `fail 0`**。

### 1.4 验收：本机能跑（三条都过再往下）

```powershell
node -v                                                  # >= v22.15
npm test 2>&1 | Select-String '^ℹ (tests|pass|fail)'      # fail 0
npm run reserve -- --help                                # 打印参数表，不访问站点
```

## 2. 浏览器

- 默认找系统里的 **Chrome**。这台机器只有 Edge 或只装了 Chromium 时，在 `config.local.json` 里写 `"browser": "msedge"` 或 `"browser": "chromium"`（见 §3）。
- 只有 Chromium 且还没装：`npx playwright install chromium`。
- 自检脚本会打印实际找到的浏览器路径，`--browser` 可用 `chrome` / `msedge` / `chromium`。

## 3. 本机私有配置 `config.local.json`（不提交、不分享）

把 `config.local.example.json` 复制成 `config.local.json` 再改：

```json
{
  "companion": "张三",
  "browser": "chrome",
  "captchaSolverDir": "D:\\路径\\Text_select_captcha",
  "v1Path": "..\\court_helper_ds"
}
```

| 字段 | 什么时候需要 | 说明 |
| --- | --- | --- |
| `companion` | 想用交互菜单/控制台自动带出同伴 | 乒乓球、羽毛球**必须**有同伴，且对方学号要先在站点「同伴管理」里加过 |
| `browser` | 不用 Chrome | `chrome` / `msedge` / `chromium` |
| `captchaSolverDir` | 想自动过「文字点选」验证码 | 外部识别项目目录，见 §5；也可用环境变量 `TEXT_SELECT_CAPTCHA_DIR` |
| `v1Path` | 只是跑本仓库 | 旧版 V1 的位置，**没有 V1 就不用写** |

## 4. 保存登录密码（换机器必做）

- 双击 `保存登录密码.cmd`（或 `powershell -File tools/save-login.ps1`），按提示输学号与密码。
- 密码用 Windows **DPAPI 加密，绑当前 Windows 用户**：同机换 Windows 账号、或把 `credentials/` 拷到别的机器都解不开，要重存。
- `credentials/` 和 `config.local.json` 都在 `.gitignore` 里，不会进 Git。

## 5. 自动识别验证码（可选；缺了也能正常预约）

> 截图里另一个 agent 问的「识别项目目录」就是这个：只有**文字点选**要它；没有它识别服务照样启动，只是文字验证码转人工。它**不是一个可以直接下载的公开 GitHub 项目**（是作者本机的第三方识别工程），所以别让 agent 去「下载某个仓库」，按 §5.1 由人来提供路径。

两个能力相互独立，缺哪个就只影响哪个：

| 能力 | 接口 | 需要什么 | 缺了会怎样 |
| --- | --- | --- | --- |
| 登录滑块拼图 | `POST /solve-slider` | `No-Puzzle-Captcha`（pip 装，或 `captcha_bridge/vendor/` 里的本地副本） | 滑块转人工 |
| 提交后的文字点选 | `POST /solve` | `ddddocr` + **外部识别项目目录** | 文字点选转人工 |

- 装依赖：`pip install -r captcha_bridge/requirements.txt`（包名取自各自 `dist-info` 的 `Name`；Python 3.10+）。装不上就跳过——不影响人工流程。
- 外部识别目录在哪配：环境变量 `TEXT_SELECT_CAPTCHA_DIR` 或 `config.local.json` 的 `captchaSolverDir`（见 §3）。
- 没有这个目录时的表现：`/health` 里 `"slider": true, "text": false`；识别服务**照常启动**，`/solve` 回 503 并说明「文字点选识别不可用：没配识别项目目录…」；控制台/日志会写「识别服务没配外部识别目录：文字点选转人工，滑块照常自动」。提交后你要在浏览器里手动点字；点不上站点不会下单，脚本会自动换场重试（`--retries` 默认 6 次），这段人工等待给 120 秒。
- 识别服务由脚本自己拉起（`--port 18775`），跑完关掉；端口上已有实例时直接复用。

## 5.1 怎么拿到那个外部识别目录

脚本只用它里面的三样东西：`src/utils/yolo_onnx.py`、`model/best_v3.onnx`，以及 pip 装的 `numpy`/`opencv-python`/`onnxruntime`。所以只有三条路：

1. **问作者要一份**（最稳）：那是作者本机的工程，拷到本机任意目录后把路径写进 `config.local.json`：
   ```json
   {"captchaSolverDir": "C:\\识别项目\\Text_select_captcha"}
   ```
2. **你手上有 `best_v3.onnx` 时自己搭最小版**：需要的就是「加载 onnx → 对整张验证码图出框 → 按 conf 过滤」这几行（`src/utils/yolo_onnx.py` 里的 `YOLO` 类）。没有训练好的权重就凭空复现不了——这条路只适合你确实有这个模型文件。
3. **不要它**：接受文字点选转人工。本仓库默认就是这条路，其余（登录、滑块、选场、提交、0 元支付）全自动。

配好后自检（不碰真实站点）：
```powershell
$env:PYTHONIOENCODING='utf-8'
python captcha_bridge/solve_server.py --port 18777           # 看日志里“识别结果”一行
(Invoke-WebRequest http://127.0.0.1:18777/health -UseBasicParsing).Content   # 期待 "text": true
```

## 6. 跑起来

```powershell
npm run ui                      # 控制台 → http://127.0.0.1:18776（被占用会自动往后找）
npm run reserve -- --dry-run --project badminton --time 21:00-22:00 --companion 张三 --auto-login
npm run reserve -- --help       # 全部参数（--task 多任务、--start-at、--rush-window、--retries…）
```

首次实跑前逐条确认：

- **关系统代理**（控制台顶部有红字提醒）：代理开着浏览器连站点都打不开。
- 日期不用手填：脚本按当天取；传与当天不一致的 `--date` 会被拒。
- 只读检查要等当天放场**之后**才有意义（08:00 之前读不到当天的格子）。
- 同伴先在站点「同伴管理」里用对方学号加过，否则提交前会报「找不到指定同伴」。
- 站点要求**提前 1 小时**取消；约上当晚的场就撤不掉，别拿真实时段试。
- **同一个站点账号不要在兩台设备上同时跑**（会互相踢下线）。

## 7. 故障表

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| 不知道缺什么 | — | 先双击 `检查环境.cmd`（`[BLOCK]` 必须先装，`[MISS]` 都可选） |
| 本机时区不是上海时区（人在外地、或系统时区被改过） | 不用改本机时区：日期、时段、放场时刻与浏览器上下文都按上海时间算，本机时钟只用来等时长 | `检查环境.cmd` 会报一条 `[WARN]` 并写出上海当前时间；启动日志里也会有一条「本机时区与站点不同：全程按上海时间运行」。照着本机时钟排时间会误判——本机上午时，站点那边可能已经收工 |
| `node : 无法将“node”项识别为…` / `'npm' 不是内部或外部命令` | 刚装完但当前终端没重开，或安装时没勾 "Add to PATH" | 关掉所有终端重开；仍不行按 §1.2 第 3 种把 Node 目录加进用户 PATH |
| `winget : 无法将“winget”项识别为…` | 系统没有 App Installer（常见于 LTSC / 精简版 / Win10 1809 之前） | 用 §1.2 第 2 种（官网安装包） |
| `无法加载文件 … 因为在此系统上禁止运行脚本` | PowerShell 执行策略 | 用仓库里的 `.cmd`（已带 `-ExecutionPolicy Bypass`），或 `powershell -NoProfile -ExecutionPolicy Bypass -File 脚本` |
| `npm install` 卡在 `reify` / 长时间无输出 / 超时 | npm 源慢 | `npm config set registry https://registry.npmmirror.com` 后重试 |
| `npm install` 报下载 Playwright 浏览器失败（`ECONNRESET` / 超时） | 下载被网络拦截 | `$env:PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD='1'` 后重装，用系统 Chrome/Edge（§2） |
| `npm test` 里 `fail` 不是 0 | 环境不完整或依赖没装好 | 看失败用例名；重新 `npm install`，缺的按 §1 补齐 |
| 控制台卡片一片白、点一下才显字 | 旧版 `color-scheme: light dark` 在暗色系统下的配色 bug | `git pull` 到 `516d48f` 之后（已修） |
| `识别服务启动失败（无法执行 python…）` | 没装 Python 或依赖 | 接受转人工；要自动就按 §5 装 |
| 服务在跑，但文字点选总转人工（`/health` 里 `"text": false`） | 没配外部识别目录 | 按 §5.1 配；不配就接受人工，滑块仍自动 |
| `listen EADDRINUSE`（18776）且退出码 1 | 显式传了 `--port` 且被占 | 不传 `--port`（会自动 +1 往后找）或换端口 |
| 浏览器起不来 / 找不到 Chrome | 没 Chrome 或没对应通道 | `config.local.json` 写 `"browser": "msedge"`；或 `npx playwright install chromium` |
| `net::ERR_PROXY_CONNECTION_FAILED` | 系统代理开着但代理服务没起 | 关系统代理再跑 |
| git 报 `schannel: … SEC_E_NO_CREDENTIALS` | 受限环境的 TLS 后端 | `git -c http.sslBackend=openssl …` |
| 拉取/推送被残留代理卡住 | git 里还配着 `http.proxy` | `git -c http.proxy= -c https.proxy= …` |
| 拉取/推送报 `unable to get local issuer certificate (20)` 或 `schannel: … SEC_E_NO_CREDENTIALS` | 直连被劫持/拦截，或本机没有信任链 | 打开本地代理（VPN 客户端），git 显式走它：`git -c http.proxy=http://127.0.0.1:10808 -c https.proxy=http://127.0.0.1:10808 -c http.sslBackend=openssl …` |
| 双击 `.cmd` 一闪就关 | 缺 Node 或脚本报错 | 在 PowerShell 里跑 `启动预约助手.cmd` 看输出 |
| `npm run test:browser` 失败 | 沙箱/命名管道限制，或没装浏览器 | 在普通 PowerShell 里跑；缺浏览器就跳过并如实报告 |

## 8. 给 agent 的纪律

0. **动手前先 `powershell -NoProfile -ExecutionPolicy Bypass -File tools\check-env.ps1`**：退出码 1 说明缺硬依赖，把它的 `[BLOCK]` 和给出的安装命令转述给用户；`[MISS]` 属于可选，不要因为缺 Python 就停下写代码。
1. 只改本仓库；旧版 V1 只读；不读、不拷 `credentials/`、`.browser-profile/`、`logs/`、`config.local.json`。
2. 现场动作（登录、读表、选场、提交、支付）**每次都要问用户当次是否授权**；`--dry-run` 同样算现场。
3. 站点要人机验证时，由用户在浏览器窗口里完成；不绕过、不索取密码或验证码。
4. 改完跑 `npm test` + `npm run check:anchors`；动了 `lib/` 里的行数后**必须**再跑一次锚点检查。
5. 交付时写清：改了什么、验证到哪一步、哪些没验证、怎么回退。
6. 仓库已发到公开 GitHub（`xiaolu7096/gym_is_free`）：提交里不得出现姓名/学号/账号/邮箱/本机绝对路径，提交前用 `git grep` 自查（规则见 `AGENTS.md`）。

## 9. 想先了解结构

[architecture.md](architecture.md)（模块地图，按「要改什么」排）→ [troubleshooting.md](troubleshooting.md)（排障索引）→ [site-map.md](site-map.md)（站点每一页的 URL 与关键 DOM）→ [handoff-notes.md](handoff-notes.md)（站点行为、沙箱权限、并发与验收的踩坑）。
