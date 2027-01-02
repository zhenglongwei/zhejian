'use strict';

const crypto = require('crypto');
const prisma = require('../lib/prisma');
const { HttpError } = require('../lib/http-error');

const REPORT_REASONS = new Set(['privacy', 'inaccurate', 'marketing', 'other']);
const LEAD_ACTIONS = new Set(['phone', 'wechat', 'map']);
const buckets = new Map();

function rateLimit(key, limit, windowMs) {
  const now = Date.now();
  const current = buckets.get(key);
  if (!current || current.resetAt <= now) {
    buckets.set(key, { count: 1, resetAt: now + windowMs });
    return true;
  }
  current.count += 1;
  if (buckets.size > 5000) {
    for (const [entryKey, entry] of buckets) {
      if (entry.resetAt <= now) buckets.delete(entryKey);
    }
  }
  return current.count <= limit;
}

function clean(value, max) {
  return value == null ? '' : String(value).trim().slice(0, max);
}

function safePath(value) {
  const path = clean(value, 300);
  return path.startsWith('/') && !path.startsWith('//') ? path : '';
}

function createPublicEngagementService(db = prisma, cases = null) {
  async function createReport(payload, meta = {}) {
    const body = payload || {};
    // 简单蜜罐：正常页面不展示该字段，机器人填写后返回成功但不落库。
    if (clean(body.website, 200)) return { accepted: true };
    if (!rateLimit(`report:${meta.ip || 'unknown'}`, 5, 10 * 60 * 1000)) {
      throw new HttpError(429, '提交过于频繁，请稍后再试', 'REPORT_RATE_LIMITED');
    }
    const reason = clean(body.reason, 40);
    const detail = clean(body.detail, 2000);
    if (!REPORT_REASONS.has(reason)) {
      throw new HttpError(400, '请选择举报原因', 'REPORT_REASON_INVALID');
    }
    if (detail.length < 5) {
      throw new HttpError(400, '请补充至少 5 个字的问题说明', 'REPORT_DETAIL_REQUIRED');
    }
    const caseId = clean(body.caseId, 191) || null;
    const storeId = clean(body.storeId, 191) || null;
    const report = await db.caseReport.create({
      data: {
        id: `r_${crypto.randomUUID()}`,
        caseId,
        storeId,
        reason,
        detail,
        contact: clean(body.contact, 120),
        path: safePath(body.path),
        status: 'pending'
      }
    });
    return { accepted: true, id: report.id };
  }

  async function trackLead(payload, meta = {}) {
    const body = payload || {};
    if (!rateLimit(`lead:${meta.ip || 'unknown'}`, 60, 60 * 1000)) {
      throw new HttpError(429, '操作过于频繁', 'LEAD_RATE_LIMITED');
    }
    const action = clean(body.action, 30);
    const storeId = clean(body.storeId, 191);
    const caseId = clean(body.caseId, 191) || null;
    if (!LEAD_ACTIONS.has(action) || !storeId) {
      throw new HttpError(400, '联系动作不正确', 'LEAD_ACTION_INVALID');
    }
    if (cases) {
      const belongs = caseId
        ? await cases.findVisiblePublicCase(caseId, { storeId })
        : (await cases.findVisiblePublicCases({ storeId }))[0];
      if (!belongs) throw new HttpError(404, '案例或门店公开页不存在', 'PUBLIC_LEAD_SOURCE_NOT_FOUND');
    }
    await db.publicLead.create({
      data: {
        id: `l_${crypto.randomUUID()}`,
        storeId,
        caseId,
        action,
        sourcePath: safePath(body.path)
      }
    });
    // 案例详情页上的联系动作（电话/微信/地图）计为一次点击；门店页面的联系动作不归属具体案例。
    if (caseId && db.publicCase && typeof db.publicCase.updateMany === 'function') {
      try {
        await db.publicCase.updateMany({
          where: { id: caseId, storeId, status: 'published' },
          data: { clickCount: { increment: 1 } }
        });
      } catch (error) {
        // 点击计数失败不影响留痕
      }
    }
    return { accepted: true };
  }

  return { createReport, trackLead };
}

const defaultService = createPublicEngagementService();

module.exports = {
  ...defaultService,
  createPublicEngagementService,
  REPORT_REASONS,
  LEAD_ACTIONS
};
