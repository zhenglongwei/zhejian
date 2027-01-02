// 每日售后提醒汇总：员工自愿订阅（一次性订阅授权一次 = 可发一条），每天一条把该店「已过期 / 待跟进」提醒汇总推给员工微信；
// 提醒可指定接收人（只发给该员工），未指定的历史提醒仍按门店全员发送。
// 定时触发：POST /api/ops/reminders/digest/run（运营后台口令换取的短时 JWT）或 scripts/reminder-digest-cron.js（服务器 crontab）。

const prisma = require('../lib/prisma');
const config = require('../config');
const { notFound, badRequest } = require('../lib/http-error');
const { reminderStage, reminderView, sortReminderViews } = require('../domain/reminder');
const { normalizeRoles } = require('../domain/permissions');
const { getAccessToken, sendSubscribeMessage } = require('./wechat-subscribe-service');

const QUOTA_MAX = 30;

function cutThing(text, max = 20) {
  const value = String(text || '').replace(/\s+/g, ' ').trim();
  if (value.length <= max) return value;
  return `${value.slice(0, max - 1)}…`;
}

// 到期提示短语（仅用于订阅消息备注，≤20 字的 thing 字段）。
function dueHint(item) {
  if (!item) return '';
  if (item.stage === 'overdue') {
    const days = Math.max(1, Math.abs(Number(item.daysLeft) || 0));
    return `过期${days}天`;
  }
  if (item.stage === 'due') {
    if (Number(item.daysLeft) === 0) return '今天到期';
    return `还有${Number(item.daysLeft) || 0}天`;
  }
  return '';
}

// 汇总字段按门店已申请到的微信模板（模板编号 77931「增项待确认通知」· 待办提醒场景）约定：
// car_number1 车牌号 / thing2 维修项目 / thing4 备注。一条汇总只发一条：取最紧急那条提醒的车牌与到期提示。
function buildDigestMessage(input = {}) {
  const items = sortReminderViews(input.items || []);
  const top = items[0] || null;
  const plate = cutThing((top && top.plate) || '未登记', 12);
  const title = cutThing(`售后提醒 ${items.length} 条待跟进`, 20);
  let remark = '打开小程序查看';
  if (top) {
    const hint = dueHint(top);
    remark = cutThing(`${top.typeLabel || '提醒'}${top.plate ? ` ${top.plate}` : ''}${hint ? ` ${hint}` : ''}`, 20);
  }
  return {
    plate,
    title,
    remark,
    data: {
      car_number1: { value: plate },
      thing2: { value: title },
      thing4: { value: remark }
    }
  };
}

// 门店端查询当前员工是否已开启每日提醒 + 剩余可发条数 + 模板配置状态。
async function getDigestStatus(auth, options = {}) {
  const db = options.db || prisma;
  const cfg = options.config || config;
  const employee = await db.employee.findFirst({
    where: { id: auth.employeeId, storeId: auth.storeId },
    select: {
      id: true,
      wechatOpenId: true,
      reminderDigestEnabled: true,
      reminderDigestQuota: true,
      reminderDigestLastAt: true
    }
  });
  if (!employee) throw notFound('员工不存在');
  const templateId = String(cfg.reminderDigest && cfg.reminderDigest.templateId || '');
  return {
    configured: Boolean(templateId),
    templateId,
    bound: Boolean(employee.wechatOpenId),
    enabled: Boolean(employee.reminderDigestEnabled),
    quota: Number(employee.reminderDigestQuota) || 0,
    lastDigestAt: employee.reminderDigestLastAt ? new Date(employee.reminderDigestLastAt).getTime() : 0
  };
}

// 员工在小程序里点允许订阅（wx.requestSubscribeMessage 返回 accept）后调用：开关打开，可发条数 +count（最多 30）。
async function recordDigestSubscribe(auth, payload = {}, options = {}) {
  const db = options.db || prisma;
  const cfg = options.config || config;
  const count = Math.max(1, Math.min(10, Math.floor(Number(payload.count) || 1)));
  const employee = await db.employee.findFirst({
    where: { id: auth.employeeId, storeId: auth.storeId },
    select: { id: true, wechatOpenId: true, reminderDigestQuota: true }
  });
  if (!employee) throw notFound('员工不存在');
  if (!employee.wechatOpenId) throw badRequest('当前账号未绑定微信，无法接收订阅消息');
  const quota = Math.min(QUOTA_MAX, (Number(employee.reminderDigestQuota) || 0) + count);
  const updated = await db.employee.update({
    where: { id: employee.id },
    data: { reminderDigestEnabled: true, reminderDigestQuota: quota }
  });
  const templateId = String(cfg.reminderDigest && cfg.reminderDigest.templateId || '');
  return {
    configured: Boolean(templateId),
    enabled: true,
    quota: Number(updated && updated.reminderDigestQuota !== undefined ? updated.reminderDigestQuota : quota)
  };
}

// 门店端读取可选接收人 + 每个人是否已绑定微信、开启提醒、剩余条数。
async function listReminderRecipients(auth, options = {}) {
  const db = options.db || prisma;
  const employees = await db.employee.findMany({
    where: { storeId: auth.storeId, status: 'active' },
    select: {
      id: true,
      name: true,
      roles: true,
      wechatOpenId: true,
      reminderDigestEnabled: true,
      reminderDigestQuota: true
    },
    orderBy: { createdAt: 'asc' }
  });
  const selfId = String((auth && auth.employeeId) || '').trim();
  const recipients = (employees || []).map((employee) => {
    const roles = normalizeRoles(employee.roles);
    const wechatBound = Boolean(employee.wechatOpenId);
    const digestEnabled = Boolean(employee.reminderDigestEnabled);
    const quota = Number(employee.reminderDigestQuota) || 0;
    return {
      id: employee.id,
      name: employee.name || '未命名',
      roles,
      owner: roles.includes('owner'),
      isSelf: employee.id === selfId,
      wechatBound,
      digestEnabled,
      quota,
      ready: wechatBound && digestEnabled && quota > 0
    };
  });
  return { recipients };
}

// 每日汇总：找出所有门店进入「待跟进 / 已过期」的提醒，给指定接收人或（历史未指定时）已开启且还有可发条数的员工各发一条订阅消息。
// 发送成功扣 1 条；微信返回 43101（用户拒收）则关闭该员工开关，避免每天无效调用。
async function runDailyDigest(options = {}) {
  const db = options.db || prisma;
  const cfg = options.config || config;
  const now = options.now ? new Date(options.now) : new Date();
  const rows = await db.reminder.findMany({
    where: { status: { in: ['pending', 'notified'] } },
    take: 5000
  });
  const byStore = new Map();
  (rows || []).forEach((row) => {
    const stage = reminderStage(row, now);
    if (stage !== 'due' && stage !== 'overdue') return;
    if (!byStore.has(row.storeId)) {
      byStore.set(row.storeId, { legacy: [], byRecipient: new Map() });
    }
    const bucket = byStore.get(row.storeId);
    const view = reminderView(row, now);
    const recipientId = String(row.recipientEmployeeId || '').trim();
    if (!recipientId) {
      bucket.legacy.push(view);
    } else {
      if (!bucket.byRecipient.has(recipientId)) bucket.byRecipient.set(recipientId, []);
      bucket.byRecipient.get(recipientId).push(view);
    }
  });
  const storeIds = [...byStore.keys()];
  const summary = { ok: true, stores: storeIds.length, sent: 0, failed: 0, skipped: 0, reason: '' };
  if (!storeIds.length) {
    summary.reason = 'no_due_reminders';
    return summary;
  }
  const templateId = String(cfg.reminderDigest && cfg.reminderDigest.templateId || '');
  if (!templateId) {
    summary.skipped = storeIds.length;
    summary.reason = 'template_not_configured';
    return summary;
  }

  const stores = await db.store.findMany({ where: { id: { in: storeIds } }, select: { id: true, name: true } });
  const storeNames = new Map((stores || []).map((store) => [store.id, store.name || '门店']));
  const employees = await db.employee.findMany({
    where: { storeId: { in: storeIds }, status: 'active', reminderDigestEnabled: true, reminderDigestQuota: { gt: 0 } }
  });

  let token = '';
  let tokenError = '';
  for (const employee of employees || []) {
    const bucket = byStore.get(employee.storeId);
    if (!bucket) continue;
    const own = bucket.byRecipient.get(employee.id) || [];
    const items = bucket.legacy.concat(own);
    if (!items.length) continue;
    if (!employee.wechatOpenId) {
      summary.skipped += 1;
      continue;
    }
    if (!token) {
      try {
        token = await getAccessToken({ config: cfg, fetch: options.fetch, now: now.getTime() });
      } catch (error) {
        tokenError = (error && error.message) || '微信接口凭据获取失败';
        break;
      }
    }
    const message = buildDigestMessage({ storeName: storeNames.get(employee.storeId) || '门店', items, now });
    let result;
    try {
      result = await sendSubscribeMessage({
        openid: employee.wechatOpenId,
        templateId,
        page: cfg.reminderDigest.page,
        miniprogramState: cfg.reminderDigest.miniprogramState,
        data: message.data
      }, { config: cfg, fetch: options.fetch, accessToken: token });
    } catch (error) {
      result = { ok: false, errcode: -1, errmsg: (error && error.message) || '发送异常' };
    }
    if (result.ok) {
      summary.sent += 1;
      const remaining = Math.max(0, (Number(employee.reminderDigestQuota) || 0) - 1);
      await db.employee.update({
        where: { id: employee.id },
        data: { reminderDigestQuota: remaining, reminderDigestLastAt: now }
      });
    } else {
      summary.failed += 1;
      if (result.errcode === 43101) {
        try {
          await db.employee.update({ where: { id: employee.id }, data: { reminderDigestEnabled: false } });
        } catch (error) {
          // 取消失败不影响本轮其余发送。
        }
      }
    }
  }
  if (tokenError) {
    summary.ok = false;
    summary.reason = 'token_failed';
    summary.error = tokenError;
  }
  return summary;
}

module.exports = {
  QUOTA_MAX,
  buildDigestMessage,
  getDigestStatus,
  recordDigestSubscribe,
  listReminderRecipients,
  runDailyDigest
};
