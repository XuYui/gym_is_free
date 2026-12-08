# 环境自检：不写任何文件，也不需要 Node —— 干净机器上第一件事就是跑它。
# 用法（仓库根目录）：powershell -NoProfile -ExecutionPolicy Bypass -File tools\check-env.ps1
# 退出码：0 = 没装的东西都是可选的；1 = 缺 Node/Git 这类硬依赖（先按提示装）。
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }

$root = Split-Path -Parent $PSScriptRoot
$blockers = New-Object System.Collections.ArrayList
$optional = New-Object System.Collections.ArrayList
$nextSteps = New-Object System.Collections.ArrayList

function Show {
  param([string]$Status, [string]$Text, [string]$Hint)
  $tag = switch ($Status) {
    'OK'    { '[ OK ]' }
    'WARN'  { '[WARN]' }
    'MISS'  { '[MISS]' }
    default { '[BLOCK]' }
  }
  $line = "$tag $Text"
  if ($Hint) { $line = $line + "`n       - " + $Hint }
  Write-Host $line
}

function Find-App {
  param([string]$Exe)
  $keys = @(
    "HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\$Exe",
    "HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\$Exe"
  )
  foreach ($key in $keys) {
    if (Test-Path $key) {
      $path = (Get-ItemProperty -Path $key).'(default)'
      if ($path -and (Test-Path $path)) { return $path }
    }
  }
  return $null
}

Write-Host ''
Write-Host '== 场地预约助手 / 环境自检 ==' -ForegroundColor Cyan
Write-Host "仓库：$root"
if (Test-Path (Join-Path $root 'package.json')) {
  Show 'OK' '当前目录是仓库根目录（找到 package.json）'
} else {
  Show 'WARN' '这里不像仓库根目录' '请在克隆下来的 gym_is_free 目录里运行；脚本仍会继续检查系统依赖'
}
Write-Host ''

# —— 系统 ——
$os = [System.Environment]::OSVersion.VersionString
Show 'OK' ("Windows " + $os + " / " + $env:PROCESSOR_ARCHITECTURE)

$winget = Get-Command winget -ErrorAction SilentlyContinue
if ($winget) {
  Show 'OK' 'winget 可用（可以用它一行装好 Node / Git / Python）'
} else {
  Show 'WARN' '没有 winget（老系统或精简版）' '改用官网下载安装包，见 docs\setup-on-new-machine.md 第 1.2 节'
}

# —— 时区：脚本全程按上海时间算，本机时区不同只是提示，不用改 ——
try {
  $siteZone = [System.TimeZoneInfo]::FindSystemTimeZoneById('China Standard Time')
  $siteNow = [System.TimeZoneInfo]::ConvertTime((Get-Date), $siteZone)
} catch {
  $siteZone = $null
  $siteNow = $null
}
$localZone = (Get-TimeZone).Id
if ($siteZone -and $localZone -eq $siteZone.Id) {
  Show 'OK' "时区：$localZone（与站点一致）"
} elseif ($siteNow) {
  Show 'WARN' "本机时区是 $localZone，与站点（Asia/Shanghai）不同" ("不用改本机时区：日期、时段、放场时刻与浏览器都按上海时间算，现在上海时间 " + $siteNow.ToString('yyyy-MM-dd HH:mm'))
} else {
  Show 'WARN' '读不到站点时区（Asia/Shanghai）' '不影响运行：脚本自己按 UTC+8 换算上海时间'
}

# —— 硬依赖 ——
$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) {
  Show 'BLOCK' '没有 Node.js' '装 LTS 版：winget install --id OpenJS.NodeJS.LTS -e（或 https://nodejs.org/zh-cn/download）'
  [void]$blockers.Add('node')
} else {
  $nodeVersion = (& node -v) -replace '^v', ''
  $parts = $nodeVersion.Split('.')
  $major = [int]$parts[0]
  $minor = [int]$parts[1]
  if ($major -gt 22 -or ($major -eq 22 -and $minor -ge 15)) {
    Show 'OK' "Node v$nodeVersion（要求 >= 22.15）"
  } else {
    Show 'BLOCK' "Node v$nodeVersion 太旧（要求 >= 22.15）" '升级：winget upgrade --id OpenJS.NodeJS.LTS -e'
    [void]$blockers.Add('node')
  }
}

$npm = Get-Command npm -ErrorAction SilentlyContinue
if ($npm) { Show 'OK' ("npm " + ((& npm -v) 2>$null)) } else { Show 'BLOCK' '没有 npm' 'npm 随 Node 一起安装；重装 Node LTS'; [void]$blockers.Add('npm') }

$git = Get-Command git -ErrorAction SilentlyContinue
if ($git) { Show 'OK' ("git " + ((& git --version) -replace '^git version ', '')) } else { Show 'BLOCK' '没有 Git' 'winget install --id Git.Git -e（或 https://git-scm.com/download/win）'; [void]$blockers.Add('git') }

# —— 可选依赖 ——
$python = Get-Command python -ErrorAction SilentlyContinue
if (-not $python) {
  Show 'MISS' '没有 Python（可选）' '只有想让脚本自动认验证码才需要：winget install --id Python.Python.3.12 -e；不装就人工点验证码'
  [void]$optional.Add('python')
} else {
  $pyVersion = (& python -c "import sys;print(sys.version.split()[0])" 2>$null)
  Show 'OK' "Python $pyVersion（可选依赖，已具备）"
  $hasDdddocr = (& python -c "import importlib.util as u;print(1 if u.find_spec('ddddocr') else 0)" 2>$null)
  $hasSlider = (& python -c "import importlib.util as u;print(1 if u.find_spec('no_puzzle_captcha') else 0)" 2>$null)
  if ($hasDdddocr -eq '1' -and $hasSlider -eq '1') {
    Show 'OK' '识别依赖已装（ddddocr + no_puzzle_captcha）'
  } else {
    Show 'MISS' '识别依赖没装全（可选）' 'pip install -r captcha_bridge\requirements.txt；不装就只有人工答题'
  }
}

$chrome = Find-App 'chrome.exe'
$edge = Find-App 'msedge.exe'
$pwBrowsers = Join-Path $env:LOCALAPPDATA 'ms-playwright'
$pwChromium = $null
if (Test-Path $pwBrowsers) {
  $pwChromium = Get-ChildItem $pwBrowsers -Directory -ErrorAction SilentlyContinue | Where-Object { $_.Name -like 'chromium-*' } | Select-Object -First 1
}
if ($chrome) {
  Show 'OK' "浏览器：Chrome（$chrome）—— 默认就用它"
} elseif ($edge) {
  Show 'WARN' "浏览器：只有 Edge（$edge）" '在 config.local.json 里写 "browser": "msedge"（Windows 自带，够用）'
} elseif ($pwChromium) {
  Show 'WARN' '浏览器：只有 Playwright 自带的 Chromium' '在 config.local.json 里写 "browser": "chromium"'
} else {
  Show 'BLOCK' '没找到 Chrome / Edge / Chromium' 'Edge 一般自带；真没有就 winget install --id Google.Chrome -e'
  [void]$blockers.Add('browser')
}

# —— 仓库内的东西 ——
$nodeModules = Test-Path (Join-Path $root 'node_modules')
if ($nodeModules) { Show 'OK' '依赖已安装（node_modules 存在）' } else { Show 'MISS' '还没装依赖' 'npm install（会顺带下载 Playwright 的浏览器包，见文档第 1.3 节）'; [void]$nextSteps.Add('npm install') }

$config = Test-Path (Join-Path $root 'config.local.json')
if ($config) { Show 'OK' '本机配置存在（config.local.json）' } else { Show 'MISS' '还没有 config.local.json（可选）' '需要默认同伴或指定浏览器时再建：复制 config.local.example.json' }

$cred = Test-Path (Join-Path $root 'credentials')
if ($cred) { Show 'OK' '登录密码已保存（credentials/，DPAPI 加密，绑定当前 Windows 用户）' } else { Show 'MISS' '还没保存登录密码' '首次实跑前双击 保存登录密码.cmd（换机器/换 Windows 用户都要重存）'; [void]$nextSteps.Add('保存登录密码.cmd') }

$vendor = Test-Path (Join-Path $root 'captcha_bridge\vendor')
if ($vendor) { Show 'OK' '识别服务的本地依赖副本在（captcha_bridge\vendor）' } else { Show 'MISS' '没有 captcha_bridge\vendor（可选）' 'pip 装过 requirements.txt 就不需要它' }

$samples = Test-Path (Join-Path $root 'captcha_bridge\samples')
if ($samples) { Show 'OK' '识别样本在（captcha_bridge\samples）' } else { Show 'MISS' '没有识别样本（不影响使用）' '只让测试少核对一批样本，npm test 仍应 0 失败' }

# —— 结论 ——
Write-Host ''
Write-Host '== 结论 ==' -ForegroundColor Cyan
if ($blockers.Count -gt 0) {
  Write-Host ('有 ' + $blockers.Count + ' 项硬依赖没装好，先处理：' + ($blockers -join '、')) -ForegroundColor Yellow
  Write-Host '  一键装（有 winget 时，装完要重开 PowerShell 才认 PATH）：'
  if ($blockers -contains 'node' -or $blockers -contains 'npm') { Write-Host '    winget install --id OpenJS.NodeJS.LTS -e' }
  if ($blockers -contains 'git') { Write-Host '    winget install --id Git.Git -e' }
  if ($blockers -contains 'browser') { Write-Host '    winget install --id Google.Chrome -e' }
  Write-Host '  没有 winget、或没有管理员权限：见 docs\setup-on-new-machine.md 第 1.2 节（便携版 / 用户级安装）'
} else {
  Write-Host '硬依赖齐了：可以离线跑测试，也可以实际预约（只差账号和现场授权）。' -ForegroundColor Green
  Write-Host '  下一步：'
  $step = 0
  if ($nextSteps.Count -gt 0) {
    foreach ($item in $nextSteps) { $step++; Write-Host ('    ' + $step + '. ' + $item) }
  }
  $step++; Write-Host ('    ' + $step + '. npm test          # 期望 0 失败')
  $step++; Write-Host ('    ' + $step + '. npm run reserve -- --help')
  if ($optional.Count -gt 0) { Write-Host ('    （可选，想要全自动：' + ($optional -join '、') + '，见文档第 5 节）') }
}
Write-Host ''

if ($blockers.Count -gt 0) { exit 1 }
exit 0
