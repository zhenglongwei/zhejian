/* 角色权限 devtools 实测：老板与员工两个角色、直接导航与员工管理页 */
const automator = require('C:/Users/longwei/node_modules/miniprogram-automator/out/index.js');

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
    const ids = { owner: 'u_owner_demo', staff: 'u_tech_demo' };
    const names = { owner: '演示老板', staff: '演示员工' };
    const user = { id: ids[roleKey], name: names[roleKey], role: roleKey, roles: [roleKey], roleLabel: names[roleKey] };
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
    await switchRole(miniProgram, 'staff');
    await open(miniProgram, '/pages/mine/index');
    const staffMine = await miniProgram.evaluate(() => {
      const p = getCurrentPages().slice(-1)[0];
      return {
        canQuote: p.data.perm ? p.data.perm.quoteWrite : undefined,
        manageVisible: p.data.showEmployeeManagement ?? p.data.canManageEmployees ?? p.data.canEmployeeManage,
        roles: p.data.user && p.data.user.roles
      };
    });
    check('员工可报价但没有员工管理权限', staffMine.canQuote === true && !staffMine.manageVisible, staffMine);

    await open(miniProgram, '/pages/employees/index');
    const denied = await miniProgram.evaluate(() => {
      const p = getCurrentPages().slice(-1)[0];
      return {
        denied: p.data.hasAccess === false || p.data.noPermission === true || p.data.canManage === false,
        requested: p.data.requested === true,
        employees: p.data.employees
      };
    });
    check('员工直接进入员工管理显示无权限且不加载管理数据', denied.denied && (!denied.employees || denied.employees.length === 0), denied);

    await switchRole(miniProgram, 'owner');
    await open(miniProgram, '/pages/mine/index');
    const ownerMine = await miniProgram.evaluate(() => {
      const p = getCurrentPages().slice(-1)[0];
      return {
        manageVisible: p.data.showEmployeeManagement ?? p.data.canManageEmployees ?? p.data.canEmployeeManage,
        roles: p.data.user && p.data.user.roles
      };
    });
    check('老板可见员工管理且保留老板角色', ownerMine.manageVisible === true && ownerMine.roles.includes('owner'), ownerMine);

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
    await switchRole(miniProgram, 'staff');
    await open(miniProgram, `/pages/order/detail/index?id=${orderId}`);
    await sleep(1800);
    const staffOrder = await miniProgram.evaluate(() => {
      const p = getCurrentPages().slice(-1)[0];
      return {
        actions: (p.data.workflowActions || []).map((item) => item.key),
        canWriteQuote: p.data.canWriteQuote,
        canConfirmQuote: p.data.canConfirmQuote,
        canHandover: p.data.canHandover,
        showInspect: p.data.showInspectAction
      };
    });
    check('员工保留预检、报价、确认与交车能力', staffOrder.showInspect === true
      && staffOrder.canWriteQuote === true && staffOrder.canConfirmQuote === true
      && staffOrder.canHandover === true, staffOrder);

    await open(miniProgram, `/pages/quote/edit/index?id=${orderId}`);
    const staffQuote = await miniProgram.evaluate(() => {
      const p = getCurrentPages().slice(-1)[0];
      return {
        readOnly: p.data.readOnly, quoteLocked: p.data.quoteLocked,
        canWrite: p.data.canWrite, canAuthorize: p.data.canAuthorize,
        accessDenied: p.data.accessDenied
      };
    });
    check('员工直接打开报价页具备写入与诊断授权', staffQuote.accessDenied === false
      && staffQuote.canWrite === !staffQuote.quoteLocked
      && staffQuote.canAuthorize === !staffQuote.quoteLocked, staffQuote);

    await switchRole(miniProgram, 'owner');
    await open(miniProgram, `/pages/quote/edit/index?id=${orderId}`);
    const ownerQuote = await miniProgram.evaluate(() => {
      const p = getCurrentPages().slice(-1)[0];
      return {
        quoteLocked: p.data.quoteLocked,
        canWrite: p.data.canWrite,
        canAuthorize: p.data.canAuthorize
      };
    });
    check('老板保留报价与诊断授权能力', ownerQuote.canWrite === !ownerQuote.quoteLocked
      && ownerQuote.canAuthorize === !ownerQuote.quoteLocked, ownerQuote);

    // 旧版本缓存里的顾问、师傅角色仍要归一为员工，不恢复已下线的角色。
    await switchRole(miniProgram, 'staff');
    await open(miniProgram, '/pages/mine/index');
    const legacy = await miniProgram.evaluate(() => {
      const app = getApp();
      app.setUser({ id: 'u_tech_demo', name: '演示员工', role: 'technician', roles: ['technician', 'advisor'] });
      const p = getCurrentPages().slice(-1)[0];
      p.onShow();
      return {
        roles: p.data.currentRoles,
        quoteWrite: p.data.perm.quoteWrite,
        employeeManage: p.data.perm.employeeManage
      };
    });
    check('旧版本缓存的顾问、师傅角色归一为员工', legacy.roles.length === 1 && legacy.roles[0] === 'staff'
      && legacy.quoteWrite === true && legacy.employeeManage === false, legacy);

    console.log(`== RBAC devtools ${passed} 项通过 ==`);
  } finally {
    await miniProgram.disconnect();
  }
})().catch((error) => {
  console.error('FAIL', error);
  process.exit(1);
});
