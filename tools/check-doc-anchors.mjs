// 文档里的 #L 行号锚点会随着代码改动漂移：指向不存在的行最坏——读者以为看的是某段逻辑，实际是另一段。
// 这个脚本只做一件便宜而有效的事：把仓库文档里的锚点全扫一遍，确认目标文件在、行号在文件范围内、区间不倒挂。
// 用法：npm run check:anchors
import {readFile, readdir} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DOC_DIRS = ['docs'];
const EXTRA_DOCS = ['AGENTS.md'];
const ANCHOR = /\]\(([^)\s#]*)#L(\d+)(?:-L?(\d+))?\)/g;

async function collectDocs() {
  const docs = [];
  for (const name of EXTRA_DOCS) docs.push(path.join(root, name));
  for (const dir of DOC_DIRS) {
    const full = path.join(root, dir);
    for (const entry of await readdir(full, {withFileTypes: true})) {
      if (entry.isFile() && entry.name.endsWith('.md')) docs.push(path.join(full, entry.name));
    }
  }
  return docs;
}

const lineCountCache = new Map();
async function lineCount(file) {
  if (!lineCountCache.has(file)) {
    const text = await readFile(file, 'utf8').catch(() => null);
    lineCountCache.set(file, text === null ? null : text.split('\n').length);
  }
  return lineCountCache.get(file);
}

const problems = [];
let checked = 0;
const show = process.argv.includes('--show');
for (const doc of await collectDocs()) {
  const text = await readFile(doc, 'utf8');
  const rel = path.relative(root, doc);
  for (const match of text.matchAll(ANCHOR)) {
    const [, target, fromRaw, toRaw] = match;
    const from = Number(fromRaw);
    const to = toRaw === undefined ? from : Number(toRaw);
    const targetPath = path.resolve(path.dirname(doc), target);
    checked += 1;
    const where = `${rel}: #L${from}${toRaw === undefined ? '' : `-L${to}`} → ${target}`;
    if (!targetPath.startsWith(root)) {
      problems.push(`${where}：锚点指向仓库外的文件`);
      continue;
    }
    const total = await lineCount(targetPath);
    if (total === null) {
      problems.push(`${where}：目标文件不存在`);
      continue;
    }
    if (from > to) problems.push(`${where}：区间倒挂`);
    if (from < 1 || to > total) problems.push(`${where}：超出文件范围（共 ${total} 行）`);
    if (show && total !== null && from >= 1 && from <= total) {
      const lines = (await readFile(targetPath, 'utf8')).split('\n');
      const head = (lines[from - 1] ?? '').trim().slice(0, 70);
      console.log(`${where}\n      L${from}: ${head}`);
    }
  }
}

if (problems.length) {
  console.error(`文档锚点检查未通过：${problems.length} 处问题（共查 ${checked} 个锚点）`);
  for (const problem of problems) console.error(`  - ${problem}`);
  process.exit(1);
}
console.log(`文档锚点检查通过：${checked} 个锚点都在目标文件范围内。`);
