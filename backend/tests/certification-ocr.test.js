const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');

const {
  normalizeCreditCode,
  normalizePersonName,
  parseBusinessLicense,
  parseIdCard,
  recognizeBusinessLicense,
  recognizeIdCard
} = require('../src/services/certification-ocr-service');

const CREDIT_CODE = '91330106MA2B12345X';
const ID_NUMBER = '110101199001011234';
const LICENSE_NAME = '杭州云驰汽车服务有限公司';
const LEGAL_PERSON = '张三';
const FRONT_IMAGE = Buffer.from('test-id-front-image');
const BACK_IMAGE = Buffer.from('test-id-back-image');
const LICENSE_IMAGE = Buffer.from('test-license-image');

function licenseFields(overrides = {}) {
  return {
    licenseName: LICENSE_NAME,
    legalPerson: LEGAL_PERSON,
    creditCode: CREDIT_CODE,
    ...overrides
  };
}

async function rejectsHttpError(promise, status, code, message) {
  await assert.rejects(promise, (error) => {
    assert.equal(error.name, 'HttpError');
    assert.equal(error.status, status);
    assert.equal(error.code, code);
    if (message) assert.equal(error.message, message);
    assert.equal(error.data, null);
    return true;
  });
}

test('导出六个明确的 OCR API', () => {
  assert.deepEqual(
    [
      normalizeCreditCode,
      normalizePersonName,
      parseBusinessLicense,
      parseIdCard,
      recognizeBusinessLicense,
      recognizeIdCard
    ].map((fn) => typeof fn),
    ['function', 'function', 'function', 'function', 'function', 'function']
  );
});

test('normalizeCreditCode 仅去空白并大写，不擅改字符', () => {
  assert.equal(normalizeCreditCode(' 9133 0106 ma2b12345x '), CREDIT_CODE);
  assert.equal(normalizeCreditCode(`\n${CREDIT_CODE.slice(0, 8)}\t${CREDIT_CODE.slice(8)}`), CREDIT_CODE);
  assert.equal(normalizeCreditCode('91330106MA2B12345O'), '91330106MA2B12345O');
  assert.equal(normalizeCreditCode('91330106MA2B1234'), '');
  assert.equal(normalizeCreditCode(`${CREDIT_CODE}EXTRA`), '');
  assert.equal(normalizeCreditCode(null), '');
});

test('normalizePersonName 去除空白、常见标签和后续字段，拒绝号码原文', () => {
  assert.equal(normalizePersonName(' 张 三 '), '张三');
  assert.equal(normalizePersonName('姓名：张 三'), '张三');
  assert.equal(normalizePersonName('法定代表人: 张三'), '张三');
  assert.equal(normalizePersonName('张三公民身份号码110101199001011234'), '张三');
  assert.equal(normalizePersonName(`姓名：${ID_NUMBER}`), '');
  assert.equal(normalizePersonName(''), '');
});

test('parseBusinessLicense 解析 body.data JSON 字符串并规范化三字段', () => {
  const raw = {
    body: {
      code: '200',
      data: JSON.stringify(licenseFields({
        legalPerson: ' 张 三 ',
        creditCode: '9133 0106 MA2B12345X'
      }))
    }
  };

  assert.deepEqual(parseBusinessLicense(raw), {
    licenseName: LICENSE_NAME,
    legalPerson: LEGAL_PERSON,
    creditCode: CREDIT_CODE,
    confidence: null
  });
});

test('parseBusinessLicense 解析嵌套 data/kvInfo/kvDetails 及字段置信度', () => {
  const raw = {
    data: {
      kvInfo: {
        kvDetails: {
          name: { keyName: '企业名称', value: LICENSE_NAME, valueConfidence: 0.99 },
          legal: { keyName: '法定代表人', value: LEGAL_PERSON, valueConfidence: 76 },
          code: { keyName: '统一社会信用代码', value: CREDIT_CODE, valueConfidence: 92 }
        }
      }
    }
  };

  assert.deepEqual(parseBusinessLicense(raw), {
    licenseName: LICENSE_NAME,
    legalPerson: LEGAL_PERSON,
    creditCode: CREDIT_CODE,
    confidence: 0.76
  });
});

test('parseBusinessLicense 解析 blockInfo 文本和 prism_wordsInfo', () => {
  const blockRaw = {
    data: {
      blockInfo: {
        blockDetails: [
          { blockContent: `统一社会信用代码 ${CREDIT_CODE}`, blockConfidence: 0.91 },
          { blockContent: `企业名称：${LICENSE_NAME}`, blockConfidence: 0.94 },
          { blockContent: `法定代表人：${LEGAL_PERSON}`, blockConfidence: 0.88 }
        ]
      }
    }
  };
  assert.deepEqual(parseBusinessLicense(blockRaw), {
    licenseName: LICENSE_NAME,
    legalPerson: LEGAL_PERSON,
    creditCode: CREDIT_CODE,
    confidence: 0.88
  });

  const wordsRaw = {
    data: {
      prism_wordsInfo: [
        { word: '名称' }, { word: LICENSE_NAME },
        { word: '法定代表人' }, { word: LEGAL_PERSON },
        { word: '统一社会信用代码' }, { word: CREDIT_CODE }
      ]
    }
  };
  const wordsResult = parseBusinessLicense(wordsRaw);
  assert.equal(wordsResult.licenseName, LICENSE_NAME);
  assert.equal(wordsResult.legalPerson, LEGAL_PERSON);
  assert.equal(wordsResult.creditCode, CREDIT_CODE);
  assert.equal(wordsResult.confidence, null);
});

test('parseIdCard 支持对象和 JSON 字符串，只返回姓名与置信度', () => {
  const objectResult = parseIdCard({
    data: {
      name: ' 姓名：张 三 ',
      idNumber: ID_NUMBER,
      address: '浙江省杭州市某地址'
    }
  });
  assert.deepEqual(objectResult, { idName: '张三', confidence: null });
  assert.equal(JSON.stringify(objectResult).includes(ID_NUMBER), false);

  const stringResult = parseIdCard({
    body: {
      data: JSON.stringify({
        kvInfo: {
          kvDetails: {
            name: { keyName: '姓名', value: '张三', valueConfidence: 97 }
          }
        },
        idNumber: ID_NUMBER
      })
    }
  });
  assert.deepEqual(stringResult, { idName: '张三', confidence: 0.97 });
  assert.equal(JSON.stringify(stringResult).includes(ID_NUMBER), false);
});

test('置信度缺失返回 null，不虚构 0.99；低置信度原样保留给主服务', async () => {
  const unknown = parseBusinessLicense({ data: licenseFields() });
  assert.equal(unknown.confidence, null);

  const lowConfidenceRaw = {
    data: {
      licenseName: { value: LICENSE_NAME, valueConfidence: 0.91 },
      legalPerson: { value: LEGAL_PERSON, valueConfidence: 0.42 },
      creditCode: { value: CREDIT_CODE, valueConfidence: 0.99 }
    }
  };
  const low = await recognizeBusinessLicense(LICENSE_IMAGE, {
    recognizeLicense: async () => lowConfidenceRaw
  });
  assert.equal(low.confidence, 0.42);

  const idLow = await recognizeIdCard(FRONT_IMAGE, BACK_IMAGE, {
    recognizeIdFront: async () => ({ data: { name: LEGAL_PERSON, confidence: 0.55 } }),
    recognizeIdBack: async () => ({ body: { data: { issueAuthority: '某公安局' } } })
  });
  assert.deepEqual(idLow, { idName: LEGAL_PERSON, confidence: 0.55 });
});

test('无法识别或字段不完整时抛稳定 422，且不泄露报文和身份证号', async () => {
  const raw = {
    data: {
      name: '',
      idNumber: ID_NUMBER,
      secret: `raw-provider-payload-${ID_NUMBER}`
    }
  };

  const licenseError = await recognizeBusinessLicense(LICENSE_IMAGE, {
    recognizeLicense: async () => ({ data: { name: LICENSE_NAME } })
  }).then(() => null, (error) => error);
  assert.equal(licenseError.status, 422);
  assert.equal(licenseError.code, 'CERTIFICATION_OCR_UNREADABLE');
  assert.equal(licenseError.message, '未能识别证件信息，请重新上传清晰照片');

  const idError = await recognizeIdCard(FRONT_IMAGE, BACK_IMAGE, {
    recognizeIdFront: async () => raw,
    recognizeIdBack: async () => ({ data: {} })
  }).then(() => null, (error) => error);
  assert.ok(idError);
  assert.equal(idError.status, 422);
  assert.equal(idError.code, 'CERTIFICATION_OCR_UNREADABLE');
  const serialized = `${idError.name}:${idError.message}:${idError.code}:${idError.stack}`;
  assert.equal(serialized.includes(ID_NUMBER), false);
  assert.equal(serialized.includes('raw-provider-payload'), false);
});

test('注入执照和身份证正反面 provider，并校验图片透传', async () => {
  const calls = [];
  const options = { marker: 'injected-options' };

  const license = await recognizeBusinessLicense(LICENSE_IMAGE, {
    ...options,
    recognizeLicense: async (image, passedOptions) => {
      calls.push(['license', image]);
      assert.equal(passedOptions.marker, 'injected-options');
      return { data: licenseFields({ confidence: 0.98 }) };
    }
  });
  assert.equal(license.creditCode, CREDIT_CODE);

  const id = await recognizeIdCard(FRONT_IMAGE, BACK_IMAGE, {
    ...options,
    recognizeIdFront: async (image) => {
      calls.push(['front', image]);
      return { data: { name: LEGAL_PERSON, valueConfidence: 0.96 } };
    },
    recognizeIdBack: async (image) => {
      calls.push(['back', image]);
      return { data: { validPeriod: '2030.01.01-2050.01.01' } };
    }
  });

  assert.deepEqual(id, { idName: LEGAL_PERSON, confidence: 0.96 });
  assert.deepEqual(calls.map(([name]) => name), ['license', 'front', 'back']);
  assert.equal(calls[0][1], LICENSE_IMAGE);
  assert.equal(calls[1][1], FRONT_IMAGE);
  assert.equal(calls[2][1], BACK_IMAGE);
});

test('支持 recognizeIdCards 合并注入，只从人像面取姓名', async () => {
  let calls = 0;
  const result = await recognizeIdCard(FRONT_IMAGE, BACK_IMAGE, {
    recognizeIdCards: async (front, back) => {
      calls += 1;
      assert.equal(front, FRONT_IMAGE);
      assert.equal(back, BACK_IMAGE);
      return [
        { data: { name: LEGAL_PERSON, confidence: 0.93 } },
        { data: { issueAuthority: '公安局', idNumber: ID_NUMBER } }
      ];
    },
    recognizeIdFront: async () => { throw new Error('不应调用'); },
    recognizeIdBack: async () => { throw new Error('不应调用'); }
  });

  assert.equal(calls, 1);
  assert.deepEqual(result, { idName: LEGAL_PERSON, confidence: 0.93 });
  assert.equal(JSON.stringify(result).includes(ID_NUMBER), false);
});

test('供应商异常映射为脱敏 502/503，不保留原始异常文本', async () => {
  const secret = `provider-secret-${ID_NUMBER}-base64-image`;
  const unavailable = recognizeBusinessLicense(LICENSE_IMAGE, {
    recognizeLicense: async () => { throw new Error(secret); }
  });
  await rejectsHttpError(
    unavailable,
    502,
    'OCR_UNAVAILABLE',
    '证件识别服务暂时不可用，请稍后重试'
  );

  let caught;
  try {
    await recognizeBusinessLicense(LICENSE_IMAGE, {
      recognizeLicense: async () => { throw new Error(secret); }
    });
  } catch (error) {
    caught = error;
  }
  assert.ok(caught);
  assert.equal(`${caught.message}${caught.stack}`.includes(ID_NUMBER), false);
  assert.equal(`${caught.message}${caught.stack}`.includes('provider-secret'), false);

  await rejectsHttpError(
    recognizeIdCard(FRONT_IMAGE, BACK_IMAGE, {
      recognizeIdFront: async () => {
        const error = new Error(`InvalidAccessKeyId ${secret}`);
        error.code = 'InvalidAccessKeyId';
        throw error;
      },
      recognizeIdBack: async () => ({})
    }),
    503,
    'OCR_NOT_CONFIGURED',
    '证件 OCR 服务尚未配置或授权失败，请联系管理员'
  );
});

test('空图片在调用供应商前返回 400', async () => {
  let calls = 0;
  const options = { recognizeLicense: async () => { calls += 1; return {}; } };
  await rejectsHttpError(
    recognizeBusinessLicense(Buffer.alloc(0), options),
    400,
    'INVALID_CERTIFICATION_IMAGE'
  );
  await rejectsHttpError(
    recognizeIdCard(FRONT_IMAGE, null, {
      recognizeIdFront: async () => { calls += 1; return {}; }
    }),
    400,
    'INVALID_CERTIFICATION_IMAGE'
  );
  assert.equal(calls, 0);
});

test('默认 SDK 路径可注入 client 验证请求与响应，不访问真实 OCR', async () => {
  const uploaded = [];
  const client = {
    async recognizeBusinessLicenseAdvance(request) {
      assert.ok(request.imageURLObject instanceof Readable);
      for await (const chunk of request.imageURLObject) uploaded.push(chunk);
      return {
        statusCode: 200,
        body: { code: '200', data: JSON.stringify(licenseFields()) }
      };
    },
    async recognizeIdentityCardAdvance(request) {
      assert.ok(request.imageURLObject instanceof Readable);
      assert.ok(['face', 'back'].includes(request.side));
      return {
        statusCode: 200,
        body: { data: JSON.stringify({ name: LEGAL_PERSON, confidence: 0.9 }) }
      };
    }
  };

  const license = await recognizeBusinessLicense(LICENSE_IMAGE, { client });
  assert.equal(license.legalPerson, LEGAL_PERSON);
  assert.equal(Buffer.concat(uploaded).equals(LICENSE_IMAGE), true);

  const id = await recognizeIdCard(FRONT_IMAGE, BACK_IMAGE, { client });
  assert.deepEqual(id, { idName: LEGAL_PERSON, confidence: 0.9 });
});
