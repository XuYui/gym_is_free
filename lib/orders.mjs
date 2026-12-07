// 预约记录（服务器端）是“到底有没有下单”的唯一权威：本地 logs/task-*.json 只当记录，不参与判断。
// 数据来源是 https://ggtypt.nju.edu.cn/venue/orders 的“预约记录”表格（站点自己的接口带签名头，
// 自己造请求容易失效，直接读页面表格更稳：实测一次 0.7 秒左右）。
export const ORDERS_URL = 'https://ggtypt.nju.edu.cn/venue/orders';

/** 在页面里读“预约记录”表格：返回表头与每一行的单元格文字。 */
export function readOrderTable() {
  const table = [...document.querySelectorAll('table')].find(table =>
    [...table.querySelectorAll('thead th')].some(th => th.innerText.includes('订单号')));
  if (!table) return {present: false, heads: [], rows: []};
  const heads = [...table.querySelectorAll('thead th')].map(th => th.innerText.replace(/\s+/g, ' ').trim());
  const rows = [...table.querySelectorAll('tbody tr')]
    .map(tr => {
      const cells = [...tr.children].map(td => td.innerText.replace(/\s+/g, ' ').trim());
      return {cells, text: tr.innerText.replace(/\s+/g, ' ').trim()};
    })
    .filter(row => /D\d{6,}/.test(row.text));
  return {present: true, heads, rows};
}

const cell = (row, heads, title) => {
  const index = heads.findIndex(head => head.includes(title));
  return index < 0 ? '' : (row.cells[index] || '');
};

/** 把一行表格文本拆成 {tradeNo, date, time, space, payStatus, orderStatus, cancelled}。 */
export function parseOrderRow(row, heads) {
  const tradeNo = (row.text.match(/D\d{6,}/) || [])[0] || '';
  const date = (cell(row, heads, '使用日期').match(/\d{4}-\d{2}-\d{2}/) || [])[0] || '';
  const slot = cell(row, heads, '场地及使用时间');
  // “健身房 21:00-22:00”或“15号 16:00-17:00”：时间取最后一段，前面是场地名。
  const time = (slot.match(/(\d{1,2}:\d{2}\s*-\s*\d{1,2}:\d{2})/) || [])[1] || '';
  const space = time ? slot.replace(time, '').trim() : slot.trim();
  const payStatus = cell(row, heads, '支付状态');
  const orderStatus = cell(row, heads, '订单状态');
  return {
    tradeNo, date, time: time.replace(/\s+/g, ''), space, payStatus, orderStatus,
    venue: cell(row, heads, '预约场馆'), created: cell(row, heads, '下单时间'),
    cancelled: /取消|关闭|失效|退订成功/.test(orderStatus)
  };
}

/** 找出与任务同时段（同一天同一时段）且仍然有效的记录：站点就是按这个拦“重复预约”的。 */
export function findConflicts(orders, task) {
  const date = task.date;
  const time = task.time.replace(/\s+/g, '');
  return orders.filter(order => order.date === date && order.time === time && !order.cancelled);
}

/** 时间段是否已经有有效预约（任何项目都算，站点按账号+时段判重）。 */
export function hasConflict(orders, task) {
  return findConflicts(orders, task)[0] || null;
}

/**
 * 打开（或复用）“预约记录”页读一次订单；返回 {orders, present, ms}。
 * 每次读完就把标签页关掉，免得跟选场页抢焦点。
 */
export async function readOrders(context, {url = ORDERS_URL, timeoutMs = 12000, keepPage = false} = {}) {
  const started = Date.now();
  const page = await context.newPage();
  try {
    await page.goto(url, {waitUntil: 'domcontentloaded'});
    await page.waitForFunction(() => {
      if (document.body.innerText.includes('登录')) return false;
      const table = [...document.querySelectorAll('table')].find(table =>
        [...table.querySelectorAll('thead th')].some(th => th.innerText.includes('订单号')));
      if (!table) return false;
      // 有订单号就是有数据；没有任何订单号时，只有站点自己显示了“暂无数据”才算读完了，
      // 否则只是表格还在加载——把“还没加载”当成“没有订单”会让重复下单检查形同虚设。
      if (/D\d{6,}/.test(table.innerText)) return true;
      const tip = table.querySelector('.ivu-table-tip') || table.parentElement?.querySelector('.ivu-table-tip');
      return !!tip && tip.offsetHeight > 0 && /暂无数据/.test(tip.innerText);
    }, undefined, {timeout: timeoutMs});
    const table = await page.evaluate(readOrderTable);
    const orders = table.rows.map(row => parseOrderRow(row, table.heads));
    return {orders, present: table.present, heads: table.heads, ms: Date.now() - started, page: keepPage ? page : null};
  } finally {
    if (!keepPage) await page.close().catch(() => {});
  }
}
