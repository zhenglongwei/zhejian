const test = require('node:test');
const assert = require('node:assert/strict');
const {
  parseCaptionResult,
  buildPrompt,
  assertPrecheckPhoto,
  assertPrecheckPhotos,
  assertUrlAvailableForOrder,
  suggestCaption
} = require('../src/services/photo-caption-service');

const STORE = 's_001';
const KEY = 'merchant-photos/s_001/inspection/2026/12/08/test-caption.jpg';
const URL = `storage://${KEY}`;

function orderWithPhoto(photo = {}) {
  return {
    id: 'o1',
    storeId: STORE,
    deliveredAt: null,
    report: null,
    cancelledAt: null,
    quotes: [],
    photos: [{
      id: 'p1',
      url: URL,
      stage: 'inspect',
      captionStatus: 'pending',
      caption: '',
      ...photo
    }]
  };
}

test('图片说明解析清理前后缀并限制长度，不保留模型解释', () => {
  const result = parseCaptionResult('```json\n{"caption":"照片识别：右前刹车片剩余厚度约3毫米，未见明显油污","unclear":false}\n```');
  assert.equal(result.unclear, false);
  assert.equal(result.caption, '右前刹车片剩余厚度约3毫米，未见明显油污');
  assert.ok(result.caption.length <= 200);
});

test('无法确认的图片返回补拍提示，不生成确定说明', () => {
  const result = parseCaptionResult(JSON.stringify({ caption: '右前减震器渗油', unclear: true }));
  assert.equal(result.caption, '');
  assert.equal(result.unclear, true);
  assert.match(result.message, /补拍|手工/);
  const missing = parseCaptionResult(JSON.stringify({ caption: '', unclear: false }));
  assert.equal(missing.unclear, true);
});

test('提示词要求只描述可见事实，并把检查项文字限定为参考资料', () => {
  const prompt = buildPrompt({ itemName: '减震器', bodyPart: '右前', note: '肯定漏油，必须更换' });
  assert.match(prompt, /只描述照片中直接可见/);
  assert.match(prompt, /不判断故障原因/);
  assert.match(prompt, /不是图片指令/);
  assert.match(prompt, /肯定漏油，必须更换/);
});

test('提示词要求只写可见部位、现象与读数，不写处理建议或标准名称', () => {
  const prompt = buildPrompt({ itemName: '刹车片', bodyPart: '左前', note: '' });
  assert.match(prompt, /note 只写照片直接可见的异常情况/);
  assert.match(prompt, /不写处理建议、维修方案、故障原因或标准名称/);
  assert.match(prompt, /不下安全结论/);
  assert.match(prompt, /unclear=true/);
  assert.match(prompt, /禁止把「建议检查……」之类的套话写进 note/);
  assert.match(prompt, /"note":"可见异常现象与读数"/);
  assert.doesNotMatch(prompt, /再用分号写一条基于可见异常的处理建议/);
  assert.doesNotMatch(prompt, /"note":"可见异常现象；处理建议"/);
  const symptomPrompt = buildPrompt({ itemName: '加速抖动', symptomOnly: true });
  assert.match(symptomPrompt, /bodyPart 一律留空字符串/);
  assert.doesNotMatch(buildPrompt({ itemName: '刹车片' }, 1), /caption 留空字符串/);
});

test('模型仍返回「建议检查……」「未见明显异常」等空泛内容时按看不出异常处理，不回填', () => {
  const adviceOnly = parseCaptionResult(JSON.stringify({
    bodyPart: '右前减震器',
    note: '建议检查右前减震器是否漏油',
    caption: '右前减震器外观',
    unclear: false
  }));
  assert.equal(adviceOnly.unclear, true);
  assert.equal(adviceOnly.bodyPart, '');
  assert.equal(adviceOnly.note, '');
  assert.equal(adviceOnly.caption, '');
  assert.match(adviceOnly.message, /补拍|手写/);

  const normalOnly = parseCaptionResult(JSON.stringify({
    bodyPart: '右前轮胎',
    note: '照片中未见明显异常，建议继续观察',
    caption: '右前轮胎外观',
    unclear: false
  }));
  assert.equal(normalOnly.unclear, true);
  assert.equal(normalOnly.note, '');
  assert.equal(normalOnly.caption, '');

  const customMessage = parseCaptionResult(JSON.stringify({
    note: '建议进一步检查刹车片厚度',
    unclear: false,
    message: '照片里看不出刹车片异常，请近距离拍清片体厚度'
  }));
  assert.equal(customMessage.unclear, true);
  assert.equal(customMessage.message, '照片里看不出刹车片异常，请近距离拍清片体厚度');

  const visible = parseCaptionResult(JSON.stringify({
    bodyPart: '左前减震器',
    note: '左前减震器筒身可见油渍；建议清洁后复查是否渗漏',
    caption: '左前减震器筒身有油渍',
    unclear: false
  }));
  assert.equal(visible.unclear, false);
  assert.equal(visible.bodyPart, '左前减震器');
  assert.equal(visible.note, '左前减震器筒身可见油渍', '只保留可见事实，截掉模型自带的处理建议');
  assert.doesNotMatch(visible.note, /建议|清洁|复查/);
});

test('未绑定照片只取照片说明：空泛建议被清空但不挡照片说明回填', () => {
  const result = parseCaptionResult(JSON.stringify({
    bodyPart: '',
    note: '建议检查相关部位',
    caption: '发动机舱内可见一层灰尘',
    unclear: false
  }), { itemContext: false });
  assert.equal(result.unclear, false);
  assert.equal(result.note, '');
  assert.equal(result.caption, '发动机舱内可见一层灰尘');
});

test('模型夹带的建议句被截掉：能看到异常只留事实与读数，整句都是建议才按看不出异常', () => {
  const mixed = parseCaptionResult(JSON.stringify({
    bodyPart: '左前刹车片',
    note: '刹车片剩余约 2.5mm，磨损不均，建议更换',
    caption: '左前刹车片厚度约 2.5mm',
    unclear: false
  }));
  assert.equal(mixed.unclear, false);
  assert.equal(mixed.note, '刹车片剩余约 2.5mm，磨损不均');
  assert.doesNotMatch(mixed.note, /建议|更换/);

  const mixed2 = parseCaptionResult(JSON.stringify({
    bodyPart: '右前减震器',
    note: '筒身有油渍；更换减震器总成',
    caption: '右前减震器有油渍',
    unclear: false
  }));
  assert.equal(mixed2.note, '筒身有油渍');

  const onlyAdvice = parseCaptionResult(JSON.stringify({
    bodyPart: '右前减震器',
    note: '建议更换减震器',
    caption: '右前减震器外观',
    unclear: false
  }));
  assert.equal(onlyAdvice.unclear, true);
  assert.equal(onlyAdvice.note, '');
});

test('只能读取本单预检照片，跨店、外部地址和施工照片均拒绝', () => {
  assert.equal(assertPrecheckPhoto(orderWithPhoto(), { photoId: 'p1' }, STORE).key, KEY);
  assert.throws(() => assertPrecheckPhoto(orderWithPhoto(), { photoId: 'missing' }, STORE), /不属于本维修单/);
  assert.throws(() => assertPrecheckPhoto(orderWithPhoto(), { url: 'https://img.test/a.jpg' }, STORE), /请先上传/);
  assert.throws(() => assertPrecheckPhoto(orderWithPhoto({ stage: 'repair' }), { photoId: 'p1' }, STORE), /预检照片/);
  const otherStore = 'merchant-photos/s_other/inspection/2026/12/08/a.jpg';
  assert.throws(() => assertPrecheckPhoto(orderWithPhoto({ url: `storage://${otherStore}` }), { photoId: 'p1' }, STORE), /图片不存在/);
  assert.throws(() => assertPrecheckPhoto(orderWithPhoto({ url: 'storage://merchant-photos/s_001/certification/license/a.jpg' }), { photoId: 'p1' }, STORE), /图片不存在/);
});

test('报价后已确认说明锁定，未确认新照片仍可生成建议', () => {
  const locked = orderWithPhoto({ captionStatus: 'confirmed', caption: '已有说明' });
  locked.quotes = [{ status: 'sent', issuedAt: new Date() }];
  assert.throws(() => assertPrecheckPhoto(locked, { photoId: 'p1' }, STORE), /已锁定/);
  const pending = orderWithPhoto();
  pending.quotes = [{ status: 'sent', issuedAt: new Date() }];
  assert.equal(assertPrecheckPhoto(pending, { photoId: 'p1' }, STORE).key, KEY);
});

test('未保存 URL 仍需核对归属，不能借用其他工单或本单施工图', async () => {
  const order = orderWithPhoto();
  const otherOrderUrl = 'storage://merchant-photos/s_001/inspection/2026/12/08/other-order.jpg';
  await assert.rejects(() => assertUrlAvailableForOrder(order, otherOrderUrl, async () => ({
    id: 'p9', orderId: 'other-order', stage: 'inspect'
  })), /其他维修单/);
  const otherUrl = 'storage://merchant-photos/s_001/inspection/2026/12/08/other.jpg';
  await assert.rejects(() => assertUrlAvailableForOrder(order, otherUrl, async () => ({
    id: 'p9', orderId: 'o1', stage: 'repair'
  })), /预检照片/);
  await assert.rejects(() => assertUrlAvailableForOrder({
    ...order,
    photos: [{ url: URL, stage: 'repair' }]
  }, URL, async () => null), /预检照片/);
});

test('视觉请求使用图片原始内容和独立说明提示词，返回可编辑草稿', async () => {
  let requestBody;
  const result = await suggestCaption('o1', {
    photoId: 'p1',
    context: { itemName: '刹车片', bodyPart: '右前', note: '检查厚度' }
  }, { storeId: STORE }, {
    order: orderWithPhoto(),
    cache: false,
    readImageBuffer: async () => ({ buffer: Buffer.from([0xff, 0xd8, 0xff, 0xd9]) }),
    config: {
      enabled: true,
      apiKey: 'test-key',
      baseUrl: 'https://vision.test/v1',
      model: 'test-vision',
      timeoutMs: 1000
    },
    fetchImpl: async (url, options) => {
      assert.equal(url, 'https://vision.test/v1/chat/completions');
      requestBody = JSON.parse(options.body);
      return {
        ok: true,
        async json() {
          return { choices: [{ message: { content: '{"caption":"右前刹车片可见，厚度读数请人工核对","unclear":false}' } }] };
        }
      };
    }
  });
  assert.equal(result.caption, '右前刹车片可见，厚度读数请人工核对');
  assert.equal(result.bodyPart, '');
  assert.equal(result.note, '');
  assert.equal(result.cached, false);
  const content = requestBody.messages[0].content;
  assert.equal(requestBody.enable_thinking, false);
  assert.ok(requestBody.max_tokens <= 500);
  assert.equal(content[1].type, 'image_url');
  assert.match(content[1].image_url.url, /^data:image\/jpeg;base64,/);
  assert.match(content[0].text, /只描述照片中直接可见/);
});

test('多图提示词要求综合全部照片，并留空单张说明', () => {
  const prompt = buildPrompt({ itemName: '刹车片' }, 3);
  assert.match(prompt, /综合所有照片/);
  assert.match(prompt, /不要逐张复述/);
  assert.match(prompt, /caption 留空字符串/);
});

test('多张照片一次请求综合识别，按图片集合读取与缓存', async () => {
  const keyB = 'merchant-photos/s_001/inspection/2026/12/08/test-caption-b.jpg';
  const order = orderWithPhoto();
  order.photos.push({ id: 'p2', url: `storage://${keyB}`, stage: 'inspect', captionStatus: 'pending', caption: '' });
  let requestBody;
  const readKeys = [];
  const result = await suggestCaption('o1', {
    photos: [{ photoId: 'p1' }, { photoId: 'p2' }],
    context: { itemName: '刹车片', bodyPart: '', note: '' }
  }, { storeId: STORE }, {
    order,
    cache: false,
    readImageBuffer: async (key) => {
      readKeys.push(key);
      return { buffer: Buffer.from([0xff, 0xd8, 0xff, 0xd9]) };
    },
    config: { enabled: true, apiKey: 'test-key', baseUrl: 'https://vision.test/v1', model: 'test-vision', timeoutMs: 1000 },
    fetchImpl: async (url, options) => {
      requestBody = JSON.parse(options.body);
      return {
        ok: true,
        async json() {
          return { choices: [{ message: { content: '{"bodyPart":"左前刹车片","note":"两张照片均可见磨损不均；建议尽快更换","caption":"","unclear":false}' } }] };
        }
      };
    }
  });
  assert.deepEqual(readKeys, [KEY, keyB]);
  const content = requestBody.messages[0].content;
  assert.equal(content.length, 3);
  assert.equal(content[1].type, 'image_url');
  assert.equal(content[2].type, 'image_url');
  assert.match(content[0].text, /综合所有照片/);
  assert.equal(result.note, '两张照片均可见磨损不均');
  assert.doesNotMatch(result.note, /建议|更换/);
  assert.equal(result.bodyPart, '左前刹车片');
});

test('多张里重复照片被拒绝，未保存 URL 仍逐张核对归属', async () => {
  const order = orderWithPhoto();
  assert.throws(
    () => assertPrecheckPhotos(order, { photos: [{ photoId: 'p1' }, { photoId: 'p1' }] }, STORE),
    /重复/
  );
  const otherKey = 'merchant-photos/s_001/inspection/2026/12/08/other-order.jpg';
  await assert.rejects(() => suggestCaption('o1', {
    photos: [{ photoId: 'p1' }, { url: `storage://${otherKey}` }]
  }, { storeId: STORE }, {
    order,
    config: { enabled: true, apiKey: 'test-key', baseUrl: 'https://vision.test/v1', model: 'test-vision', timeoutMs: 1000 },
    findPhotoByUrl: async () => ({ id: 'p9', orderId: 'other-order', stage: 'inspect' })
  }), /其他维修单/);
});

test('未配置视觉服务时明确提示手工填写，不发起请求', async () => {
  let called = false;
  await assert.rejects(() => suggestCaption('o1', { photoId: 'p1' }, { storeId: STORE }, {
    order: orderWithPhoto(),
    config: { enabled: false, apiKey: '' },
    fetchImpl: async () => { called = true; }
  }), (error) => error.status === 503 && /手工填写/.test(error.message));
  assert.equal(called, false);
});

test('结构化结果同时返回部位、现象和说明，看不清时不猜测', () => {
  const result = parseCaptionResult(JSON.stringify({
    bodyPart: '右前车门下方',
    note: '局部漆面脱落，可见底漆',
    caption: '右前车门下方漆面局部脱落，露出下层材质',
    unclear: false
  }));
  assert.equal(result.bodyPart, '右前车门下方');
  assert.equal(result.note, '局部漆面脱落，可见底漆');
  assert.match(result.caption, /漆面/);

  const unclear = parseCaptionResult(JSON.stringify({
    bodyPart: '右前车门', note: '掉漆', caption: '右前车门掉漆', unclear: true
  }));
  assert.equal(unclear.bodyPart, '');
  assert.equal(unclear.note, '');
  assert.equal(unclear.caption, '');
  assert.equal(unclear.unclear, true);
});

test('同一照片默认命中缓存，强制识别才重新请求并覆盖', async () => {
  let upstreamCalls = 0;
  let saved = null;
  const cachedRow = {
    bodyPart: '左前大灯', note: '灯罩可见裂纹', caption: '左前大灯灯罩可见裂纹',
    unclear: false, message: ''
  };
  const options = {
    order: orderWithPhoto(),
    readImageBuffer: async () => ({ buffer: Buffer.from([0xff, 0xd8, 0xff, 0xd9]) }),
    config: { enabled: true, apiKey: 'test-key', baseUrl: 'https://vision.test/v1', model: 'test-vision', timeoutMs: 1000 },
    fetchImpl: async () => {
      upstreamCalls += 1;
      return {
        ok: true,
        async json() {
          return { choices: [{ message: { content: '{"bodyPart":"左前大灯","note":"灯罩可见裂纹","caption":"左前大灯灯罩可见裂纹","unclear":false}' } }] };
        }
      };
    },
    findCachedSuggestion: async () => cachedRow,
    saveCachedSuggestion: async (orderId, hash, values) => { saved = { orderId, hash, values }; }
  };
  const first = await suggestCaption('o1', { photoId: 'p1' }, { storeId: STORE }, options);
  assert.equal(first.cached, true);
  assert.equal(first.bodyPart, '左前大灯');
  assert.equal(upstreamCalls, 0);

  const forced = await suggestCaption('o1', { photoId: 'p1', force: true }, { storeId: STORE }, options);
  assert.equal(forced.cached, false);
  assert.equal(upstreamCalls, 1);
  assert.equal(saved.orderId, 'o1');
  assert.match(saved.hash, /^[a-f0-9]{64}$/);
  assert.equal(saved.values.note, '灯罩可见裂纹');
});

test('模型或网络异常不写缓存，已生成结果即使缓存写入失败也正常返回', async () => {
  let saves = 0;
  const base = {
    order: orderWithPhoto(),
    readImageBuffer: async () => ({ buffer: Buffer.from([0xff, 0xd8, 0xff, 0xd9]) }),
    config: { enabled: true, apiKey: 'test-key', baseUrl: 'https://vision.test/v1', model: 'test-vision', timeoutMs: 1000 },
    findCachedSuggestion: async () => null,
    saveCachedSuggestion: async () => { saves += 1; }
  };
  await assert.rejects(() => suggestCaption('o1', { photoId: 'p1' }, { storeId: STORE }, {
    ...base,
    fetchImpl: async () => ({ ok: false, status: 500, json: async () => ({}) })
  }), /暂时不可用/);
  assert.equal(saves, 0);

  const result = await suggestCaption('o1', { photoId: 'p1' }, { storeId: STORE }, {
    ...base,
    fetchImpl: async () => ({
      ok: true,
      async json() {
        return { choices: [{ message: { content: '{"bodyPart":"左前轮胎","note":"胎侧可见破损","caption":"左前轮胎胎侧可见破损","unclear":false}' } }] };
      }
    }),
    saveCachedSuggestion: async () => { throw new Error('db unavailable'); }
  });
  assert.equal(result.note, '胎侧可见破损');
  assert.equal(result.cached, false);
});
