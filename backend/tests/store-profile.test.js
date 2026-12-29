'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  normalizeProfileData,
  formatBusinessHours,
  merchantProfileView,
  publicProfileView,
  findPublicImage,
  QUALIFICATION_IMAGE_IDS
} = require('../src/services/store-profile-service');
const { createPublicCaseService } = require('../src/services/public-case-service');

const KEY = 'storage://merchant-photos/s1/store/front.jpg';
const AVATAR = 'storage://merchant-photos/s1/store/tech.jpg';
const QUALIFICATION = 'storage://merchant-photos/s1/store/qualification.jpg';

function makeStore() {
  return {
    id: 's1',
    status: 'active',
    publicProfile: true,
    name: '测试门店',
    address: '杭州市测试路 1 号',
    contactName: '王老板',
    phone: '0571-88886666',
    openingHours: '周一至周日 08:30–18:30',
    intro: '专注底盘与新能源检测。',
    services: ['制动系统'],
    capabilities: ['大众'],
    certificates: [],
    profilePhotos: { storefront: [{ id: 'sp_front', key: KEY }] },
    businessHours: { openTime: '08:30', closeTime: '18:30', weekdays: [1, 2, 3, 4, 5, 6, 7], note: '' },
    equipmentTags: ['四轮定位仪'],
    technicians: [{ id: 'st_tech', name: '陈师傅', years: 12, avatar: AVATAR }],
    qualification: { type: '二类汽车维修', number: 'WX001', photo: QUALIFICATION, newEnergy: true, newEnergyNumber: 'NE001', newEnergyPhoto: QUALIFICATION, newEnergyValidTo: '2028-12-31' },
    latitude: 30.123,
    longitude: 120.123,
    showLicense: true,
    showQualification: true,
    certification: { status: 'approved', licenseName: '测试维修有限公司', creditCode: '91330000TEST' }
  };
}

test('结构化营业时间派生兼容文本并规范化门店图片', () => {
  const data = normalizeProfileData({
    businessHours: { openTime: '08:30', closeTime: '18:30', weekdays: [5, 1, 2, 3, 4], note: '中午不休息' },
    profilePhotos: { storefront: [{ key: KEY }] },
    technicians: [{ name: '陈师傅', years: 12, avatar: AVATAR }],
    qualification: { type: '二类汽车维修', photo: QUALIFICATION }
  }, 's1');
  assert.equal(data.openingHours, '周一至周五 08:30–18:30；中午不休息');
  assert.match(data.profilePhotos.storefront[0].id, /^sp_/);
  assert.equal(data.profilePhotos.storefront[0].previewUrl, undefined);
  assert.match(data.technicians[0].id, /^st_/);
  assert.equal(formatBusinessHours(data.businessHours), data.openingHours);
  assert.throws(() => normalizeProfileData({ profilePhotos: { storefront: [{ key: KEY }] } }, 's2'), /不属于当前门店/);
});

test('商家视图返回签名预览和资料完整度，不修改存储键', () => {
  const view = merchantProfileView(makeStore());
  assert.equal(view.profilePhotos.storefront[0].key, KEY);
  assert.match(view.profilePhotos.storefront[0].previewUrl, /^https?:\/\//);
  assert.equal(view.technicians[0].avatarPreviewUrl.includes('signature='), true);
  assert.equal(view.profileCompletion.percent, 100);
  assert.deepEqual(view.profileCompletion.missing, []);
});

test('公开视图只含受控图片地址，并按开关返回资质', () => {
  const store = makeStore();
  const view = publicProfileView(store, { imageUrlBuilder: (id) => `/public/store-images/${id}?storeId=s1` });
  assert.equal(view.profilePhotos.storefront[0].url, '/public/store-images/sp_front?storeId=s1');
  assert.equal(JSON.stringify(view).includes('storage://'), false);
  assert.equal(view.qualification.photoUrl, '/public/store-images/sq_repair?storeId=s1');
  assert.equal(view.businessLicense.creditCode, '91330000TEST');
  assert.equal(findPublicImage(store, QUALIFICATION_IMAGE_IDS.photo), QUALIFICATION);
  store.showQualification = false;
  store.showLicense = false;
  const hidden = publicProfileView(store, { imageUrlBuilder: (id) => id });
  assert.equal(hidden.qualification, null);
  assert.equal(hidden.businessLicense, null);
  assert.equal(findPublicImage(store, QUALIFICATION_IMAGE_IDS.photo), '');
  store.showQualification = true;
  store.qualification.newEnergy = false;
  const withoutNewEnergy = publicProfileView(store, { imageUrlBuilder: (id) => id });
  assert.equal(withoutNewEnergy.qualification.newEnergyNumber, '');
  assert.equal(withoutNewEnergy.qualification.newEnergyPhotoUrl, '');
  assert.equal(findPublicImage(store, QUALIFICATION_IMAGE_IDS.newEnergyPhoto), '');
});

test('门店更新 Schema 接受完整资料并拦截不完整营业时间', () => {
  const { updateStoreSchema } = require('../src/schemas/store');
  const payload = updateStoreSchema.parse({
    businessHours: { openTime: '08:30', closeTime: '18:30', weekdays: [1, 2, 3], note: '' },
    profilePhotos: { storefront: [{ id: 'sp_front', key: KEY }] },
    equipmentTags: ['四轮定位仪'],
    technicians: [{ name: '陈师傅', years: 12, avatar: AVATAR }],
    qualification: { type: '二类汽车维修', newEnergy: true, newEnergyValidTo: '2028-12-31' },
    latitude: null,
    longitude: null,
    showLicense: true,
    showQualification: true
  });
  assert.equal(payload.profilePhotos.storefront[0].key, KEY);
  assert.equal(payload.technicians[0].years, 12);
  assert.throws(() => updateStoreSchema.parse({ businessHours: { openTime: '08:30', closeTime: '', weekdays: [1] } }), /同时填写/);
});

test('公开门店图片重新核对公开案例、门店归属和当前照片引用', async () => {
  const store = makeStore();
  const reads = [];
  const visibleCase = {
    id: 'c1', storeId: 's1', title: '公开案例', status: 'published',
    contentVersion: 1, publishedContentVersion: 1, publishedAt: new Date('2026-12-28'),
    store: { id: 's1', status: 'active', publicProfile: true, certification: { status: 'approved', licenseName: '测试维修有限公司' } },
    sections: [], images: [], faq: []
  };
  const service = createPublicCaseService({
    publicCase: { findMany: async () => [visibleCase] },
    store: { findUnique: async () => store }
  }, {
    storeImageReader: async (key) => {
      reads.push(key);
      return { buffer: Buffer.from('image'), contentType: 'image/jpeg' };
    }
  });
  const result = await service.getPublicStoreImage('sp_front', 's1');
  assert.equal(result.contentType, 'image/jpeg');
  assert.deepEqual(reads, [KEY]);
  await assert.rejects(() => service.getPublicStoreImage('sp_missing', 's1'), (error) => error.status === 404);
  store.publicProfile = false;
  await assert.rejects(() => service.getPublicStoreImage('sp_front', 's1'), (error) => error.status === 404);
});
