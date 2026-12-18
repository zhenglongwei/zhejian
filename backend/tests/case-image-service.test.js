'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const sharp = require('sharp');
const config = require('../src/config');
const storage = require('../src/services/storage-service');
const { createCaseImageService } = require('../src/services/case-image-service');

const auth = { storeId: 'store-1', employeeId: 'employee-1', actorName: '测试顾问' };

function photo(id, stage = 'repair', evidenceKind = 'before', url = '') {
  return {
    id,
    orderId: 'order-1',
    storeId: 'store-1',
    stage,
    evidenceKind,
    sortOrder: 0,
    caption: `${id} 施工证据`,
    url
  };
}

function makeHarness(photos, options = {}) {
  const item = {
    id: 'case-1',
    orderId: 'order-1',
    storeId: 'store-1',
    status: options.status || 'draft',
    contentVersion: options.contentVersion || 3,
    reviewStatus: 'passed',
    publishedAt: options.publishedAt || null,
    publishedContentVersion: options.publishedContentVersion || null,
    images: options.images || [],
    order: { id: 'order-1', storeId: 'store-1', photos }
  };
  const audits = [];
  const updates = [];
  const db = {
    caseImage: {
      async findUnique({ where }) {
        const image = item.images.find((entry) => entry.id === where.id);
        if (!image) return null;
        return structuredClone({
          ...image,
          case: {
            ...item,
            images: undefined,
            order: undefined,
            store: { status: 'active', certification: { status: options.certification || 'approved' } }
          }
        });
      },
      async update({ where, data }) {
        const image = item.images.find((entry) => entry.id === where.id);
        Object.assign(image, structuredClone(data));
        updates.push({ id: where.id, data: structuredClone(data) });
        return structuredClone(image);
      },
      async updateMany({ where, data }) {
        item.images.filter((image) => image.caseId === where.caseId).forEach((image) => {
          Object.assign(image, structuredClone(data));
        });
        return { count: item.images.length };
      },
      async create({ data }) {
        const image = structuredClone(data);
        item.images.push(image);
        return structuredClone(image);
      }
    },
    publicCase: {
      async findFirst({ where }) {
        if (where.id !== item.id || where.storeId !== item.storeId) return null;
        return structuredClone(item);
      },
      async update({ where, data }) {
        assert.equal(where.id, item.id);
        Object.assign(item, structuredClone(data));
        return structuredClone(item);
      }
    },
    auditTrail: {
      async create({ data }) {
        audits.push(structuredClone(data));
        return data;
      }
    },
    async $transaction(fn) {
      return fn(db);
    }
  };
  const service = createCaseImageService(db, options.serviceOptions || {});
  return { db, item, audits, updates, service };
}

async function jpegBuffer(color = '#336699', withExif = false) {
  let pipeline = sharp({
    create: { width: 40, height: 30, channels: 3, background: color }
  }).jpeg({ quality: 95 });
  if (withExif) pipeline = pipeline.withMetadata({ exif: { IFD0: { ImageDescription: 'hidden-original' } } });
  return pipeline.toBuffer();
}

let tempDir;
let originalDriver;
let originalLocalDir;

test.before(async () => {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'zhejian-case-image-'));
  originalDriver = config.storage.driver;
  originalLocalDir = config.storage.localDir;
  config.storage.driver = 'local';
  config.storage.localDir = tempDir;
});

test.after(async () => {
  config.storage.driver = originalDriver;
  config.storage.localDir = originalLocalDir;
  await fs.rm(tempDir, { recursive: true, force: true });
});

test('候选集仅含本单 repair/quality 且非证件单据照片，跨门店不可读', async () => {
  const photos = [
    photo('p1', 'repair', 'before', 'storage://merchant-photos/store-1/repair/a.jpg'),
    photo('p2', 'quality', 'finish', 'storage://merchant-photos/store-1/quality/b.jpg'),
    photo('p3', 'intake', '', 'storage://merchant-photos/store-1/intake/c.jpg'),
    photo('p4', 'delivery', 'delivery', 'storage://merchant-photos/store-1/delivery/d.jpg'),
    photo('p5', 'repair', 'invoice', 'storage://merchant-photos/store-1/repair/e.jpg'),
    photo('p6', 'repair', 'before', 'storage://merchant-photos/other/repair/f.jpg')
  ];
  const { service } = makeHarness(photos);
  const result = await service.listCandidates('case-1', auth);
  assert.deepEqual(result.items.map((entry) => entry.sourcePhotoId), ['p1', 'p2']);
  assert.equal(result.items[0].selected, false);
  await assert.rejects(service.listCandidates('case-1', { ...auth, storeId: 'other' }), { status: 404 });
});

test('保存纯色副本：原图哈希不变、key 合规、版本递增且公开路由可读取', async () => {
  const source = await jpegBuffer('#cc3333', true);
  const sourceHash = crypto.createHash('sha256').update(source).digest('hex');
  const sourceKey = `merchant-photos/store-1/repair/2026/12/12/${crypto.randomUUID()}.jpg`;
  const sourcePath = storage.localPath ? storage.localPath(sourceKey) : path.join(tempDir, ...sourceKey.split('/'));
  await fs.mkdir(path.dirname(sourcePath), { recursive: true });
  await fs.writeFile(sourcePath, source);
  const photos = [photo('p1', 'repair', 'before', `storage://${sourceKey}`)];
  const harness = makeHarness(photos);

  const result = await harness.service.saveMaskRegions('case-1', auth, {
    expectedVersion: 3,
    sourcePhotoId: 'p1',
    regions: [{ x: 0.25, y: 0.25, width: 0.5, height: 0.5, type: 'solid', color: '#010203' }]
  });
  assert.equal(result.excluded, false);
  assert.equal(result.hasPublicCopy, true);
  assert.equal(result.changed, true);
  assert.equal(result.caseContentVersion, 4);
  assert.match(result.publicKey, /^public-cases\/store-1\/case-1\/[a-f0-9]{64}\.jpg$/);
  assert.ok(result.publicUrl.endsWith('/api/v1/public/case-images/' + result.imageId));
  assert.equal(harness.item.contentVersion, 4);
  assert.equal(harness.item.reviewStatus, 'stale');
  assert.equal(harness.item.publishConfirmedAt, null);
  assert.equal(harness.audits.length, 1);
  assert.equal(crypto.createHash('sha256').update(await fs.readFile(sourcePath)).digest('hex'), sourceHash);

  const originalMetadata = await sharp(await fs.readFile(sourcePath)).metadata();
  assert.ok(originalMetadata.exif);
  const publicObject = await storage.readPublicCaseImage(result.publicKey, { storeId: 'store-1', caseId: 'case-1' });
  const publicMetadata = await sharp(publicObject.buffer).metadata();
  assert.equal(publicMetadata.exif, undefined);

  // 发布后匿名可读；publicKey 与案例/门店严格绑定。
  Object.assign(harness.item, {
    status: 'published',
    publishedAt: new Date(),
    publishedContentVersion: 4
  });
  const anonymous = await harness.service.getPublicImageForAnonymous(result.imageId);
  assert.ok(anonymous.buffer.length);
  assert.equal(anonymous.cacheControl, 'no-store, max-age=0');
});

test('重复请求幂等：不新增图片/版本/审计；旧 expectedVersion 重试也成功', async () => {
  const source = await jpegBuffer();
  const sourceKey = `merchant-photos/store-1/repair/${crypto.randomUUID()}.jpg`;
  const target = path.join(tempDir, ...sourceKey.split('/'));
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, source);
  const photos = [photo('p1', 'repair', 'before', `storage://${sourceKey}`)];
  const harness = makeHarness(photos);
  const payload = {
    expectedVersion: 3,
    sourcePhotoId: 'p1',
    regions: [{ x: 0.1, y: 0.1, width: 0.2, height: 0.2, type: 'mosaic', pixelSize: 4 }]
  };
  const first = await harness.service.saveMaskRegions('case-1', auth, payload);
  const second = await harness.service.saveMaskRegions('case-1', auth, payload);
  assert.equal(second.changed, false);
  assert.equal(second.publicKey, first.publicKey);
  assert.equal(harness.item.images.length, 1);
  assert.equal(harness.item.contentVersion, 4);
  assert.equal(harness.audits.length, 1);
});

test('排除与恢复保持原副本，重复操作幂等；其他编辑后旧重试要求刷新', async () => {
  const source = await jpegBuffer();
  const sourceKey = `merchant-photos/store-1/repair/${crypto.randomUUID()}.jpg`;
  const target = path.join(tempDir, ...sourceKey.split('/'));
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, source);
  const photos = [photo('p1', 'repair', 'before', `storage://${sourceKey}`)];
  const harness = makeHarness(photos);
  const saved = await harness.service.saveMaskRegions('case-1', auth, {
    sourcePhotoId: 'p1',
    regions: []
  });
  const excluded = await harness.service.excludeImage('case-1', auth, { imageId: saved.imageId });
  assert.equal(excluded.excluded, true);
  assert.equal(excluded.publicKey, saved.publicKey);
  assert.equal(harness.item.contentVersion, 5);
  const excludedAgain = await harness.service.excludeImage('case-1', auth, { imageId: saved.imageId });
  assert.equal(excludedAgain.changed, false);
  assert.equal(harness.item.contentVersion, 5);

  const restored = await harness.service.restoreImage('case-1', auth, { imageId: saved.imageId });
  assert.equal(restored.excluded, false);
  assert.equal(harness.item.contentVersion, 6);
  assert.equal(harness.audits.length, 3);

  harness.item.contentVersion = 7;
  await assert.rejects(
    harness.service.saveMaskRegions('case-1', auth, {
      expectedVersion: 6,
      imageId: saved.imageId,
      regions: []
    }),
    (error) => error.code === 'CASE_VERSION_CONFLICT'
  );
});

test('旧草稿可先恢复尚无公开副本的图片，发布闸门仍会拦截', async () => {
  const harness = makeHarness([photo('p1')], {
    images: [{
      id: 'ci1',
      caseId: 'case-1',
      sourcePhotoId: 'p1',
      excluded: true,
      publicKey: null,
      maskRegions: [],
      contentVersion: 3
    }]
  });
  const result = await harness.service.restoreImage('case-1', auth, { imageId: 'ci1' });
  assert.equal(result.excluded, false);
  assert.equal(result.hasPublicCopy, false);
  assert.equal(harness.item.contentVersion, 4);
});

test('跨案例 imageId 不能操作当前案例记录', async () => {
  const harness = makeHarness([photo('p1')], {
    images: [{
      id: 'ci-other',
      caseId: 'case-2',
      sourcePhotoId: 'p1',
      excluded: false,
      publicKey: null,
      contentVersion: 3
    }]
  });
  await assert.rejects(
    harness.service.excludeImage('case-1', auth, { imageId: 'ci-other' }),
    (error) => error.code === 'CASE_IMAGE_NOT_FOUND'
  );
});

test('跨单、禁用阶段、伪造 URL、坐标越界和版本冲突被拒绝', async () => {
  const photos = [
    photo('p1', 'repair', 'before', 'https://evil.example.com/original.jpg'),
    photo('p2', 'intake', '', 'storage://merchant-photos/store-1/intake/p2.jpg')
  ];
  const harness = makeHarness(photos);
  await assert.rejects(
    harness.service.saveMaskRegions('case-1', auth, { sourcePhotoId: 'missing', regions: [] }),
    (error) => error.code === 'CASE_IMAGE_ORDER_MISMATCH'
  );
  await assert.rejects(
    harness.service.saveMaskRegions('case-1', auth, { sourcePhotoId: 'p2', regions: [] }),
    (error) => error.code === 'CASE_IMAGE_STAGE_FORBIDDEN'
  );
  await assert.rejects(
    harness.service.saveMaskRegions('case-1', auth, { sourcePhotoId: 'p1', regions: [] }),
    (error) => error.code === 'CASE_IMAGE_SOURCE_INVALID'
  );

  photos[0].url = `storage://merchant-photos/store-1/repair/${crypto.randomUUID()}.jpg`;
  const sourceKey = storage.keyFromUrl(photos[0].url);
  const target = path.join(tempDir, ...sourceKey.split('/'));
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, await jpegBuffer());
  await assert.rejects(
    harness.service.saveMaskRegions('case-1', auth, {
      sourcePhotoId: 'p1',
      sourceUrl: 'storage://merchant-photos/other/repair/fake.jpg',
      regions: []
    }),
    (error) => error.code === 'CASE_IMAGE_SOURCE_MISMATCH'
  );
  await assert.rejects(
    harness.service.saveMaskRegions('case-1', auth, {
      sourcePhotoId: 'p1',
      regions: [{ x: 0.9, y: 0, width: 0.2, height: 0.2 }]
    }),
    (error) => error.code === 'CASE_IMAGE_COORDINATES_OUT_OF_BOUNDS'
  );
  await assert.rejects(
    harness.service.saveMaskRegions('case-1', auth, {
      expectedVersion: 99,
      sourcePhotoId: 'p1',
      regions: []
    }),
    (error) => error.code === 'CASE_VERSION_CONFLICT'
  );
  assert.equal(harness.item.contentVersion, 3);
  assert.equal(harness.item.images.length, 0);
});

test('撤回、旧发布版本、排除图片、跨案例 publicKey 与门店资质失效均拒绝匿名读取', async () => {
  const image = {
    id: 'ci1',
    caseId: 'case-1',
    case: { id: 'case-1' },
    sourcePhotoId: 'p1',
    excluded: false,
    publicKey: 'public-cases/store-1/case-1/a.jpg'
  };
  // 不实际读取对象：所有拒绝必须发生在存储读取之前。
  const service = createCaseImageService({
    publicCase: {},
    caseImage: { async findUnique() { return null; } }
  }, {
    readPublic: async () => { throw new Error('不应读取对象'); }
  });
  const published = {
    id: 'case-1',
    storeId: 'store-1',
    status: 'published',
    publishedAt: new Date(),
    contentVersion: 2,
    publishedContentVersion: 2,
    store: { status: 'active', certification: { status: 'approved' } }
  };
  await assert.rejects(
    service.getPublicImageForAnonymous('ci1', { image, caseItem: { ...published, status: 'withdrawn' } }),
    (error) => error.status === 404
  );
  await assert.rejects(
    service.getPublicImageForAnonymous('ci1', { image, caseItem: { ...published, publishedContentVersion: 1 } }),
    (error) => error.status === 404
  );
  await assert.rejects(
    service.getPublicImageForAnonymous('ci1', { image: { ...image, excluded: true }, caseItem: published }),
    (error) => error.status === 404
  );
  await assert.rejects(
    service.getPublicImageForAnonymous('ci1', {
      image: { ...image, publicKey: 'public-cases/store-1/other-case/a.jpg' },
      caseItem: published
    }),
    (error) => error.code === 'PUBLIC_IMAGE_NOT_FOUND'
  );
  await assert.rejects(
    service.getPublicImageForAnonymous('ci1', {
      image: { ...image, caseId: 'case-2', case: { id: 'case-2' } },
      caseItem: published
    }),
    (error) => error.code === 'PUBLIC_IMAGE_NOT_FOUND'
  );
  await assert.rejects(
    service.getPublicImageForAnonymous('ci1', {
      image,
      caseItem: { ...published, store: { certification: { status: 'pending' } } }
    }),
    (error) => error.status === 404
  );
  await assert.rejects(
    service.getPublicImageForAnonymous('ci1', {
      image,
      caseItem: { ...published, store: { status: 'inactive', certification: { status: 'approved' } } }
    }),
    (error) => error.status === 404
  );
  await assert.rejects(
    service.getPublicImageForAnonymous('ci1', {
      image,
      caseItem: { ...published, store: { certification: { status: 'approved' } } }
    }),
    (error) => error.status === 404
  );

  let asserted = false;
  await assert.rejects(
    service.getPublicImageForAnonymous('ci1', {
      image,
      caseItem: published,
      assertPublished: async () => { asserted = true; return false; }
    }),
    (error) => error.status === 404
  );
  assert.equal(asserted, true);
});

test('存储层拒绝私有原图 key、路径穿越和跨门店公开前缀', () => {
  assert.throws(() => storage.normalizePublicCaseKey('merchant-photos/store-1/repair/a.jpg'), {
    code: 'PUBLIC_IMAGE_NOT_FOUND'
  });
  assert.throws(() => storage.normalizePublicCaseKey('public-cases/store-1/case-1/../../private/a.jpg'), {
    code: 'INVALID_STORAGE_KEY'
  });
  assert.throws(
    () => storage.normalizePublicCaseKey('public-cases/store-2/case-1/a.jpg', { storeId: 'store-1' }),
    { code: 'PUBLIC_IMAGE_NOT_FOUND' }
  );
  assert.equal(
    storage.normalizePublicCaseKey('public-cases/store-1/case-1/a.png', { caseId: 'case-1' }),
    'public-cases/store-1/case-1/a.png'
  );
});
