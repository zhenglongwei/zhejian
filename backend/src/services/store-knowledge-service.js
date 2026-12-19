const crypto = require('crypto');
const prisma = require('../lib/prisma');

const COMMON_PART_LIMIT = 12;
const ITEM_PRICE_NAME_LIMIT = 20;
const ITEM_PRICE_SAMPLE_LIMIT = 500;

function cleanText(value, maxLength) {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, maxLength);
}

// 只有门店提供的含配件项目才沉淀为常用配件；车主自带件不是门店的常用件。
function partsOfLines(lines) {
  const seen = new Set();
  const parts = [];
  for (const line of lines || []) {
    if ((line.kind || 'repair') !== 'repair' || line.supplyType !== 'parts') continue;
    if (line.partSource === 'customer') continue;
    const partBrand = cleanText(line.partBrand, 80);
    const partModel = cleanText(line.partModel, 120);
    if (!partBrand || !partModel) continue;
    const key = `${partBrand}｜${partModel}`;
    if (seen.has(key)) continue;
    seen.add(key);
    parts.push({ name: cleanText(line.name, 120), partBrand, partModel });
  }
  return parts;
}

async function listCommonParts(storeId) {
  const items = await prisma.storePart.findMany({
    where: { storeId },
    orderBy: [{ lastUsedAt: 'desc' }, { createdAt: 'desc' }],
    take: COMMON_PART_LIMIT
  });
  return {
    parts: items.map((item) => ({
      id: item.id,
      name: item.name,
      partBrand: item.partBrand,
      partModel: item.partModel
    }))
  };
}

// 报价发出时把用过的配件沉淀到门店；同品牌同型号只保留一条并置顶。
async function rememberParts(client, lines, auth) {
  const parts = partsOfLines(lines);
  if (!parts.length) return parts;
  const latest = await client.storePart.findFirst({
    where: { storeId: auth.storeId },
    orderBy: { lastUsedAt: 'desc' },
    select: { lastUsedAt: true }
  });
  // 同一毫秒内连续写入时也保证后用的那条排最前。
  let stamp = Math.max(Date.now(), latest && latest.lastUsedAt ? new Date(latest.lastUsedAt).getTime() + 1 : 0);
  for (const part of parts) {
    const lastUsedAt = new Date(stamp);
    stamp += 1;
    await client.storePart.upsert({
      where: {
        storeId_partBrand_partModel: {
          storeId: auth.storeId,
          partBrand: part.partBrand,
          partModel: part.partModel
        }
      },
      update: Object.assign({ lastUsedAt }, part.name ? { name: part.name } : {}),
      create: {
        id: `sp_${crypto.randomUUID()}`,
        storeId: auth.storeId,
        name: part.name,
        partBrand: part.partBrand,
        partModel: part.partModel,
        createdById: auth.employeeId || '',
        createdByName: auth.actorName || '',
        lastUsedAt
      }
    });
  }
  return parts;
}

// 本店历史同项目价格：只统计发出过的报价（作废的不算）与未取消的工单，单价大于 0。
async function itemPriceStats(storeId, { names = [], excludeOrderId = '' } = {}) {
  const wanted = [...new Set((names || []).map((name) => cleanText(name, 120)).filter(Boolean))]
    .slice(0, ITEM_PRICE_NAME_LIMIT);
  if (!wanted.length) return { items: [] };

  const lines = await prisma.quoteLine.findMany({
    where: {
      kind: 'repair',
      name: { in: wanted },
      priceCents: { gt: 0 },
      quote: {
        status: { not: 'void' },
        order: Object.assign(
          { storeId, cancelledAt: null },
          excludeOrderId ? { id: { not: excludeOrderId } } : {}
        )
      }
    },
    select: { name: true, priceCents: true, quote: { select: { createdAt: true } } },
    orderBy: { quote: { createdAt: 'desc' } },
    take: ITEM_PRICE_SAMPLE_LIMIT
  });

  const stats = new Map();
  for (const line of lines) {
    const entry = stats.get(line.name);
    if (!entry) {
      stats.set(line.name, {
        name: line.name,
        sampleCount: 1,
        minCents: line.priceCents,
        maxCents: line.priceCents,
        totalCents: line.priceCents,
        lastCents: line.priceCents,
        lastAt: line.quote.createdAt
      });
      continue;
    }
    entry.sampleCount += 1;
    entry.minCents = Math.min(entry.minCents, line.priceCents);
    entry.maxCents = Math.max(entry.maxCents, line.priceCents);
    entry.totalCents += line.priceCents;
  }

  return {
    items: wanted.filter((name) => stats.has(name)).map((name) => {
      const entry = stats.get(name);
      return {
        name: entry.name,
        sampleCount: entry.sampleCount,
        minCents: entry.minCents,
        maxCents: entry.maxCents,
        avgCents: Math.round(entry.totalCents / entry.sampleCount),
        lastCents: entry.lastCents,
        lastAt: entry.lastAt
      };
    })
  };
}

module.exports = {
  COMMON_PART_LIMIT,
  ITEM_PRICE_NAME_LIMIT,
  partsOfLines,
  listCommonParts,
  rememberParts,
  itemPriceStats
};
