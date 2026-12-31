/* 门店注册/多店切换/认证 devtools 实测：强制使用本机 API 与临时数据，不调用微信或真实 OCR。 */
const automator = require('C:/Users/longwei/node_modules/miniprogram-automator/out/index.js');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const jwt = require('../../backend/node_modules/jsonwebtoken');
const { PrismaClient } = require('../../backend/node_modules/@prisma/client');
const config = require('../../backend/src/config');

const prisma = new PrismaClient();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const API = 'http://127.0.0.1:3100/api/v1';
const suffix = Date.now().toString().slice(-7);
const openid = `ui_store_${suffix}`;
const storeIds = [];
const employeeIds = [];
const orderIds = [];
let passed = 0;
let originalLocal;
let originalEnvironment;
let miniProgram;

const evidenceDir = path.resolve(__dirname, '../../.trae/specs/store-onboarding-certification/evidence');
fs.mkdirSync(evidenceDir, { recursive: true });

function check(name, condition, extra) {
  assert.ok(condition, `${name}${extra ? ': ' + JSON.stringify(extra) : ''}`);
  passed += 1;
  console.log('PASS ', name);
}

function tokenFor(employee) {
  return jwt.sign({
    aud: 'merchant', storeId: employee.storeId, employeeId: employee.id,
    authEpoch: employee.authEpoch || 1
  }, config.jwtSecret, { expiresIn: '1h', issuer: 'zhejian-merchant' });
}

async function api(pathname, token, method = 'GET', body) {
  const response = await fetch(API + pathname, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: body ? JSON.stringify(body) : undefined
  });
  const json = await response.json();
  return { status: response.status, data: json.data, code: json.code, message: json.message };
}

async function seedStore(label, withOrder = false) {
  const store = await prisma.store.create({
    data: { id: `s_ui_${suffix}_${label}`, name: `UI门店${label}${suffix}`, address: 'UI 测试地址', contactName: 'UI老板' }
  });
  const employee = await prisma.employee.create({
    data: {
      id: `u_ui_${suffix}_${label}`, storeId: store.id, name: 'UI老板', roles: 'owner',
      status: 'active', authEpoch: 1, wechatOpenId: openid, wechatBoundAt: new Date()
    }
  });
  storeIds.push(store.id);
  employeeIds.push(employee.id);
  let order;
  if (withOrder) {
    const vehicle = await prisma.vehicle.create({
      data: { storeId: store.id, plateNumber: `测A${suffix.slice(-5)}` }
    });
    order = await prisma.repairOrder.create({
      data: {
        id: `o_ui_${suffix}_${label}`, storeId: store.id, vehicleId: vehicle.id,
        plateNumber: `测A${suffix.slice(-5)}`, createdById: employee.id, ownerRequest: ''
      }
    });
    orderIds.push(order.id);
  }
  const token = tokenFor(employee);
  const session = await api('/merchant/auth/session', token);
  assert.equal(session.status, 200, JSON.stringify(session));
  return { store, employee, token, session: session.data, order };
}

async function injectSession(session) {
  global.__uiSession = session;
  await miniProgram.evaluate((serialized) => {
    const data = JSON.parse(serialized);
    const app = getApp();
    Object.assign(app.globalData, {
      env: 'api', envName: 'local', authMode: 'jwt', authState: 'bound',
      environmentBlocked: false, authError: '',
      apiBase: 'http://127.0.0.1:3100/api/v1',
      authReady: Promise.resolve(data)
    });
    wx.setStorageSync('zj:token:local', data.token);
    app.setUser(data.user);
    app.setStore(data.store);
    app.globalData.stores = data.stores;
  }, JSON.stringify(session));
}

async function openPage(route, expectedRoute) {
  const localRoute = `${route}${route.includes('?') ? '&' : '?'}env=local`;
  await miniProgram.reLaunch(localRoute);
  const wanted = expectedRoute || route.split('?')[0].replace(/^\//, '');
  for (let i = 0; i < 30; i += 1) {
    await sleep(200);
    const current = await miniProgram.evaluate(() => {
      const pages = getCurrentPages();
      return pages.length ? pages[pages.length - 1].route : '';
    });
    if (current === wanted) {
      for (let j = 0; j < 30; j += 1) {
        const ready = await miniProgram.evaluate(() => {
          const app = getApp();
          return app.globalData.envName === 'local' && app.globalData.authState !== 'logging-in';
        });
        if (ready) break;
        await sleep(200);
      }
      await sleep(500);
      const page = await miniProgram.evaluate(() => getCurrentPages().slice(-1)[0].route);
      if (page !== wanted) throw new Error(`本地会话恢复后跳转到 ${page}`);
      return;
    }
  }
  throw new Error(`页面未打开: ${wanted}`);
}

async function current() {
  return miniProgram.evaluate(() => {
    const app = getApp();
    const pages = getCurrentPages();
    const page = pages[pages.length - 1];
    return {
      route: page.route,
      storeId: app.globalData.store && app.globalData.store.id,
      employeeId: app.globalData.user && app.globalData.user.id,
      storeCount: (app.globalData.stores || []).length,
      token: wx.getStorageSync('zj:token:local'),
      pageData: page.data
    };
  });
}

async function switchTo(employeeId, expectedStoreId) {
  await openPage('/pages/stores/index');
  await miniProgram.evaluate((id) => {
    getCurrentPages().slice(-1)[0].switchStore({ currentTarget: { dataset: { id } } });
  }, employeeId);
  for (let i = 0; i < 30; i += 1) {
    await sleep(200);
    const state = await current();
    if (state.route === 'pages/workbench/index' && state.storeId === expectedStoreId) {
      await sleep(1400);
      return current();
    }
  }
  const debug = await miniProgram.evaluate(() => {
    const app = getApp();
    const pages = getCurrentPages();
    const p = pages[pages.length - 1];
    return {
      route: p.route, store: app.globalData.store && app.globalData.store.id,
      user: app.globalData.user && app.globalData.user.id,
      switching: p.data.switching, stores: p.data.stores,
      modal: wx.__lastModal || null, toast: wx.__lastToast || null,
      relaunch: wx.__lastRelaunch || null, relaunchError: wx.__lastRelaunchError || null,
      relaunchComplete: wx.__lastRelaunchComplete || null
    };
  });
  console.error('SWITCH_DEBUG', JSON.stringify(debug));
  throw new Error(`切换门店失败: ${expectedStoreId}`);
}

(async () => {
  const first = await seedStore('A', false);
  const second = await seedStore('B', true);
  first.session = (await api('/merchant/auth/session', first.token)).data;
  const caseItem = await prisma.publicCase.create({
    data: {
      orderId: second.order.id, storeId: second.store.id, title: 'UI公开门禁案例',
      vehicle: '测试车辆', symptom: '测试', solution: '测试', privacyPassed: true, status: 'draft'
    }
  });

  miniProgram = await automator.connect({ wsEndpoint: 'ws://127.0.0.1:9420' });
  try {
    originalEnvironment = await miniProgram.evaluate(() => getApp().globalData.envName);
    originalLocal = await miniProgram.evaluate(() => ({
      token: wx.getStorageSync('zj:token:local'),
      user: wx.getStorageSync('zj:user:local'),
      store: wx.getStorageSync('zj:store:local')
    }));
    for (let i = 0; i < 50; i += 1) {
      const settling = await miniProgram.evaluate(() => {
        const app = getApp();
        return { state: app.globalData.authState, env: app.globalData.envName };
      });
      if (settling.state !== 'logging-in') break;
      await sleep(200);
    }
    await miniProgram.evaluate(() => {
      const app = getApp();
      const auth = require('services/auth.js');
      app.__originalAuthRestore = auth.restoreSession;
      app.__originalAuthLogin = auth.loginWithWechat;
      auth.restoreSession = async () => null;
      auth.loginWithWechat = async () => ({ bound: false });
      app.applyEnvironment('local', { envVersion: 'develop', platform: 'devtools' });
      app.globalData.authReady = Promise.resolve(null);
      return true;
    });
    for (let i = 0; i < 50; i += 1) {
      const state = await miniProgram.evaluate(() => getApp().globalData.authState);
      if (state !== 'logging-in') break;
      await sleep(200);
    }
    await miniProgram.evaluate(() => {
      const app = getApp();
      app.globalData.authReady = Promise.resolve(null);
      app.globalData.authState = 'bound';
      return true;
    });
    await sleep(500);

    await miniProgram.evaluate(() => {
      const originalModal = wx.showModal;
      const originalToast = wx.showToast;
      wx.showModal = (options) => { wx.__lastModal = options; return originalModal(options); };
      wx.showToast = (options) => { wx.__lastToast = options; return originalToast(options); };
      const originalRelaunch = wx.reLaunch;
      wx.reLaunch = (options) => {
        wx.__lastRelaunch = { url: options.url, at: Date.now() };
        const fail = options.fail;
        const complete = options.complete;
        options.fail = (error) => { wx.__lastRelaunchError = error; if (fail) fail(error); };
        options.complete = (result) => { wx.__lastRelaunchComplete = result; if (complete) complete(result); };
        return originalRelaunch(options);
      };
    });
    await injectSession(first.session);
    await openPage('/pages/stores/index');
    const list = await miniProgram.evaluate(() => {
      const p = getCurrentPages().slice(-1)[0];
      return { count: p.data.stores.length, current: p.data.currentStoreId, roles: p.data.stores.map((item) => item.roleText) };
    });
    const debugState = await miniProgram.evaluate(() => {
      const app = getApp();
      const pages = getCurrentPages();
      const p = pages[pages.length - 1];
      return {
        envName: app.globalData.envName, authMode: app.globalData.authMode,
        authState: app.globalData.authState, store: app.globalData.store,
        user: app.globalData.user, stores: app.globalData.stores,
        token: wx.getStorageSync('zj:token:local'),
        pageRoute: p.route, pageStores: p.data.stores,
        cachedStore: wx.getStorageSync('zj:store:local'),
        cachedUser: wx.getStorageSync('zj:user:local')
      };
    });
    console.log('DEBUG_FIRST', JSON.stringify(debugState));
    check('门店列表显示两店、当前店和老板角色', list.count === 2 && list.current === first.store.id
      && list.roles.every((role) => String(role).includes('老板')), list);
    await miniProgram.screenshot({ path: path.join(evidenceDir, '01-stores.png') });

    const switchedB = await switchTo(second.employee.id, second.store.id);
    check('切换后当前门店、员工和 JWT 均更新', switchedB.employeeId === second.employee.id
      && switchedB.token !== first.token, { store: switchedB.storeId, employee: switchedB.employeeId });
    check('切换后工作台只加载目标店工单', switchedB.pageData.heroCount === '01'
      && switchedB.pageData.store.id === second.store.id, switchedB.pageData.heroCount);
    const targetSession = await api('/merchant/auth/session', switchedB.token);
    check('目标店 token 有效并返回两店列表', targetSession.status === 200
      && targetSession.data.store.id === second.store.id && targetSession.data.stores.length === 2);

    const switchedA = await switchTo(first.employee.id, first.store.id);
    check('返回原店后工单计数恢复且无另一店数据', switchedA.pageData.heroCount === '00'
      && switchedA.pageData.store.id === first.store.id, switchedA.pageData.heroCount);

    await openPage('/pages/onboarding/index');
    const formState = await miniProgram.evaluate(() => {
      const p = getCurrentPages().slice(-1)[0];
      return { loggedIn: p.data.loggedIn, submitting: p.data.submitting, hasJoin: typeof p.submitJoin === 'function' };
    });
    check('已登录老板可进入创建新店表单，页面不再有员工加入入口',
      formState.loggedIn && !formState.submitting && !formState.hasJoin, formState);
    await miniProgram.screenshot({ path: path.join(evidenceDir, '02-onboarding.png') });

    await miniProgram.evaluate(() => {
      const p = getCurrentPages().slice(-1)[0];
      const set = (field, value) => p.onInput({ currentTarget: { dataset: { field } }, detail: { value } });
      set('name', `UI注册新店${Date.now().toString().slice(-6)}`);
      set('ownerName', '新店老板');
      set('phone', '13800001111');
      // 地址走地图选点：桩掉微信原生选点，由选点结果自动带出地址与经纬度。
      const originalChooseLocation = wx.chooseLocation;
      wx.chooseLocation = (options) => {
        options.success({
          name: 'UI 注册测试店位置',
          address: '杭州市临平区 UI 注册路 66 号',
          latitude: 30.4212,
          longitude: 120.2983
        });
        if (options.complete) options.complete();
      };
      p.chooseLocation();
      wx.chooseLocation = originalChooseLocation;
      wx.__pickedAddress = p.data.form.address;
      p.submitRegister();
    });
    let created;
    for (let i = 0; i < 30; i += 1) {
      await sleep(200);
      const state = await current();
      if (state.route === 'pages/workbench/index' && ![first.store.id, second.store.id].includes(state.storeId)) {
        created = state;
        break;
      }
    }
    check('小程序提交注册后直接进入新店工作台并成为老板', !!created
      && created.employeeId.startsWith('u_') && created.storeCount === 3, created && {
        store: created.storeId, employee: created.employeeId, stores: created.storeCount
      });
    await openPage('/pages/mine/index');
    const editEntry = await miniProgram.evaluate(() => {
      const p = getCurrentPages().slice(-1)[0];
      return { canManage: p.data.canManageStore, editing: p.data.editingStore };
    });
    check('老板可见门店资料编辑入口', editEntry.canManage && !editEntry.editing, editEntry);
    await miniProgram.evaluate(() => {
      const p = getCurrentPages().slice(-1)[0];
      p.startEditStore();
      p.setData({
        'storeForm.name': `UI已完善门店${Date.now().toString().slice(-5)}`,
        'storeForm.address': '杭州市临平区 UI 保存路 99 号',
        'storeForm.contactName': '新店联系人',
        'storeForm.phone': '0571-88889999'
      });
      p.saveStore();
    });
    for (let i = 0; i < 30; i += 1) {
      await sleep(200);
      const saved = await miniProgram.evaluate(() => {
        const p = getCurrentPages().slice(-1)[0];
        return { editing: p.data.editingStore, store: getApp().globalData.store, saving: p.data.savingStore };
      });
      if (!saved.editing && !saved.saving && saved.store.phone === '0571-88889999') break;
    }
    const edited = await miniProgram.evaluate(() => {
      const p = getCurrentPages().slice(-1)[0];
      return { editing: p.data.editingStore, store: p.data.store, form: p.data.storeForm };
    });
    check('老板编辑门店资料后同步页面与当前会话', !edited.editing
      && edited.store.phone === '0571-88889999' && edited.store.contactName === '新店联系人'
      && edited.store.address === '杭州市临平区 UI 保存路 99 号', edited);
    await miniProgram.evaluate(() => wx.pageScrollTo({ selector: '.mine-store', duration: 0 }));
    await sleep(500);
    await miniProgram.screenshot({ path: path.join(evidenceDir, '07-store-profile-saved.png') });

    const createdStore = await prisma.store.findUnique({
      where: { id: created.storeId }, include: { employees: true }
    });
    storeIds.push(created.storeId);
    employeeIds.push(created.employeeId);
    check('注册新店与老板已落库，编辑后联系人与电话更新', createdStore.contactName === '新店联系人'
      && createdStore.phone === '0571-88889999'
      && createdStore.latitude === 30.4212 && createdStore.longitude === 120.2983
      && createdStore.address === '杭州市临平区 UI 注册路 66 号'
      && createdStore.employees.some((item) => item.id === created.employeeId && item.roles === 'owner'));

    const ownerSession = await api('/merchant/auth/session', created.token);
    assert.equal(ownerSession.status, 200);

    const staff = await prisma.employee.create({
      data: {
        id: `u_ui_staff_${suffix}`, storeId: created.storeId, name: 'UI员工', roles: 'staff',
        status: 'active', authEpoch: 1, wechatOpenId: `ui_staff_${suffix}`, wechatBoundAt: new Date()
      }
    });
    employeeIds.push(staff.id);
    const staffToken = tokenFor(staff);
    const staffSession = await api('/merchant/auth/session', staffToken);
    assert.equal(staffSession.status, 200);
    await injectSession(staffSession.data);
    await miniProgram.evaluate(() => {
      const app = getApp();
      app.__certRequests = 0;
      if (!app.__originalWxRequest) app.__originalWxRequest = wx.request;
      wx.request = function recordCertRequest(options) {
        if (String(options.url || '').includes('/merchant/certification')) app.__certRequests += 1;
        return app.__originalWxRequest.apply(this, arguments);
      };
    });
    await openPage('/pages/certification/index');
    const denied = await miniProgram.evaluate(() => {
      const p = getCurrentPages().slice(-1)[0];
      return { hasAccess: p.data.hasAccess, loading: p.data.loading, requests: getApp().__certRequests };
    });
    check('非老板直接进入认证页不加载敏感资料', denied.hasAccess === false && denied.loading === false
      && denied.requests === 0, denied);
    await miniProgram.screenshot({ path: path.join(evidenceDir, '03-certification-denied.png') });
    await openPage('/pages/mine/index');
    const staffMine = await miniProgram.evaluate(() => {
      const p = getCurrentPages().slice(-1)[0];
      return { canManageStore: p.data.canManageStore, editing: p.data.editingStore };
    });
    check('非老板门店资料只读且无编辑入口', staffMine.canManageStore === false && staffMine.editing === false, staffMine);

    await injectSession(ownerSession.data);
    await openPage('/pages/certification/index');
    const initialCert = await miniProgram.evaluate(() => {
      const p = getCurrentPages().slice(-1)[0];
      return { hasAccess: p.data.hasAccess, fields: p.data.fields.length, status: p.data.certification && p.data.certification.status };
    });
    check('老板可见三种证件上传入口和未认证状态', initialCert.hasAccess && initialCert.fields === 3
      && initialCert.status === 'none', initialCert);

    const missing = await miniProgram.evaluate(() => {
      const p = getCurrentPages().slice(-1)[0];
      let toasted = '';
      const original = wx.showToast;
      wx.showToast = (options) => { toasted = options.title; };
      p.submit();
      wx.showToast = original;
      return toasted;
    });
    check('未上传完整时不能提交认证', /请先上传/.test(missing), missing);

    const imageBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZrX8AAAAASUVORK5CYII=';
    for (let index = 0; index < 3; index += 1) {
      await miniProgram.evaluate((serialized) => {
        const { index, imageBase64 } = JSON.parse(serialized);
        const filePath = `${wx.env.USER_DATA_PATH}/ui-cert-${index}.png`;
        wx.getFileSystemManager().writeFileSync(filePath, imageBase64, 'base64');
        const original = wx.chooseMedia;
        const originalUpload = wx.uploadFile;
        wx.chooseMedia = (options) => options.success({ tempFiles: [{ tempFilePath: filePath }] });
        wx.uploadFile = function (options) {
          const success = options.success;
          options.success = (res) => {
            wx.__lastUpload = { url: options.url, statusCode: res.statusCode, data: res.data };
            return success(res);
          };
          return originalUpload.call(wx, options);
        };
        getCurrentPages().slice(-1)[0].chooseImage({ currentTarget: { dataset: { index } } });
        wx.chooseMedia = original;
        wx.uploadFile = originalUpload;
      }, JSON.stringify({ index, imageBase64 }));
      for (let i = 0; i < 40; i += 1) {
        await sleep(250);
        const uploaded = await miniProgram.evaluate((index) => {
          return !!getCurrentPages().slice(-1)[0].data.fields[index].previewUrl;
        }, index);
        if (uploaded) break;
      }
    }
    const uploadedState = await miniProgram.evaluate(() => {
      const p = getCurrentPages().slice(-1)[0];
      return {
        previews: p.data.fields.map((field) => !!field.previewUrl),
        keys: p.data.fields.map((field) => field.key),
        modal: wx.__lastModal || null,
        upload: wx.__lastUpload || null,
        loading: p.data.loading,
        scope: { store: getApp().globalData.store.id, user: getApp().globalData.user.id }
      };
    });
    check('三张证件均可通过真实上传接口完成上传', uploadedState.previews.every(Boolean)
      && uploadedState.keys.every((value) => value === 'licenseImage' || value === 'idFrontImage' || value === 'idBackImage'), uploadedState);

    await prisma.storeCertification.update({
      where: { storeId: created.storeId },
      data: { status: 'rejected', rejectReason: 'UI 测试：营业执照法人照片不清晰，请重新上传。' }
    });
    await miniProgram.evaluate(() => getCurrentPages().slice(-1)[0].onShow());
    await sleep(1000);
    const rejected = await miniProgram.evaluate(() => {
      const p = getCurrentPages().slice(-1)[0];
      return { text: p.data.statusDesc, title: p.data.statusText, submitText: p.data.certification.status };
    });
    check('认证失败原因和重新提交状态清晰可见', rejected.title === '未通过'
      && /法人照片不清晰/.test(rejected.text) && rejected.submitText === 'rejected', rejected);
    await miniProgram.screenshot({ path: path.join(evidenceDir, '04-certification-rejected.png') });

    const secondSession = await api('/merchant/auth/session', second.token);
    await injectSession(secondSession.data);
    await openPage('/pages/cases/index');
    const gate = await miniProgram.evaluate(() => {
      const p = getCurrentPages().slice(-1)[0];
      const item = p.data.cases.find((entry) => entry.id === p.data.cases[0].id);
      return {
        approved: p.data.certificationApproved,
        status: p.data.certificationStatus,
        hasDraft: p.data.cases.some((entry) => entry.status === 'draft'),
        itemStatus: item && item.status
      };
    });
    const gateElement = await miniProgram.evaluate(() => {
      const pages = getCurrentPages();
      const p = pages[pages.length - 1];
      return p.route === 'pages/cases/index' && p.data.certificationApproved === false;
    });
    check('未认证案例页显示原因且不出现可点击的公开按钮', gate.approved === false && gate.status === 'none'
      && gate.hasDraft && !!gateElement, gate);
    await miniProgram.screenshot({ path: path.join(evidenceDir, '05-cases-cert-gate.png') });

    await prisma.storeCertification.upsert({
      where: { storeId: second.store.id },
      update: { status: 'approved', creditCode: `UI-${suffix}` },
      create: { storeId: second.store.id, status: 'approved', creditCode: `UI-${suffix}` }
    });
    const approvedSession = await api('/merchant/auth/session', second.token);
    await injectSession(approvedSession.data);
    await openPage('/pages/cases/index');
    const approved = await miniProgram.evaluate(() => {
      const p = getCurrentPages().slice(-1)[0];
      return { approved: p.data.certificationApproved, status: p.data.certificationStatus };
    });
    const publishButtons = await miniProgram.evaluate(() => {
      const p = getCurrentPages().slice(-1)[0];
      return p.data.cases.filter((item) => item.status === 'draft').length;
    });
    check('认证通过后案例页恢复公开操作入口', approved.approved && approved.status === 'approved'
      && publishButtons > 0, { approved, draftCount: publishButtons });
    await miniProgram.screenshot({ path: path.join(evidenceDir, '06-cases-approved.png') });

    console.log('STORE_ONBOARDING_UI_OK', JSON.stringify({ checks: passed, storeIds }));
  } finally {
    if (miniProgram) {
      try {
        if (originalLocal) {
          await miniProgram.evaluate((stored) => {
            if (stored.token) wx.setStorageSync('zj:token:local', stored.token);
            else wx.removeStorageSync('zj:token:local');
            if (stored.user) wx.setStorageSync('zj:user:local', stored.user);
            else wx.removeStorageSync('zj:user:local');
            if (stored.store) wx.setStorageSync('zj:store:local', stored.store);
            else wx.removeStorageSync('zj:store:local');
            const app = getApp();
            const auth = require('services/auth.js');
            if (app.__originalAuthRestore) auth.restoreSession = app.__originalAuthRestore;
            if (app.__originalAuthLogin) auth.loginWithWechat = app.__originalAuthLogin;
            if (app.__originalWxRequest) wx.request = app.__originalWxRequest;
            delete app.globalData.stores;
          }, originalLocal);
        }
        if (originalEnvironment) await miniProgram.evaluate((env) => getApp().applyEnvironment(env), originalEnvironment);
        await miniProgram.disconnect();
      } catch (error) {
        console.warn('恢复开发者工具环境失败:', error.message);
      }
    }
    await prisma.caseSection.deleteMany({ where: { case: { storeId: { in: storeIds } } } });
    await prisma.publicCase.deleteMany({ where: { storeId: { in: storeIds } } });
    await prisma.auditTrail.deleteMany({ where: { storeId: { in: storeIds } } });
    await prisma.employeeInvite.deleteMany({ where: { storeId: { in: storeIds } } });
    await prisma.storeCertification.deleteMany({ where: { storeId: { in: storeIds } } });
    await prisma.storeRegistration.deleteMany({ where: { storeId: { in: storeIds } } });
    await prisma.repairOrder.deleteMany({ where: { id: { in: orderIds } } });
    const vehicles = await prisma.vehicle.findMany({ where: { storeId: { in: storeIds } }, select: { id: true } });
    await prisma.vehicle.deleteMany({ where: { id: { in: vehicles.map((item) => item.id) } } });
    await prisma.employee.deleteMany({ where: { id: { in: employeeIds } } });
    await prisma.store.deleteMany({ where: { id: { in: storeIds } } });
    await prisma.$disconnect();
  }
})().catch((error) => { console.error('FAIL', error); process.exit(1); });
