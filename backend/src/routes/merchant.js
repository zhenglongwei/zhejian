const express = require('express');
const multer = require('multer');
const { asyncHandler, sendData } = require('../lib/response');
const { badRequest, HttpError } = require('../lib/http-error');
const orders = require('../services/order-service');
const vehicleOcr = require('../services/vehicle-ocr.service');
const assistant = require('../services/assistant-service');
const agent = require('../services/agent/agent-service');
const quickPromptsService = require('../services/agent/quick-prompts-service');
const vehicleArchive = require('../services/vehicle-archive-service');
const storage = require('../services/storage-service');
const vinDecode = require('../services/vin-decode-service');
const quotes = require('../services/quote-service');
const photoCaption = require('../services/photo-caption-service');
const mvpCase = require('../services/mvp-case-service');
const mvpBilling = require('../services/mvp-billing-service');
const mvpCustomers = require('../services/mvp-customer-service');
const mvpChat = require('../services/mvp-chat-service');
const aiVisibility = require('../services/ai-visibility-service');
const { confirmQuestionsSchema: aiVisibilityConfirmSchema } = require('../schemas/ai-visibility');
const { generateSchema: mvpGenerateSchema, publishSchema: mvpPublishSchema, docxSchema: mvpDocxSchema, workOrderUpdateSchema: mvpWorkOrderUpdateSchema } = require('../schemas/mvp-case');
const photoStaging = require('../services/photo-staging-service');
const deliveryReportAi = require('../services/delivery-report-ai-service');
const appointments = require('../services/appointment-service');
const reminders = require('../services/reminder-service');
const reminderDigest = require('../services/reminder-digest-service');
const workflow = require('../services/workflow-service');
const prisma = require('../lib/prisma');
const delivery = require('../services/delivery-service');
const workEvidence = require('../services/work-service');
const workAi = require('../services/work-ai-service');
const workAssist = require('../services/work-assist-service');
const cases = require('../services/case-service');
const caseReviews = require('../services/case-review-service');
const caseImages = require('../services/case-image-service');
const caseGeneration = require('../services/case-generation-service');
const publicCases = require('../services/public-case-service');
const employees = require('../services/employee-service');
const stores = require('../services/store-service');
const subscription = require('../services/subscription-service');
const storeFeeTerms = require('../services/store-fee-term-service');
const storeKnowledge = require('../services/store-knowledge-service');
const wechatAuth = require('../services/wechat-auth-service');
const certification = require('../services/certification-service');
const ownerAccess = require('../services/owner-access-service');
const precheckReports = require('../services/precheck-report-service');
const aiJudgments = require('../services/ai-judgment-service');
const precheckPlan = require('../services/precheck-plan-service');
const vehicleDetection = require('../services/vehicle-detection-service');
const teardown = require('../services/teardown-service');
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
const { assistantRecognizeSchema, assistantMessagesQuerySchema, assistantThreadsQuerySchema, assistantTraceSchema } = require('../schemas/assistant');
const { agentRunSchema, agentConfirmSchema, agentUndoSchema, agentDraftQuerySchema } = require('../schemas/agent');
const {
  workAssistScanSchema,
  workAssistNoteSchema,
  workAssistAttributeSchema,
  workAssistDecisionSchema
} = require('../schemas/work-assist');
const { registerStoreSchema, updateStoreSchema, feeTermSchema, itemPriceQuerySchema } = require('../schemas/store');
const { createReminderSchema, updateReminderSchema, completeReminderSchema, ignoreReminderSchema } = require('../schemas/reminder');
const { toOrderView } = require('../domain/view');
const { PERMISSIONS, normalizeRoles, assertPermission } = require('../domain/permissions');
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
  completionInspectionSchema,
  rejectionSchema,
  uncheckedFollowUpSchema,
  vehicleDetectionGenerateSchema,
  vehicleDetectionExcludeSchema,
  vehicleDetectionAdoptSchema,
  vehicleDetectionRejectSchema,
  settlementSchema,
  endOrderSchema,
  parse
} = require('../schemas/order');

const router = express.Router();
const uploadImage = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024, files: 1, fields: 8 },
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

const uploadChatAudio = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024, files: 1, fields: 4 },
  fileFilter(req, file, callback) {
    const mime = String(file.mimetype || '').toLowerCase();
    const name = String(file.originalname || '').toLowerCase();
    if (mime.startsWith('audio/') || mime === 'application/octet-stream' || /\.(mp3|m4a|aac|wav|ogg|webm)$/.test(name)) {
      callback(null, true);
      return;
    }
    callback(badRequest('仅支持 MP3、M4A、AAC、WAV 录音'));
  }
});

function uploadChatAudioFile(req, res, next) {
  uploadChatAudio.single('audio')(req, res, (error) => {
    if (!error) { next(); return; }
    if (error.code === 'LIMIT_FILE_SIZE') {
      next(new HttpError(413, '录音不能超过 10MB，请缩短后重试', 'MVP_CHAT_AUDIO_TOO_LARGE'));
      return;
    }
    next(error instanceof HttpError ? error : badRequest('录音上传失败，请重新录制'));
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

router.post('/mvp/generate', permit(PERMISSIONS.PRECHECK_WRITE), asyncHandler(async (req, res) => {
  const payload = parse(mvpGenerateSchema, req.body || {});
  await mvpBilling.assertCaseGenerate(req.auth);
  const result = await mvpCase.generate(payload, req.auth);
  let workOrder = null;
  let workOrderError = '';
  try {
    workOrder = await mvpCustomers.saveGeneratedWorkOrder(req.auth, payload, result.article, { record: result.workOrderRecord });
  } catch (error) {
    workOrderError = '工单保存失败，请稍后重试';
    console.error('[mvp-case] auto save work order failed', error && error.code, error && error.message);
  }
  await mvpBilling.recordCaseGeneration(req.auth);
  sendData(res, Object.assign({}, result, { workOrder, workOrderError }));
}));

router.get('/mvp/billing', permit(PERMISSIONS.CASE_PUBLISH), asyncHandler(async (req, res) => {
  sendData(res, await mvpBilling.getBillingOverview(req.auth));
}));

router.post('/mvp/orders', permit(PERMISSIONS.CASE_PUBLISH), asyncHandler(async (req, res) => {
  sendData(res, await mvpBilling.createOrder(req.auth, req.body || {}), 201);
}));

router.get('/mvp/orders/:id', permit(PERMISSIONS.CASE_PUBLISH), asyncHandler(async (req, res) => {
  sendData(res, await mvpBilling.getOrder(req.auth, req.params.id));
}));

router.post('/mvp/orders/:id/mock-pay', permit(PERMISSIONS.CASE_PUBLISH), asyncHandler(async (req, res) => {
  sendData(res, await mvpBilling.mockPayOrder(req.auth, req.params.id));
}));

router.post('/mvp/publish', permit(PERMISSIONS.CASE_PUBLISH), asyncHandler(async (req, res) => {
  const payload = parse(mvpPublishSchema, req.body || {});
  sendData(res, await mvpCase.publish(payload, req.auth), 201);
}));

router.get('/mvp/cases', permit(PERMISSIONS.CASE_PUBLISH), asyncHandler(async (req, res) => {
  sendData(res, await mvpCase.listPublishedCases(req.auth));
}));

router.patch('/mvp/enterprise', permit(PERMISSIONS.CASE_PUBLISH), asyncHandler(async (req, res) => {
  sendData(res, await stores.updateEnterpriseInfo(req.body || {}, req.auth));
}));

router.get('/ai-visibility', permit(PERMISSIONS.CASE_PUBLISH), asyncHandler(async (req, res) => {
  let overview = await aiVisibility.getOverview(req.auth);
  let billing = await mvpBilling.getBillingOverview(req.auth);
  // 已开通且本周尚未监测：打开看板即自动启动本周一轮（失败不扣周配额，可手动重试）。
  if (
    req.query.autoStart !== '0'
    && billing.visibility.active
    && billing.visibility.remaining > 0
    && overview.status === 'ready'
    && !(overview.run && overview.run.status === 'running')
  ) {
    try {
      await aiVisibility.startRun(req.auth);
      overview = await aiVisibility.getOverview(req.auth);
      billing = await mvpBilling.getBillingOverview(req.auth);
    } catch (error) {
      if (!(error instanceof HttpError) || error.code !== 'AI_VISIBILITY_RUN_ACTIVE') {
        console.warn('[ai-visibility] auto weekly run failed', error && error.message);
      }
    }
  }
  sendData(res, Object.assign({}, overview, { billing }));
}));

router.post('/ai-visibility/questions/generate', permit(PERMISSIONS.CASE_PUBLISH), asyncHandler(async (req, res) => {
  sendData(res, await aiVisibility.generateQuestions(req.auth));
}));

router.post('/ai-visibility/questions/confirm', permit(PERMISSIONS.CASE_PUBLISH), asyncHandler(async (req, res) => {
  const payload = parse(aiVisibilityConfirmSchema, req.body || {});
  sendData(res, await aiVisibility.confirmQuestions(req.auth, payload), 201);
}));

router.post('/ai-visibility/run', permit(PERMISSIONS.CASE_PUBLISH), asyncHandler(async (req, res) => {
  await mvpBilling.assertVisibilityCanRun(req.auth);
  sendData(res, await aiVisibility.startRun(req.auth), 201);
}));

router.post('/ai-visibility/runs/:runId/pause', permit(PERMISSIONS.CASE_PUBLISH), asyncHandler(async (req, res) => {
  sendData(res, await aiVisibility.pauseRun(req.auth, req.params.runId));
}));

router.post('/ai-visibility/runs/:runId/resume', permit(PERMISSIONS.CASE_PUBLISH), asyncHandler(async (req, res) => {
  sendData(res, await aiVisibility.resumeRun(req.auth, req.params.runId));
}));

router.post('/ai-visibility/runs/:runId/cancel', permit(PERMISSIONS.CASE_PUBLISH), asyncHandler(async (req, res) => {
  sendData(res, await aiVisibility.cancelRun(req.auth, req.params.runId));
}));

// 极简案例小程序 · 微信聊天识别：文字 + 聊天截图 + 小程序录音，统一转成工单与案例预填字段。
router.post('/mvp/chat-import/images', permit(PERMISSIONS.CASE_PUBLISH), uploadOcrImage, asyncHandler(async (req, res) => {
  if (!req.file || !req.file.buffer || !req.file.buffer.length) throw badRequest('请选择聊天截图');
  const result = await storage.saveImage(req.auth.storeId, req.file.buffer, req.file.originalname, 'mvp_chat', { dedupe: false });
  sendData(res, { key: result.key, url: result.url, previewUrl: result.previewUrl, contentType: result.contentType }, 201);
}));

router.post('/mvp/chat-import/transcribe', permit(PERMISSIONS.CASE_PUBLISH), uploadChatAudioFile, asyncHandler(async (req, res) => {
  sendData(res, await mvpChat.transcribeAudio(req.file));
}));

router.post('/mvp/chat-import/analyze', permit(PERMISSIONS.CASE_PUBLISH), asyncHandler(async (req, res) => {
  sendData(res, await mvpChat.analyzeChat(req.auth, req.body || {}));
}));

router.post('/mvp/chat-import/apply', permit(PERMISSIONS.ORDER_CREATE), asyncHandler(async (req, res) => {
  sendData(res, await mvpChat.applyChat(req.auth, req.body || {}), 201);
}));

// 极简案例小程序 · 客户管理：按车列表（最近进店/到期日）、车辆档案（历次工单与到期提醒）、扫行驶证建档。
router.get('/mvp/customers', permit(PERMISSIONS.ORDER_READ), asyncHandler(async (req, res) => {
  sendData(res, await mvpCustomers.listCustomers(req.auth, { q: req.query.q || '' }));
}));

router.get('/mvp/customers/lookup', permit(PERMISSIONS.ORDER_READ), asyncHandler(async (req, res) => {
  sendData(res, await mvpCustomers.lookupCustomerVehicle(req.auth, {
    plate: req.query.plate || '',
    vin: req.query.vin || ''
  }));
}));

router.post('/mvp/customers/scan', permit(PERMISSIONS.ORDER_CREATE), asyncHandler(async (req, res) => {
  sendData(res, await mvpCustomers.scanVehicle(req.auth, req.body || {}), 201);
}));

router.get('/mvp/customers/:vehicleId', permit(PERMISSIONS.ORDER_READ), asyncHandler(async (req, res) => {
  sendData(res, await mvpCustomers.getCustomerDetail(req.auth, req.params.vehicleId));
}));

// 结果页：读取单张工单的完整记录与案例文稿，编辑后写回同一张工单。
router.get('/mvp/workorders/:orderId', permit(PERMISSIONS.ORDER_READ), asyncHandler(async (req, res) => {
  sendData(res, await mvpCustomers.getWorkOrderRecord(req.auth, req.params.orderId));
}));

router.patch('/mvp/workorders/:orderId', permit(PERMISSIONS.PRECHECK_WRITE), asyncHandler(async (req, res) => {
  const payload = parse(mvpWorkOrderUpdateSchema, req.body || {});
  sendData(res, await mvpCustomers.updateGeneratedWorkOrder(req.auth, req.params.orderId, payload));
}));

router.post('/mvp/docx', permit(PERMISSIONS.PRECHECK_WRITE), asyncHandler(async (req, res) => {
  const payload = parse(mvpDocxSchema, req.body || {});
  sendData(res, mvpCase.buildDocxPayload(payload));
}));

router.post('/uploads/images', permit(PERMISSIONS.PRECHECK_WRITE), uploadOcrImage, asyncHandler(async (req, res) => {
  if (!req.file || !req.file.buffer || !req.file.buffer.length) throw badRequest('请选择需要上传的图片');
  const method = String(req.body.method || 'general').trim();
  if (method === 'certification') throw badRequest('证件图片只能通过认证入口上传');
  if (method === 'store') assertPermission(req.auth.roles || [], PERMISSIONS.EMPLOYEE_MANAGE);
  if (method === 'mvp_store') assertPermission(req.auth.roles || [], PERMISSIONS.CASE_PUBLISH);
  // 带工单号时上传即登记未保存照片行：清缓存、换手机后仍能按工单捞回，AI 也读得到。
  const orderId = String(req.body.orderId || '').trim();
  const result = await storage.saveImage(
    req.auth.storeId,
    req.file.buffer,
    req.file.originalname,
    method,
    { dedupe: !!orderId }
  );
  if (!orderId) {
    sendData(res, result, 201);
    return;
  }
  const photo = await photoStaging.registerPendingPhoto({
    auth: req.auth,
    orderId,
    url: result.url,
    method,
    stage: req.body.stage,
    pendingRef: req.body.pendingRef,
    evidenceKind: req.body.evidenceKind,
    bodyPart: req.body.bodyPart
  });
  sendData(res, Object.assign({}, result, {
    id: photo.id,
    pending: true,
    pendingRef: photo.pendingRef,
    stage: photo.stage,
    evidenceKind: photo.evidenceKind
  }), 201);
}));

router.delete('/orders/:id/pending-photos/:photoId', permit(PERMISSIONS.PRECHECK_WRITE), asyncHandler(async (req, res) => {
  sendData(res, await photoStaging.deletePendingPhoto({
    auth: req.auth,
    orderId: req.params.id,
    photoId: req.params.photoId
  }));
}));

router.post('/vehicle/ocr', permit(PERMISSIONS.PRECHECK_WRITE), uploadOcrImage, asyncHandler(async (req, res) => {
  const type = String(req.body.type || '').trim();
  if (!['plate', 'vin', 'dashboard', 'odometer', 'fuel_level'].includes(type)) throw badRequest('识别类型不正确');
  if (!req.file || !req.file.buffer || !req.file.buffer.length) throw badRequest('请上传需要识别的图片');
  // 仪表照可按需只识别缺失字段，如 fields=mileage 或 fields=fuelLevel（逗号分隔）。
  const rawFields = String(req.body.fields || '').trim();
  const fields = rawFields ? rawFields.split(',').map((entry) => entry.trim()).filter(Boolean) : null;
  sendData(res, await vehicleOcr.recognizeVehicleImage(type, req.file.buffer, fields ? { fields } : {}));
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

router.post('/assistant/agent/quick-prompts', permit(PERMISSIONS.PRECHECK_WRITE), asyncHandler(async (req, res) => {
  sendData(res, await quickPromptsService.suggestQuickPrompts(req.auth, req.body || {}));
}));

router.post('/assistant/agent/confirm', permit(PERMISSIONS.PRECHECK_WRITE), asyncHandler(async (req, res) => {
  sendData(res, await agent.confirmAgentTool(req.auth, parse(agentConfirmSchema, req.body)));
}));

router.post('/assistant/agent/undo', permit(PERMISSIONS.PRECHECK_WRITE), asyncHandler(async (req, res) => {
  sendData(res, await agent.undoAgentAction(req.auth, parse(agentUndoSchema, req.body)));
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

// 门店订阅：所有员工可看当前状态与开通记录；下单与支付同步仅老板操作。在线开通只允许小程序虚拟支付，接入前统一下单返回 ONLINE_PAY_UNAVAILABLE。
router.get('/subscription', permit(PERMISSIONS.ORDER_READ), asyncHandler(async (req, res) => {
  sendData(res, await subscription.getSubscription(req.auth));
}));

router.post('/subscription/orders', permit(PERMISSIONS.EMPLOYEE_MANAGE), asyncHandler(async (req, res) => {
  const plan = String((req.body && req.body.plan) || '');
  sendData(res, await subscription.createRenewalOrder(req.auth, plan), 201);
}));

router.post('/subscription/orders/:id/sync', permit(PERMISSIONS.EMPLOYEE_MANAGE), asyncHandler(async (req, res) => {
  sendData(res, await subscription.syncOrder(req.auth, req.params.id));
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

// 售后提醒：回访 / 保养 / 保险 / 年检 / 质保。口径见 docs/01_PRD/10_售后提醒与客户回访_后端.md。
router.get('/reminders', permit(PERMISSIONS.ORDER_READ), asyncHandler(async (req, res) => {
  sendData(res, await reminders.listReminders(req.auth, {
    filter: req.query.filter,
    type: req.query.type,
    vehicleId: req.query.vehicleId
  }));
}));

// 每日提醒汇总（微信订阅消息）：查配置与剩余可发条数；员工点允许订阅后记一次配额。
router.get('/reminders/digest', permit(PERMISSIONS.ORDER_READ), asyncHandler(async (req, res) => {
  sendData(res, await reminderDigest.getDigestStatus(req.auth));
}));

router.post('/reminders/digest/subscribe', permit(PERMISSIONS.APPOINTMENT_WRITE), asyncHandler(async (req, res) => {
  sendData(res, await reminderDigest.recordDigestSubscribe(req.auth, req.body || {}));
}));

router.post('/reminders', permit(PERMISSIONS.APPOINTMENT_WRITE), asyncHandler(async (req, res) => {
  sendData(res, await reminders.createReminder(req.auth, parse(createReminderSchema, req.body)), 201);
}));

router.patch('/reminders/:id', permit(PERMISSIONS.APPOINTMENT_WRITE), asyncHandler(async (req, res) => {
  sendData(res, await reminders.updateReminder(req.auth, req.params.id, parse(updateReminderSchema, req.body)));
}));

router.post('/reminders/:id/done', permit(PERMISSIONS.APPOINTMENT_WRITE), asyncHandler(async (req, res) => {
  sendData(res, await reminders.completeReminder(req.auth, req.params.id, parse(completeReminderSchema, req.body)));
}));

router.post('/reminders/:id/ignore', permit(PERMISSIONS.APPOINTMENT_WRITE), asyncHandler(async (req, res) => {
  sendData(res, await reminders.ignoreReminder(req.auth, req.params.id, parse(ignoreReminderSchema, req.body)));
}));

router.get('/orders', permit(PERMISSIONS.ORDER_READ), asyncHandler(async (req, res) => {
  sendData(res, await orders.listOrders(req.auth.storeId, req.query.filter || 'all', {
    cursor: req.query.cursor,
    limit: req.query.limit
  }));
}));

// 工作台首屏口径数字：活跃单各阶段数量与今日已交车数量，不再让前端拉整店历史自己数。
router.get('/overview', permit(PERMISSIONS.ORDER_READ), asyncHandler(async (req, res) => {
  sendData(res, await orders.overview(req.auth.storeId));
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

router.post('/orders/:id/photos/caption', permit(PERMISSIONS.PRECHECK_WRITE), asyncHandler(async (req, res) => {
  const payload = parse(photoCaptionSchema, req.body);
  const order = await orders.loadOrder(req.params.id, req.auth.storeId);
  sendData(res, await photoCaption.suggestCaption(req.params.id, payload, req.auth, { order }));
}));

router.post('/orders/:id/quote', permit(PERMISSIONS.QUOTE_WRITE), asyncHandler(async (req, res) => {
  const payload = parse(quoteSchema, req.body);
  sendData(res, await quotes.saveAndIssue(req.params.id, payload, req.auth, { semanticToken: req.body && req.body.semanticToken }));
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

// v2 AI 实时车辆检测：生成结果直接写入正式检查项（四分组），不再走候选→采用；adopt/reject 保留兼容（深度诊断免费做走 appendOnly）。
router.get('/orders/:id/vehicle-detection', permit(PERMISSIONS.ORDER_READ), asyncHandler(async (req, res) => {
  sendData(res, await vehicleDetection.getVehicleDetection(req.params.id, req.auth));
}));

router.post('/orders/:id/vehicle-detection/generate', permit(PERMISSIONS.PRECHECK_WRITE), asyncHandler(async (req, res) => {
  const payload = parse(vehicleDetectionGenerateSchema, req.body);
  sendData(res, await vehicleDetection.generateVehicleDetection(req.params.id, payload, req.auth));
}));

router.post('/orders/:id/vehicle-detection/exclude', permit(PERMISSIONS.PRECHECK_WRITE), asyncHandler(async (req, res) => {
  const payload = parse(vehicleDetectionExcludeSchema, req.body);
  sendData(res, await vehicleDetection.excludeVehicleDetectionItems(req.params.id, payload, req.auth));
}));

router.post('/orders/:id/vehicle-detection/adopt', permit(PERMISSIONS.PRECHECK_WRITE), asyncHandler(async (req, res) => {
  const payload = parse(vehicleDetectionAdoptSchema, req.body);
  sendData(res, await vehicleDetection.adoptVehicleDetection(req.params.id, payload, req.auth));
}));

router.post('/orders/:id/vehicle-detection/reject', permit(PERMISSIONS.PRECHECK_WRITE), asyncHandler(async (req, res) => {
  const payload = parse(vehicleDetectionRejectSchema, req.body);
  sendData(res, await vehicleDetection.rejectVehicleDetection(req.params.id, payload, req.auth));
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
  sendData(res, await teardown.saveItems(req.params.id, payload, req.auth, { semanticToken: req.body && req.body.semanticToken }));
}));

router.post('/orders/:id/teardown/authorizations', permit(PERMISSIONS.DIAGNOSTIC_AUTHORIZE), asyncHandler(async (req, res) => {
  const payload = parse(teardownAuthorizationSchema, req.body);
  sendData(res, await teardown.createAuthorization(req.params.id, payload, req.auth, {
    semanticToken: req.body && req.body.semanticToken,
    manualBasisConfirmed: true
  }));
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

router.post('/orders/:id/quality-check', permit(PERMISSIONS.QUALITY_WRITE), asyncHandler(async (req, res) => {
  sendData(res, await workflow.qualityCheck(req.params.id, parse(qualitySchema, req.body), req.auth));
}));

router.post('/orders/:id/completion', permit(PERMISSIONS.QUALITY_WRITE), asyncHandler(async (req, res) => {
  sendData(res, await workflow.saveCompletion(req.params.id, parse(completionSchema, req.body), req.auth));
}));

router.post('/orders/:id/completion-inspection', permit(PERMISSIONS.QUALITY_WRITE), asyncHandler(async (req, res) => {
  sendData(res, await workflow.submitCompletionInspection(req.params.id, parse(completionInspectionSchema, req.body), req.auth));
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

// 生成 / 重新生成案例正文：AI 按工单事实写标题、正文和 FAQ，并筛图打码。
router.post('/cases/:id/ai-generate', permit(PERMISSIONS.CASE_PUBLISH), asyncHandler(async (req, res) => {
  sendData(res, await caseGeneration.startGeneration(req.params.id, req.auth, req.body || {}));
}));

// 「复制文案和图片」：返回拼好的文案与可下载的图片地址（未发布也可用商家预览地址）。
router.get('/cases/:id/copy-pack', permit(PERMISSIONS.CASE_READ), asyncHandler(async (req, res) => {
  sendData(res, await cases.copyPack(req.params.id, req.auth));
}));

// 案例编辑、公开确认和撤回均要求 case:publish；员工与老板均可操作。
router.patch('/cases/:id', permit(PERMISSIONS.CASE_PUBLISH), asyncHandler(async (req, res) => {
  sendData(res, await cases.edit(req.params.id, req.auth, req.body || {}));
}));

router.put('/cases/:id', permit(PERMISSIONS.CASE_PUBLISH), asyncHandler(async (req, res) => {
  sendData(res, await cases.edit(req.params.id, req.auth, req.body || {}));
}));

router.post('/cases/:id/regenerate', permit(PERMISSIONS.CASE_PUBLISH), asyncHandler(async (req, res) => {
  sendData(res, await cases.regenerateSummary(req.params.id, req.auth, req.body || {}));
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
