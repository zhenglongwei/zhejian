const automator = require('C:/Users/longwei/node_modules/miniprogram-automator/out/index.js');
const assert = require('node:assert/strict');
const { PrismaClient } = require('../../backend/node_modules/@prisma/client');
const prisma = new PrismaClient();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const BASE = 'http://127.0.0.1:3000/api/v1';
const H = { 'content-type': 'application/json', 'x-store-id': 's_001', 'x-employee-id': 'u_owner_demo' };

async function api(path, method = 'GET', body) {
  const res = await fetch(BASE + path, { method, headers: H, body: body ? JSON.stringify(body) : undefined });
  const json = await res.json();
  if (json.code !== 0) throw new Error(`${path}: ${res.status} ${JSON.stringify(json)}`);
  return json.data;
}

(async () => {
  const stamp = Date.now().toString().slice(-6);
  const name = `UI师傅${stamp}`;
  const miniProgram = await automator.connect({ wsEndpoint: 'ws://127.0.0.1:9420' });
  let employeeId;
  try {
    await miniProgram.reLaunch('/pages/employees/index');
    await sleep(2500);
    await miniProgram.evaluate(() => {
      const app = getApp();
      Object.assign(app.globalData, { env: 'api', authMode: 'mock', environmentBlocked: false, apiBase: 'http://127.0.0.1:3000/api/v1' });
      app.setUser({ id: 'u_owner_demo', name: '演示老板', role: 'owner', roles: ['owner'] });
      const p = getCurrentPages().slice(-1)[0];
      p.loadEmployees();
    });
    await sleep(1200);

    const created = await miniProgram.evaluate((employeeName) => {
      const p = getCurrentPages().slice(-1)[0];
      p.openCreate();
      p.setData({ 'form.name': employeeName, 'form.phone': '13800000000' });
      p.setData({ 'roleOptions[0].selected': false, 'roleOptions[1].selected': true, 'roleOptions[2].selected': true });
      p.saveEmployee();
      return true;
    }, name);
    assert.ok(created);
    await sleep(1500);
    const list = await api('/merchant/employees/manage');
    const employee = list.employees.find((item) => item.name === name);
    assert.ok(employee, 'new employee should exist');
    employeeId = employee.id;
    assert.deepEqual(new Set(employee.roles), new Set(['advisor', 'technician']));
    console.log('PASS  UI 新增员工并保存兼岗角色', employeeId);

    const inviteView = await miniProgram.evaluate((id) => {
      const p = getCurrentPages().slice(-1)[0];
      const original = wx.showModal;
      wx.showModal = (options) => options.success({ confirm: true });
      p.createInvite({ currentTarget: { dataset: { id } } });
      wx.showModal = original;
      return true;
    }, employeeId);
    assert.ok(inviteView);
    await sleep(1200);
    const invite = await miniProgram.evaluate(() => {
      const p = getCurrentPages().slice(-1)[0];
      if (!p.data.invite) return null;
      let copied = '';
      const original = wx.setClipboardData;
      wx.setClipboardData = (options) => {
        copied = options.data;
        if (options.success) options.success();
      };
      p.copyInvite();
      wx.setClipboardData = original;
      return { invite: p.data.invite, copied };
    });
    assert.ok(invite, 'invite modal should contain real one-time code');
    assert.match(invite.invite.bindCode, /^[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    assert.equal(invite.invite.employeeId, employeeId);
    assert.ok(invite.copied.includes(invite.invite.bindCode));
    assert.ok(!JSON.stringify(invite).includes('codeHash'));
    console.log('PASS  UI 生成真实一次性邀请码并复制');

    await miniProgram.screenshot({ path: 'C:/Users/longwei/AppData/Local/Temp/employee-invite.png' });
    await miniProgram.evaluate(() => getCurrentPages().slice(-1)[0].closeInvite());

    await miniProgram.evaluate((id) => {
      const p = getCurrentPages().slice(-1)[0];
      p.openEdit({ currentTarget: { dataset: { id } } });
      p.setData({ 'roleOptions[1].selected': false, 'roleOptions[2].selected': true });
      p.saveEmployee();
    }, employeeId);
    await sleep(1400);
    const updated = (await api('/merchant/employees/manage')).employees.find((item) => item.id === employeeId);
    assert.deepEqual(updated.roles, ['technician']);
    console.log('PASS  UI 编辑员工角色');

    await prisma.employee.update({
      where: { id: employeeId },
      data: { wechatOpenId: `ui_unbind_test_${Date.now()}`, wechatBoundAt: new Date() }
    });
    await miniProgram.evaluate((id) => {
      const p = getCurrentPages().slice(-1)[0];
      const original = wx.showModal;
      wx.showModal = (options) => options.success({ confirm: true });
      p.unbind({ currentTarget: { dataset: { id } } });
      wx.showModal = original;
    }, employeeId);
    await sleep(1400);
    const unbound = (await api('/merchant/employees/manage')).employees.find((item) => item.id === employeeId);
    assert.equal(unbound.wechatBound, false);
    console.log('PASS  UI 解除微信绑定');

    await miniProgram.evaluate((id) => {
      const p = getCurrentPages().slice(-1)[0];
      const original = wx.showModal;
      wx.showModal = (options) => options.success({ confirm: true });
      p.toggleStatus({ currentTarget: { dataset: { id } } });
      wx.showModal = original;
    }, employeeId);
    await sleep(1300);
    const disabled = (await api('/merchant/employees/manage')).employees.find((item) => item.id === employeeId);
    assert.equal(disabled.status, 'disabled');
    console.log('PASS  UI 停用员工');

    await miniProgram.evaluate(() => {
      const p = getCurrentPages().slice(-1)[0];
      p.setData({ showEditor: false, invite: null });
      wx.pageScrollTo({ scrollTop: 0, duration: 0 });
    });
    await sleep(400);
    await miniProgram.screenshot({ path: 'C:/Users/longwei/AppData/Local/Temp/employees-list.png' });
    console.log('PASS  员工页截图');

    await api(`/merchant/employees/${employeeId}`, 'PATCH', { status: 'active' });
    await api(`/merchant/employees/${employeeId}`, 'PATCH', { roles: ['technician'] });
    console.log('EMPLOYEE_MANAGE_UI_OK');
  } finally {
    if (employeeId) {
      await prisma.auditTrail.deleteMany({ where: { OR: [{ actorId: employeeId }, { text: { contains: name } }] } });
      await prisma.employeeInvite.deleteMany({ where: { employeeId } });
      await prisma.employee.deleteMany({ where: { id: employeeId } });
    }
    await prisma.$disconnect();
    await miniProgram.disconnect();
  }
})().catch((error) => {
  console.error('FAIL', error);
  process.exit(1);
});
