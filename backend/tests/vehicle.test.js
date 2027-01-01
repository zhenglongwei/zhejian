const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeVin, isValidVin, formatVehicleModel } = require('../src/domain/vin');
const { normalizePlate } = require('../src/domain/plate');
const { intakeSchema, vinDecodeSchema } = require('../src/schemas/order');
const { vehicleProfileData, updateIntake } = require('../src/services/order-service');
const prisma = require('../src/lib/prisma');
const { mapAliyunVinResult, decodeVin } = require('../src/services/vin-decode-service');
const { extractVin, extractPlate, extractOwnerName, hasSupportedImageSignature, recognizeVehicleImage } = require('../src/services/vehicle-ocr.service');
const { hasOcrCredentialConfiguration } = require('../src/lib/aliyun-clients');
const { toOrderView } = require('../src/domain/view');

const VIN = 'LSVAM4187C2184847';

function intakeInput(vin) {
  return {
    plate: '浙A12345',
    vin,
    brand: '大众',
    model: '帕萨特',
    mileage: '50000',
    demand: '保养'
  };
}

test('VIN 统一去空格和大写，并拒绝 I/O/Q 与非 17 位', () => {
  assert.equal(normalizeVin(` ${VIN.toLowerCase()} `), VIN);
  assert.equal(normalizeVin(`L S V A M 4 1 8 7 C 2 1 8 4 8 4 7\n`), VIN);
  assert.equal(isValidVin(VIN), true);
  assert.equal(isValidVin('LSVAM4187C218484I'), false);
  assert.equal(isValidVin('LSVAM4187C218484O'), false);
  assert.equal(isValidVin('LSVAM4187C218484Q'), false);
  assert.equal(isValidVin('LSVAM4187C218484'), false);
  assert.equal(formatVehicleModel('3系', '2021'), '3系 2021款');
  assert.equal(formatVehicleModel('3系 2021款', '2021'), '3系 2021款');
});

test('intake 旧请求没有 vin 字段；显式空串保留为清空，合法 VIN 自动大写', () => {
  const oldRequest = intakeInput(undefined);
  delete oldRequest.vin;
  const oldResult = intakeSchema.parse(oldRequest);
  assert.equal(oldResult.vin, undefined);
  assert.equal(Object.prototype.hasOwnProperty.call(oldResult, 'vin'), false);

  const cleared = intakeSchema.parse(intakeInput('   '));
  assert.equal(cleared.vin, '');
  assert.deepEqual(vehicleProfileData(cleared), { brand: '大众', model: '帕萨特', vin: '' });

  const normalized = intakeSchema.parse(intakeInput(` ${VIN.toLowerCase()} `));
  assert.equal(normalized.vin, VIN);
  assert.equal(vehicleProfileData(oldResult).vin, undefined);
  assert.equal(Object.prototype.hasOwnProperty.call(vehicleProfileData(oldResult), 'vin'), false);

  assert.equal(intakeSchema.safeParse(intakeInput('LSVAM4187C218484I')).success, false);
  assert.equal(intakeSchema.safeParse(intakeInput('123')).success, false);
  assert.equal(intakeSchema.safeParse(intakeInput('LSVAM4187U2184840')).success, false, '第10位 U 不是合法年份码');
  assert.equal(isValidVin('LSVAM4187C2184840'), true);

  const compactPlate = intakeSchema.parse({ ...intakeInput(undefined), plate: '浙A12345' });
  const spacedPlate = intakeSchema.parse({ ...intakeInput(undefined), plate: '浙A·12345' });
  assert.equal(compactPlate.plate, '浙A·12345');
  assert.equal(spacedPlate.plate, compactPlate.plate);
  assert.equal(normalizePlate('浙AD12345'), '浙A·D12345');
  assert.equal(normalizePlate('测A·12345'), '测A·12345');
  assert.equal(vinDecodeSchema.safeParse({ vin: '' }).success, false);
});

test('VIN 视图回显档案值，旧档案缺失时返回空串', () => {
  const baseOrder = {
    id: 'o1',
    plateNumber: '浙A12345',
    ownerRequest: '',
    inspectState: 'none',
    createdAt: new Date('2026-12-05T08:00:00Z'),
    quotes: [],
    audits: [],
    cases: []
  };
  assert.equal(toOrderView({ ...baseOrder, vehicle: { vin: VIN } }).vin, VIN);
  assert.equal(toOrderView({ ...baseOrder, vehicle: {} }).vin, '');
});

test('updateIntake 切换已有车牌车辆时有值才更新，空白不覆盖已有 VIN', async (t) => {
  const originalTransaction = prisma.$transaction;
  const originalRaw = prisma.$queryRaw;
  const originalFindFirst = prisma.repairOrder.findFirst;
  t.after(() => {
    prisma.$transaction = originalTransaction;
    prisma.$queryRaw = originalRaw;
    prisma.repairOrder.findFirst = originalFindFirst;
  });
  prisma.repairOrder.findFirst = async () => order;

  const updates = [];
  const deleted = [];
  const existingVehicle = { id: 'v2', vin: 'EXISTING_VIN', brand: '旧品牌', model: '旧车型' };
  const order = {
    id: 'o1',
    storeId: 's1',
    vehicleId: 'v1',
    intakeLocked: false,
    deliveredAt: null,
    report: null,
    vehicle: { id: 'v1', plateNumber: 'PENDING_o1' },
    quotes: []
  };
  const tx = {
    $queryRaw: async () => [],
    repairOrder: {
      async findFirst() { return order; },
      async update() { return order; }
    },
    vehicle: {
      async findFirst() { return { ...existingVehicle, plateNumber: '浙A·12345' }; },
      async update({ data }) { updates.push(data); return { ...existingVehicle, ...data }; },
      async delete({ where }) { deleted.push(where.id); return {}; }
    },
    auditTrail: { async create() { return {}; } }
  };
  prisma.$queryRaw = async () => [];
  prisma.$transaction = async (callback) => callback(tx);

  const payload = { ...intakeInput(), vin: undefined, expectedDeliveryAt: null };
  await updateIntake('o1', payload, { storeId: 's1', employeeId: 'u1', actorName: '员工' });
  assert.deepEqual(updates[0], { brand: '大众', model: '帕萨特' });

  // 空白表示这次没填，不能把车辆已有的车架号抹掉。
  payload.vin = '';
  await updateIntake('o1', payload, { storeId: 's1', employeeId: 'u1', actorName: '员工' });
  assert.deepEqual(updates[1], { brand: '大众', model: '帕萨特' });

  payload.vin = VIN;
  await updateIntake('o1', payload, { storeId: 's1', employeeId: 'u1', actorName: '员工' });
  assert.deepEqual(updates[2], { brand: '大众', model: '帕萨特', vin: VIN });

  order.vehicleId = 'v2';
  payload.vin = undefined;
  await updateIntake('o1', payload, { storeId: 's1', employeeId: 'u1', actorName: '员工' });
  assert.deepEqual(updates[3], {
    plateNumber: '浙A·12345',
    brand: '大众',
    model: '帕萨特'
  });
  assert.equal(normalizePlate('浙A12345'), updates[3].plateNumber);
  assert.equal(Object.prototype.hasOwnProperty.call(updates[3], 'vin'), false);
  assert.deepEqual(deleted, ['v1', 'v1', 'v1']);
});

test('云市场响应兼容嵌套车系字段，车型由车系和年款组成且不重复', () => {
  const mapped = mapAliyunVinResult({
    code: 200,
    data: {
      carlist: [{
        brand_name: '宝马',
        series_name: '3系',
        yeartype: '2021款',
        engine_model: 'B48B20C',
        chassis_code: 'G28',
        displacement: '2.0T',
        gearbox_type: '8AT',
        name: '2021款 325Li M运动套装'
      }]
    }
  });
  assert.equal(mapped.brand, '宝马');
  assert.equal(mapped.series, '3系');
  assert.equal(mapped.modelYear, '2021');
  assert.equal(mapped.model, '3系 2021款');
  assert.equal(mapped.engineModel, 'B48B20C');
  assert.equal(mapped.chassisCode, 'G28');
  assert.equal(mapped.displacement, '2.0T');
  assert.equal(mapped.gearbox, '8AT');

  const fromName = mapAliyunVinResult({ data: { name: '宝马 3系 2022款 320Li' } });
  assert.equal(fromName.brand, '宝马');
  assert.equal(fromName.series, '3系');
  assert.equal(fromName.modelYear, '2022');
  assert.equal(fromName.model, '3系 2022款');
});

test('生产云市场真实返回（data.info 全小写键 enginemodel/fueltype/yeartype/typename）能解析出车型配置', () => {
  // 截取 2027-01-01 生产配置直调接口的真实结构（节省篇幅只保留相关字段）
  const mapped = mapAliyunVinResult({
    code: '0',
    msg: '成功',
    data: {
      result: 1,
      info: {
        vin: 'LFV5A24G6H3016521',
        brand: '奥迪',
        typename: '奥迪A6L',
        yeartype: '2017',
        enginemodel: 'CLX',
        chassis: null,
        displacement: '2.5L',
        gearbox: 'CVT无级变速(模拟8挡)',
        geartype: '无级变速箱(CVT)',
        fueltype: '汽油',
        engine: '',
        name: '奥迪A6L 2017款 30 FSI 舒适型'
      }
    }
  });
  assert.equal(mapped.brand, '奥迪');
  assert.equal(mapped.series, '奥迪A6L');
  assert.equal(mapped.modelYear, '2017');
  assert.equal(mapped.engineModel, 'CLX');
  assert.equal(mapped.displacement, '2.5L');
  assert.equal(mapped.gearbox, 'CVT无级变速(模拟8挡)');
  assert.equal(mapped.fuelType, 'petrol');
});

test('云市场返回 engineNumber/classis 等别名键也能映射出发动机与车系', () => {
  const mapped = mapAliyunVinResult({
    code: '0',
    data: {
      info: {
        brand: '奔驰',
        classis: 'E级',
        yearType: '2022',
        engineNumber: '264 920',
        gearBox: '9AT',
        displacement: '2.0T'
      }
    }
  });
  assert.equal(mapped.brand, '奔驰');
  assert.equal(mapped.series, 'E级');
  assert.equal(mapped.modelYear, '2022');
  assert.equal(mapped.engineModel, '264 920');
  assert.equal(mapped.gearbox, '9AT');
  assert.equal(mapped.displacement, '2.0T');
});

test('本店同 VIN 完整档案优先，不调用云市场', async () => {
  let queryCalled = false;
  const db = {
    vehicle: {
      async findFirst(args) {
        queryCalled = true;
        assert.equal(args.where.storeId, 's1');
        assert.equal(args.where.vin, VIN);
        return { brand: '宝马', model: '3系 2021款' };
      }
    }
  };
  const result = await decodeVin('s1', VIN.toLowerCase(), {
    db,
    appCode: '',
    fetchImpl: async () => {
      throw new Error('must not fetch');
    }
  });
  assert.equal(queryCalled, true);
  assert.equal(result.source, 'local');
  assert.equal(result.vin, VIN);
  assert.equal(result.brand, '宝马');
  assert.equal(result.model, '3系 2021款');
  assert.equal(result.series, '3系');
  assert.equal(result.modelYear, '2021');
});

test('未配置 APPCODE 返回指定 503 中文提示', async () => {
  const db = { vehicle: { findFirst: async () => null } };
  await assert.rejects(
    decodeVin('s1', VIN, { db, appCode: '' }),
    (error) => error.status === 503
      && error.message === '车型解析服务尚未配置，请手工填写品牌与车型'
  );
});

test('云市场查询使用 APPCODE，返回约定字段且不暴露密钥', async () => {
  const db = { vehicle: { findFirst: async () => null } };
  let requestUrl;
  let authorization;
  const result = await decodeVin('s1', VIN, {
    db,
    appCode: 'test-appcode',
    host: 'https://vin.example.test',
    path: '/vin/query/v2',
    fetchImpl: async (url, options) => {
      requestUrl = new URL(url);
      authorization = options.headers.Authorization;
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({
            code: '0',
            data: { brand: '奥迪', series: 'A4L', year: '2023' }
          });
        }
      };
    }
  });
  assert.equal(requestUrl.searchParams.get('vin'), VIN);
  assert.equal(authorization, 'APPCODE test-appcode');
  assert.deepEqual(result, {
    vin: VIN,
    brand: '奥迪',
    model: 'A4L 2023款',
    series: 'A4L',
    modelYear: '2023',
    engineModel: '',
    chassisCode: '',
    displacement: '',
    gearbox: '',
    fuelType: '',
    source: 'aliyun'
  });
  assert.equal(JSON.stringify(result).includes('test-appcode'), false);
});

test('recognizeVehicleImage 未配置视觉通道时立即 503', async () => {
  const png = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d
  ]);
  let fetchCalls = 0;
  const options = {
    visionConfig: { enabled: false, apiKey: '' },
    visionFetch: async () => { fetchCalls += 1; return { ok: true }; }
  };

  for (const type of ['plate', 'vin']) {
    await assert.rejects(
      recognizeVehicleImage(type, png, options),
      (error) => error.status === 503
        && error.code === 'OCR_NOT_CONFIGURED'
        && error.message === 'OCR 服务尚未配置，请手工填写'
    );
  }
  assert.equal(fetchCalls, 0);
});

test('视觉通道一次调用同时识别车牌和车架号，并校验返回结构', async () => {
  const png = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d
  ]);
  let requestBody;
  let fetchCalls = 0;
  const result = await recognizeVehicleImage('plate', png, {
    visionConfig: {
      enabled: true,
      apiKey: 'test-vision-key',
      baseUrl: 'https://vision.example.test/v1',
      model: 'qwen-test',
      timeoutMs: 1000
    },
    visionFetch: async (url, options) => {
      fetchCalls += 1;
      requestBody = JSON.parse(options.body);
      return {
        ok: true,
        async json() {
          return {
            choices: [{ message: { content: '```json\n{"plate":"浙A·12345","vin":"LSVAM4187C2184847","owner":"张三"}\n```' } }]
          };
        }
      };
    }
  });
  assert.equal(fetchCalls, 1);
  assert.equal(result.plate, '浙A12345');
  assert.equal(result.vin, VIN);
  assert.equal(result.ownerName, '张三');
  assert.equal(result.provider, 'dashscope-vision');
  assert.equal(requestBody.model, 'qwen-test');
  assert.equal(requestBody.messages[0].content[1].image_url.url.startsWith('data:image/jpeg;base64,'), true);
  assert.equal(JSON.stringify(requestBody).includes('test-vision-key'), false);
});

test('视觉通道只识别到车架号时也正常返回，不编造车牌', async () => {
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]);
  const result = await recognizeVehicleImage('vin', jpeg, {
    visionConfig: { enabled: true, apiKey: 'test', baseUrl: 'https://vision.example.test', timeoutMs: 1000 },
    visionFetch: async () => ({
      ok: true,
      async json() { return { choices: [{ message: { content: `{"plate":"","vin":"${VIN}"}` } }] }; }
    })
  });
  assert.equal(result.vin, VIN);
  assert.equal(result.plate, undefined);

  await assert.rejects(recognizeVehicleImage('plate', jpeg, {
    visionConfig: { enabled: true, apiKey: 'test', baseUrl: 'https://vision.example.test', timeoutMs: 1000 },
    visionFetch: async () => ({
      ok: true,
      async json() { return { choices: [{ message: { content: '{"plate":"","vin":""}' } }] }; }
    })
  }), (error) => error.status === 422);
});

test('OCR 凭据检测兼容 AK、ECS、OIDC、Credentials URI 和默认链开关', () => {
  const empty = { env: {}, aliyun: {}, fileExists: () => false, homeDir: '/no-home' };
  assert.equal(hasOcrCredentialConfiguration(empty), false);
  assert.equal(hasOcrCredentialConfiguration({
    ...empty,
    aliyun: { accessKeyId: 'id', accessKeySecret: 'secret' }
  }), true);
  assert.equal(hasOcrCredentialConfiguration({
    ...empty,
    aliyun: { ecsRamRoleName: 'role' }
  }), true);
  assert.equal(hasOcrCredentialConfiguration({
    ...empty,
    env: { ALIBABA_CLOUD_CREDENTIALS_URI: 'http://127.0.0.1/credentials' }
  }), true);
  assert.equal(hasOcrCredentialConfiguration({
    ...empty,
    env: {
      ALIBABA_CLOUD_ROLE_ARN: 'acs:ram::1:role/test',
      ALIBABA_CLOUD_OIDC_PROVIDER_ARN: 'acs:ram::1:oidc-provider/test',
      ALIBABA_CLOUD_OIDC_TOKEN_FILE: '/tmp/token'
    }
  }), true);
  assert.equal(hasOcrCredentialConfiguration({
    ...empty,
    env: { ALIYUN_OCR_USE_DEFAULT_CREDENTIAL_CHAIN: 'true' }
  }), true);
});

test('OCR 文本可提取车牌和 17 位 VIN，并校验图片文件头', () => {
  assert.equal(extractPlate({ data: { prism_wordsInfo: [{ word: '车牌号码 浙A·12345' }] } }), '浙A12345');
  assert.equal(extractVin({ data: { prism_wordsInfo: [{ word: `车架号 ${VIN}` }] } }), VIN);
  assert.equal(extractVin({ content: `LSVA M418 7C21 84847` }), VIN);
  // 模型把 0 写成字母 O、或在 VIN 中混入分隔符时仍能纠正出合法 VIN
  assert.equal(extractVin({ vin: 'LSVAM4187C218484O' }), 'LSVAM4187C2184840');
  assert.equal(extractVin({ vin: 'LSVAM4187C.2184847' }), VIN);
  // 更长的字母数字串（如发动机号）不会被截断成 17 位 VIN
  assert.equal(extractVin({ content: '发动机号 ABC1234567890123456' }), '');
  // 行驶证“所有人”：个人或单位都保留，去掉标签；识别不到返回空
  assert.equal(extractOwnerName({ owner: '张三' }), '张三');
  assert.equal(extractOwnerName({ ownerName: '所有人：杭州某某汽车服务有限公司' }), '杭州某某汽车服务有限公司');
  assert.equal(extractOwnerName({ owner: '' }), '');
  assert.equal(extractOwnerName({ plate: '浙A12345' }), '');
  assert.equal(hasSupportedImageSignature(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0])), true);
  assert.equal(hasSupportedImageSignature(Buffer.from('not an image')), false);
});
