const express = require('express');
const multer = require('multer');
const { asyncHandler, sendData } = require('../lib/response');
const { badRequest, HttpError } = require('../lib/http-error');
const orders = require('../services/order-service');
const vehicleOcr = require('../services/vehicle-ocr.service');
const assistant = require('../services/assistant-service');
const agent = require('../services/agent/agent-service');
const vehicleArchive = require('../services/vehicle-archive-service');
const storage = require('../services/storage-service');
const vinDecode = require('../services/vin-decode-service');
const quotes = require('../services/quote-service');
const quoteDraft = require('../services/quote-draft-service');
const aiAlerts = require('../services/ai-alert-service');
const photoCaption = require('../services/photo-caption-service');
const deliveryReportAi = require('../services/delivery-report-ai-service');
const appointments = require('../services/appointment-service');
const workflow = require('../services/workflow-service');
const prisma = require('../lib/prisma');
const delivery = require('../services/delivery-service');
const workEvidence = require('../services/work-service');
const workAi = require('../services/work-ai-service');
const workAssist = require('../services/work-assist-service');
const qualityAssist = require('../services/quality-assist-service');
const cases = require('../services/case-service');
const caseReviews = require('../services/case-review-service');
const caseImages = require('../services/case-image-service');
const publicCases = require('../services/public-case-service');
const employees = require('../services/employee-service');
const stores = require('../services/store-service');
const storeFeeTerms = require('../services/store-fee-term-service');
const storeKnowledge = require('../services/store-knowledge-service');
const wechatAuth = require('../services/wechat-auth-service');
const certification = require('../services/certification-service');
const ownerAccess = require('../services/owner-access-service');
const precheckReports = require('../services/precheck-report-service');
const aiJudgments = require('../services/ai-judgment-service');
const precheckPlan = require('../services/precheck-plan-service');
const teardown = require('../services/teardown-service');
const ownerQa = require('../services/owner-qa-service');
const { submitCertificationSchema } = require('../schemas/certification');
const { aiJudgmentDecisionSchema, aiJudgmentBatchSchema } = require('../schemas/ai-judgment');
const { precheckPlanGenerateSchema } = require('../schemas/precheck-plan');
const {
  teardownPlanSchema,
  teardownPlanDecisionSchema,
  teardownItemsSchema,
  teardownAuthorizationSchema,
  teardownResultsSchema
} = require('../schemas/teardown');
const { createEmployeeSchema, updateEmployeeSchema } = require('../schemas/employee');
const { quoteDraftSchema, quoteDraftDecisionSchema } = require('../schemas/quote-draft');
const { alertScanSchema } = require('../schemas/ai-alert');
const { assistantRecognizeSchema, assistantMessagesQuerySchema, assistantThreadsQuerySchema, assistantTraceSchema } = require('../schemas/assistant');
const { agentRunSchema, agentConfirmSchema, agentExecuteSchema, agentUndoSchema, agentDraftQuerySchema } = require('../schemas/agent');
const {
  workAssistScanSchema,
  workAssistNoteSchema,
  workAssistAttributeSchema,
  workAssistDecisionSchema
} = require('../schemas/work-assist');
const { qualityAssistDraftSchema, qualityAssistDecisionSchema } = require('../schemas/quality-assist');
const { registerStoreSchema, updateStoreSchema, feeTermSchema, itemPriceQuerySchema } = require('../schemas/store');
const { toOrderView } = require('../domain/view');
const { PERMISSIONS, normalizeRoles } = require('../domain/permissions');
const { requirePermission } = require('../middleware/require-permission');

const permit = (permission) => requirePermission(permission);
const {
  intakeSchema,
  vinDecodeSchema,
  inspectionSchema,
  quoteSchema,
  photoCaptionSchema,
  handoverSchema,
  workEvidenceSchema,
  workAiSchema,
  reportAiSchema,
  diagnosticAuthorizationSchema,
  appointmentSchema,
  assignmentSchema,
  qualitySchema,
  completionSchema,
  rejectionSchema,
  uncheckedFollowUpSchema,
  settlementSchema,
  endOrderSchema,
  parse
} = require('../schemas/order');

const router = express.Router();
const uploadImage = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024, files: 1, fields: 4 },
  fileFilter(req, file, callback) {
    if (['image/jpeg', 'image/jpg', 'image/png', 'image/webp'].includes(file.mimetype)) {
      callback(null, true);
      return;
    }
    callback(badRequest('仅支持 JPG、PNG、WebP 图片'));
  }
});

function uploadOcrImage(req, res, next) {
  uploadImage.single('image')(req, res, (error) => {
    if (!error) {
      next();
      return;
    }
    if (error.code === 'LIMIT_FILE_SIZE') {
      next(new HttpError(413, '图片不能超过 8MB', 'IMAGE_TOO_LARGE'));
      return;
    }
    next(error instanceof HttpError ? error : badRequest('图片上传失败，请重新选择'));
  });
}

router.post('/certification/uploads', permit(PERMISSIONS.EMPLOYEE_MANAGE), uploadOcrImage, asyncHandler(async (req, res) => {
  if (!req.file || !req.file.buffer || !req.file.buffer.length) throw badRequest('请选择需要上传的证件图片');
  const kind = String(req.body.kind || '').trim();
  if (!certification.CERT_FIELDS.some((field) => field.kind === kind)) throw badRequest('证件类型不正确');
  const result = await certification.saveUploadedImage(req.auth.storeId, {
    ...req.file,
    bodyKind: kind
  });
  sendData(res, result, 201);
}));

router.post('/uploads/images', permit(PERMISSIONS.PRECHECK_WRITE), uploadOcrImage, asyncHandler(async (req, res) => {
  if (!req.file || !req.file.buffer || !req.file.buffer.length) throw badRequest('请选择需要上传的图片');
  const method = String(req.body.method || 'general').trim();
  if (method === 'certification') throw badRequest('证件图片只能通过认证入口上传');
  const result = await storage.saveImage(
    req.auth.storeId,
    req.file.buffer,
    req.file.originalname,
    method
  );
  sendData(res, result, 201);
}));

router.post('/vehicle/ocr', permit(PERMISSIONS.PRECHECK_WRITE), uploadOcrImage, asyncHandler(async (req, res) => {
  const type = String(req.body.type || '').trim();
  if (!['plate', 'vin'].includes(type)) throw badRequest('识别类型不正确');
  if (!req.file || !req.file.buffer || !req.file.buffer.length) throw badRequest('请上传需要识别的图片');
  sendData(res, await vehicleOcr.recognizeVehicleImage(type, req.file.buffer));
}));

router.post('/vehicle/vin-decode', permit(PERMISSIONS.PRECHECK_WRITE), asyncHandler(async (req, res) => {
  const payload = parse(vinDecodeSchema, req.body);
  sendData(res, await vinDecode.decodeVin(req.auth.storeId, payload.vin));
}));

// 悬浮 AI 助手：统一识别入口，只返回草稿；采纳与否单独留痕。
router.post('/assistant/recognize', permit(PERMISSIONS.PRECHECK_WRITE), asyncHandler(async (req, res) => {
  sendData(res, await assistant.recognize(req.auth, parse(assistantRecognizeSchema, req.body)));
}));

router.get('/assistant/messages', permit(PERMISSIONS.ORDER_READ), asyncHandler(async (req, res) => {
  sendData(res, await assistant.listMessages(req.auth, parse(assistantMessagesQuerySchema, req.query)));
}));

router.get('/assistant/threads', permit(PERMISSIONS.ORDER_READ), asyncHandler(async (req, res) => {
  sendData(res, await assistant.listThreads(req.auth, parse(assistantThreadsQuerySchema, req.query)));
}));

router.post('/assistant/trace', permit(PERMISSIONS.PRECHECK_WRITE), asyncHandler(async (req, res) => {
  sendData(res, await assistant.trace(req.auth, parse(assistantTraceSchema, req.body)));
}));

// 统一工单 agent：同一套内核与工具注册表驱动，返回回复、动作回执与待确认动作。
router.post('/assistant/agent', permit(PERMISSIONS.PRECHECK_WRITE), asyncHandler(async (req, res) => {
  sendData(res, await agent.runAgent(req.auth, parse(agentRunSchema, req.body)));
}));

router.post('/assistant/agent/confirm', permit(PERMISSIONS.PRECHECK_WRITE), asyncHandler(async (req, res) => {
  sendData(res, await agent.confirmAgentTool(req.auth, parse(agentConfirmSchema, req.body)));
}));

router.post('/assistant/agent/execute', permit(PERMISSIONS.PRECHECK_WRITE), asyncHandler(async (req, res) => {
  sendData(res, await agent.executeAgentAction(req.auth, parse(agentExecuteSchema, req.body)));
}));

router.post('/assistant/agent/undo', permit(PERMISSIONS.PRECHECK_WRITE), asyncHandler(async (req, res) => {
  sendData(res, await agent.undoAgentAction(req.auth, parse(agentUndoSchema, req.body)));
}));

router.get('/assistant/agent/pending', permit(PERMISSIONS.ORDER_READ), asyncHandler(async (req, res) => {
  sendData(res, await agent.listPending(req.auth, parse(assistantMessagesQuerySchema, req.query)));
}));

router.get('/assistant/agent/draft', permit(PERMISSIONS.ORDER_READ), asyncHandler(async (req, res) => {
  sendData(res, await agent.getAgentDraft(req.auth, parse(agentDraftQuerySchema, req.query)));
}));

router.get('/orders/todo', permit(PERMISSIONS.ORDER_READ), asyncHandler(async (req, res) => {
  sendData(res, await orders.listTodo(req.auth.storeId));
}));

router.post('/employees/bind-invite', permit(PERMISSIONS.ORDER_READ), asyncHandler(async (req, res) => {
  const result = await wechatAuth.bindEmployee(req.body || {}, { verifiedIdentity: req.auth });
  sendData(res, result);
}));

router.post('/stores', permit(PERMISSIONS.ORDER_READ), asyncHandler(async (req, res) => {
  const payload = parse(registerStoreSchema, req.body);
  const requestId = String((req.body && req.body.requestId) || '').slice(0, 80);
  sendData(res, await stores.registerStoreForAuth(payload, req.auth, requestId), 201);
}));

router.get('/store', permit(PERMISSIONS.ORDER_READ), asyncHandler(async (req, res) => {
  sendData(res, await stores.getStore(req.auth));
}));

router.patch('/store', permit(PERMISSIONS.EMPLOYEE_MANAGE), asyncHandler(async (req, res) => {
  sendData(res, await stores.updateStore(parse(updateStoreSchema, req.body), req.auth));
}));

router.get('/fee-terms', permit(PERMISSIONS.QUOTE_WRITE), asyncHandler(async (req, res) => {
  sendData(res, await storeFeeTerms.listRecentTerms(req.auth.storeId));
}));

router.post('/fee-terms', permit(PERMISSIONS.QUOTE_WRITE), asyncHandler(async (req, res) => {
  const payload = parse(feeTermSchema, req.body);
  sendData(res, await storeFeeTerms.rememberTerm(payload, req.auth));
}));

router.get('/common-parts', permit(PERMISSIONS.QUOTE_WRITE), asyncHandler(async (req, res) => {
  sendData(res, await storeKnowledge.listCommonParts(req.auth.storeId));
}));

router.get('/knowledge/item-prices', permit(PERMISSIONS.QUOTE_WRITE), asyncHandler(async (req, res) => {
  const payload = parse(itemPriceQuerySchema, req.query);
  sendData(res, await storeKnowledge.itemPriceStats(req.auth.storeId, {
    names: payload.names,
    excludeOrderId: payload.orderId
  }));
}));

router.get('/certification', permit(PERMISSIONS.EMPLOYEE_MANAGE), asyncHandler(async (req, res) => {
  sendData(res, await certification.getCertification(req.auth));
}));

router.post('/certification', permit(PERMISSIONS.EMPLOYEE_MANAGE), asyncHandler(async (req, res) => {
  const payload = parse(submitCertificationSchema, req.body);
  sendData(res, await certification.submitCertification(payload, req.auth));
}));

router.get('/employees', permit(PERMISSIONS.ORDER_READ), asyncHandler(async (req, res) => {
  const items = await prisma.employee.findMany({
    where: { storeId: req.auth.storeId, status: 'active' },
    select: { id: true, name: true, roles: true },
    orderBy: { createdAt: 'asc' }
  });
  sendData(res, { employees: items.map((item) => ({ id: item.id, name: item.name, roles: normalizeRoles(item.roles) })) });
}));

router.get('/employees/manage', permit(PERMISSIONS.EMPLOYEE_MANAGE), asyncHandler(async (req, res) => {
  sendData(res, await employees.listEmployees(req.auth.storeId, { includePhone: true }));
}));

router.post('/employees', permit(PERMISSIONS.EMPLOYEE_MANAGE), asyncHandler(async (req, res) => {
  sendData(res, await employees.createEmployee(parse(createEmployeeSchema, req.body), req.auth), 201);
}));

router.patch('/employees/:id', permit(PERMISSIONS.EMPLOYEE_MANAGE), asyncHandler(async (req, res) => {
  sendData(res, await employees.updateEmployee(req.params.id, parse(updateEmployeeSchema, req.body), req.auth));
}));

router.post('/employees/:id/unbind', permit(PERMISSIONS.EMPLOYEE_MANAGE), asyncHandler(async (req, res) => {
  sendData(res, await employees.unbindEmployee(req.params.id, req.auth));
}));

router.post('/employees/:id/invites', permit(PERMISSIONS.EMPLOYEE_MANAGE), asyncHandler(async (req, res) => {
  sendData(res, await employees.createInvite(req.params.id, req.auth), 201);
}));

router.get('/appointments', permit(PERMISSIONS.ORDER_READ), asyncHandler(async (req, res) => {
  sendData(res, { appointments: await appointments.listAppointments(req.auth.storeId, req.query.date) });
}));

router.post('/appointments', permit(PERMISSIONS.APPOINTMENT_WRITE), asyncHandler(async (req, res) => {
  sendData(res, await appointments.createAppointment(parse(appointmentSchema, req.body), req.auth), 201);
}));

router.post('/appointments/:id/cancel', permit(PERMISSIONS.APPOINTMENT_WRITE), asyncHandler(async (req, res) => {
  sendData(res, await appointments.cancelAppointment(req.params.id, req.body || {}, req.auth));
}));

router.post('/appointments/:id/arrive', permit(PERMISSIONS.APPOINTMENT_WRITE), asyncHandler(async (req, res) => {
  sendData(res, await appointments.arriveAppointment(req.params.id, req.auth));
}));

router.get('/orders', permit(PERMISSIONS.ORDER_READ), asyncHandler(async (req, res) => {
  sendData(res, await orders.listOrders(req.auth.storeId, req.query.filter || 'all'));
}));

router.post('/orders', permit(PERMISSIONS.ORDER_CREATE), asyncHandler(async (req, res) => {
  sendData(res, await orders.createOrder(req.auth), 201);
}));

router.get('/orders/:id', permit(PERMISSIONS.ORDER_READ), asyncHandler(async (req, res) => {
  sendData(res, toOrderView(await orders.loadOrder(req.params.id, req.auth.storeId)));
}));

// 同一台车的统一档案：车辆信息 + 历次进店与 AI 对话摘要。
router.get('/vehicles/:vehicleId/archive', permit(PERMISSIONS.ORDER_READ), asyncHandler(async (req, res) => {
  sendData(res, await vehicleArchive.getArchive(req.auth, req.params.vehicleId));
}));

router.patch('/orders/:id/intake', permit(PERMISSIONS.PRECHECK_WRITE), asyncHandler(async (req, res) => {
  const payload = parse(intakeSchema, req.body);
  sendData(res, await orders.updateIntake(req.params.id, payload, req.auth));
}));

router.patch('/orders/:id/inspection', permit(PERMISSIONS.PRECHECK_WRITE), asyncHandler(async (req, res) => {
  const payload = parse(inspectionSchema, req.body);
  sendData(res, await orders.updateInspection(req.params.id, payload, req.auth));
}));

router.get('/orders/:id/precheck-report', permit(PERMISSIONS.ORDER_READ), asyncHandler(async (req, res) => {
  sendData(res, await precheckReports.preview(req.params.id, req.auth.storeId));
}));

router.post('/orders/:id/precheck-report/publish', permit(PERMISSIONS.PRECHECK_WRITE), asyncHandler(async (req, res) => {
  sendData(res, await precheckReports.publish(req.params.id, req.auth, req.body && req.body.scope));
}));

router.post('/orders/:id/inspection-items/:itemId/owner-advice/draft', permit(PERMISSIONS.PRECHECK_WRITE), asyncHandler(async (req, res) => {
  sendData(res, await precheckReports.draftAdvice(req.params.id, req.params.itemId, req.auth));
}));

router.patch('/orders/:id/inspection-items/:itemId/owner-advice', permit(PERMISSIONS.PRECHECK_WRITE), asyncHandler(async (req, res) => {
  sendData(res, await precheckReports.saveAdvice(req.params.id, req.params.itemId, req.body || {}, req.auth));
}));

router.get('/orders/:id/quote/draft', permit(PERMISSIONS.ORDER_READ), asyncHandler(async (req, res) => {
  sendData(res, await quoteDraft.getDraft(req.params.id, req.auth));
}));

router.post('/orders/:id/quote/draft', permit(PERMISSIONS.QUOTE_WRITE), asyncHandler(async (req, res) => {
  const payload = parse(quoteDraftSchema, req.body);
  sendData(res, await quoteDraft.draftQuote(req.params.id, payload, req.auth));
}));

router.post('/orders/:id/quote/draft/judgments/:judgmentId/decide', permit(PERMISSIONS.AI_JUDGMENT_WRITE), asyncHandler(async (req, res) => {
  const payload = parse(quoteDraftDecisionSchema, req.body);
  sendData(res, await quoteDraft.decideDraftItem(req.params.id, req.params.judgmentId, payload, req.auth));
}));

router.get('/orders/:id/alerts', permit(PERMISSIONS.ORDER_READ), asyncHandler(async (req, res) => {
  sendData(res, await aiAlerts.getAlerts(req.params.id, req.auth));
}));

router.post('/orders/:id/alerts/scan', permit(PERMISSIONS.AI_JUDGMENT_WRITE), asyncHandler(async (req, res) => {
  const payload = parse(alertScanSchema, req.body);
  sendData(res, await aiAlerts.scanAlerts(req.params.id, payload, req.auth));
}));

router.post('/orders/:id/photos/caption', permit(PERMISSIONS.PRECHECK_WRITE), asyncHandler(async (req, res) => {
  const payload = parse(photoCaptionSchema, req.body);
  const order = await orders.loadOrder(req.params.id, req.auth.storeId);
  sendData(res, await photoCaption.suggestCaption(req.params.id, payload, req.auth, { order }));
}));

router.post('/orders/:id/quote', permit(PERMISSIONS.QUOTE_WRITE), asyncHandler(async (req, res) => {
  const payload = parse(quoteSchema, req.body);
  sendData(res, await quotes.saveAndIssue(req.params.id, payload, req.auth));
}));

// 车主对未检查项目要求补检后，门店安排补检；补检进度仍按预检页真实补录的结论自动计算。
router.post('/orders/:id/unchecked-follow-up', permit(PERMISSIONS.PRECHECK_WRITE), asyncHandler(async (req, res) => {
  const payload = parse(uncheckedFollowUpSchema, req.body);
  sendData(res, await quotes.planUncheckedFollowUp(req.params.id, payload, req.auth));
}));

router.get('/orders/:id/ai-judgments', permit(PERMISSIONS.ORDER_READ), asyncHandler(async (req, res) => {
  sendData(res, await aiJudgments.listJudgments(req.params.id, req.auth, {
    stage: req.query.stage || '',
    status: req.query.status || ''
  }));
}));

router.post('/orders/:id/ai-judgments/:judgmentId/decide', permit(PERMISSIONS.AI_JUDGMENT_WRITE), asyncHandler(async (req, res) => {
  const payload = parse(aiJudgmentDecisionSchema, req.body);
  sendData(res, await aiJudgments.decideJudgment(req.params.id, req.params.judgmentId, payload, req.auth));
}));

router.post('/orders/:id/ai-judgments/decide', permit(PERMISSIONS.AI_JUDGMENT_WRITE), asyncHandler(async (req, res) => {
  const payload = parse(aiJudgmentBatchSchema, req.body);
  sendData(res, await aiJudgments.decideJudgments(req.params.id, payload, req.auth));
}));

router.get('/orders/:id/precheck-plan', permit(PERMISSIONS.ORDER_READ), asyncHandler(async (req, res) => {
  sendData(res, await precheckPlan.getPlan(req.params.id, req.auth));
}));

router.post('/orders/:id/precheck-plan', permit(PERMISSIONS.PRECHECK_WRITE), asyncHandler(async (req, res) => {
  const payload = parse(precheckPlanGenerateSchema, req.body);
  sendData(res, await precheckPlan.generatePlan(req.params.id, req.auth, payload));
}));

router.delete('/orders/:id/precheck-plan/judgments/:judgmentId', permit(PERMISSIONS.PRECHECK_WRITE), asyncHandler(async (req, res) => {
  sendData(res, await precheckPlan.removePlanItem(req.params.id, req.params.judgmentId, req.auth));
}));

router.get('/orders/:id/teardown', permit(PERMISSIONS.ORDER_READ), asyncHandler(async (req, res) => {
  sendData(res, await teardown.getTeardown(req.params.id, req.auth));
}));

router.post('/orders/:id/teardown/plan', permit(PERMISSIONS.PRECHECK_WRITE), asyncHandler(async (req, res) => {
  const payload = parse(teardownPlanSchema, req.body);
  sendData(res, await teardown.draftPlan(req.params.id, payload, req.auth));
}));

router.post('/orders/:id/teardown/plan/judgments/:judgmentId/decide', permit(PERMISSIONS.AI_JUDGMENT_WRITE), asyncHandler(async (req, res) => {
  const payload = parse(teardownPlanDecisionSchema, req.body);
  sendData(res, await teardown.decidePlanItem(req.params.id, req.params.judgmentId, payload, req.auth));
}));

router.put('/orders/:id/teardown/items', permit(PERMISSIONS.PRECHECK_WRITE), asyncHandler(async (req, res) => {
  const payload = parse(teardownItemsSchema, req.body);
  sendData(res, await teardown.saveItems(req.params.id, payload, req.auth));
}));

router.post('/orders/:id/teardown/authorizations', permit(PERMISSIONS.DIAGNOSTIC_AUTHORIZE), asyncHandler(async (req, res) => {
  const payload = parse(teardownAuthorizationSchema, req.body);
  sendData(res, await teardown.createAuthorization(req.params.id, payload, req.auth));
}));

router.put('/orders/:id/teardown/results', permit(PERMISSIONS.PRECHECK_WRITE), asyncHandler(async (req, res) => {
  const payload = parse(teardownResultsSchema, req.body);
  sendData(res, await teardown.saveResults(req.params.id, payload, req.auth));
}));

router.post('/orders/:id/teardown/report/publish', permit(PERMISSIONS.PRECHECK_WRITE), asyncHandler(async (req, res) => {
  sendData(res, await teardown.publishReport(req.params.id, req.auth));
}));

router.post('/orders/:id/owner-link', permit(PERMISSIONS.ORDER_READ), asyncHandler(async (req, res) => {
  const scope = String(req.body && req.body.scope || 'quote');
  if (!['quote', 'report', 'progress', 'settlement', 'completion', 'intake', 'precheck', 'diagnosis', 'teardown', 'package'].includes(scope)) throw badRequest('链接类型不正确');
  const order = await orders.loadOrder(req.params.id, req.auth.storeId);
  const quoteId = String(req.body && req.body.quoteId || '');
  const authorizationId = String(req.body && (req.body.authorizationId || req.body.diagnosticAuthorizationId) || '');
  const requestedReportId = String(req.body && req.body.reportId || '');
  let packageReportId = '';
  if (scope === 'precheck' && !(order.precheckReports || []).length) {
    throw badRequest('请先核对异常项理由并生成检查报告');
  }
  if (scope === 'teardown' && !(order.teardownReports || []).length) {
    throw badRequest('请先发布拆检报告，再发送给车主');
  }
  if (scope === 'diagnosis') {
    const authorization = (order.diagnosticAuthorizations || []).find((item) => item.id === authorizationId);
    if (!authorization) throw badRequest('请选择本单的诊断/拆检事前告知');
    if (authorization.status !== 'pending') throw badRequest('该告知已确认或已失效，无需重复发送确认链接');
  }
  if (scope === 'package') {
    // 合并包必须同时带上已发布的预检报告和一笔待车主确认的拆检授权：报告、方案、报价一次发完。
    const reports = order.precheckReports || [];
    if (!reports.length) throw badRequest('请先发布预检报告，再把报告与拆检方案一起发给车主', 'PACKAGE_REPORT_REQUIRED');
    const report = requestedReportId ? reports.find((item) => item.id === requestedReportId) : reports[0];
    if (!report) throw badRequest('请选择本单已发布的检查报告');
    const authorization = (order.diagnosticAuthorizations || [])
      .find((item) => item.id === authorizationId && item.kind === 'disassembly');
    if (!authorization) throw badRequest('请选择本单的拆检授权');
    if (authorization.status !== 'pending') throw badRequest('该拆检授权已确认或已失效，无需重复发送确认链接');
    packageReportId = report.id;
  }
  if (scope === 'quote') {
    const { quote, reportId: targetReportId } = quotes.resolveQuoteReportPairing(order, { quoteId, reportId: requestedReportId });
    if (targetReportId && targetReportId !== quote.precheckReportId) {
      await quotes.pinReportToQuote(order.id, quote.id, targetReportId);
    }
  }
  sendData(res, ownerAccess.createOwnerToken(order, scope, quoteId, authorizationId, packageReportId));
}));

router.post('/orders/:id/confirm', permit(PERMISSIONS.QUOTE_CONFIRM), asyncHandler(async (req, res) => {
  sendData(res, await quotes.confirm(req.params.id, req.auth));
}));

router.post('/orders/:id/quotes/:quoteId/confirm', permit(PERMISSIONS.QUOTE_CONFIRM), asyncHandler(async (req, res) => {
  const decisions = req.body && req.body.decisions;
  sendData(res, await quotes.confirmQuoteById(req.params.id, req.params.quoteId, req.auth, { decisions }));
}));

router.post('/orders/:id/quotes/:quoteId/reject', permit(PERMISSIONS.QUOTE_CONFIRM), asyncHandler(async (req, res) => {
  const payload = parse(rejectionSchema, req.body);
  sendData(res, await quotes.rejectQuote(req.params.id, req.params.quoteId, payload.reason, req.auth));
}));

router.post('/orders/:id/diagnostic-authorizations', permit(PERMISSIONS.DIAGNOSTIC_AUTHORIZE), asyncHandler(async (req, res) => {
  const payload = parse(diagnosticAuthorizationSchema, req.body);
  sendData(res, await workflow.authorizeDiagnostic(req.params.id, payload, req.auth));
}));

router.post('/orders/:id/assign', permit(PERMISSIONS.ASSIGNMENT_WRITE), asyncHandler(async (req, res) => {
  sendData(res, await workflow.assign(req.params.id, parse(assignmentSchema, req.body), req.auth));
}));

router.post('/orders/:id/start', permit(PERMISSIONS.REPAIR_WRITE), asyncHandler(async (req, res) => {
  sendData(res, await workflow.start(req.params.id, req.auth));
}));

router.put('/orders/:id/work-evidence', permit(PERMISSIONS.REPAIR_WRITE), asyncHandler(async (req, res) => {
  const payload = parse(workEvidenceSchema, req.body);
  sendData(res, await workEvidence.saveWorkEvidence(req.params.id, payload, req.auth));
}));

router.post('/orders/:id/work-evidence/ai', permit(PERMISSIONS.REPAIR_WRITE), asyncHandler(async (req, res) => {
  const payload = parse(workAiSchema, req.body);
  const order = await orders.loadOrder(req.params.id, req.auth.storeId);
  sendData(res, await workAi.handleWorkAi(req.params.id, payload, req.auth, { order }));
}));

router.get('/orders/:id/work-assist', permit(PERMISSIONS.ORDER_READ), asyncHandler(async (req, res) => {
  sendData(res, await workAssist.getAssist(req.params.id, req.auth));
}));

router.post('/orders/:id/work-assist/scan', permit(PERMISSIONS.AI_JUDGMENT_WRITE), asyncHandler(async (req, res) => {
  const payload = parse(workAssistScanSchema, req.body);
  sendData(res, await workAssist.scanAssist(req.params.id, payload, req.auth));
}));

router.post('/orders/:id/work-assist/notes', permit(PERMISSIONS.AI_JUDGMENT_WRITE), asyncHandler(async (req, res) => {
  const payload = parse(workAssistNoteSchema, req.body);
  sendData(res, await workAssist.draftNotes(req.params.id, payload, req.auth));
}));

router.post('/orders/:id/work-assist/photos', permit(PERMISSIONS.AI_JUDGMENT_WRITE), asyncHandler(async (req, res) => {
  const payload = parse(workAssistAttributeSchema, req.body);
  sendData(res, await workAssist.attributePhotos(req.params.id, payload, req.auth));
}));

router.post('/orders/:id/work-assist/judgments/:judgmentId/decide', permit(PERMISSIONS.AI_JUDGMENT_WRITE), asyncHandler(async (req, res) => {
  const payload = parse(workAssistDecisionSchema, req.body);
  sendData(res, await workAssist.decideAssist(req.params.id, req.params.judgmentId, payload, req.auth));
}));

router.post('/orders/:id/complete-repair', permit(PERMISSIONS.REPAIR_WRITE), asyncHandler(async (req, res) => {
  sendData(res, await workflow.completeRepair(req.params.id, req.auth));
}));

router.get('/orders/:id/quality-assist', permit(PERMISSIONS.ORDER_READ), asyncHandler(async (req, res) => {
  sendData(res, await qualityAssist.getAssist(req.params.id, req.auth));
}));

router.post('/orders/:id/quality-assist', permit(PERMISSIONS.AI_JUDGMENT_WRITE), asyncHandler(async (req, res) => {
  const payload = parse(qualityAssistDraftSchema, req.body);
  sendData(res, await qualityAssist.draftAssist(req.params.id, payload, req.auth));
}));

router.post('/orders/:id/quality-assist/judgments/:judgmentId/decide', permit(PERMISSIONS.AI_JUDGMENT_WRITE), asyncHandler(async (req, res) => {
  const payload = parse(qualityAssistDecisionSchema, req.body);
  sendData(res, await qualityAssist.decideAssist(req.params.id, req.params.judgmentId, payload, req.auth));
}));

router.post('/orders/:id/quality-check', permit(PERMISSIONS.QUALITY_WRITE), asyncHandler(async (req, res) => {
  sendData(res, await workflow.qualityCheck(req.params.id, parse(qualitySchema, req.body), req.auth));
}));

router.post('/orders/:id/completion', permit(PERMISSIONS.QUALITY_WRITE), asyncHandler(async (req, res) => {
  sendData(res, await workflow.saveCompletion(req.params.id, parse(completionSchema, req.body), req.auth));
}));

router.post('/orders/:id/settlement', permit(PERMISSIONS.SETTLEMENT_WRITE), asyncHandler(async (req, res) => {
  sendData(res, await workflow.settle(req.params.id, parse(settlementSchema, req.body), req.auth));
}));

router.post('/orders/:id/end', permit(PERMISSIONS.SETTLEMENT_WRITE), asyncHandler(async (req, res) => {
  sendData(res, await workflow.endWithoutRepair(req.params.id, parse(endOrderSchema, req.body), req.auth));
}));

router.post('/orders/:id/delivery-report/draft', permit(PERMISSIONS.HANDOVER_WRITE), asyncHandler(async (req, res) => {
  const order = await orders.loadOrder(req.params.id, req.auth.storeId);
  sendData(res, await deliveryReportAi.draftReport(req.params.id, req.auth, { order }));
}));

router.post('/orders/:id/delivery-report/ai', permit(PERMISSIONS.HANDOVER_WRITE), asyncHandler(async (req, res) => {
  const payload = parse(reportAiSchema, req.body);
  const order = await orders.loadOrder(req.params.id, req.auth.storeId);
  sendData(res, await deliveryReportAi.draftSection(req.params.id, payload, req.auth, { order }));
}));

router.post('/orders/:id/handover', permit(PERMISSIONS.HANDOVER_WRITE), asyncHandler(async (req, res) => {
  const payload = parse(handoverSchema, req.body);
  sendData(res, await delivery.handover(req.params.id, payload, req.auth));
}));

// 车主问答留痕：店员查看车主问题、答复转交的问题。
router.get('/orders/:id/owner-questions', permit(PERMISSIONS.ORDER_READ), asyncHandler(async (req, res) => {
  sendData(res, await ownerQa.listForOrder(req.params.id, req.auth.storeId));
}));

router.post('/orders/:id/owner-questions/:questionId/answer', permit(PERMISSIONS.ORDER_CREATE), asyncHandler(async (req, res) => {
  sendData(res, await ownerQa.answerByStaff(req.params.id, req.params.questionId, req.auth, req.body || {}));
}));

router.get('/cases', permit(PERMISSIONS.CASE_READ), asyncHandler(async (req, res) => {
  sendData(res, await cases.listCases(req.auth.storeId, req.query.filter || 'all'));
}));

router.get('/cases/:id', permit(PERMISSIONS.CASE_READ), asyncHandler(async (req, res) => {
  sendData(res, await cases.getCase(req.params.id, req.auth.storeId));
}));

router.get('/cases/:id/images/candidates', permit(PERMISSIONS.CASE_READ), asyncHandler(async (req, res) => {
  sendData(res, await caseImages.listCandidates(req.params.id, req.auth));
}));

router.post('/cases/:id/images/:imageId/auto-mask', permit(PERMISSIONS.CASE_PUBLISH), asyncHandler(async (req, res) => {
  const payload = { ...(req.body || {}), imageId: req.params.imageId };
  sendData(res, await caseImages.detectPlates(req.params.id, req.auth, payload));
}));

router.post('/cases/:id/sections/:sectionKey/reviewed', permit(PERMISSIONS.CASE_PUBLISH), asyncHandler(async (req, res) => {
  sendData(res, await cases.markSectionReviewed(req.params.id, req.params.sectionKey, req.auth));
}));

router.post('/cases/:id/images/:imageId/mask', permit(PERMISSIONS.CASE_PUBLISH), asyncHandler(async (req, res) => {
  const payload = { ...(req.body || {}), imageId: req.params.imageId };
  sendData(res, await caseImages.saveMaskRegions(req.params.id, req.auth, payload));
}));

router.post('/cases/:id/images/:imageId/exclude', permit(PERMISSIONS.CASE_PUBLISH), asyncHandler(async (req, res) => {
  const payload = { ...(req.body || {}), imageId: req.params.imageId };
  sendData(res, await caseImages.excludeImage(req.params.id, req.auth, payload));
}));

router.post('/cases/:id/images/:imageId/restore', permit(PERMISSIONS.CASE_PUBLISH), asyncHandler(async (req, res) => {
  const payload = { ...(req.body || {}), imageId: req.params.imageId };
  sendData(res, await caseImages.restoreImage(req.params.id, req.auth, payload));
}));

router.post('/cases/:id/review', permit(PERMISSIONS.CASE_PUBLISH), asyncHandler(async (req, res) => {
  sendData(res, await caseReviews.startReview(req.params.id, req.auth, req.body || {}));
}));

router.get('/cases/:id/review/latest', permit(PERMISSIONS.CASE_READ), asyncHandler(async (req, res) => {
  sendData(res, await caseReviews.latestBatch(req.params.id, req.auth.storeId));
}));

router.get('/cases/:id/public-preview', permit(PERMISSIONS.CASE_READ), asyncHandler(async (req, res) => {
  const expectedVersion = req.query.expectedVersion ? Number(req.query.expectedVersion) : null;
  const preview = await publicCases.getMerchantPreview(req.params.id, req.auth.storeId);
  if (expectedVersion && preview.contentVersion !== expectedVersion) {
    throw badRequest('案例内容已更新，请刷新预览', {
      code: 'CASE_VERSION_CONFLICT',
      currentVersion: preview.contentVersion
    });
  }
  sendData(res, preview);
}));

// 案例编辑、公开确认和撤回均要求 case:publish；员工与老板均可操作。
router.patch('/cases/:id', permit(PERMISSIONS.CASE_PUBLISH), asyncHandler(async (req, res) => {
  sendData(res, await cases.edit(req.params.id, req.auth, req.body || {}));
}));

router.put('/cases/:id', permit(PERMISSIONS.CASE_PUBLISH), asyncHandler(async (req, res) => {
  sendData(res, await cases.edit(req.params.id, req.auth, req.body || {}));
}));

router.post('/cases/:id/confirm', permit(PERMISSIONS.CASE_PUBLISH), asyncHandler(async (req, res) => {
  sendData(res, await cases.confirmPublication(req.params.id, req.auth, req.body || {}));
}));

router.post('/cases/:id/publish', permit(PERMISSIONS.CASE_PUBLISH), asyncHandler(async (req, res) => {
  sendData(res, await cases.publish(req.params.id, req.auth, req.body || {}));
}));

router.post('/cases/:id/withdraw', permit(PERMISSIONS.CASE_PUBLISH), asyncHandler(async (req, res) => {
  sendData(res, await cases.withdraw(req.params.id, req.auth, req.body || {}));
}));

router.post('/cases/:id/offline', permit(PERMISSIONS.CASE_PUBLISH), asyncHandler(async (req, res) => {
  sendData(res, await cases.withdraw(req.params.id, req.auth, req.body || {}));
}));

module.exports = router;
