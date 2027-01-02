// 售后提醒小程序端：utils/reminders.js 纯函数 + 页面/工作台/底栏/接口静态接线。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '../..');
const view = require(path.join(ROOT, 'utils/reminders.js'));

function read(relativePath) {
  return fs.readFileSync(path.join(ROOT, relativePath), 'utf8');
}

test('presentReminder: 类型、阶段样式、到期文案（过期/今天/明天/天数）', () => {
  const overdue = view.presentReminder({ id: 'a', type: 'followup', title: '交车回访', stage: 'overdue', daysLeft: -3, dueDate: '2026-12-29', plate: '浙A12345', needsAction: true });
  assert.equal(overdue.typeText, '回访');
  assert.equal(overdue.titleText, '交车回访');
  assert.equal(overdue.stageClass, 'pill--danger');
  assert.equal(overdue.dueText, '已过期 3 天');
  assert.equal(overdue.dueLine, '2026-12-29');
  assert.equal(overdue.completeText, '记录回访');

  assert.equal(view.presentReminder({ type: 'insurance', stage: 'due', daysLeft: 0, title: '保险到期' }).dueText, '今天到期');
  assert.equal(view.presentReminder({ type: 'insurance', stage: 'due', daysLeft: 1 }).dueText, '明天到期');
  assert.equal(view.presentReminder({ type: 'insurance', stage: 'upcoming', daysLeft: 12 }).dueText, '还有 12 天');
  assert.equal(view.presentReminder({ type: 'maintenance', stage: 'upcoming', daysLeft: null, dueMileage: 55000 }).dueText, '55000 km 时');
  assert.equal(view.presentReminder({ type: 'maintenance', stage: 'upcoming', daysLeft: 100, dueDate: '2027-04-10', dueMileage: 55000 }).dueLine, '2027-04-10 · 55000 km');

  const done = view.presentReminder({ type: 'maintenance', stage: 'done', daysLeft: -1 });
  assert.equal(done.dueText, '已完成');
  assert.equal(done.stageClass, 'pill--success');
  assert.equal(done.completeText, '标记完成');
  assert.equal(done.titleText, '保养');
  assert.equal(view.presentReminder({ type: 'warranty', stage: 'ignored' }).dueText, '已忽略');
});

test('presentList: 用后端 summary，不自己重算 needsAction', () => {
  const payload = {
    reminders: [
      { id: 'a', type: 'insurance', stage: 'overdue', daysLeft: -1, needsAction: true },
      { id: 'b', type: 'maintenance', stage: 'upcoming', daysLeft: 90, needsAction: false }
    ],
    summary: { total: 5, overdue: 1, due: 2, notified: 0, upcoming: 2, done: 0, ignored: 0, needsAction: 3 }
  };
  const result = view.presentList(payload);
  assert.equal(result.reminders.length, 2);
  assert.equal(result.reminders[0].stageClass, 'pill--danger');
  assert.equal(result.summary.total, 5);
  assert.equal(result.summary.needsAction, 3);

  const empty = view.presentList(null);
  assert.deepEqual(empty.summary, { total: 0, needsAction: 0, overdue: 0, due: 0 });
  assert.deepEqual(empty.reminders, []);
});

test('digestButtonText: 未开通 / 已开且有配额 / 配额用完 / 未开', () => {
  assert.equal(view.digestButtonText(null), '每日提醒未开通');
  assert.equal(view.digestButtonText({ configured: false }), '每日提醒未开通');
  assert.equal(view.digestButtonText({ configured: true, enabled: false, quota: 0 }), '开启每日提醒');
  assert.equal(view.digestButtonText({ configured: true, enabled: true, quota: 3 }), '每日提醒已开 · 剩 3 次');
  assert.equal(view.digestButtonText({ configured: true, enabled: true, quota: 0 }), '再开一次每日提醒');
});

test('buildCreatePayload / validateCreatePayload: 去空值、转日期与里程', () => {
  const payload = view.buildCreatePayload({ plate: ' 浙A12345 ', date: '2027-03-01', mileage: '55000', note: '  ' }, 'insurance');
  assert.deepEqual(payload, { type: 'insurance', plate: '浙A12345', dueAt: '2027-03-01T00:00:00+08:00', dueMileage: 55000 });
  assert.equal(view.validateCreatePayload(payload), '');

  const onlyPlate = view.buildCreatePayload({ plate: '浙A12345', date: '', mileage: '' }, 'insurance');
  assert.deepEqual(onlyPlate, { type: 'insurance', plate: '浙A12345' });
  assert.equal(view.validateCreatePayload(onlyPlate), '填一个到期日期或里程');

  assert.equal(view.validateCreatePayload({ type: 'maintenance', dueAt: '2027-03-01T00:00:00+08:00', dueMileage: -5 }), '到期里程不正确');
  assert.equal(view.validateCreatePayload({ dueAt: '2027-03-01T00:00:00+08:00' }), '请选择提醒类型');
});

test('todayKey: 本地日期 YYYY-MM-DD', () => {
  assert.equal(view.todayKey(new Date(2027, 0, 1)), '2027-01-01');
  assert.equal(view.todayKey(new Date(2027, 11, 31)), '2027-12-31');
});

test('静态接线：app.json、提醒页、接口方法', () => {
  const appJson = JSON.parse(read('app.json'));
  assert.ok(appJson.pages.includes('pages/reminders/index'));
  for (const ext of ['js', 'json', 'wxml', 'wxss']) {
    assert.ok(fs.existsSync(path.join(ROOT, `pages/reminders/index.${ext}`)), `缺少 pages/reminders/index.${ext}`);
  }
  const pageJs = read('pages/reminders/index.js');
  assert.match(pageJs, /api\.listReminders/);
  assert.match(pageJs, /api\.completeReminder/);
  assert.match(pageJs, /api\.ignoreReminder/);
  assert.match(pageJs, /api\.createReminder/);
  assert.match(pageJs, /wx\.requestSubscribeMessage/);
  assert.match(pageJs, /api\.subscribeReminderDigest/);
  assert.match(pageJs, /PERMISSIONS\.APPOINTMENT_WRITE/);
  const pageWxml = read('pages/reminders/index.wxml');
  assert.match(pageWxml, /bindtap="switchFilter"/);
  assert.match(pageWxml, /bindtap="enableDigest"/);
  assert.match(pageWxml, /bindtap="submitComplete"/);
  assert.match(pageWxml, /bindtap="submitCreate"/);
  assert.match(pageWxml, /empty-state/);

  const api = read('services/api.js');
  for (const name of ['listReminders', 'createReminder', 'updateReminder', 'completeReminder', 'ignoreReminder', 'getReminderDigest', 'subscribeReminderDigest']) {
    assert.match(api, new RegExp(`function ${name}\\(`), `api.js 缺少 ${name}`);
    assert.match(api, new RegExp(`\\b${name}[,}]`), `api.js 未导出 ${name}`);
  }
  assert.match(api, /\/merchant\/reminders/);
  assert.match(api, /\/reminders\/digest\/subscribe/);
});

test('静态接线：工作台提醒区 + 当天弹层 + 底栏角标', () => {
  const workbenchJs = read('pages/workbench/index.js');
  assert.match(workbenchJs, /api\.listReminders\(\{ filter: 'open' \}\)/);
  assert.match(workbenchJs, /syncReminderBadge/);
  assert.match(workbenchJs, /maybePopupReminders/);
  assert.match(workbenchJs, /reminder_popup_\$\{storeId\}_\$\{todayKey/);
  assert.match(workbenchJs, /getTabBar\(\)/);
  assert.match(workbenchJs, /goReminders/);
  assert.match(workbenchJs, /wx\.navigateTo\(\{ url: '\/pages\/reminders\/index' \}\)/);

  const workbenchWxml = read('pages/workbench/index.wxml');
  assert.match(workbenchWxml, /售后提醒/);
  assert.match(workbenchWxml, /bindtap="goReminders"/);
  assert.match(workbenchWxml, /wx:if="\{\{reminderPopup\}\}"/);
  assert.match(workbenchWxml, /bindtap="closeReminderPopup"/);

  const tabbarJs = read('custom-tab-bar/index.js');
  assert.match(tabbarJs, /badge: 0/);
  const tabbarWxml = read('custom-tab-bar/index.wxml');
  assert.match(tabbarWxml, /index === 0 && badge > 0/);
  assert.match(tabbarWxml, /tabbar__badge/);
  const tabbarWxss = read('custom-tab-bar/index.wxss');
  assert.match(tabbarWxss, /\.tabbar__badge\s*\{/);
});
