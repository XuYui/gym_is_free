// These functions run inside the page. Keep them self-contained for Playwright.evaluate.
export function inspectSlots(task) {
  const norm = s => (s || '').replace(/\s+/g, '').replace(/：/g, ':');
  const body = document.body.innerText || document.body.textContent || '';
  if (!body.includes(task.venue) || !body.includes(task.projectLabel))
    return {status: 'wrong_project', message: '场馆或项目不匹配'};
  const parts = task.date.split('-').map(Number);
  const dateLabel = `${parts[1]}月${parts[2]}日`;
  // 站点在 1–9 号把日期渲染成零填充（12月01日）。原来按字符串全等比较，于是每月头九天
  // 每个项目都会被判成 wrong_date（2026-12-01 跑步机连续 6 次「当前选中日期不是12月1日」就是这个）。
  // 现在只比「几月几日」的数字，并把页面上真正显示的日期写进日志，方便一眼看出差别。
  const monthDay = text => {
    const m = /(\d{1,2})月(\d{1,2})日/.exec(norm(text));
    return m ? `${Number(m[1])}-${Number(m[2])}` : null;
  };
  const activeDate = [...document.querySelectorAll('.active')].some(e =>
    // 站点平时把日期放在 chip 里的 <span>，但只认 span 太脆：元素自身文本也认。
    [...e.querySelectorAll('span')].map(s => s.textContent).concat([e.textContent])
      .some(text => monthDay(text) === `${parts[1]}-${parts[2]}`));
  if (!activeDate) {
    const shown = [...new Set([...document.querySelectorAll('.active')]
      .flatMap(e => [...e.querySelectorAll('span')].map(s => norm(s.textContent)).concat([norm(e.textContent)]))
      .map(t => monthDay(t))
      .filter(Boolean))];
    return {
      status: 'wrong_date',
      message: `当前选中日期不是${dateLabel}（页面显示：${shown.length ? shown.join('、') : '读不到日期'}）`,
      shownDates: shown,
    };
  }
  const tables = [...document.querySelectorAll('table')].filter(t =>
    t.querySelector('tbody .reserveBlock') && [...t.querySelectorAll('thead tr')].some(r =>
      [...r.cells].some(c => norm(c.textContent) === task.time)));
  if (tables.length !== 1) {
    // 把页面上真正可见的时段带出来：跑步机的时段表分两页，目标在第二页时这句话就是证据。
    const seen = [...document.querySelectorAll('table')]
      .filter(t => t.querySelector('tbody .reserveBlock'))
      .flatMap(t => [...t.querySelectorAll('thead tr')].flatMap(r => [...r.cells]))
      .map(c => norm(c.textContent))
      .filter(t => /^\d{2}:\d{2}-\d{2}:\d{2}$/.test(t));
    const span = seen.length ? `${seen[0]}…${seen[seen.length - 1]}（共 ${seen.length} 格）` : '没有可见时段';
    return {status: 'unknown', message: `目标时间表未加载或定位不唯一（当前可见：${span}）`, columns: seen};
  }
  const table = tables[0];
  const header = [...table.querySelectorAll('thead tr')].find(r =>
    [...r.cells].some(c => norm(c.textContent) === task.time));
  let column = 0;
  for (const c of header.cells) {
    if (norm(c.textContent) === task.time) break;
    column += c.colSpan || 1;
  }
  const rows = [...table.querySelectorAll('tbody tr')].filter(r => r.querySelector('.reserveBlock'));
  const entries = rows.map((row, rowIndex) => {
    let position = 0;
    let cell;
    for (const c of row.cells) {
      const span = c.colSpan || 1;
      if (position <= column && column < position + span) { cell = c; break; }
      position += span;
    }
    const block = cell?.querySelector('.reserveBlock');
    // The live site's final cell has colspan=2 although only one final time is labelled.
    // Allow that exact trailing overhang; reject spans crossing real time columns.
    const trailingOverhang = cell === row.cells[row.cells.length - 1] && cell?.colSpan === 2 &&
      row.cells.length === header.cells.length && [...header.cells].every(c => c.colSpan === 1) &&
      [...row.cells].slice(0, -1).every(c => c.colSpan === 1) &&
      norm(header.cells[header.cells.length - 1].textContent) === task.time;
    const shared = cell?.colSpan > 1 && !trailingOverhang;
    return {
      rowIndex, court: row.cells[0]?.textContent.trim(),
      text: block?.textContent.trim(), classes: block?.className,
      free: !!block?.classList.contains('free'), selected: !!block?.classList.contains('selected'),
      valid: !!block && !shared && ![...row.cells].some(c => c.rowSpan > 1)
    };
  });
  if (!entries.length || entries.some(e => !e.valid || !e.court))
    return {status: 'unknown', message: '表格不完整或有无法确认的跨行/跨时段格子', entries};
  if (document.querySelector('[aria-busy="true"], .ivu-spin-show, .ivu-page-next:not(.ivu-page-disabled)'))
    return {status: 'unknown', message: '场地尚未加载完或有未检查的分页', entries};
  const selected = entries.filter(e => e.selected);
  // 这一枪已经试过、被站点拒过（“该场已被预约”）的场不再选：站点表格可能还显示它空着，
  // 不避开就会拿同一块场反复提交、把重试次数白白烧掉。
  const avoidCourts = new Set(task.avoidCourts || []);
  const allSelected = [...document.querySelectorAll('table .reserveBlock.selected')];
  if (allSelected.length && (selected.length !== 1 || allSelected.length !== 1))
    return {status: 'unknown', message: '已有其他选择，请先检查', entries};
  if (selected.length === 1) return {status: 'selected', chosen: selected[0], entries};
  const free = entries.filter(e => e.free && !avoidCourts.has(e.court)).sort((a, b) => a.court.localeCompare(b.court, 'zh-CN', {numeric: true}));
  if (free.length) {
    if (task.project === 'badminton' && task.id === 120) {
      // 方肇周羽毛球个人偏好：12 号起优先，自动选场避开 8、11 号。
      const courtNo = entry => Number(/^(\d+)\s*号$/.exec(entry.court)?.[1]);
      const chosen = free.find(entry => courtNo(entry) >= 12) ??
        free.find(entry => ![8, 11].includes(courtNo(entry)));
      if (!chosen) return {status: 'unavailable', message: '仅有个人偏好避开的 8 号或 11 号场空闲', entries};
      return {status: 'available', chosen, entries};
    }
    return {status: 'available', chosen: free[0], entries};
  }
  // Observed live: gym 50/50 has class 'reserved', 49/50 remains 'free'.
  // Do not infer availability from ratios alone; use the site's state classes.
  const gymFull = e => task.project === 'gym' && /(?:^|\s)reserved(?:\s|$)/.test(e.classes || '');
  if (entries.every(e => (task.project !== 'gym' && e.text === '已预约') || gymFull(e)))
    return {status: 'fully_booked', entries};
  return {status: 'unavailable', message: '未开放、名额不可用或状态不明确，不能确认已约满', entries};
}

/**
 * 选场表格“在不在页面上”的现场读数：格子数、站点自己写的放场提示（如「最早于11月26日 08:00可预约」）。
 * 为什么要它：目标日期还没开放时，站点会把真正那张表藏起来、页面上只剩图例，
 * 于是 waitTable 超时、日志只会说“选场表格没渲染出来”，看不出是“今天不可约”（见 docs/rush-optimization.md）。
 */
export function readReserveSurface() {
  const text = (document.body.innerText || document.body.textContent || '').replace(/\s+/g, ' ');
  const opened = /最早于\s*(\d{1,2}月\d{1,2}日)\s*(\d{2}:\d{2})\s*可预约/.exec(text);
  const selected = /选择日期\s*(\S*?)(?=\s|最早|$)/.exec(text);
  return {
    cells: document.querySelectorAll('table tbody .reserveBlock').length,
    hint: opened ? opened[0] : null,
    openedDate: opened ? `${opened[1]} ${opened[2]}` : null,
    selected: selected ? selected[1] : null
  };
}

/**
 * 跑步机这类场地把时段表分成两页：第一页到 19:00，19:00–22:00 在第二页，
 * 翻页靠表头右侧那个右箭头（点完 URL 不变、表格内容整体替换，且第二页没有回退箭头）。
 * 这个函数只读：告诉你当前页表头有哪些时段、有没有目标时段、能不能再往后翻。
 */
export function timeColumnState(task) {
  const norm = s => (s || '').replace(/\s+/g, '').replace(/：/g, ':');
  const timeCell = c => /^\d{2}:\d{2}-\d{2}:\d{2}$/.test(norm(c.textContent));
  const monthDay = text => {
    const m = /(\d{1,2})月(\d{1,2})日/.exec(norm(text));
    return m ? `${Number(m[1])}-${Number(m[2])}` : null;
  };
  const parts = `${task.date}`.split('-').map(Number);
  const dateOk = [...document.querySelectorAll('.active')].some(e =>
    [...e.querySelectorAll('span')].map(s => s.textContent).concat([e.textContent])
      .some(text => monthDay(text) === `${parts[1]}-${parts[2]}`));
  const tables = [...document.querySelectorAll('table')].filter(t => t.querySelector('tbody .reserveBlock'));
  let columns = [];
  let hasTarget = false;
  for (const table of tables) {
    const cells = [...table.querySelectorAll('thead tr')].flatMap(row => [...row.cells]).filter(timeCell);
    if (!cells.length) continue;
    const labels = cells.map(c => norm(c.textContent));
    if (labels.includes(norm(task.time))) hasTarget = true;
    if (labels.length > columns.length) columns = labels;
  }
  const wrapper = document.querySelector('.reserveTable') || document;
  const forwards = [...wrapper.querySelectorAll('i.ivu-icon-ios-arrow-forward')].filter(e => e.getClientRects().length);
  return {
    hasTarget,
    dateOk,
    hasForward: forwards.length > 0,
    headerArrow: forwards.some(e => !!e.closest('thead')),
    tables: tables.length,
    columns,
  };
}

/** 点一次表头里的“下一段时段”箭头。返回是否点到。 */
export function clickTimeForward() {
  const wrapper = document.querySelector('.reserveTable') || document;
  const forwards = [...wrapper.querySelectorAll('i.ivu-icon-ios-arrow-forward')].filter(e => e.getClientRects().length);
  const target = forwards.find(e => !!e.closest('thead')) || forwards[0];
  if (!target) return {clicked: false};
  const rect = target.getBoundingClientRect();
  target.click();
  return {clicked: true, x: Math.round(rect.x), y: Math.round(rect.y)};
}

export function fillSelection(task) {
  const tables = [...document.querySelectorAll('table')].filter(t => t.querySelector('tbody .reserveBlock') &&
    [...t.querySelectorAll('thead tr')].some(r => [...r.cells].some(c => c.textContent.trim() === task.time)));
  if (tables.length !== 1) throw new Error('预约表发生变化');
  const table = tables[0];
  const header = [...table.querySelectorAll('thead tr')].find(r => [...r.cells].some(c => c.textContent.trim() === task.time));
  let col = 0;
  for (const c of header.cells) { if (c.textContent.trim() === task.time) break; col += c.colSpan || 1; }
  const row = [...table.querySelectorAll('tbody tr')].find(r => r.querySelector('.reserveBlock') && r.cells[0]?.textContent.trim() === task.court);
  if (!row) throw new Error('所选场地已不在表中');
  let position = 0;
  let block;
  for (const cell of row.cells) {
    if (position <= col && col < position + (cell.colSpan || 1)) {
      const trailingOverhang = cell === row.cells[row.cells.length - 1] && cell.colSpan === 2 &&
        row.cells.length === header.cells.length && [...header.cells].every(c => c.colSpan === 1) &&
        [...row.cells].slice(0, -1).every(c => c.colSpan === 1) &&
        header.cells[header.cells.length - 1].textContent.trim() === task.time;
      if (cell.colSpan > 1 && !trailingOverhang) throw new Error('目标格跨越多个时段');
      block = cell.querySelector('.reserveBlock'); break;
    }
    position += cell.colSpan || 1;
  }
  if (!block || (!block.classList.contains('selected') && !block.classList.contains('free'))) throw new Error('场地状态已变化，请重新检查');
  const buddies = [...document.querySelectorAll('.buddy-row:not(.addBtn)')];
  if (task.requiresCompanion && !buddies.length) throw new Error(`${task.projectLabel}必须选择同伴，但同伴列表未加载或没有可选同伴`);
  const buddy = buddies.find(e => e.textContent.trim() === task.companion);
  if (buddies.length && !buddy) throw new Error('找不到指定同伴，请在网站同伴管理中添加');
  if (buddies.some(e => e.classList.contains('active') && e !== buddy)) throw new Error('已有其他同伴选中，请先检查');
  if (!block.classList.contains('selected')) block.click();
  if (buddy && !buddy.classList.contains('active')) buddy.click();
  return {court: task.court, companionRequired: buddies.length > 0};
}

export function verifyAndSubmit(task) {
  const selected = [...document.querySelectorAll('table .reserveBlock.selected')];
  if (selected.length !== 1) throw new Error('必须且只能选择一个场地时段');
  const block = selected[0];
  const cell = block.closest('td');
  const row = block.closest('tr');
  if (row.cells[0]?.textContent.trim() !== task.court) throw new Error('场号不匹配');
  let column = 0;
  for (const c of row.cells) { if (c === cell) break; column += c.colSpan || 1; }
  const header = [...block.closest('table').querySelectorAll('thead tr')].find(r => [...r.cells].some(c => c.textContent.trim() === task.time));
  const trailingOverhang = header && cell === row.cells[row.cells.length - 1] && cell.colSpan === 2 &&
    row.cells.length === header.cells.length && [...header.cells].every(c => c.colSpan === 1) &&
    [...row.cells].slice(0, -1).every(c => c.colSpan === 1) &&
    header.cells[header.cells.length - 1].textContent.trim() === task.time;
  if ((cell.colSpan > 1 && !trailingOverhang) || [...row.cells].some(c => c.rowSpan > 1))
    throw new Error('提交前目标格跨越多个时段或行');
  let pos = 0;
  let actualTime;
  for (const c of header?.cells || []) { if (pos === column) actualTime = c.textContent.trim(); pos += c.colSpan || 1; }
  if (actualTime !== task.time) throw new Error('所选时段不匹配');
  const parts = task.date.split('-').map(Number);
  // 与 inspectSlots 同一口径：站点在 1–9 号写零填充（12月01日），只比「几月几日」的数字。
  const monthDay = text => {
    const m = /(\d{1,2})月(\d{1,2})日/.exec((text || '').replace(/\s+/g, ''));
    return m ? `${Number(m[1])}-${Number(m[2])}` : null;
  };
  // 与 inspectSlots 同一口径：既认 .active 里的 span，也认元素自身文本。
  if (![...document.querySelectorAll('.active')].some(e =>
    [...e.querySelectorAll('span')].map(s => s.textContent).concat([e.textContent])
      .some(text => monthDay(text) === `${parts[1]}-${parts[2]}`)))
    throw new Error('提交前日期发生变化');
  const buddies = [...document.querySelectorAll('.buddy-row:not(.addBtn)')];
  if (task.requiresCompanion && !buddies.length) throw new Error(`${task.projectLabel}必须选择同伴，但同伴列表未加载或没有可选同伴`);
  const active = buddies.filter(e => e.classList.contains('active'));
  if (buddies.length && (active.length !== 1 || active[0].textContent.trim() !== task.companion))
    throw new Error('同伴选择不正确');
  const agree = document.querySelector('label.text-left.ivu-checkbox-wrapper input[type=checkbox]');
  const submit = [...document.querySelectorAll('.action .btn')].find(e => e.textContent.trim() === '提交');
  if (!agree?.checked || !submit || submit.classList.contains('disab') || submit.getAttribute('aria-disabled') === 'true')
    throw new Error('须知未勾选或提交不可用');
  if (task.prepareOnly) return {status: 'prepared'};
  submit.click();
  return {status: 'submitted'};
}

export function readOrder() {
  const body = (document.body.innerText || document.body.textContent || '').trim();
  const success = body.includes('您已经成功预约');
  const buttons = [...document.querySelectorAll('body *')].filter(e => /^支付\s*[（(]\d+s[）)]$/.test(e.textContent.trim()));
  const pay = buttons.filter(e => e.classList.contains('btn') && Number(/\d+/.exec(e.textContent)[0]) > 0 &&
    !e.matches('.disab, .disabled, [disabled], [aria-disabled="true"]') &&
    !e.closest('[hidden], [aria-hidden="true"]') &&
    [...function* () { for (let p = e; p; p = p.parentElement) yield p; }()].every(p =>
      getComputedStyle(p).display !== 'none' && getComputedStyle(p).visibility !== 'hidden'))
    .sort((a, b) => a.textContent.length - b.textContent.length || (a.contains(b) ? 1 : b.contains(a) ? -1 : 0))[0];
  const amounts = [...body.matchAll(/请您支付[：:]\s*[¥￥]\s*([\d,.]+)\s*元/g)].map(m => Number(m[1].replaceAll(',', '')));
  const slotLines = [...document.querySelectorAll('body *')].map(e => e.textContent.trim())
    .filter(s => /^[^：:\r\n]{1,40}[：:]\s*\d{2}:\d{2}\s*-\s*\d{2}:\d{2}$/.test(s))
    .map(s => s.replaceAll('：', ':').replace(/\s+/g, ''));
  return {body, slotLines: [...new Set(slotLines)], success, payable: !!pay && !/订单已(?:取消|关闭|过期)|您已经成功预约/.test(body), amount: amounts.length === 1 ? amounts[0] : null};
}

/**
 * 订单页明细是否已经渲染：verifyOrder 要核验的几段文字（场馆、项目、日期）都在才算就绪。
 * 订单页先画页头与支付区、明细行后到；不等明细就读正文，会把“还没渲染”误判成“信息不一致”。
 * 终态（已取消／已关闭／过期／已成功）不必再等明细。
 */
export function hasOrderDetail({markers, patterns}) {
  const text = document.body.innerText || document.body.textContent || '';
  if (/订单已(?:取消|关闭|过期)|您已经成功预约/.test(text)) return true;
  return (markers || []).every(marker => text.includes(marker)) &&
    (patterns || []).every(pattern => new RegExp(pattern).test(text));
}

export function payVerifiedOrder(expected) {
  const body = document.body.innerText || document.body.textContent || '';
  const amount = [...body.matchAll(/请您支付[：:]\s*[¥￥]\s*([\d,.]+)\s*元/g)];
  const address = new URL(location.href);
  const expectedTime = `${expected.court}:${expected.time}`.replace(/\s+/g, '');
  const ranges = [...new Set([...body.matchAll(/\d{2}:\d{2}\s*-\s*\d{2}:\d{2}/g)].map(m => m[0].replace(/\s+/g, '')))];
  const exactSlot = ranges.length === 1 && ranges[0] === expected.time.replace(/\s+/g, '') &&
    new RegExp('(?<!\\d)' + expected.court.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?!\\d)').test(body);
  const dateOk = expected.datePattern ? new RegExp(expected.datePattern).test(body) : body.includes(expected.dateLabel);
  if (address.origin !== 'https://ggtypt.nju.edu.cn' || address.searchParams.get('tradeNo') !== expected.tradeNo ||
      !body.includes(expected.venue) || !body.includes(expected.projectLabel) || !dateOk || !exactSlot ||
      amount.length !== 1 || Number(amount[0][1].replaceAll(',', '')) !== 0 || /订单已(?:取消|关闭|过期)|您已经成功预约/.test(body))
    throw new Error('支付前订单内容发生变化或金额不为0，停止');
  const candidates = [...document.querySelectorAll('body *')].filter(e => /^支付\s*[（(]\d+s[）)]$/.test(e.textContent.trim()));
  const pay = candidates.filter(e => e.classList.contains('btn') && Number(/\d+/.exec(e.textContent)[0]) > 0 &&
    !e.matches('.disab, .disabled, [disabled], [aria-disabled="true"]') &&
    !e.closest('[hidden], [aria-hidden="true"]') &&
    [...function* () { for (let p = e; p; p = p.parentElement) yield p; }()].every(p =>
      getComputedStyle(p).display !== 'none' && getComputedStyle(p).visibility !== 'hidden'))
    .sort((a, b) => a.textContent.length - b.textContent.length || (a.contains(b) ? 1 : b.contains(a) ? -1 : 0))[0];
  if (!pay) throw new Error('支付按钮不存在或倒计时结束');
  pay.click();
  return {status: 'payment_clicked'};
}
