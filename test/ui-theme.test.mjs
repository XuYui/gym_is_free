import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

// 回归守卫：控制台是浅色配色。曾经写成 `color-scheme: light dark`，而 .chip / button 背景写死 #fff、
// 又不写文字色 —— 系统或浏览器处于暗色时，浏览器会用 UA 的暗色文字（白），白底白字看起来就是
// 一张张空白卡片，点一下变成 .on（紫底白字）才显示出来。见 docs/handoff-notes.md「控制台浅色主题」。
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = readFileSync(path.join(root, 'ui', 'index.html'), 'utf8');

const ruleOf = selector => {
  const at = html.indexOf(`\n  ${selector} {`);
  assert.notEqual(at, -1, `找不到 ${selector} 规则`);
  return html.slice(at, html.indexOf('}', at));
};

test('控制台只声明浅色配色，不要写 light dark', () => {
  assert.match(html, /color-scheme:\s*light\s*;/);
  assert.doesNotMatch(html, /color-scheme:\s*light\s+dark/);
});

test('可点击的控件显式写死文字色，不依赖浏览器默认值', () => {
  for (const selector of ['.chip', 'button']) {
    assert.match(ruleOf(selector), /[\s;{]color:\s*#/, `${selector} 规则里没有显式 color，暗色系统下会白底白字`);
  }
});
