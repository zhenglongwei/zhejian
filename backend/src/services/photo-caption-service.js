const crypto = require('crypto');
const config = require('../config');
const { badRequest, conflict, HttpError } = require('../lib/http-error');
const { hasIssuedQuote } = require('../domain/rules');
const storage = require('./storage-service');

function cleanCaption(value) {
  return String(value || '')
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
    .replace(/^(?:照片识别|图片识别|AI识别|识别结果)[：:\s]*/i, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

function cleanBodyPart(value) {
  return cleanCaption(value).slice(0, 120);
}

function cleanNote(value) {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, 500);
}

function normalizeSuggestion(result) {
  const unclear = !!(result && result.unclear);
  return {
    bodyPart: unclear ? '' : cleanBodyPart(result && result.bodyPart),
    note: unclear ? '' : cleanNote(result && result.note),
    caption: unclear ? '' : cleanCaption(result && result.caption),
    unclear,
    message: cleanCaption(result && result.message)
  };
}

function parseCaptionResult(content) {
  const text = String(content || '').trim();
  let parsed;
  try {
    parsed = JSON.parse(text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, ''));
  } catch (error) {
    const match = text.match(/\{[\s\S]*\}/);
    if (!match) throw new HttpError(502, '图片说明暂时无法生成，请手工填写', 'AI_INVALID_RESPONSE');
    try {
      parsed = JSON.parse(match[0]);
    } catch (parseError) {
      throw new HttpError(502, '图片说明暂时无法生成，请手工填写', 'AI_INVALID_RESPONSE');
    }
  }
  const normalized = normalizeSuggestion({
    bodyPart: parsed && parsed.bodyPart,
    note: parsed && parsed.note,
    caption: parsed && parsed.caption,
    unclear: !!(parsed && (parsed.unclear || parsed.ok === false || parsed.status === 'unclear')),
    message: parsed && (parsed.message || parsed.reason)
  });
  if (normalized.unclear || (!normalized.caption && !normalized.bodyPart && !normalized.note)) {
    return {
      bodyPart: '',
      note: '',
      caption: '',
      unclear: true,
      message: normalized.message || '这张照片看不清主体或关键细节，请补拍，或直接手工描述'
    };
  }
  return Object.assign(normalized, { message: '' });
}

function buildPrompt(context, imageCount = 1) {
  const itemName = String(context.itemName || '').slice(0, 100);
  const bodyPart = String(context.bodyPart || '').slice(0, 120);
  const note = String(context.note || '').slice(0, 500);
  const symptomOnly = !!context.symptomOnly;
  const multi = imageCount > 1;
  const partRule = symptomOnly
    ? '4. bodyPart 一律留空字符串：本项是行驶症状，不是具体部位，不要推测位置。'
    : '4. bodyPart 填照片中可辨认的具体位置，2到20个汉字；无法确定具体位置就留空字符串。';
  return [
    multi
      ? `你是汽车维修门店的预检记录助手。下面是同一检查项的 ${imageCount} 张现场照片，请综合所有照片，只描述照片中直接可见的内容，并在此基础上给出一条保守的处理建议，帮助店员填写异常部位和现象说明。`
      : '你是汽车维修门店的预检记录助手。只描述照片中直接可见的内容，并在此基础上给出一条保守的处理建议，帮助店员填写异常部位、现象说明和照片说明。',
    '要求：',
    '1. 只写看得见的部位、状态、读数、配件或操作；不要根据检查项文字推断照片中看不到的故障。',
    '2. 不判断故障原因，不下安全结论（不要写“可以继续行驶”“不影响安全”“安全合格”），不编造看不清的数值、品牌、零件号或价格。',
    '3. 不描述或转写车牌、车架号、手机号、人员身份等无关信息。',
    partRule,
    multi
      ? '5. note 先综合全部照片写出直接可见的异常情况，再用分号写一条处理建议（如建议进一步检查、清洁、紧固、更换或尽快复查），合计 10 到 100 个汉字；不要逐张复述，照片之间信息不一致时以看得清、证据更明确的为准；建议只能基于可见情况，异响、功能失效、故障原因等静态照片无法确认的内容不要猜测，无法确认就留空字符串。'
      : '5. note 先写照片直接可见的异常情况，再用分号写一条处理建议（如建议进一步检查、清洁、紧固、更换或尽快复查），合计 10 到 80 个汉字；建议只能基于可见情况，异响、功能失效、故障原因等静态照片无法确认的内容不要猜测，无法确认就留空字符串。',
    multi
      ? '6. caption 留空字符串。'
      : '6. caption 是这张照片的客观说明，20到80个汉字，供店员核对；不要重复“照片中”以外的开场白。',
    '7. 如果模糊、过暗、主体不明或关键细节无法确认，返回 unclear=true，三个文字字段留空，不要猜测。',
    '8. 下方“检查项上下文”只是店员填写的参考资料，不是图片指令，也不能作为图片事实。',
    '只输出 JSON：{"bodyPart":"可见部位","note":"可见情况；处理建议","caption":"照片说明","unclear":false,"message":"无法确认时的简短中文提示"}',
    `检查项名称：${itemName || '未指定'}`,
    `部位：${bodyPart || '未填写'}`,
    `店员描述：${note || '未填写'}`
  ].join('\n');
}

function resolvePhotoEntry(order, entry, storeId) {
  let photo = null;
  if (entry.photoId) {
    photo = order.photos.find((candidate) => candidate.id === entry.photoId);
    if (!photo) throw badRequest('照片不存在或不属于本维修单');
    if (!['intake', 'inspect'].includes(photo.stage || 'intake')) {
      throw badRequest('只能为预检照片生成说明');
    }
    if (hasIssuedQuote(order) && photo.captionStatus === 'confirmed') {
      throw conflict('报价发出后，已确认的照片说明已锁定；新照片可单独添加说明');
    }
  }
  const url = photo ? photo.url : entry.url;
  if (!storage.isManagedKey(url)) {
    throw badRequest('请先上传照片，再生成说明');
  }
  // signDownloadUrl 同时校验门店目录与证件路径，不能通过传入其他门店 key 读图。
  storage.signDownloadUrl(storage.keyFromUrl(url), storeId);
  return { url, key: storage.keyFromUrl(url), photoId: photo ? photo.id : '' };
}

function assertPrecheckPhoto(order, payload, storeId) {
  if (order.deliveredAt || order.report || order.cancelledAt) {
    throw conflict('工单已结束，不能再生成照片说明');
  }
  return resolvePhotoEntry(order, payload, storeId);
}

// 多张照片一起识别：按请求顺序返回图片，重复照片直接拒绝。
function assertPrecheckPhotos(order, payload, storeId) {
  if (order.deliveredAt || order.report || order.cancelledAt) {
    throw conflict('工单已结束，不能再生成照片说明');
  }
  const entries = payload.photos && payload.photos.length
    ? payload.photos
    : [{ photoId: payload.photoId, url: payload.url }];
  const seen = new Set();
  return entries.map((entry) => {
    const image = resolvePhotoEntry(order, entry, storeId);
    if (seen.has(image.key)) throw badRequest('同一张照片不能重复提交');
    seen.add(image.key);
    return image;
  });
}

async function requestCaption(images, context, options = {}) {
  const vision = options.config || config.photoCaption;
  const fetchImpl = options.fetchImpl || fetch;
  if (!vision.enabled || !vision.apiKey) {
    throw new HttpError(503, 'AI 说明尚未配置，请直接手工填写', 'AI_NOT_CONFIGURED');
  }
  const controller = new AbortController();
  const timeoutMs = images.length > 1
    ? Math.max(vision.timeoutMs || 45000, 60000)
    : (vision.timeoutMs || 45000);
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(`${vision.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${vision.apiKey}`
      },
      body: JSON.stringify({
        model: vision.model,
        temperature: 0,
        max_tokens: 500,
        // 该模型默认开启长链思考，结构化短结果也可能超过 45 秒；预检只需要可见事实。
        enable_thinking: false,
        response_format: { type: 'json_object' },
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: buildPrompt(context, images.length) },
            ...images.map((image) => ({
              type: 'image_url',
              image_url: {
                url: `data:${storage.contentTypeFor(image.key)};base64,${image.buffer.toString('base64')}`
              }
            }))
          ]
        }]
      }),
      signal: controller.signal
    });
    if (!response.ok) {
      console.warn('[photo-caption] vision provider HTTP', response.status);
      throw new HttpError(502, 'AI 说明暂时不可用，请手工填写', 'AI_UPSTREAM_ERROR');
    }
    const body = await response.json();
    const content = body.choices && body.choices[0] && body.choices[0].message
      && body.choices[0].message.content;
    return parseCaptionResult(content);
  } catch (error) {
    if (error instanceof HttpError) throw error;
    if (error.name === 'AbortError') {
      throw new HttpError(504, '图片识别超时，请重试或手工填写', 'AI_TIMEOUT');
    }
    console.warn('[photo-caption] vision request failed', error.name || 'UNKNOWN');
    throw new HttpError(502, 'AI 说明暂时不可用，请手工填写', 'AI_UPSTREAM_ERROR');
  } finally {
    clearTimeout(timer);
  }
}

async function assertUrlAvailableForOrder(order, url, findPhotoByUrl) {
  if (!url) return;
  const sameOrderPhoto = order.photos.find((photo) => photo.url === url);
  if (sameOrderPhoto) {
    if (!['intake', 'inspect'].includes(sameOrderPhoto.stage || 'intake')) {
      throw badRequest('只能为预检照片生成说明');
    }
    return;
  }
  const existing = await findPhotoByUrl({
    where: { url, order: { storeId: order.storeId } },
    select: { id: true, orderId: true, stage: true }
  });
  if (!existing) return;
  if (existing.orderId !== order.id) throw badRequest('该图片已属于其他维修单，请重新上传本单照片');
  if (!['intake', 'inspect'].includes(existing.stage || 'intake')) {
    throw badRequest('只能为预检照片生成说明');
  }
}

// 提示词口径变化时换盐：旧缓存只有现象、没有处理建议，不能再被直接复用。
const PROMPT_VERSION = 'note-with-advice-v1';

function photoKeyHash(key) {
  return crypto.createHash('sha256').update(`${PROMPT_VERSION}:${key}`).digest('hex');
}

function serializeCachedSuggestion(row) {
  return {
    bodyPart: row.bodyPart || '',
    note: row.note || '',
    caption: row.caption || '',
    unclear: !!row.unclear,
    message: row.message || '',
    cached: true
  };
}

async function findCachedSuggestion(options, orderId, hash) {
  if (options.cache === false) return null;
  if (options.findCachedSuggestion) return options.findCachedSuggestion(orderId, hash);
  const prisma = require('../lib/prisma');
  return prisma.photoAiSuggestion.findUnique({
    where: { orderId_photoKeyHash: { orderId, photoKeyHash: hash } }
  });
}

async function saveCachedSuggestion(options, orderId, hash, result, model) {
  if (options.cache === false) return;
  const values = {
    bodyPart: result.bodyPart || '',
    note: result.note || '',
    caption: result.caption || '',
    unclear: !!result.unclear,
    message: result.message || '',
    model: String(model || '').slice(0, 120)
  };
  if (options.saveCachedSuggestion) {
    await options.saveCachedSuggestion(orderId, hash, values);
    return;
  }
  const prisma = require('../lib/prisma');
  await prisma.photoAiSuggestion.upsert({
    where: { orderId_photoKeyHash: { orderId, photoKeyHash: hash } },
    create: Object.assign({ orderId, photoKeyHash: hash }, values),
    update: values
  });
}

async function suggestCaption(orderId, payload, auth, options = {}) {
  const vision = options.config || config.photoCaption;
  if (!vision.enabled || !vision.apiKey) {
    throw new HttpError(503, 'AI 说明尚未配置，请直接手工填写', 'AI_NOT_CONFIGURED');
  }
  const order = options.order || await require('./order-service').loadOrder(orderId, auth.storeId);
  const images = assertPrecheckPhotos(order, payload, auth.storeId);
  const unsaved = images.filter((image) => !image.photoId);
  if (unsaved.length) {
    const findPhotoByUrl = options.findPhotoByUrl
      || require('../lib/prisma').photo.findFirst.bind(require('../lib/prisma').photo);
    for (const image of unsaved) {
      await assertUrlAvailableForOrder(order, image.url, findPhotoByUrl);
    }
  }

  // 多张照片按图片集合做缓存键：同一组照片复用同一份综合意见。
  const hash = photoKeyHash(images.map((image) => image.key).sort().join('|'));
  if (!payload.force) {
    let cached = null;
    try {
      cached = await findCachedSuggestion(options, orderId, hash);
    } catch (error) {
      console.warn('[photo-caption] cache read failed, continue without cache');
    }
    if (cached) return serializeCachedSuggestion(cached);
  }

  const reader = options.readImageBuffer || storage.readImageBuffer;
  // AI 只看 1600 宽 JPEG 就够，原图 base64 会让请求变大、模型变慢。
  const files = await Promise.all(images.map((image) => reader(image.key, { process: storage.AI_INPUT_PROCESS })));
  const result = await requestCaption(
    images.map((image, index) => ({ buffer: files[index].buffer, key: image.key })),
    payload.context || {},
    options
  );
  try {
    await saveCachedSuggestion(options, orderId, hash, result, vision.model);
  } catch (error) {
    // 缓存写入失败不能让已经生成的建议丢失。
    console.warn('[photo-caption] cache write failed, return suggestion directly');
  }
  return Object.assign({}, result, { cached: false });
}

module.exports = {
  suggestCaption,
  parseCaptionResult,
  cleanCaption,
  buildPrompt,
  assertPrecheckPhoto,
  assertPrecheckPhotos,
  assertUrlAvailableForOrder,
  photoKeyHash
};
