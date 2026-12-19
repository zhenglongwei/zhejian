'use strict';

const sharp = require('sharp');

// 车牌自动识别打码：只在本地按车牌底色与形状特征找候选区域，不把施工原图发到任何外部服务。
// 候选区域只是草稿：店员在打码弹窗里核对、调整或撤销后才生成公开副本。
// 识别不到就返回空结果，由店员手动框选；不猜测、不补框。

const WORK_MAX_SIDE = 640;
const MAX_INPUT_PIXELS = 40_000_000;
const MIN_AREA_RATIO = 0.0012;
const MAX_AREA_RATIO = 0.5;
const MIN_ASPECT = 2.0;
const MAX_ASPECT = 6.5;
const MIN_FILL = 0.45;
const MIN_TEXT_RATIO = 0.05;
const MAX_TEXT_RATIO = 0.65;
const MAX_REGIONS = 5;
const PADDING = 0.012;
const MASK_COLOR = '#20242b';

// 蓝牌：蓝底白字；黄牌：黄底黑字。绿牌为渐变底色，规则不可靠，交给店员手动框选。
function plateClass(red, green, blue) {
  if (blue >= 95 && blue - red >= 40 && blue - green >= 20 && red <= 130 && green <= 160) return 1;
  if (red >= 165 && green >= 120 && blue <= 125 && red - blue >= 70 && Math.abs(red - green) <= 75) return 2;
  return 0;
}

function isTextPixel(kind, red, green, blue) {
  if (kind === 1) return red >= 165 && green >= 165 && blue >= 165;
  return red <= 95 && green <= 95 && blue <= 95;
}

function clamp01(value) {
  return Math.max(0, Math.min(1, value));
}

function round6(value) {
  return Number(value.toFixed(6));
}

function connectedBoxes(mask, width, height) {
  const labels = new Int32Array(width * height);
  const stack = new Int32Array(width * height);
  const boxes = [];
  let next = 1;
  for (let start = 0; start < mask.length; start += 1) {
    if (!mask[start] || labels[start]) continue;
    const kind = mask[start];
    let top = 0;
    stack[0] = start;
    labels[start] = next;
    let area = 0;
    let minX = width;
    let minY = height;
    let maxX = -1;
    let maxY = -1;
    while (top >= 0) {
      const index = stack[top];
      top -= 1;
      const x = index % width;
      const y = (index - x) / width;
      area += 1;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          if (!dx && !dy) continue;
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
          const neighbor = ny * width + nx;
          if (!mask[neighbor] || labels[neighbor] || mask[neighbor] !== kind) continue;
          labels[neighbor] = next;
          top += 1;
          stack[top] = neighbor;
        }
      }
    }
    boxes.push({
      kind,
      area,
      left: minX,
      top: minY,
      right: maxX,
      bottom: maxY,
      width: maxX - minX + 1,
      height: maxY - minY + 1
    });
    next += 1;
  }
  return boxes;
}

function overlapRatio(a, b) {
  const left = Math.max(a.left, b.left);
  const top = Math.max(a.top, b.top);
  const right = Math.min(a.right, b.right);
  const bottom = Math.min(a.bottom, b.bottom);
  if (right < left || bottom < top) return 0;
  const intersection = (right - left + 1) * (bottom - top + 1);
  return intersection / Math.min(a.width * a.height, b.width * b.height);
}

function toRegion(box, width, height) {
  const x0 = round6(clamp01(box.left / width - PADDING));
  const y0 = round6(clamp01(box.top / height - PADDING));
  const x1 = round6(clamp01((box.right + 1) / width + PADDING));
  const y1 = round6(clamp01((box.bottom + 1) / height + PADDING));
  return {
    x: x0,
    y: y0,
    width: round6(Math.max(0, Math.min(1 - x0, x1 - x0))),
    height: round6(Math.max(0, Math.min(1 - y0, y1 - y0))),
    type: 'solid',
    color: MASK_COLOR
  };
}

function detectFromRaw(data, width, height) {
  const mask = new Uint8Array(width * height);
  for (let index = 0, offset = 0; index < mask.length; index += 1, offset += 3) {
    mask[index] = plateClass(data[offset], data[offset + 1], data[offset + 2]);
  }
  const total = width * height;
  const candidates = connectedBoxes(mask, width, height)
    .filter((box) => {
      const ratio = box.area / total;
      const aspect = box.width / box.height;
      const fill = box.area / (box.width * box.height);
      return ratio >= MIN_AREA_RATIO && ratio <= MAX_AREA_RATIO
        && aspect >= MIN_ASPECT && aspect <= MAX_ASPECT && fill >= MIN_FILL;
    })
    .map((box) => {
      let text = 0;
      for (let y = box.top; y <= box.bottom; y += 1) {
        for (let x = box.left; x <= box.right; x += 1) {
          const offset = (y * width + x) * 3;
          if (isTextPixel(box.kind, data[offset], data[offset + 1], data[offset + 2])) text += 1;
        }
      }
      return Object.assign(box, { textRatio: text / (box.width * box.height) });
    })
    .filter((box) => box.textRatio >= MIN_TEXT_RATIO && box.textRatio <= MAX_TEXT_RATIO)
    .sort((a, b) => b.area - a.area);

  const kept = [];
  candidates.forEach((box) => {
    if (kept.length >= MAX_REGIONS) return;
    if (kept.some((other) => overlapRatio(other, box) >= 0.35)) return;
    kept.push(box);
  });
  return kept.map((box) => toRegion(box, width, height));
}

async function detectPlateRegions(buffer) {
  const empty = { detected: false, regions: [], width: 0, height: 0, reason: 'unreadable' };
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return empty;
  let decoded;
  try {
    decoded = await sharp(buffer, {
      limitInputPixels: MAX_INPUT_PIXELS,
      sequentialRead: true,
      animated: false,
      failOn: 'error'
    })
      .rotate()
      .flatten({ background: '#ffffff' })
      .removeAlpha()
      .toColourspace('srgb')
      .resize({ width: WORK_MAX_SIDE, height: WORK_MAX_SIDE, fit: 'inside', withoutEnlargement: true })
      .raw()
      .toBuffer({ resolveWithObject: true });
  } catch (error) {
    return empty;
  }
  const info = decoded.info || {};
  const width = Number(info.width) || 0;
  const height = Number(info.height) || 0;
  if (!width || !height || Number(info.channels) < 3) return empty;
  const regions = detectFromRaw(decoded.data, width, height);
  return {
    detected: regions.length > 0,
    regions,
    width,
    height,
    reason: regions.length ? 'detected' : 'not_found'
  };
}

module.exports = {
  detectPlateRegions,
  detectFromRaw,
  plateClass,
  isTextPixel,
  connectedBoxes,
  MAX_REGIONS
};
