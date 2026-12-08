/* 角色权限 devtools 实测：身份切换、按钮收敛、直接导航与员工管理页 */
const automator = require('C:/Users/longwei/node_modules/miniprogram-automator/out/index.js');
const assert = require('node:assert/strict');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let passed = 0;
function check(name, condition, extra) {
  if (!condition) throw new Error(`${name}${extra ? ': ' + JSON.stringify(extra) : ''}`);
  passed += 1;
  console.log('PASS ', name);
}

async function connect() {
  return automator.connect({ wsEndpoint: 'ws://127.0.0.1:9420' });
}

async function switchRole(miniProgram, role) {
  const result = await miniProgram.evaluate((roleKey) => {
    const app = getApp();
    const ids = { owner: 'u_owner_demo', advisor: 'u_001', technician: 'u_tech_demo' };
    const names = { owner: '演示老板', advisor: '陈师傅', technician: '演示师傅' };
    const roles = roleKey === 'hybrid' ? ['technician', 'advisor'] : [roleKey];
    const id = roleKey === 'hybrid' ? 'u_001' : ids[roleKey];
    const user = { id, name: names[roleKey] || '兼岗员工', role: roles[0], roles, roleLabel: roles.join('/') };
    app.globalData.authMode = 'mock';
    app.globalData.env = 'api';
    app.globalData.environmentBlocked = false;
    app.globalData.user = user;
    app.setUser(user);
    return app.globalData.user;
  }, role);
  await sleep(300);
  return result;
}

async function open(miniProgram, url) {
  await miniProgram.reLaunch(url);
  await sleep(2200);
  await miniProgram.evaluate(() => {
    const app = getApp();
    Object.assign(app.globalData, {
      env: 'api', authMode: 'mock', environmentBlocked: false,
      apiBase: 'http://127.0.0.1:3000/api/v1',
      store: { id: 's_001', name: '本地测试店' }
    });
  });
  await sleep(1000);
}

(async () => {
  const miniProgram = await connect();
  try {
    await switchRole(miniProgram, 'technician');
    await open(miniProgram, '/pages/mine/index');
    const techMine = await miniProgram.evaluate(() => {
      const p = getCurrentPages().slice(-1)[0];
      return {
        canQuote: p.data.perm ? p.data.perm.quoteWrite : undefined,
        manageVisible: p.data.showEmployeeManagement ?? p.data.canManageEmployees ?? p.data.canEmployeeManage,
        roles: p.data.user && p.data.user.roles
      };
    });
    check('师傅无报价与员工管理权限', techMine.canQuote === false && !techMine.manageVisible, techMine);

    await open(miniProgram, '/pages/employees/index');
    const denied = await miniProgram.evaluate(() => {
      const p = getCurrentPages().slice(-1)[0];
      return {
        denied: p.data.hasAccess === false || p.data.noPermission === true || p.data.canManage === false,
        requested: p.data.requested === true,
        employees: p.data.employees
      };
    });
    check('师傅直接进入员工管理显示无权限且不加载管理数据', denied.denied && (!denied.employees || denied.employees.length === 0), denied);

    await switchRole(miniProgram, 'advisor');
    await open(miniProgram, '/pages/employees/index');
    const advisorDenied = await miniProgram.evaluate(() => {
      const p = getCurrentPages().slice(-1)[0];
      return p.data.hasAccess === false || p.data.noPermission === true || p.data.canManage === false;
    });
    check('顾问同样不能管理员工', advisorDenied === true);

    await switchRole(miniProgram, 'owner');
    await open(miniProgram, '/pages/mine/index');
    const ownerMine = await miniProgram.evaluate(() => {
      const p = getCurrentPages().slice(-1)[0];
      return {
        manageVisible: p.data.showEmployeeManagement ?? p.data.canManageEmployees ?? p.data.canEmployeeManage,
        roles: p.data.user && p.data.user.roles
      };
    });
    check('老板可见员工管理且保留全部角色', ownerMine.manageVisible === true && ownerMine.roles.includes('owner'), ownerMine);

    await open(miniProgram, '/pages/employees/index');
    const ownerPage = await miniProgram.evaluate(() => {
      const p = getCurrentPages().slice(-1)[0];
      return {
        ready: p.data.hasAccess !== false && p.data.canManage !== false,
        count: (p.data.employees || []).length,
        hasCreate: typeof p.openCreate === 'function' || typeof p.showCreate === 'function' || typeof p.createEmployee === 'function'
      };
    });
    check('老板员工管理列表加载', ownerPage.ready && ownerPage.count >= 3, ownerPage);

    const orderId = 'o_6e0f7f8c-7601-46d7-b592-ebeb902eaf8a';
    await switchRole(miniProgram, 'technician');
    await open(miniProgram, `/pages/order/detail/index?id=${orderId}`);
    await sleep(1800);
    const techOrder = await miniProgram.evaluate(() => {
      const p = getCurrentPages().slice(-1)[0];
      return {
        actions: (p.data.workflowActions || []).map((item) => item.key),
        canWriteQuote: p.data.canWriteQuote,
        canConfirmQuote: p.data.canConfirmQuote,
        canHandover: p.data.canHandover,
        showInspect: p.data.showInspectAction
      };
    });
    check('师傅保留预检/施工类动作且无报价确认动作', techOrder.showInspect === true && techOrder.canWriteQuote === false && techOrder.canConfirmQuote === false && techOrder.actions.every((key) => !['quote', 'confirm', 'settlement', 'end'].includes(key)), techOrder);

    await open(miniProgram, `/pages/quote/edit/index?id=${orderId}`);
    const techQuote = await miniProgram.evaluate(() => {
      const p = getCurrentPages().slice(-1)[0];
      return { readOnly: p.data.readOnly, canWrite: p.data.canWrite, canAuthorize: p.data.canAuthorize };
    });
    check('师傅直接打开报价页为只读且无诊断授权', techQuote.readOnly === true && techQuote.canWrite === false && techQuote.canAuthorize === false, techQuote);

    await switchRole(miniProgram, 'owner');
    await open(miniProgram, `/pages/quote/edit/index?id=${orderId}`);
    const ownerQuote = await miniProgram.evaluate(() => {
      const p = getCurrentPages().slice(-1)[0];
      return { canWrite: p.data.canWrite, canAuthorize: p.data.canAuthorize };
    });
    check('老板保留报价与诊断授权能力', ownerQuote.canWrite === true && ownerQuote.canAuthorize === true, ownerQuote);

    const orderResponse = await fetch(`http://127.0.0.1:3000/api/v1/merchant/orders/${orderId}`, {
      headers: { 'x-store-id': 's_001', 'x-employee-id': 'u_owner_demo' }
    });
    const orderBody = await orderResponse.json();
    await switchRole(miniProgram, 'advisor');
    await open(miniProgram, `/pages/quote/edit/index?id=${orderId}`);
    const pendingStarted = await miniProgram.evaluate((id) => {
      const p = getCurrentPages().slice(-1)[0];
      const originalRequest = wx.request;
      getApp().__restoreQuoteRequest = originalRequest;
      wx.request = (options) => {
        if (options.url.includes(`/merchant/orders/${id}`) && (!options.method || options.method === 'GET')) {
          getApp().__pendingQuoteRequest = options;
          return;
        }
        originalRequest(options);
      };
      p.onLoad({ id });
      return p.data.canWrite;
    }, orderId);
    check('竞态准备：顾问发起报价请求时可写', pendingStarted === true);
    await switchRole(miniProgram, 'technician');
    await miniProgram.evaluate((order) => {
      const app = getApp();
      const options = app.__pendingQuoteRequest;
      wx.request = app.__restoreQuoteRequest;
      options.success({ statusCode: 200, data: { code: 0, data: order } });
    }, orderBody.data);
    await sleep(800);
    const racedQuote = await miniProgram.evaluate(() => {
      const p = getCurrentPages().slice(-1)[0];
      return { readOnly: p.data.readOnly, canWrite: p.data.canWrite, canAuthorize: p.data.canAuthorize };
    });
    check('报价响应期间降权不会恢复旧可写状态', racedQuote.readOnly === true
      && racedQuote.canWrite === false && racedQuote.canAuthorize === false, racedQuote);

    await switchRole(miniProgram, 'hybrid');
    await open(miniProgram, '/pages/mine/index');
    const hybrid = await miniProgram.evaluate(() => {
      const p = getCurrentPages().slice(-1)[0];
      return {
        roles: p.data.currentRoles,
        quoteWrite: p.data.perm.quoteWrite,
        casePublish: p.data.perm.casePublish,
        employeeManage: p.data.perm.employeeManage
      };
    });
    check('顾问兼岗实际获得报价/案例权限但无员工管理', hybrid.roles.length === 2
      && hybrid.quoteWrite === true && hybrid.casePublish === true && hybrid.employeeManage === false, hybrid);

    await switchRole(miniProgram, 'owner');
    await miniProgram.evaluate(() => {
      const app = getApp();
      const user = Object.assign({}, app.globalData.user, {
        id: 'u_owner_demo', roles: ['owner', 'advisor'], role: 'owner'
      });
      app.setUser(user);
      const p = getCurrentPages().slice(-1)[0];
      p.onShow();
    });
    const ownerHybrid = await miniProgram.evaluate(() => {
      const p = getCurrentPages().slice(-1)[0];
      return { employeeManage: p.data.perm.employeeManage, quoteWrite: p.data.perm.quoteWrite };
    });
    check('老板兼岗保留员工管理与报价并集', ownerHybrid.employeeManage === true && ownerHybrid.quoteWrite === true, ownerHybrid);

    console.log(`== RBAC devtools ${passed} 项通过 ==`);
  } finally {
    await miniProgram.disconnect();
  }
})().catch((error) => {
  console.error('FAIL', error);
  process.exit(1);
});
