import test from 'node:test';
import assert from 'node:assert/strict';
import {parseStartRequest} from '../ui/start-args.mjs';

// 同伴是项目级要求（羽毛球/乒乓球必填），但控制台这一层不拦：脚本会在选场前用中文说清“必须选择同伴”。
// 控制台里带的默认姓名来自本机 config.local.json 的预填（见 README「同伴」一节）。
test('没填同伴时不拼 --companion，交给脚本按项目报错', () => {
  const result = parseStartRequest({tasks: [{project: 'pingpong', times: ['20:00-21:00']}]});
  assert.ok(!result.args.includes('--companion'));
});

test('填了同伴就带上 --companion（去掉两端空白）；不需要同伴的项目不会多带参数', () => {
  const withCompanion = parseStartRequest({tasks: [{project: 'badminton', times: ['21:00-22:00']}], companion: ' 张三 '});
  const at = withCompanion.args.indexOf('--companion');
  assert.deepEqual(withCompanion.args.slice(at, at + 2), ['--companion', '张三']);
  assert.ok(!parseStartRequest({tasks: [{project: 'gym', times: ['20:00-21:00']}]}).args.includes('--companion'));
});

// 浏览器是本机偏好（没装 Chrome 的机器填 msedge），由 server.mjs 从 config.local.json 读好传进来。
test('浏览器由调用方传入：默认 chrome，可传 msedge；写错当场报错', () => {
  const request = {tasks: [{project: 'gym', times: ['20:00-21:00']}]};
  const plain = parseStartRequest(request).args;
  const at = plain.indexOf('--browser');
  assert.deepEqual(plain.slice(at, at + 2), ['--browser', 'chrome']);
  const edge = parseStartRequest(request, {browser: 'msedge'}).args;
  const at2 = edge.indexOf('--browser');
  assert.deepEqual(edge.slice(at2, at2 + 2), ['--browser', 'msedge']);
  assert.throws(() => parseStartRequest(request, {browser: 'firefox'}), /浏览器须为/);
});
