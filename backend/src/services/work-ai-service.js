const config = require('../config');
const prisma = require('../lib/prisma');
const { badRequest, conflict, HttpError } = require('../lib/http-error');
const {
  confirmedRepairLines,
  linePartInfo,
  workMissingEvidence,
  storedSharedFinishPhoto,
  WORK_PHOTO_KINDS
} = require('../domain/evidence');
const storage = require('./storage-service');
const { isPendingPhoto } = require('../domain/photo-pending');

const KIND_LABELS = {
  before: '施工前',
  old_part: '旧件',
  new_part: '新件 / 配件身份',
  work_result: '完工 / 新件标识',
  assembly: '装配过程',
  torque: '扭矩 / 标记',
  finish: '完工效果'
};

function cleanText(value, max = 600) {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function parseJson(content) {
  const text = String(content || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try {
    return JSON.parse(text);
  } catch (error) {
    const match = text.match(/\{[\s\S]*\}/);
    if (!match) return null;
    try {
      return JSON.parse(match[0]);
    } catch (parseError) {
      return null;
    }
  }
}

function partDescription(line) {
  const part = linePartInfo(line);
  if (part.supplyType !== 'parts') return '纯服务 / 工时项目';
  return [
    '含配件',
    { store: '门店提供', customer: '车主自带', other: '其他来源' }[part.partSource || part.source] || '',
    part.brand || '',
    part.model || '',
    part.warranty ? `质保：${part.warranty}` : ''
  ].filter(Boolean).join('；');
}

function findingForLine(order, line) {
  const evidenceNote = line.evidence && line.evidence.note;
  if (evidenceNote) return evidenceNote;
  const name = String(line.name || '');
  const finding = (order.inspectionItems || []).find((item) => {
    return item.note && (name.includes(item.name) || item.name.includes(name));
  });
  return finding ? [finding.name, finding.note].filter(Boolean).join('：') : '';
}

function assertMutableTarget(order, payload) {
  if (order.deliveredAt || order.report || order.cancelledAt) {
    throw conflict('工单已结束，施工记录为只读');
  }
  if (!order.startedAt) throw conflict('请先开始施工，再使用施工助手');
  if (order.qualityStatus === 'passed' || order.settlement?.status === 'settled') {
    throw conflict('竣工检验已通过或已结算，施工证据已锁定');
  }
  const target = confirmedRepairLines(order).find(({ line }) => line.id === payload.quoteLineId);
  if (!target) throw badRequest('该项目不在已确认报价或已同意增项中');
  const work = (order.repairWorks || []).find((item) => item.quoteLineId === target.line.id);
  const reworkAllowed = order.qualityStatus === 'rework' && !order.repairCompletedAt;
  if (work && work.completedAt && !reworkAllowed) {
    throw conflict('该项目已完工；返工前不能改写施工记录');
  }
  return { line: target.line, quote: target.quote, work: work || null };
}

function normalizeRequestedPhotos(order, payload, target) {
  const work = target.work;
  const seen = new Set();
  return (payload.photos || []).map((input, index) => {
    const kind = input.evidenceKind || 'finish';
    if (!WORK_PHOTO_KINDS.includes(kind)) throw badRequest('照片用途不正确');
    const ref = cleanText(input.clientId || input.id || `photo_${index + 1}`, 100);
    if (seen.has(ref)) throw badRequest('照片标识重复，请刷新后重试');
    seen.add(ref);

    const urlMatches = input.id ? [] : order.photos.filter((photo) => photo.url === input.url);
    const saved = input.id
      ? order.photos.find((photo) => photo.id === input.id)
      : (urlMatches.find((photo) => !isPendingPhoto(photo) && photo.stage === 'repair'
          && target.work && photo.workId === target.work.id)
        || urlMatches.find((photo) => isPendingPhoto(photo) && photo.stage === 'repair'
          && String(photo.pendingRef || '') === String(target.line.id || ''))
        || urlMatches[0]);
    if (saved && isPendingPhoto(saved)) {
      // 当前项目刚上传但还没点保存的照片：允许 AI 先识图代写，保存施工留证时再转正式证据。
      if (saved.orderId && saved.orderId !== order.id) throw badRequest('照片不属于本维修单');
      if (saved.stage !== 'repair' || String(saved.pendingRef || '') !== String(target.line.id || '')) {
        throw badRequest('只能检查当前施工项目已保存的照片，不能借用预检或其他项目图片');
      }
    } else if (input.saved || saved) {
      if (!saved) throw badRequest('照片不存在或不属于本维修单');
      if (saved.orderId && saved.orderId !== order.id) throw badRequest('照片不属于本维修单');
      if (saved.stage !== 'repair' || !work || saved.workId !== work.id) {
        throw badRequest('只能检查当前施工项目已保存的照片，不能借用预检或其他项目图片');
      }
    }

    if (!storage.isManagedKey(input.url)) throw badRequest('有图片尚未上传成功，请等待上传后再检查');
    const key = storage.keyFromUrl(input.url);
    storage.signDownloadUrl(key, order.storeId);
    return { ref, id: input.id || '', url: input.url, key, kind };
  });
}

async function assertUnknownUrlsAvailable(photos, order, options = {}) {
  const findByUrl = options.findPhotoByUrl
    || prisma.photo.findFirst.bind(prisma.photo);
  for (const photo of photos) {
    // 已在当前工单照片列表中出现的 URL 已完成归属校验。
    if (order.photos.some((entry) => entry.url === photo.url)) continue;
    const existing = await findByUrl({
      where: { url: photo.url, order: { storeId: order.storeId } },
      select: { id: true, orderId: true, stage: true, workId: true, pendingRef: true }
    });
    if (!existing) continue;
    if (existing.orderId !== order.id) throw badRequest('不能使用其他维修单的图片，请重新上传');
    if (isPendingPhoto(existing)) {
      if (existing.stage !== 'repair' || String(existing.pendingRef || '') !== String(options.expectedQuoteLineId || '')) {
        throw badRequest('只能检查当前施工项目的照片，不能借用其他节点或项目图片');
      }
      continue;
    }
    if (existing.stage !== 'repair' || existing.workId !== options.expectedWorkId) {
      throw badRequest('只能检查当前施工项目的照片，不能借用其他节点或项目图片');
    }
  }
}

function buildNotePrompt({ order, line, work, payload }) {
  const note = payload.note !== undefined ? payload.note : work?.note;
  const oldPartsStatus = payload.oldPartsStatus || work?.oldPartsStatus || '';
  const oldPartsNote = payload.oldPartsNote || work?.oldPartsNote;
  return [
    '你是汽车维修门店的施工记录助手。只把店员提供的事实整理成简洁、可核对的施工说明。',
    '严禁编造已经更换、修复、拆装、测试、路试或验收合格等未提供的事实；报价项目、配件来源、品牌型号和检测依据只能作为背景，不能写成已经安装或已经施工。',
    '没有施工事实时，不得生成“已安装/已更换/已修复”等表述；应明确写“施工内容待补充”。不确定的内容写成“请补充……”，不要自行补全。',
    '不判断故障原因，不下安全结论，不写价格，不承诺质保。输出 80 到 160 个汉字，可分“实际处理 / 验证情况”两行；没有验证事实时只列“验证结果：待店员补充”。',
    '只输出 JSON：{"note":"施工说明草稿"}。不要 Markdown。',
    `项目名称：${line.name}`,
    `数量：${line.qty}`,
    `报价与配件信息：${partDescription(line)}`,
    `检测或报价依据：${findingForLine(order, line) || '未提供'}`,
    `车主诉求：${cleanText(order.ownerRequest, 300) || '未提供'}`,
    `店员已填写的施工记录：${cleanText(note, 1000) || '未填写'}`,
    `旧件处理：${oldPartsStatus || '未选择'}；无旧件/不适用是明确结论，不要求重复编写原因`
  ].join('\n');
}

function parseNote(content) {
  const parsed = parseJson(content);
  const note = cleanText(parsed && parsed.note, 500);
  if (!note) throw new HttpError(502, '暂时无法整理施工说明，请直接手工填写', 'AI_INVALID_RESPONSE');
  return { note };
}

const RECOGNIZE_MAX_PHOTOS = 12;

function buildRecognizePrompt({ order, line, work, note, photos }) {
  const written = cleanText(note, 1000);
  const photoLines = (photos || []).map((photo, index) => {
    return `第 ${index + 1} 张：${KIND_LABELS[photo.kind] || photo.kind}`;
  }).join('\n');
  return [
    '你是汽车维修门店的施工记录助手。请综合施工照片和店员手写内容，替店员写一段给车主看的施工说明，只写施工事实和结果，不写看图分析。',
    '写法要求：',
    '1. 用门店技师写工作记录的口吻，直接写做了什么、怎么做的、结果或当前进度怎么样；开头就写具体动作和部位。',
    '2. 严禁出现“照片显示、从照片看、图片中、画面中、图中、可以看到、识别到、结合施工项目确认、根据照片/项目”等字样，也不要描述画面状态（如“露出…部件”“目前该部位处于…检查状态”）。',
    '3. 不要用“针对…问题，技师已对…进行作业”这类空泛开头，也不要复述项目名称；项目名称、配件信息、检测依据和照片用途只用来理解场景，不能当成额外施工事实。',
    '4. 只写照片或店员手写能支持的事实，严禁编造没有依据的拆装步骤、测试数值、扭矩、路试、故障原因、安全合格结论、价格、质保或车主确认；看不出结果或没有测试依据时，不写“已测试正常”“确保安全”等结论，照片只能看出施工过程时就写当前动作，例如“已拆下车轮，正在清理…”。',
    '5. 不转写或描述车牌、车架号、手机号、人员身份等无关信息。',
    '6. 店员手写内容中的实质事实必须保留，并自然融入施工说明；如果手写内容只是“待补充/请填写”等占位词，不当作施工事实；如果手写内容与照片明显冲突，保留手写事实并在 message 提示人工核对。',
    '7. 面向车主，简洁易懂，约 30 到 180 个汉字，一到两句；不要分点、不要 Markdown、不要旁观式描述。',
    '口吻示范（只学写法，不要照抄）：',
    '- 只能看出施工过程：已拆下车轮，正在清理刹车片与轮胎间的异物。',
    '- 能看出处理结果：拆下车轮，清理了刹车片与轮胎间的异物，装复后轮胎安装到位。',
    '8. 如果照片模糊、过暗、主体不清且手写内容也没有可用事实，无法确认施工内容时返回 unclear=true，note 留空字符串，并在 message 说明需要补拍什么或请手工填写。',
    '输出前自检：note 中若出现“照片/图片/画面/图中/可见/识别/结合施工项目”等字样，或只是在描述画面状态、空泛复述项目，必须改成直接陈述施工动作、方法和结果。',
    '只输出 JSON：{"note":"施工说明","unclear":false,"message":""}',
    `项目名称：${cleanText(line && line.name, 100) || '未指定'}`,
    `数量：${Number(line && line.qty) || 1}`,
    `报价与配件信息：${line ? partDescription(line) : '未提供'}`,
    `检测或报价依据：${line ? (findingForLine(order, line) || '未提供') : '未提供'}`,
    `车主诉求：${cleanText(order && order.ownerRequest, 300) || '未提供'}`,
    `旧件处理：${(work && work.oldPartsStatus) || '未选择'}`,
    `店员手写内容：${written || '未填写'}`,
    `照片用途（按图片顺序对应）：\n${photoLines || '无'}`
  ].join('\n');
}

function parseRecognizeResult(content) {
  const parsed = parseJson(content);
  if (!parsed || typeof parsed !== 'object') {
    throw new HttpError(502, '暂时无法生成施工说明，请直接手工填写', 'AI_INVALID_RESPONSE');
  }
  const message = cleanText(parsed.message, 200);
  const unclear = parsed.unclear === true || parsed.ok === false || parsed.status === 'unclear';
  const note = unclear ? '' : cleanText(parsed.note, 500);
  if (unclear || !note) {
    return {
      note: '',
      unclear: true,
      message: message || '照片中无法确认具体施工内容，请补拍清晰照片或直接手工填写'
    };
  }
  return { note, unclear: false, message };
}

async function recognizeWorkNote({ order, line, work, payload }, options = {}) {
  const target = { line, work };
  const photos = normalizeRequestedPhotos(order, payload, target);
  if (!photos.length) throw badRequest('请先上传施工照片，再使用 AI 识图');
  await assertUnknownUrlsAvailable(photos, order, { ...options, expectedWorkId: work && work.id, expectedQuoteLineId: line.id });

  const vision = options.visionConfig || config.photoCaption;
  if (!vision || vision.enabled === false || !vision.baseUrl || !vision.apiKey) {
    throw new HttpError(503, 'AI 识图尚未配置，请手工填写施工说明', 'AI_NOT_CONFIGURED');
  }
  const selected = photos.slice(0, RECOGNIZE_MAX_PHOTOS);
  const reader = options.readImageBuffer || storage.readImageBuffer;
  const loaded = [];
  for (const photo of selected) {
    try {
      // 视觉模型只看 1600 宽 JPEG，原图 base64 会明显拖慢多图识别。
      const file = await reader(photo.key, { process: storage.AI_INPUT_PROCESS });
      loaded.push({ ...photo, buffer: file.buffer });
    } catch (error) {
      loaded.push({ ...photo, buffer: null });
    }
  }
  const readable = loaded.filter((photo) => photo.buffer);
  if (!readable.length) {
    throw new HttpError(502, '照片读取失败，请重新上传或直接手工填写施工说明', 'AI_PHOTO_READ_FAILED');
  }

  const note = payload.note !== undefined ? payload.note : (work && work.note) || '';
  const prompt = buildRecognizePrompt({ order, line, work, note, photos: readable });
  const timeoutMs = readable.length > 1
    ? Math.max(vision.timeoutMs || 45000, 60000)
    : (vision.timeoutMs || 45000);
  const content = await requestJson([
    { type: 'text', text: prompt },
    ...readable.map((photo) => ({
      type: 'image_url',
      image_url: {
        url: `data:${storage.contentTypeFor(photo.key)};base64,${photo.buffer.toString('base64')}`
      }
    }))
  ], {
    ...options,
    config: { ...vision, timeoutMs },
    maxTokens: 600,
    requireApiKey: true
  });
  const result = parseRecognizeResult(content);
  const hints = [];
  if (photos.length > selected.length) hints.push(`最多识别前 ${selected.length} 张照片，其余照片未纳入本次识别`);
  const failed = loaded.length - readable.length;
  if (failed) hints.push(`有 ${failed} 张照片读取失败，本次只识别了其余 ${readable.length} 张`);
  if (result.message) hints.push(result.message);
  return {
    note: result.note,
    unclear: result.unclear,
    message: hints.join('；')
  };
}

function localEvidenceAudit(line, work, payload, photos, order) {
  const candidate = {
    ...(work || {}),
    note: payload.note !== undefined ? payload.note : work?.note,
    oldPartsStatus: payload.oldPartsStatus !== undefined ? payload.oldPartsStatus : work?.oldPartsStatus,
    oldPartsNote: payload.oldPartsNote !== undefined ? payload.oldPartsNote : work?.oldPartsNote,
    oldPartPhotoIds: work?.oldPartPhotoIds || []
  };
  const missing = workMissingEvidence(line, candidate, photos.map((photo) => ({
    id: photo.id || photo.ref,
    url: photo.url,
    stage: photo.stage || 'repair',
    evidenceKind: photo.kind,
    captionStatus: 'confirmed'
  })), {
    sharedFinishPhoto: order ? storedSharedFinishPhoto(order, work) : null
  }).filter((entry) => entry !== '逐项完工确认');
  return {
    missing,
    completionPending: !work || !work.completedAt,
    requiredLabels: missing.map((entry) => entry)
  };
}

function buildVisionPrompt(batch) {
  return [
    '你是维修门店内部施工留证检查助手。逐张判断照片是否清晰、完整，并能否支持所选用途。',
    '只评价可见画面和用途匹配，不判断维修质量、故障原因或安全性能，不猜测看不清的品牌、数值和零件。',
    '完工 / 新件标识照应同时看出装好后的部位状态，以及新件本体或标签上的品牌、型号、编号；完工照应能看出项目部位或完成状态；新件照应尽量能看出配件或包装身份；旧件照应能看出旧件；施工前/装配/扭矩照按用途核对。',
    '如果图片模糊、过暗、主体太小、被遮挡或无法确认用途，clear=false，并给出一句具体补拍建议；无法确认时不要硬判合格。',
    '必须覆盖输入中的每一张图，photoId 原样返回。只输出 JSON：{"checks":[{"photoId":"原图ID","clear":true,"advice":"无需补拍时为空，否则写具体建议"}]}。',
    `本批图片：\n${batch.map((photo) => `- photoId=${photo.ref}；用途=${KIND_LABELS[photo.kind] || photo.kind}`).join('\n')}`
  ].join('\n');
}

function parseVisionChecks(content, batch) {
  const parsed = parseJson(content);
  const rows = parsed && Array.isArray(parsed.checks) ? parsed.checks : [];
  const byId = new Map(rows.map((row) => [String(row.photoId || ''), row]));
  return batch.map((photo) => {
    const row = byId.get(photo.ref);
    if (!row) {
      return { clientId: photo.ref, kind: photo.kind, label: KIND_LABELS[photo.kind], clear: null, advice: '本次未获得可靠画面判断，请人工核对' };
    }
    return {
      clientId: photo.ref,
      kind: photo.kind,
      label: KIND_LABELS[photo.kind],
      clear: row.clear === true ? true : (row.clear === false ? false : null),
      advice: cleanText(row.advice, 180) || (row.clear === false ? '请补拍清晰、主体完整的照片' : '')
    };
  });
}

async function requestJson(messages, options = {}) {
  const vision = options.config || config.workAi;
  if (vision.enabled === false || !vision.baseUrl || (!vision.apiKey && options.requireApiKey !== false)) {
    throw new HttpError(503, 'AI 助手尚未配置，可继续手工填写和保存', 'AI_NOT_CONFIGURED');
  }
  const fetchImpl = options.fetchImpl || fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), vision.timeoutMs || 30000);
  const maxTokens = Number(options.maxTokens);
  try {
    const response = await fetchImpl(`${vision.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(vision.apiKey ? { Authorization: `Bearer ${vision.apiKey}` } : {})
      },
      body: JSON.stringify({
        model: vision.model,
        temperature: 0,
        enable_thinking: false,
        max_tokens: Number.isFinite(maxTokens) && maxTokens > 0 ? Math.floor(maxTokens) : 500,
        response_format: { type: 'json_object' },
        messages: [{ role: 'user', content: messages }]
      }),
      signal: controller.signal
    });
    if (!response.ok) throw new HttpError(502, 'AI 助手暂时不可用，请手工操作', 'AI_UPSTREAM_ERROR');
    const body = await response.json();
    return body.choices?.[0]?.message?.content || '';
  } catch (error) {
    if (error instanceof HttpError) throw error;
    if (error.name === 'AbortError') {
      throw new HttpError(504, 'AI 处理超时，请重试或手工操作', 'AI_TIMEOUT');
    }
    throw new HttpError(502, 'AI 助手暂时不可用，请手工操作', 'AI_UPSTREAM_ERROR');
  } finally {
    clearTimeout(timer);
  }
}

async function analyzeNote(context, options = {}) {
  const prompt = buildNotePrompt(context);
  const noteConfig = options.noteConfig || options.config
    || (config.workAi.enabled ? config.workAi : config.quoteAi);
  const content = await requestJson([{ type: 'text', text: prompt }], { ...options, config: noteConfig });
  return parseNote(content);
}

async function analyzePhotoBatches(photos, options = {}) {
  const vision = options.visionConfig || config.workVision;
  if (!vision.enabled || !vision.baseUrl) {
    return { checks: [], visionMessage: '' };
  }
  const checks = [];
  const failures = [];
  const batchSize = 4;
  for (let index = 0; index < photos.length; index += batchSize) {
    const batch = photos.slice(index, index + batchSize);
    try {
      const content = await requestJson([
        { type: 'text', text: buildVisionPrompt(batch) },
        ...batch.map((photo) => ({
          type: 'image_url',
          image_url: {
            url: `data:${storage.contentTypeFor(photo.key)};base64,${photo.buffer.toString('base64')}`
          }
        }))
      ], { ...options, config: vision, requireApiKey: false });
      checks.push(...parseVisionChecks(content, batch));
    } catch (error) {
      failures.push(...batch.map((photo) => photo.ref));
      checks.push(...batch.map((photo) => ({
        clientId: photo.ref,
        kind: photo.kind,
        label: KIND_LABELS[photo.kind],
        clear: null,
        advice: '本次画面检查失败，请人工核对或稍后重试'
      })));
    }
  }
  return {
    checks,
    visionMessage: failures.length ? '部分照片未能完成画面检查，请人工核对；不影响保存' : ''
  };
}

async function handleWorkAi(orderId, payload, auth, options = {}) {
  const order = options.order || await require('./order-service').loadOrder(orderId, auth.storeId);
  const target = assertMutableTarget(order, payload);
  if (payload.action === 'note') {
    return analyzeNote({ order, ...target, payload }, options);
  }
  if (payload.action === 'recognize') {
    return recognizeWorkNote({ order, ...target, payload }, options);
  }

  const photos = normalizeRequestedPhotos(order, payload, target);
  await assertUnknownUrlsAvailable(photos, order, {
    ...options,
    expectedWorkId: target.work && target.work.id,
    expectedQuoteLineId: target.line.id
  });
  const local = localEvidenceAudit(target.line, target.work, payload, photos, order);
  const vision = options.visionConfig || config.workVision;
  if (!vision.enabled || !vision.baseUrl || !photos.length) {
    return {
      ...local,
      photoChecks: [],
      visionMessage: photos.length ? '' : '尚未上传可检查的施工照片'
    };
  }

  const reader = options.readImageBuffer || storage.readImageBuffer;
  const loaded = [];
  for (const photo of photos) {
    try {
      // 视觉模型只看 1600 宽 JPEG，原图 base64 会显著拖慢批量识别。
      const file = await reader(photo.key, { process: storage.AI_INPUT_PROCESS });
      loaded.push({ ...photo, buffer: file.buffer });
    } catch (error) {
      loaded.push({ ...photo, buffer: null, readError: true });
    }
  }
  const readable = loaded.filter((photo) => photo.buffer);
  const unreadable = loaded.filter((photo) => !photo.buffer).map((photo) => ({
    clientId: photo.ref,
    kind: photo.kind,
    label: KIND_LABELS[photo.kind],
    clear: false,
    advice: '图片读取失败，请删除后重新上传或人工核对'
  }));
  const result = await analyzePhotoBatches(readable, options);
  return {
    ...local,
    photoChecks: result.checks.concat(unreadable),
    visionMessage: result.visionMessage
  };
}

module.exports = {
  handleWorkAi,
  analyzeNote,
  requestJson,
  parseJson,
  assertMutableTarget,
  normalizeRequestedPhotos,
  localEvidenceAudit,
  buildNotePrompt,
  parseNote,
  recognizeWorkNote,
  buildRecognizePrompt,
  parseRecognizeResult,
  parseVisionChecks,
  assertUnknownUrlsAvailable,
  KIND_LABELS
};
