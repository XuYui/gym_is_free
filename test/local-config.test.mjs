import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {readLocalConfig, localCompanion, localCaptchaSolverDir, localBrowser, saveLocalConfig} from '../lib/local-config.mjs';

const dir = mkdtempSync(path.join(tmpdir(), 'clh-config-'));
const file = path.join(dir, 'config.local.json');

test('没有配置文件时当作空配置，不抛错', () => {
  assert.deepEqual(readLocalConfig({file}), {});
  assert.equal(localCompanion({file}), '');
  assert.equal(localCaptchaSolverDir({file}), '');
  assert.equal(localBrowser({file}), '');
});

test('配置文件不是 JSON 也当作空配置', () => {
  writeFileSync(file, '{这不是 json', 'utf8');
  assert.deepEqual(readLocalConfig({file}), {});
});

test('读同伴姓名与识别目录，并去掉两端空白', () => {
  writeFileSync(file, JSON.stringify({companion: '  张三 ', captchaSolverDir: ' D:\\cap '}), 'utf8');
  assert.equal(localCompanion({file}), '张三');
  assert.equal(localCaptchaSolverDir({file}), 'D:\\cap');
});

test('saveLocalConfig 合并写入，保留其他字段', () => {
  saveLocalConfig({companion: '李四'}, {file});
  saveLocalConfig({captchaSolverDir: 'E:\\x'}, {file});
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {companion: '李四', captchaSolverDir: 'E:\\x'});
});

test('浏览器只认 chrome/msedge/chromium，写错或没写都当作没配', () => {
  const browserFile = path.join(dir, 'browser.json');
  writeFileSync(browserFile, JSON.stringify({browser: ' msedge '}), 'utf8');
  assert.equal(localBrowser({file: browserFile}), 'msedge');
  writeFileSync(browserFile, JSON.stringify({browser: 'firefox'}), 'utf8');
  assert.equal(localBrowser({file: browserFile}), '');
  writeFileSync(browserFile, JSON.stringify({browser: 3}), 'utf8');
  assert.equal(localBrowser({file: browserFile}), '');
});
