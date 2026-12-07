// 本机私有配置：默认从仓库根目录的 config.local.json 读（该文件已被 .gitignore 忽略，不进版本库）。
// 目的是让源码里不再出现某个人的同伴姓名或某台机器的绝对路径，克隆到别的设备也能直接跑。
import {readFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const CONFIG_PATH = path.join(root, 'config.local.json');

function at(file) {
  return file || CONFIG_PATH;
}

/** 读整份配置；文件不存在或不是 JSON 时返回空对象。 */
export function readLocalConfig({file} = {}) {
  try {
    const parsed = JSON.parse(readFileSync(at(file), 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** 合并写入一份配置（保留已有字段）。 */
export function saveLocalConfig(patch, {file} = {}) {
  const merged = {...readLocalConfig({file}), ...patch};
  writeFileSync(at(file), `${JSON.stringify(merged, null, 2)}\n`, 'utf8');
  return merged;
}

/** 常用同伴姓名；没配返回空串（需要同伴的项目会要求显式指定）。 */
export function localCompanion({file} = {}) {
  const value = readLocalConfig({file}).companion;
  return typeof value === 'string' ? value.trim() : '';
}

/** 验证码识别用的外部项目目录；没配返回空串（那就走人工）。 */
export function localCaptchaSolverDir({file} = {}) {
  const value = readLocalConfig({file}).captchaSolverDir;
  return typeof value === 'string' ? value.trim() : '';
}

/** 用哪个浏览器跑：chrome（默认）/ msedge / chromium；没配或写错返回空串（调用方自己兜 chrome）。 */
export function localBrowser({file} = {}) {
  const value = readLocalConfig({file}).browser;
  const name = typeof value === 'string' ? value.trim() : '';
  return ['chrome', 'msedge', 'chromium'].includes(name) ? name : '';
}

export {CONFIG_PATH};
