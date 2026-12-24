const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const CONFIG_PATH = path.resolve(__dirname, '../src/config.js');
const HIGHER_PRIORITY = [
  'OWNER_QA_BASE_URL', 'OWNER_QA_API_KEY',
  'WORK_AI_BASE_URL', 'WORK_AI_API_KEY',
  'QUOTE_AI_BASE_URL', 'QUOTE_AI_API_KEY',
  'REPORT_AI_BASE_URL', 'REPORT_AI_API_KEY',
  'PHOTO_CAPTION_BASE_URL', 'PHOTO_CAPTION_API_KEY'
];
const TOUCHED = HIGHER_PRIORITY.concat(['DASHSCOPE_API_KEY']);

function loadConfigFresh() {
  delete require.cache[require.resolve(CONFIG_PATH)];
  return require(CONFIG_PATH);
}

test('车主问答 AI 未单独配置时回退到门店文本模型 DASHSCOPE，不再 503', (t) => {
  const originals = {};
  TOUCHED.forEach((key) => { originals[key] = process.env[key]; });
  t.after(() => {
    TOUCHED.forEach((key) => {
      if (originals[key] === undefined) delete process.env[key];
      else process.env[key] = originals[key];
    });
    delete require.cache[require.resolve(CONFIG_PATH)];
  });

  // 高优先级键置空（已定义，dotenv 不会覆盖），只留 DASHSCOPE。
  HIGHER_PRIORITY.forEach((key) => { process.env[key] = ''; });
  process.env.DASHSCOPE_API_KEY = 'sentinel-key';
  const config = loadConfigFresh();
  assert.equal(config.ownerQa.apiKey, 'sentinel-key');
  assert.equal(config.ownerQa.baseUrl, 'https://dashscope.aliyuncs.com/compatible-mode/v1');
  assert.equal(config.ownerQa.model, 'qwen-plus');

  // 显式 OWNER_QA 配置优先于 DASHSCOPE。
  process.env.OWNER_QA_API_KEY = 'explicit-key';
  process.env.OWNER_QA_BASE_URL = 'https://owner.example/v1/';
  const explicit = loadConfigFresh();
  assert.equal(explicit.ownerQa.apiKey, 'explicit-key');
  assert.equal(explicit.ownerQa.baseUrl, 'https://owner.example/v1');
});