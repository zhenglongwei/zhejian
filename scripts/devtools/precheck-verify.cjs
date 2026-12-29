/* 预检清单化 devtools 实测：四态勾选、举升拦截、异常证据、一键正常、完成校验、草稿、真实上传、旧单只读、锁定单保存 */
const fs = require('fs');
const path = require('path');
const automator = require('C:/Users/longwei/node_modules/miniprogram-automator/out/index.js');

const { precheckChecklistStats } = require('../../constants/precheck-checklist');
const BASE = 'http://127.0.0.1:3000/api/v1';
const HEADERS = { 'content-type': 'application/json', 'x-store-id': 's_001', 'x-employee-id': 'u_001' };
const TEST_IMG_B64 = fs.readFileSync('C:/Users/longwei/WeChatProjects/zhejian/docs/测试素材库/灯光.jpg').toString('base64');

async function api(path, options = {}) {
  const res = await fetch(BASE + path, {
    method: options.method || 'GET',
    headers: HEADERS,
    body: options.body ? JSON.stringify(options.body) : undefined
  });
  const json = await res.json();
  if (json.code !== 0) throw new Error(path + ' -> ' + JSON.stringify(json));
  return json.data;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const passed = [];
function check(name, cond, extra) {
  const pass = !!cond;
  passed.push({ name, pass });
  console.log((pass ? 'PASS' : 'FAIL') + '  ' + name + (pass ? '' : '  :: ' + (extra === undefined ? '' : extra)));
}

const SWITCH_LOCAL = () => {
  const app = getApp();
  Object.assign(app.globalData, {
    apiBase: 'http://127.0.0.1:3000/api/v1',
    envName: 'local',
    env: 'api',
    authMode: 'mock',
    environmentBlocked: false,
    store: { id: 's_001', name: '本地测试店' },
    user: { id: 'u_001', name: '本地员工' }
  });
  const pages = getCurrentPages();
  const p = pages[pages.length - 1];
  p.__logs = p.__logs || [];
  const origToast = wx.showToast;
  p.__origToast = origToast;
  wx.showToast = (o) => { p.__logs.push('TOAST: ' + (o.title || '')); };
  // 页面自身的 loadOrder 已成功加载则不再重复加载，避免第二次 setData 覆盖后续操作
  if (p.data.order && p.data.checklist && p.data.checklist.length >= 4) return;
  p.loadOrder(p.data.orderId);
};

async function openInspect(miniProgram, orderId, timeoutMs = 30000) {
  await miniProgram.reLaunch('/pages/inspect/index?id=' + orderId);
  await sleep(2000);
  // 先等 onLoad 自身的加载结果（环境不对会失败，稍后切 local 补救）
  for (let i = 0; i < 12; i++) {
    const loaded = await miniProgram.evaluate(() => {
      const pages = getCurrentPages();
      const p = pages[pages.length - 1];
      return !!(p && p.data && p.data.checklist && p.data.checklist.length >= 4);
    });
    if (loaded) break;
    await sleep(700);
  }
  await miniProgram.evaluate(SWITCH_LOCAL);
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const info = await miniProgram.evaluate(() => {
      const pages = getCurrentPages();
      const p = pages[pages.length - 1];
      return p && p.data && p.data.orderId && p.data.checklist && p.data.checklist.length >= 4
        ? { orderId: p.data.orderId, groups: p.data.checklist.length }
        : null;
    });
    if (info && info.orderId === orderId) return;
    await sleep(800);
  }
  throw new Error('页面加载超时 ' + orderId);
}

const pageState = (miniProgram) => miniProgram.evaluate(() => {
  const p = getCurrentPages().slice(-1)[0];
  return { logs: p.__logs || [], saving: p.data.saving };
});

(async () => {
  // ---------- 准备订单 A（完整完成流程）与 B（草稿 + 真实上传） ----------
  const a = await api('/merchant/orders', { method: 'POST', body: {} });
  await api(`/merchant/orders/${a.id}/intake`, { method: 'PATCH', body: {
    plate: '浙A·9T3S77', vin: 'LSVAM4187C2184847', mileage: '30000 km', demand: '自动验证：刹车异响，冷车明显', ownerName: '验证车主',
    brand: '大众', model: '朗逸', modelYear: '2024款', engineModel: 'EA211', chassisCode: 'MQB', displacement: '1.5L', gearbox: '6AT'
  }});
  const b = await api('/merchant/orders', { method: 'POST', body: {} });
  await api(`/merchant/orders/${b.id}/intake`, { method: 'PATCH', body: {
    plate: '浙A·9T3S88', mileage: '12000 km', demand: '自动验证：雨刮异响'
  }});

  const miniProgram = await automator.connect({ wsEndpoint: 'ws://127.0.0.1:9420' });

  // ---------- A1 页面加载与清单结构 ----------
  await openInspect(miniProgram, a.id);
  const base = await miniProgram.evaluate(() => {
    const p = getCurrentPages().slice(-1)[0];
    return {
      groups: p.data.checklist.map((g) => ({ group: g.group, items: g.items.length, liftRequired: g.liftRequired })),
      total: p.data.checklist.reduce((n, g) => n + g.items.length, 0),
      extras: p.data.extras.length,
      precheckMode: p.data.precheckMode,
      liftDone: p.data.liftDone,
      requiredTotal: p.data.progress.requiredTotal,
      requiredChecked: p.data.progress.requiredChecked,
      intakeExpanded: p.data.intakeExpanded,
      readOnly: p.data.readOnly,
      recordsLocked: p.data.recordsLocked,
      results: p.data.results.map((r) => r.key),
      intakeOk: !!(p.data.intake.plate && p.data.intake.mileage && p.data.intake.demand),
      vehicleDetails: { ...p.data.intake },
      hasIntakePhotoSection: typeof p.addPhoto !== 'function' && !p.data.intakePhotos,
      bodyPartsName: p.data.checklist[0].items.find((i) => i.checklistKey === 'body_parts').name,
      belongingCount: p.data.belongingOptions.length
    };
  });
  check('清单 4 组按作业路线加载', JSON.stringify(base.groups.map((g) => g.group)) === JSON.stringify(['exterior', 'cabin', 'lift', 'road']), JSON.stringify(base.groups));
  const quickStats = precheckChecklistStats('quick');
  check(`清单共 ${quickStats.total} 项、无额外发现项`, base.total === quickStats.total && base.extras === 0, base.total + '/' + base.extras);
  check('默认快速模式 + 未举升 + 可编辑 + 必检进度口径', base.precheckMode === 'quick' && base.liftDone === false && base.requiredTotal === 13 && base.requiredChecked === 1 && !base.readOnly && !base.recordsLocked, JSON.stringify(base));
  check('四态定义完整', JSON.stringify(base.results) === JSON.stringify(['normal', 'abnormal', 'unchecked', 'na']));
  check('接车信息带出', base.intakeOk === true);
  check('VIN 与年款/发动机/底盘/排量/变速箱在首屏数据中', base.vehicleDetails.vin === 'LSVAM4187C2184847' && base.vehicleDetails.modelYear === '2024款' && base.vehicleDetails.engineModel === 'EA211' && base.vehicleDetails.chassisCode === 'MQB' && base.vehicleDetails.displacement === '1.5L' && base.vehicleDetails.gearbox === '6AT', JSON.stringify(base.vehicleDetails));
  check('A 组外观项承接划痕照片，物品提供快捷标签', /划痕/.test(base.bodyPartsName) && base.belongingCount >= 6 && base.hasIntakePhotoSection === true);
  const liftTemplate = fs.readFileSync(path.join(__dirname, '../../pages/inspect/index.wxml'), 'utf8');
  check('举升组整组不适用入口已移除', !/lift-bulk|fillLiftGroupNa/.test(liftTemplate));

  // ---------- A2 四态勾选与举升拦截 ----------
  const mark = await miniProgram.evaluate(() => {
    const p = getCurrentPages().slice(-1)[0];
    const ev = (dataset) => ({ currentTarget: { dataset } });
    p.setResult(ev({ list: 'checklist', gi: 0, ii: 0, result: 'abnormal' }));
    const abnormal = { result: p.data.checklist[0].items[0].result, handling: p.data.checklist[0].items[0].handling };
    p.setResult(ev({ list: 'checklist', gi: 0, ii: 0, result: 'abnormal' }));
    const toggled = p.data.checklist[0].items[0].result;
    const liftGi = p.data.checklist.findIndex((g) => g.liftRequired);
    p.setResult(ev({ list: 'checklist', gi: liftGi, ii: 0, result: 'normal' }));
    const blockedNormal = p.data.checklist[liftGi].items[0].result;
    p.setResult(ev({ list: 'checklist', gi: liftGi, ii: 0, result: 'na' }));
    p.onItemNoteInput({ currentTarget: { dataset: { list: 'checklist', gi: liftGi, ii: 0 } }, detail: { value: '未举升，无法检查' } });
    const naOk = p.data.checklist[liftGi].items[0].result;
    return { abnormal, toggled, blockedNormal, naOk };
  });
  check('异常勾选自动带出默认处理结论', mark.abnormal.result === 'abnormal' && mark.abnormal.handling === 'suggest', JSON.stringify(mark.abnormal));
  check('重复点击回未检查', mark.toggled === '');
  check('未举升：整组自动记未检、正常被拦截、不适用允许', mark.blockedNormal === 'unchecked' && mark.naOk === 'na', JSON.stringify(mark));

  // ---------- A3 完成校验拦截（证据缺失 → 必检缺失） ----------
  const val = await miniProgram.evaluate(() => {
    const p = getCurrentPages().slice(-1)[0];
    const ev = (dataset) => ({ currentTarget: { dataset } });
    p.__logs = [];
    p.setResult(ev({ list: 'checklist', gi: 0, ii: 0, result: 'abnormal' }));
    const r1 = p.validateCompletion();
    const firstFail = (p.__logs[p.__logs.length - 1] || '');
    const photos = p.data.photos.slice();
    photos.push({ id: 'new_photos_e1_' + Date.now(), url: 'storage://precheck/e1', previewUrl: '', caption: '左前大灯', captionStatus: 'pending', stage: 'inspect', itemKey: 'c_light_low_high', bodyPart: '', isNew: false, uploading: false, uploadError: false, locked: false });
    p.setData({ photos });
    p.setHandling(ev({ list: 'checklist', gi: 0, ii: 0, handling: 'now' }));
    p.onItemBodyPartInput({ currentTarget: { dataset: { list: 'checklist', gi: 0, ii: 0 } }, detail: { value: '左前大灯' } });
    p.onItemNoteInput({ currentTarget: { dataset: { list: 'checklist', gi: 0, ii: 0 } }, detail: { value: '近光不亮，怀疑灯泡烧了' } });
    const r2 = p.validateCompletion();
    const secondFail = (p.__logs[p.__logs.length - 1] || '');
    return { r1, firstFail, r2, secondFail };
  });
  check('异常缺照片被拦截并提示', val.r1 === false && /照片/.test(val.firstFail), val.firstFail);
  check('证据齐全后必检缺失仍拦截并点名', val.r2 === false && /必检项/.test(val.secondFail), val.secondFail);

  // ---------- A4 一键全部正常（安全项除外） ----------
  const markAll = await miniProgram.evaluate(() => {
    const p = getCurrentPages().slice(-1)[0];
    p.__logs = [];
    const origModal = wx.showModal;
    wx.showModal = (o) => o.success && o.success({ confirm: true, content: '' });
    p.markNormal();
    const allItems = p.data.checklist.flatMap((g) => g.items);
    const safetyStayed = allItems.filter((i) => i.safety && !i.liftBlocked).every((i) => i.result === '');
    const nonSafetyNormal = allItems.filter((i) => !i.safety && !i.liftBlocked && !i.result)
      .length === 0;
    const abnormalKept = p.data.checklist[0].items[0].result === 'abnormal';
    const notAutoCompleted = p.data.order.precheckCompleted !== true;
    wx.showModal = origModal;
    return { safetyStayed, nonSafetyNormal, abnormalKept, notAutoCompleted };
  });
  await sleep(500);
  const markAllLogs = await miniProgram.evaluate(() => getCurrentPages().slice(-1)[0].__logs.slice());
  check('空白记正常：非安全空白项记正常', markAll.nonSafetyNormal === true);
  check('空白记正常：安全项保持未检查', markAll.safetyStayed === true);
  check('空白记正常：不覆盖已有异常且不自动完成', markAll.abnormalKept === true && markAll.notAutoCompleted === true);
  check('空白标记后不自动触发完成校验', !markAllLogs.some((t) => /必检项/.test(t)), JSON.stringify(markAllLogs));

  // ---------- A5 补安全项后完成 ----------
  const filled = await miniProgram.evaluate(() => {
    const p = getCurrentPages().slice(-1)[0];
    const ev = (dataset) => ({ currentTarget: { dataset } });
    p.data.checklist.forEach((g, gi) => {
      g.items.forEach((item, ii) => {
        if (item.liftBlocked) {
          if (item.result !== 'na') {
            p.setResult(ev({ list: 'checklist', gi, ii, result: 'na' }));
            p.onItemNoteInput({ currentTarget: { dataset: { list: 'checklist', gi, ii } }, detail: { value: '未举升，无法检查' } });
          }
        } else if (!item.result) {
          p.setResult(ev({ list: 'checklist', gi, ii, result: 'normal' }));
        }
      });
    });
    // 远近光此前的异常与证据应被保留；若测试环境未保留则补记
    if (p.data.checklist[0].items[0].result !== 'abnormal') {
      p.setResult(ev({ list: 'checklist', gi: 0, ii: 0, result: 'abnormal' }));
    }
    if (p.data.checklist[0].items[0].handling !== 'now') {
      p.setHandling(ev({ list: 'checklist', gi: 0, ii: 0, handling: 'now' }));
    }
    p.onItemBodyPartInput({ currentTarget: { dataset: { list: 'checklist', gi: 0, ii: 0 } }, detail: { value: '左前大灯' } });
    p.onItemNoteInput({ currentTarget: { dataset: { list: 'checklist', gi: 0, ii: 0 } }, detail: { value: '近光不亮，怀疑灯泡烧了' } });
    const valid = p.validateCompletion();
    const abnormalCount = p.allItems().filter((i) => i.result === 'abnormal').length;
    return { valid, abnormalCount };
  });
  check('补安全项后校验通过', filled.valid === true);
  check('异常 1 项进入完成', filled.abnormalCount === 1, filled.abnormalCount);

  await miniProgram.evaluate(() => {
    const p = getCurrentPages().slice(-1)[0];
    p.__logs = [];
    p.__nav = [];
    const origNav = wx.navigateBack;
    wx.navigateBack = () => p.__nav.push('back');
    const origRedirect = wx.redirectTo;
    wx.redirectTo = (o) => p.__nav.push('redirect:' + o.url);
    p.completePrecheck();
  });
  for (let i = 0; i < 15; i++) {
    await sleep(800);
    const st = await miniProgram.evaluate(() => {
      const p = getCurrentPages().slice(-1)[0];
      return { logs: p.__logs || [], nav: (p.__nav || []).length };
    });
    if (st.logs.some((t) => /预检已完成/.test(t)) && st.nav >= 1) break;
  }
  const doneState = await pageState(miniProgram);
  const doneNav = await miniProgram.evaluate(() => (getCurrentPages().slice(-1)[0].__nav || []).length);
  check('完成保存成功并返回', doneState.logs.some((t) => /预检已完成/.test(t)) && doneNav === 1, JSON.stringify(doneState.logs));

  const aSaved = await api(`/merchant/orders/${a.id}`);
  const aLight = aSaved.inspectionItems.find((i) => i.checklistKey === 'light_low_high');
  const aLift = aSaved.inspectionItems.find((i) => i.checklistKey === 'brake_thickness');
  const aBoundPhoto = aSaved.photos.find((p) => p.inspectionItemId === aLight.id);
  check('完成：precheckCompleted 与模式/举升已存', aSaved.precheckCompleted === true && aSaved.precheckMode === 'quick' && aSaved.liftDone === false);
  check('异常项落库：四态+处理结论+现象', aLight && aLight.result === 'abnormal' && aLight.handling === 'now' && /近光不亮/.test(aLight.note || ''), JSON.stringify(aLight));
  check('异常照片绑定检查项与部位', !!aBoundPhoto && aBoundPhoto.bodyPart === '左前大灯', JSON.stringify(aBoundPhoto));
  check('未举升项落库为不适用且有原因', aLift && aLift.result === 'na' && !!aLift.note, JSON.stringify(aLift));
  check('VIN 车型配置随完成保存', aSaved.vin === 'LSVAM4187C2184847' && aSaved.engineModel === 'EA211' && aSaved.chassisCode === 'MQB' && aSaved.gearbox === '6AT');

  // ---------- B1 草稿保存 + 异常项内真实拍照上传（独立连接，避开 A 段会话残留） ----------
  await miniProgram.disconnect();
  await sleep(800);
  const miniProgramB = await automator.connect({ wsEndpoint: 'ws://127.0.0.1:9420' });
  await openInspect(miniProgramB, b.id);
  await miniProgramB.evaluate((imgBase64) => {
    const p = getCurrentPages().slice(-1)[0];
    const ev = (dataset) => ({ currentTarget: { dataset } });
    p.__logs = [];
    const localPath = wx.env.USER_DATA_PATH + '/precheck-test.jpg';
    wx.getFileSystemManager().writeFileSync(localPath, imgBase64, 'base64');
    const origChoose = wx.chooseMedia;
    wx.chooseMedia = (o) => o.success && o.success({ tempFiles: [{ tempFilePath: localPath }] });
    const wiperGi = p.data.checklist.findIndex((g) => g.group === 'exterior');
    const wiperIi = p.data.checklist[wiperGi].items.findIndex((i) => i.checklistKey === 'wiper');
    p.setResult(ev({ list: 'checklist', gi: wiperGi, ii: wiperIi, result: 'abnormal' }));
    p.onItemBodyPartInput({ currentTarget: { dataset: { list: 'checklist', gi: wiperGi, ii: wiperIi } }, detail: { value: '右前雨刮' } });
    p.onItemNoteInput({ currentTarget: { dataset: { list: 'checklist', gi: wiperGi, ii: wiperIi } }, detail: { value: '刮拭异响，胶条老化' } });
    p.toggleBelonging({ currentTarget: { dataset: { index: 0 } } });
    p.toggleBelonging({ currentTarget: { dataset: { index: 2 } } });
    p.onBelongingsInput({ detail: { value: p.data.belongings + '、后备箱收纳箱' } });
    p.addItemPhoto({ currentTarget: { dataset: { itemKey: 'c_wiper', bodyPart: '右前雨刮' } } });
    wx.chooseMedia = origChoose;
  }, TEST_IMG_B64);
  let upload = { done: 0, url: false, error: false };
  for (let i = 0; i < 25; i++) {
    await sleep(800);
    upload = await miniProgramB.evaluate(() => {
      const p = getCurrentPages().slice(-1)[0];
      const list = p.data.photos.filter((ph) => ph.itemKey === 'c_wiper');
      if (!list.length) return { done: 0, url: false, error: false };
      return { done: list.filter((ph) => ph.url || ph.uploadError).length, url: list.some((ph) => !!ph.url), error: list.some((ph) => !!ph.uploadError) };
    });
    if (upload.done) break;
  }
  await miniProgramB.evaluate(() => { getCurrentPages().slice(-1)[0].saveDraft(); });
  for (let i = 0; i < 15; i++) {
    await sleep(800);
    const st = await pageState(miniProgramB);
    if (!st.saving) break;
  }
  const draftState = await pageState(miniProgramB);
  const boundCount = await miniProgramB.evaluate(() => {
    const p = getCurrentPages().slice(-1)[0];
    return p.allItems().find((i) => i.checklistKey === 'wiper').boundPhotos.length;
  });
  check('项内拍照真实上传成功并绑定', upload.done === 1 && upload.url && !upload.error && boundCount === 1, JSON.stringify(upload));
  check('草稿保存成功（不完成预检）', draftState.saving === false && draftState.logs.some((t) => /草稿已保存/.test(t)), JSON.stringify(draftState.logs));

  const bSaved = await api(`/merchant/orders/${b.id}`);
  const bWiper = bSaved.inspectionItems.find((i) => i.checklistKey === 'wiper');
  const bPhoto = bSaved.photos.find((p) => p.inspectionItemId === bWiper.id);
  check('草稿落库：未完成、异常项与绑定照片已存', bSaved.precheckCompleted === false && bWiper.result === 'abnormal' && bWiper.handling === 'suggest' && !!bPhoto && bPhoto.bodyPart === '右前雨刮', JSON.stringify({ completed: bSaved.precheckCompleted, photo: bPhoto && bPhoto.bodyPart }));
  check('项内现象自动写入照片说明，可作为报价证据', !!bPhoto && /右前雨刮 · 刮拭异响/.test(bPhoto.caption || '') && bPhoto.captionStatus === 'confirmed', JSON.stringify(bPhoto && { caption: bPhoto.caption, status: bPhoto.captionStatus }));
  check('随车物品快捷标签与自定义文字共同保存', bSaved.belongings === '随车工具、三角警示牌、后备箱收纳箱', bSaved.belongings);

  await miniProgramB.evaluate((imgBase64) => {
    const p = getCurrentPages().slice(-1)[0];
    const localPath = wx.env.USER_DATA_PATH + '/appearance-test.jpg';
    wx.getFileSystemManager().writeFileSync(localPath, imgBase64, 'base64');
    const origChoose = wx.chooseMedia;
    wx.chooseMedia = (o) => o.success && o.success({ tempFiles: [{ tempFilePath: localPath }] });
    const item = p.allItems().find((i) => i.checklistKey === 'body_parts');
    p.addItemPhoto({ currentTarget: { dataset: { itemKey: item.key, bodyPart: '车身外观' } } });
    wx.chooseMedia = origChoose;
  }, TEST_IMG_B64);
  let appearanceUpload = { done: 0, url: false };
  for (let i = 0; i < 25; i++) {
    await sleep(800);
    appearanceUpload = await miniProgramB.evaluate(() => {
      const p = getCurrentPages().slice(-1)[0];
      const item = p.allItems().find((i) => i.checklistKey === 'body_parts');
      return { done: item.boundPhotos.filter((ph) => ph.url || ph.uploadError).length, url: item.boundPhotos.some((ph) => !!ph.url), count: item.boundPhotos.length };
    });
    if (appearanceUpload.done) break;
  }
  await miniProgramB.evaluate(() => { getCurrentPages().slice(-1)[0].saveDraft(); });
  for (let i = 0; i < 15; i++) {
    await sleep(800);
    if (!(await pageState(miniProgramB)).saving) break;
  }
  const bAppearanceSaved = await api(`/merchant/orders/${b.id}`);
  const bAppearanceItem = bAppearanceSaved.inspectionItems.find((i) => i.checklistKey === 'body_parts');
  check('正常状态也可上传外观照并绑定 A 组', appearanceUpload.url && appearanceUpload.count === 1 && bAppearanceSaved.photos.some((p) => p.inspectionItemId === bAppearanceItem.id && p.bodyPart === '车身外观'), JSON.stringify({ appearanceUpload, itemId: bAppearanceItem.id }));

  // B2 清空接车必填后仍可暂存草稿，正式完成仍由前端拦截
  const draftPartial = await api('/merchant/orders', { method: 'POST', body: {} });
  await api(`/merchant/orders/${draftPartial.id}/inspection`, { method: 'PATCH', body: { items: [], photos: [] } });
  const partialSaved = await api(`/merchant/orders/${draftPartial.id}/intake`, {
    method: 'PATCH',
    body: { draft: true, plate: '', mileage: '', demand: '', brand: '大众' }
  });
  check('空车牌/里程/诉求可存为草稿但不完成预检', partialSaved.precheckCompleted !== true && partialSaved.brand === '大众' && partialSaved.plate === '浙A·待登记', JSON.stringify({ plate: partialSaved.plate, brand: partialSaved.brand }));

  // ---------- C 已交付旧单只读（独立连接） ----------
  await miniProgramB.disconnect();
  await sleep(800);
  const miniProgramC = await automator.connect({ wsEndpoint: 'ws://127.0.0.1:9420' });
  // 列表已按 createdAt 游标分页，已交车旧单从 done 分页里明确取第一页。
  const deliveredPage = await api('/merchant/orders?filter=done&limit=20');
  const orders = Array.isArray(deliveredPage) ? deliveredPage : ((deliveredPage && deliveredPage.items) || []);
  const delivered = orders.find((o) => o.deliveredAt);
  check('存在已交付旧单可验证', !!delivered, 'no delivered order');
  if (delivered) {
    await openInspect(miniProgramC, delivered.id);
    const ro = await miniProgramC.evaluate(() => {
      const p = getCurrentPages().slice(-1)[0];
      return {
        readOnly: p.data.readOnly,
        items: p.data.checklist.reduce((n, g) => n + g.items.length, 0) + p.data.extras.length,
        lockedAll: p.allItems().every((i) => i.locked === true)
      };
    });
    check('旧单只读：全部项锁定', ro.readOnly === true && ro.lockedAll === true && ro.items > 0, JSON.stringify(ro));
  }

  // ---------- D 已发报价锁定单补充保存（独立连接） ----------
  await miniProgramC.disconnect();
  await sleep(800);
  const miniProgramD = await automator.connect({ wsEndpoint: 'ws://127.0.0.1:9420' });
  const sent = orders.find((o) => o.mainQuote && ['sent', 'confirmed'].includes(o.mainQuote.status) && !o.deliveredAt);
  check('存在报价已发锁定单可验证', !!sent, 'no sent-quote order');
  if (sent) {
    await openInspect(miniProgramD, sent.id);
    await miniProgramD.evaluate(() => {
      const p = getCurrentPages().slice(-1)[0];
      p.__logs = [];
      p.saveDraft();
    });
    for (let i = 0; i < 15; i++) {
      await sleep(800);
      const st = await pageState(miniProgramD);
      if (!st.saving) break;
    }
    const lockedState = await pageState(miniProgramD);
    const lockedFlag = await miniProgramD.evaluate(() => getCurrentPages().slice(-1)[0].data.recordsLocked);
    check('锁定单记录锁定且无改动保存成功', lockedFlag === true && lockedState.saving === false && lockedState.logs.some((t) => /草稿已保存/.test(t)), JSON.stringify(lockedState.logs));
  }

  await miniProgramD.disconnect();
  const fails = passed.filter((p) => !p.pass);
  console.log('\n== 预检实测 ' + (passed.length - fails.length) + '/' + passed.length + ' 通过 ==');
  console.log('测试订单：A=' + a.id + ' B=' + b.id);
  if (fails.length) process.exitCode = 1;
})().catch(async (error) => {
  console.error('实测脚本异常：', error);
  process.exitCode = 1;
});
