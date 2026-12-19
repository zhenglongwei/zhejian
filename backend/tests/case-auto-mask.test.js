'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const sharp = require('sharp');
const { detectPlateRegions, MAX_REGIONS } = require('../src/services/plate-detector');
const { processCaseImage, normalizeMaskRegions } = require('../src/services/case-image-processor');
const { createCaseImageService } = require('../src/services/case-image-service');

const auth = { storeId: 'store-1', employeeId: 'employee-1', actorName: '测试顾问' };
const MASK_COLOR = { r: 0x20, g: 0x24, b: 0x2b };

function rawImage(width, height, paint) {
  const data = Buffer.alloc(width * height * 3);
  const set = (x, y, color) => {
    if (x < 0 || y < 0 || x >= width || y >= height) return;
    const offset = (y * width + x) * 3;
    data[offset] = color[0];
    data[offset + 1] = color[1];
    data[offset + 2] = color[2];
  };
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) set(x, y, [132, 132, 132]);
  }
  paint(set);
  return sharp(data, { raw: { width, height, channels: 3 } }).jpeg({ quality: 95 }).toBuffer();
}

function paintPlate(set, box, kind = 'blue') {
  const background = kind === 'blue' ? [24, 62, 170] : [230, 190, 20];
  const foreground = kind === 'blue' ? [236, 236, 236] : [18, 18, 18];
  for (let y = box.top; y < box.top + box.height; y += 1) {
    for (let x = box.left; x < box.left + box.width; x += 1) {
      const row = y - box.top;
      const column = x - box.left;
      const inText = column % 5 < 1 && row > box.height * 0.2 && row < box.height * 0.8;
      set(x, y, inText ? foreground : background);
    }
  }
}

async function imageWithPlates(boxes, options = {}) {
  const width = options.width || 800;
  const height = options.height || 600;
  return rawImage(width, height, (set) => {
    boxes.forEach((box) => paintPlate(set, box, box.kind || 'blue'));
  });
}

async function pixelOf(buffer, x, y) {
  const { data, info } = await sharp(buffer).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const offset = (y * info.width + x) * info.channels;
  return { r: data[offset], g: data[offset + 1], b: data[offset + 2] };
}

function covers(region, box, imageWidth, imageHeight) {
  const left = box.left / imageWidth;
  const top = box.top / imageHeight;
  const right = (box.left + box.width) / imageWidth;
  const bottom = (box.top + box.height) / imageHeight;
  return region.x <= left + 0.005 && region.y <= top + 0.005
    && region.x + region.width >= right - 0.005 && region.y + region.height >= bottom - 0.005;
}

test('蓝牌与黄牌都能自动识别，候选区域完整覆盖车牌', async () => {
  const blue = { left: 200, top: 250, width: 220, height: 70, kind: 'blue' };
  const yellow = { left: 80, top: 60, width: 180, height: 60, kind: 'yellow' };
  const buffer = await imageWithPlates([blue, yellow]);
  const result = await detectPlateRegions(buffer);
  assert.equal(result.detected, true);
  assert.equal(result.reason, 'detected');
  assert.equal(result.regions.length, 2);
  assert.ok(result.regions.some((region) => covers(region, blue, 800, 600)), '蓝牌被覆盖');
  assert.ok(result.regions.some((region) => covers(region, yellow, 800, 600)), '黄牌被覆盖');
  result.regions.forEach((region) => {
    assert.equal(region.type, 'solid');
    assert.ok(region.x >= 0 && region.y >= 0 && region.x + region.width <= 1 && region.y + region.height <= 1);
    assert.doesNotThrow(() => normalizeMaskRegions([region]));
  });
});

test('自动识别的区域保存后确实遮住车牌', async () => {
  const box = { left: 300, top: 200, width: 200, height: 64 };
  const buffer = await imageWithPlates([box]);
  const detected = await detectPlateRegions(buffer);
  assert.equal(detected.regions.length, 1);
  const processed = await processCaseImage(buffer, { regions: detected.regions });
  const center = await pixelOf(processed.buffer, box.left + Math.round(box.width / 2), box.top + Math.round(box.height / 2));
  assert.ok(Math.abs(center.r - MASK_COLOR.r) <= 6 && Math.abs(center.g - MASK_COLOR.g) <= 6
    && Math.abs(center.b - MASK_COLOR.b) <= 6, '车牌中心已被纯色覆盖');
});

test('没有车牌、纯色色块和大面积车身颜色都不会误框', async () => {
  const plain = await rawImage(800, 600, () => {});
  assert.equal((await detectPlateRegions(plain)).detected, false);

  const solidBlue = await rawImage(800, 600, (set) => {
    for (let y = 250; y < 320; y += 1) {
      for (let x = 200; x < 420; x += 1) set(x, y, [24, 62, 170]);
    }
  });
  const solid = await detectPlateRegions(solidBlue);
  assert.equal(solid.detected, false, '没有白字的纯蓝色块不是车牌');

  const body = await rawImage(800, 600, (set) => {
    for (let y = 100; y < 500; y += 1) {
      for (let x = 100; x < 700; x += 1) {
        const inText = (x % 5 < 1 && y > 200 && y < 400) ? [236, 236, 236] : [24, 62, 170];
        set(x, y, inText);
      }
    }
  });
  assert.equal((await detectPlateRegions(body)).detected, false, '大面积车身颜色不按车牌框选');
});

test('多张车牌最多给出 5 个候选区域，重叠候选只保留一个', async () => {
  const boxes = [];
  for (let index = 0; index < 7; index += 1) {
    boxes.push({ left: 20 + (index % 4) * 190, top: 40 + Math.floor(index / 4) * 240, width: 150, height: 50 });
  }
  const buffer = await imageWithPlates(boxes);
  const result = await detectPlateRegions(buffer);
  assert.equal(result.detected, true);
  assert.ok(result.regions.length <= MAX_REGIONS);
  assert.ok(result.regions.length >= 2);
});

test('原图无法读取时返回不可读，不抛错、不给空框', async () => {
  const result = await detectPlateRegions(Buffer.from('not-an-image'));
  assert.equal(result.detected, false);
  assert.deepEqual(result.regions, []);
  assert.equal(result.reason, 'unreadable');
  assert.equal((await detectPlateRegions(null)).detected, false);
});

function photo(id, stage = 'repair', evidenceKind = 'before', url = '') {
  return { id, orderId: 'order-1', storeId: 'store-1', stage, evidenceKind, sortOrder: 0, caption: '', url };
}

function makeHarness(photos, options = {}) {
  const item = {
    id: 'case-1',
    orderId: 'order-1',
    storeId: 'store-1',
    status: options.status || 'draft',
    contentVersion: 3,
    reviewStatus: 'passed',
    publishedAt: options.status === 'published' ? new Date() : null,
    publishedContentVersion: null,
    images: options.images || [],
    order: { id: 'order-1', storeId: 'store-1', photos }
  };
  const audits = [];
  const db = {
    caseImage: {
      async findUnique() { return null; },
      async update({ where, data }) {
        const image = item.images.find((entry) => entry.id === where.id);
        Object.assign(image, structuredClone(data));
        return structuredClone(image);
      },
      async updateMany() { return { count: item.images.length }; },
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
    async $transaction(fn) { return fn(db); }
  };
  const service = createCaseImageService(db, options.serviceOptions || {});
  return { db, item, audits, service };
}

test('自动识别只读：给出候选区域，不写库、不生成公开副本、不推进内容版本', async () => {
  const buffer = await imageWithPlates([{ left: 200, top: 250, width: 220, height: 70 }]);
  const harness = makeHarness(
    [photo('p1', 'repair', 'before', 'storage://merchant-photos/store-1/repair/a.jpg')],
    { serviceOptions: { readSource: async () => ({ buffer }) } }
  );
  const result = await harness.service.detectPlates('case-1', auth, { sourcePhotoId: 'p1' });
  assert.equal(result.detected, true);
  assert.equal(result.sourcePhotoId, 'p1');
  assert.equal(result.regions.length, 1);
  assert.match(result.notice, /核对/);
  assert.equal(harness.item.contentVersion, 3);
  assert.equal(harness.item.images.length, 0, '不生成公开副本');
  assert.equal(harness.audits.length, 0, '不写留痕');
});

test('识别不到车牌时如实告知需手动框选；已发布案例只读', async () => {
  const harness = makeHarness(
    [photo('p1', 'repair', 'before', 'storage://merchant-photos/store-1/repair/a.jpg')],
    {
      serviceOptions: {
        readSource: async () => ({ buffer: Buffer.from('x') }),
        detectPlates: async () => ({ detected: false, regions: [], width: 0, height: 0, reason: 'unreadable' })
      }
    }
  );
  const result = await harness.service.detectPlates('case-1', auth, { sourcePhotoId: 'p1' });
  assert.equal(result.detected, false);
  assert.deepEqual(result.regions, []);
  assert.match(result.notice, /手动框选/);

  const published = makeHarness(
    [photo('p1', 'repair', 'before', 'storage://merchant-photos/store-1/repair/a.jpg')],
    { status: 'published' }
  );
  await assert.rejects(
    published.service.detectPlates('case-1', auth, { sourcePhotoId: 'p1' }),
    (error) => error.status === 409 && error.code === 'CASE_PUBLISHED_READ_ONLY'
  );
});
