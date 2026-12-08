const test = require('node:test');
const assert = require('node:assert/strict');
const {
  parseCaptionResult,
  buildPrompt,
  assertPrecheckPhoto,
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
  const content = requestBody.messages[0].content;
  assert.equal(content[1].type, 'image_url');
  assert.match(content[1].image_url.url, /^data:image\/jpeg;base64,/);
  assert.match(content[0].text, /只描述照片中直接可见/);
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
