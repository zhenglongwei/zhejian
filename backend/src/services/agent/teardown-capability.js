// 拆检能力层：登记拆检清单、发起授权、记录结果与发布拆检报告，均复用拆检服务校验。
const teardownService = require('../teardown-service');
const precheckReports = require('../precheck-report-service');
const {
  cleanText,
  serviceOf,
  orderServiceOf,
  dbOf,
  loadOrderFor,
  validatePhotoUrl,
  ownerLinkOf,
  yuanText,
  centsFromYuan
} = require('./stage-helpers');
const { badRequest } = require('../../lib/http-error');

function resolveServices(services) {
  const source = services || {};
  return {
    teardown: serviceOf(source, 'teardownService', teardownService),
    precheckReports: serviceOf(source, 'precheckReports', precheckReports),
    orderService: orderServiceOf(source),
    db: dbOf(source)
  };
}

function serviceOptions(resolved, ctx) {
  const base = resolved.db ? { client: resolved.db } : {};
  if (ctx && ctx.semanticGrant) base.semanticGrant = ctx.semanticGrant;
  return base;
}

function itemSummary(item) {
  return {
    id: item.id,
    part: item.part,
    reason: item.reason,
    inspectTarget: item.inspectTarget,
    source: item.source,
    nonTeardownBasis: item.nonTeardownBasis || null,
    basisNeedsConfirm: !!item.basisNeedsConfirm,
    result: item.result || '',
    resultLabel: item.resultLabel || '',
    finding: item.finding || '',
    photos: (item.photos || []).map((photo) => ({ id: photo.id, url: photo.url, caption: photo.caption || '' })),
    authorizationId: item.authorizationId || '',
    authorizationStatus: item.authorizationStatus || '',
    editable: !!item.editable,
    recordable: !!item.recordable
  };
}

function viewSummary(view) {
  const source = view || {};
  return {
    orderId: source.orderId || '',
    plate: source.plate || '',
    step: source.step,
    stepLabel: source.stepLabel || '',
    canEditItems: !!source.canEditItems,
    canAuthorize: !!source.canAuthorize,
    canRecord: !!source.canRecord,
    canPublish: !!source.canPublish,
    abnormalItems: (source.abnormalItems || []).map((item) => ({
      name: item.name,
      bodyPart: item.bodyPart || '',
      note: item.note || ''
    })),
    items: (source.items || []).map(itemSummary),
    inspectionChecks: (source.inspectionChecks || []).map((item) => ({
      id: item.id,
      name: item.name,
      result: item.result,
      resultLabel: item.resultLabel,
      note: item.note || ''
    })),
    pendingPhotoCount: Array.isArray(source.pendingPhotos) ? source.pendingPhotos.length : 0,
    pendingPhotos: (Array.isArray(source.pendingPhotos) ? source.pendingPhotos : []).map((photo) => ({
      id: photo.id,
      url: photo.url,
      stage: 'teardown',
      pendingRef: photo.pendingRef || '',
      bodyPart: photo.bodyPart || '',
      caption: photo.caption || '',
      isFormalEvidence: false,
      evidenceNote: '未保存照片，不算正式证据'
    })),
    counts: source.counts || {},
    missingResultParts: source.missingResultParts || [],
    authorizations: (source.authorizations || []).map((item) => ({
      id: item.id,
      status: item.status,
      amountYuan: Number(yuanText(item.amount)),
      feeTerms: item.feeTerms || '',
      confirmChannel: item.confirmChannel || '',
      parts: item.parts || []
    })),
    latestReport: source.latestReport
      ? { id: source.latestReport.id, version: source.latestReport.version, summary: source.latestReport.summary || null }
      : null
  };
}

async function getView(orderId, auth, resolved) {
  return resolved.teardown.getTeardown(orderId, auth, serviceOptions(resolved));
}

async function readTeardownState(orderId, auth, services) {
  const resolved = resolveServices(services);
  return viewSummary(await getView(orderId, auth, resolved));
}

async function resolveItemIds(orderId, auth, resolved, input) {
  const view = await getView(orderId, auth, resolved);
  const items = view.items || [];
  const ids = [];
  const targets = Array.isArray(input.parts) ? input.parts : [];
  targets.forEach((raw) => {
    const text = cleanText(raw, 120);
    if (!text) return;
    const byId = items.find((item) => item.id === text);
    const byPart = items.find((item) => item.part === text);
    const loose = items.filter((item) => item.part.includes(text) || text.includes(item.part));
    if (byId) {
      ids.push(byId.id);
      return;
    }
    if (byPart) {
      ids.push(byPart.id);
      return;
    }
    if (loose.length === 1) {
      ids.push(loose[0].id);
      return;
    }
    throw badRequest(`拆检清单里找不到「${text}」这项部位`);
  });
  return [...new Set(ids)];
}

async function saveTeardownItems(orderId, args, auth, services, ctx) {
  const resolved = resolveServices(services);
  const input = args || {};
  const payload = { items: [], removeIds: [] };
  const removeParts = Array.isArray(input.removeParts) ? input.removeParts : [];
  const viewBefore = await getView(orderId, auth, resolved);
  if (removeParts.length) {
    // 删除按部位名解析成清单 id，避免模型使用内部 id。
    removeParts.forEach((raw) => {
      const text = cleanText(raw, 120);
      const hit = (viewBefore.items || []).find((item) => item.id === text || item.part === text);
      if (!hit) throw badRequest(`拆检清单里找不到「${text}」这项部位`);
      payload.removeIds.push(hit.id);
    });
  }
  const existingIds = new Set((viewBefore.items || []).map((item) => item.id));
  const items = Array.isArray(input.items) ? input.items : [];
  if (!items.length && !payload.removeIds.length) throw badRequest('请说明要新增、修改还是移除哪项拆检部位');
  payload.items = items.map((entry) => {
    const part = cleanText(entry && entry.part, 80);
    const id = cleanText(entry && entry.id, 191);
    const isNew = !id || !existingIds.has(id);
    if (isNew && (!entry || !entry.nonTeardownBasis)) {
      throw badRequest('新增拆检部位必须先排除合理不拆检选项：请提供 nonTeardownBasis（具体未明疑点 doubt + 已做检查 inspectionItemId 引用或未做原因 reasonCode）', 'NON_TEARDOWN_BASIS_REQUIRED');
    }
    return {
      id,
      part,
      reason: cleanText(entry && entry.reason, 300),
      inspectTarget: cleanText(entry && entry.inspectTarget, 300),
      source: ['precheck', 'vehicle', 'manual'].includes(entry && entry.source) ? entry.source : 'manual',
      sourceItemName: cleanText(entry && entry.sourceItemName, 120),
      ...(entry && entry.nonTeardownBasis ? { nonTeardownBasis: entry.nonTeardownBasis } : {})
    };
  });
  const view = await resolved.teardown.saveItems(orderId, payload, auth, serviceOptions(resolved, ctx));
  const parts = payload.items.map((item) => item.part).filter(Boolean);
  const receipt = [
    parts.length ? `已登记拆检部位：${parts.join('、')}` : '',
    payload.removeIds.length ? `已移除 ${payload.removeIds.length} 项` : ''
  ].filter(Boolean).join('，');
  return {
    ok: true,
    receipt: `${receipt}；当前共 ${view.items.length} 个拆检部位`,
    data: viewSummary(view),
    cues: [
      { type: 'focus', stage: 'teardown', items: parts },
      { type: 'refresh', stage: 'teardown' }
    ]
  };
}

async function createTeardownAuthorization(orderId, args, auth, services, ctx) {
  const resolved = resolveServices(services);
  const input = args || {};
  const amount = centsFromYuan(input.amountYuan, '拆检费用');
  const feeTerms = cleanText(input.feeTerms, 80);
  const risks = cleanText(input.risks, 500);
  if (!feeTerms) throw badRequest('请填写拆检费用约定（免费拆检写“本次不收费”）');
  if (!risks) throw badRequest('请写明拆检可预见风险（没有可填“无”）');
  const confirmChannel = input.confirmChannel === 'staff_recorded' ? 'staff_recorded' : 'pending';
  const itemIds = Array.isArray(input.itemIds) && input.itemIds.length
    ? [...new Set(input.itemIds.map((id) => cleanText(id, 191)).filter(Boolean))]
    : await resolveItemIds(orderId, auth, resolved, { parts: input.parts });
  const view = await resolved.teardown.createAuthorization(orderId, {
    amount,
    feeTerms,
    risks,
    itemIds,
    confirmChannel
  }, auth, serviceOptions(resolved, ctx));
  const latest = (view.authorizations || [])[0] || null;
  const authorizationId = latest ? latest.id : '';
  const status = latest ? latest.status : (confirmChannel === 'staff_recorded' ? 'confirmed' : 'pending');
  let link = null;
  if (status === 'pending' && authorizationId) {
    const order = await loadOrderFor(orderId, auth, services);
    const reports = order.precheckReports || [];
    if (!reports.length) {
      try {
        await resolved.precheckReports.publish(orderId, auth);
      } catch (error) {
        // 预检报告未发布时仍返回授权，缺少报告会在页面上明确提示。
      }
    }
    const refreshed = await loadOrderFor(orderId, auth, services);
    const report = (refreshed.precheckReports || [])[0] || null;
    if (report) link = ownerLinkOf(refreshed, 'package', { authorizationId, reportId: report.id });
  }
  const receipt = status === 'pending'
    ? `拆检授权已发起（${itemIds.length ? `指定 ${itemIds.length} 个部位` : '清单内待授权部位'}，${amount === 0 ? '0 元免费' : `${yuanText(amount)} 元`}），等待车主通过专属链接确认`
    : `已按店员核对线下确认记录拆检授权（${amount === 0 ? '0 元免费' : `${yuanText(amount)} 元`}）`;
  return {
    ok: true,
    receipt,
    data: {
      authorizationId,
      status,
      amountYuan: Number(yuanText(amount)),
      ownerLink: link ? { scope: link.scope, path: link.path, expiresIn: link.expiresIn } : null,
      teardown: viewSummary(view)
    },
    cues: [
      { type: 'refresh', stage: 'teardown' },
      { type: status === 'pending' ? 'newAuthorization' : 'recordedAuthorization', stage: 'teardown' }
    ]
  };
}

async function saveTeardownResults(orderId, args, auth, services) {
  const resolved = resolveServices(services);
  const input = args || {};
  const entries = Array.isArray(input.items) ? input.items : [];
  if (!entries.length) throw badRequest('请说明要记录哪个部位的拆检结果');
  const view = await getView(orderId, auth, resolved);
  const items = (view.items || []);
  const payloadItems = entries.map((entry) => {
    const target = cleanText(entry && (entry.id || entry.part), 120);
    const hit = items.find((item) => item.id === target)
      || items.find((item) => item.part === target)
      || items.find((item) => item.part.includes(target) || target.includes(item.part));
    if (!hit) throw badRequest(`拆检清单里找不到「${target}」这项部位`);
    const photos = (Array.isArray(entry.photos) ? entry.photos : []).map((photo) => ({
      ...((photo && typeof photo === 'object' && photo.id) ? { id: cleanText(photo.id, 80) } : {}),
      url: validatePhotoUrl(typeof photo === 'string' ? photo : (photo && (photo.url || photo.photoUrl)), auth.storeId),
      caption: cleanText(photo && photo.caption, 500)
    }));
    return {
      id: hit.id,
      result: cleanText(entry.result, 20),
      finding: cleanText(entry.finding, 500),
      photos
    };
  });
  const result = await resolved.teardown.saveResults(orderId, { items: payloadItems }, auth, serviceOptions(resolved));
  const summary = payloadItems.map((item) => {
    const hit = items.find((row) => row.id === item.id);
    return `${hit ? hit.part : '部位'}：${item.result === 'normal' ? '未见异常' : item.result === 'abnormal' ? '异常' : '未拆检'}`;
  });
  return {
    ok: true,
    receipt: `已记录拆检结果（${summary.join('，')}）`,
    data: viewSummary(result),
    cues: [
      { type: 'fill', stage: 'teardown', items: payloadItems.map((item) => item.id) },
      { type: 'refresh', stage: 'teardown' }
    ]
  };
}

async function publishTeardownReport(orderId, auth, services) {
  const resolved = resolveServices(services);
  const view = await resolved.teardown.publishReport(orderId, auth, serviceOptions(resolved));
  const report = view && view.id ? { id: view.id, version: view.version } : null;
  const latest = (view.reports || [])[0] || report || null;
  const order = await loadOrderFor(orderId, auth, services);
  const link = latest ? ownerLinkOf(order, 'teardown', { reportId: latest.id }) : null;
  return {
    ok: true,
    receipt: `拆检报告已发布（第 ${latest ? latest.version : 1} 版）${link ? '，车主查看链接已生成，可复制路径发给车主' : '，但车主链接生成失败'}`,
    data: {
      reportId: latest ? latest.id : '',
      version: latest ? latest.version : 0,
      ownerLink: link ? { scope: link.scope, path: link.path, expiresIn: link.expiresIn } : null,
      teardown: viewSummary(view)
    },
    cues: [{ type: 'refresh', stage: 'teardown' }, { type: 'publishedReport', stage: 'teardown' }]
  };
}

module.exports = {
  readTeardownState,
  saveTeardownItems,
  createTeardownAuthorization,
  saveTeardownResults,
  publishTeardownReport
};
