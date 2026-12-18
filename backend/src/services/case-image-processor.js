'use strict';

const crypto = require('crypto');
const sharp = require('sharp');
const { HttpError } = require('../lib/http-error');

const MAX_REGIONS = 20;
const MAX_INPUT_PIXELS = 40_000_000;
const MAX_IMAGE_DIMENSION = 12_000;
const MAX_SOURCE_BYTES = 8 * 1024 * 1024;
const MASK_TYPES = new Set(['solid', 'mosaic']);
const HEX_COLOR = /^#[0-9a-f]{6}$/i;

function imageError(status, code, message, data) {
  return new HttpError(status, message, code, data || null);
}

function finiteNumber(value, field) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const number = Number(value);
    if (Number.isFinite(number)) return number;
  }
  throw imageError(400, 'CASE_IMAGE_REGION_INVALID', `打码区域 ${field} 不正确`);
}

function normalizeColor(value) {
  if (value === undefined || value === null || value === '') return '#20242b';
  let color = String(value).trim();
  if (/^#[0-9a-f]{3}$/i.test(color)) {
    color = `#${color[1]}${color[1]}${color[2]}${color[2]}${color[3]}${color[3]}`;
  }
  if (!HEX_COLOR.test(color)) {
    throw imageError(400, 'CASE_IMAGE_REGION_INVALID', '纯色覆盖仅支持 #RRGGBB 颜色');
  }
  return color.toLowerCase();
}

function hasSupportedSourceSignature(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return false;
  const jpeg = buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  const png = buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const webp = buffer.subarray(0, 4).toString('ascii') === 'RIFF'
    && buffer.subarray(8, 12).toString('ascii') === 'WEBP';
  return jpeg || png || webp;
}

function normalizeMaskRegions(input) {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) {
    throw imageError(400, 'CASE_IMAGE_REGIONS_INVALID', '打码区域必须是数组');
  }
  if (input.length > MAX_REGIONS) {
    throw imageError(400, 'CASE_IMAGE_REGIONS_TOO_MANY', `单张图片最多设置 ${MAX_REGIONS} 个区域`);
  }
  const seen = new Set();
  return input.map((raw, index) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw imageError(400, 'CASE_IMAGE_REGION_INVALID', `第 ${index + 1} 个打码区域不正确`);
    }
    const coordinateSystem = raw.coordinateSystem || raw.system || 'normalized';
    if (coordinateSystem !== 'normalized') {
      throw imageError(400, 'CASE_IMAGE_COORDINATES_INVALID', '打码坐标必须使用 0-1 归一化坐标');
    }
    const x = finiteNumber(raw.x ?? raw.left, 'x');
    const y = finiteNumber(raw.y ?? raw.top, 'y');
    const width = finiteNumber(raw.width ?? raw.w, 'width');
    const height = finiteNumber(raw.height ?? raw.h, 'height');
    if ([x, y, width, height].some((value) => value < 0 || value > 1)
      || width <= 0 || height <= 0
      || x + width > 1 + 1e-6 || y + height > 1 + 1e-6) {
      throw imageError(400, 'CASE_IMAGE_COORDINATES_OUT_OF_BOUNDS', '打码区域超出图片范围', {
        index,
        x,
        y,
        width,
        height
      });
    }
    const type = raw.type || raw.mode || raw.style || 'solid';
    if (!MASK_TYPES.has(type)) {
      throw imageError(400, 'CASE_IMAGE_MASK_TYPE_INVALID', '打码方式仅支持纯色或马赛克');
    }
    let pixelSize = null;
    if (type === 'mosaic') {
      const requested = raw.pixelSize ?? raw.blockSize ?? raw.mosaicSize;
      pixelSize = requested === undefined
        ? null
        : Math.round(finiteNumber(requested, 'pixelSize'));
      if (pixelSize !== null && (pixelSize < 2 || pixelSize > 160)) {
        throw imageError(400, 'CASE_IMAGE_REGION_INVALID', '马赛克块大小应在 2-160 像素之间');
      }
    }
    const region = {
      x: Math.min(1, x),
      y: Math.min(1, y),
      width: Math.min(1 - x, width),
      height: Math.min(1 - y, height),
      type,
      color: type === 'solid' ? normalizeColor(raw.color) : '#20242b',
      pixelSize
    };
    const fingerprint = JSON.stringify(region);
    if (seen.has(fingerprint)) {
      throw imageError(400, 'CASE_IMAGE_REGION_DUPLICATE', '打码区域重复，请合并后提交');
    }
    seen.add(fingerprint);
    return region;
  });
}

function regionPixels(region, width, height) {
  const left = Math.max(0, Math.floor(region.x * width));
  const top = Math.max(0, Math.floor(region.y * height));
  const right = Math.min(width, Math.ceil((region.x + region.width) * width));
  const bottom = Math.min(height, Math.ceil((region.y + region.height) * height));
  if (right <= left || bottom <= top) {
    throw imageError(400, 'CASE_IMAGE_REGION_TOO_SMALL', '打码区域过小，请扩大框选范围');
  }
  return { left, top, right, bottom, width: right - left, height: bottom - top };
}

function fillSolid(data, info, box, color) {
  const red = parseInt(color.slice(1, 3), 16);
  const green = parseInt(color.slice(3, 5), 16);
  const blue = parseInt(color.slice(5, 7), 16);
  for (let y = box.top; y < box.bottom; y += 1) {
    for (let x = box.left; x < box.right; x += 1) {
      const offset = (y * info.width + x) * 3;
      data[offset] = red;
      data[offset + 1] = green;
      data[offset + 2] = blue;
    }
  }
}

function fillMosaic(data, info, box, requestedSize) {
  // 默认让较短边约有 10 个色块，避免高分辨率照片仍保留可辨认的细小笔画。
  const pixelSize = requestedSize || Math.max(8, Math.min(80, Math.round(Math.min(box.width, box.height) / 10)));
  for (let blockTop = box.top; blockTop < box.bottom; blockTop += pixelSize) {
    const bottom = Math.min(box.bottom, blockTop + pixelSize);
    for (let blockLeft = box.left; blockLeft < box.right; blockLeft += pixelSize) {
      const right = Math.min(box.right, blockLeft + pixelSize);
      let red = 0;
      let green = 0;
      let blue = 0;
      let count = 0;
      for (let y = blockTop; y < bottom; y += 1) {
        for (let x = blockLeft; x < right; x += 1) {
          const offset = (y * info.width + x) * 3;
          red += data[offset];
          green += data[offset + 1];
          blue += data[offset + 2];
          count += 1;
        }
      }
      red = Math.round(red / count);
      green = Math.round(green / count);
      blue = Math.round(blue / count);
      for (let y = blockTop; y < bottom; y += 1) {
        for (let x = blockLeft; x < right; x += 1) {
          const offset = (y * info.width + x) * 3;
          data[offset] = red;
          data[offset + 1] = green;
          data[offset + 2] = blue;
        }
      }
    }
  }
}

async function processCaseImage(buffer, options = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) {
    throw imageError(400, 'CASE_IMAGE_SOURCE_INVALID', '原图内容无效或尚未上传完成');
  }
  if (!hasSupportedSourceSignature(buffer)) {
    throw imageError(400, 'CASE_IMAGE_SOURCE_INVALID', '原图内容无效或尚未上传完成');
  }
  const maxBytes = Number(options.maxSourceBytes) || MAX_SOURCE_BYTES;
  if (buffer.length > maxBytes) {
    throw imageError(413, 'CASE_IMAGE_TOO_LARGE', '原图超过允许大小，请压缩后重试');
  }

  let decoded;
  let format;
  try {
    const pipeline = sharp(buffer, {
      limitInputPixels: MAX_INPUT_PIXELS,
      sequentialRead: true,
      animated: false,
      failOn: 'error'
    })
      .rotate()
      .flatten({ background: '#ffffff' })
      .removeAlpha()
      .toColourspace('srgb');
    decoded = await pipeline.raw().toBuffer({ resolveWithObject: true });
    format = (await sharp(buffer, { limitInputPixels: MAX_INPUT_PIXELS }).metadata()).format;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw imageError(400, 'CASE_IMAGE_DECODE_FAILED', '无法读取原图，图片可能损坏或尺寸过大');
  }

  const info = decoded.info;
  if (!['jpeg', 'png', 'webp'].includes(format)) {
    throw imageError(400, 'CASE_IMAGE_FORMAT_UNSUPPORTED', '仅支持 JPG、PNG 或 WebP 原图');
  }
  if (!info || info.width <= 0 || info.height <= 0
    || info.width > MAX_IMAGE_DIMENSION || info.height > MAX_IMAGE_DIMENSION
    || info.width * info.height > MAX_INPUT_PIXELS) {
    throw imageError(413, 'CASE_IMAGE_DIMENSIONS_TOO_LARGE', '图片尺寸超过处理上限');
  }
  if (info.channels !== 3) {
    throw imageError(400, 'CASE_IMAGE_DECODE_FAILED', '图片色彩通道无法处理');
  }

  const regions = normalizeMaskRegions(options.regions ?? options.maskRegions ?? []);
  // 限制所有区域的总面积，避免大量重叠区域造成额外 CPU 消耗；正常框选远低于此值。
  const area = regions.reduce((sum, region) => sum + region.width * region.height, 0);
  if (area > 4) {
    throw imageError(400, 'CASE_IMAGE_REGIONS_EXCESSIVE', '打码区域总面积过大，请减少重复或重叠框选');
  }
  for (const region of regions) {
    const box = regionPixels(region, info.width, info.height);
    if (region.type === 'solid') fillSolid(decoded.data, info, box, region.color);
    else fillMosaic(decoded.data, info, box, region.pixelSize);
  }

  const requestedFormat = String(options.outputFormat || options.format || 'jpeg').toLowerCase();
  if (!['jpeg', 'jpg', 'png'].includes(requestedFormat)) {
    throw imageError(400, 'CASE_IMAGE_OUTPUT_FORMAT_INVALID', '公开副本仅支持 JPEG 或 PNG');
  }
  const outputFormat = requestedFormat === 'png' ? 'png' : 'jpeg';
  let output;
  try {
    const outputPipeline = sharp(decoded.data, {
      raw: { width: info.width, height: info.height, channels: 3 },
      limitInputPixels: MAX_INPUT_PIXELS
    });
    // 从原始像素重新编码，不调用 withMetadata，EXIF/GPS/相机信息均不会进入副本。
    output = outputFormat === 'png'
      ? await outputPipeline.png({ compressionLevel: 9 }).toBuffer()
      : await outputPipeline.jpeg({ quality: 90, mozjpeg: true }).toBuffer();
  } catch {
    throw imageError(500, 'CASE_IMAGE_ENCODE_FAILED', '公开副本生成失败，请稍后重试');
  }

  return {
    buffer: output,
    width: info.width,
    height: info.height,
    regions,
    format: outputFormat,
    contentType: outputFormat === 'png' ? 'image/png' : 'image/jpeg',
    extension: outputFormat === 'png' ? 'png' : 'jpg',
    sourceSha256: crypto.createHash('sha256').update(buffer).digest('hex'),
    outputSha256: crypto.createHash('sha256').update(output).digest('hex')
  };
}

// 路由可直接调用的纯函数：regions 为 0-1 归一化数组，不读写存储或数据库。
function maskCaseImage(buffer, regions = [], options = {}) {
  if (!Array.isArray(regions)) {
    throw imageError(400, 'CASE_IMAGE_REGIONS_INVALID', '打码区域必须是数组');
  }
  return processCaseImage(buffer, { ...options, regions });
}

module.exports = {
  MAX_REGIONS,
  MAX_INPUT_PIXELS,
  MAX_IMAGE_DIMENSION,
  normalizeMaskRegions,
  normalizeRegions: normalizeMaskRegions,
  regionPixels,
  processCaseImage,
  maskCaseImage
};
