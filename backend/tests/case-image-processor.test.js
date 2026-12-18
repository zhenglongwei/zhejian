'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const sharp = require('sharp');
const {
  processCaseImage,
  normalizeMaskRegions,
  regionPixels
} = require('../src/services/case-image-processor');

async function makeSource(width = 64, height = 48, withExif = false) {
  const raw = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * 3;
      raw[offset] = (x * 7 + y * 3) % 256;
      raw[offset + 1] = (x * 2 + y * 11) % 256;
      raw[offset + 2] = (x * 13 + y * 5) % 256;
    }
  }
  let pipeline = sharp(raw, { raw: { width, height, channels: 3 } })
    .jpeg({ quality: 100, chromaSubsampling: '4:4:4' });
  if (withExif) {
    pipeline = pipeline.withMetadata({ exif: { IFD0: { ImageDescription: 'private-case-exif' } } });
  }
  const buffer = await pipeline.toBuffer();
  const decoded = await sharp(buffer).raw().toBuffer({ resolveWithObject: true });
  return { buffer, raw: decoded.data, width, height };
}

function hash(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

test('纯色覆盖修改目标像素、保持区域外像素和原图不变，并剥离 EXIF', async () => {
  const source = await makeSource(64, 48, true);
  const originalHash = hash(source.buffer);
  const sourceMetadata = await sharp(source.buffer).metadata();
  assert.ok(sourceMetadata.exif && sourceMetadata.exif.length > 0);

  const result = await processCaseImage(source.buffer, {
    format: 'png',
    regions: [{ x: 0.25, y: 0.25, width: 0.5, height: 0.5, type: 'solid', color: '#112233' }]
  });
  assert.equal(result.format, 'png');
  assert.equal(result.width, 64);
  assert.equal(result.height, 48);
  assert.equal(hash(source.buffer), originalHash);

  const output = await sharp(result.buffer).raw().toBuffer({ resolveWithObject: true });
  const metadata = await sharp(result.buffer).metadata();
  assert.equal(metadata.exif, undefined);
  const box = regionPixels(result.regions[0], 64, 48);
  for (let y = 0; y < 48; y += 1) {
    for (let x = 0; x < 64; x += 1) {
      const offset = (y * 64 + x) * 3;
      const inside = x >= box.left && x < box.right && y >= box.top && y < box.bottom;
      if (inside) {
        assert.deepEqual([output.data[offset], output.data[offset + 1], output.data[offset + 2]], [17, 34, 51]);
      } else {
        assert.deepEqual(
          [output.data[offset], output.data[offset + 1], output.data[offset + 2]],
          [source.raw[offset], source.raw[offset + 1], source.raw[offset + 2]],
          `区域外像素被改变: ${x},${y}`
        );
      }
    }
  }
});

test('马赛克覆盖将区块变为纯色均值，区域外不变且不回写原图', async () => {
  const source = await makeSource(80, 60);
  const originalHash = hash(source.buffer);
  const region = { x: 0.1, y: 0.1, width: 0.6, height: 0.6, type: 'mosaic', pixelSize: 8 };
  const result = await processCaseImage(source.buffer, { format: 'png', regions: [region] });
  const output = await sharp(result.buffer).raw().toBuffer({ resolveWithObject: true });
  const box = regionPixels(result.regions[0], 80, 60);

  for (let top = box.top; top < box.bottom; top += 8) {
    for (let left = box.left; left < box.right; left += 8) {
      const colors = new Set();
      for (let y = top; y < Math.min(box.bottom, top + 8); y += 1) {
        for (let x = left; x < Math.min(box.right, left + 8); x += 1) {
          const offset = (y * 80 + x) * 3;
          colors.add(`${output.data[offset]},${output.data[offset + 1]},${output.data[offset + 2]}`);
        }
      }
      assert.equal(colors.size, 1, '每个马赛克区块必须被单一均值色覆盖');
    }
  }

  const outsideOffset = (1 * 80 + 1) * 3;
  assert.deepEqual(
    [output.data[outsideOffset], output.data[outsideOffset + 1], output.data[outsideOffset + 2]],
    [source.raw[outsideOffset], source.raw[outsideOffset + 1], source.raw[outsideOffset + 2]]
  );
  assert.equal(hash(source.buffer), originalHash);
});

test('归一化坐标拒绝越界、空对象、非法颜色、重复与过多区域', () => {
  assert.deepEqual(normalizeMaskRegions([]), []);
  assert.throws(() => normalizeMaskRegions([{}]), (error) => error.code === 'CASE_IMAGE_REGION_INVALID');
  assert.throws(
    () => normalizeMaskRegions([{ x: 0.8, y: 0, width: 0.3, height: 0.2 }]),
    (error) => error.code === 'CASE_IMAGE_COORDINATES_OUT_OF_BOUNDS'
  );
  assert.throws(
    () => normalizeMaskRegions([{ x: 0, y: 0, width: 0, height: 0.2 }]),
    (error) => error.code === 'CASE_IMAGE_COORDINATES_OUT_OF_BOUNDS'
  );
  assert.throws(
    () => normalizeMaskRegions([{ x: -0.1, y: 0, width: 0.2, height: 0.2 }]),
    (error) => error.code === 'CASE_IMAGE_COORDINATES_OUT_OF_BOUNDS'
  );
  assert.throws(
    () => normalizeMaskRegions([{ x: '10%', y: 0, width: 0.2, height: 0.2 }]),
    (error) => error.code === 'CASE_IMAGE_REGION_INVALID'
  );
  assert.throws(
    () => normalizeMaskRegions([{ x: 0, y: 0, width: 1, height: 1, color: 'red' }]),
    (error) => error.code === 'CASE_IMAGE_REGION_INVALID'
  );
  const duplicate = { x: 0.1, y: 0.1, width: 0.2, height: 0.2 };
  assert.throws(
    () => normalizeMaskRegions([duplicate, { ...duplicate }]),
    (error) => error.code === 'CASE_IMAGE_REGION_DUPLICATE'
  );
  assert.throws(
    () => normalizeMaskRegions(Array.from({ length: 21 }, (_, index) => ({
      x: 0,
      y: index / 100,
      width: 0.05,
      height: 0.01
    }))),
    (error) => error.code === 'CASE_IMAGE_REGIONS_TOO_MANY'
  );
});

test('损坏图片与超过源大小上限的输入被拒绝', async () => {
  await assert.rejects(
    processCaseImage(Buffer.from('not-an-image')),
    (error) => error.status === 400 && error.code === 'CASE_IMAGE_SOURCE_INVALID'
  );
  const source = await makeSource(16, 16);
  await assert.rejects(
    processCaseImage(source.buffer, { maxSourceBytes: 32 }),
    (error) => error.status === 413 && error.code === 'CASE_IMAGE_TOO_LARGE'
  );
  await assert.rejects(
    processCaseImage(source.buffer, { regions: [{ x: 0, y: 0, width: 2, height: 1 }] }),
    (error) => error.code === 'CASE_IMAGE_COORDINATES_OUT_OF_BOUNDS'
  );
});
