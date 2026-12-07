import {createInterface} from 'node:readline/promises';
import {stdin, stdout} from 'node:process';
import {localCompanion} from './lib/local-config.mjs';

const terminal = createInterface({input: stdin, output: stdout});
async function main() {
  console.log('南京大学预约助手（只预约当天，只支付0元；文字点选验证码自动完成，认不出才转人工）');
  console.log('想用点击界面：npm run ui，然后在浏览器打开提示的地址。');
  console.log('1 一层健身房（仙林方肇周）  2 乒乓球（仙林方肇周）  3 室外网球（仙林）  4 羽毛球（仙林方肇周）');
  const projectChoice = (await terminal.question('选择项目，回车默认1：')).trim() || '1';
  const project = {'1': 'gym', '2': 'pingpong', '3': 'tennis', '4': 'badminton'}[projectChoice];
  if (!project) throw new Error('项目只能选1、2、3、4');
  const time = (await terminal.question('输入时段，多个用逗号分隔，例如20:00-21:00,21:00-22:00：')).trim().replaceAll('：', ':');
  const startAt = (await terminal.question('定时开始时间，例如08:00（直接回车间立即开始）：')).trim();
  console.log('1 正式预约（自动提交及0元支付）  2 只读检查（不选择、不提交）  3 只填不提交（准备模式）');
  const mode = (await terminal.question('选择模式，回车默认2：')).trim() || '2';
  if (!['1', '2', '3'].includes(mode)) throw new Error('模式只能选1、2或3');
  let companion = localCompanion();
  if (project !== 'gym') {
    const hint = companion ? `，回车默认${companion}` : '（得先在网站“同伴管理”里用对方学号添加过）';
    companion = (await terminal.question(`同伴姓名${hint}：`)).trim() || companion;
    if (!companion) throw new Error('该项目必须指定同伴：先在网站“同伴管理”里添加，再重新运行并输入姓名');
  }
  // Import the CLI in this process: no shell interpolation or child command is involved.
  process.argv = [process.execPath, new URL('./reserve.mjs', import.meta.url).pathname,
    '--project', project, '--time', time, '--companion', companion,
    ...(startAt ? ['--start-at', startAt] : []),
    ...(mode === '2' ? ['--dry-run'] : []),
    ...(mode === '3' ? ['--prepare-only'] : [])];
  await import('./reserve.mjs');
}
try {
  await main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  try { await terminal.question('按回车关闭窗口。'); } catch { /* terminal closed */ }
  terminal.close();
}
