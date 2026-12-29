const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');

process.env.NODE_ENV = 'test';
process.env.AUTH_MODE = 'mock';
process.env.MOCK_STORE_ID = 's1';
process.env.MOCK_EMPLOYEE_ID = 'u1';

const app = require('../src/app');
const prisma = require('../src/lib/prisma');
const vehicleOcr = require('../src/services/vehicle-ocr.service');
const vinDecode = require('../src/services/vin-decode-service');
const storage = require('../src/services/storage-service');
const { HttpError } = require('../src/lib/http-error');

let server;
let baseUrl;
let apiOrigin;

test.before(async () => {
  prisma.employee.findFirst = async () => ({
    id: 'u1',
    storeId: 's1',
    name: '测试员工',
    roles: 'advisor',
    store: { id: 's1', status: 'active' }
  });
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  baseUrl = `http://127.0.0.1:${server.address().port}/api/v1/merchant`;
  apiOrigin = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await prisma.$disconnect();
});

test('签名图片允许微信 WebView 跨域加载', async (t) => {
  const originalRead = storage.readImage;
  t.after(() => { storage.readImage = originalRead; });
  storage.readImage = async () => ({
    buffer: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
    contentType: 'image/jpeg'
  });

  const response = await fetch(`${apiOrigin}/api/v1/files/image?key=merchant-photos/s1/intake/test.jpg&expires=9999999999&signature=valid`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'image/jpeg');
  assert.equal(response.headers.get('cross-origin-resource-policy'), 'cross-origin');
});

test('错误图片签名仍返回 403', async () => {
  const response = await fetch(`${apiOrigin}/api/v1/files/image?key=merchant-photos/s1/intake/test.jpg&expires=9999999999&signature=invalid`);
  assert.equal(response.status, 403);
});

test('证件路径不能进入通用图片签名和读取通道', async () => {
  const storage = require('../src/services/storage-service');
  const key = 'merchant-photos/s1/certification/2026/12/08/license.jpg';
  assert.throws(() => storage.signDownloadUrl(key, 's1'), (error) => error.status === 404);
  assert.equal(storage.displayUrl(`storage://${key}`, 's1'), '');
  const signature = storage.verifySignedUrl;
  const expires = Math.floor(Date.now() / 1000) + 3600;
  const crypto = require('node:crypto');
  const config = require('../src/config');
  const valid = crypto.createHmac('sha256', config.jwtSecret || 'zhejian-local-development-image-secret')
    .update(`${key}:${expires}`).digest('hex');
  assert.equal(signature(key, expires, valid), true);
  const response = await fetch(`${apiOrigin}/api/v1/files/image?key=${encodeURIComponent(key)}&expires=${expires}&signature=${valid}`);
  assert.equal(response.status, 404);
});

async function postOcr(type, includeImage = true) {
  const form = new FormData();
  form.append('type', type);
  if (includeImage) {
    form.append('image', new Blob([Buffer.from([0x89, 0x50, 0x4e, 0x47])], { type: 'image/png' }), 'ocr.png');
  }
  return fetch(`${baseUrl}/vehicle/ocr`, { method: 'POST', body: form });
}

test('POST /vehicle/ocr 接收单文件并返回统一 sendData 结构', async (t) => {
  const original = vehicleOcr.recognizeVehicleImage;
  t.after(() => { vehicleOcr.recognizeVehicleImage = original; });
  vehicleOcr.recognizeVehicleImage = async (type, buffer) => {
    assert.equal(type, 'plate');
    assert.equal(Buffer.isBuffer(buffer), true);
    assert.equal(buffer.length, 4);
    return { type: 'plate', plate: '浙A12345' };
  };

  const response = await postOcr('plate');
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.code, 0);
  assert.deepEqual(body.data, { type: 'plate', plate: '浙A12345' });
});

test('OCR 未识别时返回 422 和可展示中文提示', async (t) => {
  const original = vehicleOcr.recognizeVehicleImage;
  t.after(() => { vehicleOcr.recognizeVehicleImage = original; });
  vehicleOcr.recognizeVehicleImage = async () => {
    throw new HttpError(422, '未识别到车架号，请手工填写', 'VIN_NOT_RECOGNIZED');
  };

  const response = await postOcr('vin');
  assert.equal(response.status, 422);
  const body = await response.json();
  assert.equal(body.code, 'VIN_NOT_RECOGNIZED');
  assert.match(body.message, /手工填写/);
});

test('OCR 缺少图片或类型非法时返回 400', async () => {
  const missingImage = await postOcr('plate', false);
  assert.equal(missingImage.status, 400);
  assert.match((await missingImage.json()).message, /图片/);

  const invalidType = await postOcr('unknown');
  assert.equal(invalidType.status, 400);
  assert.match((await invalidType.json()).message, /类型/);
});

test('POST /vehicle/ocr 透传 fields 限定仪表只识别缺失字段', async (t) => {
  const original = vehicleOcr.recognizeVehicleImage;
  t.after(() => { vehicleOcr.recognizeVehicleImage = original; });
  let received = null;
  vehicleOcr.recognizeVehicleImage = async (type, buffer, options) => {
    received = { type, options };
    return { type, fuelLevel: '半箱油' };
  };

  const form = new FormData();
  form.append('type', 'fuel_level');
  form.append('fields', 'fuelLevel');
  form.append('image', new Blob([Buffer.from([0x89, 0x50, 0x4e, 0x47])], { type: 'image/png' }), 'ocr.png');
  const response = await fetch(`${baseUrl}/vehicle/ocr`, { method: 'POST', body: form });
  assert.equal(response.status, 200);
  assert.equal(received.type, 'fuel_level');
  assert.deepEqual(received.options.fields, ['fuelLevel']);
});

test('POST /vehicle/vin-decode 校验并规范化 VIN，返回解析结果', async (t) => {
  const original = vinDecode.decodeVin;
  t.after(() => { vinDecode.decodeVin = original; });
  const vin = 'LSVAM4187C2184847';
  vinDecode.decodeVin = async (storeId, input) => {
    assert.equal(storeId, 's1');
    assert.equal(input, vin);
    return { vin, brand: '大众', model: '帕萨特 2021款', series: '帕萨特', modelYear: '2021', source: 'local' };
  };

  const response = await fetch(`${baseUrl}/vehicle/vin-decode`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ vin: ` ${vin.toLowerCase()} ` })
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.data.source, 'local');
  assert.equal(body.data.vin, vin);

  const invalid = await fetch(`${baseUrl}/vehicle/vin-decode`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ vin: 'INVALID' })
  });
  assert.equal(invalid.status, 400);
  assert.match((await invalid.json()).message, /17 位/);
});
