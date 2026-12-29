'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

function loadPage() {
  let definition;
  global.Page = (config) => { definition = config; };
  const pagePath = require.resolve('../../pages/store-profile/index');
  delete require.cache[pagePath];
  require(pagePath);
  const page = Object.assign({}, definition);
  page.data = JSON.parse(JSON.stringify(definition.data));
  page.setData = function setData(patch, callback) {
    for (const [key, value] of Object.entries(patch)) {
      const parts = key.replace(/\[(\d+)\]/g, '.$1').split('.');
      let target = this.data;
      for (let index = 0; index < parts.length - 1; index += 1) {
        target[parts[index]] = target[parts[index]] || {};
        target = target[parts[index]];
      }
      target[parts[parts.length - 1]] = value;
    }
    if (callback) callback();
  };
  return page;
}

function makeStore() {
  return {
    id: 's1', name: '测试门店', address: '杭州市测试路 1 号', contactName: '王老板',
    phone: '0571-88886666', city: '杭州市', intro: '门店简介',
    services: ['制动系统'], capabilities: ['大众'], certificates: ['厂家培训'], equipmentTags: ['四轮定位仪'],
    latitude: 30.123, longitude: 120.123,
    publicProfile: true, showLicense: true, showQualification: true,
    certificationStatus: 'approved', licenseName: '测试维修有限公司', creditCode: '91330000TEST',
    businessHours: { openTime: '08:30', closeTime: '18:30', weekdays: [1, 2, 3, 4, 5, 6, 7], note: '' },
    profilePhotos: { storefront: [], reception: [], workshop: [], bays: [], equipment: [] },
    technicians: [{ id: 'st_old', name: '陈师傅', years: 12, avatar: '', avatarPreviewUrl: '' }],
    qualification: { type: '二类汽车维修', number: 'WX001', photo: '', newEnergy: false },
    profileCompletion: { percent: 75, completed: 6, total: 8, missing: ['门店环境照片'] }
  };
}

test('门店编辑页 WXML 事件都有对应处理器', () => {
  const page = loadPage();
  const file = path.resolve(__dirname, '../../pages/store-profile/index.wxml');
  const wxml = fs.readFileSync(file, 'utf8');
  const handlers = [...wxml.matchAll(/(?:bindtap|catchtap|bindinput|bindchange|bind:close|bind:locate)="([A-Za-z0-9_]+)"/g)]
    .map((match) => match[1]);
  assert.ok(handlers.length >= 20);
  for (const handler of new Set(handlers)) assert.equal(typeof page[handler], 'function', handler);
});

test('保存时统一上传本地照片，只提交存储键并同步公开预览数据', async () => {
  const api = require('../../services/api');
  const store = makeStore();
  const app = {
    globalData: { store, stores: [{ store }], user: { id: 'u1' } },
    setStore(value) { this.globalData.store = value; }
  };
  global.getApp = () => app;
  global.wx = { showLoading() {}, hideLoading() {}, showToast() {}, showModal() {}, pageScrollTo() {}, createSelectorQuery() { return { in() { return this; }, select() { return this; }, boundingClientRect() { return this; }, selectViewport() { return this; }, exec() {} }; } };
  const uploads = [];
  let payload;
  api.uploadImage = async (localPath, method) => {
    uploads.push({ localPath, method });
    return { url: `storage://merchant-photos/s1/store/${uploads.length}.jpg`, previewUrl: `https://signed.test/${uploads.length}.jpg` };
  };
  api.updateStore = async (value) => {
    payload = value;
    return { store: { ...store, ...value, profileCompletion: { percent: 100, completed: 8, total: 8, missing: [] } } };
  };
  const page = loadPage();
  page.data.hasAccess = true;
  page.applyStore(store);
  page.data.photoGroups[0].items.push({ id: '', key: '', previewUrl: 'tmp/front', localPath: 'tmp/front' });
  page.data.technicians[0].avatarLocalPath = 'tmp/avatar';
  page.data.qualification.photoLocalPath = 'tmp/qualification';
  page.togglePreview();
  assert.equal(page.data.preview.name, '测试维修有限公司');
  assert.equal(page.data.preview.openingHours, '周一至周日 08:30–18:30');
  await page.save();
  assert.equal(uploads.length, 3);
  assert.ok(uploads.every((item) => item.method === 'store'));
  assert.equal(payload.profilePhotos.storefront[0].key, 'storage://merchant-photos/s1/store/1.jpg');
  assert.equal(payload.technicians[0].avatar, 'storage://merchant-photos/s1/store/2.jpg');
  assert.equal(payload.qualification.photo, 'storage://merchant-photos/s1/store/3.jpg');
  assert.equal(JSON.stringify(payload).includes('tmp/'), false);
  assert.equal(payload.businessHours.openTime, '08:30');
  assert.equal(payload.latitude, 30.123);
  assert.equal(app.globalData.store.profileCompletion.percent, 100);
  assert.equal(page.data.saving, false);
});
