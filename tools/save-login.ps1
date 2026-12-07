# 本文件必须保存为 UTF-8 with BOM。Windows PowerShell 5.1 对没有 BOM 的脚本按系统 ANSI 代码页（中文环境是 GBK）解析，
# 中文会变成乱码并抛 Unexpected token / Missing closing 之类的语法错，保存密码的入口会完全不可用。
# 改这个文件时不要丢掉开头的 BOM（EF BB BF），也不要改成 UTF-16。
param([string]$Action = 'save')
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security

$root = Split-Path -Parent $PSScriptRoot
$dir = Join-Path $root 'credentials'
$secretPath = Join-Path $dir 'password.dpapi'
$metaPath = Join-Path $dir 'login.json'

function Get-PlainText([Security.SecureString]$secure) {
  $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
  try { return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) }
  finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
}

switch ($Action.ToLower()) {
  'check' {
    if (-not (Test-Path $secretPath)) { Write-Host '还没有保存过登录密码。'; exit 1 }
    $meta = Get-Content -Raw -Encoding UTF8 $metaPath | ConvertFrom-Json
    $b = [Convert]::FromBase64String([IO.File]::ReadAllText($secretPath))
    $plain = [Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect($b, $null, 'CurrentUser'))
    Write-Host ("已保存：账号 {0}，密码 {1} 位，保存于 {2}" -f $meta.username, $plain.Length, $meta.savedAt)
    break
  }
  'remove' {
    Remove-Item -Force $secretPath, $metaPath -ErrorAction SilentlyContinue
    Write-Host '已删除本机保存的账号密码。'
    break
  }
  default {
    New-Item -ItemType Directory -Force $dir | Out-Null
    $oldUser = $null
    if (Test-Path $metaPath) {
      try { $oldUser = (Get-Content -Raw -Encoding UTF8 $metaPath | ConvertFrom-Json).username } catch { }
    }
    $hint = if ($oldUser) { "（回车沿用 $oldUser）" } else { '' }
    $user = (Read-Host "学号/工号$hint").Trim()
    if (-not $user) { $user = $oldUser }
    if (-not $user) { Write-Host '账号不能为空。'; exit 1 }

    $p1 = Read-Host -AsSecureString '统一身份认证密码（输入时不显示）'
    $p2 = Read-Host -AsSecureString '再输一次确认'
    $s1 = Get-PlainText $p1
    $s2 = Get-PlainText $p2
    if ($s1 -ne $s2) { Write-Host '两次输入不一致，未保存。'; exit 1 }
    if (-not $s1) { Write-Host '密码不能为空，未保存。'; exit 1 }

    $enc = [Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes($s1), $null, 'CurrentUser')
    [IO.File]::WriteAllText($secretPath, [Convert]::ToBase64String($enc))
    # 用无 BOM 的 UTF-8 写元数据：Out-File -Encoding utf8 在 PowerShell 5.1 下会带 BOM，Node 侧会解析失败。
    $json = [ordered]@{ username = $user; savedAt = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss') } | ConvertTo-Json
    [IO.File]::WriteAllText($metaPath, $json, (New-Object System.Text.UTF8Encoding($false)))
    Write-Host ("已保存：{0}（DPAPI 加密，只有当前 Windows 账号能解密）" -f $user)
    Write-Host '建议现在做一次演练：npm run reserve -- --project gym --time 20:00-21:00 --auto-login --dry-run'
  }
}