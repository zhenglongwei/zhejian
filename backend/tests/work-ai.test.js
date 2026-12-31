const test = require('node:test');
const assert = require('node:assert/strict');
const {
  handleWorkAi,
  assertMutableTarget,
  localEvidenceAudit,
  buildNotePrompt,
  parseNote,
  buildRecognizePrompt,
  parseRecognizeResult,
  parseVisionChecks,
  normalizeRequestedPhotos,
  assertUnknownUrlsAvailable
} = require('../src/services/work-ai-service');
const storage = require('../src/services/storage-service');

const STORE = 's_001';
const URL = 'storage://merchant-photos/s_001/repair/2026/12/08/work.jpg';
const config = { enabled: true, apiKey: 'test-key', baseUrl: 'https://ai.test/v1', model: 'test', timeoutMs: 1000 };

function makeOrder(patch = {}) {
  const line = {
    id: 'l1', kind: 'repair', name: '前刹车片更换', qty: 1,
    supplyType: 'parts', partSource: 'store', partBrand: '博世', partModel: 'P1',
    evidence: { note: '前片剩余 3mm' }
  };
  const work = {
    id: 'w1', quoteLineId: 'l1', note: '已更换前刹车片',
    oldPartsStatus: 'take', oldPartsNote: '', completedAt: null
  };
  return {
    id: 'o1', storeId: STORE, startedAt: new Date(), deliveredAt: null,
    report: null, cancelledAt: null, qualityStatus: 'repairing', settlement: null,
    ownerRequest: '刹车异响', vehicle: {}, inspectionItems: [],
    quotes: [{ id: 'q1', status: 'confirmed', kind: 'main', lines: [line] }],
    repairWorks: [work],
    photos: [
      { id: 'p_finish', url: URL, stage: 'repair', workId: 'w1', orderId: 'o1', evidenceKind: 'finish' },
      { id: 'p_new', url: URL.replace('work.jpg', 'new.jpg'), stage: 'repair', workId: 'w1', orderId: 'o1', evidenceKind: 'new_part' },
      { id: 'p_old', url: URL.replace('work.jpg', 'old.jpg'), stage: 'repair', workId: 'w1', orderId: 'o1', evidenceKind: 'old_part' }
    ],
    ...patch
  };
}

function auth() {
  return { storeId: STORE, employeeId: 'u1', actorName: '师傅' };
}

test('说明草稿只整理已有事实，提示词禁止编造施工和验收结果', () => {
  const order = makeOrder();
  const target = assertMutableTarget(order, { quoteLineId: 'l1' });
  const prompt = buildNotePrompt({ order, ...target, payload: { note: '拆下旧片，新片已装' } });
  assert.match(prompt, /严禁编造/);
  assert.match(prompt, /报价项目、配件来源、品牌型号和检测依据只能作为背景/);
  assert.match(prompt, /没有施工事实时/);
  assert.match(prompt, /前片剩余 3mm/);
  assert.match(prompt, /博世/);
  assert.match(prompt, /拆下旧片，新片已装/);
  assert.throws(() => parseNote('{"note":""}'), /手工填写/);
  assert.equal(parseNote('```json\n{"note":"已安装新片，制动测试待补充"}\n```').note, '已安装新片，制动测试待补充');
});

test('只读、未开工、未确认项目和已完工项目拒绝 AI 改写', () => {
  assert.throws(() => assertMutableTarget(makeOrder({ deliveredAt: new Date() }), { quoteLineId: 'l1' }), /只读/);
  assert.throws(() => assertMutableTarget(makeOrder({ startedAt: null }), { quoteLineId: 'l1' }), /先开始施工/);
  assert.throws(() => assertMutableTarget(makeOrder(), { quoteLineId: 'unknown' }), /已确认报价/);
  const order = makeOrder();
  order.repairWorks[0].completedAt = new Date();
  assert.throws(() => assertMutableTarget(order, { quoteLineId: 'l1' }), /已完工/);
});

test('硬性缺项包含施工说明，不包含“逐项完工确认”，并与画面建议分开', () => {
  const order = makeOrder();
  const target = assertMutableTarget(order, { quoteLineId: 'l1' });
  const missing = localEvidenceAudit(target.line, target.work, {
    note: '', oldPartsStatus: '', oldPartsNote: '', photos: []
  }, []);
  assert.deepEqual(missing.missing.sort(), ['施工说明', '完工 / 新件标识', '旧件依据或选择无旧件', '旧件去向'].sort(), '空白说明仍是硬性缺项');
  assert.equal(missing.completionPending, true);
  assert.ok(!missing.missing.includes('逐项完工确认'));
});

test('已保存照片必须属于当前项目，预检和其他项目不能借用', () => {
  const order = makeOrder();
  const target = assertMutableTarget(order, { quoteLineId: 'l1' });
  order.photos[0].workId = 'w_other';
  assert.throws(() => normalizeRequestedPhotos(order, {
    quoteLineId: 'l1',
    photos: [{ id: 'p_finish', url: URL, saved: true, evidenceKind: 'finish' }]
  }, target), /当前施工项目/);
  const precheck = makeOrder({ photos: [{ id: 'p0', url: URL, stage: 'inspect', workId: null }] });
  const preTarget = assertMutableTarget(precheck, { quoteLineId: 'l1' });
  assert.throws(() => normalizeRequestedPhotos(precheck, {
    quoteLineId: 'l1', photos: [{ id: 'p0', url: URL, saved: true, evidenceKind: 'finish' }]
  }, preTarget), /当前施工项目/);
});

test('当前项目刚上传未保存的照片可以用于 AI 识图，其他项目未保存照片仍不能借用', () => {
  const pendingUrl = URL.replace('work.jpg', 'pending.jpg');
  const order = makeOrder();
  order.photos.push(
    { id: 'p_teardown_same', url: pendingUrl, stage: 'teardown', workId: null, pendingRef: null, orderId: 'o1' },
    { id: 'p_pending', url: pendingUrl, stage: 'repair', workId: null, pendingRef: 'l1', orderId: 'o1' }
  );
  const target = assertMutableTarget(order, { quoteLineId: 'l1' });
  const byId = normalizeRequestedPhotos(order, {
    quoteLineId: 'l1',
    photos: [{ clientId: 'new1', id: 'p_pending', url: pendingUrl, evidenceKind: 'work_result' }]
  }, target);
  assert.equal(byId.length, 1);
  assert.equal(byId[0].id, 'p_pending');
  const byUrl = normalizeRequestedPhotos(order, {
    quoteLineId: 'l1',
    photos: [{ clientId: 'new2', url: pendingUrl, evidenceKind: 'work_result' }]
  }, target);
  assert.equal(byUrl.length, 1, '同 URL 同时有拆检图时优先识别当前项目的未保存施工照');

  order.photos.push({ id: 'p_other_pending', url: pendingUrl.replace('pending', 'other'), stage: 'repair', workId: null, pendingRef: 'l_other', orderId: 'o1' });
  assert.throws(() => normalizeRequestedPhotos(order, {
    quoteLineId: 'l1',
    photos: [{ clientId: 'new3', id: 'p_other_pending', url: pendingUrl.replace('pending', 'other'), evidenceKind: 'work_result' }]
  }, target), /当前施工项目/);
  order.photos.push({ id: 'p_quality_pending', url: pendingUrl.replace('pending', 'quality'), stage: 'quality', workId: null, pendingRef: 'l1', orderId: 'o1' });
  assert.throws(() => normalizeRequestedPhotos(order, {
    quoteLineId: 'l1',
    photos: [{ clientId: 'new4', id: 'p_quality_pending', url: pendingUrl.replace('pending', 'quality'), evidenceKind: 'work_result' }]
  }, target), /当前施工项目/);
});

test('未登记 URL 也不能绕过跨单、跨节点和跨项目校验', async () => {
  const photos = [{ url: 'storage://merchant-photos/s_001/repair/unseen.jpg', ref: 'a' }];
  await assert.rejects(() => assertUnknownUrlsAvailable(photos, makeOrder(), {
    expectedWorkId: 'w1',
    findPhotoByUrl: async () => ({ orderId: 'o2', stage: 'repair', workId: 'w1' })
  }), /其他维修单/);
  await assert.rejects(() => assertUnknownUrlsAvailable(photos, makeOrder(), {
    expectedWorkId: 'w1',
    findPhotoByUrl: async () => ({ orderId: 'o1', stage: 'repair', workId: 'w2' })
  }), /其他节点或项目/);
});

test('无照片时只返回硬性缺项，不调用视觉模型', async () => {
  let requests = 0;
  const order = makeOrder();
  const result = await handleWorkAi('o1', {
    action: 'audit', quoteLineId: 'l1', note: '', oldPartsStatus: '', photos: []
  }, auth(), {
    order,
    config: { enabled: true, apiKey: 'x' },
    fetchImpl: async () => { requests += 1; }
  });
  assert.equal(requests, 0);
  assert.ok(result.missing.includes('完工 / 新件标识'));
  assert.equal(result.photoChecks.length, 0);
  assert.match(result.visionMessage, /尚未上传/);
});

test('说明接口返回草稿但不写数据库，也不改变完工状态', async () => {
  let body;
  const order = makeOrder();
  const originalNote = order.repairWorks[0].note;
  const result = await handleWorkAi('o1', {
    action: 'note', quoteLineId: 'l1', note: '旧片已拆，新片已装'
  }, auth(), {
    order,
    config,
    fetchImpl: async (url, options) => {
      body = JSON.parse(options.body);
      return { ok: true, async json() { return { choices: [{ message: { content: '{"note":"已拆旧片并安装新片，验证结果待补充"}' } }] }; } };
    }
  });
  assert.equal(result.note, '已拆旧片并安装新片，验证结果待补充');
  assert.match(body.messages[0].content[0].text, /旧片已拆/);
  assert.equal(order.repairWorks[0].note, originalNote);
  assert.equal(order.repairWorks[0].completedAt, null);
});

test('未显式启用内部视觉服务时，即使文本模型可用也不读取或发送施工原图', async () => {
  let reads = 0;
  let requests = 0;
  const order = makeOrder();
  const result = await handleWorkAi('o1', {
    action: 'audit', quoteLineId: 'l1', note: '已完成', oldPartsStatus: 'take', photos: [
      { clientId: 'a', id: 'p_finish', url: URL, saved: true, evidenceKind: 'finish' }
    ]
  }, auth(), {
    order,
    config: { enabled: true, apiKey: 'text-key', baseUrl: 'https://text.test/v1', model: 'text' },
    readImageBuffer: async () => { reads += 1; return { buffer: Buffer.from([0xff, 0xd8]) }; },
    fetchImpl: async () => { requests += 1; }
  });
  assert.equal(reads, 0);
  assert.equal(requests, 0);
  assert.equal(result.visionMessage, '', '未配置内部视觉服务时不展示“未启用”提示，本地缺项仍返回');
});

test('视觉逐张返回用途和补拍建议，缺失响应标记人工核对', () => {
  const batch = [
    { ref: 'a', kind: 'finish' },
    { ref: 'b', kind: 'new_part' }
  ];
  const checks = parseVisionChecks(JSON.stringify({
    checks: [{ photoId: 'a', clear: false, advice: '完工部位被遮挡，请补拍' }]
  }), batch);
  assert.equal(checks[0].clear, false);
  assert.match(checks[0].advice, /补拍/);
  assert.equal(checks[1].clear, null);
  assert.match(checks[1].advice, /人工核对/);
});

test('视觉检查只发送当前项目图片，读取失败可单独提示', async () => {
  const order = makeOrder();
  const target = assertMutableTarget(order, { quoteLineId: 'l1' });
  const photos = normalizeRequestedPhotos(order, {
    quoteLineId: 'l1',
    photos: [
      { clientId: 'a', id: 'p_finish', url: URL, saved: true, evidenceKind: 'finish' },
      { clientId: 'b', id: 'p_new', url: URL.replace('work.jpg', 'new.jpg'), saved: true, evidenceKind: 'new_part' }
    ]
  }, target);
  assert.equal(photos.length, 2);
  const result = await handleWorkAi('o1', {
    action: 'audit', quoteLineId: 'l1', note: '已完成', oldPartsStatus: 'take', photos: [
      { clientId: 'a', id: 'p_finish', url: URL, saved: true, evidenceKind: 'finish' },
      { clientId: 'b', id: 'p_new', url: URL.replace('work.jpg', 'new.jpg'), saved: true, evidenceKind: 'new_part' }
    ]
  }, auth(), {
    order,
    visionConfig: { ...config, enabled: true },
    readImageBuffer: async (key) => {
      if (key.includes('new.jpg')) throw new Error('read fail');
      return { buffer: Buffer.from([0xff, 0xd8, 0xff, 0xd9]) };
    },
    fetchImpl: async () => ({
      ok: true,
      async json() {
        return { choices: [{ message: { content: '{"checks":[{"photoId":"a","clear":true,"advice":""}]}' } }] };
      }
    })
  });
  assert.equal(result.photoChecks.length, 2);
  assert.equal(result.photoChecks.find((check) => check.clientId === 'a').clear, true);
  assert.equal(result.photoChecks.find((check) => check.clientId === 'b').clear, false);
  assert.match(result.photoChecks.find((check) => check.clientId === 'b').advice, /重新上传/);
});

test('识图提示词结合手写内容和照片用途，结果解析区分有效、看不清和无效响应', () => {
  const order = makeOrder();
  const target = assertMutableTarget(order, { quoteLineId: 'l1' });
  const prompt = buildRecognizePrompt({
    order,
    ...target,
    note: '手写：旧片已拆，新片已装',
    photos: [{ kind: 'finish' }, { kind: 'new_part' }]
  });
  assert.match(prompt, /店员手写内容：手写：旧片已拆，新片已装/);
  assert.match(prompt, /第 1 张：完工效果/);
  assert.match(prompt, /第 2 张：新件 \/ 配件身份/);
  assert.match(prompt, /门店技师写工作记录的口吻/);
  assert.match(prompt, /做了什么、怎么做的、结果或当前进度怎么样/);
  assert.match(prompt, /严禁出现“照片显示、从照片看、图片中、画面中、图中、可以看到、识别到、结合施工项目确认/);
  assert.match(prompt, /不要用“针对…问题，技师已对…进行作业”这类空泛开头/);
  assert.match(prompt, /已拆下车轮，正在清理/);
  assert.match(prompt, /严禁编造没有依据的拆装步骤/);
  assert.match(prompt, /如果手写内容与照片明显冲突，保留手写事实/);
  assert.match(prompt, /输出前自检/);
  assert.match(prompt, /前刹车片更换/);
  assert.match(prompt, /博世/);

  assert.deepEqual(parseRecognizeResult('```json\n{"note":" 已拆旧片并安装新片，制动测试正常 ","unclear":false,"message":""}\n```'), {
    note: '已拆旧片并安装新片，制动测试正常',
    unclear: false,
    message: ''
  });
  const unclear = parseRecognizeResult('{"note":"","unclear":true,"message":"照片过暗，请补拍施工部位"}');
  assert.equal(unclear.note, '');
  assert.equal(unclear.unclear, true);
  assert.match(unclear.message, /照片过暗/);
  const emptyNote = parseRecognizeResult('{"note":"","unclear":false,"message":""}');
  assert.equal(emptyNote.unclear, true);
  assert.match(emptyNote.message, /无法确认具体施工内容/);
  assert.throws(() => parseRecognizeResult('不是 JSON'), /直接手工填写/);
});

test('AI 识图把当前项目照片和手写内容一起发送，返回建议但不写数据库', async () => {
  let body = null;
  const reads = [];
  const order = makeOrder();
  const originalNote = order.repairWorks[0].note;
  const result = await handleWorkAi('o1', {
    action: 'recognize',
    quoteLineId: 'l1',
    note: '手写：旧片已拆，新片已装',
    photos: [{ clientId: 'a', id: 'p_finish', url: URL, saved: true, evidenceKind: 'finish' }]
  }, auth(), {
    order,
    visionConfig: { ...config, enabled: true, timeoutMs: 45000 },
    readImageBuffer: async (key, options) => {
      reads.push({ key, options });
      return { buffer: Buffer.from([0xff, 0xd8, 0xff, 0xd9]) };
    },
    fetchImpl: async (url, options) => {
      body = JSON.parse(options.body);
      return {
        ok: true,
        async json() {
          return { choices: [{ message: { content: '{"note":"已拆下旧刹车片并安装新刹车片，制动测试正常","unclear":false,"message":""}' } }] };
        }
      };
    }
  });
  assert.equal(result.note, '已拆下旧刹车片并安装新刹车片，制动测试正常');
  assert.equal(result.unclear, false);
  assert.equal(result.message, '');
  assert.equal(reads.length, 1);
  assert.match(reads[0].key, /work\.jpg/);
  assert.equal(reads[0].options.process, storage.AI_INPUT_PROCESS);
  assert.equal(body.max_tokens, 600);
  assert.equal(body.messages[0].content.length, 2);
  assert.equal(body.messages[0].content[0].type, 'text');
  assert.match(body.messages[0].content[0].text, /店员手写内容：手写：旧片已拆，新片已装/);
  assert.equal(body.messages[0].content[1].type, 'image_url');
  assert.match(body.messages[0].content[1].image_url.url, /^data:image\/jpeg;base64,/);
  assert.equal(order.repairWorks[0].note, originalNote);
  assert.equal(order.repairWorks[0].completedAt, null);
});

test('AI 识图要求本项目照片，跨项目、未上传或未配置视觉服务都会被拒绝', async () => {
  const order = makeOrder();
  await assert.rejects(() => handleWorkAi('o1', {
    action: 'recognize', quoteLineId: 'l1', photos: []
  }, auth(), { order }), /请先上传施工照片/);

  await assert.rejects(() => handleWorkAi('o1', {
    action: 'recognize', quoteLineId: 'l1', photos: [{ clientId: 'a', url: 'local://tmp.jpg', evidenceKind: 'finish' }]
  }, auth(), { order }), /尚未上传成功/);

  const otherWork = makeOrder();
  otherWork.photos[0].workId = 'w_other';
  await assert.rejects(() => handleWorkAi('o1', {
    action: 'recognize', quoteLineId: 'l1',
    photos: [{ clientId: 'a', id: 'p_finish', url: URL, saved: true, evidenceKind: 'finish' }]
  }, auth(), { order: otherWork }), /当前施工项目/);

  let reads = 0;
  let requests = 0;
  await assert.rejects(() => handleWorkAi('o1', {
    action: 'recognize', quoteLineId: 'l1',
    photos: [{ clientId: 'a', id: 'p_finish', url: URL, saved: true, evidenceKind: 'finish' }]
  }, auth(), {
    order,
    visionConfig: { enabled: false, baseUrl: 'https://ai.test/v1', apiKey: 'x' },
    readImageBuffer: async () => { reads += 1; return { buffer: Buffer.from([0xff]) }; },
    fetchImpl: async () => { requests += 1; }
  }), /AI 识图尚未配置/);
  assert.equal(reads, 0);
  assert.equal(requests, 0);
});

test('识图时部分照片读取失败保留其余照片，全部失败或超过上限会明确提示', async () => {
  const order = makeOrder();
  const photos = [
    { clientId: 'a', id: 'p_finish', url: URL, saved: true, evidenceKind: 'finish' },
    { clientId: 'b', id: 'p_new', url: URL.replace('work.jpg', 'new.jpg'), saved: true, evidenceKind: 'new_part' }
  ];
  let body = null;
  const partial = await handleWorkAi('o1', {
    action: 'recognize', quoteLineId: 'l1', note: '', photos
  }, auth(), {
    order,
    visionConfig: { ...config, enabled: true },
    readImageBuffer: async (key) => {
      if (key.includes('new.jpg')) throw new Error('read fail');
      return { buffer: Buffer.from([0xff, 0xd8, 0xff, 0xd9]) };
    },
    fetchImpl: async (url, options) => {
      body = JSON.parse(options.body);
      return {
        ok: true,
        async json() {
          return { choices: [{ message: { content: '{"note":"已更换前刹车片","unclear":false,"message":"手写内容与照片存在出入，请核对"}' } }] };
        }
      };
    }
  });
  assert.equal(partial.note, '已更换前刹车片');
  assert.match(partial.message, /有 1 张照片读取失败，本次只识别了其余 1 张/);
  assert.match(partial.message, /手写内容与照片存在出入/);
  assert.equal(body.messages[0].content.length, 2);

  await assert.rejects(() => handleWorkAi('o1', {
    action: 'recognize', quoteLineId: 'l1', note: '', photos
  }, auth(), {
    order,
    visionConfig: { ...config, enabled: true },
    readImageBuffer: async () => { throw new Error('read fail'); },
    fetchImpl: async () => { throw new Error('should not request'); }
  }), /照片读取失败/);

  let listReads = 0;
  const many = Array.from({ length: 13 }, (_, index) => ({
    clientId: `p${index + 1}`,
    url: URL.replace('work.jpg', `many-${index + 1}.jpg`),
    evidenceKind: index === 12 ? 'new_part' : 'finish'
  }));
  const truncated = await handleWorkAi('o1', {
    action: 'recognize', quoteLineId: 'l1', note: '', photos: many
  }, auth(), {
    order,
    findPhotoByUrl: async () => null,
    visionConfig: { ...config, enabled: true },
    readImageBuffer: async () => { listReads += 1; return { buffer: Buffer.from([0xff, 0xd8, 0xff, 0xd9]) }; },
    fetchImpl: async () => ({
      ok: true,
      async json() { return { choices: [{ message: { content: '{"note":"已按要求完成施工","unclear":false,"message":""}' } }] }; }
    })
  });
  assert.equal(listReads, 12);
  assert.match(truncated.message, /最多识别前 12 张照片/);
});
