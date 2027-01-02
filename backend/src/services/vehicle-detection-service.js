// AI 实时车辆检测（v2）：主模型生成 → 本地硬护栏 → 异模型交叉复核（可降级）→ 生成结果直接合入正式检查项（四分组）。
const crypto = require('crypto');
const prisma = require('../lib/prisma');
const config = require('../config');
const { HttpError, badRequest, conflict, notFound } = require('../lib/http-error');
const { inputHashOf } = require('./ai-judgment-service');
const orderService = require('./order-service');
const { recordAudit } = require('./audit-service');
const { buildGeneratorMessages, buildReviewerMessages } = require('./vehicle-detection-prompt');
const {
  VEHICLE_PRECHECK_SCHEMA_VERSION,
  VEHICLE_PLAN_SOURCE,
  VEHICLE_DEEP_GROUP_NAME,
  VEHICLE_SESSION_KIND,
  VEHICLE_PROMPT_VERSION,
  MAX_VEHICLE_ITEMS,
  MAX_CORE_ITEMS,
  VEHICLE_ANGLE_LABELS,
  normalizeVehicleFacts,
  normalizeFuelType,
  fuelTypeLabel,
  ringChecklistItems,
  guardVehicleItems,
  guardDeepSuggestions,
  applyReviewVerdicts,
  baselineItemsForFuel,
  mergeBaselineIntoItems,
  dedupeNameKey
} = require('../../../constants/vehicle-precheck');

const inFlight = new Map();

function dbOf(options) {
  return options.db || options.client || prisma;
}

function aiReady(ai) {
  return !!(ai && ai.enabled !== false && ai.baseUrl && ai.apiKey && ai.model);
}

// 只有真正配置了与主模型不同型号、不同通道的模型才称为交叉复核；绝不把同一模型跑两遍冒充互审。
function crossReviewModelOf(review, primary) {
  if (!aiReady(review)) return '';
  const reviewModel = String(review.model || '').trim();
  const primaryModel = String((primary && primary.model) || '').trim();
  if (!reviewModel || reviewModel === primaryModel) return '';
  const reviewEndpoint = `${String(review.baseUrl).trim()}|${reviewModel}`;
  const primaryEndpoint = `${String((primary && primary.baseUrl) || '').trim()}|${primaryModel}`;
  if (reviewEndpoint === primaryEndpoint) return '';
  return reviewModel;
}

function extractJsonObject(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  const text = String(raw || '').trim();
  if (!text) throw new Error('模型返回为空');
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : text;
  try {
    const parsed = JSON.parse(candidate);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch (_) {
    // 继续尝试首尾大括号截取
  }
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start >= 0 && end > start) {
    const parsed = JSON.parse(candidate.slice(start, end + 1));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  }
  throw new Error('模型未返回合法 JSON 对象');
}

async function requestModelJson(ai, messages, options = {}) {
  const fetchImpl = options.fetchImpl || fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs || 30000);
  // 关思考链按平台自适应：方舟(火山 volces)用 thinking:{type:'disabled'}，DashScope/千问用 enable_thinking:false。
  // 结构化 JSON 任务无需思考链；发错参数会导致方舟默认开启思考反而更慢。
  const arkChannel = /volces\.com/i.test(String(ai.baseUrl || ''));
  const disableThinking = arkChannel ? { thinking: { type: 'disabled' } } : { enable_thinking: false };
  try {
    const response = await fetchImpl(`${String(ai.baseUrl).replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ai.apiKey}`
      },
      body: JSON.stringify({
        model: ai.model,
        temperature: options.temperature === undefined ? 0.2 : options.temperature,
        ...disableThinking,
        max_tokens: options.maxTokens || 3000,
        response_format: { type: 'json_object' },
        messages
      }),
      signal: controller.signal
    });
    if (!response || !response.ok) {
      const status = response ? response.status : 0;
      throw new HttpError(502, `${options.label || 'AI 接口'}暂不可用（HTTP ${status}）`, 'VEHICLE_DETECTION_UPSTREAM');
    }
    const body = await response.json();
    const content = body && body.choices && body.choices[0] && body.choices[0].message
      ? body.choices[0].message.content
      : '';
    try {
      return extractJsonObject(content);
    } catch (parseError) {
      throw new HttpError(502, `${options.label || 'AI 接口'}返回格式异常`, 'VEHICLE_DETECTION_BAD_JSON');
    }
  } catch (error) {
    if (error instanceof HttpError) throw error;
    if (error && error.name === 'AbortError') {
      throw new HttpError(504, `${options.label || 'AI 接口'}超时`, 'VEHICLE_DETECTION_TIMEOUT');
    }
    throw new HttpError(502, `${options.label || 'AI 接口'}暂不可用`, 'VEHICLE_DETECTION_UPSTREAM');
  } finally {
    clearTimeout(timer);
  }
}

function mergeDefinedFacts(base, override) {
  const next = { ...base };
  const source = override && typeof override === 'object' ? override : {};
  Object.keys(source).forEach((key) => {
    const value = source[key];
    if (value === undefined || value === null) return;
    if (value === '' && !['demand', 'symptomCondition'].includes(key)) return;
    next[key] = value;
  });
  return next;
}

function dbFactsOf(order) {
  const vehicle = order.vehicle || {};
  return {
    plate: order.plateNumber || '',
    vin: vehicle.vin || order.vin || '',
    brand: vehicle.brand || '',
    model: vehicle.model || '',
    modelYear: vehicle.modelYear || '',
    engineModel: vehicle.engineModel || '',
    chassisCode: vehicle.chassisCode || '',
    displacement: vehicle.displacement || '',
    gearbox: vehicle.gearbox || '',
    fuelType: vehicle.fuelType || 'unknown',
    mileage: order.intakeMileage || null,
    fuelLevel: order.fuelLevel || '',
    demand: order.ownerRequest || '',
    symptomCondition: order.symptomCondition || ''
  };
}

function cleanText(value, max) {
  return String(value === undefined || value === null ? '' : value).trim().slice(0, max);
}

function orderItemsOf(order) {
  return Array.isArray(order.inspectionItems) ? order.inspectionItems : [];
}

// 正式项是否已有真实结论：前端未举升时会把 result 存成 'unchecked'，与空串同义，不能当成“已做过”。
function hasRealVehicleResult(row) {
  return !!(row && row.result && row.result !== 'unchecked');
}

// 店员在正式清单删掉的项名（排除名单）：规范化去重，最多 60 个。
function normalizeExcludedNames(list) {
  const seen = new Set();
  const out = [];
  (Array.isArray(list) ? list : []).forEach((raw) => {
    const name = cleanText(raw, 60);
    const key = dedupeNameKey(name);
    if (!name || !key || seen.has(key)) return;
    seen.add(key);
    out.push(name);
  });
  return out.slice(0, 60);
}

function mergeExcludedNames(...lists) {
  return normalizeExcludedNames([].concat(...lists.map((list) => (Array.isArray(list) ? list : []))));
}

// 生成结果直写正式检查项（已用户确认的合并规则）：
// 1) 已有真实结论的项原样保留，不被新结果覆盖、改名、改核心或删除；
// 2) 无结论的旧 AI 项以新结果为准（仍出现则更新编排字段，未出现且属于上一轮 AI 生成的清理掉）；
// 3) 店员手动添加的项（其他发现 / 免费做深度诊断）不清理；
// 4) 已被排除名单过滤掉的项不会重新创建。
async function syncGeneratedVehicleItems(tx, orderId, order, finalItems, prevGeneratedKeys) {
  const existingRows = orderItemsOf(order);
  const usedExistingIds = new Set();
  const savedItems = [];
  for (let i = 0; i < finalItems.length; i += 1) {
    const item = finalItems[i];
    const existing = existingRows.find((row) => !usedExistingIds.has(row.id)
        && row.planSource === VEHICLE_PLAN_SOURCE && row.checklistKey && row.checklistKey === item.key)
      || existingRows.find((row) => !usedExistingIds.has(row.id)
        && row.planSource === VEHICLE_PLAN_SOURCE && row.name === item.name)
      || null;
    if (existing) usedExistingIds.add(existing.id);
    if (existing && hasRealVehicleResult(existing)) {
      // 已有结论：原样跳过，保留店员填写的结果、说明、部位、处理结论、照片绑定与必查标记。
      savedItems.push(existing);
      continue;
    }
    const baseData = {
      name: item.name,
      groupName: item.groupName,
      checklistKey: (existing && existing.checklistKey) || item.key,
      planSource: VEHICLE_PLAN_SOURCE,
      planRequired: !!item.core,
      planMethod: item.method,
      planGuide: item.guideText || '',
      planReason: item.reason || item.purpose || ''
    };
    let savedRow;
    if (existing) {
      const updated = await tx.inspectionItem.update({ where: { id: existing.id }, data: baseData });
      savedRow = { ...existing, ...baseData, ...(updated && typeof updated === 'object' ? updated : {}), id: existing.id };
    } else {
      const createData = {
        ...baseData,
        orderId,
        result: '',
        handling: '',
        state: '',
        disposition: '',
        note: null,
        bodyPart: item.part || '',
        sortOrder: 200 + i
      };
      const created = await tx.inspectionItem.create({ data: createData });
      savedRow = { ...createData, ...(created && typeof created === 'object' ? created : {}), id: (created && created.id) || `new_${i}` };
    }
    savedItems.push(savedRow);
  }

  const keptIds = new Set(savedItems.map((row) => row.id).filter(Boolean));
  const staleBlankRows = existingRows.filter((row) => {
    if (row.planSource !== VEHICLE_PLAN_SOURCE) return false;
    if (keptIds.has(row.id) || hasRealVehicleResult(row)) return false;
    // 只清理上一轮 AI 生成过的项：店员手动追加的「其他发现 / 免费深度诊断」不在上一轮会话 items 里，必须保留。
    if (prevGeneratedKeys && prevGeneratedKeys.size > 0) return prevGeneratedKeys.has(row.checklistKey);
    return true;
  });
  const deleteIds = staleBlankRows.map((row) => row.id).filter(Boolean);
  if (deleteIds.length && typeof tx.inspectionItem.deleteMany === 'function') {
    await tx.inspectionItem.deleteMany({ where: { orderId, id: { in: deleteIds } } });
  }
  return { savedItems, deletedCount: deleteIds.length };
}

function sessionViewOf(row, orderItems = [], extra = {}) {
  if (!row) return null;
  const payload = row.payload && typeof row.payload === 'object' ? row.payload : {};
  const formalItems = Array.isArray(orderItems) ? orderItems : [];
  const items = (Array.isArray(payload.items) ? payload.items : []).map((item) => {
    const matched = formalItems.find((it) => item.key && it.checklistKey === item.key)
      || formalItems.find((it) => it.planSource === VEHICLE_PLAN_SOURCE && it.name === item.name)
      || null;
    return {
      ...item,
      angle: item.angle || 'safety',
      angleLabel: item.angleLabel || VEHICLE_ANGLE_LABELS[item.angle] || VEHICLE_ANGLE_LABELS.safety,
      planGuide: item.guideText || item.planGuide || '',
      planReason: item.reason || item.planReason || '',
      planRequired: item.core !== undefined ? !!item.core : !!item.planRequired,
      itemId: matched ? matched.id || '' : '',
      result: matched ? matched.result || '' : '',
      handling: matched ? matched.handling || '' : ''
    };
  });
  return {
    id: row.id,
    status: row.status || 'pending',
    inputHash: row.inputHash || '',
    model: row.model || '',
    promptVersion: payload.promptVersion || '',
    createdAt: row.createdAt || null,
    decidedAt: row.decidedAt || null,
    decisionNote: row.decisionNote || '',
    summary: payload.summary || '',
    mode: payload.mode === 'maintenance' ? 'maintenance' : 'fault',
    analysis: cleanText(payload.analysis, 800),
    deepSuggestions: Array.isArray(payload.deepSuggestions) ? payload.deepSuggestions.slice(0, 4) : [],
    excludedNames: normalizeExcludedNames(payload.excludedNames),
    facts: payload.facts || {},
    manualFocus: payload.manualFocus || '',
    items,
    review: payload.review || { status: 'unknown', applied: false, label: '未复核' },
    dropped: Array.isArray(payload.dropped) ? payload.dropped.slice(0, 40) : [],
    droppedCount: Number(payload.droppedCount) || 0,
    cached: !!extra.cached
  };
}

async function loadOrderForService(orderId, storeId, db, options = {}) {
  if (typeof options.loadOrder === 'function') return options.loadOrder(orderId, storeId, db);
  return orderService.loadOrder(orderId, storeId, db);
}

async function latestSessionOf(db, orderId) {
  return db.aiJudgment.findFirst({
    where: { orderId, stage: 'precheck', kind: VEHICLE_SESSION_KIND },
    orderBy: { createdAt: 'desc' }
  });
}

async function recordAuditSafe(db, auth, orderId, action, text) {
  if (!db || !db.auditTrail || typeof db.auditTrail.create !== 'function') return null;
  try {
    return await recordAudit(db, { auth, orderId, action, text });
  } catch (_) {
    // 会话已落库或采用已提交，审计写入异常不能反过来把业务结果打挂。
    return null;
  }
}

async function getVehicleDetection(orderId, auth, options = {}) {
  const db = dbOf(options);
  const order = await loadOrderForService(orderId, auth.storeId, db, options);
  const row = await latestSessionOf(db, orderId);
  return { session: sessionViewOf(row, orderItemsOf(order)) };
}

async function generateVehicleDetection(orderId, payload = {}, auth, options = {}) {
  const db = dbOf(options);
  const order = await loadOrderForService(orderId, auth.storeId, db, options);
  assertCanAdopt(order);
  const primary = options.primaryConfig || options.aiConfig || config.vehicleDetectionAi;
  const review = options.reviewConfig || config.vehicleDetectionReviewAi;
  if (!aiReady(primary)) {
    throw new HttpError(503, 'AI 车辆检测尚未配置主模型接口，可手动添加检查项', 'VEHICLE_DETECTION_AI_NOT_CONFIGURED');
  }
  const manualFocus = cleanText(payload.manualFocus, 200);
  const facts = normalizeVehicleFacts(mergeDefinedFacts(dbFactsOf(order), payload.facts || {}));
  if (!facts.brand && !facts.model && !facts.vin) {
    throw badRequest('请先填写品牌车型或车架号，再生成车辆检测清单');
  }
  const reviewModel = crossReviewModelOf(review, primary);
  const force = payload.force === true;
  const inputHash = inputHashOf({
    promptVersion: VEHICLE_PROMPT_VERSION,
    model: String(primary.model),
    reviewModel,
    facts,
    manualFocus
  });

  const latestBefore = await latestSessionOf(db, orderId);
  if (!force) {
    if (latestBefore && latestBefore.inputHash === inputHash && latestBefore.payload && latestBefore.payload.promptVersion === VEHICLE_PROMPT_VERSION) {
      return sessionViewOf(latestBefore, orderItemsOf(order), { cached: true });
    }
  }
  // 门店删掉的项不再加回：本次上送 + 最近一次会话已存的排除名单合并（仅本次工单内生效）。
  const excludedNames = mergeExcludedNames(
    latestBefore && latestBefore.payload ? latestBefore.payload.excludedNames : [],
    payload.excludedNames
  );
  const prevGeneratedKeys = new Set(
    (latestBefore && latestBefore.payload && Array.isArray(latestBefore.payload.items) ? latestBefore.payload.items : [])
      .map((item) => item && item.key)
      .filter(Boolean)
  );
  const excludedKeySet = new Set(excludedNames.map(dedupeNameKey).filter(Boolean));

  const flightKey = `${orderId}:${inputHash}:${force ? 'force' : 'auto'}`;
  if (inFlight.has(flightKey)) return inFlight.get(flightKey);

  const task = (async () => {
    // 重新检查一次缓存，避免并发等待期间已落库又重复调用模型。
    if (!force) {
      const latestAgain = await latestSessionOf(db, orderId);
      if (latestAgain && latestAgain.inputHash === inputHash
        && latestAgain.payload && latestAgain.payload.promptVersion === VEHICLE_PROMPT_VERSION) {
        return sessionViewOf(latestAgain, orderItemsOf(order), { cached: true });
      }
    }

    const existingResults = orderItemsOf(order)
      .filter((item) => item.result && item.result !== 'unchecked')
      .slice(0, 60)
      .map((item) => `${item.name}:${item.result}${item.note ? `(${cleanText(item.note, 30)})` : ''}`);

    const fetchImpl = options.fetchImpl;
    // 生成段三级容灾：主模型 → 同平台备模型（单模型故障）→ 跨平台 DashScope（主平台整体故障）。
    // 5xx/超时/网络错/非法 JSON 均触发下一级；任一级成功即用，并记录实际生效模型与兜底级别。
    const genCandidates = [primary].concat(options.fallbackConfigs || config.vehicleDetectionFallbacks || []).filter(aiReady);
    const genMessages = buildGeneratorMessages({ facts, manualFocus, existingResults });
    let generated = null;
    let genConfig = primary;
    let genLevel = 0;
    let genError = null;
    for (let i = 0; i < genCandidates.length; i += 1) {
      const cand = genCandidates[i];
      try {
        generated = await requestModelJson(cand, genMessages, {
          fetchImpl,
          timeoutMs: cand.timeoutMs || 30000,
          maxTokens: cand.maxTokens || 3600,
          label: i === 0 ? 'AI 车辆检测生成' : `AI 车辆检测生成（兜底${i}）`
        });
        genConfig = cand;
        genLevel = i;
        genError = null;
        break;
      } catch (err) {
        genError = err;
      }
    }
    if (!generated) {
      throw genError || new HttpError(503, 'AI 车辆检测所有通道暂不可用，可手动添加检查项', 'VEHICLE_DETECTION_ALL_CHANNELS_DOWN');
    }
    // 能源类型不强制店员手填：VIN 未给出时由主模型按车型/发动机推断，白名单校验通过后先回写本次 facts 再跑能源护栏与复核。
    if (facts.fuelType === 'unknown' && generated && generated.fuelType) {
      const inferredFuel = normalizeFuelType(generated.fuelType);
      if (inferredFuel && inferredFuel !== 'unknown') {
        facts.fuelType = inferredFuel;
        facts.fuelTypeLabel = fuelTypeLabel(inferredFuel);
      }
    }
    const rawItems = Array.isArray(generated.items) ? generated.items : [];
    // 重新分析按整单出结果：只排除环检固定项与门店手动添加的非 AI 正式项，
    // 上一轮 AI 生成的正式项不再整批排除（由落库合并规则保留已录结论/更新未做项）。
    const ringNames = ringChecklistItems().map((item) => item.name);
    const allFormalNames = orderItemsOf(order).map((item) => cleanText(item.name, 60)).filter(Boolean);
    const manualFormalNames = orderItemsOf(order)
      .filter((item) => item.planSource !== VEHICLE_PLAN_SOURCE)
      .map((item) => cleanText(item.name, 60))
      .filter(Boolean);
    const mode = generated.mode === 'maintenance' ? 'maintenance' : 'fault';
    // 只有保养单才并入全量固定安全基线；故障单只查症状相关部位（AI 直接给出，不并入基线）。
    // 基线由系统合并，AI 只出增补项：与基线同名的候选先被护栏剔除，避免重复。
    const baselineNames = mode === 'maintenance' ? baselineItemsForFuel(facts.fuelType).map((item) => item.name) : [];
    const guarded = guardVehicleItems(rawItems, { fuelType: facts.fuelType, existingNames: ringNames.concat(baselineNames, manualFormalNames) });
    if (!guarded.items.length) {
      throw new HttpError(502, 'AI 候选清单经安全规则检查后为空（可能含拆件或车型不符项），请重新生成', 'VEHICLE_DETECTION_ALL_DROPPED');
    }
    const deepGuarded = guardDeepSuggestions(generated.deepSuggestions, {
      fuelType: facts.fuelType,
      existingNames: ringNames.concat(allFormalNames).concat(guarded.items.map((i) => i.name))
    });
    const analysis = cleanText(generated.analysis, 800) || cleanText(generated.summary, 80);

    // 复核段容灾：主复核 → 跨平台备复核（均须与实际生成模型不同型号才称交叉复核）→ 全失败降级本地硬护栏。
    const reviewCandidates = [review]
      .concat(options.reviewFallbackConfigs || config.vehicleDetectionReviewFallbacks || [])
      .filter((rc) => crossReviewModelOf(rc, genConfig));
    const reviewMeta = {
      attempted: reviewCandidates.length > 0,
      applied: false,
      status: reviewCandidates.length ? 'pending' : 'skipped',
      mode: reviewCandidates.length ? 'cross_model' : 'local_guard_only',
      model: '',
      primaryModel: String(genConfig.model || ''),
      reviewDroppedCount: 0,
      guardDroppedCount: guarded.dropped.length,
      label: reviewCandidates.length
        ? '异模型交叉复核中'
        : '无可用异模型复核通道，当前为生成模型 + 本地规则护栏'
    };

    let finalItems = guarded.items;
    let reviewDropped = [];
    let afterReviewDropped = [];
    let reviewLevel = -1;
    let reviewError = null;
    for (let i = 0; i < reviewCandidates.length; i += 1) {
      const rc = reviewCandidates[i];
      const rcModel = crossReviewModelOf(rc, genConfig);
      try {
        const reviewRaw = await requestModelJson(rc, buildReviewerMessages({ facts, mode, analysis, candidates: guarded.items }), {
          fetchImpl,
          timeoutMs: rc.timeoutMs || 20000,
          maxTokens: Math.max(Number(rc.maxTokens) || 0, 1800),
          temperature: 0,
          label: i === 0 ? '交叉复核模型' : `交叉复核模型（兜底${i}）`
        });
        if (!reviewRaw || !Array.isArray(reviewRaw.verdicts)) {
          throw new Error('复核模型未返回 verdicts 数组');
        }
        const merged = applyReviewVerdicts(guarded.items, reviewRaw, { fuelType: facts.fuelType });
        finalItems = merged.items;
        reviewDropped = merged.reviewDropped;
        afterReviewDropped = merged.droppedAfterReview;
        reviewMeta.applied = true;
        reviewMeta.status = 'passed';
        reviewMeta.model = rcModel;
        reviewMeta.reviewDroppedCount = reviewDropped.length;
        reviewMeta.label = `异模型交叉复核已完成（${rcModel}${i > 0 ? `，兜底${i}` : ''}）`;
        reviewLevel = i;
        reviewError = null;
        break;
      } catch (err) {
        // 复核超时/接口异常时尝试下一级备复核；绝不拿生成模型重跑冒充复核。
        reviewError = err;
      }
    }
    if (reviewMeta.attempted && !reviewMeta.applied) {
      reviewMeta.status = 'degraded';
      reviewMeta.label = `异模型复核未完成（${cleanText(reviewError && reviewError.message, 50) || '超时或异常'}），已降级为生成模型 + 本地规则护栏`;
    }

    // 固定安全基线合并：仅保养单（mode=maintenance）并入全量基线，排在前面、key 稳定；
    // 故障单（mode=fault）只保留症状相关检查项，不并入基线，避免「换个症状也全车大检」。
    if (mode === 'maintenance') {
      finalItems = mergeBaselineIntoItems(finalItems, facts.fuelType);
    }
    // 门店已删除的项（排除名单）不再推荐回来。
    if (excludedKeySet.size) {
      finalItems = finalItems.filter((item) => !excludedKeySet.has(dedupeNameKey(item.name)));
    }
    if (!finalItems.length) {
      throw new HttpError(502, '本车检查项均已被门店移除，可手动添加或重新生成', 'VEHICLE_DETECTION_ALL_EXCLUDED');
    }
    const baselineAdded = finalItems.filter((item) => item.baseline === true).length;
    const coreCount = finalItems.filter((item) => item.core).length;

    const summary = cleanText(generated.summary, 80) || `${facts.fuelTypeLabel}·按本车特征生成`;
    const now = new Date();
    const decisionNote = `AI 分析完成，直接写入正式清单 ${finalItems.length} 项（必检核心 ${coreCount} 项）`;
    const rowData = {
      orderId,
      stage: 'precheck',
      kind: VEHICLE_SESSION_KIND,
      targetKey: `s_${crypto.randomUUID().replace(/-/g, '').slice(0, 22)}`,
      inputHash,
      payload: {
        promptVersion: VEHICLE_PROMPT_VERSION,
        facts,
        manualFocus,
        summary,
        mode,
        analysis,
        deepSuggestions: deepGuarded.items,
        excludedNames,
        items: finalItems.map((item) => ({
          ...item,
          planGuide: item.guideText || item.planGuide,
          planReason: item.reason || item.planReason || item.purpose
        })),
        adoptedKeys: finalItems.map((item) => item.key),
        adoptedCount: finalItems.length,
        autoAdopted: true,
        decidedAt: now.toISOString(),
        review: reviewMeta,
        fallback: {
          genLevel,
          genModel: String(genConfig.model || ''),
          reviewLevel,
          reviewModel: reviewMeta.model || ''
        },
        dropped: guarded.dropped.concat(afterReviewDropped).slice(0, 40),
        reviewDropped,
        droppedCount: guarded.dropped.length + afterReviewDropped.length + reviewDropped.length
      },
      reason: summary.slice(0, 500),
      confidence: 'medium',
      status: 'accepted',
      decidedById: auth.employeeId || '',
      decidedByName: auth.actorName || '',
      decidedAt: now,
      decisionNote,
      model: String(genConfig.model || '').slice(0, 120)
    };

    const writeAll = async (tx) => {
      const created = await tx.aiJudgment.create({ data: rowData });
      const syncResult = await syncGeneratedVehicleItems(tx, orderId, order, finalItems, prevGeneratedKeys);
      // 新会话直接写入正式清单后，把同车仍 pending 的旧会话标为 superseded，避免页面临时缓存误用旧会话。
      if (tx.aiJudgment && typeof tx.aiJudgment.updateMany === 'function') {
        await tx.aiJudgment.updateMany({
          where: { orderId, stage: 'precheck', kind: VEHICLE_SESSION_KIND, status: 'pending', id: { not: created.id } },
          data: { status: 'superseded', decisionNote: '已被更新一次生成替代' }
        });
      }
      if (order.vehicleId && facts.fuelType && facts.fuelType !== 'unknown' && tx.vehicle && typeof tx.vehicle.update === 'function') {
        await tx.vehicle.update({ where: { id: order.vehicleId }, data: { fuelType: facts.fuelType } });
      }
      await recordAuditSafe(tx, auth, orderId, 'precheck.vehicle_detection_generated',
        `AI 生成并直接写入正式车辆检查项 ${finalItems.length} 项（固定基线 ${baselineAdded} 项 + AI 增补 ${finalItems.length - baselineAdded} 项，核心 ${coreCount} 项），清理未做旧 AI 项 ${syncResult.deletedCount} 项；${reviewMeta.label}`);
      return { created, syncResult };
    };
    const written = typeof db.$transaction === 'function' ? await db.$transaction(writeAll) : await writeAll(db);
    let row = { ...written.created, payload: rowData.payload, model: rowData.model, status: rowData.status, inputHash: rowData.inputHash, decisionNote: rowData.decisionNote, decidedAt: rowData.decidedAt };
    const freshOrder = await loadOrderForService(orderId, auth.storeId, db, options).catch(() => null);
    return sessionViewOf(row, freshOrder ? orderItemsOf(freshOrder) : written.syncResult.savedItems, { cached: false });
  })();

  inFlight.set(flightKey, task);
  try {
    return await task;
  } finally {
    inFlight.delete(flightKey);
  }
}

function assertCanAdopt(order) {
  if (order.cancelledAt) throw conflict('工单已取消，不能再调整车辆检测清单');
  if (order.deliveredAt) throw conflict('车辆已交车，不能再修改预检清单');
  if (order.precheckCompletedAt) throw conflict('预检已完成，请先重置预检后再调整检测清单');
  if (order.intakeLocked) throw conflict('正式报价已发出，接车信息已锁定，不能重排预检清单');
}

// 店员在正式清单删掉 AI/基线项时，把名称并入最近一次会话的排除名单，重新分析不再加回（跨设备生效）。
async function excludeVehicleDetectionItems(orderId, payload, auth, options = {}) {
  const db = dbOf(options);
  const names = normalizeExcludedNames(payload && payload.names);
  if (!names.length) throw badRequest('缺少要排除的检查项名称');
  await loadOrderForService(orderId, auth.storeId, db, options);
  const latest = await latestSessionOf(db, orderId);
  if (!latest) return { excludedNames: names };
  const latestPayload = latest.payload && typeof latest.payload === 'object' ? latest.payload : {};
  const merged = mergeExcludedNames(latestPayload.excludedNames, names);
  if (db.aiJudgment && typeof db.aiJudgment.update === 'function') {
    await db.aiJudgment.update({
      where: { id: latest.id },
      data: { payload: { ...latestPayload, excludedNames: merged } }
    });
  }
  return { excludedNames: merged };
}

async function adoptVehicleDetection(orderId, payload, auth, options = {}) {
  const db = dbOf(options);
  const sessionId = cleanText(payload && payload.sessionId, 80);
  if (!sessionId) throw badRequest('缺少检测会话 sessionId');

  const run = async (tx) => {
    const order = await loadOrderForService(orderId, auth.storeId, tx, options);
    assertCanAdopt(order);
    const session = await tx.aiJudgment.findFirst({
      where: { id: sessionId, orderId, stage: 'precheck', kind: VEHICLE_SESSION_KIND }
    });
    if (!session) throw notFound('检测清单会话不存在');
    if (session.status === 'rejected') throw conflict('该候选清单已否决，请重新生成后再采用');
    if (session.status === 'superseded') throw conflict('该候选清单已被更新一次生成替代，请采用最新清单');

    const sessionItems = session.payload && Array.isArray(session.payload.items) ? session.payload.items : [];
    const byKey = new Map(sessionItems.map((item) => [item.key, item]));
    const byName = new Map(sessionItems.map((item) => [item.name, item]));

    let chosen;
    if (Array.isArray(payload.items)) {
      chosen = [];
      const seen = new Set();
      for (const reqItem of payload.items) {
        const found = byKey.get(reqItem && reqItem.key) || byName.get(reqItem && reqItem.name);
        if (!found || seen.has(found.key)) continue;
        seen.add(found.key);
        chosen.push(found);
      }
    } else {
      chosen = sessionItems.slice();
    }

    // 非拆件免费深度诊断建议：仅允许从本会话 payload.deepSuggestions 按名称挑选，强制作为必检普通检查项落库。
    const deepList = session.payload && Array.isArray(session.payload.deepSuggestions) ? session.payload.deepSuggestions : [];
    const deepNameSet = new Set((Array.isArray(payload.deepNames) ? payload.deepNames : []).map((n) => String(n || '').trim()).filter(Boolean));
    const chosenDeep = deepList
      .filter((entry) => entry && deepNameSet.has(String(entry.name || '').trim()))
      .map((entry) => ({
        ...entry,
        group: entry.method === 'lift' ? 'lift' : (entry.method === 'road' ? 'road' : (entry.group || 'cabin')),
        core: true,
        angle: 'safety',
        confidence: 'high'
      }))
      .filter((entry) => !chosen.some((c) => c.name === entry.name));

    const facts = normalizeVehicleFacts(mergeDefinedFacts(session.payload.facts || {}, payload.facts || {}));
    const coreKeySet = Array.isArray(payload.coreKeys) ? new Set(payload.coreKeys.map((k) => String(k))) : null;
    const withCore = chosen.map((item) => ({
      ...item,
      // 固定基线只是默认勾选与默认核心标记，采用时核心与否一律按店员本次勾选（举升项仍强制非核心）。
      core: coreKeySet ? coreKeySet.has(item.key) && item.method !== 'lift' : (item.core && item.method !== 'lift')
    })).concat(chosenDeep);
    // 采用前在服务端再跑一次完整硬护栏，防绕过；强制保留原会话 key 以便页面定位。
    const guarded = guardVehicleItems(withCore, { fuelType: facts.fuelType, existingNames: ringChecklistItems().map((i) => i.name) });
    const originalByName = new Map(withCore.map((item) => [item.name, item]));
    const adoptedCandidates = [];
    const seenAdoptKey = new Set();
    const deepKeySet = new Set(chosenDeep.map((d) => d.key));
    for (const item of guarded.items) {
      // guard 重新计算的 key 与 seed 相同时直接对应原会话项；找不到则按同名项回填原会话 key。
      const matchedOriginal = withCore.find((orig) => orig.key === item.key || (orig.name === item.name && !seenAdoptKey.has(orig.key)))
        || originalByName.get(item.name);
      const stableKey = (matchedOriginal && matchedOriginal.key) || item.key;
      if (seenAdoptKey.has(stableKey)) continue;
      seenAdoptKey.add(stableKey);
      const isDeep = deepKeySet.has(stableKey) || chosenDeep.some((d) => d.name === item.name);
      adoptedCandidates.push({
        ...item,
        key: stableKey,
        // 深度诊断项单独标记，页面统一放整个检查列表最下方分组。
        groupName: isDeep ? VEHICLE_DEEP_GROUP_NAME : item.groupName,
        core: item.method !== 'lift' && (isDeep || (item.core && (coreKeySet ? coreKeySet.has(stableKey) : true)))
      });
    }
    // 没有匹配到任何可落库项（如入参 key/name 与会话对不上、深度建议名不匹配）必须报错，
    // 绝不能拿空数组覆盖会话 payload.items 或清空已有 AI 行。
    if (!adoptedCandidates.length) {
      throw badRequest('没有匹配到可采用的检查项，请重新生成或重试');
    }

    const existingRows = orderItemsOf(order);
    const usedExistingIds = new Set();
    const now = new Date();
    const savedItems = [];
    for (let i = 0; i < adoptedCandidates.length; i += 1) {
      const item = adoptedCandidates[i];
      const existing = existingRows.find((row) => !usedExistingIds.has(row.id) && row.checklistKey && row.checklistKey === item.key)
        || existingRows.find((row) => !usedExistingIds.has(row.id) && row.name === item.name)
        || null;
      if (existing) usedExistingIds.add(existing.id);
      const baseData = {
        name: item.name,
        groupName: item.groupName,
        checklistKey: (existing && existing.checklistKey) || item.key,
        planSource: VEHICLE_PLAN_SOURCE,
        planRequired: !!item.core,
        planMethod: item.method,
        planGuide: item.guideText || '',
        planReason: item.reason || item.purpose || ''
      };
      let savedRow;
      if (existing) {
        // 只更新清单编排字段，保留店员已录的 result/handling/bodyPart/note/photoId/ownerAdvice 与照片绑定。
        savedRow = await tx.inspectionItem.update({ where: { id: existing.id }, data: baseData });
        savedRow = { ...existing, ...baseData, id: existing.id };
      } else {
        const createData = {
          ...baseData,
          orderId,
          result: '',
          handling: '',
          state: '',
          disposition: '',
          note: null,
          bodyPart: item.part || '',
          sortOrder: 200 + i
        };
        savedRow = await tx.inspectionItem.create({ data: createData });
        savedRow = { ...createData, ...savedRow, id: (savedRow && savedRow.id) || `new_${i}` };
      }
      savedItems.push(savedRow);
    }

    // 只清理“上一轮 AI 生成且本次未再采用、且未记录任何结果”的行；已有结果的旧 AI 行转为普通清单外项保留证据。
    // 注意：前端未举升的项会把 result 存成 'unchecked'，与空串同义，不能当成“已做过”。
    const hasRealResult = (row) => !!(row && row.result && row.result !== 'unchecked');
    const appendOnly = payload.appendOnly === true;
    const adoptedIds = new Set(savedItems.map((row) => row.id).filter(Boolean));
    const adoptedNames = new Set(adoptedCandidates.map((item) => item.name));
    const oldAiRows = appendOnly ? [] : existingRows.filter((row) => row.planSource === VEHICLE_PLAN_SOURCE
      && !adoptedIds.has(row.id) && !adoptedNames.has(row.name));
    const deleteIds = oldAiRows.filter((row) => !hasRealResult(row)).map((row) => row.id).filter(Boolean);
    if (deleteIds.length && typeof tx.inspectionItem.deleteMany === 'function') {
      await tx.inspectionItem.deleteMany({ where: { orderId, id: { in: deleteIds } } });
    }
    for (const row of oldAiRows.filter((entry) => hasRealResult(entry))) {
      await tx.inspectionItem.update({
        where: { id: row.id },
        data: { planSource: '' }
      });
    }

    if (order.vehicleId && facts.fuelType && facts.fuelType !== 'unknown' && tx.vehicle && typeof tx.vehicle.update === 'function') {
      await tx.vehicle.update({ where: { id: order.vehicleId }, data: { fuelType: facts.fuelType } });
    }

    const coreCount = adoptedCandidates.filter((item) => item.core).length;
    const decisionNote = `采用 ${adoptedCandidates.length} 项（必检核心 ${coreCount} 项）`;
    const nextItemsPayload = appendOnly
      ? sessionItems.concat(adoptedCandidates.filter((c) => !sessionItems.some((s) => s.name === c.name || s.key === c.key)))
      : adoptedCandidates;
    const nextPayload = {
      ...session.payload,
      items: nextItemsPayload.map((item) => ({
        ...item,
        planGuide: item.guideText || item.planGuide,
        planReason: item.reason || item.planReason || item.purpose
      })),
      adoptedKeys: appendOnly
        ? Array.from(new Set((session.payload.adoptedKeys || []).concat(adoptedCandidates.map((item) => item.key))))
        : adoptedCandidates.map((item) => item.key),
      adoptedCount: appendOnly ? (Number(session.payload.adoptedCount) || 0) + adoptedCandidates.length : adoptedCandidates.length,
      decidedAt: now.toISOString()
    };
    const updatedRow = await tx.aiJudgment.update({
      where: { id: session.id },
      data: {
        status: 'accepted',
        decidedById: auth.employeeId || '',
        decidedByName: auth.actorName || '',
        decidedAt: now,
        decisionNote,
        payload: nextPayload
      }
    });
    await recordAuditSafe(tx, auth, orderId, 'precheck.vehicle_detection_adopted',
      `店员采用 AI 车辆检测清单：写入/更新 ${adoptedCandidates.length} 项（必检核心 ${coreCount} 项），清理未做旧候选 ${deleteIds.length} 项`);

    return {
      updatedRow: updatedRow || { ...session, status: 'accepted', decisionNote: decisionNote, payload: nextPayload, decidedAt: now },
      adoptedCandidates,
      deletedCount: deleteIds.length
    };
  };

  const result = typeof db.$transaction === 'function' ? await db.$transaction(run) : await run(db);
  // 重读订单以拿到准确 InspectionItem.id 与图片关联给页面合并显示。
  const freshOrder = await loadOrderForService(orderId, auth.storeId, db, options).catch(() => null);
  const sessionView = sessionViewOf(result.updatedRow, freshOrder ? orderItemsOf(freshOrder) : result.adoptedCandidates, { cached: false });
  return { session: sessionView, adoptedCount: result.adoptedCandidates.length, deletedCount: result.deletedCount };
}

async function rejectVehicleDetection(orderId, payload, auth, options = {}) {
  const db = dbOf(options);
  const sessionId = cleanText(payload && payload.sessionId, 80);
  if (!sessionId) throw badRequest('缺少检测会话 sessionId');
  const session = await db.aiJudgment.findFirst({
    where: { id: sessionId, orderId, stage: 'precheck', kind: VEHICLE_SESSION_KIND }
  });
  if (!session) throw notFound('检测清单会话不存在');
  if (session.status === 'accepted') throw conflict('该清单已采用落库，请直接修改检查项或重新生成新清单，不能用否决撤回正式项');
  const updated = await db.aiJudgment.update({
    where: { id: session.id },
    data: {
      status: 'rejected',
      decidedById: auth.employeeId || '',
      decidedByName: auth.actorName || '',
      decidedAt: new Date(),
      decisionNote: cleanText(payload.reason || '店员不采用本批候选', 200)
    }
  });
  await recordAuditSafe(db, auth, orderId, 'precheck.vehicle_detection_rejected', `店员否决 AI 车辆检测候选（会话 ${sessionId}）`);
  const order = await loadOrderForService(orderId, auth.storeId, db, options);
  return sessionViewOf(updated, orderItemsOf(order));
}

module.exports = {
  getVehicleDetection,
  generateVehicleDetection,
  adoptVehicleDetection,
  rejectVehicleDetection,
  excludeVehicleDetectionItems,
  normalizeExcludedNames,
  crossReviewModelOf,
  extractJsonObject,
  requestModelJson,
  sessionViewOf
};
