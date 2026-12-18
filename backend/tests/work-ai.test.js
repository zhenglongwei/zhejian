const test = require('node:test');
const assert = require('node:assert/strict');
const {
  handleWorkAi,
  assertMutableTarget,
  localEvidenceAudit,
  buildNotePrompt,
  parseNote,
  parseVisionChecks,
  normalizeRequestedPhotos,
  assertUnknownUrlsAvailable
} = require('../src/services/work-ai-service');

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

test('硬性缺项不包含“逐项完工确认”，并与画面建议分开', () => {
  const order = makeOrder();
  const target = assertMutableTarget(order, { quoteLineId: 'l1' });
  const missing = localEvidenceAudit(target.line, target.work, {
    note: '', oldPartsStatus: '', oldPartsNote: '', photos: []
  }, []);
  assert.deepEqual(missing.missing.sort(), ['新件照', '旧件依据或选择无旧件', '旧件去向', '完工照'].sort(), '空白说明由完工时自动生成，不再列为硬性缺项');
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
  assert.ok(result.missing.includes('完工照'));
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
