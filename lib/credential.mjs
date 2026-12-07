import {readFile, writeFile, mkdir, stat, rm} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import path from 'node:path';

/**
 * 登录密码用 Windows DPAPI 加密后存在本机（跟当前 Windows 账户绑定）。
 * 加密/解密只走一次 PowerShell，明文不进环境变量、不落盘、不写日志。
 */
export const CREDENTIAL_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'credentials');
const SECRET_PATH = path.join(CREDENTIAL_DIR, 'password.dpapi');
const META_PATH = path.join(CREDENTIAL_DIR, 'login.json');

function runPowerShell(script, {input, timeoutMs = 30000} = {}) {
  // -EncodedCommand 传 UTF-16LE 的 base64，彻底避开引号与中文转义问题。
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], {
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true
    });
    let out = '';
    let err = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error('PowerShell 超时')); }, timeoutMs);
    child.stdout.on('data', chunk => { out += chunk; });
    child.stderr.on('data', chunk => { err += chunk; });
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('exit', code => {
      clearTimeout(timer);
      if (code === 0) resolve(out.trim());
      else reject(new Error(`PowerShell 退出码 ${code}：${err.trim() || out.trim()}`));
    });
    child.stdin.end(input ?? '');
  });
}

/** 保存账号密码（密码用 DPAPI 加密）。一般由 tools\save-login.ps1 调用，你也可以直接调。 */
export async function saveCredential({username, password}) {
  if (!username || !password) throw new Error('账号和密码都不能为空');
  await mkdir(CREDENTIAL_DIR, {recursive: true});
  const target = SECRET_PATH.replaceAll("'", "''");
  await runPowerShell(`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
# 走 base64 而不是裸文本：控制台输入编码（936/UTF-8）不一致会把中文密码弄坏。
$b64 = [Console]::In.ReadToEnd().Trim()
$plain = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($b64))
$bytes = [Text.Encoding]::UTF8.GetBytes($plain)
$enc = [Security.Cryptography.ProtectedData]::Protect($bytes, $null, 'CurrentUser')
[IO.File]::WriteAllText('${target}', [Convert]::ToBase64String($enc))
[Console]::Out.Write('ok')
`, {input: Buffer.from(password, 'utf8').toString('base64')});
  await writeFile(META_PATH, JSON.stringify({username, savedAt: new Date().toISOString()}, null, 2) + '\n');
  return {username, path: SECRET_PATH};
}

/** 读回账号密码；没有保存过或换过 Windows 账号就返回 null。 */
export async function loadCredential() {
  let meta;
  try {
    // tools\save-login.ps1 在 PowerShell 5.1 下写出的文件可能带 UTF-8 BOM，这里统一去掉。
    const raw = (await readFile(META_PATH, 'utf8')).replace(/^\uFEFF/, '');
    meta = JSON.parse(raw);
    await stat(SECRET_PATH);
  } catch {
    return null;
  }
  const target = SECRET_PATH.replaceAll("'", "''");
  const encoded = await runPowerShell(`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
$b = [Convert]::FromBase64String([IO.File]::ReadAllText('${target}'))
$p = [Security.Cryptography.ProtectedData]::Unprotect($b, $null, 'CurrentUser')
[Console]::Out.Write([Convert]::ToBase64String($p))
`);
  if (!encoded) throw new Error('密码解密结果为空，请重新运行 tools\\save-login.ps1');
  return {username: meta.username, password: Buffer.from(encoded, 'base64').toString('utf8'), savedAt: meta.savedAt};
}

/** 当前是否已经保存过凭据（不解密，只看文件在不在）。 */
export async function hasCredential() {
  try {
    await stat(SECRET_PATH);
    return true;
  } catch {
    return false;
  }
}

export async function clearCredential() {
  await rm(SECRET_PATH, {force: true});
  await rm(META_PATH, {force: true});
}
