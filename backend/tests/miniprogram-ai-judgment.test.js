const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  requiresIndividualReview,
  stageLabel,
  confidenceLabel,
  riskLabel,
  statusLabel
} = require('../../constants/ai-judgment');

const ROOT = path.resolve(__dirname, '../..');

test('小程序端判断口径与后端一致：低把握、安全、价格必须逐项过目', () => {
  assert.equal(requiresIndividualReview({ risk: 'safety', confidence: 'high' }), true);
  assert.equal(requiresIndividualReview({ risk: 'price', confidence: 'medium' }), true);
  assert.equal(requiresIndividualReview({ risk: '', confidence: 'low' }), true);
  assert.equal(requiresIndividualReview({ risk: '', confidence: 'medium' }), false);
  assert.equal(stageLabel('precheck'), '预检');
  assert.equal(stageLabel('teardown'), '拆检');
  assert.equal(confidenceLabel('low'), '把握低');
  assert.equal(riskLabel('price'), '涉及价格');
  assert.equal(riskLabel(''), '');
  assert.equal(statusLabel('rejected'), '已否决');
});

test('小程序端提供 AI 判断的查询、确认与否决入口', () => {
  const source = fs.readFileSync(path.join(ROOT, 'services/api.js'), 'utf8');
  assert.match(source, /function listAiJudgments/);
  assert.match(source, /function decideAiJudgment\b/);
  assert.match(source, /function decideAiJudgments\b/);
  assert.match(source, /ai-judgments/);
  assert.match(source, /listAiJudgments,\s*decideAiJudgment,\s*decideAiJudgments,/);
});

test('前后端权限表都登记了 AI 判断写入权限', () => {
  const backend = fs.readFileSync(path.join(ROOT, 'backend/src/domain/permissions.js'), 'utf8');
  const miniprogram = fs.readFileSync(path.join(ROOT, 'constants/permissions.js'), 'utf8');
  assert.match(backend, /AI_JUDGMENT_WRITE: 'ai-judgment:write'/);
  assert.match(miniprogram, /AI_JUDGMENT_WRITE: 'ai-judgment:write'/);
  assert.match(miniprogram, /aiJudgmentWrite: PERMISSIONS\.AI_JUDGMENT_WRITE/);
});

test('权限新增后员工仍可完成判断，员工管理仍只归老板', () => {
  const { PERMISSIONS, can } = require('../../constants/permissions');
  const backend = require('../src/domain/permissions');
  assert.equal(can('staff', PERMISSIONS.AI_JUDGMENT_WRITE), true);
  assert.equal(can('owner', PERMISSIONS.AI_JUDGMENT_WRITE), true);
  assert.equal(can('staff', PERMISSIONS.EMPLOYEE_MANAGE), false);
  assert.equal(backend.can('staff', backend.PERMISSIONS.AI_JUDGMENT_WRITE), true);
  assert.equal(backend.can('staff', backend.PERMISSIONS.EMPLOYEE_MANAGE), false);
});
