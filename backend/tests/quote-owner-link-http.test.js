const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');

process.env.NODE_ENV = 'test';
process.env.AUTH_MODE = 'mock';
process.env.MOCK_STORE_ID = 's1';
process.env.MOCK_EMPLOYEE_ID = 'u1';

const app = require('../src/app');
const prisma = require('../src/lib/prisma');
const orders = require('../src/services/order-service');
const quoteService = require('../src/services/quote-service');

let server;
let baseUrl;
let currentOrder;
let pinCalls;

function report(id, scope, version = 1) {
  return { id, scope, version, publishedAt: new Date('2026-12-01T00:00:00Z'), status: 'published' };
}

function quote(id, kind = 'main', status = 'sent', extra = {}) {
  return { id, kind, status, version: 1, precheckReportId: null, ...extra };
}

test.before(async () => {
  prisma.employee.findFirst = async () => ({
    id: 'u1',
    storeId: 's1',
    name: '测试员工',
    roles: 'advisor',
    status: 'active',
    authEpoch: 0,
    store: { id: 's1', status: 'active', certification: null }
  });
  orders.loadOrder = async () => currentOrder;
  quoteService.pinReportToQuote = async (orderId, quoteId, reportId) => {
    pinCalls.push({ orderId, quoteId, reportId });
    const target = currentOrder.quotes.find((q) => q.id === quoteId);
    if (target) target.precheckReportId = reportId;
    return { id: quoteId, precheckReportId: reportId };
  };
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  baseUrl = `http://127.0.0.1:${server.address().port}/api/v1/merchant`;
});

test.beforeEach(() => {
  pinCalls = [];
  currentOrder = {
    id: 'o1', storeId: 's1',
    quotes: [quote('q_main')],
    precheckReports: [report('r_pre', 'precheck')],
    diagnosticAuthorizations: []
  };
});

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await prisma.$disconnect();
});

async function postLink(body) {
  const response = await fetch(`${baseUrl}/orders/o1/owner-link`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-store-id': 's1', 'x-employee-id': 'u1' },
    body: JSON.stringify(body || { scope: 'quote' })
  });
  const json = await response.json();
  return { status: response.status, json };
}

test('I-3 HTTP 无报告发报价链接：400 + REPORT_REQUIRED_FOR_QUOTE，且不钉住', async () => {
  currentOrder.precheckReports = [];
  const { status, json } = await postLink({ scope: 'quote', quoteId: 'q_main' });
  assert.equal(status, 400);
  assert.equal(json.code, 'REPORT_REQUIRED_FOR_QUOTE');
  assert.match(json.message, /请先发布车辆检查报告/);
  assert.equal(pinCalls.length, 0);
});

test('I-3 HTTP 有报告默认匹配 diagnosis 并钉住；显式 reportId 可切换', async () => {
  currentOrder.precheckReports = [report('r_pre', 'precheck'), report('r_diag', 'diagnosis', 2)];
  const first = await postLink({ scope: 'quote', quoteId: 'q_main' });
  assert.equal(first.status, 200);
  assert.equal(pinCalls[0].reportId, 'r_diag');
  assert.match(first.json.data.path, /\/pages\/owner\/quote\/index\?token=/);

  const second = await postLink({ scope: 'quote', quoteId: 'q_main', reportId: 'r_pre' });
  assert.equal(second.status, 200);
  assert.equal(pinCalls[1].reportId, 'r_pre');
  assert.equal(currentOrder.quotes[0].precheckReportId, 'r_pre');
});

test('I-3 HTTP 越权 reportId（不属于本单）→ 400，不钉住', async () => {
  const { status, json } = await postLink({ scope: 'quote', quoteId: 'q_main', reportId: 'r_foreign' });
  assert.equal(status, 400);
  assert.match(json.message, /请选择本单已发布的检查报告/);
  assert.equal(pinCalls.length, 0);
});

test('I-3 HTTP diagnosis 事前告知链接不要求报告', async () => {
  currentOrder.precheckReports = [];
  currentOrder.diagnosticAuthorizations = [{ id: 'da1', status: 'pending' }];
  const { status, json } = await postLink({ scope: 'diagnosis', authorizationId: 'da1' });
  assert.equal(status, 200);
  assert.equal(json.data.scope, 'diagnosis');
  assert.equal(pinCalls.length, 0);
});
